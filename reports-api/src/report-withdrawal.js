import { WorkerError, ipHash, isLocationHidden, isLocationRestricted, isProtectedSpeciesReport, isUnclassifiedSpecies, sha256Hex, speciesNamesOf } from './shared.js';
import { applicationDb, assertion, clearAssertion, first } from './canonical/data.js';

export const reportWithdrawalEnabled = env => env.REPORTS_OWNER_WITHDRAWAL === 'true';

function proof(token) {
  return typeof token === 'string' && /^[0-9a-f]{64}$/.test(token)
    ? sha256Hex('birdmap:report-withdrawal:v1:' + token) : null;
}

export async function submissionProof(body, env) {
  if (!reportWithdrawalEnabled(env) || body?.withdrawalCode === undefined) return null;
  const hash = await proof(body.withdrawalCode);
  if (!hash) throw new WorkerError('WITHDRAWAL_CODE_INVALID', '제보 철회 코드 형식을 확인해 주세요.', 400);
  return hash;
}

export function saveProof(db, id, hash) {
  return db.prepare('INSERT INTO report_owner_proofs(report_id,proof_hash) VALUES (?,?)').bind(id, hash);
}

export async function checkReplayProof(db, id, hash) {
  if (hash && !await first(db, 'SELECT 1 FROM report_owner_proofs WHERE report_id=? AND proof_hash=?', id, hash)) {
    throw new WorkerError('IDEMPOTENCY_CONFLICT', '같은 접수 번호의 철회 코드가 일치하지 않습니다.', 409);
  }
}

const activeWithdrawal = column => `(SELECT ${column} FROM report_owner_withdrawals w
  WHERE w.report_id=reports.id AND NOT EXISTS
  (SELECT 1 FROM report_owner_restorations b WHERE b.report_id=w.report_id))`;
export const ownerWithdrawalColumns = `${activeWithdrawal('withdrawn_at')} AS owner_withdrawn_at,
  ${activeWithdrawal('previous_status')} AS owner_previous_status`;

// A withdrawn report gives up its duplicate key so a corrected report can be
// submitted. The key is unique per report and never a valid SHA-256 hex.
export const releasedDedupe = id => 'withdrawn:' + id;

// Abuse brake for the unauthenticated withdraw endpoint: failed attempts per IP
// hash, before any D1 read. Proofs are 256-bit, so this only bounds load.
// Each attempt takes a slot before the lookup (a parallel burst cannot slip
// past) and gives it back unless it failed on the code (401/403).
// ponytail: isolate-local like fieldReadInput; add a Cloudflare rate-limit rule if abuse spans isolates.
export const WITHDRAW_FAILURE_MAX = 10, WITHDRAW_WINDOW_MS = 10 * 60 * 1000;
const failures = new Map();
export async function withdrawalBrake(request, env, now = Date.now()) {
  const key = await ipHash(request.headers.get('CF-Connecting-IP') || '', env.REPORT_IP_SALT);
  let seen = failures.get(key);
  if (!seen || now - seen.at >= WITHDRAW_WINDOW_MS) {
    if (!seen && failures.size >= 2048) failures.delete(failures.keys().next().value);
    failures.set(key, seen = { at: now, n: 0 });
  }
  if (seen.n >= WITHDRAW_FAILURE_MAX) {
    throw new WorkerError('WITHDRAWAL_RATE_LIMITED', '철회 확인에 여러 번 실패했습니다. 10분 뒤 다시 시도해 주세요.', 429);
  }
  seen.n++;
  return failed => { if (!failed && seen.n > 0) seen.n--; };
}

// A dependent approval still counts after its original map point is withdrawn.
// Its own point was never displayed, so publish only a coarse public grid cell.
export function withdrawnAnchorColumn(env) {
  if (!reportWithdrawalEnabled(env)) return '0 AS withdrawn_anchor';
  return `EXISTS(SELECT 1 FROM report_owner_withdrawals w JOIN reports parent ON parent.id=w.report_id
    WHERE w.report_id=reports.spot_key AND w.previous_status='approved'
    AND parent.spot_key IS NULL AND parent.public_lat IS NULL AND parent.public_lon IS NULL
    AND NOT EXISTS(SELECT 1 FROM report_owner_restorations b WHERE b.report_id=w.report_id)) AS withdrawn_anchor`;
}

