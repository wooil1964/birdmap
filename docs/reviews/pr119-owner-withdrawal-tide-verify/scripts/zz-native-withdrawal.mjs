// Independent native D1 (workerd) check of 0013 + withdrawal flow. Synthetic data, local only.
import { readFileSync } from 'node:fs';
import { localDb, installAuthStubs, environments, input, adminPost, splitDDL, uuid } from './local-test/helpers.mjs';
import { handleRequest as publicHandler } from './src/public.js';
const toolchain = process.argv[2];
const local = await localDb(toolchain), auth = await installAuthStubs(), env = environments(local.db);
const out = [], check = (n, ok, d) => out.push({ n, pass: !!ok, d });
try {
  for (const f of ['0009_birding_issues.sql', '0011_birding_issue_updates.sql', '0012_birding_issue_curation.sql', '0013_report_owner_withdrawal.sql'])
    await local.db.batch(splitDDL(readFileSync(new URL('./migrations/' + f, import.meta.url), 'utf8')).map(s => local.db.prepare(s)));
  for (const e of [env.pub, env.admin]) Object.assign(e, { REPORTS_OWNER_WITHDRAWAL: 'true', REPORTS_PUBLICATION_REQUIRED: 'true' });
  const q = async (sql, ...v) => (await local.db.prepare(sql).bind(...v).all()).results;
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
  const post = b => publicHandler(new Request('https://reports.example/reports', { method: 'POST', headers: { Origin: 'https://wooil1964.github.io', 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.' + Number(b.request_id.slice(-2)) }, body: JSON.stringify(b) }), env.pub);
  const wd = (id, code) => publicHandler(new Request('https://reports.example/reports/' + id + '/withdraw', { method: 'POST', headers: { Origin: 'https://wooil1964.github.io', 'Content-Type': 'application/json' }, body: JSON.stringify({ withdrawalCode: code }) }), env.pub);
  const rev = async id => (await q('SELECT revision FROM checklists WHERE checklist_id=?', id))[0].revision;
  const set = async (id, body) => adminPost(env.admin, auth.token, id, { request_id: crypto.randomUUID(), expected_revision: await rev(id), ...body });
  const A = uuid(201), B = uuid(202), ca = 'a'.repeat(64), cb = 'b'.repeat(64);
  check('triggers created', (await q("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND name LIKE 'report_owner_%'"))[0].n === 6);
  const s1 = await post(input(201, { observedOn: today, lat: 35.1, lon: 127.1, species: '까치', withdrawalCode: ca }));
  const s2 = await post(input(202, { observedOn: today, lat: 35.2, lon: 127.2, species: '박새', withdrawalCode: cb }));
  check('submit 201 x2', s1.status === 201 && s2.status === 201, [s1.status, s2.status]);
  check('only hash stored', (await q('SELECT proof_hash FROM report_owner_proofs')).every(r => r.proof_hash !== ca && r.proof_hash !== cb));
  check('approve A', (await set(A, { action: 'approve' })).status === 200);
  check('cross code 403', (await wd(A, cb)).status === 403);
  const both = await Promise.all([wd(A, ca), wd(A, ca), wd(A, ca)]);
  check('concurrent x3 all 200', both.every(r => r.status === 200), both.map(r => r.status));
  check('one withdrawal row, one audit row', (await q('SELECT COUNT(*) n FROM report_owner_withdrawals'))[0].n === 1 && (await q("SELECT COUNT(*) n FROM audit_log WHERE action='owner_withdraw'"))[0].n === 1);
  const [r] = await q('SELECT r.status,r.pending_public,c.status cs FROM reports r JOIN checklists c ON c.checklist_id=r.id WHERE r.id=?', A);
  check('reports+checklists rejected', r.status === 'rejected' && r.cs === 'rejected' && r.pending_public === 0, r);
  check('transaction_assertions empty', (await q('SELECT COUNT(*) n FROM transaction_assertions'))[0].n === 0);
  let blocked = false; try { await local.db.prepare("UPDATE reports SET status='approved' WHERE id=?").bind(A).run(); } catch (e) { blocked = /report_owner_withdrawn/.test(String(e)); }
  check('raw SQL re-approve blocked by trigger on native D1', blocked);
  let imm = false; try { await local.db.prepare("DELETE FROM report_owner_withdrawals WHERE report_id=?").bind(A).run(); } catch (e) { imm = /withdrawal_audit_immutable/.test(String(e)); }
  check('withdrawal ledger immutable on native D1', imm);
  check('admin approve 409', (await set(A, { action: 'approve' })).status === 409);
  const race = await Promise.allSettled([set(B, { action: 'approve' }), wd(B, cb)]);
  const [rb] = await q('SELECT status FROM reports WHERE id=?', B);
  check('approve/withdraw race ends withdrawn', rb.status === 'rejected', race.map(x => x.value?.status));
  check('restore requires note', (await set(A, { action: 'restore-owner-withdrawal' })).status === 400);
  check('restore ok', (await set(A, { action: 'restore-owner-withdrawal', adminNote: '합성' })).status === 200);
  const [ra] = await q('SELECT r.status,r.pending_public,c.status cs,c.pending_public cp FROM reports r JOIN checklists c ON c.checklist_id=r.id WHERE r.id=?', A);
  check('restored private pending, canonical agrees', ra.status === 'pending' && ra.pending_public === 0 && ra.cs === 'pending' && ra.cp === 0, ra);
  check('code retired 409', (await wd(A, ca)).status === 409);
} catch (e) { check('unexpected error', false, String(e.stack || e)); }
finally { auth.restore(); await local.close(); }
for (const c of out) console.log((c.pass ? 'PASS ' : 'FAIL ') + c.n + (c.pass ? '' : ' ' + JSON.stringify(c.d)));
console.log(JSON.stringify({ pass: out.filter(c => c.pass).length, fail: out.filter(c => !c.pass).length }));
process.exitCode = out.every(c => c.pass) ? 0 : 1;
