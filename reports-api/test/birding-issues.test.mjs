import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { planAction } from '../src/admin-actions.js';
import { BIRDING_ISSUE_CRON, birdingIssuePayload, birdingIssueStatement, identificationStatus, officialTaxonId, publishBirdingIssues } from '../src/birding-issues.js';
import { handleRequest as adminHandler } from '../src/admin.js';
import { ADMIN_PAGE } from '../src/admin-page.js';
import { environments, installAuthStubs } from '../local-test/helpers.mjs';
import { adminIdentity, persistAdmin, persistQuick, quickInput } from '../src/canonical/persistence.js';
import { publicationAnchor } from '../src/publication.js';
import { handleRequest, handleScheduled } from '../src/public.js';
import { BIRD_NAME_TABLE } from '../src/official-bird-aliases.js';
import { OFFICIAL_BIRD_NAMES } from '../src/official-bird-names.js';
import { identifyBird } from '../src/bird-names.js';
import { kstDateString, sha256Hex } from '../src/shared.js';
import { strictWriterDb } from '../src/writer-fence.js';
import { canonicalDb, ORIGIN } from './helpers.mjs';

const now = new Date('2026-11-26T22:00:00Z');
const today = kstDateString(now);
const actor = 'curator@example.test';
const nonce = '1'.repeat(32);
const migration = readFileSync(new URL('../migrations/0009_birding_issues.sql', import.meta.url), 'utf8');
const taxaMigration = readFileSync(new URL('../migrations/0010_official_taxa.sql', import.meta.url), 'utf8');
const updatesMigration = readFileSync(new URL('../migrations/0011_birding_issue_updates.sql', import.meta.url), 'utf8');
const curationMigration = readFileSync(new URL('../migrations/0012_birding_issue_curation.sql', import.meta.url), 'utf8');
const curationRollback = readFileSync(new URL('../migrations-rollback/0012_birding_issue_curation.down.sql', import.meta.url), 'utf8');
const withoutLegacyDeadlines = cards => cards.map(card => ({ ...card,
  sightings: card.sightings.map(({ expiresOn, ...row }) => row) }));

function fixture(t, { migrate = true, enabled = true, taxa = false, discovery = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now });
  const primary = canonicalDb({ strict: false });
  const db = strictWriterDb(primary, true);
  t.after(() => db.sqlite.close());
  if (migrate) db.sqlite.exec(migration + updatesMigration + curationMigration);
  if (taxa) db.sqlite.exec(taxaMigration);
  // D1 queues atomic batches across concurrent invocations. The SQLite test
  // adapter shares a connection, so prevent overlapping BEGIN calls here.
  let pendingBatch = Promise.resolve();
  const session = { ...primary, batch(statements) {
    const next = pendingBatch.then(() => primary.batch(statements));
    pendingBatch = next.catch(() => {});
    return next;
  } };
  const binding = { withSession(mode) { assert.equal(mode, 'first-primary'); return session; } };
  const env = {
    REPORTS_DB: binding,
    ENVIRONMENT: 'production',
    REPORTS_WRITE_MODE: 'CANONICAL_DUAL_WRITE',
    REPORTS_PUBLICATION_REQUIRED: 'true',
    REPORTS_CONFIRMATION_REQUIRED: 'true',
    FIELD_NEWS_RETIRED: 'true',
    BIRDING_ISSUES_ENABLED: String(enabled),
    ...(discovery ? { BIRDING_ISSUES_DISCOVERY_ENABLED: 'true' } : {}),
  };
  // Synthetic registry rows. 'park' stands for an unregistered city park (no real record is used).
  for (const [id, name, sido] of [['116', '시흥갯골생태공원', '경기'], ['131', '을숙도철새공원', '부산'], ['143', '강서습지생태공원', '서울'],
    ['2', '시험 지역 2', '충남'], ['3', '시험 지역 3', '인천'], ['4', '시험 지역 4', '전남'],
    ['park', '시험 도시공원', '서울'], ['border', '시험 경계 지역', '전북·충남']]) {
    db.sqlite.prepare(`INSERT INTO sites (site_id,site_name,registry_source,registry_revision,source_record_json,created_at)
      VALUES (?,?,'index.html:siteData','test',?,?)`).run(id, name,
      JSON.stringify({ parkingV23: '미검증 주차', localBirdingTip: '미검증 주의', sido }), now.toISOString());
  }
  const controller = { cron: BIRDING_ISSUE_CRON, scheduledTime: now.getTime() };
  async function action(id, patch, by = actor) {
    const before = db.sqlite.prepare('SELECT * FROM reports WHERE id=?').get(id);
    const { revision } = db.sqlite.prepare('SELECT revision FROM checklists WHERE checklist_id=?').get(id);
    const body = { ...patch, expected_revision: revision, request_id: crypto.randomUUID() };
    const at = new Date().toISOString();
    const plan = await planAction(db, body, before, { email: by }, at);
    const identity = await adminIdentity(body, id, by);
    await persistAdmin(db, { id, body, actor: by, identity, plan, before, now: at });
  }
  async function submit(options = {}) {
    const id = crypto.randomUUID();
    const { name = '까치', date = kstDateString(), note = null, consent = true, hide = false, site = '131', approve = true, by,
      pendingPublic = 0 } = options;
    const { report, input } = quickInput({
      request_id: id, species: name, observedOn: date, note, lat: 35, lon: 127, non_breeding_confirmed: true,
      ...(consent === null ? {} : { birdingIssuesConsent: consent }),
      ...(hide ? { hideLocation: true } : {}), namePublic: true, reporter: 'synthetic-reporter',
    });
    await persistQuick(db, {
      id, species: report.speciesText, status: 'pending', observed_on: date, note: report.note,
      lat: report.lat, lon: report.lon, received_at: new Date().toISOString(), ip_hash: 'test', dedupe_hash: id,
      reporter: report.reporter, name_public: report.namePublic, pending_public: pendingPublic,
      approx_lat: null, approx_lon: null, site_id: null, spot_key: null, decided_at: null, admin_note: null,
      bird_count: null, public_lat: hide ? 35.02 : null, public_lon: hide ? 127.02 : null,
    }, input, { ok: true, id, status: 'pending' }, await sha256Hex(id));
    if (approve) await action(id, { action: 'approve', siteId: site }, by);
    return id;
  }
  async function review(id, { taxon = null, count = null } = {}) {
    const body = { action: 'approve', sightingReviews: [{
      sighting_id: `sighting:${id}:1`, taxon_id: taxon,
      count_value: count, count_accuracy: count === null ? 'unknown' : 'exact',
    }] };
    await action(id, body);
  }
  async function read() {
    const state = await publicationAnchor(binding, { nonce });
    const params = new URLSearchParams({
      days: '14', birdingIssues: '1', nonce, contract: state.contract,
      expectedEpoch: state.epoch, expectedRevision: state.revision,
    });
    return handleRequest(new Request('https://reports.example/reports/recent-sites?' + params, { headers: ORIGIN }), env);
  }
  const capabilities = () => handleRequest(new Request('https://reports.example/reports/capabilities', { headers: ORIGIN }), env);
  function advance(days) {
    const stamp = now.getTime() + days * 86400000;
    t.mock.timers.setTime(stamp);
    controller.scheduledTime = stamp;
  }
  return { db, primary, env, read, submit, review, action, binding, capabilities, advance, run: () => handleScheduled(controller, env) };
}

test('공식 국명과 별칭 DB의 전체 598종은 일대일이며 기존 식별기가 같은 종으로 해석한다', () => {
  assert.equal(BIRD_NAME_TABLE.length, 598);
  assert.deepEqual([...new Set(BIRD_NAME_TABLE.map(([ko]) => ko))].sort(), [...OFFICIAL_BIRD_NAMES].sort());
  for (const column of [0, 1, 2]) {
    assert.equal(new Set(BIRD_NAME_TABLE.map(row => row[column].toLowerCase())).size, 598);
    for (const row of BIRD_NAME_TABLE) assert.equal(identifyBird(row[column])?.key, row[0]);
  }
});

