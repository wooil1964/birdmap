import {readIdentityCandidates} from './reporter-candidates.js';
import {identityEnabled,confirmedIdentityAction,identityGuardStatement,checkIdentityGuards} from './reporter-identity.js';
import { ownerWithdrawalColumns, reportWithdrawalEnabled } from './report-withdrawal.js';
import { strictWriterDb } from './writer-fence.js';
// 관리자 승인 Worker. 이 Worker 의 workers.dev 주소에는 Cloudflare Access 를 건다.
// Access 가 앞에서 로그인을 강제하고, 여기서 Access JWT 를 한 번 더 검증한다.
// 설정값(ACCESS_TEAM_DOMAIN / ACCESS_AUD / ADMIN_EMAILS)이 비어 있으면 503 으로 닫는다.

import {
  WorkerError,
  unconfirmedSpeciesOf,
  speciesNamesOf,
  errorResponse,
  jsonResponse,
  parseAdminEmails,
  verifyAccessJwt,
} from "./shared.js";
import { ADMIN_PAGE } from "./admin-page.js";
import { ACTIONS, loadReport, planAction } from "./admin-actions.js";
import { adminStats } from "./admin-stats.js";
import { adminUsage } from "./admin-usage.js";
import { assertWriteGate, internalCapability, capability, writeMode } from "./canonical/control.js";
import { adminIdentity, replayAdmin, persistAdmin } from "./canonical/persistence.js";
import { applicationDb, first } from "./canonical/data.js";
import { locationEvidenceColumns } from "./location-evidence.js";
import { disclosureEnabled, disclosureHistorySql, disclosureOf, disclosureSql } from "./disclosure.js";
import { AUTO_DECISION_SQL, holdReasonsOf, unverifiedState } from "./autopublic.js";
import { identificationStatus, verifiedTaxonSql } from "./birding-issues.js";
import { DISCOVERED_SOURCE_ID, ISSUE_SOURCE_ID, storeIssueSource, withdrawIssueSource } from "./birding-issue-sources.js";

// link  : 이 제보의 이력을 다른 지점에 붙인다(종 목록은 읽을 때 합치므로 원본을 고쳐 쓰지 않는다).
// unlink: 연결을 끊어 다시 자기 점을 갖게 한다.
// consent: 제보자 이름 공개 여부만 바꾼다(공개 철회 처리).
// visibility: 승인 전 황색 마커 공개 여부를 켜고 끈다(민감지 보류·해제).
// site: 탐조 지역(siteData.id)만 지정·해제한다. 승인 상태와 좌표는 건드리지 않는다.

function database(env) {
  if (!env?.REPORTS_DB) {
    throw new WorkerError("NOT_CONFIGURED", "저장소가 연결되지 않았습니다.", 503);
  }
  return strictWriterDb(env.REPORTS_DB,env.REPORTS_PUBLICATION_REQUIRED==='true');
}

function accessToken(request) {
  const header = request.headers.get("Cf-Access-Jwt-Assertion");
  if (header) return header;
  const cookie = request.headers.get("Cookie") || "";
  const match = /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(cookie);
  return match ? match[1] : "";
}

async function requireAdmin(request, env) {
  return verifyAccessJwt(accessToken(request), {
    teamDomain: env?.ACCESS_TEAM_DOMAIN,
    aud: env?.ACCESS_AUD,
    adminEmails: parseAdminEmails(env?.ADMIN_EMAILS),
  });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw new WorkerError("BODY_INVALID", "요청 내용을 읽을 수 없습니다.", 400);
  }
}

