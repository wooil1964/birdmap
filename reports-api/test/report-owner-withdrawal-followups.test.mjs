// Regressions for the PR #119 independent-review findings F-2, F-3, F-4, F-6 and
// the restore of a report that an admin had rejected before its owner withdrew it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { handleRequest as publicHandler } from '../src/public.js';
import { WITHDRAW_FAILURE_MAX, WITHDRAW_WINDOW_MS, withdrawalBrake } from '../src/report-withdrawal.js';
import { publicationAnchor } from '../src/publication.js';
import { adminPost, environments, input, installAuthStubs, post, uuid } from '../local-test/helpers.mjs';
import { canonicalDb, ORIGIN, yesterdayKst } from './helpers.mjs';

async function setup(t) {
  const db = canonicalDb({ strict: false });
  t.after(() => db.sqlite.close());
  for (const file of ['0009_birding_issues.sql','0011_birding_issue_updates.sql','0012_birding_issue_curation.sql','0013_report_owner_withdrawal.sql']) {
    db.sqlite.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  const binding = { ...db, withSession: () => db };
  const { pub, admin } = environments(binding);
  Object.assign(pub, { REPORTS_OWNER_WITHDRAWAL: 'true', REPORTS_PUBLICATION_REQUIRED: 'true', BIRDING_ISSUES_ENABLED: 'true' });
  Object.assign(admin, { REPORTS_OWNER_WITHDRAWAL: 'true', REPORTS_PUBLICATION_REQUIRED: 'true' });
  const auth = await installAuthStubs();
  t.after(auth.restore);
  const row = id => db.sqlite.prepare('SELECT * FROM reports WHERE id=?').get(id);
  const send = async body => {
    const response = await post(pub, body);
    return { status: response.status, body: await response.json() };
  };
  const set = (id, body) => adminPost(admin, auth.token, id, {
    request_id: crypto.randomUUID(), expected_revision: db.sqlite.prepare('SELECT revision FROM checklists WHERE checklist_id=?').get(id).revision, ...body,
  });
  const withdraw = (id, withdrawalCode, ip = '198.51.100.1') => publicHandler(new Request('https://reports.example/reports/' + id + '/withdraw', {
    method: 'POST', headers: { ...ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ withdrawalCode }),
  }), pub);
  const read = async path => {
    const nonce = crypto.randomUUID().replaceAll('-', '');
    const state = await publicationAnchor(binding, { nonce });
    const url = new URL('https://reports.example' + path);
    for (const [k, v] of Object.entries({ nonce, contract: state.contract, expectedEpoch: state.epoch, expectedRevision: state.revision })) url.searchParams.set(k, v);
    const response = await publicHandler(new Request(url, { headers: ORIGIN }), pub);
    assert.equal(response.status, 200);
    return response.json();
  };
  const site = (id, sido) => db.sqlite.prepare(`INSERT INTO sites(site_id,site_name,registry_source,registry_revision,source_record_json,created_at)
    VALUES (?,?,'index.html:siteData','test',?,?)`).run(id, '합성 탐조지 ' + id, JSON.stringify({ sido }), new Date().toISOString());
  return { db, pub, admin, auth, row, send, set, withdraw, read, site };
}

test('F-2: repeated failed withdrawals from one address are refused before any lookup', async t => {
  const { send, withdraw, row } = await setup(t);
  const id = uuid(301), code = 'd'.repeat(64);
  assert.equal((await send(input(301, { withdrawalCode: code }))).status, 201);
  const attacker = '198.51.100.66';
  for (let i = 0; i < WITHDRAW_FAILURE_MAX; i++) assert.equal((await withdraw(id, 'e'.repeat(64), attacker)).status, 403);
  // Over the limit even the right code is refused from that address, and nothing changes.
  const limited = await withdraw(id, code, attacker);
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, 'WITHDRAWAL_RATE_LIMITED');
  assert.equal(row(id).status, 'pending');
  // Missing codes count as failures too; other addresses and successes are unaffected.
  const other = '198.51.100.67';
  assert.equal((await withdraw(id, undefined, other)).status, 401);
  assert.equal((await withdraw(id, code, other)).status, 200);
  assert.equal((await withdraw(id, code, other)).status, 200);
  assert.equal(row(id).status, 'rejected');
});