test('명시적 이슈 동의는 이름 동의와 별도로 보존하며 그 밖의 형식은 거절한다', () => {
  const base = { request_id: crypto.randomUUID(), non_breeding_confirmed: true, lat: 35, lon: 127,
    species: '까치', observedOn: kstDateString(), namePublic: true };
  assert.equal(Object.hasOwn(quickInput(base).input, 'birdingIssuesConsent'), false);
  assert.equal(quickInput({ ...base, birdingIssuesConsent: true }).input.birdingIssuesConsent, true);
  assert.throws(() => quickInput({ ...base, birdingIssuesConsent: 'true' }), { code: 'BIRDING_ISSUES_CONSENT_INVALID' });
});

// 2026-11-30 운영 방침: 미등재 종명·동정 미확정·종별 동정 미확인은 더 이상 게시 차단 사유가 아니다
// (아래 '미확정·미등재·미동정 제보도 게시한다' 시험). 동의·승인·보호종·번식·위치 가림 차단은 그대로다.
test('무자료, 대기, 비공개, 시스템 승인, 보호종과 민감 기록은 발행하지 않는다', async t => {
  const f = fixture(t);
  f.advance(1); // after the issue option reached reporters
  await f.submit({ approve: false });
  await f.submit({ approve: false, pendingPublic: 1 }); // unverified pending marker on the map
  await f.submit({ consent: null });
  await f.submit({ consent: false });
  await f.submit({ by: 'system:auto-public' });
  await assert.rejects(f.submit({ name: '까치?' }), { code: 'SPECIES_INVALID' });
  await f.submit({ name: '까치', note: '유조 관찰' });
  await assert.rejects(f.submit({ name: '대륙솔새', note: '둥지 확인 추정' }), { code: 'BREEDING_REPORT_NOT_ALLOWED' });
  await f.submit({ name: '대륙솔새', note: '추정, 출입 제한 구역', site: 'park' });
  await f.submit({ name: '까치 · 매' });
  await f.submit({ name: '매' });
  await f.submit({ name: 'Falco peregrinus', note: '추정', site: 'park' });
  await f.submit({ hide: true });
  await f.submit({ hide: true, name: '대륙솔새', note: '추정', site: 'park' });
  await f.submit({ date: '2026-11-20' });
  // A tentative or unlisted sighting needs a single region; a site spanning regions has none.
  await f.submit({ name: '대륙솔새', note: '추정', site: 'border' });
  await f.run();
  const response = await f.read();
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual((await response.json()).birdingIssues, []);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 0);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_runs WHERE status='success' AND new_count=0"), 1);
});

test('계절종, 검토된 무리, 별도 검증 희귀종을 우선하고 당일 동시 실행에도 최대 세 지역만 발행한다', async t => {
  const f = fixture(t);
  const rare = '노랑지빠귀';
  const scientific = BIRD_NAME_TABLE.find(([name]) => name === rare)[1];
  f.db.sqlite.prepare(`INSERT INTO taxa (taxon_id,source_taxon_key,korean_name,scientific_name,taxon_rank,
    taxonomy_source,taxonomy_version,taxon_status,created_at) VALUES ('rare','rare',?,?,'species','test','2025','accepted',?)`
  ).run(rare, scientific, now.toISOString());
  const rareId = await f.submit({ site: '4', name: rare, date: '2026-11-21' });
  await f.review(rareId, { taxon: 'rare' });
  await f.submit({ site: '3', name: '청둥오리' });
  const flock = await f.submit({ site: '2', name: '참새' });
  await f.review(flock, { count: 85 });
  await f.submit({ site: '131', name: '까치' });
  await f.submit({ site: '4', name: '참새', date: '2026-11-22' });
  // Raw data and the canonical report tables remain byte-for-byte unchanged.
  const source = () => JSON.stringify(['reports', 'checklists', 'raw_submissions', 'reviews']
    .map(table => f.db.sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()));
  const before = source();
  await Promise.all([f.run(), f.run()]);
  assert.equal(source(), before);
  const response = await f.read(), body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body.birdingIssues.map(post => post.area), ['시험 지역 4', '시험 지역 3', '시험 지역 2']);
  assert.deepEqual(body.birdingIssues[0].sightings.map(s => [s.species, s.observedOn, s.observations[0].identification]), [
    [rare, '2026-11-21', 'confirmed'],
    ['참새', '2026-11-22', 'reported'],
  ]);
  assert.doesNotMatch(JSON.stringify(body.birdingIssues), /report_id|reporter|note|latitude|coordinates|siteId|하단역/);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 4);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_runs WHERE status='success' AND new_count=3"), 1);

  t.mock.timers.setTime(now.getTime() + 86400000);
  const nextDay = await (await f.read()).json();
  assert.deepEqual(withoutLegacyDeadlines(nextDay.birdingIssues), withoutLegacyDeadlines(body.birdingIssues));
});

test('중복은 막고 후속 관찰은 기존 카드에 누적하며 새 관찰이 없으면 유지한다', async t => {
  const f = fixture(t);
  const first = await f.submit({ name: 'Oriental Magpie' });
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 1);
  assert.equal(birdingIssuePayload(await birdingIssueStatement(f.db, today).all(), today).length, 1);
  const post = (await (await f.read()).json()).birdingIssues[0];
  assert.equal(post.sightings.length, 1);
  assert.equal(post.sightings[0].species, '까치');
  assert.equal(post.activeThrough, '2026-12-26');
  const legacyDelay = Date.parse(post.sightings[0].expiresOn + 'T00:00:00+09:00') + 86400000
    - Date.parse(today + 'T00:00:00+09:00');
  assert.ok(legacyDelay > 0 && legacyDelay < 2147483647);
  assert.equal(f.db.sqlite.prepare('SELECT expires_on FROM birding_issue_entries').get().expires_on, '2026-12-03');
  assert.match(post.transit, /하단역/);
  assert.match(post.parking, /공영주차장/);
  assert.match(post.caution, /지정 관찰로/);
  assert.doesNotMatch(JSON.stringify(post), new RegExp(first));

  f.advance(1);
  await f.submit({ name: '까치', date: today });
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 1);
  assert.deepEqual(withoutLegacyDeadlines((await (await f.read()).json()).birdingIssues), withoutLegacyDeadlines([post]));

  f.advance(6);
  await f.submit({ name: '까치' });
  const beforeUpdate = await publicationAnchor(f.binding, { nonce });
  await f.run();
  assert.notEqual((await publicationAnchor(f.binding, { nonce })).revision, beforeUpdate.revision);
  const supplemented = (await (await f.read()).json()).birdingIssues;
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 2);
  assert.equal(supplemented.length, 1);
  assert.equal(supplemented[0].publishedOn, today);
  assert.equal(supplemented[0].updatedOn, kstDateString());
  assert.deepEqual(supplemented[0].sightings[0].observations.map(row => row.observedOn), [kstDateString(), today]);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_runs WHERE updated_count=1 AND new_count=0"), 1);

  f.advance(7);
  await f.run();
  assert.deepEqual(withoutLegacyDeadlines((await (await f.read()).json()).birdingIssues), withoutLegacyDeadlines(supplemented));

  f.advance(36);
  await f.run();
  assert.deepEqual((await (await f.read()).json()).birdingIssues, []);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 2);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_runs WHERE ended_count=1"), 1);

  f.advance(37);
  await f.submit({ name: '까치' });
  await f.run();
  assert.equal((await (await f.read()).json()).birdingIssues[0].publishedOn, kstDateString());
});

test('한 제보의 여러 종은 첫 카드에만 기여한다', async t => {
  const f = fixture(t);
  await f.submit({ name: '까치, 참새, 박새, 직박구리, 멧비둘기, 딱새' });
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 5);
  f.advance(1);
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 5);
});

test('0011은 기존 카드와 원장 행을 보존하고 더 긴 유효기간과 같은 카드의 후속 관찰에 적용한다', async t => {
  const f = fixture(t, { migrate: false });
  f.db.sqlite.exec(migration);
  const report = await f.submit();
  f.db.sqlite.prepare('INSERT INTO birding_issue_entries VALUES (?,?,?,?,?,?,?,?)')
    .run('131', '까치', report, today, today, '2026-12-03', 0, 0);
  const legacy = f.db.sqlite.prepare('SELECT * FROM birding_issue_entries').get();
  f.db.sqlite.exec(updatesMigration);
  assert.deepEqual({ ...f.db.sqlite.prepare('SELECT * FROM birding_issue_entries').get() }, { ...legacy, issue_started_on: null });
  f.db.sqlite.exec(curationMigration);
  assert.deepEqual({ ...f.db.sqlite.prepare('SELECT * FROM birding_issue_entries').get() },
    { ...legacy, issue_started_on: null, issue_kind: null });
  f.advance(8);
  await f.submit();
  await f.run();
  const [card, ...other] = (await (await f.read()).json()).birdingIssues;
  assert.deepEqual(other, []);
  assert.equal(card.publishedOn, today);
  assert.equal(card.updatedOn, kstDateString());
  assert.deepEqual(card.sightings[0].observations.map(row => row.observedOn), [kstDateString(), today]);
});

