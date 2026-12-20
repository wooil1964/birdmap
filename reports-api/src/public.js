import { reportWithdrawalEnabled, submissionProof, withdrawReport, withdrawalBrake, withdrawnAnchorColumn, keepDependentMapReports } from './report-withdrawal.js';
import { strictWriterDb } from './writer-fence.js';
import { memberChannel } from './member-channel.js';
// 공개 제보 접수 Worker.
// - POST /reports              로그인 없이 누구나 제보한다. 항상 status='pending' 으로만 들어간다.
// - GET  /reports/approved     승인된 제보의 종과 공개 좌표만 내보낸다(붉은 점).
// - GET  /reports/pending      자동 공개 판정을 통과한 일반종 대기 제보만 '미검증'으로 내보낸다. 그 밖의 대기 제보는 비공개.
// - GET  /reports/site/<id>    그 탐조지에 연결된 승인 제보의 출현 이력만 내보낸다(좌표 없음).
// - GET  /reports/<id>/status  제보자가 자기 접수 상태만 확인한다(종·좌표는 돌려주지 않는다).
// 승인·수정·반려 기능은 이 Worker 에 없다. 관리자 API 는 별도 Worker(admin.js)에 있다.

import {
  WorkerError,
  approximateCoordinate,
  isLocationRestricted,
  LOCATION_HIDDEN_SQL,
  isSensitiveReport,
  isUnclassifiedSpecies,
  kstDateString,
  receiptPayload,
  splitSpecies,
  RATE_DAY_MAX,
  RATE_WINDOW_MAX,
  RATE_WINDOW_MINUTES,
  dedupeHash,
  errorResponse,
  allowedOrigin,
  ipHash,
  jsonResponse,
  preflightResponse,
  publicPayload,
  rethrowIfFrozen,
  sha256Hex,
  validateReport,
  verifyTurnstile,
} from "./shared.js";
import { assertWriteGate, internalCapability, publicCapability } from "./canonical/control.js";
import { quickInput, replayQuick, persistQuick } from "./canonical/persistence.js";
import { applicationDb } from "./canonical/data.js";
import { shadowRead } from "./canonical/shadow.js";
import { notifyNewReport } from "./notify.js";
import { handleFieldUpdates } from "./field-updates.js";
import { assertFieldServiceActive } from './field-retirement.js';
import { handlePublicationRead, publicationAnchor } from "./publication.js";
import { BIRDING_ISSUE_CRON, birdingIssueDiscoveryEnabled, birdingIssueUpdatesEnabled, publishBirdingIssues, recordBirdingIssueFailure } from "./birding-issues.js";
import { discoverBirdingIssues } from "./birding-issue-discovery.js";
import { locationEvidenceColumns } from "./location-evidence.js";
import { siteHistoryStatement, boundedSiteHistoryPayload } from "./site-history.js";
import { AUTO_DECISION_SQL, HOLD_REASONS, autoPublicEnabled, capGuard, classifySubmission, submissionReview, unverifiedPayload, unverifiedReadsEnabled, unverifiedStatement } from "./autopublic.js";

// Emergency switch (deploy-time var): close every public read, including the
// permission head, while submissions, receipts/status, capability and the admin
// peer check stay open. Open pages lose their permission and clear on the next check.
export function assertPublicReadsOpen(env,request,url) {
 if(env.REPORTS_PUBLIC_READS_CLOSED!=='true')return;
 const p=url.pathname,open=(request.method==='POST'&&(p==='/reports'||/^\/reports\/[0-9a-f-]{36}\/withdraw$/.test(p)))||(request.method==='GET'&&(p==='/reports/capabilities'||/^\/reports\/[0-9a-f-]{36}\/status$/.test(p)));
 if(open)return;
 const error=new WorkerError('PUBLIC_READS_CLOSED','공개 자료를 잠시 닫았습니다. 잠시 후 다시 시도해 주세요.',503);error.retryAfter=60;throw error;
}
function reportReceipt(request,env,body,status=201) {
 return jsonResponse(request,env,receiptPayload(body),status);
}
const MAX_BODY_BYTES = 4096;
// 탐조지별 출현 이력을 한 번에 가져올 건수. 화면은 5건부터 보여 준다.
const SITE_HISTORY_DEFAULT = 5;
const SITE_HISTORY_MAX = 50;
const SITE_HISTORY_PATH = "/reports/site/";
// siteData 의 탐조지 id 형식.
const SITE_ID = /^[0-9A-Za-z_-]{1,16}$/;

