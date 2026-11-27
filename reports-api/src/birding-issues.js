import { BIRD_NAME_TABLE } from './official-bird-aliases.js';
import { OFFICIAL_BIRD_NAMES } from './official-bird-names.js';
import { identifyBird } from './bird-names.js';
import {
  MAX_SPECIES, isLocationHidden, isLocationRestricted, isProtectedSpeciesReport,
  reportBreedingStatus, parseSpeciesItems, kstDateString,
} from './shared.js';

export const BIRDING_ISSUE_CRON = '0 22 * * *';
const DAY_MS = 86400000;
const SIGHTING_WINDOW_DAYS = 7;
const MAX_CANDIDATES = 500;
const MAX_REGIONS = 3;
const MAX_CARD_SPECIES = 5;
const FLOCK_MIN = 30;
const officialNames = new Set(OFFICIAL_BIRD_NAMES);
const scientificNames = new Map(BIRD_NAME_TABLE.map(([name, scientific]) => [name, scientific]));

// Narrow allowlist of familiar species. All other names require a recorded
// per-sighting taxon review even when present in the official list.
const routineSpecies = new Set([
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
const uncertainty = /[?？]|추정|미동정|미확인|아마|같음|비슷|동정\s*(?:이\s*)?(?:불확실|불가|불명|보류|의문|안\s*됨|되지\s*않)|확신\s*(?:없|어렵)|확실(?:하지|치)\s*않|또는|\b(?:uncertain|unidentified|unconfirmed|possibly|probably|not sure|maybe|cf\.|aff\.|spp?\.)/i;
const sensitive = /유조|새끼|이소|번식지|집단번식|비공개|(?:공개|노출)\s*금지|민감\s*위치|출입\s*제한|\b(?:juvenile|fledgling|roost|colony|private|sensitive)\b/i;

export function birdingIssuesEnabled(env) {
  return env.BIRDING_ISSUES_ENABLED === 'true' && env.REPORTS_PUBLICATION_REQUIRED === 'true' &&
    env.REPORTS_WRITE_MODE === 'CANONICAL_DUAL_WRITE' && env.REPORTS_PUBLIC_READS_CLOSED !== 'true';
}

function dayFrom(day, offset) {
  return new Date(Date.parse(day + 'T00:00:00Z') + offset * DAY_MS).toISOString().slice(0, 10);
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
   FROM sightings s WHERE s.checklist_id=c.checklist_id) AS issue_sightings`;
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

// Admin view of one sighting: the official-name check and whether an issue
// would need a human identification review. Protected species never appear
// in issues, so they are not offered for review.
export function identificationStatus(name) {
  const official = catalogName(name);
  if (!official) return { official: null, taxonId: null, required: false, protected: false };
  const restricted = isProtectedSpeciesReport({ species: [official] });
  return { official, taxonId: officialTaxonId(official), required: !restricted && !routineSpecies.has(official), protected: restricted };
}

function eligibleSightings(row) {
  // Treat the whole report as sensitive if it contains a protected, ambiguous,
  // or breeding-related co-sighting, even if another species would qualify.
  const raw = JSON.parse(row.location_input);
  const consent = raw?.birdingIssuesConsent === true ||
    (raw?.birdingIssuesConsent === undefined && typeof row.submitted_at === 'string' && row.submitted_at < ISSUE_OPTION_SINCE);
  if (!consent || raw.hideLocation === true || isLocationHidden(row) ||
      isLocationRestricted(row) || reportBreedingStatus(row) !== 'non_breeding' ||
      uncertainty.test([row.species, row.note, raw.species, raw.note].join(' ')) ||
      sensitive.test([row.species, row.note, raw.species, raw.note].join(' '))) return [];

  const parsed = parseSpeciesItems(String(row.species).split(' · '));
  if (!parsed.clean || parsed.duplicates.length || parsed.items.length > MAX_SPECIES) return [];
  const names = parsed.items.map(item => catalogName(item.name));
  if (names.some(name => !name) || new Set(names).size !== names.length ||
      isProtectedSpeciesReport({ species: names })) return [];

  const sightings = JSON.parse(row.issue_sightings);
  if (!Array.isArray(sightings) || sightings.length !== names.length) return [];
  const identified = new Map();
  for (const sighting of sightings) {
    const name = catalogName(sighting.name);
    if (sighting.state !== 'single' || !name || !names.includes(name) || identified.has(name)) return [];
    // An official name is not an identification. Report approval records no
    // species-level check, so a rare name still needs a recorded taxon review.
    const rare = !routineSpecies.has(name);
    if (rare && sighting.verifiedTaxon !== name + '\t' + scientificNames.get(name)) return [];
    const winter = +row.observed_on.slice(5, 7);
    const seasonal = winterSpecies.has(name) && (winter >= 11 || winter <= 2);
    // Only a separately reviewed lower bound or exact count is a flock signal.
    const flock = sighting.countSource === 'reviewed' && ['exact', 'minimum'].includes(sighting.countAccuracy) &&
      Number.isSafeInteger(sighting.count) && sighting.count >= FLOCK_MIN;
    identified.set(name, { name, priority: (rare ? 4 : 0) + (seasonal ? 2 : 0) + (flock ? 1 : 0) });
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

// One report can contribute several species to its first card, but it cannot
// later supply another card. A second report cannot repeat the same site,
// species and day. A new observation must be at least seven KST days later
// than every previously published observation of that species at that site.
const NEW_OBSERVATION = `
  NOT EXISTS (SELECT 1 FROM birding_issue_entries e
    WHERE e.report_id=json_extract(c.value,'$.reportId'))
  AND NOT EXISTS (SELECT 1 FROM birding_issue_entries e
    WHERE e.site_id=json_extract(c.value,'$.siteId') AND e.species=json_extract(c.value,'$.species')
      AND e.observed_on>date(json_extract(c.value,'$.observedOn'), '-${SIGHTING_WINDOW_DAYS} days'))`;

function compareSightings(a, b) {
  return b.priority - a.priority || b.observedOn.localeCompare(a.observedOn) ||
    a.species.localeCompare(b.species, 'ko') || a.reportId.localeCompare(b.reportId);
}

export async function publishBirdingIssues(db, today, authority) {
  const candidates = checkResults(await candidateStatement(db, today).all());
  if (candidates.length > MAX_CANDIDATES) throw new Error('BIRDING_ISSUES_CANDIDATE_LIMIT');
  const eligible = candidates.flatMap(row => eligibleSightings(row).map(({ name, priority }) => ({
    reportId: row.report_id, siteId: row.site_id, species: name, observedOn: row.observed_on, priority,
  })));
  if (!eligible.length) return 0;

  // Read only matching ledger keys. One bind parameter keeps the query within
  // D1's bound-variable limit, including busy days with many species.
  const fresh = checkResults(await db.prepare(`SELECT c.value FROM json_each(?1) c WHERE ${NEW_OBSERVATION}`)
    .bind(JSON.stringify(eligible)).all()).map(row => JSON.parse(row.value));
  const selectedSpecies = new Set();
  const regions = new Map();
  for (const entry of fresh.sort(compareSightings)) {
    const key = JSON.stringify([entry.siteId, entry.species]);
    if (selectedSpecies.has(key)) continue;
    selectedSpecies.add(key);
    if (!regions.has(entry.siteId)) regions.set(entry.siteId, []);
    const entries = regions.get(entry.siteId);
    if (entries.length < MAX_CARD_SPECIES) entries.push(entry);
  }
  const planned = [...regions.values()].sort((a, b) =>
    b[0].priority - a[0].priority || b.length - a.length || compareSightings(a[0], b[0]) ||
    a[0].siteId.localeCompare(b[0].siteId)
  ).slice(0, MAX_REGIONS).flatMap((entries, regionOrder) => entries.map((e, speciesOrder) => ({
    ...e, regionOrder, speciesOrder, expiresOn: dayFrom(e.observedOn, SIGHTING_WINDOW_DAYS - 1),
  })));
  if (!planned.length) return 0;

  // Single atomic statement: a same-day retry, concurrent writer or changed
  // publication revision cannot append a second set from the old snapshot.
  const inserted = await db.prepare(`INSERT INTO birding_issue_entries
    (site_id, species, report_id, observed_on, published_on, expires_on, region_order, species_order)
    SELECT json_extract(value,'$.siteId'), json_extract(value,'$.species'), json_extract(value,'$.reportId'),
      json_extract(value,'$.observedOn'), ?1, json_extract(value,'$.expiresOn'),
      json_extract(value,'$.regionOrder'), json_extract(value,'$.speciesOrder')
    FROM json_each(?2)
    WHERE EXISTS (SELECT 1 FROM public_publication_state WHERE id=1 AND epoch=?3
      AND CAST(revision AS TEXT)=?4 AND write_frozen=0)
      AND NOT EXISTS (SELECT 1 FROM publication_writer_claim)
      AND NOT EXISTS (SELECT 1 FROM birding_issue_entries WHERE published_on=?1)
      AND NOT EXISTS (SELECT 1 FROM json_each(?2) c WHERE NOT (${NEW_OBSERVATION}))
    `).bind(today, JSON.stringify(planned), authority.epoch, authority.revision).run();
  if (!inserted?.success) throw new Error('BIRDING_ISSUES_WRITE_FAILED');
  return inserted.meta.changes;
}

export function birdingIssueStatement(db, today) {
  // Recheck the entire source, with the current approval and privacy policy,
  // in the same snapshot as the public permission and recommendation reads.
  return db.prepare(`SELECT ${SOURCE_FIELDS}, e.species AS published_species, e.published_on, e.expires_on
    FROM birding_issue_entries e JOIN reports ON reports.id=e.report_id AND reports.site_id=e.site_id
      AND reports.observed_on=e.observed_on ${SOURCE_JOINS}
    WHERE e.expires_on>=?1 AND e.published_on<=?1 AND ${ELIGIBLE_SOURCE}
    ORDER BY e.published_on DESC, e.region_order, e.site_id, e.species_order`).bind(today);
}

export function birdingIssuePayload(result, today) {
  const groups = new Map();
  for (const row of checkResults(result)) {
    if (!eligibleSightings(row).some(sighting => sighting.name === row.published_species)) continue;
    const key = JSON.stringify([row.published_on, row.site_id]);
    if (!groups.has(key)) {
      const access = verifiedAccess.get(row.site_id);
      const info = {};
      if (access?.area === row.site_name && access.checkedOn <= today && today <= dayFrom(access.checkedOn, 180)) {
        for (const field of ['transit', 'parking', 'caution']) {
          if (access[field]) info[field] = access[field];
        }
      }
      groups.set(key, { area: row.site_name, publishedOn: row.published_on, sightings: [], ...info });
    }
    groups.get(key).sightings.push({ species: row.published_species, observedOn: row.observed_on, expiresOn: row.expires_on });
  }
  return [...groups.values()];
}
