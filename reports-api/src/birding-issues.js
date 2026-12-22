import { BIRD_NAME_TABLE } from './official-bird-aliases.js';
import { OFFICIAL_BIRD_NAMES } from './official-bird-names.js';
import { identifyBird } from './bird-names.js';
import { ISSUE_KIND_DAYS, ISSUE_REGIONS, editorialSighting, regionOfSido, scientificSpecies, sidoRegions } from './birding-issue-sources.js';
import {
  MAX_SPECIES, containsProtectedName, isLocationHidden, isLocationRestricted, isProtectedSpeciesReport,
  reportBreedingStatus, parseSpeciesItems,
} from './shared.js';

export const BIRDING_ISSUE_CRON = '0 22 * * *';
const DAY_MS = 86400000;
const SIGHTING_WINDOW_DAYS = 7;
const ISSUE_ACTIVE_DAYS = 30; // ledger rows written before 0012 carry no issue kind
const LEDGER_DAYS = 90;
const MAX_DISPLAY_OBSERVATIONS = 5;
const MAX_CANDIDATES = 500;
const MAX_REGIONS = 3;
const MAX_CARD_SPECIES = 5;
const FLOCK_MIN = 30;
const MIGRATION_MONTHS = new Set([3, 4, 5, 8, 9, 10]);
const officialNames = new Set(OFFICIAL_BIRD_NAMES);
const scientificNames = new Map(BIRD_NAME_TABLE.map(([name, scientific]) => [name, scientific]));

// Familiar species. Used for priority only: identification review is no longer
// a publication condition (관리자 운영 방침 2026-11-30).
export const ROUTINE_SPECIES = new Set([
  '까치', '참새', '박새', '직박구리', '멧비둘기', '딱새', '어치', '물까치',
  '흰뺨검둥오리', '청둥오리', '쇠오리', '고방오리', '알락오리', '홍머리오리',
  '흰죽지', '댕기흰죽지', '물닭', '쇠백로', '왜가리', '괭이갈매기',
]);
// NIBR winter census and 27-year winter waterbird report. November–February
// is the editorial priority window, separate from range or migration dates.
const winterSpecies = new Set(['청둥오리', '쇠오리', '고방오리', '알락오리', '홍머리오리', '흰죽지', '댕기흰죽지']);
// Facility-specific material confirmed with the operator. Evidence links in README.md.
// Do not infer any of these fields from source_record_json or a parking flag.
const verifiedAccess = new Map([
  ['116', {
    area: '시흥갯골생태공원',
    checkedOn: '2026-11-27',
    transit: '동양덱스빌 또는 숲속마을 정류장에서 도보 이동 (시흥도시공사)',
    parking: '갯골생태공원 내 주차장 (시흥도시공사)',
  }],
  ['131', {
    area: '을숙도철새공원',
    checkedOn: '2026-11-27',
    transit: '하단역 3번 출구에서 버스로 환승해 을숙도 휴게소 정류장 하차 (부산시 낙동강관리본부)',
    parking: '을숙도 철새공원 공영주차장 (부산시 낙동강하구에코센터)',
    caution: '지정 관찰로 이용 (부산시 낙동강관리본부)',
  }],
  ['143', {
    area: '강서습지생태공원',
    checkedOn: '2026-11-27',
    transit: '5호선 방화역에서 강서07번 마을버스로 환승해 종점 하차 (서울시 미래한강본부)',
    parking: '강서한강공원 지정 주차장 (서울시 미래한강본부)',
    caution: '지정 구역에만 주차 (서울시 미래한강본부)',
  }],
]);
// Uncertain wording no longer blocks an issue; it marks the observation as 추정.
const uncertainty = /[?？]|추정|미동정|미확인|아마|같음|비슷|동정\s*(?:이\s*)?(?:불확실|불가|불명|보류|의문|안\s*됨|되지\s*않)|확신\s*(?:없|어렵)|확실(?:하지|치)\s*않|또는|\b(?:uncertain|unidentified|unconfirmed|possibly|probably|not sure|maybe|cf\.|aff\.|spp?\.)/i;
const unidentifiedName = /^(?:미동정|미확인)|(?:류|sp{1,2}\.?)$/i;
export const SENSITIVE_TEXT = /유조|새끼|이소|번식지|집단번식|비공개|(?:공개|노출)\s*금지|민감\s*위치|출입\s*제한|\b(?:juvenile|fledgling|roost|colony|private|sensitive)\b/i;
// Editorial priority of an automatically discovered record, by issue kind.
const DISCOVERED_PRIORITY = { notable: 4, rare: 4, identification: 3, wintering: 2, research: 2, migration: 1, seasonal: 1 };

const baseEnabled = env => env.REPORTS_PUBLICATION_REQUIRED === 'true' &&
  env.REPORTS_WRITE_MODE === 'CANONICAL_DUAL_WRITE';