function database(env) {
  if (!env?.REPORTS_DB) {
    throw new WorkerError(
      "NOT_CONFIGURED",
      "제보 접수가 아직 설정되지 않았습니다.",
      503,
    );
  }
  return strictWriterDb(env.REPORTS_DB,env.REPORTS_PUBLICATION_REQUIRED==='true');
}

async function readJsonBody(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    throw new WorkerError("BODY_TOO_LARGE", "제보 내용이 너무 깁니다.", 413);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new WorkerError("BODY_INVALID", "제보 내용을 읽을 수 없습니다.", 400);
  }
}

// 같은 IP 해시의 최근 접수 건수로 제출 횟수를 제한한다.
async function enforceRateLimit(db, hash, now) {
  const windowStart = new Date(
    now.getTime() - RATE_WINDOW_MINUTES * 60 * 1000,
  ).toISOString();
  const dayStart = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN received_at >= ?2 THEN 1 ELSE 0 END) AS recent,
         SUM(CASE WHEN received_at >= ?3 THEN 1 ELSE 0 END) AS daily
       FROM reports WHERE ip_hash = ?1 AND received_at >= ?3`,
    )
    .bind(hash, windowStart, dayStart)
    .all();
  const recent = Number(results?.[0]?.recent || 0);
  const daily = Number(results?.[0]?.daily || 0);
  if (recent >= RATE_WINDOW_MAX || daily >= RATE_DAY_MAX) {
    throw new WorkerError(
      "RATE_LIMITED",
      "제보가 너무 잦습니다. 잠시 후 다시 시도해 주세요.",
      429,
    );
  }
}

async function handleCanonicalSubmit(request,env,ctx,member=null) {
  const binding=database(env),db=applicationDb(binding);
  const body=await readJsonBody(request),{report,input}=quickInput(body);
  const proofHash=await submissionProof(body,env);
  const saved=await replayQuick(db,body.request_id,input,env,proofHash);
  if(saved)return reportReceipt(request,env,{...saved,ownerWithdrawal:!!proofHash},201);
  const now=new Date(),ip=member?'':request.headers.get('CF-Connecting-IP')||'';
  // R14: the member channel limits per member (an opaque reference from the member Worker), never per shared IP
  const hash=await ipHash(member?'member:'+member.ref:ip,env.REPORT_IP_SALT);
  try {
    await enforceRateLimit(db,hash,now);
    if(!member)await verifyTurnstile(body.turnstileToken,ip,env.TURNSTILE_SECRET_KEY,(url,options)=>fetch(url,{...options,signal:AbortSignal.timeout(8000)}),body.request_id);
  } catch(error) {
    // A concurrent call may have committed while a single-use CAPTCHA was being verified.
    const committed=await replayQuick(db,body.request_id,input,env,proofHash);
    if(committed)return reportReceipt(request,env,{...committed,ownerWithdrawal:!!proofHash},201);
    throw error;
  }
  // 승인 전 공개는 자동 판정(일반종 허용 목록 등)을 통과한 경우뿐이다. 스위치가 꺼져 있으면 현행과 같다(전부 비공개).
  // 가림점은 접수 때 한 번 만들고, 자동 공개·승인 후 공개 모두 그 점만 쓴다.
  const id=body.request_id,hide=report.hideLocation,approx=hide?approximateCoordinate(report.lat,report.lon):{lat:report.lat,lon:report.lon};
  const dedupe=await dedupeHash(report),tokenHash=await sha256Hex(member?'member:'+id:body.turnstileToken);
  // 판정 결과 하나로 접수증·reports·판정 기록을 함께 만든다(셋이 항상 같은 판정을 담는다).
  const build=auto=>{
    const open=!!auto?.eligible;
    const accepted={ok:true,id,status:'pending',publicVisibility:open&&unverifiedReadsEnabled(env)?'public_unverified':'withheld',...(auto&&!open?{holdReasons:auto.reasons}:{})};
    const row={id,status:'pending',species:report.speciesText,lat:report.lat,lon:report.lon,public_lat:hide?approx.lat:null,public_lon:hide?approx.lon:null,
      approx_lat:approx.lat,approx_lon:approx.lon,pending_public:open?1:0,observed_on:report.observedOn,received_at:now.toISOString(),decided_at:null,
      bird_count:report.birdCount,reporter:report.reporter,note:report.note,admin_note:null,site_id:null,name_public:report.namePublic,spot_key:null,ip_hash:hash,dedupe_hash:dedupe};
    return {accepted,row,options:{env,proofHash,review:auto?submissionReview(id,row.received_at,auto):null,cap:open?capGuard(env,hash,now,report,id):null}};
  };
  let auto=autoPublicEnabled(env)?await classifySubmission(db,env,report,hash,now):null;
  let {accepted,row,options}=build(auto),result;
  // Only the hash of the verified token reaches the database (redemption guard, same batch as the write).
  try {
    result=await persistQuick(binding,row,input,accepted,tokenHash,options);
  } catch(error) {
    if(error?.code!=='AUTO_PUBLIC_CAP_RACE')throw error;
    // 동시 접수로 하루 한도가 먼저 찼다: 앞선 batch 는 통째로 롤백됐으므로 같은 요청을 검토 대기로 한 번만 다시 저장한다.
    // 사유 = 다시 판정한 사유 + 저장 실패 시점에 DB 에서 확인한 한도 사유(가장 정확한 쪽을 함께 남긴다).
    const again=await classifySubmission(db,env,report,hash,now),reasons=new Set([...again.reasons,...error.holdReasons]);
    auto={eligible:false,reasons:HOLD_REASONS.filter(r=>reasons.has(r))};
    ({accepted,row,options}=build(auto));
    result=await persistQuick(binding,row,input,accepted,tokenHash,options);
  }
  // persistQuick returns this same object only when this call committed the row; replays build a new object.
  // So the admin alert fires once per report id, after the save, and never delays or fails the receipt.
  if(result===accepted) {
    const job=notifyNewReport(row,env);
    if(ctx?.waitUntil)ctx.waitUntil(job);else await job;
  }
  return reportReceipt(request,env,{...result,ownerWithdrawal:!!proofHash},201);
}

async function handleSubmit(request, env, dual=false, ctx, member=null) {
  if(dual)return handleCanonicalSubmit(request,env,ctx,member);
  if(member)throw new WorkerError('MEMBER_CHANNEL_UNAVAILABLE','회원 제보 경로는 현재 쓰기 방식에서 쓸 수 없습니다.',503);
  const db = database(env);
  const now = new Date();
  const body = await readJsonBody(request);
  const report = validateReport(body, now);

  const ip = request.headers.get("CF-Connecting-IP") || "";
  const hash = await ipHash(ip, env.REPORT_IP_SALT);
  await enforceRateLimit(db, hash, now);

  // 사람이 보낸 요청인지 먼저 확인한 뒤에만 저장한다.
  await verifyTurnstile(body?.turnstileToken, ip, env.TURNSTILE_SECRET_KEY);

  const id = crypto.randomUUID();
  // 승인 전 지도에 올릴 대략 좌표. 실제 좌표는 관리자만 본다.
  const approx = approximateCoordinate(report.lat, report.lon);
  // 모든 제보는 관리자 승인 전까지 비공개다.
  const pendingPublic = 0;
  try {
    await db
      .prepare(
        `INSERT INTO reports
           (id, status, species, lat, lon, observed_on, received_at,
            bird_count, reporter, note, ip_hash, dedupe_hash, name_public,
            approx_lat, approx_lon, pending_public, public_lat, public_lon)
         VALUES (?1, 'pending', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)`,
      )
      .bind(
        id,
        report.speciesText,
        report.lat,
        report.lon,
        report.observedOn,
        now.toISOString(),
        report.birdCount,
        report.reporter,
        report.note,
        hash,
        await dedupeHash(report),
        report.namePublic,
        approx.lat,
        approx.lon,
        pendingPublic,
        // 위치 가리기: 승인 뒤에도 같은 대략 좌표를 쓰도록 공개 좌표로도 저장한다.
        report.hideLocation ? approx.lat : null,
        report.hideLocation ? approx.lon : null,
      )
      .run();
  } catch (error) {
    rethrowIfFrozen(error);
    if (/UNIQUE|constraint/i.test(String(error?.message))) {
      throw new WorkerError(
        "DUPLICATE_REPORT",
        "같은 종·위치·날짜의 제보가 이미 접수되어 있습니다.",
        409,
      );
    }
    throw error;
  }

  return reportReceipt(request, env, {ok:true,id,status:'pending',publicVisibility:'withheld'}, 201);
}

// 대기 제보는 자동 공개 판정을 통과하고 지금도 재판정을 통과하는 것만 미검증으로 내보낸다.
// 과거 pending_public 값만 있는 행·스위치 꺼짐은 빈 목록이다.
async function handlePending(request, env) {
  const db=database(env),now=new Date();
  const rows=unverifiedReadsEnabled(env)?(await unverifiedStatement(db,locationEvidenceColumns(env)).all()).results:[];
  return jsonResponse(request,env,{
    ok:true,generatedAt:now.toISOString(),spots:unverifiedPayload(rows,env,now),
  },200,{'Cache-Control':'no-store'});
}

// 탐조지(siteData.id)에 연결된 승인 제보의 출현 이력.
// 관리자가 site_id 를 지정한 제보만 나온다. 좌표는 한 건도 내보내지 않으므로
// 민감종의 지점이 지역별 이력을 통해 간접 노출되지 않는다.
// 전체를 한 번에 주지 않고 limit/offset 으로 필요한 범위만 준다.
async function handleSiteHistory(request, env, siteId, url) {
  const db = database(env);
  const limit = Math.min(
    SITE_HISTORY_MAX,
    Math.max(1, Number(url.searchParams.get("limit")) || SITE_HISTORY_DEFAULT),
  );
  const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
  // Filter location associations before counts and pagination, including hidden locations.
  const {results}=await siteHistoryStatement(db,env,siteId).all();
  return jsonResponse(request,env,{ok:true,siteId,...boundedSiteHistoryPayload(results,limit,offset)},200,{'Cache-Control':'no-store'});
}

// 제보자가 접수 번호로 자기 제보의 처리 상태만 확인한다.
// 종·좌표·제보자·메모는 돌려주지 않는다.
async function handleStatus(request, env, id) {
  const db = database(env);
  const row = await db
    .prepare(
      `SELECT id, species, note, lat, lon, public_lat, public_lon, observed_on, bird_count, ${locationEvidenceColumns(env)}, status, pending_public, received_at, decided_at,
              ${unverifiedReadsEnabled(env) ? AUTO_DECISION_SQL : 'NULL AS auto_decision'}
         FROM reports WHERE id = ?1`,
    )
    .bind(id)
    .first();
  if (!row) {
    throw new WorkerError("NOT_FOUND", "접수 번호를 찾을 수 없습니다.", 404);
  }
  const visibility =
    row.status === "pending" && unverifiedPayload([row], env).length === 1
      ? "public_unverified"
      : isLocationRestricted(row) && row.status !== "rejected"
      ? "withheld"
      : row.status === "approved"
      ? "approved"
      : row.status === "rejected"
        ? "not_published"
        : "withheld";
  return jsonResponse(
    request,
    env,
    {
      ok: true,
      id,
      // An owner withdrawal reads as an ordinary rejection: the receipt ID alone
      // (public for approved reports) must not reveal that the reporter withdrew.
      status: row.status,
      publicVisibility: visibility,
      receivedAt: row.received_at,
      decidedAt: row.decided_at,
    },
    200,
    { "Cache-Control": "no-store" },
  );
}

async function handleApproved(request, env) {
  const db = database(env);
  const { results } = await db
    .prepare(
      // spot_key 가 있는 행은 다른 지점의 이력으로만 붙고 자기 점을 갖지 않는다.
      `SELECT id, species, note, lat, lon, public_lat, public_lon, ${locationEvidenceColumns(env)},
              observed_on, reporter, name_public, spot_key, ${withdrawnAnchorColumn(env)}
         FROM reports WHERE status = 'approved'
        ORDER BY observed_on DESC, received_at DESC`,
    )
    .all();
  return jsonResponse(
    request,
    env,
    { ok: true, generatedAt: new Date().toISOString(), ...publicPayload(keepDependentMapReports(results||[])) },
    200,
    { "Cache-Control": "no-store" },
  );
}

// '이번주 어디 갈까' 추천 가점용. 관리자가 site_id 를 지정한 최근 승인 제보를
// 탐조지별로 묶어 가장 최근 관찰일과 고유 종 목록만 내보낸다.
// 위치를 가린 제보, 번식/미확인 종명, 비번식 확인 없는 오래된 보호종 제보를 제외한다.
// 좌표·제보자·설명은 내보내지 않는다. 메모(note)는 번식 판정에만 쓰고 응답에 넣지 않는다.
const RECENT_SITES_DEFAULT_DAYS = 14;
const RECENT_SITES_MAX_DAYS = 30;

async function handleRecentSites(request, env, url) {
  const db = database(env);
  const days = Math.min(
    RECENT_SITES_MAX_DAYS,
    Math.max(1, Math.floor(Number(url.searchParams.get("days")) || RECENT_SITES_DEFAULT_DAYS)),
  );
  const now = new Date();
  const today = kstDateString(now);
  const since = kstDateString(new Date(now.getTime() - days * 86400000));
  const { results } = await db
    .prepare(
      `SELECT site_id, species, observed_on, note, lat, lon, ${locationEvidenceColumns(env)}
         FROM reports
        WHERE status = 'approved' AND site_id IS NOT NULL AND site_id <> ''
          AND observed_on >= ?1 AND observed_on <= ?2
          AND NOT ${LOCATION_HIDDEN_SQL}
        ORDER BY observed_on DESC, received_at DESC, id DESC`,
    )
    .bind(since, today)
    .all();
  const bySite = new Map();
  for (const row of results || []) {
    const species = splitSpecies(row.species);
    if (isLocationRestricted(row)) continue;
    const siteId = String(row.site_id);
    if (!bySite.has(siteId)) bySite.set(siteId, { siteId, latestDate: row.observed_on, species: [] });
    const site = bySite.get(siteId);
    // 최신순이라 첫 행이 가장 최근 관찰일이다. 같은 종 반복 제보는 한 번만 센다. 분류 미확인 이름은 종수에서 뺀다.
    for (const name of species) if (!isUnclassifiedSpecies(name) && !site.species.includes(name)) site.species.push(name);
  }
  return jsonResponse(
    request,
    env,
    { ok: true, days, since, today, sites: [...bySite.values()] },
    200,
    { "Cache-Control": "no-store" },
  );
}

// '이번 달 기여자'. 관찰일(observed_on) 기준의 월간 집계만 내보낸다.
// approvedReports 는 이름 공개 여부와 무관한 모든 승인 제보 수이고,
// contributors 는 승인 + 이름 공개 동의 + 이름이 있는 제보만 reporter 별로 센다.
// 종·좌표·탐조지·제보 ID·메모는 질의에도 응답에도 없다. 민감종도 건수에는 들어간다.
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

async function handleMonthlyContributors(request, env, url) {
  const raw = url.searchParams.get("month");
  const month = raw === null ? kstDateString(new Date()).slice(0, 7) : raw;
  if (!MONTH_PATTERN.test(month)) {
    return jsonResponse(request, env, { error: "invalid_month" }, 400);
  }
  const [year, mon] = month.split("-").map(Number);
  const start = month + "-01";
  const end = (mon === 12 ? year + 1 + "-01" : year + "-" + String(mon + 1).padStart(2, "0")) + "-01";
  const db = database(env);
  const total = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM reports WHERE status = 'approved' AND observed_on >= ?1 AND observed_on < ?2",
    )
    .bind(start, end)
    .first();
  const { results } = await db
    .prepare(
      "SELECT reporter, COUNT(*) AS n FROM reports " +
        "WHERE status = 'approved' AND name_public = 1 AND reporter IS NOT NULL AND TRIM(reporter) != '' " +
        "AND observed_on >= ?1 AND observed_on < ?2 GROUP BY reporter ORDER BY n DESC, reporter ASC",
    )
    .bind(start, end)
    .all();
  const contributors = (results || []).map((row) => ({ name: row.reporter, count: Number(row.n) }));
  return jsonResponse(
    request,
    env,
    {
      month,
      approvedReports: Number(total?.n || 0),
      publicContributors: contributors.length,
      contributors,
    },
    200,
    { "Cache-Control": "no-store" },
  );
}

export async function handleLegacyRequest(request, env, ctx) {
  try {
    if(request.method==='GET'&&new URL(request.url).pathname==='/_internal/reports-capability')return await internalCapability(request,env,'public');
    const member = await memberChannel(request, env, new URL(request.url)); // R14
    if (!member && !allowedOrigin(request, env)) {
      throw new WorkerError(
        "ORIGIN_NOT_ALLOWED",
        "Origin is not allowed",
        403,
      );
    }
    if (request.method === "OPTIONS") {
      return preflightResponse(request, env, "GET, POST, OPTIONS");
    }
    const url = new URL(request.url);
    assertPublicReadsOpen(env, request, url);
    assertFieldServiceActive(env, url.pathname);
    const publicationResponse=await handlePublicationRead(request,env,url);
    if(publicationResponse)return publicationResponse;
    if(request.method==='GET'&&url.pathname==='/reports/capabilities')return publicCapability(request,env);
    if (request.method === "GET" && url.pathname === "/reports/approved") {
      return await handleApproved(request, env);
    }
    if (request.method === "GET" && url.pathname === "/reports/pending") {
      return await handlePending(request, env);
    }
    if (request.method === "GET" && url.pathname === "/reports/recent-sites") {
      return await handleRecentSites(request, env, url);
    }
    // 현장소식은 reports 와 별도 테이블·별도 경로다. 경로가 맞지 않으면 null 이라 아래 기존 라우팅이 그대로 이어진다.
    if(request.method==='POST'&&/^\/field-updates(?:\/[0-9a-f-]{36}\/(?:status|confirm|delete))?$/.test(url.pathname)) {
      await assertWriteGate(env,'public');
      if(env.REPORTS_PUBLICATION_REQUIRED==='true'){
        let state;try{state=await database(env).prepare('SELECT write_frozen FROM public_publication_state WHERE id=1').first();}catch{}
        if(!state||state.write_frozen!==0)throw new WorkerError('WRITE_MAINTENANCE','현장소식 쓰기를 잠시 중지했습니다.',503);
      }
    }
    const fieldResponse = await handleFieldUpdates(request, env, url, { database, readJsonBody });
    if (fieldResponse) return fieldResponse;
    if (request.method === "GET" && url.pathname === "/contributors/monthly") {
      return await handleMonthlyContributors(request, env, url);
    }
    if (url.pathname.startsWith(SITE_HISTORY_PATH)) {
      const siteId = decodeURIComponent(url.pathname.slice(SITE_HISTORY_PATH.length));
      if (!SITE_ID.test(siteId)) {
        throw new WorkerError("SITE_ID_INVALID", "탐조지 ID 형식이 아닙니다.", 400);
      }
      if (request.method !== "GET") {
        return jsonResponse(
          request,
          env,
          {
            ok: false,
            error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" },
          },
          405,
          { Allow: "GET, OPTIONS" },
        );
      }
      return await handleSiteHistory(request, env, siteId, url);
    }
    const withdrawal = /^\/reports\/([0-9a-f-]{36})\/withdraw$/.exec(url.pathname);
    if (withdrawal && request.method === 'POST' && reportWithdrawalEnabled(env)) {
      if (!await assertWriteGate(env, 'public')) throw new WorkerError('WITHDRAWAL_UNAVAILABLE','제보 철회를 잠시 이용할 수 없습니다.',503);
      const settle = await withdrawalBrake(request, env);
      let failed = false;
      try {
        const body = await readJsonBody(request);
        return jsonResponse(request, env, await withdrawReport(database(env), withdrawal[1], body?.withdrawalCode), 200, {'Cache-Control':'no-store'});
      } catch (error) {
        failed = error?.status === 401 || error?.status === 403;
        throw error;
      } finally { settle(failed); }
    }
    const status = /^\/reports\/([0-9a-f-]{36})\/status$/.exec(url.pathname);
    if (status) {
      if (request.method !== "GET") {
        return jsonResponse(
          request,
          env,
          {
            ok: false,
            error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" },
          },
          405,
          { Allow: "GET, OPTIONS" },
        );
      }
      return await handleStatus(request, env, status[1]);
    }
    if (request.method === "POST" && url.pathname === "/reports") {
      return await handleSubmit(request, env, await assertWriteGate(env,'public'), ctx, member);
    }
    if (
      url.pathname !== "/reports" &&
      url.pathname !== "/reports/approved" &&
      url.pathname !== "/reports/pending" &&
      url.pathname !== "/reports/recent-sites" &&
      url.pathname !== "/contributors/monthly"
    ) {
      throw new WorkerError("NOT_FOUND", "Unknown endpoint", 404);
    }
    return jsonResponse(
      request,
      env,
      {
        ok: false,
        error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" },
      },
      405,
      { Allow: "GET, POST, OPTIONS" },
    );
  } catch (error) {
    return errorResponse(request, env, error);
  }
}

export async function handleRequest(request,env,ctx) {
  const response=await handleLegacyRequest(request,env,ctx);
  const path=new URL(request.url).pathname;
  if(request.method==='GET'&&env.REPORTS_SHADOW_READ==='true'&&(/^\/reports\/(approved|pending)$/.test(path)||path.startsWith('/reports/site/')||/^\/reports\/[0-9a-f-]{36}\/status$/.test(path))) {
    const job=shadowRead(request.clone(),env,response.clone(),handleLegacyRequest);
    if(ctx?.waitUntil)ctx.waitUntil(job);else await job;
  }
  return response;
}

export async function handleScheduled(controller, env) {
  // Updates and display are separate switches: stopping updates keeps the cards.
  if (!birdingIssueUpdatesEnabled(env) || controller.cron !== BIRDING_ISSUE_CRON) return;
  const today = kstDateString();
  if (kstDateString(new Date(controller.scheduledTime)) !== today) return;
  const runId = crypto.randomUUID(), startedAt = new Date().toISOString();
  let db, sourceResults;
  try {
    db = env.REPORTS_DB.withSession("first-primary");
    // External discovery never throws; its failure is recorded and the run continues.
    sourceResults = [await discoverBirdingIssues(db, today, { enabled: birdingIssueDiscoveryEnabled(env) })];
    const authority = await publicationAnchor(env.REPORTS_DB, { nonce: crypto.randomUUID().replaceAll("-", "") });
    await publishBirdingIssues(db, today, authority, runId, { startedAt, sourceResults });
  } catch (error) {
    const code = ['BIRDING_ISSUES_AUTHORITY_CHANGED', 'BIRDING_ISSUES_CANDIDATE_LIMIT'].includes(error?.message)
      ? error.message : 'BIRDING_ISSUES_SCHEDULE_FAILED';
    try {
      await recordBirdingIssueFailure(db, today, runId, code, { startedAt, sourceResults });
    } catch {
      // Cloudflare scheduled-event logs remain available when D1 is down.
      console.error('BIRDING_ISSUES_D1_HISTORY_UNAVAILABLE', today, code);
    }
    throw new Error("BIRDING_ISSUES_SCHEDULE_FAILED");
  }
}

export default { fetch: handleRequest, scheduled: handleScheduled };
