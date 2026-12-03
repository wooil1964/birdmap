import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { handleRequest as publicHandler } from '../src/public.js';
import { handleRequest as adminHandler } from '../src/admin.js';
import { sha256Hex } from '../src/shared.js';
import { publicationAnchor } from '../src/publication.js';
import { adminPost, environments, input, installAuthStubs, post, uuid } from '../local-test/helpers.mjs';
import { canonicalDb, ORIGIN, yesterdayKst } from './helpers.mjs';

test('owner withdrawal verifies the original proof and atomically removes only its evidence', async t => {
  const db = canonicalDb({ strict: false });
  t.after(() => db.sqlite.close());
  for (const file of ['0009_birding_issues.sql','0011_birding_issue_updates.sql','0012_birding_issue_curation.sql','0013_report_owner_withdrawal.sql']) {
    db.sqlite.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  let pending = Promise.resolve();
  const session = { ...db, batch(statements) {
    const result = pending.then(() => db.batch(statements));
    pending = result.catch(() => {});
    return result;
  } };
  const binding = { ...session, withSession: () => session };
  const { pub, admin } = environments(binding);
  Object.assign(pub, { REPORTS_OWNER_WITHDRAWAL: 'true', REPORTS_PUBLICATION_REQUIRED: 'true', BIRDING_ISSUES_ENABLED: 'true' });
  Object.assign(admin, { REPORTS_OWNER_WITHDRAWAL: 'true', REPORTS_PUBLICATION_REQUIRED: 'true' });
  const auth = await installAuthStubs();
  t.after(auth.restore);
  const old = uuid(11), first = uuid(12), other = uuid(13), approvedChild = uuid(14), pendingId = uuid(15);
  const protectedChild = uuid(16);
  const code = 'a'.repeat(64), otherCode = 'b'.repeat(64), pendingCode = 'c'.repeat(64);
  const date = yesterdayKst();
  const submit = (n, lat, species, withdrawalCode) => input(n, {
    observedOn: date, lat, lon: 127.034, species, withdrawalCode, birdingIssuesConsent: true,
  });
  const send = async body => {
    const result = await post(pub, body);
    const json = await result.json();
    assert.equal(result.status, 201, JSON.stringify(json));
    return json;
  };
  const set = (id, body, expected_revision) => adminPost(admin, auth.token, id, {
    request_id: crypto.randomUUID(), expected_revision: expected_revision ?? db.sqlite.prepare('SELECT revision FROM checklists WHERE checklist_id=?').get(id).revision,
    ...body,
  });
  const withdraw = (id, withdrawalCode, headers = ORIGIN) => publicHandler(new Request('https://reports.example/reports/' + id + '/withdraw', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ withdrawalCode, reporter: '합성테스터', confirmed: true }),
  }), pub);
  const read = async path => {
    const nonce = crypto.randomUUID().replaceAll('-', '');
    const state = await publicationAnchor(binding, { nonce });
    const url = new URL('https://reports.example' + path);
    for (const [k, v] of Object.entries({ nonce, contract: state.contract, expectedEpoch: state.epoch, expectedRevision: state.revision })) url.searchParams.set(k,v);
    const response = await publicHandler(new Request(url,{headers:ORIGIN}),pub);
    assert.equal(response.status,200);
    return response.json();
  };
  const row = id => db.sqlite.prepare('SELECT * FROM reports WHERE id=?').get(id);
  db.sqlite.prepare("INSERT INTO sites(site_id,site_name,registry_source,registry_revision,source_record_json,created_at) VALUES ('131','합성 탐조지','index.html:siteData','test','{\"sido\":\"부산\"}',?)").run(new Date().toISOString());
  await send(submit(11, 35.031, '박새'));
  assert.equal((await set(old,{action:'approve'})).status,200);
  const legacyOriginal = row(old);
  const original = submit(12, 35.032, '까치', code);
  const receipt = await send(original);
  assert.equal(receipt.ownerWithdrawal, true);
  assert.ok(!JSON.stringify(receipt).includes(code));
  await send(submit(13, 35.033, '까치', otherCode));
  await send(submit(14, 35.034, '직박구리'));
  await send(submit(15, 35.035, '참새', pendingCode));
  const protectedInput = {...submit(16, 35.036, '매'),hideLocation:true};
  await send(protectedInput);
  const stored = db.sqlite.prepare('SELECT proof_hash FROM report_owner_proofs WHERE report_id=?').get(first).proof_hash;
  assert.equal(stored,await sha256Hex('birdmap:report-withdrawal:v1:'+code));
  assert.notEqual(stored,code);
  assert.equal((await withdraw(first, stored)).status,403);
  assert.equal((await post(pub, { ...original, withdrawalCode: otherCode })).status,409);
  assert.equal((await withdraw(old, code)).status,403);
  assert.equal((await withdraw(first)).status,401);
  assert.equal((await withdraw(first, otherCode)).status,403);
  assert.equal((await withdraw(first, code, {Origin:'https://invalid.example'})).status,403);
  assert.equal(db.count('SELECT COUNT(*) AS n FROM report_owner_withdrawals'),0);
  assert.equal((await set(first,{action:'approve',siteId:'131'})).status,200);
  assert.equal((await set(other,{action:'approve',siteId:'131'})).status,200);
  assert.equal((await set(approvedChild,{action:'link',spotKey:first})).status,200);
  assert.equal((await set(protectedChild,{action:'link',spotKey:first})).status,200);
  const protectedOriginal = row(protectedChild);
  db.sqlite.prepare(`INSERT INTO birding_issue_entries
    (site_id,species,report_id,observed_on,published_on,expires_on,region_order,species_order,issue_started_on,issue_kind)
    VALUES ('131','까치',?,?,?,?,0,0,?,'seasonal')`).run(first,date,date,date,date);
  const issuesBefore = await read('/reports/recent-sites?days=14&birdingIssues=1');
  assert.equal(issuesBefore.birdingIssues.length,1);
  assert.equal((await read('/contributors/all')).approvedReports,5);
  assert.equal((await read('/reports/approved')).spots.find(s => s.id===first).history.length,2);
  const originalRow = row(first), staleRevision = 2;
  const epoch = () => db.sqlite.prepare('SELECT revision FROM public_publication_state WHERE id=1').get().revision;
  const before = epoch();
  const repeats = await Promise.all([withdraw(first, code),withdraw(first, code,{...ORIGIN,'CF-Connecting-IP':'198.51.100.201','User-Agent':'Second device'})]);
  for (const response of repeats) assert.equal(response.headers.get('cache-control'),'no-store');
  for (const result of repeats) assert.deepEqual(await result.json(),{ok:true,id:first,status:'withdrawn',publicVisibility:'not_published'});
  assert.equal(epoch(), before+1);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM audit_log WHERE action='owner_withdraw'"),1);
  assert.equal(row(first).status,'rejected');
  assert.equal(row(first).species,originalRow.species);
  assert.equal(row(first).lat,originalRow.lat);
  assert.equal(row(approvedChild).spot_key,first);
  const map = await read('/reports/approved');
  assert.deepEqual(map.spots.map(s=>s.id).sort(),[old,other,approvedChild].sort());
  assert.equal(map.spots.find(s=>s.id===approvedChild).locationHidden,true);
  assert.equal((await read('/contributors/all')).approvedReports,4);
  assert.deepEqual(row(old),legacyOriginal);
  assert.deepEqual(row(protectedChild),protectedOriginal);
  const publicArchive = await read('/reports/search');
  const protectedEntry = publicArchive.reports.find(r=>r.id===protectedChild);
  assert.equal(protectedEntry.locationHidden,true);
  assert.equal(protectedEntry.target,undefined);
  for(const payload of [map,publicArchive,await read('/contributors/all')]){
    assert.ok(!JSON.stringify(payload).includes(code));
    assert.ok(!JSON.stringify(payload).includes(stored));
  }
  assert.equal((await read('/reports/search')).reports.some(r=>r.id===first),false);
  const after = await read('/reports/recent-sites?days=14&birdingIssues=1');
  assert.equal(after.birdingIssues.length,1);
  assert.equal(after.birdingIssues[0].publishedOn,issuesBefore.birdingIssues[0].publishedOn);
  assert.deepEqual(after.sites[0].species,['까치']);
  assert.equal((await set(first,{action:'approve'},staleRevision)).status,409);
  assert.equal((await send(original)).status,'withdrawn');
  db.sqlite.exec(`CREATE TRIGGER test_withdrawal_fault BEFORE INSERT ON report_owner_withdrawals
    BEGIN SELECT RAISE(ABORT,'synthetic fault'); END;`);
  assert.equal((await withdraw(pendingId,pendingCode)).status,500);
  assert.equal(row(pendingId).status,'pending');
  assert.equal(db.count('SELECT COUNT(*) AS n FROM report_owner_withdrawals'),1);
  db.sqlite.exec('DROP TRIGGER test_withdrawal_fault');
  const [approvedRace,withdrawRace]=await Promise.all([set(pendingId,{action:'approve'},1),withdraw(pendingId,pendingCode)]);
  assert.ok([200,409].includes(approvedRace.status));
  assert.equal(withdrawRace.status,200);
  assert.equal(row(pendingId).status,'rejected');
  assert.equal((await set(pendingId,{action:'approve'},1)).status,409);
  const adminView = await adminHandler(new Request('https://admin.example/admin/api/reports?status=rejected',{
    headers:{'Cf-Access-Jwt-Assertion':auth.token},
  }), admin);
  assert.equal((await adminView.json()).reports.find(r=>r.id===first).display_state,'owner_withdrawn');
  assert.equal((await set(first,{action:'restore-owner-withdrawal'})).status,400);
  assert.equal((await set(first,{action:'restore-owner-withdrawal',adminNote:'합성 복구 확인'})).status,200);
  assert.equal(row(first).status,'pending');
  assert.equal(row(first).pending_public,0);
  assert.equal((await withdraw(first,code)).status,409);
  assert.equal((await set(first,{action:'approve'})).status,200);
  const raw = db.sqlite.prepare('SELECT payload_json FROM raw_submissions WHERE request_id=?').get(first).payload_json;
  assert.ok(!raw.includes(code));
});

test('the ownership migration leaves records created before self-withdrawal intact', t => {
  const db = canonicalDb({ strict: false });
  t.after(() => db.sqlite.close());
  const id = uuid(90);
  db.sqlite.prepare(`INSERT INTO reports (id,status,species,lat,lon,observed_on,received_at,ip_hash,dedupe_hash)
    VALUES (?,'approved','까치',35,127,'2026-01-01','2026-01-01T00:00:00.000Z','synthetic','synthetic-legacy')`).run(id);
  const previous = db.sqlite.prepare('SELECT * FROM reports WHERE id=?').get(id);
  db.sqlite.exec(readFileSync(new URL('../migrations/0013_report_owner_withdrawal.sql', import.meta.url), 'utf8'));
  assert.deepEqual(db.sqlite.prepare('SELECT * FROM reports WHERE id=?').get(id),previous);
  assert.equal(db.count('SELECT count(*) AS n FROM report_owner_proofs'),0);
  assert.equal(db.count('SELECT count(*) AS n FROM report_owner_withdrawals'),0);
});
