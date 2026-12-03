import { identifyBird } from './bird-names.js';
import { BIRD_NAME_TABLE } from './official-bird-aliases.js';
import { OFFICIAL_BIRD_NAMES } from './official-bird-names.js';
import { WorkerError, containsProtectedName, isProtectedSpeciesReport, kstDateString } from './shared.js';

// This list is the entire public location vocabulary for reviewed external leads.
export const ISSUE_REGIONS = new Map([
  ['capital', '수도권'], ['gangwon', '강원권'], ['chungcheong', '충청권'],
  ['jeolla', '전라권'], ['gyeongsang', '경상권'], ['jeju', '제주권'],
]);
export const sidoRegions = new Map([
  ['서울', 'capital'], ['인천', 'capital'], ['경기', 'capital'], ['강원', 'gangwon'],
  ['대전', 'chungcheong'], ['세종', 'chungcheong'], ['충북', 'chungcheong'], ['충남', 'chungcheong'],
  ['광주', 'jeolla'], ['전북', 'jeolla'], ['전남', 'jeolla'],
  ['부산', 'gyeongsang'], ['대구', 'gyeongsang'], ['울산', 'gyeongsang'], ['경북', 'gyeongsang'], ['경남', 'gyeongsang'],
  ['제주', 'jeju'],
]);
// siteData `sido` ("서울·경기") to one region. A site spanning regions or abroad has none.
export function regionOfSido(sido) {
  if (typeof sido !== 'string' || !sido) return null;
  const found = new Set(sido.split('·').map(part => sidoRegions.get(part.trim()) ?? null));
  return found.size === 1 && !found.has(null) ? [...found][0] : null;
}
// Days an observation keeps a card open, by issue kind (README "게시 유효기간").
export const ISSUE_KIND_DAYS = Object.freeze({
  rare: 14, migration: 14, identification: 14, notable: 14, seasonal: 30, wintering: 60, research: 90,
});
const sources = new Map([
  ['nibr', { label: '국립생물자원관', hosts: ['www.nibr.go.kr', 'species.nibr.go.kr'] }],
  ['nie', { label: '국립생태원', hosts: ['www.nie.re.kr'] }],
  ['publication', { label: '관리자가 확인한 외부 공개 자료' }],
  // Written only by the scheduled discovery (birding-issue-discovery.js), never by the admin API.
  ['inaturalist', { label: 'iNaturalist 공개 관찰', hosts: ['www.inaturalist.org'], automatic: true }],
]);
export const ISSUE_SOURCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// inat-<observation>-<taxon>-<quality grade>-<observed yyyymmdd>: one row per identification version.
export const DISCOVERED_SOURCE_ID = /^inat-\d{1,12}-\d{1,12}-(?:research|needs_id)-\d{8}$/;
export const scientificSpecies = /^[A-Z][a-z]{1,23} [a-z][a-z-]{1,26}$/;
// A Korean name outside the official list (for example 대륙솔새), kept as written.
const unlistedKoreanName = /^[가-힣]{2,20}$/;
const officialNames = new Set(OFFICIAL_BIRD_NAMES);
const kosScientific = new Map(BIRD_NAME_TABLE.map(([name, scientific]) => [name, scientific]));
// The KOS 2025 Korean name for a name or synonym, or null. AviList-only keys
// (for example "pica pica") are not Korean list names.
export function officialKey(name) {
  const matched = identifyBird(name);
  return matched && officialNames.has(matched.key) ? matched.key : null;
}

function safeCitation(value, source) {
  if (typeof value !== 'string' || value.length > 1000) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      url.pathname !== '/' && (!source.hosts || source.hosts.includes(url.hostname));
  } catch { return false; }
}

export function editorialSighting(row) {
  const area = ISSUE_REGIONS.get(row.region), source = sources.get(row.source);
  if (!area || !source || !safeCitation(row.source_url, source) || row.withdrawn_at) return null;
  const kind = row.issue_kind ?? null;
  if (kind !== null && !Object.hasOwn(ISSUE_KIND_DAYS, kind)) return null;
  const name = row.species, identification = row.identification;
  const scientificName = typeof row.scientific_name === 'string' && scientificSpecies.test(row.scientific_name)
    ? row.scientific_name : null;
  if (identification === 'unidentified') {
    if (name !== '' || !ISSUE_SOURCE_ID.test(row.series_id ?? '')) return null;
    return { area, species: '미동정 조류', key: 'unidentified:' + row.series_id, scientificName: null,
      identification, taxonomyStatus: 'unidentified', source: source.label, kind: kind ?? 'identification' };
  }
  if (row.series_id !== null || !['confirmed', 'tentative'].includes(identification)) return null;
  const official = officialKey(name);
  if (official && name !== official) return null; // store the canonical Korean spelling when available
  if (!official && ((!scientificSpecies.test(name) && !unlistedKoreanName.test(name)) || containsProtectedName(name))) return null;
  if (isProtectedSpeciesReport({ species: [name, ...(scientificName ? [scientificName] : [])] })) return null;
  // An official name shows only its KOS scientific name, and only when the source
  // gave that same name; a different one (wrong or another taxonomy) is omitted.
  // An unlisted name keeps the reviewed one unless it is an official species'.
  const shownScientific = official ? (scientificName === kosScientific.get(official) ? scientificName : null)
    : scientificSpecies.test(name) ? name : scientificName && !officialKey(scientificName) ? scientificName : null;
  // A discovered research-grade record is a community identification, not a confirmed one.
  return { area, species: name, key: name, scientificName: shownScientific,
    identification: source.automatic && identification === 'confirmed' ? 'community' : identification,
    taxonomyStatus: official ? 'listed' : 'unlisted', source: source.label,
    kind: kind ?? (identification === 'tentative' ? 'identification' : 'notable') };
}