test('F-2: a parallel burst of wrong codes cannot slip past the limit; successes do not use it up', async t => {
  const { send, withdraw, row } = await setup(t);
  const id = uuid(305), code = '9'.repeat(64);
  assert.equal((await send(input(305, { withdrawalCode: code }))).status, 201);
  const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => withdraw(id, i.toString(16).padStart(64, 'e'), '198.51.100.70').then(r => r.status)));
  assert.equal(burst.filter(s => s === 403).length, WITHDRAW_FAILURE_MAX);
  assert.equal(burst.filter(s => s === 429).length, 30 - WITHDRAW_FAILURE_MAX);
  assert.equal(row(id).status, 'pending');
  // Repeated successful (idempotent) withdrawals from one address never trip the brake.
  for (let i = 0; i < WITHDRAW_FAILURE_MAX + 5; i++) assert.equal((await withdraw(id, code, '198.51.100.71')).status, 200);
});

test('F-2: ordinary owners are not locked out: other errors and successes are free, typos up to the limit, and it lifts', async t => {
  const { send, withdraw, pub } = await setup(t);
  const ip = '198.51.100.90', ids = [311, 312, 313].map(uuid), codes = ['1', '2', '3'].map(c => c.repeat(64));
  for (const [i, n] of [311, 312, 313].entries()) assert.equal((await send(input(n, { withdrawalCode: codes[i] }))).status, 201);
  // Broken requests and repeats of a finished withdrawal are not ownership failures and never count.
  const broken = () => publicHandler(new Request('https://reports.example/reports/' + ids[1] + '/withdraw', {
    method: 'POST', headers: { ...ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: '{' }), pub);
  for (let i = 0; i < WITHDRAW_FAILURE_MAX + 2; i++) assert.equal((await broken()).status, 400);
  for (let i = 0; i < WITHDRAW_FAILURE_MAX + 2; i++) assert.equal((await withdraw(ids[0], codes[0], ip)).status, 200);
  // Nine typos, then the right code: allowed. The success gives its own slot back, so a tenth typo is still answered.
  for (let i = 0; i < WITHDRAW_FAILURE_MAX - 1; i++) assert.equal((await withdraw(ids[1], 'f'.repeat(64), ip)).status, 403);
  assert.equal((await withdraw(ids[1], codes[1], ip)).status, 200);
  assert.equal((await withdraw(ids[2], 'f'.repeat(64), ip)).status, 403);
  // Ten failures close the window for that address only.
  assert.equal((await withdraw(ids[2], codes[2], ip)).status, 429);
  // WITHDRAW_WINDOW_MS later (clock passed in directly) the address is let through again.
  const env = { REPORT_IP_SALT: pub.REPORT_IP_SALT }, req = new Request('https://reports.example/', { headers: { 'CF-Connecting-IP': ip } });
  (await withdrawalBrake(req, env, Date.now() + WITHDRAW_WINDOW_MS + 1))(false);
  assert.equal((await withdraw(ids[2], codes[2], ip)).status, 200);
});

test('F-3: a withdrawn report frees its duplicate key; restore takes it back only if free', async t => {
  const { db, send, set, withdraw, row } = await setup(t);
  const date = yesterdayKst(), code = 'f'.repeat(64);
  const same = { observedOn: date, lat: 35.1234, lon: 129.0567, species: '까치' };
  const first = uuid(311), corrected = uuid(312);
  assert.equal((await send(input(311, { ...same, withdrawalCode: code }))).status, 201);
  const original = row(first).dedupe_hash;
  // Before withdrawal the same species, place and day is still a duplicate.
  const blocked = await send(input(313, same));
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'DUPLICATE_REPORT');
  assert.equal((await withdraw(first, code)).status, 200);
  assert.equal(row(first).dedupe_hash, 'withdrawn:' + first);
  assert.equal(db.sqlite.prepare('SELECT compat_dedupe_hash AS h FROM checklists WHERE checklist_id=?').get(first).h, 'withdrawn:' + first);
  assert.equal(db.sqlite.prepare('SELECT dedupe_hash AS h FROM report_owner_withdrawals WHERE report_id=?').get(first).h, original);
  // The reporter can now send the corrected report (same key, new receipt).
  const again = await send(input(312, { ...same, withdrawalCode: '1'.repeat(64) }));
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(row(corrected).dedupe_hash, original);
  // Restoring the withdrawn one must not take the key from the new report.
  assert.equal((await set(first, { action: 'restore-owner-withdrawal', adminNote: '합성 복구' })).status, 200);
  assert.equal(row(first).dedupe_hash, 'withdrawn:' + first);
  assert.equal(row(corrected).dedupe_hash, original);
  assert.equal(row(first).status, 'pending');

  // Without a later report, restore puts the original key back and duplicates are blocked again.
  const lone = uuid(321), loneCode = '2'.repeat(64), place = { ...same, lat: 35.2234 };
  assert.equal((await send(input(321, { ...place, withdrawalCode: loneCode }))).status, 201);
  const loneKey = row(lone).dedupe_hash;
  assert.equal((await withdraw(lone, loneCode)).status, 200);
  assert.equal((await set(lone, { action: 'restore-owner-withdrawal', adminNote: '합성 복구' })).status, 200);
  assert.equal(row(lone).dedupe_hash, loneKey);
  assert.equal(db.sqlite.prepare('SELECT compat_dedupe_hash AS h FROM checklists WHERE checklist_id=?').get(lone).h, loneKey);
  assert.equal((await send(input(322, place))).body.error.code, 'DUPLICATE_REPORT');
});