// Public display of the existing cards. Independent of the daily update below: closing the public reads
// (membership change) ends the display here only; the 07:00 ledger goes on for the member map.
export function birdingIssuesEnabled(env) {
  return env.BIRDING_ISSUES_ENABLED === 'true' && env.REPORTS_PUBLIC_READS_CLOSED !== 'true' && baseEnabled(env);
}
// Daily ledger update. Unset keeps the 0011 behaviour (follows the display flag).
export function birdingIssueUpdatesEnabled(env) {
  const flag = env.BIRDING_ISSUES_UPDATES_ENABLED;
  return (flag === 'true' || (flag === undefined && env.BIRDING_ISSUES_ENABLED === 'true')) && baseEnabled(env);
}
// External discovery is a separate opt-in on top of the daily update.
export function birdingIssueDiscoveryEnabled(env) {
  return env.BIRDING_ISSUES_DISCOVERY_ENABLED === 'true' && birdingIssueUpdatesEnabled(env);
}

function dayFrom(day, offset) {
  return new Date(Date.parse(day + 'T00:00:00Z') + offset * DAY_MS).toISOString().slice(0, 10);
}

// Being outside the familiar list is not rarity evidence: such a sighting is a
// notable observation (관리자 운영 방침 2026-12-01). 'rare' needs a reviewed source.
export function issueKind({ identification, notable, seasonal, month }) {
  if (!['confirmed', 'reported'].includes(identification)) return 'identification';
  if (notable) return 'notable';
  if (seasonal) return 'wintering';
  return MIGRATION_MONTHS.has(month) ? 'migration' : 'seasonal';
}

// SQL is private and runs on the primary. Both versions of the record and the
// immutable opt-in must agree. Review audit rows are never sent to the browser.
// The issue option first reached reporters with public Worker df6dbd01 at this
// instant. Earlier quick reports were accepted under the map publication notice
// and carry no choice; a later report without an explicit opt-in is a decline.
const ISSUE_OPTION_SINCE = '2026-11-27T08:07:53.876Z';
// Official taxa rows (migrations/0010_official_taxa.sql) for per-species identification review.
export const OFFICIAL_TAXONOMY = Object.freeze({ source: 'KOS', version: '2025-v2.1', createdAt: '2026-11-27T00:00:00.000Z' });
export function officialTaxonId(name) {
  return scientificNames.has(name) ? 'kos2025:' + scientificNames.get(name) : null;
}
// "<국명>\t<학명>" of a sighting `s` whose current taxon was set by a human admin
// on an approved checklist, in the latest change to that sighting. A later
// species correction or a cancelled review (taxon_id NULL) makes it NULL.
export function verifiedTaxonSql(checklist) {
  return `(SELECT t.korean_name || char(9) || t.scientific_name FROM taxa t JOIN reviews v ON v.validated_taxon_id=t.taxon_id
      WHERE t.taxon_id=s.taxon_id AND t.taxon_rank='species' AND t.taxon_status='accepted'
        AND v.checklist_id=${checklist} AND v.sighting_id=s.sighting_id AND v.decision='corrected'
        AND v.to_status='approved' AND v.actor_id GLOB '?*@?*' AND v.created_at=s.updated_at
      ORDER BY v.sequence DESC LIMIT 1)`;
}
const SOURCE_FIELDS = `reports.id AS report_id, reports.site_id, site.site_name, reports.species,
  reports.note, reports.lat, reports.lon, reports.public_lat, reports.public_lon, reports.observed_on,
  raw.non_breeding_confirmed, raw.submitted_at, json_extract(raw.payload_json, '$.input') AS location_input,
  (SELECT json_group_array(json_object('name', s.species_identified, 'state', s.interpretation,
    'count', s.count_value, 'countSource', s.count_source, 'countAccuracy', s.count_accuracy,
    'verifiedTaxon', ${verifiedTaxonSql('c.checklist_id')}))
   FROM sightings s WHERE s.checklist_id=c.checklist_id) AS issue_sightings,
  json_extract(site.source_record_json, '$.sido') AS site_sido`;
const SOURCE_FIELD_COUNT = 15;
const SOURCE_JOINS = `JOIN checklists c ON c.checklist_id=reports.id AND c.source_id=reports.id
  JOIN raw_submissions raw ON raw.raw_id=c.raw_id AND raw.source_id=reports.id AND raw.request_id=reports.id
  JOIN sites site ON site.site_id=reports.site_id AND site.site_id=c.site_id`;
