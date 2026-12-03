// Test-environment end-to-end check of owner withdrawal (PR #119) without touching production data:
// the deployed map page sends every reports-API request (reads included) to the real public Worker code on a
// local D1, so only synthetic reports appear on screen; any other write is aborted in the browser. Then the
// real admin page on the same local D1 shows the withdrawal history and restores it. Synthetic data only.
// usage: node testenv-e2e.mjs <toolchain node_modules> <out dir>
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { localDb, installAuthStubs, environments, splitDDL } from '../../../reports-api/local-test/helpers.mjs';
import { handleRequest as publicHandler } from '../../../reports-api/src/public.js';
import { handleRequest as adminHandler } from '../../../reports-api/src/admin.js';

const [toolchain, out] = process.argv.slice(2);
fs.mkdirSync(out, { recursive: true });
const pw = createRequire(import.meta.url)(path.join(toolchain, 'playwright-core'));
const results = [], check = (name, pass, detail) => results.push({ name, pass: !!pass, ...(pass ? {} : { detail }) });
const local = await localDb(toolchain), auth = await installAuthStubs(), env = environments(local.db);
for (const f of ['0009_birding_issues.sql', '0011_birding_issue_updates.sql', '0012_birding_issue_curation.sql', '0013_report_owner_withdrawal.sql'])
  await local.db.batch(splitDDL(fs.readFileSync(new URL('../../../reports-api/migrations/' + f, import.meta.url), 'utf8')).map(s => local.db.prepare(s)));