test('실행 기록 저장까지 성공해야 발행하며 실패 시 기존 카드를 유지하고 같은 날 재시도할 수 있다', async t => {
  const f = fixture(t);
  await f.submit();
  await f.run();
  const before = (await (await f.read()).json()).birdingIssues;
  f.advance(1);
  await f.submit();
  f.db.sqlite.exec("CREATE TRIGGER fail_issue_success BEFORE INSERT ON birding_issue_runs WHEN NEW.status='success' BEGIN SELECT RAISE(ABORT,'fixture'); END;");
  await assert.rejects(f.run(), /BIRDING_ISSUES_SCHEDULE_FAILED/);
  assert.deepEqual(withoutLegacyDeadlines((await (await f.read()).json()).birdingIssues), withoutLegacyDeadlines(before));
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 1);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_runs WHERE status='failed' AND failed_count=1"), 1);
  f.db.sqlite.exec('DROP TRIGGER fail_issue_success');
  await f.run();
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 2);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_runs WHERE updated_count=1 AND status='success'"), 1);
});

test('외부 자료는 관리자 공개 검토를 거쳐 이슈에만 실리고 철회하면 즉시 숨긴다', async t => {
  const f = fixture(t);
  const auth = await installAuthStubs();
  t.after(() => auth.restore());
  const { admin } = environments(f.primary);
  const unlistedId = crypto.randomUUID(), tentativeId = crypto.randomUUID(), unidentifiedId = crypto.randomUUID();
  const lead = {
    region: 'capital', species: 'Orthornis novus', identification: 'tentative',
    source: 'nie', sourceUrl: 'https://www.nie.re.kr/fixture/private-reference?private=synthetic',
    observedOn: today, sourceVerified: true, nonBreeding: true, nonSensitive: true, protectedSpeciesExcluded: true,
  };
  const request = (method, path, body, headers = {}) => adminHandler(new Request(
    'https://admin.example/admin/api/' + path, { method, body: body && JSON.stringify(body),
      headers: { 'Cf-Access-Jwt-Assertion': auth.token, 'Content-Type': 'application/json', ...headers } }), admin);
  const put = (id, input, headers) => request('PUT', 'birding-issues/sources/' + id, input, headers);
  assert.equal((await put(unlistedId, lead, { 'Cf-Access-Jwt-Assertion': '' })).status, 403);
  assert.equal((await put(unlistedId, lead, { Origin: 'https://example.test' })).status, 403);
  for (const change of [
    { nonSensitive: false }, { protectedSpeciesExcluded: false }, { nonBreeding: false }, { sourceVerified: false },
    { species: '매' }, { species: 'Falco peregrinus' }, { region: 'exact-place' }, { lat: 35 },
    { species: '매 추정' }, { species: '매추정' }, { species: '큰고니류' }, { species: '대륙솔새 추정' }, { sourceUrl: 'https://www.nie.re.kr.example.test/fixture' }, { observedOn: '2026-11-31' },
  ]) assert.equal((await put(unlistedId, { ...lead, ...change })).status, 400, JSON.stringify(change));

  const stats = async () => {
    const response = await request('GET', 'stats');
    assert.equal(response.status, 200);
    return response.json();
  };
  const statsBefore = await stats();
  const officialBefore = ['reports', 'raw_submissions', 'checklists', 'sightings', 'taxa', 'reviews']
    .map(table => f.db.count('SELECT COUNT(*) AS n FROM ' + table));
  assert.equal((await put(unlistedId, lead)).status, 200);
  assert.equal((await put(unlistedId, lead)).status, 200);
  const sourcePath = 'birding-issues/sources/' + unlistedId;
  assert.equal((await request('GET', sourcePath, undefined, { 'Cf-Access-Jwt-Assertion': '' })).status, 403);
  const stored = await request('GET', sourcePath);
  assert.equal(stored.headers.get('Cache-Control'), 'no-store');
  assert.equal((await stored.json()).source.source_url, lead.sourceUrl);
  assert.equal((await put(unlistedId, { ...lead, region: 'jeju' })).status, 409);
  assert.equal((await put(tentativeId, { ...lead, species: '노랑지빠귀' })).status, 200);
  assert.equal((await put(unidentifiedId, { ...lead, species: '', identification: 'unidentified',
    seriesId: crypto.randomUUID() })).status, 200);
  assert.deepEqual((await (await f.read()).json()).birdingIssues, []);
  await f.run();
  const result = await (await f.read()).json();
  assert.deepEqual(result.sites, []);
  assert.equal(result.birdingIssues.length, 1);
  const [card] = result.birdingIssues;
  assert.equal(card.area, '수도권');
  assert.deepEqual(card.sightings.map(({ species, observations: [obs] }) => [species, obs.identification, obs.taxonomyStatus, obs.source]),
    [['노랑지빠귀', 'tentative', 'listed', '국립생태원'], ['Orthornis novus', 'tentative', 'unlisted', '국립생태원'],
      ['미동정 조류', 'unidentified', 'unidentified', '국립생태원']]);
  assert.doesNotMatch(JSON.stringify(card), /private-reference|example\.test|seriesId|sourceUrl|siteId|coordinates|latitude/);
  assert.deepEqual(['reports', 'raw_submissions', 'checklists', 'sightings', 'taxa', 'reviews']
    .map(table => f.db.count('SELECT COUNT(*) AS n FROM ' + table)), officialBefore);
  assert.deepEqual(await stats(), statsBefore);
  const history = await (await request('GET', 'birding-issues/runs')).json();
  assert.equal(history.runs[0].new_count, 1);
  assert.equal(Object.hasOwn(history.runs[0], 'active_keys'), false);
  const before = await publicationAnchor(f.binding, { nonce });
  assert.equal((await request('DELETE', sourcePath)).status, 200);
  const after = await publicationAnchor(f.binding, { nonce });
  assert.notEqual(before.revision, after.revision);
  assert.doesNotMatch(JSON.stringify((await (await f.read()).json()).birdingIssues), /Orthornis/);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 3);
});

test('공식 확인 필드만 표시하고, 안내 확인 기한을 넘기면 이슈에서 빠진다', async t => {
  const f = fixture(t);
  await f.submit({ site: '116' });
  await f.submit({ site: '143' });
  await f.submit({ site: '3' });
  await f.run();
  const issues = (await (await f.read()).json()).birdingIssues;
  const byArea = new Map(issues.map(issue => [issue.area, issue]));
  assert.match(byArea.get('강서습지생태공원').transit, /강서07/);
  assert.match(byArea.get('강서습지생태공원').caution, /지정 구역/);
  assert.match(byArea.get('시흥갯골생태공원').parking, /시흥도시공사/);
  assert.equal(Object.hasOwn(byArea.get('시흥갯골생태공원'), 'caution'), false);
  assert.doesNotMatch(JSON.stringify(issues), /미검증/);
  f.advance(181);
  await f.submit({ site: '116' });
  await f.run();
  const after = (await (await f.read()).json()).birdingIssues;
  assert.deepEqual(Object.keys(after[0]).sort(),
    ['activeThrough', 'area', 'firstObservedOn', 'kinds', 'lastObservedOn', 'publishedOn', 'sightings', 'updatedOn']);
});

test('승인 철회와 위치 보호를 재검증하고 운영 긴급 차단을 따른다', async t => {
  const f = fixture(t);
  const first = await f.submit();
  const second = await f.submit({ name: '참새' });
  await f.run();
  assert.equal((await (await f.read()).json()).birdingIssues[0].sightings.length, 2);
  await f.action(first, { action: 'unpublish' });
  assert.deepEqual((await (await f.read()).json()).birdingIssues[0].sightings.map(s => s.species), ['참새']);
  await f.action(second, { action: 'hide', hide: true });
  assert.deepEqual((await (await f.read()).json()).birdingIssues, []);
  f.env.REPORTS_PUBLIC_READS_CLOSED = 'true';
  assert.equal((await f.read()).status, 503);
  await f.run();
});