// pending_public is a pre-approval marker flag. Approval keeps the old value and
// public reads ignore it, so it is not a withdrawal or privacy signal here.
const ELIGIBLE_SOURCE = `reports.status='approved' AND reports.site_id IS NOT NULL
  AND c.status='approved' AND c.coordinate_policy='actual'
  AND c.source_type='native' AND c.record_mode='quick_report'
  AND c.observation_date=reports.observed_on AND c.species_text=reports.species
  AND c.actual_lat=reports.lat AND c.actual_lon=reports.lon AND c.note IS reports.note
  AND c.public_lat IS NULL AND c.public_lon IS NULL
  AND reports.public_lat IS NULL AND reports.public_lon IS NULL
  AND site.retired_at IS NULL AND site.registry_source='index.html:siteData'
  AND raw.source_type='native_submission' AND raw.schema_version='quick-v1'
  AND raw.policy_version='non-breeding-v1' AND raw.non_breeding_confirmed=1
  AND (json_type(raw.payload_json, '$.input.birdingIssuesConsent')='true'
    OR (json_type(raw.payload_json, '$.input.birdingIssuesConsent') IS NULL AND raw.submitted_at<'${ISSUE_OPTION_SINCE}'))
  AND json_type(raw.payload_json, '$.input.hideLocation') IS NOT 'true'
  AND EXISTS (SELECT 1 FROM reviews approval WHERE approval.checklist_id=c.checklist_id
    AND approval.sighting_id IS NULL AND approval.decision IN ('approved','reapproved')
    AND approval.to_status='approved' AND approval.actor_id GLOB '?*@?*')`;

function catalogName(name) {
  const match = identifyBird(name);
  return match && ['official', 'scientific', 'english'].includes(match.kind) &&
    officialNames.has(match.key) && scientificNames.has(match.key) ? match.key : null;
}

// Admin view of one sighting: the official-name check and whether the admin can
// record an identification ('확정' on the issue card). The check is optional for
// issues. Protected species never appear in issues, so they are not offered.
export function identificationStatus(name) {
  const official = catalogName(name);
  if (!official) return { official: null, taxonId: null, required: false, protected: false };
  const restricted = isProtectedSpeciesReport({ species: [official] });
  return { official, taxonId: officialTaxonId(official), required: !restricted && !ROUTINE_SPECIES.has(official), protected: restricted };
}

// Issue sightings of one approved report. The original text stays in the
// report; an unlisted name is kept as written. Only a listed, unprotected name
// reported or confirmed as such is placed at its registered site. Any other
// (추정·검토 중·미확인) is placed at its region: protection cannot be ruled out.
function eligibleSightings(row) {
  // Treat the whole report as sensitive if it contains a protected or
  // breeding-related co-sighting, even if another species would qualify.
  const raw = JSON.parse(row.location_input);
  const explicit = raw?.birdingIssuesConsent === true;
  const consent = explicit ||
    (raw?.birdingIssuesConsent === undefined && typeof row.submitted_at === 'string' && row.submitted_at < ISSUE_OPTION_SINCE);
  const text = [row.species, row.note, raw?.species, raw?.note].join(' ');
  if (!consent || raw.hideLocation === true || isLocationHidden(row) ||
      isLocationRestricted(row) || reportBreedingStatus(row) !== 'non_breeding' || SENSITIVE_TEXT.test(text)) return [];

  const parsed = parseSpeciesItems(String(row.species).split(' · '));
  if (!parsed.clean || parsed.duplicates.length || parsed.items.length > MAX_SPECIES) return [];
  const written = parsed.items.map(item => item.name);
  const names = written.map(name => catalogName(name) ?? name);
  if (new Set(names).size !== names.length ||
      isProtectedSpeciesReport({ species: [...written, ...names], speciesText: row.species })) return [];

  const sightings = JSON.parse(row.issue_sightings);
  if (!Array.isArray(sightings) || sightings.length !== names.length) return [];
  const uncertain = uncertainty.test(text);
  const region = regionOfSido(row.site_sido);
  const month = +row.observed_on.slice(5, 7);
  const identified = new Map();
  for (const sighting of sightings) {
    if (sighting.state !== 'single' || typeof sighting.name !== 'string') return [];
    const official = catalogName(sighting.name);
    const key = official ?? sighting.name;
    // Like a protected co-sighting, an unlisted name containing a protected one hides the whole report.
    if (!names.includes(key) || identified.has(key) || (!official && containsProtectedName(key))) return [];
    const scientificName = official ? scientificNames.get(official)
      : scientificSpecies.test(sighting.name) ? sighting.name : null;
    const confirmed = !!official && sighting.verifiedTaxon === official + '\t' + scientificName;
    const identification = confirmed ? 'confirmed'
      : !official && unidentifiedName.test(key) ? 'unidentified'
      : uncertain ? 'tentative' : official ? 'reported' : 'reviewing';
    const detailed = !!official && ['confirmed', 'reported'].includes(identification);
    // A report from before the opt-in existed reuses only what the map already
    // published: an official name at its registered site and the day (README).
    if (!detailed && (!explicit || !region)) continue;
    const notable = !ROUTINE_SPECIES.has(key);
    const seasonal = winterSpecies.has(key) && (month >= 11 || month <= 2);
    // Only a separately reviewed lower bound or exact count is a flock signal.
    const flock = sighting.countSource === 'reviewed' && ['exact', 'minimum'].includes(sighting.countAccuracy) &&
      Number.isSafeInteger(sighting.count) && sighting.count >= FLOCK_MIN;
    identified.set(key, {
      key, region, identification, scientificName, taxonomyStatus: official ? 'listed' : 'unlisted',
      siteId: detailed ? row.site_id : 'region:' + region,
      area: detailed ? row.site_name : ISSUE_REGIONS.get(region),
      kind: issueKind({ identification, notable, seasonal, month }),
      priority: (notable ? 4 : 0) + (seasonal ? 2 : 0) + (flock ? 1 : 0),
    });
  }
  return [...identified.values()];
}

