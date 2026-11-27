import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { planAction } from '../src/admin-actions.js';
import { BIRDING_ISSUE_CRON, birdingIssuePayload, birdingIssueStatement, publishBirdingIssues } from '../src/birding-issues.js';
import { adminIdentity, persistAdmin, persistQuick, quickInput } from '../src/canonical/persistence.js';
import { publicationAnchor } from '../src/publication.js';
import { handleRequest, handleScheduled } from '../src/public.js';
import { BIRD_NAME_TABLE } from '../src/official-bird-aliases.js';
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
    FIELD_NEWS_RETIRED: 'true',
    BIRDING_ISSUES_ENABLED: String(enabled),
  };
  for (const [id, name] of [['131', '을숙도철새공원'], ['2', '시험 지역 2'], ['3', '시험 지역 3'], ['4', '시험 지역 4']]) {
    db.sqlite.prepare(`INSERT INTO sites (site_id,site_name,registry_source,registry_revision,source_record_json,created_at)
      VALUES (?,?,'index.html:siteData','test','{}',?)`).run(id, name, now.toISOString());
  }
  const controller = { cron: BIRDING_ISSUE_CRON, scheduledTime: now.getTime() };
  async function action(id, patch, by = actor) {
    const before = db.sqlite.prepare('SELECT * FROM reports WHERE id=?').get(id);
    const { revision } = db.sqlite.prepare('SELECT revision FROM checklists WHERE checklist_id=?').get(id);
    const body = { ...patch, expected_revision: revision, request_id: crypto.randomUUID() };
    const plan = await planAction(db, body, before, { email: by }, now.toISOString());
    const identity = await adminIdentity(body, id, by);
    await persistAdmin(db, { id, body, actor: by, identity, plan, before, now: now.toISOString() });
  }
  async function submit(options = {}) {
    const id = crypto.randomUUID();
    const { name = '까치', date = today, note = null, consent = true, hide = false, site = '131', approve = true, by } = options;
    const { report, input } = quickInput({
      request_id: id, species: name, observedOn: date, note, lat: 35, lon: 127, non_breeding_confirmed: true,
      ...(consent === null ? {} : { birdingIssuesConsent: consent }),
      ...(hide ? { hideLocation: true } : {}), namePublic: true, reporter: 'synthetic-reporter',
    });
    await persistQuick(db, {
      id, species: report.speciesText, status: 'pending', observed_on: date, note: report.note,
      lat: report.lat, lon: report.lon, received_at: now.toISOString(), ip_hash: 'test', dedupe_hash: id,
      reporter: report.reporter, name_public: report.namePublic, pending_public: 0,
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
  return { db, primary, env, read, submit, review, action, binding, controller, run: () => handleScheduled(controller, env) };
}

test('명시적 이슈 동의는 이름 동의와 별도로 보존하며 그 밖의 형식은 거절한다', () => {
  const base = { request_id: crypto.randomUUID(), non_breeding_confirmed: true, lat: 35, lon: 127,
    species: '까치', observedOn: kstDateString(), namePublic: true };
  assert.equal(Object.hasOwn(quickInput(base).input, 'birdingIssuesConsent'), false);
  assert.equal(quickInput({ ...base, birdingIssuesConsent: true }).input.birdingIssuesConsent, true);
  assert.throws(() => quickInput({ ...base, birdingIssuesConsent: 'true' }), { code: 'BIRDING_ISSUES_CONSENT_INVALID' });
});

test('무자료, 대기, 비공개, 시스템 승인, 잘못된 이름, 불확실 동정과 민감 기록은 발행하지 않는다', async t => {
  const f = fixture(t);
  await f.run();
  await f.submit({ approve: false });
  await f.submit({ consent: null });
  await f.submit({ consent: false });
  await f.submit({ by: 'system:auto-public' });
  await f.submit({ name: '까지' });
  await assert.rejects(f.submit({ name: '까치?' }), { code: 'SPECIES_INVALID' });
  await f.submit({ name: '까치', note: '동정 불확실' });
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

test('정확히 일치하는 종명만 사용하고 같은 지역·종은 새 제보나 만료 뒤에도 반복 발행하지 않는다', async t => {
  const f = fixture(t);
  const first = await f.submit({ name: 'Oriental Magpie' });
  await f.submit({ name: '까치' });
  await f.run();
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 1);
  assert.equal(birdingIssuePayload(await birdingIssueStatement(f.db, today).all(), today).length, 1);
  const post = (await (await f.read()).json()).birdingIssues[0];
  assert.equal(post.sightings.length, 1);
  assert.equal(post.sightings[0].species, '까치');
  assert.match(post.transit, /하단역/);
  assert.match(post.parking, /공영주차장/);
  assert.doesNotMatch(JSON.stringify(post), new RegExp(first));

  const afterExpiry = now.getTime() + 7 * 86400000;
  t.mock.timers.setTime(afterExpiry);
  await f.submit({ name: '까치', date: kstDateString() });
  await handleScheduled({ ...f.controller, scheduledTime: afterExpiry }, f.env);
  assert.equal(f.db.count('SELECT COUNT(*) AS n FROM birding_issue_entries'), 1);
  assert.deepEqual((await (await f.read()).json()).birdingIssues, []);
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