async function listReports(request, env, url) {
  const db = database(env);
  // The editable values and their CAS revision must come from the same SELECT snapshot.
  let selection='*';
  if(writeMode(env)!=='NORMAL') {
    const exists=await first(db,"SELECT name FROM sqlite_schema WHERE type='table' AND name='checklists'");
    // hide_requested: 제보자가 접수 때 위치 가리기를 체크했는지(변경되지 않는 원자료 기준). 관리자 지정과 구분해 보여 준다.
    selection=exists?"reports.*,(SELECT revision FROM checklists WHERE checklist_id=reports.id) AS revision,(SELECT json_extract(payload_json,'$.input.hideLocation') FROM raw_submissions WHERE raw_id='raw:'||reports.id) AS hide_requested,"
      +locationEvidenceColumns(env)+','+AUTO_DECISION_SQL+(disclosureEnabled(env)?','+disclosureSql('reports.id')+' AS disclosure,'+disclosureHistorySql('reports.id')+' AS disclosure_history':'')+",(SELECT reason_code FROM reviews WHERE checklist_id=reports.id ORDER BY sequence DESC LIMIT 1) AS last_reason"
      // 종별 관찰(신규 구조화 자료만): 식별 국명·개체수·해석 상태와, 탐조 이슈와 같은 기준의 동정 확인 결과.
      +",(SELECT json_group_array(json_object('name',species_identified,'count',count_value,'state',interpretation,'id',sighting_id,'verified',verified)) FROM (SELECT s.species_identified,s.count_value,s.interpretation,s.sighting_id,"+verifiedTaxonSql('reports.id')+" AS verified FROM sightings s WHERE s.checklist_id=reports.id AND s.species_identified IS NOT NULL ORDER BY s.source_ordinal)) AS sightings_json":'reports.*,NULL AS revision';
  }
  if(reportWithdrawalEnabled(env))selection=selection.replace(/^\*/, 'reports.*')+','+ownerWithdrawalColumns;
  const status = url.searchParams.get("status") || "pending";
  const species = (url.searchParams.get("species") || "").trim();
  const spotKey = (url.searchParams.get("spotKey") || "").trim();

  // 종별 이력: 이어 붙인 문자열에서 구분자를 포함해 정확히 한 종만 고른다.
  if (species) {
    const {results}=await db.prepare(`SELECT ${selection} FROM reports ORDER BY observed_on DESC,received_at DESC`).all();
    const rows=withDisplay(results).filter(row=>{
      let sightings=[];try{sightings=JSON.parse(row.sightings_json||'[]');}catch{}
      return speciesNamesOf({...row,identified_species:JSON.stringify(sightings.map(s=>s.name).filter(Boolean))}).includes(species);
    });
    return jsonResponse(request,env,{ok:true,reports:rows});
  }

  // 지점별 이력: 그 지점에 붙은 제보와 지점 자신을 함께 본다.
  if (spotKey) {
    const { results } = await db
      .prepare(
        `SELECT ${selection} FROM reports WHERE spot_key = ?1 OR id = ?1
          ORDER BY observed_on DESC, received_at DESC`,
      )
      .bind(spotKey)
      .all();
    return jsonResponse(request, env, { ok: true, reports: withDisplay(results) });
  }
  const statement =
    status === "all"
      ? db.prepare(
          `SELECT ${selection} FROM reports ORDER BY
             CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
             received_at DESC`,
        )
      : db
          .prepare(
            `SELECT ${selection} FROM reports WHERE status = ?1 ORDER BY received_at DESC`,
          )
          .bind(status==='unverified'||status==='disclosed'?'pending':status);
  const { results } = await statement.all();
  let reports=withDisplay(results);
  // 미검증 탭: 오래된 것부터(사후 확인이 밀리지 않게). 검토 대기 탭에서는 미검증을 뺀다.
  if(status==='unverified')reports=reports.filter(r=>r.display_state==='unverified').reverse();
  // 이미 판단이 끝난 위치 제한·보류는 검토 대기가 아니라 별도 탭에서 본다.
  else if(status==='disclosed')reports=reports.filter(r=>STAFF_DECIDED.has(r.display_state));
  else if(status==='pending')reports=reports.filter(r=>r.display_state!=='unverified'&&!STAFF_DECIDED.has(r.display_state));
  return jsonResponse(request, env, { ok: true, reports });
}