for (const e of [env.pub, env.admin]) Object.assign(e, { REPORTS_OWNER_WITHDRAWAL: 'true', REPORTS_PUBLICATION_REQUIRED: 'true' });
const q = async (sql, ...v) => (await local.db.prepare(sql).bind(...v).all()).results;
const API = 'https://birdmap-reports.wooil-birdmap.workers.dev';
const toResponse = async (route, handler, envX, url) => {
  const req = route.request(), headers = { ...req.headers(), 'CF-Connecting-IP': '203.0.113.7' };
  const res = await handler(new Request(url, { method: req.method(), headers, body: req.postData() }), envX);
  await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
};
// Admin page: real admin handler with a synthetic Access assertion.
const server = http.createServer(async (rq, rs) => {
  const chunks = []; for await (const c of rq) chunks.push(c);
  const res = await adminHandler(new Request('https://admin.example' + rq.url, { method: rq.method,
    headers: { ...rq.headers, 'Cf-Access-Jwt-Assertion': auth.token }, body: chunks.length ? Buffer.concat(chunks) : undefined }), env.admin);
  rs.writeHead(res.status, Object.fromEntries(res.headers)); rs.end(Buffer.from(await res.arrayBuffer()));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const adminUrl = 'http://127.0.0.1:' + server.address().port + '/';
const browser = await pw.chromium.launch({ executablePath: process.env.CHROME_PATH });
const blocked = [];
let apiCalls = 0;
async function frontFlow(label, viewport, touch) {
  const ctx = await browser.newContext({ viewport, isMobile: touch, hasTouch: touch });
  await ctx.route('**/*', async route => {
    const r = route.request(), u = new URL(r.url());
    // Every reports-API request, reads included, is answered by the test Worker: only synthetic reports reach the screen.
    if (u.origin === API) { apiCalls++; return toResponse(route, publicHandler, env.pub, 'https://reports.example' + u.pathname + u.search); }
    if (['GET', 'HEAD', 'OPTIONS'].includes(r.method())) return route.continue();
    if (u.pathname !== '/cdn-cgi/rum') blocked.push(r.method() + ' ' + u.host + u.pathname);
    return route.abort();
  });
  const page = await ctx.newPage();
  page.on('dialog', d => d.accept());
  await page.goto('https://wooil1964.github.io/birdmap/?testenv=' + Date.now());
  await page.waitForFunction(() => reportWithdrawalAvailable === true && !document.getElementById('reportWithdrawalOpen').hidden, null, { timeout: 30000 });
  // Report form: the receipt message tells the reporter where the withdrawal code is kept.
  const sent = await page.evaluate(async label => {
    openReportModal();
    document.getElementById('reportSpecies').value = '합성시험종-' + label;
    document.getElementById('reportObservedOn').value = kstDateText();
    document.getElementById('reportNonBreedingConfirmed').checked = true;
    reportPicked = { lat: 36.5, lon: 127.5 }; reportTurnstileToken = 'synthetic-token-' + label;
    submitReport();
    await new Promise(r => { const t = setInterval(() => { if (!reportSubmitting) { clearInterval(t); r(); } }, 50); });
    return { message: document.getElementById('reportMessage').textContent, receipts: reportWithdrawalReceipts.slice() };
  }, label);
  await page.evaluate(() => document.getElementById('reportMessage').scrollIntoView({ block: 'center' }));
  await page.screenshot({ path: path.join(out, label + '-report-receipt.png') });
  check(label + ' 접수 화면에 철회 코드 보관 안내', sent.message.includes('철회 코드는 이 브라우저에 저장했습니다') && sent.receipts.length === 1, sent.message);
  const id = sent.receipts[0]?.slice(0, 36);
  check(label + ' 시험 D1에 소유 증명 저장(코드 원문 아님)', (await q('SELECT COUNT(*) n FROM report_owner_proofs WHERE report_id=? AND proof_hash<>?', id, sent.receipts[0]?.slice(37) || ''))[0].n === 1);
  await page.evaluate(() => closeReportModal());
  // Withdrawal dialog with the stored receipt, then withdraw.
  await (touch ? page.tap('#reportWithdrawalOpen') : page.click('#reportWithdrawalOpen'));
  await page.locator('#reportWithdrawalList button').first().click();
  await page.screenshot({ path: path.join(out, label + '-withdrawal-receipt.png') });
  await page.locator('#reportWithdrawalSubmit').click();
  await page.waitForFunction(() => /철회했습니다|못했습니다|확인해/.test(document.getElementById('reportWithdrawalMessage').textContent), null, { timeout: 15000 });
  const done = await page.evaluate(() => ({ msg: document.getElementById('reportWithdrawalMessage').textContent, again: !document.getElementById('reportWithdrawalAgain').hidden, left: reportWithdrawalReceipts.length }));
  await page.screenshot({ path: path.join(out, label + '-withdrawn.png') });
  const row = (await q('SELECT r.status,c.status cs,r.dedupe_hash h FROM reports r JOIN checklists c ON c.checklist_id=r.id WHERE r.id=?', id))[0];
  check(label + ' 철회 완료 화면·다시 제보 버튼', done.msg === '제보를 철회했습니다.' && done.again && done.left === 0, done);
  check(label + ' 시험 D1에서 반려·키 해제·원장 1행', row?.status === 'rejected' && row.cs === 'rejected' && row.h === 'withdrawn:' + id
    && (await q('SELECT COUNT(*) n FROM report_owner_withdrawals WHERE report_id=?', id))[0].n === 1, row);
  await ctx.close();
  return id;
}
try {
  const pcId = await frontFlow('pc', { width: 1366, height: 800 }, false);
  await frontFlow('mobile', { width: 390, height: 844 }, true);
  // Admin: withdrawal history and restore on the real admin page.
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await ctx.newPage(); page.on('dialog', d => d.accept());
  await page.goto(adminUrl);
  await page.locator('button', { hasText: '전체' }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.card').length >= 2, null, { timeout: 15000 });
  const card = page.locator('.card', { hasText: '합성시험종-pc' });
  const before = await card.innerText();
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(out, 'admin-withdrawal-history.png') });
  check('관리자 화면에 제보자 철회 상태·철회 시각·복구 버튼', /제보자 철회/.test(before) && /철회 시각/.test(before) && await card.locator('button[data-act="restore-owner-withdrawal"]').count() === 1, before.slice(0, 300));
  await card.locator('.f-note').fill('합성 시험 복구');
  await card.locator('button[data-act="restore-owner-withdrawal"]').click();
  await page.waitForFunction(() => /복구했습니다/.test(document.body.innerText), null, { timeout: 15000 });
  await page.waitForFunction(() => !/불러오는 중/.test(document.querySelector('main').innerText), null, { timeout: 15000 }).catch(() => {});
  await page.locator('.card', { hasText: '합성시험종-pc' }).scrollIntoViewIfNeeded().catch(() => {});
  await page.screenshot({ path: path.join(out, 'admin-restored.png') });
  const restored = (await q('SELECT r.status,c.status cs FROM reports r JOIN checklists c ON c.checklist_id=r.id WHERE r.id=?', pcId))[0];
  check('관리자 복구 후 비공개 검토 대기·복구 원장 1행', restored.status === 'pending' && restored.cs === 'pending'
    && (await q('SELECT COUNT(*) n FROM report_owner_restorations WHERE report_id=?', pcId))[0].n === 1, restored);
  await ctx.close();
} catch (e) { check('unexpected error', false, String(e.stack || e).slice(0, 800)); }
finally { await browser.close(); server.close(); auth.restore(); await local.close(); }
// Every other write was aborted before leaving the browser (e.g. the Turnstile widget's challenge POSTs).
check('제보 API 요청 ' + apiCalls + '건 모두 시험 Worker가 응답, 운영으로 간 쓰기 0건(그 밖의 쓰기 ' + blocked.length + '건은 브라우저에서 차단)',
  apiCalls > 0 && blocked.every(b => !/workers\.dev|github\.io/.test(b)), blocked);
for (const r of results) console.log((r.pass ? 'PASS ' : 'FAIL ') + r.name + (r.pass ? '' : ' ' + JSON.stringify(r.detail)));
const fail = results.filter(r => !r.pass).length;
fs.writeFileSync(path.join(out, 'testenv-e2e.json'), JSON.stringify(results, null, 1));
console.log(JSON.stringify({ pass: results.length - fail, fail }));
process.exitCode = fail ? 1 : 0;