function checkResults(result) {
  if (!result?.success || !Array.isArray(result.results)) throw new Error('BIRDING_ISSUES_QUERY_FAILED');
  return result.results;
}

function candidateStatement(db, today) {
  // The 0009 partial index also requires pending_public=0, so it no longer fits.
  // ponytail: daily scan via reports_status, add a new partial index if approved rows reach thousands.
  return db.prepare(`SELECT ${SOURCE_FIELDS} FROM reports ${SOURCE_JOINS}
    WHERE ${ELIGIBLE_SOURCE} AND reports.observed_on BETWEEN ?1 AND ?2
    ORDER BY reports.observed_on DESC, reports.id LIMIT ?3`).bind(dayFrom(today, 1 - SIGHTING_WINDOW_DAYS), today, MAX_CANDIDATES + 1);
}

// `used`: this report already contributed one of its current species (a report
// feeds only its first card; a species correction frees it). `slot`: the
// region/species/day row, kept even after expiry or withdrawal.
const CANDIDATE_CHECK = `SELECT c.value,
  EXISTS (SELECT 1 FROM birding_issue_entries e WHERE e.report_id=json_extract(c.value,'$.reportId')
    AND e.species IN (SELECT value FROM json_each(c.value,'$.reportSpecies'))) AS used,
  (SELECT json_object('reportId',e.report_id,'startedOn',COALESCE(e.issue_started_on,e.published_on))
    FROM birding_issue_entries e WHERE e.site_id=json_extract(c.value,'$.siteId')
      AND e.species=json_extract(c.value,'$.species') AND e.observed_on=json_extract(c.value,'$.observedOn')) AS slot
  FROM json_each(?1) c ORDER BY c.key`;

function compareSightings(a, b) {
  return b.priority - a.priority || b.observedOn.localeCompare(a.observedOn) ||
    a.species.localeCompare(b.species, 'ko') || a.reportId.localeCompare(b.reportId);
}

const cardKey = (siteId, startedOn) => JSON.stringify([siteId, startedOn]);
const speciesKey = (siteId, species) => JSON.stringify([siteId, species]);
const slotKey = (siteId, species, observedOn) => JSON.stringify([siteId, species, observedOn]);
const expiration = row => dayFrom(row.observedOn, (ISSUE_KIND_DAYS[row.kind] ?? ISSUE_ACTIVE_DAYS) - 1);

function planObservations(fresh, activeCards, today) {
  const existing = new Map();
  for (const card of activeCards.values()) {
    for (const item of card.rows) {
      const key = speciesKey(item.siteId, item.speciesKey);
      if (!existing.has(key) || existing.get(key) < card.publishedOn) existing.set(key, card.publishedOn);
    }
  }
  const selectedSpecies = new Set();
  const regions = new Map();
  for (const entry of fresh.sort(compareSightings)) {
    const key = speciesKey(entry.siteId, entry.species);
    const dayKey = JSON.stringify([key, entry.observedOn]);
    if (selectedSpecies.has(dayKey)) continue;
    selectedSpecies.add(dayKey);
    if (!regions.has(entry.siteId)) regions.set(entry.siteId, []);
    regions.get(entry.siteId).push({ ...entry, startedOn: existing.get(key) || today });
  }
  return [...regions.values()].sort((a, b) =>
    b[0].priority - a[0].priority || b.length - a.length || compareSightings(a[0], b[0]) ||
    a[0].siteId.localeCompare(b[0].siteId)
  ).slice(0, MAX_REGIONS).flatMap((entries, regionOrder) => {
    const species = new Set();
    return entries.filter(entry => {
      if (species.has(entry.species)) return true;
      if (species.size >= MAX_CARD_SPECIES) return false;
      species.add(entry.species);
      return true;
    // The persisted expires_on belongs to the 0009 reader used on rollback.
    }).map((entry, speciesOrder) => ({ ...entry, regionOrder, speciesOrder,
      expiresOn: dayFrom(entry.observedOn, SIGHTING_WINDOW_DAYS - 1) }));
  });
}