test('F-4: without the code, a withdrawal reads as an ordinary rejection', async t => {
  const { send, set, withdraw, pub } = await setup(t);
  const id = uuid(331), code = '3'.repeat(64), body = input(331, { withdrawalCode: code });
  assert.equal((await send(body)).status, 201);
  assert.equal((await set(id, { action: 'approve' })).status, 200);
  assert.equal((await withdraw(id, code)).status, 200);
  const status = await publicHandler(new Request('https://reports.example/reports/' + id + '/status', { headers: ORIGIN }), pub);
  const json = await status.json();
  assert.equal(json.status, 'rejected');
  assert.equal(json.publicVisibility, 'not_published');
  assert.ok(!JSON.stringify(json).includes('withdraw'));
  // A replay of the same submission without the code learns nothing more.
  const { withdrawalCode, ...anonymous } = body;
  const replay = await send(anonymous);
  assert.equal(replay.status, 201);
  assert.equal(replay.body.status, 'rejected');
  assert.equal(replay.body.ownerWithdrawal, undefined);
  // The code holder still gets the withdrawal confirmed; a wrong code is refused.
  assert.equal((await send(body)).body.status, 'withdrawn');
  assert.equal((await send({ ...body, withdrawalCode: '4'.repeat(64) })).status, 409);
});

test('restore: a report the admin had rejected before withdrawal goes back to rejected, not to review', async t => {
  const { db, send, set, withdraw, row, admin, auth } = await setup(t);
  const id = uuid(341), code = '5'.repeat(64);
  assert.equal((await send(input(341, { withdrawalCode: code }))).status, 201);
  assert.equal((await set(id, { action: 'reject', reasonCode: 'misidentification' })).status, 200);
  assert.equal((await withdraw(id, code)).status, 200);
  const list = await (await import('../src/admin.js')).handleRequest(new Request('https://admin.example/admin/api/reports?status=rejected', {
    headers: { 'Cf-Access-Jwt-Assertion': auth.token },
  }), admin);
  const card = (await list.json()).reports.find(r => r.id === id);
  assert.equal(card.display_state, 'owner_withdrawn');
  assert.equal(card.owner_previous_status, 'rejected');
  const restored = await set(id, { action: 'restore-owner-withdrawal', adminNote: '합성: 반려 기록 복구' });
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).status, 'rejected');
  assert.equal(row(id).status, 'rejected');
  assert.equal(db.sqlite.prepare('SELECT status FROM checklists WHERE checklist_id=?').get(id).status, 'rejected');
  const review = db.sqlite.prepare("SELECT from_status,to_status FROM reviews WHERE checklist_id=? AND reason_code='owner_withdrawal_restored'").get(id);
  assert.deepEqual({ ...review }, { from_status: 'rejected', to_status: 'rejected' });
  // From here the ordinary admin flow applies again.
  assert.equal((await set(id, { action: 'approve' })).status, 200);
  assert.equal(row(id).status, 'approved');
});

