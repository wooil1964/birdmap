import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { planAction } from '../src/admin-actions.js';
import { BIRDING_ISSUE_CRON, birdingIssuePayload, birdingIssueStatement, publishBirdingIssues } from '../src/birding-issues.js';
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

function fixture(t, { migrate = true, enabled = true } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now });
  const primary = canonicalDb({ strict: false });
  const db = strictWriterDb(primary, true);
  t.after(() => db.sqlite.close());
  if (migrate) db.sqlite.exec(migration);
  const binding = { withSession(mode) { assert.equal(mode, 'first-primary'); return primary; } };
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
  await f.run();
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
  assert.deepEqual(body.birdingIssues[0].sightings, [
    { species: rare, observedOn: '2026-11-21', expiresOn: today },
    { species: '참새', observedOn: '2026-11-22', expiresOn: '2026-11-28' },
  ]);
  assert.doesNotMatch(JSON.stringify(body.birdingIssues), /report_id|reporter|note|source|latitude|coordinates|siteId|하단역/);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 4);

  t.mock.timers.setTime(now.getTime() + 86400000);
  const nextDay = await (await f.read()).json();
  assert.deepEqual(nextDay.birdingIssues[0].sightings.map(row => row.species), ['참새']);
});

test('같은 기록과 같은 지역·종·날짜 중복은 막고 7일 뒤의 새 관찰만 다시 발행한다', async t => {
  const f = fixture(t);
  const first = await f.submit({ name: 'Oriental Magpie' });
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 1);
  assert.equal(birdingIssuePayload(await birdingIssueStatement(f.db, today).all(), today).length, 1);
  const post = (await (await f.read()).json()).birdingIssues[0];
  assert.equal(post.sightings.length, 1);
  assert.equal(post.sightings[0].species, '까치');
  assert.match(post.transit, /하단역/);
  assert.match(post.parking, /공영주차장/);
  assert.match(post.caution, /지정 관찰로/);
  assert.doesNotMatch(JSON.stringify(post), new RegExp(first));

  f.advance(1);
  await f.submit({ name: '까치', date: today });
  await f.action(first, { action: 'site', siteId: '2' });
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 1);
  assert.deepEqual((await (await f.read()).json()).birdingIssues, []);

  f.advance(6);
  await f.submit({ name: '까치' });
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 1);
  assert.deepEqual((await (await f.read()).json()).birdingIssues, []);

  f.advance(7);
  await f.run(); // 기다렸어도 6일째 관찰은 새 회차의 기준을 만족하지 않는다.
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 1);
  await f.submit({ name: '까치' });
  await Promise.all([f.run(), f.run()]);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 2);
  const reappearance = (await (await f.read()).json()).birdingIssues;
  assert.equal(reappearance.length, 1);
  assert.equal(reappearance[0].sightings[0].observedOn, kstDateString());

  f.advance(8);
  await f.submit({ name: '까치', date: '2026-12-03' });
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 2);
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
  assert.deepEqual(Object.keys(after[0]).sort(), ['area', 'publishedOn', 'sightings']);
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
  f.db.sqlite.exec(migration);
  const authority = await publicationAnchor(f.binding, { nonce });
  await f.action(id, { action: 'site', siteId: '2' });
  assert.equal(await publishBirdingIssues(f.primary, today, authority), 0);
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
  f.db.sqlite.exec(migration);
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
