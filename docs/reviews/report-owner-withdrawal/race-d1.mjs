// Repeated races on a native local D1 (workerd via Miniflare) for PR #119:
//   R1 admin restore vs a corrected re-report of the same species/place/day
//   R2 owner withdrawal vs that re-report
//   R3 two admin restores vs that re-report
// Each round uses its own place and checks the invariants. Synthetic data only.
// Run: node docs/reviews/report-owner-withdrawal/race-d1.mjs <toolchain node_modules> [rounds=20] [result.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { localDb, installAuthStubs, environments, input, adminPost, splitDDL, uuid } from '../../../reports-api/local-test/helpers.mjs';
import { handleRequest as publicHandler } from '../../../reports-api/src/public.js';

const [toolchain, roundsArg, output] = process.argv.slice(2), rounds = Number(roundsArg) || 20;
const local = await localDb(toolchain), auth = await installAuthStubs(), env = environments(local.db);
const out = [], tally = {}, check = (name, pass, detail) => out.push({ name, pass: !!pass, ...(pass ? {} : { detail }) });
const ORIGIN = 'https://wooil1964.github.io';
// Rounds rotate who is held back (up to 150 ms) so every interleaving gets a chance:
// 0: the re-report waits, 1: the admin/owner side waits, 2: both start together.
const jitter = (round, i) => new Promise(r => setTimeout(r,
  round % 3 === 2 || (round % 3 === 0) !== (i === 0) ? Math.floor(Math.random() * 3) : Math.floor(Math.random() * 150)));