const SOURCE_COLUMNS = ['region', 'species', 'identification', 'series_id', 'source', 'source_url', 'observed_on',
  'corrects_id', 'scientific_name', 'issue_kind'];

export async function storeIssueSource(db, id, input, actor, now) {
  const fields = ['region', 'species', 'identification', 'seriesId', 'source', 'sourceUrl', 'observedOn',
    'sourceVerified', 'nonBreeding', 'nonSensitive', 'protectedSpeciesExcluded', 'correctsId', 'scientificName', 'kind'];
  const invalid = () => new WorkerError('ISSUE_SOURCE_INVALID', '출처·관찰일·동정 및 공개 안전 검토를 확인해 주세요.', 400);
  if (!input || typeof input !== 'object' || Object.keys(input).some(key => !fields.includes(key)) ||
      ['sourceVerified', 'nonBreeding', 'nonSensitive', 'protectedSpeciesExcluded'].some(key => input[key] !== true)) throw invalid();
  const date = typeof input.observedOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.observedOn)
    && new Date(input.observedOn + 'T00:00:00Z');
  if (!date || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== input.observedOn ||
      input.observedOn > kstDateString(now)) throw invalid();
  if (sources.get(input.source)?.automatic) throw invalid();
  const correctsId = input.correctsId ?? null;
  if (correctsId !== null && (!ISSUE_SOURCE_ID.test(correctsId) || correctsId === id)) throw invalid();
  if (input.scientificName !== undefined && !scientificSpecies.test(input.scientificName)) throw invalid();
  const row = { region: input.region, species: input.species, identification: input.identification,
    series_id: input.seriesId ?? null, source: input.source, source_url: input.sourceUrl, observed_on: input.observedOn,
    corrects_id: correctsId, scientific_name: input.scientificName ?? null, issue_kind: input.kind ?? null };
  if (typeof row.species !== 'string' || !editorialSighting(row)) throw invalid();
  const insert = db.prepare(`INSERT INTO birding_issue_sources
    (id, region, species, identification, series_id, source, source_url, observed_on, corrects_id, scientific_name,
      issue_kind, reviewed_at, reviewed_by)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13
    WHERE ?9 IS NULL OR EXISTS (SELECT 1 FROM birding_issue_sources WHERE id=?9)
    ON CONFLICT DO NOTHING`).bind(id, ...SOURCE_COLUMNS.map(key => row[key]), now.toISOString(), actor);
  // A correction withdraws its original in the same transaction, keeping it as history.
  const [inserted] = correctsId === null ? [await insert.run()] : await db.batch([insert,
    db.prepare(`UPDATE birding_issue_sources SET withdrawn_at=?1 WHERE id=?2 AND withdrawn_at IS NULL
      AND EXISTS (SELECT 1 FROM birding_issue_sources WHERE id=?3 AND corrects_id=?2)`).bind(now.toISOString(), correctsId, id)]);
  if (inserted?.success !== true) throw new Error('ISSUE_SOURCE_WRITE_FAILED');
  if (inserted.meta.changes === 0) {
    const previous = await db.prepare('SELECT * FROM birding_issue_sources WHERE id=?').bind(id).first();
    if (!previous && correctsId !== null) {
      const original = await db.prepare('SELECT 1 FROM birding_issue_sources WHERE id=?').bind(correctsId).first();
      if (!original) throw new WorkerError('NOT_FOUND', '정정할 원본 자료를 찾을 수 없습니다.', 404);
    }
    if (!previous || previous.withdrawn_at || SOURCE_COLUMNS.some(key => row[key] !== previous[key])) {
      throw new WorkerError('ISSUE_SOURCE_CONFLICT', '이미 사용된 식별자이거나 이미 정정된 원본입니다. 최신 자료를 새 식별자로 정정해 주세요.', 409);
    }
  }
  return { ok: true, id };
}

export async function withdrawIssueSource(db, id, now) {
  const result = await db.prepare('UPDATE birding_issue_sources SET withdrawn_at=? WHERE id=? AND withdrawn_at IS NULL')
    .bind(now.toISOString(), id).run();
  if (result?.success !== true) throw new Error('ISSUE_SOURCE_WRITE_FAILED');
  return { ok: true, id };
}
