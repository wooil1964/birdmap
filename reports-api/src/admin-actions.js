// Pure action plan extracted from the existing admin handler. Both writers share it.
import { disclosureEnabled, planDisclosure } from './disclosure.js';
import { WorkerError, approximateCoordinate, hiddenCoordinate, normalizeCoordinate, normalizeObservedOn, normalizeSpecies } from './shared.js';
export const ACTIONS=['approve','reject','unpublish','link','unlink','consent','visibility','site','hide','identify','restore-owner-withdrawal'];
// 반려 사유. 감사 이력(reviews.reason_code)에 'reject:<코드>'로 남는다. 지정하지 않으면 예전과 같이 'reject'.
export const REJECT_REASONS=['misidentification','location_error','duplicate','inappropriate','sensitive_location','other'];
export async function loadReport(db,id) {
  const row=await db.prepare('SELECT * FROM reports WHERE id = ?1').bind(id).first();
  if(!row)throw new WorkerError('NOT_FOUND','제보를 찾을 수 없습니다.',404);
  return row;
}
export async function planAction(db,body,row,admin,now,env={}) {
  const action=String(body?.action||''),id=row.id;
  if(!ACTIONS.includes(action))throw new WorkerError('ACTION_INVALID','알 수 없는 처리입니다.',400);
  const admin_note=body.adminNote===undefined?row.admin_note:String(body.adminNote||'').slice(0,1000);
  const base={ok:true,id};
  if(!disclosureEnabled(env)&&(body.disclosure!==undefined||body.ground!==undefined))throw new WorkerError('DISCLOSURE_DISABLED','공개 범위 선택이 켜져 있지 않습니다.',400);
  if(action==='restore-owner-withdrawal') {
    if(!String(body.adminNote||'').trim())throw new WorkerError('RESTORE_REASON_REQUIRED','관리자 메모에 복구 사유를 적어 주세요.',400);
    // An admin rejection stays rejected; anything else goes back to private review.
    // The original duplicate key comes back only if no later report holds it.
    const w=await db.prepare(`SELECT previous_status,dedupe_hash,NOT EXISTS(SELECT 1 FROM reports o WHERE o.dedupe_hash=w.dedupe_hash AND o.id<>w.report_id) AS free
      FROM report_owner_withdrawals w WHERE report_id=?1`).bind(id).first();
    const status=w?.previous_status==='rejected'?'rejected':'pending';
    return {patch:{status,pending_public:0,decided_at:now,admin_note,...(w?.free?{dedupe_hash:w.dedupe_hash}:{})},result:{...base,status},restoreOwnerWithdrawal:true};
  }
  if(action==='reject'&&body.reasonCode!==undefined) {
    if(!REJECT_REASONS.includes(body.reasonCode))throw new WorkerError('REASON_INVALID','반려 사유를 선택해 주세요.',400);
    if(body.reasonCode==='other'&&!String(admin_note||'').trim())throw new WorkerError('REASON_NOTE_REQUIRED','기타 사유는 관리자 메모에 내용을 적어 주세요.',400);
  }
  if(action==='reject'||action==='unpublish') {
    const status=action==='reject'?'rejected':'pending';
    return {patch:{status,pending_public:0,decided_at:now,admin_note},result:{...base,status}};
  }
  // 승인된 제보의 종별 동정 확인·취소. 상태·승인 시각·개체수는 그대로 두고 종별 검토 이력만 남긴다.
  // 대기 제보는 승인 요청에 sightingReviews 를 함께 보낸다(동정 확인은 승인된 기록에만 유효하다).
  if(action==='identify') {
    if(row.status!=='approved')throw new WorkerError('IDENTIFY_REQUIRES_APPROVED','동정 확인은 승인된 제보에서만 저장합니다. 대기 제보는 승인할 때 함께 저장됩니다.',400);
    if(!Array.isArray(body.sightingReviews)||!body.sightingReviews.length||body.sightingReviews.some(r=>!r||r.count_value!==undefined||r.count_accuracy!==undefined))
      throw new WorkerError('REVIEW_INVALID','동정 확인할 종을 고르세요. 동정 확인은 개체수를 바꾸지 않습니다.',400);
    return {patch:{admin_note},result:{...base,identified:body.sightingReviews.length}};
  }
  if(action==='consent') {
    const name_public=body.namePublic===true||body.namePublic===1?1:0;
    return {patch:{name_public,admin_note},result:{...base,namePublic:name_public}};
  }
  if(action==='visibility') {
    const open=body.public===true||body.public===1?1:0;
    if(open)throw new WorkerError('PENDING_PUBLICATION_DISABLED','승인 전 제보는 공개할 수 없습니다. 기존 승인 절차를 이용해 주세요.',400);
    const approx=open&&(row.approx_lat==null||row.approx_lon==null)?approximateCoordinate(row.lat,row.lon):{lat:row.approx_lat,lon:row.approx_lon};
    return {patch:{pending_public:open,approx_lat:approx.lat,approx_lon:approx.lon,admin_note},result:{...base,pendingPublic:open}};
  }
  // 관리자 위치 보호: 제보자 선택과 별개로 공개 좌표를 대략 좌표로 바꾸거나(hide) 실제 좌표 공개로 되돌린다.
  // 실제 lat/lon 과 승인 상태는 건드리지 않는다. 황색·붉은 마커가 같은 점을 쓰도록 approx 도 함께 맞춘다.
  if(action==='hide') {
    const on=body.hide===true||body.hide===1;
    const point=on?hiddenCoordinate(row):{lat:null,lon:null},marker=on?point:{lat:row.lat,lon:row.lon};
    return {patch:{public_lat:point.lat,public_lon:point.lon,approx_lat:marker.lat,approx_lon:marker.lon,admin_note},result:{...base,locationHidden:on}};
  }
  if(action==='site') {
    const raw=body.siteId===undefined||body.siteId===null?'':String(body.siteId).trim();
    if(raw&&!/^[0-9A-Za-z_-]{1,16}$/.test(raw))throw new WorkerError('SITE_ID_INVALID','탐조지 ID 형식이 아닙니다.',400);
    return {patch:{site_id:raw||null,admin_note},result:{...base,siteId:raw||null}};
  }
  if(action==='unlink')return {patch:{spot_key:null,admin_note},result:{...base,spotKey:null}};
  if(action==='link') {
    // Linking publishes: a report whose disclosure is undecided, limited or held is decided first.
    if(disclosureEnabled(env)&&row.status!=='approved')throw new WorkerError('DISCLOSURE_REQUIRED','먼저 공개로 승인한 제보만 지점에 연결할 수 있습니다.',409);
    const spotKey=String(body.spotKey||'');let linkTarget=null;
    if(!spotKey||spotKey===id)throw new WorkerError('TARGET_INVALID','연결할 지점을 선택해 주세요.',400);
    if(/^fixed:[0-9]{1,6}:[0-9]{1,3}$/.test(spotKey)) { /* Preserve current fixed-key syntax contract. */ }
    else if(/^[0-9a-f-]{36}$/.test(spotKey)) {
      const target=await loadReport(db,spotKey);
      if(target.spot_key)throw new WorkerError('TARGET_INVALID','이미 다른 지점에 연결된 제보에는 붙일 수 없습니다.',400);
      linkTarget=spotKey;
    } else throw new WorkerError('TARGET_INVALID','지점 키 형식이 올바르지 않습니다.',400);
    return {patch:{status:'approved',spot_key:spotKey,decided_at:now,admin_note},result:{...base,status:'approved',spotKey},linkTarget};
  }
  const species=body.species===undefined?String(row.species):normalizeSpecies(body.species).join(' · ');
  const coordinate=body.lat===undefined&&body.lon===undefined?{lat:row.lat,lon:row.lon}:normalizeCoordinate(body.lat,body.lon);
  const usePublic=body.publicLat!==undefined||body.publicLon!==undefined;
  const publicCoordinate=usePublic?(body.publicLat===null||body.publicLat===''?{lat:null,lon:null}:normalizeCoordinate(body.publicLat,body.publicLon)):{lat:row.public_lat,lon:row.public_lon};
  const siteId=body.siteId===undefined?row.site_id:String(body.siteId||'')||null;
  const observedOn=body.observedOn===undefined?String(row.observed_on):normalizeObservedOn(body.observedOn);
  const namePublic=body.namePublic===undefined?(Number(row.name_public)===1?1:0):(body.namePublic===true||body.namePublic===1?1:0);
  const plan={patch:{status:'approved',species,lat:coordinate.lat,lon:coordinate.lon,public_lat:publicCoordinate.lat,public_lon:publicCoordinate.lon,site_id:siteId,observed_on:observedOn,name_public:namePublic,decided_at:now,admin_note},result:{...base,status:'approved',by:admin.email}};
  if(!disclosureEnabled(env))return plan;
  plan.disclosure=await planDisclosure(db,body,row,plan.patch);
  if(plan.disclosure.choice!=='open')Object.assign(plan.patch,{status:'pending',pending_public:0,spot_key:null});
  Object.assign(plan.result,{status:plan.patch.status,disclosure:plan.disclosure});
  return plan;
}