// 화면 표시 상태. DB 상태(pending/approved/rejected)와 섞지 않고 계산만 한다.
const STAFF_DECIDED=new Set(['staff_limited','staff_held']);
function displayState(row,now) {
  if(row.owner_withdrawn_at)return 'owner_withdrawn';
  if(row.status!=='pending')return row.status;
  const decided=disclosureOf(row.disclosure)?.choice;
  if(decided==='limited'||decided==='held')return 'staff_'+decided;
  const auto=unverifiedState(row,now);
  if(auto==='public')return 'unverified';
  if(auto==='stopped')return 'auto_stopped';
  if(auto==='withdrawn'||row.last_reason==='unpublish')return 'withdrawn';
  return 'review';
}
function withDisplay(rows) {
  const now=new Date();
  return (rows||[]).map(row=>{
    let list=[];try{list=JSON.parse(row.sightings_json||'[]');}catch{}
    const names=Array.isArray(list)?list.map(s=>s.name).filter(n=>typeof n==='string'&&n):[];
    const unconfirmed=unconfirmedSpeciesOf({...row,identified_species:JSON.stringify(names)});
    // 공식 종명 검증(자동)과 실제 개체 동정 확인(관리자 저장)을 따로 보여 준다.
    const identification=(Array.isArray(list)?list:[]).filter(s=>s&&typeof s.name==='string').map(s=>{
      const status=identificationStatus(s.name),scientific=status.taxonId&&status.taxonId.slice('kos2025:'.length);
      return {sightingId:s.id,name:s.name,official:status.official,taxonId:status.taxonId,required:status.required,
        protected:status.protected,single:s.state==='single',verified:!!status.official&&s.verified===status.official+'\t'+scientific};
    });
    return {...row,identification,display_state:displayState(row,now),hold_reasons:holdReasonsOf(row.auto_decision),
      ...(unconfirmed.length?{species_review_required:true,unconfirmed_species:unconfirmed}:{})};
  });
}
async function applyAction(request,env,id,admin,dual) {
  const binding=database(env),db=dual?applicationDb(binding):binding;
  const body=await readJson(request);
  if(!ACTIONS.includes(String(body?.action||'')))throw new WorkerError('ACTION_INVALID','알 수 없는 처리입니다.',400);
  if(!dual&&body.action==='identify')throw new WorkerError('IDENTIFY_UNAVAILABLE','동정 확인은 정본 쓰기 모드에서만 저장합니다.',503);
  const identity=dual?await adminIdentity(body,id,admin.email):null;
  if(dual) {
    const saved=await replayAdmin(db,identity,id,admin.email);
    if(saved)return jsonResponse(request,env,saved);
  }
  const row=await loadReport(db,id),now=new Date().toISOString();
  const ownerWithdrawn=reportWithdrawalEnabled(env)&&(await first(db,'SELECT '+ownerWithdrawalColumns+' FROM reports WHERE id=?',id))?.owner_withdrawn_at;
  const restoring=body.action==='restore-owner-withdrawal';
  if(ownerWithdrawn&&!restoring)throw new WorkerError('REPORT_OWNER_WITHDRAWN','제보자가 철회한 제보입니다. 비공개 복구를 먼저 진행해 주세요.',409);
  if(restoring&&(!dual||!ownerWithdrawn))throw new WorkerError('REPORT_NOT_WITHDRAWN','복구할 철회 기록을 찾을 수 없습니다.',409);
  const plan=await planAction(db,body,row,admin,now,env);
  if(dual) {
    const result=await persistAdmin(binding,{id,body,actor:admin.email,identity,plan,before:row,now});
    return jsonResponse(request,env,result);
  }
  await db.prepare(`UPDATE reports SET ${Object.keys(plan.patch).map(k=>k+'=?').join(',')} WHERE id=?`).bind(...Object.values(plan.patch),id).run();
  return jsonResponse(request,env,plan.result);
}