test('F-6: a busy day elsewhere no longer drops every replacement; only the overflowing slot is skipped', async t => {
  const { db, send, set, withdraw, read, site } = await setup(t);
  const date = yesterdayKst();
  site('131', '부산'); site('132', '경남'); site('133', '서울');
  const report = (n, siteId, lat, species, note, withdrawalCode) => ({ n, siteId,
    body: input(n, { observedOn: date, lat, lon: 127.5 + n / 1e4, species, note, withdrawalCode, birdingIssuesConsent: true }) });
  const gone = report(351, '131', 35.1, '까치', '까치 추정', '6'.repeat(64));
  const alt = report(352, '132', 35.2, '까치', '까치 추정');
  const goneCapital = report(353, '133', 37.5, '까치', '까치 추정', '7'.repeat(64));
  // More than 500 approved reports that day in another region (Seoul).
  const crowd = Array.from({ length: 501 }, (_, i) => report(400 + i, '133', 37.0 + i / 1e4, '참새', '합성 메모'));
  for (const r of [gone, alt, goneCapital, ...crowd]) {
    const sent = await send(r.body);
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.equal((await set(r.body.request_id, { action: 'approve', siteId: r.siteId })).status, 200);
  }
  const entry = db.sqlite.prepare(`INSERT INTO birding_issue_entries
    (site_id,species,report_id,observed_on,published_on,expires_on,region_order,species_order,issue_started_on,issue_kind)
    VALUES (?,'까치',?,?,?,?,?,0,?,'seasonal')`);
  entry.run('region:gyeongsang', gone.body.request_id, date, date, date, 0, date);
  entry.run('region:capital', goneCapital.body.request_id, date, date, date, 1, date);
  const before = (await read('/reports/recent-sites?days=14&birdingIssues=1')).birdingIssues;
  assert.deepEqual(before.map(card => card.area).sort(), ['경상권', '수도권']);
  assert.equal((await withdraw(gone.body.request_id, gone.body.withdrawalCode)).status, 200);
  assert.equal((await withdraw(goneCapital.body.request_id, goneCapital.body.withdrawalCode)).status, 200);
  // The Seoul crowd fills the capital slot past the limit, but the Gyeongsang slot is complete and keeps its card.
  const after = (await read('/reports/recent-sites?days=14&birdingIssues=1')).birdingIssues;
  assert.deepEqual(after.map(card => card.area), ['경상권']);
  assert.equal(after[0].publishedOn, before.find(card => card.area === '경상권').publishedOn);
  const shown = JSON.stringify(after);
  assert.ok(!shown.includes(gone.body.request_id) && !shown.includes(String(gone.body.lat)));
});

// Shared by the extra F-6 checks: approved reports on one day plus ledger rows for chosen slots.
async function issueDay(t) {
  const ctx = await setup(t), date = yesterdayKst();
  const report = (n, siteId, lat, species, withdrawalCode) => ({ n, siteId,
    body: input(n, { observedOn: date, lat, lon: 127.5 + n / 1e4, species, note: species === '참새' ? '합성 메모' : species + ' 추정', withdrawalCode, birdingIssuesConsent: true }) });
  const approve = async list => {
    for (const r of list) {
      const sent = await ctx.send(r.body);
      assert.equal(sent.status, 201, JSON.stringify(sent.body));
      assert.equal((await ctx.set(r.body.request_id, { action: 'approve', siteId: r.siteId })).status, 200);
    }
  };
  const entry = (slot, species, r, regionOrder, speciesOrder) => ctx.db.sqlite.prepare(`INSERT INTO birding_issue_entries
    (site_id,species,report_id,observed_on,published_on,expires_on,region_order,species_order,issue_started_on,issue_kind)
    VALUES (?,?,?,?,?,?,?,?,?,'seasonal')`).run(slot, species, r.body.request_id, date, date, date, regionOrder, speciesOrder, date);
  const cards = async () => (await ctx.read('/reports/recent-sites?days=14&birdingIssues=1')).birdingIssues;
  const crowd = (from, size) => Array.from({ length: size }, (_, i) => report(from + i, '133', 37.0 + i / 1e4, '참새'));
  return { ...ctx, report, approve, entry, cards, crowd };
}