export async function publishBirdingIssues(db, today, authority, runId = crypto.randomUUID(), run = {}) {
  const previous = await db.prepare(`SELECT run_day,active_keys FROM birding_issue_runs
    WHERE status='success' AND run_day<=?1 ORDER BY run_day DESC LIMIT 1`).bind(today).first();
  if (previous?.run_day === today) return 0;
  const candidateStart = dayFrom(today, 1 - SIGHTING_WINDOW_DAYS);
  const sets = await db.batch([
    candidateStatement(db, today),
    db.prepare(`SELECT * FROM birding_issue_sources WHERE withdrawn_at IS NULL
      AND observed_on BETWEEN ?1 AND ?2 ORDER BY observed_on DESC,id LIMIT ?3`).bind(candidateStart, today, MAX_CANDIDATES + 1),
    birdingIssueStatement(db, today),
  ]);
  const [candidates, editorial, ledger] = sets.map(checkResults);
  if (candidates.length + editorial.length > MAX_CANDIDATES) throw new Error('BIRDING_ISSUES_CANDIDATE_LIMIT');
  const eligible = candidates.flatMap(row => {
    const sightings = eligibleSightings(row);
    const reportSpecies = sightings.map(item => item.key);
    return sightings.map(({ key, siteId, priority, kind }) => ({
      reportId: row.report_id, siteId, species: key, observedOn: row.observed_on, priority, kind, reportSpecies,
    }));
  });
  const reviewed = { source: 'reviewed', status: 'ok', candidates: 0 };
  for (const row of editorial) {
    const sighting = editorialSighting(row);
    if (!sighting) continue;
    if (row.source !== 'inaturalist') reviewed.candidates++;
    eligible.push({ reportId: 'editorial:' + row.id, siteId: 'region:' + row.region, species: sighting.key,
      observedOn: row.observed_on, kind: sighting.kind, reportSpecies: [sighting.key],
      priority: row.source === 'inaturalist' ? DISCOVERED_PRIORITY[sighting.kind] : 4 });
  }
  const rows = publicObservations(ledger);
  const active = activeCards(rows, today);
  const valid = new Set(rows.map(row => slotKey(row.siteId, row.speciesKey, row.observedOn)));
  const fresh = [], replacements = [], replacing = new Set();
  let duplicates = 0;
  const checked = eligible.length ? checkResults(await db.prepare(CANDIDATE_CHECK)
    .bind(JSON.stringify(eligible.sort(compareSightings))).all()) : [];
  for (const result of checked) {
    const entry = JSON.parse(result.value);
    if (result.used) { duplicates++; continue; }
    if (result.slot === null) { fresh.push(entry); continue; }
    // A published slot whose source no longer qualifies (withdrawn, corrected,
    // unpublished) is taken over by the replacement and keeps its card.
    const key = slotKey(entry.siteId, entry.species, entry.observedOn), slot = JSON.parse(result.slot);
    if (valid.has(key) || replacing.has(key)) { duplicates++; continue; }
    replacing.add(key);
    replacements.push({ ...entry, fromReportId: slot.reportId, startedOn: slot.startedOn });
  }
  const planned = planObservations(fresh, active, today);
  const keys = new Set(active.keys());
  const added = new Set(), updated = new Set();
  for (const entry of planned) {
    const key = cardKey(entry.siteId, entry.startedOn);
    (active.has(key) ? updated : added).add(key);
    keys.add(key);
  }
  for (const entry of replacements) {
    const key = cardKey(entry.siteId, entry.startedOn);
    if (!added.has(key)) updated.add(key);
    keys.add(key);
  }
  const priorKeys = previous ? JSON.parse(previous.active_keys) : [...activeCards(rows, dayFrom(today, -1)).keys()];
  const ended = priorKeys.filter(key => !keys.has(key)).length;
  const sourceResults = [{ source: 'reports', status: 'ok', candidates: candidates.length }, reviewed,
    ...(run.sourceResults || [])];
  // The comparison and history commit are in the same transaction. An
  // authority change aborts the run, and a concurrent same-day success wins.
  const currentAuthority = `EXISTS (SELECT 1 FROM public_publication_state WHERE id=1 AND epoch=?3
    AND CAST(revision AS TEXT)=?4 AND write_frozen=0) AND NOT EXISTS (SELECT 1 FROM publication_writer_claim)
    AND NOT EXISTS (SELECT 1 FROM birding_issue_runs WHERE run_day=?1 AND status='success')`;
  const replaced = JSON.stringify(replacements);
  const [inserted, , moved, recorded] = await db.batch([
    db.prepare(`INSERT INTO birding_issue_entries
    (site_id, species, report_id, observed_on, published_on, expires_on, region_order, species_order, issue_started_on, issue_kind)
    SELECT json_extract(value,'$.siteId'), json_extract(value,'$.species'), json_extract(value,'$.reportId'),
      json_extract(value,'$.observedOn'), ?1, json_extract(value,'$.expiresOn'),
      json_extract(value,'$.regionOrder'), json_extract(value,'$.speciesOrder'), json_extract(value,'$.startedOn'),
      json_extract(value,'$.kind')
    FROM json_each(?2)
    WHERE ${currentAuthority}`).bind(today, JSON.stringify(planned), authority.epoch, authority.revision),
    db.prepare(`INSERT INTO birding_issue_entry_changes
      (site_id, species, observed_on, from_report_id, to_report_id, changed_on, run_id)
      SELECT json_extract(value,'$.siteId'), json_extract(value,'$.species'), json_extract(value,'$.observedOn'),
        json_extract(value,'$.fromReportId'), json_extract(value,'$.reportId'), ?1, ?5
      FROM json_each(?2) WHERE ${currentAuthority} ON CONFLICT DO NOTHING`)
      .bind(today, replaced, authority.epoch, authority.revision, runId),
    db.prepare(`UPDATE birding_issue_entries SET report_id=json_extract(c.value,'$.reportId'), published_on=?1,
        issue_kind=json_extract(c.value,'$.kind')
      FROM json_each(?2) c
      WHERE birding_issue_entries.site_id=json_extract(c.value,'$.siteId')
        AND birding_issue_entries.species=json_extract(c.value,'$.species')
        AND birding_issue_entries.observed_on=json_extract(c.value,'$.observedOn')
        AND birding_issue_entries.report_id=json_extract(c.value,'$.fromReportId') AND ${currentAuthority}`)
      .bind(today, replaced, authority.epoch, authority.revision),
    db.prepare(`INSERT INTO birding_issue_runs
      (id,run_day,started_at,finished_at,status,candidate_count,new_count,updated_count,ended_count,corrected_count,
        duplicate_count,failed_count,error_code,source_results,active_keys)
      SELECT ?2,?1,?5,?6,'success',?7,?8,?9,?10,?11,?12,?13,?14,?15,?16 WHERE ${currentAuthority}`)
      .bind(today, runId, authority.epoch, authority.revision, run.startedAt ?? new Date().toISOString(),
        new Date().toISOString(), eligible.length, added.size, updated.size, ended, replacements.length, duplicates,
        sourceResults.filter(item => item.status === 'failed').length,
        sourceResults.find(item => item.status === 'failed')?.error ?? null,
        JSON.stringify(sourceResults), JSON.stringify([...keys])),
  ]);
  if (!inserted?.success || !moved?.success || !recorded?.success) throw new Error('BIRDING_ISSUES_WRITE_FAILED');
  if (recorded.meta.changes === 0) {
    const completed = await db.prepare("SELECT 1 FROM birding_issue_runs WHERE run_day=? AND status='success'").bind(today).first();
    if (!completed) throw new Error('BIRDING_ISSUES_AUTHORITY_CHANGED');
  }
  return inserted.meta.changes + moved.meta.changes;
}