export function keepDependentMapReports(rows) {
  const cell = coordinate => (Math.floor(coordinate * 10) + 0.5) / 10;
  return rows.map(row => {
    if (!row.withdrawn_anchor || isLocationHidden(row) || isLocationRestricted(row)) return row;
    const species = speciesNamesOf(row);
    if (species.some(isUnclassifiedSpecies) || isProtectedSpeciesReport({ speciesText: row.species, species })) return row;
    const lat = cell(row.lat), lon = cell(row.lon);
    return { ...row, spot_key: null, public_lat: lat === row.lat && lon === row.lon ? lat - 0.1 : lat, public_lon: lon };
  });
}

export async function withdrawReport(binding, id, token) {
  const hash = await proof(token);
  if (!hash) throw new WorkerError('WITHDRAWAL_CODE_REQUIRED', '제보 철회 코드가 필요합니다.', 401);
  const db = applicationDb(binding), operation = crypto.randomUUID(), now = new Date().toISOString();
  const owns = `FROM report_owner_proofs p JOIN reports r ON r.id=p.report_id
    LEFT JOIN report_owner_withdrawals w ON w.report_id=p.report_id
    LEFT JOIN report_owner_restorations b ON b.report_id=p.report_id
    WHERE p.report_id=? AND p.proof_hash=?`;
  const owner = await first(db, `SELECT w.withdrawn_at,b.restored_at ${owns}`, id, hash);
  if (!owner) throw new WorkerError('REPORT_OWNERSHIP_REQUIRED', '접수 번호와 철회 코드를 확인해 주세요.', 403);
  const duplicate = () => ({ ok: true, id, status: 'withdrawn', publicVisibility: 'not_published' });
  if (owner.restored_at) throw new WorkerError('WITHDRAWAL_CODE_RETIRED', '관리자가 복구한 기록입니다. 변경이 필요하면 관리자에게 문의해 주세요.', 409);
  if (owner.withdrawn_at) return duplicate();

  const active = 'EXISTS(SELECT 1 FROM report_owner_withdrawals WHERE report_id=?1 AND operation_id=?3)';
  const auditCheck = 'NOT EXISTS(SELECT 1 FROM report_owner_withdrawals WHERE operation_id=?) OR changes()=1';
  const key = 'owner-withdraw:' + operation;
  const results = await db.batch([
    db.prepare(`INSERT INTO report_owner_withdrawals(report_id,operation_id,previous_status,withdrawn_at,dedupe_hash)
      SELECT r.id,?1,r.status,?2,r.dedupe_hash FROM report_owner_proofs p JOIN reports r ON r.id=p.report_id
      WHERE p.report_id=?3 AND p.proof_hash=?4
      AND NOT EXISTS(SELECT 1 FROM report_owner_withdrawals WHERE report_id=p.report_id)`).bind(operation, now, id, hash),
    db.prepare(`UPDATE checklists SET status='rejected',pending_public=0,decided_at=?2,updated_at=?2,revision=revision+1,
      compat_dedupe_hash=?4 WHERE checklist_id=?1 AND ${active}`).bind(id, now, operation, releasedDedupe(id)),
    assertion(db, key, auditCheck, [operation]), clearAssertion(db, key),
    db.prepare(`UPDATE reports SET status='rejected',pending_public=0,decided_at=?2,dedupe_hash=?4 WHERE id=?1 AND ${active}`).bind(id, now, operation, releasedDedupe(id)),
    assertion(db, key, auditCheck, [operation]), clearAssertion(db, key),
    db.prepare(`INSERT INTO audit_log(audit_id,actor_id,action,target_type,target_id,request_id,request_fingerprint,event_count,created_at)
      SELECT 'owner:'||operation_id,'report_owner','owner_withdraw','checklist',report_id,operation_id,?2,0,withdrawn_at
      FROM report_owner_withdrawals WHERE operation_id=?1`).bind(operation, await sha256Hex(operation)),
    db.prepare(`SELECT w.withdrawn_at,b.restored_at ${owns}`).bind(id, hash),
  ]);
  const final = results.at(-1)?.results?.[0];
  if (!final?.withdrawn_at || final.restored_at) throw new WorkerError('WITHDRAWAL_CONFLICT', '제보 상태가 바뀌었습니다. 다시 확인해 주세요.', 409);
  return duplicate();
}