// R19: after the public map closes, the 07:00 run still writes the ledger the member map reads; the public answer stays closed.
test('공개 읽기를 닫아도 07:00 탐조 이슈는 생성되고 공개 응답에는 나오지 않는다', async t => {
  const f = fixture(t);
  await f.submit();
  f.env.REPORTS_PUBLIC_READS_CLOSED = 'true';
  await f.run();
  assert.ok(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries') > 0);
  assert.equal((await f.read()).status, 503);
  f.env.BIRDING_ISSUES_UPDATES_ENABLED = 'false'; // its own stop switch still works
  f.db.sqlite.exec('DELETE FROM birding_issue_entries');
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 0);
});

test('정지 플래그, 조회 실패 또는 원본 변경은 발행하지 않고 기존 추천 조회는 유지한다', async t => {
  const f = fixture(t, { migrate: false, enabled: false });
  const id = await f.submit();
  await f.run();
  f.env.BIRDING_ISSUES_ENABLED = 'true';
  await assert.rejects(f.run(), /BIRDING_ISSUES_SCHEDULE_FAILED/);
  const response = await f.read(), body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.sites.length, 1);
  assert.equal(Object.hasOwn(body, 'birdingIssues'), false);
  f.db.sqlite.exec(migration + updatesMigration + curationMigration);
  const authority = await publicationAnchor(f.binding, { nonce });
  await f.action(id, { action: 'site', siteId: '2' });
  await assert.rejects(publishBirdingIssues(f.primary, today, authority), /BIRDING_ISSUES_AUTHORITY_CHANGED/);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 0);
});

test('선택란 이전 공개 승인 제보는 승인 전 표시 플래그와 관계없이 게시하고, 종별 동정 미확인 희귀종도 게시하며 이후 미선택은 제외한다', async t => {
  const f = fixture(t);
  const legacy = await f.submit({ consent: null, pendingPublic: 1, name: '물닭', site: '2' });
  assert.equal(f.db.count(`SELECT COUNT(*) AS n FROM reports WHERE id='${legacy}' AND status='approved' AND pending_public=1`), 1);
  assert.equal(f.db.count(`SELECT COUNT(*) AS n FROM checklists WHERE checklist_id='${legacy}' AND pending_public=1`), 1);
  await f.submit({ consent: null, pendingPublic: 1, name: '노랑지빠귀', site: '116' }); // rare, no taxon review: published as reported
  f.advance(0.5); // 2026-11-27T10:00Z: same KST day, after the option reached reporters
  await f.submit({ consent: null, name: '까치', site: '3' });
  await f.submit({ consent: true, name: '참새', site: '4' });
  const source = () => JSON.stringify(['reports', 'checklists', 'raw_submissions', 'sightings', 'reviews']
    .map(table => f.db.sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()));
  const before = source();
  await f.run();
  assert.equal(source(), before);
  const issues = (await (await f.read()).json()).birdingIssues;
  assert.deepEqual(issues.map(issue => [issue.area, issue.sightings.map(s => [s.species, s.observations[0].identification])]),
    [['시흥갯골생태공원', [['노랑지빠귀', 'reported']]], ['시험 지역 2', [['물닭', 'reported']]], ['시험 지역 4', [['참새', 'reported']]]]);
  await f.action(legacy, { action: 'unpublish' });
  assert.deepEqual((await (await f.read()).json()).birdingIssues.map(issue => issue.area), ['시흥갯골생태공원', '시험 지역 4']);
});

test('기존 동의를 그대로 두고 0009를 적용하면 선택 전 기존 제보만 게시하고 기능 끄기·다시 켜기가 원본을 보존한다', async t => {
  const f = fixture(t, { migrate: false, enabled: false });
  await f.submit({ consent: null, name: '까치' });
  await f.submit({ consent: false, name: '참새' });
  const source = () => JSON.stringify(['reports', 'checklists', 'raw_submissions', 'sightings', 'reviews', 'audit_log', 'sites']
    .map(table => f.db.sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()));
  const before = source();
  assert.equal((await (await f.capabilities()).json()).quickReport.birdingIssuesConsent, true);
  f.db.sqlite.exec(migration + updatesMigration + curationMigration);
  assert.equal(source(), before);
  assert.throws(() => f.db.sqlite.exec(migration), /already exists/);
  assert.equal(Object.hasOwn(await (await f.read()).json(), 'birdingIssues'), false);
  f.env.BIRDING_ISSUES_ENABLED = 'true';
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 1);
  // The explicit decline (참새) stays out; the pre-option report (까치) is published.
  assert.deepEqual((await (await f.read()).json()).birdingIssues[0].sightings.map(s => s.species), ['까치']);
  assert.equal(source(), before);

  const after = source();
  f.env.BIRDING_ISSUES_ENABLED = 'false';
  await f.run();
  assert.equal(Object.hasOwn(await (await f.read()).json(), 'birdingIssues'), false);
  f.env.BIRDING_ISSUES_ENABLED = 'true';
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 1);
  assert.equal(source(), after);
});

test('0010은 공식 598종 국명·학명을 taxa에만 그대로 넣고 다시 적용하면 거부된다', async t => {
  const f = fixture(t);
  assert.match(taxaMigration.replaceAll('\r\n', '\n'), /^(?:--.*\n|INSERT INTO taxa \(taxon_id,source_taxon_key,korean_name,scientific_name,taxon_rank,taxonomy_source,taxonomy_version,taxon_status,created_at\) VALUES\n(?:\('[^\n]*'\)[,;]\n)+)+$/);
  const statements = taxaMigration.split(/\r?\n/).filter(line => !line.startsWith('--')).join('\n');
  assert.doesNotMatch(statements, /\b(?:UPDATE|DELETE|DROP|ALTER|REPLACE|CREATE)\b|INTO (?!taxa )/);
  const source = () => JSON.stringify(['reports', 'checklists', 'raw_submissions', 'sightings', 'reviews', 'sites']
    .map(table => f.db.sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()));
  await f.submit({ name: '노랑지빠귀' });
  const before = source();
  f.db.sqlite.exec(taxaMigration);
  assert.equal(source(), before);
  const rows = f.db.sqlite.prepare('SELECT * FROM taxa ORDER BY rowid').all();
  assert.equal(rows.length, 598);
  assert.deepEqual(rows.map(r => [r.korean_name, r.scientific_name]), BIRD_NAME_TABLE.map(([ko, sci]) => [ko, sci]));
  for (const r of rows) {
    assert.equal(r.taxon_id, officialTaxonId(r.korean_name));
    assert.equal(r.source_taxon_key, r.scientific_name);
    assert.deepEqual([r.taxon_rank, r.taxon_status, r.taxonomy_source, r.taxonomy_version], ['species', 'accepted', 'KOS', '2025-v2.1']);
    assert.equal(identifyBird(r.korean_name)?.key, r.korean_name);
    assert.equal(identifyBird(r.scientific_name)?.key, r.korean_name);
  }
  assert.equal(new Set(rows.map(r => r.taxon_id)).size, 598);
  assert.deepEqual(rows.map(r => r.korean_name).sort(), [...OFFICIAL_BIRD_NAMES].sort());
  assert.throws(() => f.db.sqlite.exec(taxaMigration), /UNIQUE/);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM taxa'), 598);
});

test('공식 종명 검증과 실제 동정 확인 대상을 구분한다', () => {
  assert.deepEqual(identificationStatus('까치'), { official: '까치', taxonId: officialTaxonId('까치'), required: false, protected: false });
  assert.equal(identificationStatus(BIRD_NAME_TABLE.find(([ko]) => ko === '까치')[1]).official, '까치');
  assert.equal(identificationStatus('노랑지빠귀').required, true);
  assert.deepEqual(identificationStatus('매'), { official: '매', taxonId: officialTaxonId('매'), required: false, protected: true });
  assert.deepEqual(identificationStatus('까지'), { official: null, taxonId: null, required: false, protected: false });
});

