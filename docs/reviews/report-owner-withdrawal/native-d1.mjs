// Reporter self-withdrawal (PR #119 + F-2/F-3/F-4/restore follow-ups) on a native local D1 (workerd via
// Miniflare). Synthetic data only, no external requests.
// Run: node docs/reviews/report-owner-withdrawal/native-d1.mjs <toolchain node_modules> [result.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { localDb, installAuthStubs, environments, input, adminPost, splitDDL, uuid } from '../../../reports-api/local-test/helpers.mjs';
import { handleRequest as publicHandler } from '../../../reports-api/src/public.js';

const [toolchain, output] = process.argv.slice(2);
const local = await localDb(toolchain), auth = await installAuthStubs(), env = environments(local.db);
const out = [], check = (name, pass, detail) => out.push({ name, pass: !!pass, ...(pass ? {} : { detail }) });
const ORIGIN = 'https://wooil1964.github.io';
try {
  for (const f of ['0009_birding_issues.sql', '0011_birding_issue_updates.sql', '0012_birding_issue_curation.sql', '0013_report_owner_withdrawal.sql'])
    await local.db.batch(splitDDL(readFileSync(new URL('../../../reports-api/migrations/' + f, import.meta.url), 'utf8')).map(s => local.db.prepare(s)));
  for (const e of [env.pub, env.admin]) Object.assign(e, { REPORTS_OWNER_WITHDRAWAL: 'true', REPORTS_PUBLICATION_REQUIRED: 'true' });
  const q = async (sql, ...v) => (await local.db.prepare(sql).bind(...v).all()).results;
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
  const post = b => publicHandler(new Request('https://reports.example/reports', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.' + Number(b.request_id.slice(-3)) % 250 }, body: JSON.stringify(b) }), env.pub);
  const wd = (id, code, ip = '198.51.100.9') => publicHandler(new Request('https://reports.example/reports/' + id + '/withdraw', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ withdrawalCode: code }) }), env.pub);
  const status = async id => (await publicHandler(new Request('https://reports.example/reports/' + id + '/status', { headers: { Origin: ORIGIN } }), env.pub)).json();
  const rev = async id => (await q('SELECT revision FROM checklists WHERE checklist_id=?', id))[0].revision;
  const set = async (id, body) => adminPost(env.admin, auth.token, id, { request_id: crypto.randomUUID(), expected_revision: await rev(id), ...body });
  const row = async id => (await q('SELECT r.status,r.pending_public,r.dedupe_hash,c.status cs,c.compat_dedupe_hash cd FROM reports r JOIN checklists c ON c.checklist_id=r.id WHERE r.id=?', id))[0];

  check('0013: 3 tables and 6 triggers', (await q("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND name LIKE 'report_owner_%'"))[0].n === 6
    && (await q("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name LIKE 'report_owner_%'"))[0].n === 3);
  const A = uuid(201), B = uuid(202), ca = 'a'.repeat(64), cb = 'b'.repeat(64);
  const place = { observedOn: today, lat: 35.1, lon: 127.1, species: '까치' };
  const s1 = await post(input(201, { ...place, withdrawalCode: ca }));
  const s2 = await post(input(202, { observedOn: today, lat: 35.2, lon: 127.2, species: '박새', withdrawalCode: cb }));
  check('submit 201 x2', s1.status === 201 && s2.status === 201, [s1.status, s2.status]);
  check('only proof hashes stored', (await q('SELECT proof_hash FROM report_owner_proofs')).every(r => r.proof_hash !== ca && r.proof_hash !== cb));
  check('approve A', (await set(A, { action: 'approve' })).status === 200);
  const keyA = (await row(A)).dedupe_hash;
  check('cross code 403', (await wd(A, cb)).status === 403);
  const both = await Promise.all([wd(A, ca), wd(A, ca), wd(A, ca)]);
  check('concurrent withdraw x3 all 200', both.every(r => r.status === 200), both.map(r => r.status));
  check('one withdrawal row and one audit row', (await q('SELECT COUNT(*) n FROM report_owner_withdrawals'))[0].n === 1 && (await q("SELECT COUNT(*) n FROM audit_log WHERE action='owner_withdraw'"))[0].n === 1);
  const ra = await row(A);
  check('reports and checklists rejected, duplicate key released in both', ra.status === 'rejected' && ra.cs === 'rejected' && ra.pending_public === 0
    && ra.dedupe_hash === 'withdrawn:' + A && ra.cd === 'withdrawn:' + A, ra);
  check('ledger keeps the original key', (await q('SELECT dedupe_hash h FROM report_owner_withdrawals WHERE report_id=?', A))[0].h === keyA);
  check('transaction_assertions empty', (await q('SELECT COUNT(*) n FROM transaction_assertions'))[0].n === 0);
  const st = await status(A);
  check('status without code reads as rejected', st.status === 'rejected' && st.publicVisibility === 'not_published', st);
  let blocked = false; try { await local.db.prepare("UPDATE reports SET status='approved' WHERE id=?").bind(A).run(); } catch (e) { blocked = /report_owner_withdrawn/.test(String(e)); }
  check('raw SQL re-approve blocked by trigger', blocked);
  let imm = false; try { await local.db.prepare('DELETE FROM report_owner_withdrawals WHERE report_id=?').bind(A).run(); } catch (e) { imm = /withdrawal_audit_immutable/.test(String(e)); }
  check('withdrawal ledger immutable', imm);
  check('admin approve of a withdrawn report 409', (await set(A, { action: 'approve' })).status === 409);

  // F-3: a corrected report with the same species, place and day is accepted, and it races a restore.
  const C = uuid(203);
  const [again, restore] = await Promise.all([post(input(203, { ...place, withdrawalCode: 'c'.repeat(64) })), set(A, { action: 'restore-owner-withdrawal', adminNote: '합성 경합' })]);
  const rc = await row(C), rr = await row(A);
  const holders = (await q('SELECT COUNT(*) n FROM reports WHERE dedupe_hash=?', keyA))[0].n;
  const restored = (await q('SELECT COUNT(*) n FROM report_owner_restorations WHERE report_id=?', A))[0].n;
  check('corrected re-report accepted after withdrawal', again.status === 201 && rc?.dedupe_hash === keyA, [again.status, rc]);
  check('restore racing the re-report: never two holders of one key, restore all-or-nothing',
    holders === 1 && (restore.status === 200 ? restored === 1 && rr.status === 'pending' && rr.dedupe_hash === 'withdrawn:' + A : restored === 0 && rr.status === 'rejected'),
    { restore: restore.status, holders, restored, rr });
  console.log('race: re-report', again.status, 'restore', restore.status, 'restored rows', restored);
  check('canonical key agrees after the race', rr.dedupe_hash === rr.cd && rc.dedupe_hash === rc.cd, { rr, rc });

  // Approve/withdraw race on another report always ends withdrawn.
  const race = await Promise.allSettled([set(B, { action: 'approve' }), wd(B, cb)]);
  check('approve/withdraw race ends withdrawn', (await row(B)).status === 'rejected', race.map(x => x.value?.status));

  // Restore of a report rejected by an admin before the owner withdrew it.
  const D = uuid(204), cd = 'd'.repeat(64);
  await post(input(204, { observedOn: today, lat: 35.4, lon: 127.4, species: '참새', withdrawalCode: cd }));
  check('admin reject D', (await set(D, { action: 'reject', reasonCode: 'location_error' })).status === 200);
  check('withdraw rejected D', (await wd(D, cd)).status === 200);
  check('restore requires a note', (await set(D, { action: 'restore-owner-withdrawal' })).status === 400);
  check('restore D ok', (await set(D, { action: 'restore-owner-withdrawal', adminNote: '합성' })).status === 200);
  const rd = await row(D);
  check('restored to its previous rejected state, key returned', rd.status === 'rejected' && rd.cs === 'rejected' && rd.dedupe_hash === rd.cd && !rd.dedupe_hash.startsWith('withdrawn:'), rd);
  check('restored code retired 409', (await wd(D, cd)).status === 409);

  // F-2: an address with too many failed attempts is refused before any lookup.
  const ip = '198.51.100.77', E = uuid(205);
  await post(input(205, { observedOn: today, lat: 35.5, lon: 127.5, species: '직박구리', withdrawalCode: 'e'.repeat(64) }));
  const tries = [];
  for (let i = 0; i < 11; i++) tries.push((await wd(E, 'f'.repeat(64), ip)).status);
  check('10 failures then 429', tries.slice(0, 10).every(s => s === 403) && tries[10] === 429, tries);
  check('limited address cannot withdraw, report untouched', (await wd(E, 'e'.repeat(64), ip)).status === 429 && (await row(E)).status === 'pending');
  check('another address still can', (await wd(E, 'e'.repeat(64), '198.51.100.78')).status === 200);

  // Manual rollback file applies on D1 and keeps the report rows (withdrawn ones stay rejected).
  const keep = await q('SELECT id,status,dedupe_hash FROM reports ORDER BY id');
  await local.db.batch(splitDDL(readFileSync(new URL('../../../reports-api/migrations-rollback/0013_report_owner_withdrawal.down.sql', import.meta.url), 'utf8')).map(s => local.db.prepare(s)));
  check('0013 rollback removes its tables and triggers', (await q("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'report_owner_%'"))[0].n === 0);
  check('0013 rollback keeps report rows', JSON.stringify(await q('SELECT id,status,dedupe_hash FROM reports ORDER BY id')) === JSON.stringify(keep));
} catch (e) { check('unexpected error', false, String(e.stack || e)); }
finally { auth.restore(); await local.close(); }
for (const c of out) console.log((c.pass ? 'PASS ' : 'FAIL ') + c.name + (c.pass ? '' : ' ' + JSON.stringify(c.detail)));
const summary = { pass: out.filter(c => c.pass).length, fail: out.filter(c => !c.pass).length };
console.log(JSON.stringify(summary));
if (output) writeFileSync(output, JSON.stringify({ ...summary, checks: out }, null, 1));
process.exitCode = summary.fail || !summary.pass ? 1 : 0;
