import { identifyBird } from './bird-names.js';
import { WorkerError, isProtectedSpeciesReport, kstDateString } from './shared.js';

// This list is the entire public location vocabulary for reviewed external leads.
const regions = new Map([
  ['capital', '수도권'], ['gangwon', '강원권'], ['chungcheong', '충청권'],
  ['jeolla', '전라권'], ['gyeongsang', '경상권'], ['jeju', '제주권'],
]);
const sources = new Map([
  ['nibr', { label: '국립생물자원관', hosts: ['www.nibr.go.kr', 'species.nibr.go.kr'] }],
  ['nie', { label: '국립생태원', hosts: ['www.nie.re.kr'] }],
  ['publication', { label: '관리자가 확인한 외부 공개 자료' }],
]);
export const ISSUE_SOURCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const scientificSpecies = /^[A-Z][a-z]{1,23} [a-z][a-z-]{1,26}$/;

function safeCitation(value, source) {
  if (typeof value !== 'string' || value.length > 1000) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      url.pathname !== '/' && (!source.hosts || source.hosts.includes(url.hostname));
  } catch { return false; }
}

export function editorialSighting(row) {
  const area = regions.get(row.region), source = sources.get(row.source);
  if (!area || !source || !safeCitation(row.source_url, source) || row.withdrawn_at) return null;
  const name = row.species, identification = row.identification;
  if (identification === 'unidentified') {
    if (name !== '' || !ISSUE_SOURCE_ID.test(row.series_id ?? '')) return null;
    return { area, species: '미동정 조류', key: 'unidentified:' + row.series_id,
      identification, taxonomyStatus: 'unidentified', source: source.label };
  }
  if (row.series_id !== null || !['confirmed', 'tentative'].includes(identification)) return null;
  const matched = identifyBird(name);
  if (matched && name !== matched.key) return null; // store the canonical Korean spelling when available
  if (!matched && !scientificSpecies.test(name)) return null;
  if (isProtectedSpeciesReport({ species: [name] })) return null;
  return { area, species: name, key: name, identification,
    taxonomyStatus: matched ? 'listed' : 'unlisted', source: source.label };
}

export async function storeIssueSource(db, id, input, actor, now) {
  const fields = ['region', 'species', 'identification', 'seriesId', 'source', 'sourceUrl', 'observedOn',
    'sourceVerified', 'nonBreeding', 'nonSensitive', 'protectedSpeciesExcluded'];
  const invalid = () => new WorkerError('ISSUE_SOURCE_INVALID', '출처·관찰일·동정 및 공개 안전 검토를 확인해 주세요.', 400);
  if (!input || typeof input !== 'object' || Object.keys(input).some(key => !fields.includes(key)) ||
      ['sourceVerified', 'nonBreeding', 'nonSensitive', 'protectedSpeciesExcluded'].some(key => input[key] !== true)) throw invalid();
  const date = typeof input.observedOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.observedOn)
    && new Date(input.observedOn + 'T00:00:00Z');
  if (!date || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== input.observedOn ||
      input.observedOn > kstDateString(now)) throw invalid();
  const row = { region: input.region, species: input.species, identification: input.identification,
    series_id: input.seriesId ?? null, source: input.source, source_url: input.sourceUrl, observed_on: input.observedOn };
  if (typeof row.species !== 'string' || !editorialSighting(row)) throw invalid();
  const inserted = await db.prepare(`INSERT INTO birding_issue_sources
    (id, region, species, identification, series_id, source, source_url, observed_on, reviewed_at, reviewed_by)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
    .bind(id, ...Object.values(row), now.toISOString(), actor).run();
  if (inserted?.success !== true) throw new Error('ISSUE_SOURCE_WRITE_FAILED');
  if (inserted.meta.changes === 0) {
    const previous = await db.prepare('SELECT * FROM birding_issue_sources WHERE id=?').bind(id).first();
    if (!previous || previous.withdrawn_at || Object.keys(row).some(key => row[key] !== previous[key])) {
      throw new WorkerError('ISSUE_SOURCE_CONFLICT', '이미 사용된 식별자입니다. 수정 자료는 새 식별자로 등록해 주세요.', 409);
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