test('승인된 제보는 확인한 종만 확정으로 바뀌고, 개체수와 승인 시각은 그대로이며, 취소는 제보 종명으로 되돌리고, 종명 정정은 비번식 확인을 무효로 해 이슈에서 내린다', async t => {
  const f = fixture(t, { taxa: true });
  const id = await f.submit({ consent: null, name: '노랑지빠귀 3, 흰배지빠귀', site: '2' });
  const first = `sighting:${id}:1`, second = `sighting:${id}:2`;
  const report = () => f.db.sqlite.prepare('SELECT status, decided_at, species, bird_count, observed_on, site_id FROM reports WHERE id=?').get(id);
  const counts = () => f.db.sqlite.prepare('SELECT sighting_id, species_identified, count_value, count_accuracy, count_source FROM sightings WHERE checklist_id=? ORDER BY source_ordinal').all(id);
  const verified = () => f.db.count(`SELECT COUNT(*) AS n FROM reviews WHERE checklist_id='${id}' AND decision='corrected' AND validated_taxon_id IS NOT NULL`);
  const issues = async () => (await (await f.read()).json()).birdingIssues.flatMap(issue =>
    issue.sightings.map(s => [s.species, s.observations[0].identification]));
  const reportBefore = report(), countsBefore = counts();
  assert.equal(countsBefore[0].count_value, 3);
  // Identification review is no longer a publication condition: both species are posted as reported.
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 2);
  assert.deepEqual(await issues(), [['노랑지빠귀', 'reported'], ['흰배지빠귀', 'reported']]);

  // Only the species the admin checked becomes 'confirmed'.
  await f.action(id, { action: 'identify', sightingReviews: [{ sighting_id: first, taxon_id: officialTaxonId('노랑지빠귀') }] });
  assert.deepEqual(report(), reportBefore);
  assert.deepEqual(counts(), countsBefore);
  assert.equal(verified(), 1);
  assert.deepEqual(await issues(), [['노랑지빠귀', 'confirmed'], ['흰배지빠귀', 'reported']]);
  await f.action(id, { action: 'identify', sightingReviews: [{ sighting_id: second, taxon_id: officialTaxonId('흰배지빠귀') }] });
  assert.deepEqual(report(), reportBefore);
  assert.deepEqual(await issues(), [['노랑지빠귀', 'confirmed'], ['흰배지빠귀', 'confirmed']]);

  // Cancelling one confirmation returns that species to 'reported'.
  await f.action(id, { action: 'identify', sightingReviews: [{ sighting_id: second, taxon_id: null }] });
  assert.deepEqual(await issues(), [['노랑지빠귀', 'confirmed'], ['흰배지빠귀', 'reported']]);
  assert.deepEqual(counts(), countsBefore);

  // A species correction rebuilds the sightings, so every earlier confirmation stops counting.
  // It also voids the reporter's non-breeding confirmation (existing protection rule), so the
  // report leaves the issues and is not posted again with its corrected species.
  await f.action(id, { action: 'approve', species: '노랑지빠귀 3, 개똥지빠귀' });
  assert.deepEqual(await issues(), []);
  assert.equal(f.db.count(`SELECT COUNT(*) AS n FROM sightings WHERE checklist_id='${id}' AND taxon_id IS NOT NULL`), 0);
  f.advance(1);
  await f.run();
  assert.deepEqual(await issues(), []);
  assert.equal(f.db.count(`SELECT COUNT(*) AS n FROM birding_issue_entries WHERE report_id='${id}'`), 2);
});

test('대기 제보는 승인과 함께 체크한 종만 확인되고, 잘못된 동정 확인 요청은 저장하지 않는다', async t => {
  const f = fixture(t, { taxa: true });
  const id = await f.submit({ consent: null, name: '노랑지빠귀, 흰배지빠귀', site: '2', approve: false });
  const reviews = () => f.db.count(`SELECT COUNT(*) AS n FROM reviews WHERE checklist_id='${id}'`);
  const before = reviews();
  await assert.rejects(f.action(id, { action: 'identify', sightingReviews: [{ sighting_id: `sighting:${id}:1`, taxon_id: officialTaxonId('노랑지빠귀') }] }),
    { code: 'IDENTIFY_REQUIRES_APPROVED' });
  await assert.rejects(f.action(id, { action: 'approve', siteId: '2', sightingReviews: [{ sighting_id: `sighting:${id}:1`, taxon_id: officialTaxonId('흰배지빠귀') }] }),
    { code: 'TAXON_MISMATCH' });
  assert.equal(reviews(), before);
  await f.action(id, { action: 'approve', siteId: '2', sightingReviews: [{ sighting_id: `sighting:${id}:1`, taxon_id: officialTaxonId('노랑지빠귀') }] });
  assert.equal(f.db.count(`SELECT COUNT(*) AS n FROM sightings WHERE checklist_id='${id}' AND taxon_id IS NOT NULL`), 1);
  await assert.rejects(f.action(id, { action: 'identify', sightingReviews: [{ sighting_id: `sighting:${id}:2`, taxon_id: officialTaxonId('흰배지빠귀'), count_value: 5, count_accuracy: 'exact' }] }),
    { code: 'REVIEW_INVALID' });
  await assert.rejects(f.action(id, { action: 'identify', sightingReviews: [] }), { code: 'REVIEW_INVALID' });
  await assert.rejects(f.action(id, { action: 'identify', sightingReviews: [{ sighting_id: `sighting:${id}:2` }] }), { code: 'REVIEW_INVALID' });
  await f.run();
  // The unchecked species is still posted, labelled as a reported name.
  assert.deepEqual((await (await f.read()).json()).birdingIssues.flatMap(issue =>
    issue.sightings.map(s => [s.species, s.observations[0].identification])), [['노랑지빠귀', 'confirmed'], ['흰배지빠귀', 'reported']]);
});

test('관리자 목록은 종별 공식 종명·동정 확인 상태를 기존 승인 카드에 내려준다', async t => {
  const f = fixture(t, { taxa: true });
  const auth = await installAuthStubs();
  t.after(() => auth.restore());
  const { admin } = environments(f.primary);
  const id = await f.submit({ consent: null, name: '노랑지빠귀, 까치', site: '2' });
  const protectedId = await f.submit({ consent: null, name: '매', site: '3' });
  const list = async () => (await (await adminHandler(new Request('https://admin.example/admin/api/reports?status=approved',
    { headers: { 'Cf-Access-Jwt-Assertion': auth.token } }), admin)).json()).reports;
  const pick = (rows, rid) => rows.find(r => r.id === rid).identification.map(x => [x.name, x.official, x.required, x.protected, x.verified]);
  assert.deepEqual(pick(await list(), id), [['노랑지빠귀', '노랑지빠귀', true, false, false], ['까치', '까치', false, false, false]]);
  assert.deepEqual(pick(await list(), protectedId), [['매', '매', false, true, false]]);
  await f.action(id, { action: 'identify', sightingReviews: [{ sighting_id: `sighting:${id}:1`, taxon_id: officialTaxonId('노랑지빠귀') }] });
  assert.deepEqual(pick(await list(), id)[0], ['노랑지빠귀', '노랑지빠귀', true, false, true]);
  // The page offers the check only inside the existing card and sends changed boxes without count fields.
  for (const text of ['data-act="identify"', '실제 개체 동정 확인', '동정 확인 전', '게시 조건 아님', '공식 종명', 'taxon_id:box.checked?box.dataset.taxon:null'])
    assert.ok(ADMIN_PAGE.includes(text), text);
  assert.doesNotMatch(ADMIN_PAGE, /전체 동정|일괄 동정|모두 동정/);
});

// ── 2026-11-30 관리자 운영 방침: 미확정 게시, 누적 갱신, 정정, 외부 자동 발굴 ──

async function adminClient(t, f) {
  const { admin } = environments(f.primary);
  // A fresh Access token per request: the fixture clock moves days ahead and tokens last two hours.
  const request = async (method, path, body) => {
    const auth = await installAuthStubs();
    try {
      const response = await adminHandler(new Request('https://admin.example/admin/api/' + path, {
        method, body: body && JSON.stringify(body),
        headers: { 'Cf-Access-Jwt-Assertion': auth.token, 'Content-Type': 'application/json' } }), admin);
      return { status: response.status, body: await response.json() };
    } finally { auth.restore(); }
  };
  return { request, put: (id, input) => request('PUT', 'birding-issues/sources/' + id, input) };
}
const lead = (overrides = {}) => ({
  region: 'capital', species: '노랑지빠귀', identification: 'tentative', source: 'nie',
  sourceUrl: 'https://www.nie.re.kr/fixture/synthetic-a', observedOn: today,
  sourceVerified: true, nonBreeding: true, nonSensitive: true, protectedSpeciesExcluded: true, ...overrides,
});
const cards = async f => (await (await f.read()).json()).birdingIssues;
const flat = list => list.flatMap(card => card.sightings.map(s =>
  [card.area, s.species, s.observations[0].identification, s.observations[0].taxonomyStatus]));

