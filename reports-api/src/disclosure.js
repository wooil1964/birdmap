// R19-4: the approval itself carries the staff decision on what members may see. Off unless REPORTS_DISCLOSURE is "true".
//   open    -> status 'approved' (exactly the former approval)
//   limited -> members see species, day and region, never the place
//   held    -> reviewed, shown to nobody
// limited / held keep status 'pending', which every public read, statistic and issue of this Worker (and of its earlier
// versions) already leaves out; the member server reads the decision from the append-only reviews row.
import { WorkerError, containsProtectedName, isProtectedSpeciesReport, isUnclassifiedSpecies, reportBreedingStatus, splitSpecies } from './shared.js';
import { locationEvidenceColumns } from './location-evidence.js';

export const DISCLOSURES = ['open', 'limited', 'held'];
export const disclosureEnabled = env => env?.REPORTS_DISCLOSURE === 'true';
// The latest decision of one report: json [reason_code, created_at], 'disclose:<choice>' only while no later action ended it.
export const disclosureSql = id => `(SELECT json_array(dv.reason_code,dv.created_at) FROM reviews dv WHERE dv.checklist_id=${id} AND dv.sighting_id IS NULL
  AND (dv.reason_code GLOB 'disclose:*' OR dv.reason_code GLOB 'reject*' OR dv.reason_code IN ('unpublish','approve','link','owner_withdrawal_restored'))
  ORDER BY dv.sequence DESC LIMIT 1)`;
export const disclosureHistorySql = id => `(SELECT json_group_array(json_object('choice',substr(reason_code,10),'by',actor_id,'at',created_at,'ground',ground)) FROM (SELECT
  h.reason_code,h.actor_id,h.created_at,json_extract(h.note,'$.result.disclosure.ground') AS ground FROM reviews h WHERE h.checklist_id=${id} AND h.reason_code GLOB 'disclose:*' AND h.sighting_id IS NULL ORDER BY h.sequence))`;
export function disclosureOf(value) {
  let v; try { v = JSON.parse(value); } catch {}
  const choice = typeof v?.[0] === 'string' && v[0].startsWith('disclose:') ? v[0].slice(9) : null;
  return DISCLOSURES.includes(choice) ? { choice, at: v[1] } : null;
}
// Why an open decision needs a written ground: a protected or an unresolved name in the report.
export function needsGround(species) {
  const names = splitSpecies(species);
  return isProtectedSpeciesReport({ species: names, speciesText: species }) || names.some(n => isUnclassifiedSpecies(n) || containsProtectedName(n));
}
export async function planDisclosure(db, body, row, after) {
  const choice = body.disclosure, ground = String(body.ground || '').trim();
  if (!DISCLOSURES.includes(choice)) throw new WorkerError('DISCLOSURE_REQUIRED', '공개, 위치 제한 공개, 공개 보류 중 하나를 선택해 주세요.', 400);
  const now = await db.prepare(`SELECT ${locationEvidenceColumns({ REPORTS_WRITE_MODE: 'CANONICAL_DUAL_WRITE' })},${disclosureSql('reports.id')} AS disclosure FROM reports WHERE id=?1`).bind(row.id).first();
  if (choice !== 'held' && reportBreedingStatus({ ...row, ...after, ...now }) === 'breeding') {
    throw new WorkerError('PROTECTION_POLICY', '번식·둥지 내용이 있는 제보는 공개할 수 없습니다. 공개 보류를 선택해 주세요.', 409);
  }
  const before = disclosureOf(now?.disclosure)?.choice;
  if (ground.length > 500) throw new WorkerError('GROUND_TOO_LONG', '판단 근거는 500자까지 적을 수 있습니다.', 400);
  if (ground.length < 10 && (choice !== 'open' || (before && before !== 'open') || needsGround(after.species) || needsGround(row.species))) {
    throw new WorkerError('GROUND_REQUIRED', '위치 제한·보류, 보호종·미확인 종명의 공개, 제한 해제는 판단 근거를 10자 이상 적어 주세요.', 400);
  }
  return { choice, ground: ground || null };
}
