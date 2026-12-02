import {identityEnabled,reporterNameSql,reporterKeySql,identityGuardStatement,checkIdentityGuards} from './reporter-identity.js';
import { WRITER_FENCE_GUARDS } from './writer-fence.js';
// Public permission contract. No user identity or private coordinates in anchors.
import {WorkerError,jsonResponse,publicPayload,splitSpecies,speciesNamesOf,identifiedSpeciesSql,hasBreedingEvidence,isUnclassifiedSpecies,isLocationRestricted,LOCATION_HIDDEN_SQL,kstDateString,MAX_REPORTER_LENGTH} from './shared.js';
import {unverifiedPayload,unverifiedReadsEnabled,unverifiedStatement} from './autopublic.js';
import {fieldSnapshotStatements,fieldSnapshotPayload,fieldReadInput,fieldDraftPlan} from './field-updates.js';
import {assertFieldServiceActive} from './field-retirement.js';
import {reportSearchPlan} from './report-search.js';
import {locationEvidenceColumns} from './location-evidence.js';
import {siteHistoryStatement,boundedSiteHistoryPayload} from './site-history.js';
import { reportWithdrawalEnabled, withdrawnAnchorColumn, keepDependentMapReports } from './report-withdrawal.js';
import {birdingIssuesEnabled,birdingIssueStatement,birdingIssuePayload,birdingIssueWithdrawalAlternatives} from './birding-issues.js';
export const PUBLICATION_CONTRACT='publication-v1';
export const PUBLICATION_PROJECTION='nonbreeding-location-v2-autopublic-v1';
export const PUBLICATION_GUARDS=[...WRITER_FENCE_GUARDS,'publication_state_permanent','publication_state_transition',...['reports','field_updates'].flatMap(t=>['insert','update','delete'].map(a=>`publication_${t}_${a}${t==='field_updates'&&a==='insert'?'_scoped':''}`)),'field_deleted_terminal','field_revision_valid','field_revision_advance','field_event_live','field_confirmation_live','field_visibility_immutable',...['field_updates','field_update_events','field_update_confirmations'].flatMap(t=>['insert','update','delete'].map(a=>`field_freeze_${t}_${a}`))];
const MAX_REV=9223372036854775807n;
export function publicationRevision(value,minimum=0n) {
 if(typeof value!=='string'||!/^(0|[1-9][0-9]{0,18})$/.test(value))return false;
 const n=BigInt(value);return n>=minimum&&n<=MAX_REV;
}
const token=v=>typeof v==='string'&&/^[0-9a-f]{32}$/.test(v);
function fail(code,message,status=503){throw new WorkerError(code,message,status);}
export function publicationRequest(url,head=false) {
 const nonce=url.searchParams.get('nonce');
 if(!token(nonce))fail('PUBLICATION_REQUEST_INVALID','공개 위치 확인 요청이 유효하지 않습니다.',400);
 if(!head&&(url.searchParams.get('contract')!==PUBLICATION_CONTRACT||!token(url.searchParams.get('expectedEpoch'))||!publicationRevision(url.searchParams.get('expectedRevision'))))fail('PUBLICATION_REQUEST_INVALID','공개 위치 확인 요청이 유효하지 않습니다.',400);
 return {nonce,epoch:url.searchParams.get('expectedEpoch'),revision:url.searchParams.get('expectedRevision')};
}
// Cache only lookup positions, never permission or a positive guard result.
// Every warm read still verifies all required trigger names/types in its own
// primary snapshot. A stale locator falls back to a complete cold snapshot.
const guardLookupHints=new WeakMap();
function guardLocators(row) {
 if(!row||typeof row.guardLocators!=='string')return null;
 let slots;try{slots=JSON.parse(row.guardLocators);}catch{return null;}
 if(!Array.isArray(slots)||slots.length!==PUBLICATION_GUARDS.length)return null;
 const byName=new Map();
 for(const slot of slots){
  if(!slot||!PUBLICATION_GUARDS.includes(slot.name)||byName.has(slot.name)||typeof slot.rowid!=='string'||!/^[1-9][0-9]{0,18}$/.test(slot.rowid)||BigInt(slot.rowid)>MAX_REV)return null;
  byName.set(slot.name,slot.rowid);
 }
 return PUBLICATION_GUARDS.map(name=>[name,byName.get(name)]);
}
export function publicationStateStatement(db,slots=null) {
 const columns="epoch,CAST(revision AS TEXT) AS revision,typeof(revision) AS revision_type,(SELECT COUNT(*) FROM publication_writer_claim) AS writerClaims";
 if(slots){
  const checks=slots.map((_,i)=>`(SELECT COUNT(*) FROM sqlite_schema WHERE rowid=?${i*2+1} AND type='trigger' AND name=?${i*2+2})`);
  return db.prepare(`SELECT ${columns},(${checks.join('+')}) AS guards FROM public_publication_state WHERE id=1`).bind(...slots.flatMap(([name,rowid])=>[rowid,name]));
 }
 return db.prepare(`SELECT ${columns},
 (SELECT json_group_array(json_object('name',name,'rowid',CAST(rowid AS TEXT))) FROM sqlite_schema WHERE type='trigger' AND name IN (${PUBLICATION_GUARDS.map(()=>'?').join(',')})) AS guardLocators
 FROM public_publication_state WHERE id=1`).bind(...PUBLICATION_GUARDS);
}
function verifiedState(row,slots) {
 if(slots)return row;
 const discovered=guardLocators(row);
 return discovered?{...row,guards:discovered.length}:null;
}
function rememberGuardLocators(binding,row) {
 const slots=guardLocators(row);if(slots)guardLookupHints.set(binding,slots);
}
function validateState(row,request,head) {
 if(!row||row.writerClaims!==0||!token(row.epoch)||row.revision_type!=='integer'||!publicationRevision(row.revision)||Number(row.guards)!==PUBLICATION_GUARDS.length)fail('PUBLICATION_UNAVAILABLE','공개 위치의 최신 상태를 확인할 수 없습니다.');
 if(!head&&(row.epoch!==request.epoch||row.revision!==request.revision))fail('PUBLICATION_CHANGED','공개 위치 상태가 변경됐습니다. 다시 확인해 주세요.',409);
 return {contract:PUBLICATION_CONTRACT,epoch:row.epoch,revision:row.revision,projection:PUBLICATION_PROJECTION,nonce:request.nonce};
}
function primary(db){return typeof db.withSession==='function'?db.withSession('first-primary'):db;}
export async function publicationAnchor(binding,request) {
 try{
  const db=primary(binding),slots=guardLookupHints.get(binding)||null;
  let row=await publicationStateStatement(db,slots).first();
  if(slots&&Number(row?.guards)!==PUBLICATION_GUARDS.length){guardLookupHints.delete(binding);row=await publicationStateStatement(primary(binding)).first();}
  const anchor=validateState(verifiedState(row,slots&&Object.hasOwn(row||{},'guards')?slots:null),request,true);
  rememberGuardLocators(binding,row);return anchor;
 }catch(e){if(e instanceof WorkerError)throw e;fail('PUBLICATION_UNAVAILABLE','공개 위치의 최신 상태를 확인할 수 없습니다.');}
}
const paths=new Set(['/reports/search','/reports/approved','/reports/pending','/reports/recent-sites','/field-updates','/contributors/monthly','/contributors/all','/reports/reporter-stats','/reports/reporter-species']);
export function isPublicationPath(path){return paths.has(path)||path.startsWith('/reports/site/');}
// One public nickname and a source already exposed by an existing public projection.
// These are membership witnesses, not secret credentials. The same primary batch
// rechecks approval/name consent before producing numbers; there is no name search.
function reporterStatsRequest(url) {
 const single=name=>{const values=url.searchParams.getAll(name);if(values.length>1)fail('REPORTER_STATS_REQUEST_INVALID','통계 요청 형식이 유효하지 않습니다.',400);return values.length?values[0]:null;};
 const reporter=single('reporter'),source=single('source'),reportId=single('reportId'),month=single('month');
 if(typeof reporter!=='string'||!reporter.trim()||reporter.length>MAX_REPORTER_LENGTH||/[\u0000-\u001f\u007f]/.test(reporter))fail('REPORTER_STATS_REQUEST_INVALID','통계 요청 형식이 유효하지 않습니다.',400);
 if(source==='history'){
  if(typeof reportId!=='string'||! /^[0-9A-Za-z_-]{1,64}$/.test(reportId)||(month!==null&&month!==''))fail('REPORTER_STATS_REQUEST_INVALID','통계 요청 형식이 유효하지 않습니다.',400);
  return {reporter,source,reportId};
 }
 if(source==='all'){
  if((reportId!==null&&reportId!=='')||(month!==null&&month!==''))fail('REPORTER_STATS_REQUEST_INVALID','통계 요청 형식이 유효하지 않습니다.',400);
  return {reporter,source};
 }
 if(source==='monthly'){
  if(typeof month!=='string'||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||(reportId!==null&&reportId!==''))fail('REPORTER_STATS_REQUEST_INVALID','통계 요청 형식이 유효하지 않습니다.',400);
  const [year,mon]=month.split('-').map(Number),end=mon===12?String(year+1).padStart(4,'0')+'-01-01':String(year).padStart(4,'0')+'-'+String(mon+1).padStart(2,'0')+'-01';
  return {reporter,source,start:month+'-01',end};
 }
 fail('REPORTER_STATS_REQUEST_INVALID','통계 요청 형식이 유효하지 않습니다.',400);
}
export function reporterLifetimeCounts(rows) {
 const species=new Set();
 // 분류 미확인 이름은 종수에 넣지 않는다. 제보 건수에는 그대로 남는다.
 for(const row of rows)for(const name of speciesNamesOf(row))if(!isUnclassifiedSpecies(name))species.add(name);
 return {speciesCount:species.size,reportCount:rows.length};
}
const REPORTER_ELIGIBLE="status='approved' AND name_public=1 AND reporter IS NOT NULL AND TRIM(reporter)<>'' AND reporter=?1 COLLATE BINARY";
// Same witness for both nickname statistics: a public projection that already shows this name.
function reporterWitness(input,env={}) {
 if(identityEnabled(env)) {
  const eligible="status='approved' AND name_public=1 AND reporter IS NOT NULL AND TRIM(reporter)<>''";
  const key=reporterKeySql(env),name=reporterNameSql(env);
  const match=input.source==='history'?`id=?2 AND (reporter=?1 COLLATE BINARY OR ${name}=?1 COLLATE BINARY)`:input.source==='monthly'?`${name}=?1 COLLATE BINARY AND observed_on>=?2 AND observed_on<?3`:`${name}=?1 COLLATE BINARY`;
  const params=input.source==='history'?[input.reporter,input.reportId]:input.source==='monthly'?[input.reporter,input.start,input.end]:[input.reporter];
  // Ambiguous public labels (two distinct identities) never guess a person.
  return {where:`${eligible} AND ${key}=(SELECT MIN(${key}) FROM reports WHERE ${eligible} AND ${match} HAVING COUNT(DISTINCT ${key})=1)`,params};
 }

 const witness=input.source==='history'?`id=?2 AND ${REPORTER_ELIGIBLE}`:input.source==='monthly'?`${REPORTER_ELIGIBLE} AND observed_on>=?2 AND observed_on<?3`:REPORTER_ELIGIBLE;
 const params=input.source==='history'?[input.reporter,input.reportId]:input.source==='monthly'?[input.reporter,input.start,input.end]:[input.reporter];
 return {where:`${REPORTER_ELIGIBLE} AND EXISTS(SELECT 1 FROM reports WHERE ${witness})`,params};
}
function reporterStatsPlan(db,url,env={}) {
 const {where,params}=reporterWitness(reporterStatsRequest(url),env);
 // No coordinates, names, IDs or notes are selected or returned by the statistic.
 const statement=db.prepare(`SELECT species,${identifiedSpeciesSql(env)} FROM reports WHERE ${where}`);
 return {statements:[statement.bind(...params)],build:sets=>{
  const rows=sets[0].results||[];
  if(!rows.length)fail('REPORTER_STATS_UNAVAILABLE','공개 통계를 확인할 수 없습니다.',404);
  return reporterLifetimeCounts(rows);
 }};
}
// Species names behind the count. Only breeding rows are left out (restricted); species names alone have no locations.
// 분류 미확인 이름은 원문 그대로 unclassified 에 따로 준다(종수 제외). 없으면 키를 만들지 않는다.
// Only names are returned: no dates, coordinates, notes or report IDs.
export function reporterSpeciesNames(rows) {
 const names=new Set(),unknown=new Set();let restricted=false;
 for(const row of rows){
  if(hasBreedingEvidence({note:row.note,speciesText:row.species})){restricted=true;continue;}
  for(const name of speciesNamesOf(row))(isUnclassifiedSpecies(name)?unknown:names).add(name);
 }
 // Code-point order is 가나다 order for Hangul syllables and needs no locale data.
 const order=(a,b)=>a<b?-1:a>b?1:0;
 return {species:[...names].sort(order),...(unknown.size?{unclassified:[...unknown].sort(order)}:{}),restricted};
}
function reporterSpeciesPlan(db,url,env={}) {
 const {where,params}=reporterWitness(reporterStatsRequest(url),env);
 const statement=db.prepare(`SELECT species,note,${LOCATION_HIDDEN_SQL} AS location_hidden,${identifiedSpeciesSql(env)} FROM reports WHERE ${where}`);
 return {statements:[statement.bind(...params)],build:sets=>{
  const rows=sets[0].results||[];
  if(!rows.length)fail('REPORTER_STATS_UNAVAILABLE','공개 통계를 확인할 수 없습니다.',404);
  return reporterSpeciesNames(rows);
 }};
}
// All-time public contributors: the monthly query without the date range, paged.
const CONTRIBUTORS_PAGE_MAX=200;
function contributorsAllPlan(db,url,env={}) {
 const one=name=>{const v=url.searchParams.getAll(name);if(v.length>1)fail('CONTRIBUTORS_REQUEST_INVALID','기여자 요청 형식이 유효하지 않습니다.',400);return v.length?v[0]:null;};
 const rawLimit=one('limit'),rawOffset=one('offset');
 const limit=rawLimit===null?CONTRIBUTORS_PAGE_MAX:Number(rawLimit),offset=rawOffset===null?0:Number(rawOffset);
 if(!Number.isSafeInteger(limit)||limit<1||limit>CONTRIBUTORS_PAGE_MAX||!Number.isSafeInteger(offset)||offset<0)fail('CONTRIBUTORS_REQUEST_INVALID','기여자 요청 형식이 유효하지 않습니다.',400);
 const named="status='approved' AND name_public=1 AND reporter IS NOT NULL AND TRIM(reporter)<>''";
 return {statements:[
  db.prepare("SELECT COUNT(*) AS n FROM reports WHERE status='approved'"),
  db.prepare(`SELECT COUNT(DISTINCT ${reporterKeySql(env)}) AS n FROM reports WHERE ${named}`),
  db.prepare(`SELECT ${reporterNameSql(env)} AS reporter,COUNT(*) AS n FROM reports WHERE ${named} GROUP BY ${reporterKeySql(env)},${reporterNameSql(env)} ORDER BY n DESC,reporter ASC LIMIT ?1 OFFSET ?2`).bind(limit,offset),
 ],build:s=>({scope:'all',approvedReports:Number(s[0].results?.[0]?.n||0),publicContributors:Number(s[1].results?.[0]?.n||0),offset,limit,
  contributors:(s[2].results||[]).map(r=>({name:r.reporter,count:Number(r.n)}))})};
}