test('미확정·미등재·미동정 제보도 게시하고, 보호종 가능성을 배제할 수 없으면 등록 탐조지 대신 광역권만 표시한다', async t => {
  const f = fixture(t);
  // Synthetic stand-in for the 올림픽공원 대륙솔새 추정 case. Not a real record.
  await f.submit({ name: '대륙솔새', note: '대륙솔새 추정 개체', site: 'park' });
  await f.submit({ name: '솔새류', site: '3' });
  await f.submit({ name: 'Orthornis novus', site: '131' });
  await f.submit({ name: '까치', note: '동정 불확실', site: '4' });
  await f.submit({ name: '노랑지빠귀', site: '116' });
  const source = () => JSON.stringify(['reports', 'checklists', 'raw_submissions', 'sightings', 'reviews']
    .map(table => f.db.sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()));
  const before = source();
  await f.run();
  f.advance(1);
  await f.run(); // a fourth region waits for the next day (three per day)
  assert.equal(source(), before);
  const list = await cards(f);
  assert.deepEqual(flat(list).sort(), [
    ['경상권', 'Orthornis novus', 'reviewing', 'unlisted'],
    ['수도권', '대륙솔새', 'tentative', 'unlisted'],
    ['수도권', '솔새류', 'unidentified', 'unlisted'],
    ['시흥갯골생태공원', '노랑지빠귀', 'reported', 'listed'],
    ['전라권', '까치', 'tentative', 'listed'],
  ]);
  const text = JSON.stringify(list);
  // Registered site names appear only for listed species reported as such.
  assert.doesNotMatch(text, /시험 도시공원|시험 지역 3|시험 지역 4|을숙도|하단역|report_id|reporter|latitude/);
  assert.equal(list.find(card => card.area === '시흥갯골생태공원').sightings[0].scientificName, 'Turdus naumanni');
  assert.deepEqual(list.find(card => card.area === '수도권').kinds, ['identification']);
  // No scientific name is made up for an unlisted or unidentified name.
  const unlisted = list.flatMap(card => card.sightings).filter(s => ['대륙솔새', '솔새류', 'Orthornis novus'].includes(s.species));
  assert.equal(unlisted.length, 3);
  assert.ok(unlisted.every(s => !('scientificName' in s)));
  // Raw names are preserved in the report; the official taxa stay untouched.
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM reports WHERE species='대륙솔새' AND note='대륙솔새 추정 개체'"), 1);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM sightings WHERE taxon_id IS NOT NULL'), 0);
});

test('이슈 성격별 유효기간을 적용하고 최초·최종 관찰일을 내려주며, 신규 0건에도 기존 카드를 유지한다', async t => {
  const f = fixture(t);
  await f.submit({ name: '노랑지빠귀', site: '2' });        // not in the familiar list → notable, not rare: 14 days
  await f.submit({ name: '까치', site: '3' });              // seasonal: 30 days
  await f.submit({ name: '청둥오리', site: '4' });          // wintering (Nov–Feb): 60 days
  await f.run();
  const byArea = new Map((await cards(f)).map(card => [card.area, card]));
  const expected = [
    ['시험 지역 2', ['notable'], '2026-12-10'],
    ['시험 지역 3', ['seasonal'], '2026-12-26'],
    ['시험 지역 4', ['wintering'], '2027-01-25'],
  ];
  assert.deepEqual([...byArea].map(([area, card]) => [area, card.kinds, card.activeThrough]).sort(), expected);
  // A report row stored as 'rare' by the 2026-11-30 Worker is shown as notable; the ledger row is left as it is.
  f.db.sqlite.prepare("UPDATE birding_issue_entries SET issue_kind='rare' WHERE site_id='2'").run();
  assert.deepEqual((await cards(f)).map(card => [card.area, card.kinds, card.activeThrough]).sort(), expected);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_entries WHERE site_id='2' AND issue_kind='rare'"), 1);
  assert.deepEqual([byArea.get('시험 지역 2').firstObservedOn, byArea.get('시험 지역 2').lastObservedOn], [today, today]);
  f.advance(5);
  await f.submit({ name: '노랑지빠귀', site: '2' });
  await f.run();
  const rare = (await cards(f)).find(card => card.area === '시험 지역 2');
  assert.deepEqual([rare.firstObservedOn, rare.lastObservedOn, rare.activeThrough], [today, '2026-12-02', '2026-12-15']);
  f.advance(19); // 2026-12-16: rare card ended, others kept with no new candidates
  await f.run();
  assert.deepEqual((await cards(f)).map(card => card.area).sort(), ['시험 지역 3', '시험 지역 4']);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_runs WHERE run_day='2026-12-16' AND new_count=0 AND ended_count=1"), 1);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 4);
});

test('철회한 외부 자료는 이력으로 남기고 정정본을 같은 카드에 한 번만 다시 게시한다', async t => {
  const f = fixture(t);
  const admin = await adminClient(t, f);
  const [a, b, c, d] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  assert.equal((await admin.put(a, lead())).status, 200);
  await f.run();
  assert.deepEqual(flat(await cards(f)), [['수도권', '노랑지빠귀', 'tentative', 'listed']]);
  assert.equal((await admin.request('DELETE', 'birding-issues/sources/' + a)).status, 200);
  assert.deepEqual(await cards(f), []);
  // The correction names its original. Before this change the same region/species/day slot blocked it forever.
  const fixed = lead({ identification: 'confirmed', correctsId: a, sourceUrl: 'https://www.nie.re.kr/fixture/synthetic-b' });
  assert.equal((await admin.put(b, fixed)).status, 200);
  assert.equal((await admin.put(b, fixed)).status, 200); // idempotent replay
  f.advance(1);
  await f.run();
  const corrected = await cards(f);
  assert.deepEqual(flat(corrected), [['수도권', '노랑지빠귀', 'confirmed', 'listed']]);
  assert.equal(corrected[0].sightings[0].observations.length, 1);
  assert.equal(corrected[0].updatedOn, kstDateString());
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 1);
  assert.deepEqual({ ...f.db.sqlite.prepare('SELECT from_report_id, to_report_id FROM birding_issue_entry_changes').get() },
    { from_report_id: 'editorial:' + a, to_report_id: 'editorial:' + b });
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_runs WHERE corrected_count=1 AND updated_count=1'), 1);
  assert.ok((await admin.request('GET', 'birding-issues/sources/' + a)).body.source.withdrawn_at);
  assert.equal((await admin.request('GET', 'birding-issues/sources/' + b)).body.source.corrects_id, a);

  // A correction without a separate withdrawal withdraws its original in the same transaction.
  assert.equal((await admin.put(c, lead({ species: 'Orthornis novus', correctsId: b,
    sourceUrl: 'https://www.nie.re.kr/fixture/synthetic-c' }))).status, 200);
  assert.ok((await admin.request('GET', 'birding-issues/sources/' + b)).body.source.withdrawn_at);
  assert.deepEqual(await cards(f), []); // the corrected record is hidden at once
  assert.equal((await admin.put(d, lead({ correctsId: b }))).status, 409); // one correction per original
  assert.equal((await admin.put(d, lead({ correctsId: crypto.randomUUID() }))).status, 404);
  assert.equal((await admin.put(d, lead({ correctsId: d }))).status, 400);
  assert.equal((await admin.put(d, lead({ source: 'inaturalist', sourceUrl: 'https://www.inaturalist.org/observations/1' }))).status, 400);
  f.advance(2);
  await f.run();
  assert.deepEqual(flat(await cards(f)), [['수도권', 'Orthornis novus', 'tentative', 'unlisted']]);
  assert.doesNotMatch(JSON.stringify(await cards(f)), /노랑지빠귀|synthetic/);
  const listed = (await admin.request('GET', 'birding-issues/sources')).body.sources;
  assert.deepEqual(listed.map(row => [row.id, !!row.withdrawn_at]).sort(), [[a, true], [b, true], [c, false]].sort());
});