test('F-6: past 500 candidates, cards and species that lost nothing keep their evidence unchanged', async t => {
  const { site, report, approve, entry, cards, crowd, withdraw } = await issueDay(t);
  site('133', '서울'); site('134', '광주');
  const gone = report(601, '133', 37.5, '까치', '7'.repeat(64));
  const keepCapital = report(602, '133', 37.6, '박새');
  const keepJeolla = report(603, '134', 35.15, '까치');
  await approve([gone, keepCapital, keepJeolla, ...crowd(700, 501)]);
  entry('region:capital', '까치', gone, 0, 0);
  entry('region:capital', '박새', keepCapital, 0, 1);
  entry('region:jeolla', '까치', keepJeolla, 1, 0);
  const before = await cards();
  assert.deepEqual(before.map(card => card.area).sort(), ['수도권', '전라권']);
  assert.deepEqual(before.find(card => card.area === '수도권').sightings.map(s => s.species).sort(), ['까치', '박새']);
  assert.equal((await withdraw(gone.body.request_id, gone.body.withdrawalCode)).status, 200);
  const after = await cards();
  // The untouched region card is byte-for-byte the same.
  assert.deepEqual(after.find(card => card.area === '전라권'), before.find(card => card.area === '전라권'));
  // The capital card stays with the species that lost nothing, with the same observations.
  const capital = after.find(card => card.area === '수도권');
  assert.deepEqual(capital.sightings.map(s => s.species), ['박새']);
  assert.deepEqual(capital.sightings[0].observations, before.find(card => card.area === '수도권').sightings.find(s => s.species === '박새').observations);
  assert.ok(!JSON.stringify(after).includes(gone.body.request_id));
});

for (const [crowdSize, kept] of [[499, true], [500, false]]) {
  test(`F-6 boundary: ${crowdSize + 1} alternative rows ${kept ? 'keep' : 'skip only'} the slot's replacement`, async t => {
    const { site, report, approve, entry, cards, crowd, withdraw } = await issueDay(t);
    site('133', '서울'); site('134', '광주');
    const gone = report(1201, '133', 37.5, '까치', '8'.repeat(64));
    const keepJeolla = report(1202, '134', 35.15, '까치');
    const alt = report(1203, '133', 37.55, '까치');
    // Rows for the withdrawn capital slot: the crowd plus the valid alternative.
    await approve([gone, keepJeolla, alt, ...crowd(1300, crowdSize)]);
    entry('region:capital', '까치', gone, 0, 0);
    entry('region:jeolla', '까치', keepJeolla, 1, 0);
    const before = await cards();
    assert.equal((await withdraw(gone.body.request_id, gone.body.withdrawalCode)).status, 200);
    const after = await cards();
    assert.deepEqual(after.find(card => card.area === '전라권'), before.find(card => card.area === '전라권'));
    assert.deepEqual(after.map(card => card.area).sort(), kept ? ['수도권', '전라권'] : ['전라권']);
    if (kept) assert.deepEqual(after.find(card => card.area === '수도권').sightings.map(s => s.species), ['까치']);
    assert.ok(!JSON.stringify(after).includes(gone.body.request_id));
  });
}

test('0013 rollback file removes exactly what 0013 adds and keeps report rows', t => {
  const db = canonicalDb({ strict: false });
  t.after(() => db.sqlite.close());
  const schema = () => db.sqlite.prepare("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all().map(r => ({ ...r }));
  db.sqlite.prepare(`INSERT INTO reports (id,status,species,lat,lon,observed_on,received_at,ip_hash,dedupe_hash)
    VALUES (?,'rejected','까치',35,127,'2026-01-01','2026-01-01T00:00:00.000Z','synthetic','withdrawn:x')`).run(uuid(91));
  const before = schema(), rows = db.sqlite.prepare('SELECT * FROM reports').all().map(r => ({ ...r }));
  db.sqlite.exec(readFileSync(new URL('../migrations/0013_report_owner_withdrawal.sql', import.meta.url), 'utf8'));
  assert.notDeepEqual(schema(), before);
  db.sqlite.exec(readFileSync(new URL('../migrations-rollback/0013_report_owner_withdrawal.down.sql', import.meta.url), 'utf8'));
  assert.deepEqual(schema(), before);
  assert.deepEqual(db.sqlite.prepare('SELECT * FROM reports').all().map(r => ({ ...r })), rows);
});