function readPlan(db,url,now,fieldInput={viewer:null},env={}) {
 const evidence=locationEvidenceColumns(env);
 const path=url.pathname;
 if(path==='/reports/search')return reportSearchPlan(db,url,evidence,env,now);
 const draft=/^\/field-updates\/([0-9a-f-]{36})\/report-draft$/.exec(path);
 if(draft)return fieldDraftPlan(db,draft[1],fieldInput.owner,now);
 if(path==='/reports/reporter-stats')return reporterStatsPlan(db,url,env);
 if(path==='/reports/reporter-species')return reporterSpeciesPlan(db,url,env);
 if(path==='/contributors/all')return contributorsAllPlan(db,url,env);
 if(path==='/reports/approved')return {statements:[db.prepare(`SELECT id,species,note,lat,lon,public_lat,public_lon,observed_on,reporter,name_public,spot_key,${withdrawnAnchorColumn(env)},${evidence},${identifiedSpeciesSql(env, true)} FROM reports WHERE status='approved' ORDER BY observed_on DESC,received_at DESC`)],build:s=>({ok:true,generatedAt:now.toISOString(),...publicPayload(keepDependentMapReports(s[0].results||[]))})};
  if(path==='/reports/pending')return {statements:unverifiedReadsEnabled(env)?[unverifiedStatement(db,evidence)]:[],build:s=>({ok:true,generatedAt:now.toISOString(),spots:unverifiedPayload(s[0]?.results||[],env,now)})};
 if(path==='/reports/recent-sites') {
  const days=Math.min(30,Math.max(1,Math.floor(Number(url.searchParams.get('days'))||14))),today=kstDateString(now),since=kstDateString(new Date(now.getTime()-days*86400000));
  return {statements:[db.prepare(`SELECT site_id,species,observed_on,note,lat,lon,${evidence},${identifiedSpeciesSql(env)} FROM reports WHERE status='approved' AND site_id IS NOT NULL AND site_id<>'' AND observed_on>=?1 AND observed_on<=?2 AND NOT ${LOCATION_HIDDEN_SQL} ORDER BY observed_on DESC,received_at DESC,id DESC`).bind(since,today)],build:s=>{
   const bySite=new Map();for(const row of s[0].results||[]){const species=speciesNamesOf(row);if(isLocationRestricted(row))continue;const siteId=String(row.site_id);if(!bySite.has(siteId))bySite.set(siteId,{siteId,latestDate:row.observed_on,species:[]});for(const name of species)if(!isUnclassifiedSpecies(name)&&!bySite.get(siteId).species.includes(name))bySite.get(siteId).species.push(name);}
   return {ok:true,days,since,today,sites:[...bySite.values()]};
  }};
 }
 if(path==='/field-updates'||path==='/field-updates/read')return {statements:fieldSnapshotStatements(db,now,fieldInput.viewer),build:s=>fieldSnapshotPayload(s,now,fieldInput.viewer)};
 if(path.startsWith('/reports/site/')) {
  const siteId=decodeURIComponent(path.slice('/reports/site/'.length));if(!/^[0-9A-Za-z_-]{1,16}$/.test(siteId))fail('SITE_ID_INVALID','탐조지 ID 형식이 아닙니다.',400);
  const limit=Math.min(50,Math.max(1,Number(url.searchParams.get('limit'))||5)),offset=Math.max(0,Number(url.searchParams.get('offset'))||0);
  return {statements:[siteHistoryStatement(db,env,siteId)],build:s=>({ok:true,siteId,...boundedSiteHistoryPayload(s[0].results||[],limit,offset)})};
 }
 const raw=url.searchParams.get('month'),month=raw===null?kstDateString(now).slice(0,7):raw;
 if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))fail('INVALID_MONTH','월 형식이 유효하지 않습니다.',400);
 const [year,mon]=month.split('-').map(Number),start=month+'-01',end=mon===12?(year+1)+'-01-01':year+'-'+String(mon+1).padStart(2,'0')+'-01';
 return {statements:[db.prepare("SELECT COUNT(*) AS n FROM reports WHERE status='approved' AND observed_on>=?1 AND observed_on<?2").bind(start,end),db.prepare(`SELECT ${reporterNameSql(env)} AS reporter,COUNT(*) AS n FROM reports WHERE status='approved' AND name_public=1 AND reporter IS NOT NULL AND TRIM(reporter)<>'' AND observed_on>=?1 AND observed_on<?2 GROUP BY ${reporterKeySql(env)},${reporterNameSql(env)} ORDER BY n DESC,reporter ASC`).bind(start,end)],build:s=>{const contributors=(s[1].results||[]).map(r=>({name:r.reporter,count:Number(r.n)}));return {month,approvedReports:Number(s[0].results?.[0]?.n||0),publicContributors:contributors.length,contributors};}};
}
export async function handlePublicationRead(request,env,url) {
 assertFieldServiceActive(env,url.pathname);
 const fieldPost=request.method==='POST'&&(url.pathname==='/field-updates/read'||/^\/field-updates\/[0-9a-f-]{36}\/report-draft$/.test(url.pathname));
 if(request.method!=='GET'&&!fieldPost)return null;
 const head=url.pathname==='/reports/public-state';
 if(!head&&!fieldPost&&!isPublicationPath(url.pathname))return null;
 if(identityEnabled(env) && env.REPORTS_PUBLICATION_REQUIRED!=='true')fail('IDENTITY_UNAVAILABLE','공개 상태 검증 설정이 필요합니다.');
 if(!head&&url.pathname!=='/reports/search'&&!url.pathname.endsWith('/report-draft')&&!url.searchParams.has('contract')&&env.REPORTS_PUBLICATION_REQUIRED!=='true')return null;
 const input=publicationRequest(url,head),binding=env.REPORTS_DB;
 if(!binding)fail('PUBLICATION_UNAVAILABLE','공개 위치의 최신 상태를 확인할 수 없습니다.');
 const now=new Date();
 if(head)return jsonResponse(request,env,{ok:true,publication:await publicationAnchor(binding,input),serverTime:now.toISOString()},200,{'Cache-Control':'no-store'});
 const fieldInput=(url.pathname==='/field-updates'||fieldPost)?await fieldReadInput(request,env):{viewer:null};
 try {
  const db=primary(binding),slots=guardLookupHints.get(binding)||null;
  let withIssues=url.pathname==='/reports/recent-sites'&&url.searchParams.get('birdingIssues')==='1'&&birdingIssuesEnabled(env);
  const guardedPlan=connection=>{
   let plan=readPlan(connection,url,now,fieldInput,env);
   if(withIssues){
    const base=plan;
    const today=kstDateString(now), useAlternatives=reportWithdrawalEnabled(env);
    const issueStatements=[birdingIssueStatement(connection,today)];
    if(useAlternatives)issueStatements.push(birdingIssueWithdrawalAlternatives(connection,today));
    plan={statements:[...base.statements,...issueStatements],build:sets=>{
     const payload=base.build(sets.slice(0,-issueStatements.length));
     try{payload.birdingIssues=birdingIssuePayload(sets[base.statements.length],today,useAlternatives?sets.at(-1):null);}
     catch{payload.birdingIssues=[];}
     return payload;
    }};
   }
   if(!identityEnabled(env))return plan;
   return {statements:[...plan.statements,identityGuardStatement(connection)],build:sets=>{checkIdentityGuards(sets.at(-1));return plan.build(sets.slice(0,-1));}};
  };
  const snapshot=async(connection,locators)=>{
   const read=async()=>{
    const plan=guardedPlan(connection),sets=await connection.batch([publicationStateStatement(connection,locators),...plan.statements]);
    if(!Array.isArray(sets)||sets.length!==plan.statements.length+1)fail('PUBLICATION_UNAVAILABLE','공개 위치 자료를 확인할 수 없습니다.');
    return {plan,sets};
   };
   try{return await read();}
   catch(error){
    if(!withIssues)throw error;
    withIssues=false;
    // If the optional ledger is unavailable, retain the original recommendation
    // response through its normal guarded primary snapshot.
    return read();
   }
  };
  let {plan,sets}=await snapshot(db,slots);
  let row=sets[0].results?.[0],usedSlots=slots;
  if(slots&&Number(row?.guards)!==PUBLICATION_GUARDS.length){
   // Never bless the first payload using a later schema-only check. Reread
   // state and every payload statement together from the primary instead.
   guardLookupHints.delete(binding);usedSlots=null;
   ({plan,sets}=await snapshot(primary(binding),null));
   row=sets[0].results?.[0];
  }
  const publication=validateState(verifiedState(row,usedSlots),input,false),payload=plan.build(sets.slice(1));
  rememberGuardLocators(binding,row);
  return jsonResponse(request,env,{...payload,publication,serverTime:new Date().toISOString()},200,{'Cache-Control':'no-store'});
 } catch(e){if(e instanceof WorkerError)throw e;fail('PUBLICATION_UNAVAILABLE','공개 위치 자료를 확인할 수 없습니다.');}
}