const INAT = { seoul: 11005, busan: 10996 };
function inat(id, overrides = {}, taxon = {}) {
  return { id, observed_on: today, quality_grade: 'research', license_code: 'cc-by-nc', captive: false, obscured: false,
    geoprivacy: null, taxon_geoprivacy: 'open', place_ids: [6891, 97395, INAT.seoul], description: null,
    created_at: '2026-11-27T01:00:00+09:00', updated_at: '2026-11-27T02:00:00+09:00', ...overrides,
    taxon: { id: 900000 + id, name: 'Orthornis novus', rank: 'species', preferred_common_name: 'Synthetic Warbler',
      threatened: false, ...taxon } };
}
function stubInaturalist(t, next) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(String(url));
    const value = typeof next === 'function' ? next() : next;
    if (value instanceof Error) throw value;
    if (typeof value === 'number') return new Response('{}', { status: value });
    const body = Array.isArray(value) ? { total_results: value.length, results: value } : value;
    return new Response(JSON.stringify(body), { status: 200 });
  });
  return calls;
}

test('외부 정보원(iNaturalist)을 매일 조사해 공개 안전 기준을 통과한 기록만 광역권 이슈로 게시하고 장애 시 기존 자료를 유지한다', async t => {
  const f = fixture(t, { discovery: true });
  const admin = await adminClient(t, f);
  let results = [
    inat(1),
    inat(2, { quality_grade: 'needs_id', place_ids: [6891, INAT.busan] }, { name: 'Turdus naumanni' }),
    inat(3, {}, { name: 'Pica serica' }),                              // routine
    inat(4, { obscured: true }), inat(5, { captive: true }), inat(6, { license_code: null }),
    inat(7, {}, { name: 'Falco peregrinus' }),                         // protected
    inat(8, { description: 'nest with chicks nearby' }),
    inat(9, { description: '집단번식 구역' }),
    inat(10, { place_ids: [6891, INAT.seoul, INAT.busan] }),           // two regions
    inat(11, { observed_on: '2026-11-01' }),                           // outside the 7-day window
    inat(12, {}, { name: 'Turdus pallidus' }), inat(13, {}, { name: 'Turdus pallidus' }),
    inat(14, {}, { name: 'Turdus pallidus' }),                         // listed and common this week
    inat(15, { taxon_geoprivacy: 'obscured' }), inat(16, {}, { rank: 'genus', name: 'Phylloscopus' }),
    inat(17, { place_ids: [6891] }),                                   // no province
    inat(18, { quality_grade: 'casual' }), inat(19, {}, { threatened: true }),
    inat(20, {}, { name: 'Schoeniclus spodocephalus' }),               // AviList synonym of the KOS 촉새
  ];
  const calls = stubInaturalist(t, () => results);
  await Promise.all([f.run(), f.run()]); // concurrent cron invocations
  assert.ok(calls.length >= 1);
  const query = new URL(calls[0]).searchParams;
  for (const [key, value] of [['place_id', '6891'], ['iconic_taxa', 'Aves'], ['captive', 'false'], ['licensed', 'true'],
    ['geoprivacy', 'open'], ['taxon_geoprivacy', 'open'], ['d2', today]]) assert.equal(query.get(key), value, key);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_sources WHERE source='inaturalist'"), 3);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_runs WHERE status='success'"), 1);
  const stored = f.db.sqlite.prepare("SELECT * FROM birding_issue_sources WHERE external_id='inaturalist:1'").get();
  assert.deepEqual([stored.region, stored.species, stored.identification, stored.scientific_name, stored.original_name,
    stored.observed_on, stored.source_published_at, stored.source_updated_at, stored.reviewed_by, stored.issue_kind],
  ['capital', 'Orthornis novus', 'confirmed', 'Orthornis novus', 'Synthetic Warbler', today,
    '2026-11-26T16:00:00.000Z', '2026-11-26T17:00:00.000Z', 'system:inaturalist', 'notable']);
  const list = await cards(f);
  // Research grade is stored as 'confirmed' but shown as a community identification, and
  // a record seen rarely this week is a notable observation, not a rare bird.
  assert.deepEqual(flat(list).sort(), [
    ['경상권', '노랑지빠귀', 'tentative', 'listed'],
    ['수도권', 'Orthornis novus', 'community', 'unlisted'],
    ['수도권', '촉새', 'community', 'listed'],
  ]);
  assert.deepEqual(list.map(card => card.kinds).sort(), [['identification'], ['notable']]);
  assert.deepEqual(list.flatMap(card => card.sightings.map(s => s.observations[0].source)), Array(3).fill('iNaturalist 공개 관찰'));
  // The AviList name differs from the KOS 촉새 (Emberiza spodocephala): shown with its Korean name, no mismatched scientific name.
  assert.ok(!('scientificName' in list.find(card => card.area === '수도권').sightings.find(s => s.species === '촉새')));
  assert.doesNotMatch(JSON.stringify(list), /inaturalist\.org|observations\/|Synthetic Warbler|900001|6891/);
  // Discovered records never enter official reports, sightings or statistics.
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM reports'), 0);
  const [run] = (await admin.request('GET', 'birding-issues/runs')).body.runs;
  assert.equal(run.status, 'success');
  assert.ok(run.started_at <= run.finished_at);
  assert.equal(run.candidate_count, 3);
  assert.equal(run.new_count, 2);
  assert.deepEqual(run.sources.map(item => [item.source, item.status]),
    [['reports', 'ok'], ['reviewed', 'ok'], ['inaturalist', 'ok']]);
  assert.equal(run.sources[2].candidates, results.length);
  assert.equal(run.sources[2].stored, 3);

  // Next day the community agrees on obs 2: a new version corrects the old one and takes over its slot.
  f.advance(1);
  results = [inat(1), inat(2, { place_ids: [6891, INAT.busan] }, { name: 'Turdus naumanni' })];
  await f.run();
  assert.deepEqual(flat(await cards(f)).sort(), [
    ['경상권', '노랑지빠귀', 'community', 'listed'],
    ['수도권', 'Orthornis novus', 'community', 'unlisted'],
    ['수도권', '촉새', 'community', 'listed'],
  ]);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_sources WHERE external_id='inaturalist:2'"), 2);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_sources WHERE external_id='inaturalist:2' AND withdrawn_at IS NULL AND corrects_id IS NOT NULL"), 1);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 3);
  const second = (await admin.request('GET', 'birding-issues/runs')).body.runs[0];
  // obs 1 and 촉새 are already on their cards: two duplicates excluded, one correction.
  assert.deepEqual([second.corrected_count, second.duplicate_count, second.sources[2].corrected], [1, 2, 1]);

  // Source outage or a malformed answer: the run still succeeds and every card stays.
  const kept = withoutLegacyDeadlines(await cards(f));
  for (const [days, failure, code] of [[2, 503, 'HTTP_503'], [3, new TypeError('network'), 'FETCH_FAILED'],
    [4, { results: 'not-a-list' }, 'INVALID_RESPONSE'], [5, [{ bad: true }], null]]) {
    f.advance(days);
    results = failure;
    await f.run();
    const latest = (await admin.request('GET', 'birding-issues/runs')).body.runs[0];
    assert.equal(latest.status, 'success');
    if (code) assert.deepEqual([latest.failed_count, latest.error_code, latest.sources[2].status], [1, code, 'failed']);
    else assert.deepEqual([latest.failed_count, latest.sources[2].status, latest.sources[2].skipped], [0, 'ok', 1]);
    assert.deepEqual(withoutLegacyDeadlines(await cards(f)), kept);
  }

  // An admin withdrawal sticks: the record is not discovered again, even with a new identification.
  const current = f.db.sqlite.prepare("SELECT id FROM birding_issue_sources WHERE external_id='inaturalist:1'").get().id;
  assert.equal((await admin.request('DELETE', 'birding-issues/sources/' + current)).status, 200);
  assert.doesNotMatch(JSON.stringify(await cards(f)), /Orthornis/);
  f.advance(6);
  results = [inat(1, { observed_on: kstDateString(), quality_grade: 'needs_id' })];
  await f.run();
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_sources WHERE external_id='inaturalist:1'"), 1);
  assert.doesNotMatch(JSON.stringify(await cards(f)), /Orthornis/);
});

