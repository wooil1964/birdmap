// Daily discovery of public bird observations for the issue ledger.
// Source: iNaturalist API v1 (free, no key). Only licensed, wild, non-obscured
// species-level records inside South Korea are read, and only the province is
// kept as a region: coordinates, observer and description are never stored.
import { hasBreedingEvidence, isProtectedSpeciesReport } from './shared.js';
import { DISCOVERED_SOURCE_ID, editorialSighting, officialKey, scientificSpecies } from './birding-issue-sources.js';
import { ROUTINE_SPECIES, SENSITIVE_TEXT } from './birding-issues.js';

const API = 'https://api.inaturalist.org/v1/observations';
const SOUTH_KOREA = 6891;
// iNaturalist province place ids (checked 2026-11-30 via /v1/places) to region codes.
const PROVINCES = new Map([
  [11005, 'capital'], [13100, 'capital'], [13098, 'capital'], [11000, 'gangwon'],
  [10999, 'chungcheong'], [96973, 'chungcheong'], [10997, 'chungcheong'], [13097, 'chungcheong'],
  [11001, 'jeolla'], [11004, 'jeolla'], [13101, 'jeolla'],
  [10996, 'gyeongsang'], [10998, 'gyeongsang'], [11006, 'gyeongsang'], [11002, 'gyeongsang'], [13099, 'gyeongsang'],
  [11003, 'jeju'],
]);
// MAX_STORED keeps a week of discovered rows (7 x 20) well under the 500-candidate run guard.
const WINDOW_DAYS = 7, PER_PAGE = 200, PAGES = 2, MAX_STORED = 20, SCARCE = 2, TIMEOUT_MS = 10000;
const MIGRATION_MONTHS = new Set([3, 4, 5, 8, 9, 10]);
const open = value => value === null || value === undefined || value === 'open';
const dayFrom = (day, offset) => new Date(Date.parse(day + 'T00:00:00Z') + offset * 86400000).toISOString().slice(0, 10);

// One validated record, or null. Every field is checked: the response is untrusted.
export function inaturalistRecord(obs, start, today) {
  if (!obs || typeof obs !== 'object' || !Number.isSafeInteger(obs.id) || obs.id <= 0) return null;
  const day = obs.observed_on;
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day < start || day > today) return null;
  if (!['research', 'needs_id'].includes(obs.quality_grade) || typeof obs.license_code !== 'string' || !obs.license_code) return null;
  if (obs.captive !== false || obs.obscured !== false || !open(obs.geoprivacy) || !open(obs.taxon_geoprivacy)) return null;
  const taxon = obs.taxon;
  if (!taxon || taxon.rank !== 'species' || !Number.isSafeInteger(taxon.id) || taxon.id <= 0 ||
      typeof taxon.name !== 'string' || !scientificSpecies.test(taxon.name) || taxon.threatened === true) return null;
  const places = Array.isArray(obs.place_ids) ? obs.place_ids : [];
  const regions = new Set(places.map(id => PROVINCES.get(id)).filter(Boolean));
  if (!places.includes(SOUTH_KOREA) || regions.size !== 1) return null;
  const description = typeof obs.description === 'string' ? obs.description : '';
  if (SENSITIVE_TEXT.test(description) || hasBreedingEvidence({ note: description, speciesText: '' })) return null;
  // iNaturalist names follow AviList; a synonym of a KOS species is shown with its Korean name.
  const official = officialKey(taxon.name);
  const species = official ?? taxon.name;
  if (isProtectedSpeciesReport({ species: [species, taxon.name] })) return null;
  const identification = obs.quality_grade === 'research' ? 'confirmed' : 'tentative';
  const time = value => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;
  const row = {
    id: `inat-${obs.id}-${taxon.id}-${obs.quality_grade}-${day.replaceAll('-', '')}`,
    external_id: 'inaturalist:' + obs.id, region: [...regions][0], species, identification, series_id: null,
    source: 'inaturalist', source_url: 'https://www.inaturalist.org/observations/' + obs.id, observed_on: day,
    scientific_name: taxon.name, original_name: typeof taxon.preferred_common_name === 'string'
      ? taxon.preferred_common_name.slice(0, 100) : taxon.name,
    source_published_at: time(obs.created_at), source_updated_at: time(obs.updated_at),
    issue_kind: identification === 'tentative' ? 'identification'
      : !official || !MIGRATION_MONTHS.has(+day.slice(5, 7)) ? 'rare' : 'migration',
    listed: !!official,
  };
  return DISCOVERED_SOURCE_ID.test(row.id) && editorialSighting(row) ? row : null;
}

// ponytail: "notable" = unlisted, or a non-routine species seen at most SCARCE
// times in this week's Korean records. Replace with a rarity table when one is approved.
export function notableRecords(records) {
  const seen = new Map();
  for (const row of records) seen.set(row.species, (seen.get(row.species) || 0) + 1);
  const picked = new Map();
  for (const row of records) {
    if (ROUTINE_SPECIES.has(row.species) || (row.listed && seen.get(row.species) > SCARCE)) continue;
    const key = JSON.stringify([row.region, row.species, row.observed_on]);
    if (!picked.has(key) || (row.identification === 'confirmed' && picked.get(key).identification !== 'confirmed')) picked.set(key, row);
  }
  return [...picked.values()].sort((a, b) => Number(a.listed) - Number(b.listed) ||
    seen.get(a.species) - seen.get(b.species) || b.observed_on.localeCompare(a.observed_on) || a.id.localeCompare(b.id))
    .slice(0, MAX_STORED);
}

