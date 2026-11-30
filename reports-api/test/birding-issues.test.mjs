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
const withoutLegacyDeadlines = cards => cards.map(card => ({ ...card,
  sightings: card.sightings.map(({ expiresOn, ...row }) => row) }));

function fixture(t, { migrate = true, enabled = true, taxa = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now });
  const primary = canonicalDb({ strict: false });
  const db = strictWriterDb(primary, true);
  t.after(() => db.sqlite.close());
  if (migrate) db.sqlite.exec(migration + updatesMigration);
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
  };
  for (const [id, name] of [['116', '시흥갯골생태공원'], ['131', '을숙도철새공원'], ['143', '강서습지생태공원'],
    ['2', '시험 지역 2'], ['3', '시험 지역 3'], ['4', '시험 지역 4']]) {
    db.sqlite.prepare(`INSERT INTO sites (site_id,site_name,registry_source,registry_revision,source_record_json,created_at)
      VALUES (?,?,'index.html:siteData','test','{"parkingV23":"미검증 주차","localBirdingTip":"미검증 주의"}',?)`).run(id, name, now.toISOString());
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

test('무자료, 대기, 비공개, 시스템 승인, 잘못된 이름, 불확실 동정과 민감 기록은 발행하지 않는다', async t => {
  const f = fixture(t);
  f.advance(1); // after the issue option reached reporters
  await f.submit({ approve: false });
  await f.submit({ approve: false, pendingPublic: 1 }); // unverified pending marker on the map
  await f.submit({ consent: null });
  await f.submit({ consent: false });
  await f.submit({ by: 'system:auto-public' });
  await f.submit({ name: '까지' });
  await f.submit({ name: 'Orthornis novus' });
  await assert.rejects(f.submit({ name: '까치?' }), { code: 'SPECIES_INVALID' });
  await f.submit({ name: '까치', note: '동정 불확실' });
  await f.submit({ name: '까치', note: '동정 보류' });
  await f.submit({ name: '까치', note: '종은 확실하지 않음' });
  await f.submit({ name: '참새', note: '동정이 안 됨' });
  await f.submit({ name: '까치', note: '유조 관찰' });
  await f.submit({ name: '까치 · 매' });
  await f.submit({ name: '매' });
  await f.submit({ hide: true });
  await f.submit({ date: '2026-11-20' });
  await f.submit({ name: '노랑지빠귀' });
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
    { species: '매 추정' }, { sourceUrl: 'https://www.nie.re.kr.example.test/fixture' }, { observedOn: '2026-11-31' },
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
  assert.deepEqual(Object.keys(after[0]).sort(), ['activeThrough', 'area', 'publishedOn', 'sightings', 'updatedOn']);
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
  f.db.sqlite.exec(migration + updatesMigration);
  const authority = await publicationAnchor(f.binding, { nonce });
  await f.action(id, { action: 'site', siteId: '2' });
  await assert.rejects(publishBirdingIssues(f.primary, today, authority), /BIRDING_ISSUES_AUTHORITY_CHANGED/);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 0);
});

test('선택란 이전 공개 승인 제보는 승인 전 표시 플래그와 관계없이 게시하고, 미검토 희귀종과 이후 미선택은 제외한다', async t => {
  const f = fixture(t);
  const legacy = await f.submit({ consent: null, pendingPublic: 1, name: '물닭', site: '2' });
  assert.equal(f.db.count(`SELECT COUNT(*) AS n FROM reports WHERE id='${legacy}' AND status='approved' AND pending_public=1`), 1);
  assert.equal(f.db.count(`SELECT COUNT(*) AS n FROM checklists WHERE checklist_id='${legacy}' AND pending_public=1`), 1);
  await f.submit({ consent: null, pendingPublic: 1, name: '노랑지빠귀', site: '116' }); // rare, no taxon review
  f.advance(0.5); // 2026-11-27T10:00Z: same KST day, after the option reached reporters
  await f.submit({ consent: null, name: '까치', site: '3' });
  await f.submit({ consent: true, name: '참새', site: '4' });
  const source = () => JSON.stringify(['reports', 'checklists', 'raw_submissions', 'sightings', 'reviews']
    .map(table => f.db.sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()));
  const before = source();
  await f.run();
  assert.equal(source(), before);
  const issues = (await (await f.read()).json()).birdingIssues;
  assert.deepEqual(issues.map(issue => [issue.area, issue.sightings.map(s => s.species)]),
    [['시험 지역 2', ['물닭']], ['시험 지역 4', ['참새']]]);
  await f.action(legacy, { action: 'unpublish' });
  assert.deepEqual((await (await f.read()).json()).birdingIssues.map(issue => issue.area), ['시험 지역 4']);
});

