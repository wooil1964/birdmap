// Independent verification (Claude, read-only scratch worktree). Not part of the PR.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { handleRequest as publicHandler } from '../src/public.js';
import { publicationAnchor } from '../src/publication.js';
import { adminPost, environments, input, installAuthStubs, post, uuid } from '../local-test/helpers.mjs';
import { canonicalDb, ORIGIN, yesterdayKst } from './helpers.mjs';

async function setup(t, flag = 'true') {
  const db = canonicalDb({ strict: false });
  t.after(() => db.sqlite.close());
  for (const f of ['0009_birding_issues.sql','0011_birding_issue_updates.sql','0012_birding_issue_curation.sql','0013_report_owner_withdrawal.sql'])
    db.sqlite.exec(readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8'));
  const binding = { ...db, withSession: () => db };
  const { pub, admin } = environments(binding);
  Object.assign(pub, { REPORTS_OWNER_WITHDRAWAL: flag, REPORTS_PUBLICATION_REQUIRED: 'true' });
  Object.assign(admin, { REPORTS_OWNER_WITHDRAWAL: flag, REPORTS_PUBLICATION_REQUIRED: 'true' });
  const auth = await installAuthStubs(); t.after(auth.restore);
  db.sqlite.prepare("INSERT INTO sites(site_id,site_name,registry_source,registry_revision,source_record_json,created_at) VALUES ('131','합성 탐조지','index.html:siteData','test','{\"sido\":\"부산\"}',?)").run(new Date().toISOString());
  const date = yesterdayKst();
  const submit = (n, extra) => input(n, { observedOn: date, lon: 127.034, birdingIssuesConsent: true, ...extra });
  const send = async body => { const r = await post(pub, body); const j = await r.json(); return { status: r.status, json: j }; };
  const rev = id => db.sqlite.prepare('SELECT revision FROM checklists WHERE checklist_id=?').get(id).revision;
  const set = (id, body) => adminPost(admin, auth.token, id, { request_id: crypto.randomUUID(), expected_revision: rev(id), ...body });
  const withdraw = (id, withdrawalCode, extra = {}) => publicHandler(new Request('https://reports.example/reports/' + id + '/withdraw', {
    method: 'POST', headers: { Origin: ORIGIN.Origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ withdrawalCode, ...extra }) }), pub);
  const read = async path => {
    const nonce = crypto.randomUUID().replaceAll('-', ''); const s = await publicationAnchor(binding, { nonce });
    const url = new URL('https://reports.example' + path);
    for (const [k, v] of Object.entries({ nonce, contract: s.contract, expectedEpoch: s.epoch, expectedRevision: s.revision })) url.searchParams.set(k, v);
    const r = await publicHandler(new Request(url, { headers: ORIGIN }), pub); assert.equal(r.status, 200); return r.json();
  };
  const row = id => db.sqlite.prepare('SELECT * FROM reports WHERE id=?').get(id);
  return { db, pub, admin, submit, send, set, withdraw, read, row };
}
const C = ch => ch.repeat(64);

test('I1 nickname/receipt-only/alias/uppercase/other-code never authorize', async t => {
  const e = await setup(t);
  const a = uuid(101), b = uuid(102);
  assert.equal((await e.send(e.submit(101, { lat: 35.1, species: '까치', withdrawalCode: C('d') }))).status, 201);
  assert.equal((await e.send(e.submit(102, { lat: 35.2, species: '까치', withdrawalCode: C('e') }))).status, 201);
  assert.equal((await e.withdraw(a, undefined, { reporter: '합성테스터', request_id: a })).status, 401);
  assert.equal((await e.withdraw(a, C('d').toUpperCase())).status, 401);
  assert.equal((await e.withdraw(a, C('e'))).status, 403, 'B code on A');
  assert.equal((await e.withdraw(b, C('d'))).status, 403, 'A code on B');
  assert.equal((await e.withdraw(uuid(999), C('d'))).status, 403, 'unknown id same 403 (no oracle)');
  assert.equal(e.db.count('SELECT COUNT(*) AS n FROM report_owner_withdrawals'), 0);
});

test('I2 brute force: 40 wrong codes all 403, no throttle (documents absence of rate limit)', async t => {
  const e = await setup(t);
  await e.send(e.submit(111, { lat: 35.3, species: '까치', withdrawalCode: C('3') }));
  const codes = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(64, 'f'));
  const statuses = await Promise.all(codes.map(c => e.withdraw(uuid(111), c).then(r => r.status)));
  assert.deepEqual([...new Set(statuses)], [403]);
});