export async function handleRequest(request, env) {
  try {
    const url = new URL(request.url);
    if(request.method==="GET"&&url.pathname==="/_internal/reports-capability")return await internalCapability(request,env,"admin");

    // 어떤 경로든 관리자 인증을 먼저 통과해야 한다. 페이지도 예외가 아니다.
    const admin = await requireAdmin(request, env);
    if(request.method==="GET"&&url.pathname==="/admin/api/capabilities")return jsonResponse(request,env,{ok:true,...await capability(env,"admin")},200,{"Cache-Control":"no-store"});

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/admin")) {
      // SITE_LIST_SOURCE=registry: the site picker reads this deployment's own registry (the `sites` table, the same ids the server
      // validates against) instead of the public map page, so it keeps working whatever that page's address serves.
      const page = env.SITE_LIST_SOURCE === 'registry' ? ADMIN_PAGE.replace("var SITE_LIST_URL='https://wooil1964.github.io/birdmap/index.html';", "var SITE_LIST_URL='/admin/api/site-list';") : ADMIN_PAGE;
      return new Response(disclosureEnabled(env) ? page.replace('var DISCLOSURE=false;', 'var DISCLOSURE=true;') : page, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        },
      });
    }
    if (request.method === 'GET' && url.pathname === '/admin/api/site-list') { // in the siteData form the picker already reads
      const rows = (await database(env).prepare('SELECT site_id,site_name,lat,lon,source_record_json FROM sites WHERE retired_at IS NULL ORDER BY site_id').all()).results;
      const list = rows.map(r => { let o = {}; try { o = JSON.parse(r.source_record_json); } catch {} return { ...o, id: String(r.site_id), name: r.site_name, lat: r.lat, lon: r.lon }; });
      return new Response('var siteData = ' + JSON.stringify(list) + ';', { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
    }
    if (request.method === "GET" && url.pathname === "/admin/api/reports") {
      return await listReports(request, env, url);
    }
    if (request.method === "GET" && url.pathname === "/admin/api/stats") {
      return jsonResponse(request, env, await adminStats(database(env), url, new Date(), env), 200, { "Cache-Control": "no-store" });
    }
    if (request.method === "GET" && url.pathname === "/admin/api/usage") {
      return jsonResponse(request, env, await adminUsage({ EVENTS_DB: env.EVENTS_DB, REPORTS_DB: database(env) }), 200, { "Cache-Control": "no-store" });
    }
    if (request.method === 'GET' && url.pathname === '/admin/api/birding-issues/runs') {
      const result = await database(env).prepare(`SELECT id,run_day,started_at,finished_at,status,candidate_count,
        new_count,updated_count,corrected_count,ended_count,duplicate_count,failed_count,error_code,source_results
        FROM birding_issue_runs ORDER BY finished_at DESC,id DESC LIMIT 50`).all();
      const runs = result.results.map(({ source_results, ...run }) => {
        let sources = null;
        try { sources = JSON.parse(source_results); } catch {}
        return { ...run, sources };
      });
      return jsonResponse(request, env, { ok: true, runs }, 200, { 'Cache-Control': 'no-store' });
    }
    const SOURCE_COLUMNS = `id,external_id,region,species,scientific_name,original_name,identification,series_id,source,
      source_url,observed_on,source_published_at,source_updated_at,issue_kind,corrects_id,reviewed_at,reviewed_by,withdrawn_at`;
    if (request.method === 'GET' && url.pathname === '/admin/api/birding-issues/sources') {
      // Latest 100 records (reviewed and discovered), withdrawn ones included, for review and correction.
      const result = await database(env).prepare(`SELECT ${SOURCE_COLUMNS} FROM birding_issue_sources
        ORDER BY reviewed_at DESC,id DESC LIMIT 100`).all();
      return jsonResponse(request, env, { ok: true, sources: result.results }, 200, { 'Cache-Control': 'no-store' });
    }
    const sourceId = url.pathname.startsWith('/admin/api/birding-issues/sources/')
      ? url.pathname.slice('/admin/api/birding-issues/sources/'.length) : '';
    const knownSource = ISSUE_SOURCE_ID.test(sourceId) || DISCOVERED_SOURCE_ID.test(sourceId);
    if (request.method === 'GET' && knownSource) {
      const source = await database(env).prepare(`SELECT ${SOURCE_COLUMNS} FROM birding_issue_sources WHERE id=?`).bind(sourceId).first();
      if (!source) throw new WorkerError('NOT_FOUND', '등록된 이슈 자료를 찾을 수 없습니다.', 404);
      return jsonResponse(request, env, { ok: true, source }, 200, { 'Cache-Control': 'no-store' });
    }
    // PUT registers or corrects a reviewed record; DELETE also withdraws a discovered one.
    if ((request.method === 'PUT' && ISSUE_SOURCE_ID.test(sourceId)) || (request.method === 'DELETE' && knownSource)) {
      const origin = request.headers.get('Origin');
      if (origin && origin !== url.origin) throw new WorkerError('ORIGIN_NOT_ALLOWED', '허용되지 않은 요청 출처입니다.', 403);
      if (!await assertWriteGate(env, 'admin')) {
        throw new WorkerError('ISSUE_SOURCE_UNAVAILABLE', '탐조 이슈 자료는 정본 쓰기 모드에서만 저장합니다.', 503);
      }
      const db = applicationDb(database(env)), now = new Date();
      const result = request.method === 'PUT'
        ? await storeIssueSource(db, sourceId, await readJson(request), admin.email, now)
        : await withdrawIssueSource(db, sourceId, now);
      return jsonResponse(request, env, result, 200, { 'Cache-Control': 'no-store' });
    }
    if(request.method==='GET' && url.pathname==='/admin/api/reporter-identities/candidates' && identityEnabled(env)) {
      const db=database(env);checkIdentityGuards(await identityGuardStatement(db).all());
      return jsonResponse(request,env,await readIdentityCandidates(db),200,{'Cache-Control':'no-store'});
    }
    if(request.method==='GET' && url.pathname==='/admin/api/reporter-identities' && identityEnabled(env)) {
      const db=database(env);
      const sets=await db.batch([identityGuardStatement(db),
        db.prepare('SELECT * FROM reporter_identity_groups ORDER BY created_at DESC LIMIT 200'),
        db.prepare('SELECT * FROM reporter_identity_events ORDER BY event_id DESC LIMIT 400')]);
      checkIdentityGuards(sets[0]);
      return jsonResponse(request,env,{ok:true,groups:sets[1].results,events:sets[2].results,limit:200});
    }
    if(request.method==='POST' && url.pathname==='/admin/api/reporter-identities' && identityEnabled(env)) {
      await assertWriteGate(env,'admin');
      const db=database(env);
      checkIdentityGuards(await identityGuardStatement(db).all());
      return jsonResponse(request,env,await confirmedIdentityAction(db,await readJson(request),admin.email));
    }
    // Cutover-window operator steps. Off unless the deploy explicitly sets REPORTS_OPS_ENABLED.
    const ops = /^\/admin\/api\/ops\/(seed|backfill)$/.exec(url.pathname);
    if (request.method === "POST" && ops && env.REPORTS_OPS_ENABLED === "true") {
      // Loaded only when the cutover ops route is enabled (it pulls in tools/backfill-lib).
      const { applyBackfill, applySeed } = await import("./canonical/ops.js");
      const body = await readJson(request), db = database(env);
      return jsonResponse(request, env, { ok: true, ...(ops[1] === "seed" ? await applySeed(db, body) : await applyBackfill(db, body)) }, 200, { "Cache-Control": "no-store" });
    }
    const match = /^\/admin\/api\/reports\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (request.method === "POST" && match) {
      return await applyAction(request, env, match[1], admin, await assertWriteGate(env,"admin"));
    }
    throw new WorkerError("NOT_FOUND", "Unknown endpoint", 404);
  } catch (error) {
    return errorResponse(request, env, error);
  }
}

export default { fetch: handleRequest };