test('기존 동의를 그대로 두고 0009를 적용하면 선택 전 기존 제보만 게시하고 기능 끄기·다시 켜기가 원본을 보존한다', async t => {
  const f = fixture(t, { migrate: false, enabled: false });
  await f.submit({ consent: null, name: '까치' });
  await f.submit({ consent: false, name: '참새' });
  const source = () => JSON.stringify(['reports', 'checklists', 'raw_submissions', 'sightings', 'reviews', 'audit_log', 'sites']
    .map(table => f.db.sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()));
  const before = source();
  assert.equal((await (await f.capabilities()).json()).quickReport.birdingIssuesConsent, true);
  f.db.sqlite.exec(migration + updatesMigration);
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

test('승인된 제보는 확인한 종만 동정 확인되고, 개체수와 승인 시각은 그대로이며, 취소·종명 정정이 확인을 무효로 한다', async t => {
  const f = fixture(t, { taxa: true });
  const id = await f.submit({ consent: null, name: '노랑지빠귀 3, 흰배지빠귀', site: '2' });
  const first = `sighting:${id}:1`, second = `sighting:${id}:2`;
  const report = () => f.db.sqlite.prepare('SELECT status, decided_at, species, bird_count, observed_on, site_id FROM reports WHERE id=?').get(id);
  const counts = () => f.db.sqlite.prepare('SELECT sighting_id, species_identified, count_value, count_accuracy, count_source FROM sightings WHERE checklist_id=? ORDER BY source_ordinal').all(id);
  const verified = () => f.db.count(`SELECT COUNT(*) AS n FROM reviews WHERE checklist_id='${id}' AND decision='corrected' AND validated_taxon_id IS NOT NULL`);
  const issues = async () => (await (await f.read()).json()).birdingIssues.flatMap(issue => issue.sightings.map(s => s.species));
  const reportBefore = report(), countsBefore = counts();
  assert.equal(countsBefore[0].count_value, 3);
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 0);

  // Only the species the admin checked is confirmed; the other rare species keeps the whole report out of issues.
  await f.action(id, { action: 'identify', sightingReviews: [{ sighting_id: first, taxon_id: officialTaxonId('노랑지빠귀') }] });
  f.advance(1);
  assert.deepEqual(report(), reportBefore);
  assert.deepEqual(counts(), countsBefore);
  assert.equal(verified(), 1);
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 0);

  await f.action(id, { action: 'identify', sightingReviews: [{ sighting_id: second, taxon_id: officialTaxonId('흰배지빠귀') }] });
  assert.deepEqual(report(), reportBefore);
  f.advance(2);
  await f.run();
  assert.deepEqual(await issues(), ['노랑지빠귀', '흰배지빠귀']);

  // Cancelling one confirmation withdraws the published report at the next read.
  await f.action(id, { action: 'identify', sightingReviews: [{ sighting_id: second, taxon_id: null }] });
  assert.deepEqual(await issues(), []);
  assert.deepEqual(counts(), countsBefore);
  await f.action(id, { action: 'identify', sightingReviews: [{ sighting_id: second, taxon_id: officialTaxonId('흰배지빠귀') }] });
  assert.deepEqual(await issues(), ['노랑지빠귀', '흰배지빠귀']);

  // A species correction rebuilds the sightings, so every earlier confirmation stops counting.
  await f.action(id, { action: 'approve', species: '노랑지빠귀 3, 개똥지빠귀' });
  assert.deepEqual(await issues(), []);
  assert.equal(f.db.count(`SELECT COUNT(*) AS n FROM sightings WHERE checklist_id='${id}' AND taxon_id IS NOT NULL`), 0);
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
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 0);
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
  for (const text of ['data-act="identify"', '실제 개체 동정 확인', '동정 확인 필요', '공식 종명', 'taxon_id:box.checked?box.dataset.taxon:null'])
    assert.ok(ADMIN_PAGE.includes(text), text);
  assert.doesNotMatch(ADMIN_PAGE, /전체 동정|일괄 동정|모두 동정/);
});