test('외부 자동 발굴은 별도 스위치로 꺼져 있으면 외부 요청을 보내지 않는다', async t => {
  const f = fixture(t);
  const calls = stubInaturalist(t, [inat(1)]);
  await f.run();
  assert.equal(calls.length, 0);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_sources'), 0);
  assert.deepEqual(JSON.parse(f.db.sqlite.prepare('SELECT source_results FROM birding_issue_runs').get().source_results)
    .map(item => [item.source, item.status]), [['reports', 'ok'], ['reviewed', 'ok'], ['inaturalist', 'disabled']]);
});

test('자동 갱신과 공개 표시는 따로 끄고 켜며, 갱신을 멈춰도 기존 유효 카드는 표시된다', async t => {
  const f = fixture(t);
  await f.submit({ name: '노랑지빠귀', site: '2' });
  await f.run();
  const shown = withoutLegacyDeadlines(await cards(f));
  assert.equal(shown.length, 1);
  f.env.BIRDING_ISSUES_UPDATES_ENABLED = 'false';
  f.advance(1);
  await f.submit({ name: '까치', site: '3' });
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_runs'), 1);
  assert.deepEqual(withoutLegacyDeadlines(await cards(f)), shown);
  f.env.BIRDING_ISSUES_UPDATES_ENABLED = 'true';
  f.env.BIRDING_ISSUES_ENABLED = 'false';
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 2);
  assert.equal(Object.hasOwn(await (await f.read()).json(), 'birdingIssues'), false);
  f.env.BIRDING_ISSUES_ENABLED = 'true';
  assert.deepEqual((await cards(f)).map(card => card.area).sort(), ['시험 지역 2', '시험 지역 3']);
});

test('0012는 기존 원장·자료·실행 이력을 그대로 두는 추가 변경이며, 수동 롤백 SQL로 0011 구조로 되돌린다', async t => {
  const f = fixture(t, { migrate: false, enabled: false });
  const lines = curationMigration.split(/\r?\n/).filter(line => line.trim() && !line.startsWith('--'));
  for (const line of lines) {
    assert.match(line, /^(?:ALTER TABLE \w+ ADD COLUMN \w+ [A-Z]+(?: NOT NULL DEFAULT 0)?;|CREATE (?:UNIQUE )?INDEX |CREATE TABLE |  \w|\);)/, line);
  }
  assert.doesNotMatch(curationMigration, /\b(?:DROP|DELETE|UPDATE|INSERT|REPLACE|RENAME)\b/);
  f.db.sqlite.exec(migration + updatesMigration);
  const report = await f.submit();
  f.db.sqlite.prepare('INSERT INTO birding_issue_entries VALUES (?,?,?,?,?,?,?,?,?)')
    .run('131', '까치', report, today, today, '2026-12-03', 0, 0, today);
  f.db.sqlite.prepare(`INSERT INTO birding_issue_runs (id,run_day,finished_at,status,new_count,active_keys)
    VALUES ('r1',?,?,'success',1,'[]')`).run(today, now.toISOString());
  f.db.sqlite.prepare(`INSERT INTO birding_issue_sources (id,region,species,identification,series_id,source,source_url,
    observed_on,reviewed_at,reviewed_by) VALUES ('s1','capital','노랑지빠귀','tentative',NULL,'nie','https://www.nie.re.kr/x',?,?,?)`)
    .run(today, now.toISOString(), actor);
  const tables = ['birding_issue_entries', 'birding_issue_sources', 'birding_issue_runs', 'reports', 'checklists', 'sightings', 'reviews'];
  const columns = () => tables.map(table => f.db.sqlite.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
  const columns0 = columns();
  const rows = () => tables.map((table, i) => f.db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
    .map(row => Object.fromEntries(columns0[i].map(key => [key, row[key]]))));
  const rows0 = rows();
  f.db.sqlite.exec(curationMigration);
  assert.deepEqual(rows(), rows0);
  assert.throws(() => f.db.sqlite.exec(curationMigration), /duplicate column/);
  f.db.sqlite.exec(curationRollback);
  assert.deepEqual(columns(), columns0);
  assert.deepEqual(rows(), rows0);
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='birding_issue_entry_changes'"), 0);
  f.db.sqlite.exec(curationMigration); // re-apply after rollback
  assert.deepEqual(rows(), rows0);
});

test('선택란 이전 제보는 이미 공개된 공식 종명·등록 탐조지만 다시 쓰고, 미등재·추정 관찰은 명시적 동의 제보만 게시한다', async t => {
  const f = fixture(t); // 2026-11-27 07:00 KST, before the opt-in reached reporters
  await f.submit({ consent: null, name: '대륙솔새', note: '대륙솔새 추정 개체', site: 'park' });
  await f.submit({ consent: null, name: '노랑지빠귀', note: '동정 불확실', site: '2' });
  await f.submit({ consent: null, name: '물닭', site: '3' });
  await f.run();
  assert.deepEqual(flat(await cards(f)), [['시험 지역 3', '물닭', 'reported', 'listed']]);
  f.advance(1);
  await f.submit({ name: '대륙솔새', note: '대륙솔새 추정 개체', site: 'park' }); // explicit opt-in
  await f.submit({ name: '큰고니류', site: '4' }); // an unlisted name containing a protected one (큰고니)
  await f.run();
  assert.deepEqual(flat(await cards(f)).sort(), [['수도권', '대륙솔새', 'tentative', 'unlisted'], ['시험 지역 3', '물닭', 'reported', 'listed']]);
});

test('학명은 공식 국명과 일치할 때만 내려주고, 미등재 한글 종명도 관리자 자료로 게시하며, 기본값 rare는 주목 관찰 기록으로 표시한다', async t => {
  const f = fixture(t);
  const admin = await adminClient(t, f);
  const url = n => 'https://www.nie.re.kr/fixture/scientific-' + n;
  const matched = crypto.randomUUID();
  const put = async (id, input) => assert.equal((await admin.put(id, lead(input))).status, 200);
  await put(matched, { identification: 'confirmed', scientificName: 'Turdus naumanni', sourceUrl: url(1) });
  await put(crypto.randomUUID(), { region: 'gangwon', identification: 'confirmed', scientificName: 'Turdus eunomus', sourceUrl: url(2) }); // 개똥지빠귀
  await put(crypto.randomUUID(), { region: 'chungcheong', species: '대륙솔새', scientificName: 'Orthornis novus', sourceUrl: url(3) });
  await put(crypto.randomUUID(), { region: 'jeolla', species: '대륙솔새', scientificName: 'Turdus naumanni', sourceUrl: url(4) });
  await put(crypto.randomUUID(), { region: 'gyeongsang', identification: 'confirmed', kind: 'rare', sourceUrl: url(5) });
  await f.run();
  f.advance(1);
  await f.run(); // three regions per day
  // A ledger 'rare' written as the former default (no kind on the source) is shown as notable.
  f.db.sqlite.prepare("UPDATE birding_issue_entries SET issue_kind='rare' WHERE report_id=?").run('editorial:' + matched);
  const byArea = new Map((await cards(f)).map(card => [card.area, card]));
  const view = area => { const card = byArea.get(area), s = card.sightings[0];
    return [card.kinds, s.species, s.scientificName ?? null, s.observations[0].identification, s.observations[0].taxonomyStatus]; };
  assert.deepEqual(view('수도권'), [['notable'], '노랑지빠귀', 'Turdus naumanni', 'confirmed', 'listed']);
  assert.deepEqual(view('강원권'), [['notable'], '노랑지빠귀', null, 'confirmed', 'listed']); // another species' name: omitted
  assert.deepEqual(view('충청권'), [['identification'], '대륙솔새', 'Orthornis novus', 'tentative', 'unlisted']);
  assert.deepEqual(view('전라권'), [['identification'], '대륙솔새', null, 'tentative', 'unlisted']); // an official species' name: omitted
  assert.deepEqual(view('경상권'), [['rare'], '노랑지빠귀', null, 'confirmed', 'listed']); // designated by the admin
  assert.equal(f.db.count("SELECT COUNT(*) AS n FROM birding_issue_entries WHERE issue_kind='rare'"), 2);
});