test('I3 rollback safety: flag off after withdrawal cannot republish via admin approve', async t => {
  const e = await setup(t);
  const id = uuid(121);
  await e.send(e.submit(121, { lat: 35.4, species: '까치', withdrawalCode: C('4') }));
  assert.equal((await e.set(id, { action: 'approve', siteId: '131' })).status, 200);
  assert.equal((await e.withdraw(id, C('4'))).status, 200);
  e.pub.REPORTS_OWNER_WITHDRAWAL = 'false'; e.admin.REPORTS_OWNER_WITHDRAWAL = 'false';
  const r = await e.set(id, { action: 'approve', siteId: '131' });
  assert.notEqual(r.status, 200, 'trigger must block re-approval while flag is off');
  assert.equal(e.row(id).status, 'rejected');
  assert.equal((await e.read('/reports/approved')).spots.some(s => s.id === id), false);
  // withdraw endpoint is not routed when the flag is off
  assert.notEqual((await e.withdraw(id, C('4'))).status, 200);
});

test('I4 withdrawn report keeps dedupe key: identical corrected resubmission is refused', async t => {
  const e = await setup(t);
  const id = uuid(131);
  await e.send(e.submit(131, { lat: 35.5, species: '까치', withdrawalCode: C('5') }));
  assert.equal((await e.withdraw(id, C('5'))).status, 200);
  const again = await e.send(e.submit(132, { lat: 35.5, species: '까치', withdrawalCode: C('6') }));
  console.log('# resubmission after withdrawal:', again.status, again.json?.error?.code);
  assert.equal(again.status, 409);
});

test('I5 hidden-location parent withdrawn: linked child is not newly located; protected child not coarse-shown', async t => {
  const e = await setup(t);
  const p = uuid(141), c1 = uuid(142), q = uuid(143), c2 = uuid(144);
  await e.send(e.submit(141, { lat: 35.61, species: '까치', withdrawalCode: C('7'), hideLocation: true }));
  await e.send(e.submit(142, { lat: 35.62, species: '직박구리' }));
  await e.send(e.submit(143, { lat: 35.63, species: '까치', withdrawalCode: C('8') }));
  await e.send(e.submit(144, { lat: 35.64, species: '저어새' }));
  for (const [id, b] of [[p, { action: 'approve', siteId: '131' }], [q, { action: 'approve', siteId: '131' }]]) assert.equal((await e.set(id, b)).status, 200);
  const l1 = await e.set(c1, { action: 'link', spotKey: p }); const l2 = await e.set(c2, { action: 'link', spotKey: q });
  console.log('# link statuses', l1.status, l2.status);
  assert.equal((await e.withdraw(p, C('7'))).status, 200);
  assert.equal((await e.withdraw(q, C('8'))).status, 200);
  const spots = (await e.read('/reports/approved')).spots;
  const s1 = spots.find(s => s.id === c1), s2 = spots.find(s => s.id === c2);
  console.log('# child of hidden parent on map:', JSON.stringify(s1 ?? null));
  console.log('# protected child on map:', JSON.stringify(s2 ?? null));
  if (s1) assert.notEqual(s1.lat, 35.62);
  if (s2) { assert.notEqual(s2.lat, 35.64); assert.ok(s2.locationHidden !== false); }
  // Linking new children to a withdrawn parent is blocked
  await e.send(e.submit(145, { lat: 35.65, species: '참새' }));
  await e.set(uuid(145), { action: 'approve', siteId: '131' });
  assert.notEqual((await e.set(uuid(145), { action: 'link', spotKey: q })).status, 200);
});

test('I6 admin-rejected then owner-withdrawn: restore returns it to pending (not prior rejected) and private', async t => {
  const e = await setup(t);
  const id = uuid(151);
  await e.send(e.submit(151, { lat: 35.7, species: '까치', withdrawalCode: C('9') }));
  assert.equal((await e.set(id, { action: 'reject' })).status, 200);
  assert.equal((await e.withdraw(id, C('9'))).status, 200);
  assert.equal(e.db.sqlite.prepare('SELECT previous_status FROM report_owner_withdrawals WHERE report_id=?').get(id).previous_status, 'rejected');
  assert.equal((await e.set(id, { action: 'restore-owner-withdrawal', adminNote: '합성' })).status, 200);
  console.log('# restored status of previously rejected report:', e.row(id).status, 'pending_public', e.row(id).pending_public);
  assert.equal(e.row(id).pending_public, 0);
  const ck = e.db.sqlite.prepare('SELECT status,pending_public FROM checklists WHERE checklist_id=?').get(id);
  assert.equal(ck.status, e.row(id).status, 'checklists and reports agree after restore');
});

test('I7 status endpoint reveals withdrawal to anyone holding the receipt id', async t => {
  const e = await setup(t);
  const id = uuid(161);
  await e.send(e.submit(161, { lat: 35.8, species: '까치', withdrawalCode: C('a') }));
  await e.withdraw(id, C('a'));
  const r = await publicHandler(new Request('https://reports.example/reports/' + id + '/status', { headers: ORIGIN }), e.pub);
  const j = await r.json();
  console.log('# status endpoint:', r.status, j.status, j.publicVisibility);
  assert.ok(!JSON.stringify(j).includes(C('a')));
});