export async function recordBirdingIssueFailure(db, today, runId, code, run = {}) {
  const result = await db.prepare(`INSERT INTO birding_issue_runs
    (id,run_day,started_at,finished_at,status,failed_count,error_code,source_results)
    VALUES (?,?,?,?,'failed',1,?,?) ON CONFLICT(id) DO NOTHING`).bind(runId, today, run.startedAt ?? null,
    new Date().toISOString(), code, run.sourceResults ? JSON.stringify(run.sourceResults) : null).run();
  if (!result?.success) throw new Error('BIRDING_ISSUES_LOG_FAILED');
}

export function birdingIssueStatement(db, today) {
  // Recheck the entire source, with the current approval and privacy policy,
  // in the same snapshot as the public permission and recommendation reads.
  const ledger = `e.site_id AS ledger_site, e.species AS published_species, e.observed_on AS observation_day,
    e.published_on, COALESCE(e.issue_started_on,e.published_on) AS started_on, e.region_order, e.species_order,
    e.issue_kind AS ledger_kind`;
  return db.prepare(`SELECT ${ledger}, ${SOURCE_FIELDS}, NULL AS editorial
      FROM birding_issue_entries e JOIN reports ON reports.id=e.report_id
        AND (reports.site_id=e.site_id OR e.site_id GLOB 'region:*') AND reports.observed_on=e.observed_on ${SOURCE_JOINS}
      WHERE e.observed_on BETWEEN ?2 AND ?1 AND e.published_on<=?1 AND ${ELIGIBLE_SOURCE}
    UNION ALL
    SELECT ${ledger}, ${Array(SOURCE_FIELD_COUNT).fill('NULL').join(',')},
      json_object('region',s.region,'species',s.species,'identification',s.identification,'series_id',s.series_id,
        'source',s.source,'source_url',s.source_url,'scientific_name',s.scientific_name,'issue_kind',s.issue_kind)
      FROM birding_issue_entries e JOIN birding_issue_sources s ON e.report_id='editorial:'||s.id
        AND e.site_id='region:'||s.region AND s.observed_on=e.observed_on
      WHERE e.observed_on BETWEEN ?2 AND ?1 AND e.published_on<=?1 AND s.withdrawn_at IS NULL
    ORDER BY started_on DESC, region_order, ledger_site, species_order, observation_day DESC`)
    .bind(today, dayFrom(today, -LEDGER_DAYS));
}