async function fetchRecords(today, fetcher) {
  const start = dayFrom(today, 1 - WINDOW_DAYS), records = [];
  for (let page = 1; page <= PAGES; page++) {
    const params = new URLSearchParams({
      place_id: String(SOUTH_KOREA), iconic_taxa: 'Aves', d1: start, d2: today, quality_grade: 'research,needs_id',
      captive: 'false', geoprivacy: 'open', taxon_geoprivacy: 'open', licensed: 'true', rank: 'species',
      order_by: 'observed_on', order: 'desc', per_page: String(PER_PAGE), page: String(page),
    });
    const response = await fetcher(API + '?' + params, {
      headers: { Accept: 'application/json', 'User-Agent': 'birdmap-birding-issues/1.0' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error('HTTP_' + response.status);
    const body = await response.json();
    if (!body || !Array.isArray(body.results) || !Number.isSafeInteger(body.total_results)) throw new Error('INVALID_RESPONSE');
    records.push(...body.results);
    if (page * PER_PAGE >= body.total_results) break;
  }
  return { start, records };
}

const writable = `EXISTS (SELECT 1 FROM public_publication_state WHERE id=1 AND write_frozen=0)
  AND NOT EXISTS (SELECT 1 FROM publication_writer_claim)`;
const COLUMNS = ['id', 'external_id', 'region', 'species', 'identification', 'series_id', 'source', 'source_url',
  'observed_on', 'scientific_name', 'original_name', 'source_published_at', 'source_updated_at', 'issue_kind'];

// Never throws: a failed source leaves every stored record and card unchanged.
export async function discoverBirdingIssues(db, today, { enabled, fetcher = globalThis.fetch, now = new Date() } = {}) {
  const result = { source: 'inaturalist', status: enabled ? 'ok' : 'disabled', candidates: 0, stored: 0, corrected: 0, skipped: 0 };
  if (!enabled) return result;
  try {
    const done = await db.prepare("SELECT 1 FROM birding_issue_runs WHERE run_day=? AND status='success'").bind(today).first();
    if (done) return { ...result, status: 'skipped' };
    const { start, records } = await fetchRecords(today, fetcher);
    const valid = records.map(obs => inaturalistRecord(obs, start, today)).filter(Boolean);
    const picked = notableRecords(valid);
    result.candidates = records.length;
    result.skipped = records.length - picked.length;
    if (!picked.length) return result;
    const versions = await db.prepare(`SELECT s.id, s.external_id, s.withdrawn_at,
        EXISTS (SELECT 1 FROM birding_issue_sources n WHERE n.corrects_id=s.id) AS corrected
      FROM birding_issue_sources s WHERE s.external_id IN (SELECT value FROM json_each(?1))`)
      .bind(JSON.stringify(picked.map(row => row.external_id))).all();
    if (!versions?.success || !Array.isArray(versions.results)) throw new Error('D1_READ_FAILED');
    const byRecord = new Map();
    for (const version of versions.results) {
      if (!byRecord.has(version.external_id)) byRecord.set(version.external_id, []);
      byRecord.get(version.external_id).push(version);
    }
    const statements = [];
    for (const row of picked) {
      const known = byRecord.get(row.external_id) || [];
      // An admin withdrawal (a withdrawn version nobody corrected) blocks the record for good.
      if (known.some(v => v.withdrawn_at && !v.corrected)) { result.skipped++; continue; }
      const current = known.find(v => !v.withdrawn_at);
      if (current?.id === row.id || known.some(v => v.id === row.id)) continue;
      statements.push(db.prepare(`INSERT INTO birding_issue_sources (${COLUMNS.join(',')}, corrects_id, reviewed_at, reviewed_by)
        SELECT ${COLUMNS.map((_, i) => '?' + (i + 1)).join(',')}, ?${COLUMNS.length + 1}, ?${COLUMNS.length + 2}, 'system:inaturalist'
        WHERE ${writable} ON CONFLICT DO NOTHING`).bind(...COLUMNS.map(key => row[key]), current?.id ?? null, now.toISOString()));
      if (current) {
        // A changed identification withdraws the previous version in the same transaction.
        statements.push(db.prepare(`UPDATE birding_issue_sources SET withdrawn_at=?1 WHERE id=?2 AND withdrawn_at IS NULL
          AND EXISTS (SELECT 1 FROM birding_issue_sources WHERE id=?3 AND corrects_id=?2)`).bind(now.toISOString(), current.id, row.id));
        result.corrected++;
      } else result.stored++;
    }
    if (statements.length) {
      const written = await db.batch(statements);
      if (!written.every(item => item?.success)) throw new Error('D1_WRITE_FAILED');
    }
    return result;
  } catch (error) {
    const code = /^(?:HTTP_\d{3}|INVALID_RESPONSE|D1_READ_FAILED|D1_WRITE_FAILED)$/.test(error?.message) ? error.message
      : error?.name === 'TimeoutError' ? 'TIMEOUT' : 'FETCH_FAILED';
    return { ...result, status: 'failed', stored: 0, corrected: 0, error: code };
  }
}