try {
  for (const f of ['0009_birding_issues.sql', '0011_birding_issue_updates.sql', '0012_birding_issue_curation.sql', '0013_report_owner_withdrawal.sql'])
    await local.db.batch(splitDDL(readFileSync(new URL('../../../reports-api/migrations/' + f, import.meta.url), 'utf8')).map(s => local.db.prepare(s)));
  for (const e of [env.pub, env.admin]) Object.assign(e, { REPORTS_OWNER_WITHDRAWAL: 'true', REPORTS_PUBLICATION_REQUIRED: 'true' });
  const q = async (sql, ...v) => (await local.db.prepare(sql).bind(...v).all()).results;
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
  const post = b => publicHandler(new Request('https://reports.example/reports', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.' + Number(b.request_id.slice(-3)) % 250 }, body: JSON.stringify(b) }), env.pub);
  const wd = (id, code) => publicHandler(new Request('https://reports.example/reports/' + id + '/withdraw', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.9' }, body: JSON.stringify({ withdrawalCode: code }) }), env.pub);
  const rev = async id => (await q('SELECT revision FROM checklists WHERE checklist_id=?', id))[0].revision;
  const set = async (id, body) => adminPost(env.admin, auth.token, id, { request_id: crypto.randomUUID(), expected_revision: await rev(id), ...body });
  const restore = async id => (await set(id, { action: 'restore-owner-withdrawal', adminNote: '합성 경합' })).status;
  const row = async id => (await q('SELECT r.status,r.dedupe_hash h,c.status cs,c.compat_dedupe_hash ch FROM reports r JOIN checklists c ON c.checklist_id=r.id WHERE r.id=?', id))[0];
  let n = 100;
  for (let round = 0; round < rounds; round++) for (const kind of ['R1', 'R2', 'R3']) {
    const A = uuid(++n), code = n.toString(16).padStart(64, 'a');
    const place = { observedOn: today, lat: 34 + n / 1000, lon: 126 + n / 1000, species: '까치' };
    if ((await post(input(n, { ...place, withdrawalCode: code }))).status !== 201) { check(kind + ' setup submit', false, n); continue; }
    await set(A, { action: 'approve' });
    const key = (await row(A)).h;
    if (kind !== 'R2' && (await wd(A, code)).status !== 200) { check(kind + ' setup withdraw', false, n); continue; }
    const C = uuid(++n), again = input(n, { ...place, withdrawalCode: 'c'.repeat(64) });
    const racers = kind === 'R1' ? [() => post(again).then(r => r.status), () => restore(A)]
      : kind === 'R2' ? [() => post(again).then(r => r.status), () => wd(A, code).then(r => r.status)]
      : [() => post(again).then(r => r.status), () => restore(A), () => restore(A)];
    const statuses = await Promise.all(racers.map((f, i) => jitter(round, i).then(f)));
    const ra = await row(A);
    // R2: a re-report that lost the race to its own withdrawal is retried with the same request, as the browser does.
    let retried = null;
    if (kind === 'R2' && statuses[0] !== 201) retried = (await post(again)).status;
    const rc = await row(C);
    const holders = (await q('SELECT COUNT(*) n FROM reports WHERE dedupe_hash=?', key))[0].n;
    const canon = (await q('SELECT COUNT(*) n FROM checklists WHERE compat_dedupe_hash=?', key))[0].n;
    const restored = (await q('SELECT COUNT(*) n FROM report_owner_restorations WHERE report_id=?', A))[0].n;
    const restoreAudit = (await q("SELECT COUNT(*) n FROM audit_log WHERE target_id=? AND action LIKE '%restore%'", A))[0].n;
    const withdrawals = (await q('SELECT COUNT(*) n FROM report_owner_withdrawals WHERE report_id=?', A))[0].n;
    const detail = { statuses, retried, ra, rc, holders, canon, restored, restoreAudit, withdrawals };
    const outcome = kind + ' ' + statuses.join('/') + (retried ? ' retry=' + retried : '') + (rc ? ' C-holds=' + (rc.h === key) : ' C-absent');
    tally[outcome] = (tally[outcome] || 0) + 1;
    // Never two holders of one observation key, and reports/checklists agree.
    let ok = holders === 1 && canon === 1 && ra.h === ra.ch && (!rc || rc.h === rc.ch);
    if (kind === 'R2') {
      // The withdrawal always lands. A re-report that hit the key before the release is refused with
      // nothing written: 409, or 503 "retry the same request" when the key was released between the
      // failed write and its classification. Retrying the same request then gets the key.
      ok &&= statuses[1] === 200 && withdrawals === 1 && ra.status === 'rejected' && ra.cs === 'rejected' && ra.h === 'withdrawn:' + A;
      ok &&= statuses[0] === 201 || ([409, 503].includes(statuses[0]) && retried === 201);
      ok &&= rc?.h === key;
    } else {
      // The re-report either got the key (201) or was refused as a duplicate (409) with nothing written.
      ok &&= statuses[0] === 201 ? rc?.h === key : statuses[0] === 409 && !rc;
      // A restore is all-or-nothing: at most one restoration row and audit entry, matching A's state.
      const won = statuses.slice(1).filter(s => s === 200).length;
      ok &&= restored === (won ? 1 : 0) && restoreAudit === restored && statuses.slice(1).every(s => s === 200 || s === 409);
      ok &&= won ? ra.status === 'pending' && ra.cs === 'pending' && (rc ? ra.h === 'withdrawn:' + A : ra.h === key)
        : ra.status === 'rejected' && ra.h === 'withdrawn:' + A;
    }
    check(kind + ' round ' + round, ok, detail);
  }
  check('no transaction assertion rows', (await q('SELECT COUNT(*) n FROM transaction_assertions'))[0].n === 0);
} catch (e) { check('unexpected error', false, String(e.stack || e)); }
finally { auth.restore(); await local.close(); }
for (const c of out) if (!c.pass) console.log('FAIL ' + c.name + ' ' + JSON.stringify(c.detail));
console.log('outcomes', JSON.stringify(tally, null, 1));
const summary = { pass: out.filter(c => c.pass).length, fail: out.filter(c => !c.pass).length };
console.log(JSON.stringify(summary));
if (output) writeFileSync(output, JSON.stringify({ ...summary, outcomes: tally, checks: out }, null, 1));
process.exitCode = summary.fail || !summary.pass ? 1 : 0;