// 'rare' is shown only when an admin designated it on a reviewed source. A ledger
// 'rare' written as a default (reports before 2026-12-01, or a source saved
// without a kind) is shown as notable; the ledger row and its 14-day expiry stay.
const shownKind = (ledgerKind, designated) => ledgerKind === 'rare' && designated !== 'rare' ? 'notable' : ledgerKind;

function publicObservations(ledger) {
  return ledger.flatMap(row => {
    const base = { siteId: row.ledger_site, speciesKey: row.published_species, startedOn: row.started_on,
      publishedOn: row.published_on, observedOn: row.observation_day, kind: shownKind(row.ledger_kind, null) };
    if (row.editorial !== null) {
      const editorial = JSON.parse(row.editorial);
      const item = editorialSighting(editorial);
      if (!item || item.key !== row.published_species) return [];
      const { area, species, source, identification, taxonomyStatus, scientificName } = item;
      return [{ ...base, kind: shownKind(row.ledger_kind, editorial.issue_kind), area, species, source, identification,
        taxonomyStatus, scientificName }];
    }
    // A regional row stays regional even if the sighting is now confirmed; a
    // site row is hidden once the sighting must be regional.
    const regional = row.ledger_site.startsWith('region:');
    const sighting = eligibleSightings(row).find(item => item.key === row.published_species &&
      (regional ? 'region:' + item.region === row.ledger_site : item.siteId === row.ledger_site));
    if (!sighting) return [];
    return [{ ...base, area: regional ? ISSUE_REGIONS.get(sighting.region) : row.site_name, species: sighting.key,
      source: '전국탐조지도 공개 승인 제보', identification: sighting.identification,
      taxonomyStatus: sighting.taxonomyStatus, scientificName: sighting.scientificName }];
  });
}

function activeCards(rows, today) {
  const groups = new Map();
  for (const row of rows) {
    if (row.publishedOn > today || row.observedOn > today) continue;
    const key = cardKey(row.siteId, row.startedOn);
    if (!groups.has(key)) {
      groups.set(key, { area: row.area, publishedOn: row.startedOn, siteId: row.siteId, rows: [] });
    }
    groups.get(key).rows.push(row);
  }
  for (const [key, group] of groups) {
    if (!group.rows.some(row => expiration(row) >= today)) groups.delete(key);
  }
  return groups;
}

// A regional slot only takes reports from a site whose sido names that region.
// A superset of regionOfSido (a site spanning regions passes here and is dropped
// by eligibleSightings), so a nationwide day cannot crowd out the slot's own region.
const SLOT_REGION = `CASE e.site_id ${[...ISSUE_REGIONS.keys()].map(region => `WHEN 'region:${region}' THEN (${
  [...sidoRegions].filter(([, r]) => r === region).map(([sido]) => `instr(COALESCE(json_extract(site.source_record_json,'$.sido'),''),'${sido}')>0`).join(' OR ')})`).join(' ')} ELSE 0 END`;

// Re-project only published slots that lost an owner's report. The daily writer
// can later persist a validated replacement using its existing ledger workflow.
export function birdingIssueWithdrawalAlternatives(db, today) {
  return db.prepare(`SELECT e.site_id AS ledger_site,e.species AS published_species,e.observed_on AS observation_day,
    e.published_on,COALESCE(e.issue_started_on,e.published_on) AS started_on,e.region_order,e.species_order,
    ${SOURCE_FIELDS}
    FROM report_owner_withdrawals w JOIN birding_issue_entries e ON e.report_id=w.report_id
    JOIN reports ON reports.observed_on=e.observed_on AND (reports.site_id=e.site_id OR e.site_id GLOB 'region:*')
    ${SOURCE_JOINS}
    WHERE e.observed_on BETWEEN ?2 AND ?1 AND e.published_on<=?1 AND ${ELIGIBLE_SOURCE}
      AND (reports.site_id=e.site_id OR ${SLOT_REGION})
      AND NOT EXISTS(SELECT 1 FROM report_owner_restorations r WHERE r.report_id=w.report_id)
      AND NOT EXISTS(SELECT 1 FROM birding_issue_entries occupied WHERE occupied.report_id=reports.id)
    ORDER BY started_on DESC,e.region_order,e.site_id,e.species_order,e.species,e.observed_on,reports.id LIMIT ?3`)
    .bind(today,dayFrom(today,1-Math.max(ISSUE_ACTIVE_DAYS,...Object.values(ISSUE_KIND_DAYS))),MAX_CANDIDATES+1);
}

function replacementObservations(result) {
  if (!result?.success || !Array.isArray(result.results)) return [];
  // Rows come grouped by slot. Past the limit, only the slot that was cut off
  // (and any after it) loses its alternative; earlier slots are complete.
  let rows = result.results;
  if (rows.length > MAX_CANDIDATES) {
    const cut = rows[MAX_CANDIDATES], cutKey = slotKey(cut.ledger_site, cut.published_species, cut.observation_day);
    rows = rows.slice(0, MAX_CANDIDATES).filter(row => slotKey(row.ledger_site, row.published_species, row.observation_day) !== cutKey);
  }
  const slots = new Map();
  for (const row of rows) {
    const match = eligibleSightings(row).find(item => item.siteId === row.ledger_site && item.key === row.published_species);
    if (!match) continue;
    const key = slotKey(row.ledger_site, row.published_species, row.observation_day);
    if (!slots.has(key)) slots.set(key, []);
    slots.get(key).push({ row, match });
  }
  const used = new Set();
  const replacements = [];
  for (const candidates of slots.values()) {
    const candidate = candidates.sort((a,b) => b.match.priority-a.match.priority).find(({row}) => !used.has(row.report_id));
    if (!candidate) continue;
    const {row,match} = candidate;
    used.add(row.report_id);
    replacements.push({ ...row, ledger_kind: match.kind, editorial: null });
  }
  return publicObservations(replacements);
}

export function birdingIssuePayload(result, today, alternatives = null) {
  const records = publicObservations(checkResults(result));
  // Preserve original display ordering across valid and re-projected slots.
  let substitutes = [];
  try { substitutes = replacementObservations(alternatives); } catch {}
  const groups = activeCards(records.concat(substitutes).sort((a,b) =>
    b.startedOn.localeCompare(a.startedOn)), today);
  return [...groups.values()].map(group => {
    const access = verifiedAccess.get(group.siteId);
    const info = {};
    if (access?.area === group.area && access.checkedOn <= today && today <= dayFrom(access.checkedOn, 180)) {
      for (const field of ['transit', 'parking', 'caution']) {
        if (access[field]) info[field] = access[field];
      }
    }
    const species = new Map();
    const kinds = new Set();
    let updatedOn = group.publishedOn, firstObservedOn = '9999-12-31', lastObservedOn = '', activeThrough = '';
    for (const row of group.rows) {
      if (!species.has(row.speciesKey)) {
        species.set(row.speciesKey, { species: row.species, scientificName: row.scientificName, observations: [] });
      }
      species.get(row.speciesKey).observations.push({
        observedOn: row.observedOn, source: row.source, identification: row.identification, taxonomyStatus: row.taxonomyStatus,
      });
      if (row.kind) kinds.add(row.kind);
      if (row.publishedOn > updatedOn) updatedOn = row.publishedOn;
      if (row.observedOn > lastObservedOn) lastObservedOn = row.observedOn;
      if (row.observedOn < firstObservedOn) firstObservedOn = row.observedOn;
      if (expiration(row) > activeThrough) activeThrough = expiration(row);
    }
    // Cached Pages clients schedule directly from expiresOn with a signed
    // 32-bit timer. Keep that field within 24 KST days of a fresh response.
    // The existing publication refresh re-reads the list at each KST midnight.
    const legacyLimit = dayFrom(today, 23);
    const expiresOn = activeThrough < legacyLimit ? activeThrough : legacyLimit;
    const sightings = [...species.values()].map(({ species, scientificName, observations }) => {
      observations.sort((a, b) => b.observedOn.localeCompare(a.observedOn));
      return { species, ...(scientificName && scientificName !== species ? { scientificName } : {}),
        observedOn: observations[0].observedOn, expiresOn, observations: observations.slice(0, MAX_DISPLAY_OBSERVATIONS) };
    });
    return { area: group.area, publishedOn: group.publishedOn, updatedOn, firstObservedOn, lastObservedOn, activeThrough,
      kinds: [...kinds].sort(), sightings, ...info };
  }).sort((a, b) => b.updatedOn.localeCompare(a.updatedOn) || b.publishedOn.localeCompare(a.publishedOn));
}
