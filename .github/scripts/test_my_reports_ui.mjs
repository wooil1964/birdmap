/* 내 제보 관리 화면 회귀 시험: 실제 index.html을 Chrome(CDP)으로 띄운다. 제보 API는 페이지 안에서 가짜 응답으로 바꿔
   운영 Worker로 요청이 나가지 않는다. 300건 대량 목록, PC·모바일 배치, 키보드, 두 탭, 손상값, 저장 실패, 모두 지우기를 확인한다.
   실행: node --test .github/scripts/test_my_reports_ui.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PAGE_URL = pathToFileURL(join(ROOT, 'index.html')).href + '?my-reports-test';
const CHROME = ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium/chrome-linux/chrome', process.env.CHROME_PATH]
  .filter(Boolean).find(path => existsSync(path));

// 문서보다 먼저 실행: 제보 API(workers.dev)는 모두 가짜 응답, 철회 요청은 기록만 한다.
const API_STUB = `(() => {
  const real = window.fetch.bind(window);
  window.__withdrawRequests = []; window.__withdrawStatus = 200;
  window.fetch = (input, options = {}) => {
    const url = new URL(String(input && input.url || input), location.href);
    if (!url.hostname.endsWith('workers.dev')) return real(input, options);
    if (url.pathname === '/reports/capabilities') return Promise.resolve(Response.json({ ok: true, quickReport: { nonBreedingConfirmation: true, requestId: true, hideLocation: true, birdingIssuesConsent: true, ownerWithdrawal: true }, maintenance: false }));
    const withdraw = /^\\/reports\\/([0-9a-f-]{36})\\/withdraw$/.exec(url.pathname);
    if (withdraw && options.method === 'POST') {
      window.__withdrawRequests.push({ id: withdraw[1], body: options.body });
      return Promise.resolve(window.__withdrawStatus === 200
        ? Response.json({ ok: true, id: withdraw[1], status: 'withdrawn' })
        : Response.json({ ok: false, error: { code: 'WITHDRAWAL_FORBIDDEN' } }, { status: window.__withdrawStatus }));
    }
    if (options.method && options.method !== 'GET') return Promise.reject(new TypeError('blocked synthetic write'));
    return Promise.resolve(Response.json({ ok: false, error: { code: 'SYNTHETIC_OFFLINE' } }, { status: 503 }));
  };
  window.confirm = message => { (window.__confirms = window.__confirms || []).push(message); return true; };
})();`;
const NO_LOCKS = "Object.defineProperty(Navigator.prototype, 'locks', { configurable: true, get() { return undefined; } });";

class Browser {
  static async launch() {
    const profile = mkdtempSync(join(tmpdir(), 'birdmap-my-reports-'));
    const proc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--hide-scrollbars', '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    const endpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('DevTools 미기동:\n' + stderr.slice(0, 500))), 30000);
      proc.stderr.on('data', chunk => { stderr += chunk; const m = stderr.match(/ws:\/\/\S+/); if (m) { clearTimeout(timer); resolve(m[0]); } });
    });
    const socket = new WebSocket(endpoint);
    await new Promise(resolve => socket.addEventListener('open', resolve));
    return new Browser(proc, socket, profile);
  }
  constructor(proc, socket, profile) {
    Object.assign(this, { proc, socket, profile, seq: 0, pending: new Map(), listeners: [] });
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id); this.pending.delete(message.id);
        message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result);
      } else if (message.method) this.listeners = this.listeners.filter(l => !(l.method === message.method && l.sessionId === message.sessionId && (l.resolve(message), true)));
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
  }
  once(method, sessionId) { return new Promise(resolve => this.listeners.push({ method, sessionId, resolve })); }
  async open({ width, height, mobile = false, init = '' }) {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    await this.send('Page.enable', {}, sessionId);
    await this.send('Runtime.enable', {}, sessionId);
    const resize = h => this.send('Emulation.setDeviceMetricsOverride', { width, height: h, deviceScaleFactor: 1, mobile }, sessionId);
    await resize(height);
    if (mobile) await this.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId);
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: init + API_STUB }, sessionId);
    const loaded = this.once('Page.loadEventFired', sessionId);
    await this.send('Page.navigate', { url: PAGE_URL }, sessionId);
    await loaded;
    const evaluate = async expression => {
      const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.text + ' ' + (exceptionDetails.exception?.description || ''));
      return result.value;
    };
    await evaluate(`new Promise((resolve, reject) => { const start = Date.now(); (function wait() {
      if (typeof reportWithdrawalAvailable !== 'undefined' && reportWithdrawalAvailable === true && typeof siteData !== 'undefined') return resolve();
      if (Date.now() - start > 30000) return reject(new Error('page not ready')); setTimeout(wait, 50); })(); })`);
    return { evaluate, resize, close: () => this.send('Target.closeTarget', { targetId }) };
  }
  dispose() { try { this.socket.close(); } catch {} this.proc.kill(); try { rmSync(this.profile, { recursive: true, force: true }); } catch {} }
}

// 합성 제보 n건을 접수번호별 키(main과 같은 형식)와 목록 정보 키에 넣는다. 같은 날짜가 여러 건 겹치게 만든다.
const SEED = (n, prefix) => `(() => {
  const species = ['까치', '참새', '직박구리', '박새', '쇠백로', '왜가리', '청둥오리', '물닭', '되새', '흰날개해오라기(아종 미확인, 겨울깃 추정) 장기 관찰 개체'];
  const sites = siteData.filter(s => Number(s.id) > 0);
  for (let i = 0; i < ${n}; i++) {
    const id = '${prefix}-0000-4000-8000-' + String(i).padStart(12, '0');
    localStorage.setItem('birdmap.reportWithdrawal.' + id, id + '.' + (i % 16).toString(16).repeat(64));
    localStorage.setItem('birdmap.myReports.meta.' + id, JSON.stringify({ species: species[i % species.length],
      observedOn: new Date(Date.UTC(2026, 11, 3) - (Math.floor(i / 3) % 120) * 86400000).toISOString().slice(0, 10), siteId: i % 4 ? Number(sites[i % sites.length].id) : null }));
  }
  loadReportWithdrawalReceipts(); showReportWithdrawalButton();
})()`;
const CLEAR = "Object.keys(localStorage).filter(k => /^birdmap\\.(myReports|reportWithdrawal)/.test(k)).forEach(k => localStorage.removeItem(k)); loadReportWithdrawalReceipts(); showReportWithdrawalButton();";
const ROWS = "[...document.querySelectorAll('#reportWithdrawalList .withdrawalReceipt:not(.done)')]";
const VISIBLE_ROWS = `(() => { const d = document.getElementById('reportWithdrawalDialog').getBoundingClientRect(), l = document.getElementById('reportWithdrawalList').getBoundingClientRect();
  const top = Math.max(d.top, l.top), bottom = Math.min(d.bottom, l.bottom, (visualViewport || window).height + ((visualViewport && visualViewport.offsetTop) || 0));
  return ${ROWS}.filter(r => { const b = r.getBoundingClientRect(); return b.top >= top - 1 && b.bottom <= bottom + 1; }).length; })()`;

let browser;
test.before(async () => { assert.ok(CHROME, '사전 설치된 Chrome을 찾지 못했다'); browser = await Browser.launch(); });
test.after(() => browser?.dispose());

const VIEWPORTS = [
  { name: 'PC 1920×1080', width: 1920, height: 1080, minRows: 10 },
  { name: 'PC 1366×768', width: 1366, height: 768, minRows: 6 },
  { name: '모바일 360×800', width: 360, height: 800, mobile: true, minRows: 6 },
  { name: '모바일 390×844', width: 390, height: 844, mobile: true, minRows: 6 },
  { name: '모바일 430×932', width: 430, height: 932, mobile: true, minRows: 7 },
];

for (const vp of VIEWPORTS) test(`300건 목록 배치·속도·고정 검색·글자·버튼 크기: ${vp.name}`, async () => {
  const page = await browser.open(vp);
  try {
    await page.evaluate(CLEAR + SEED(300, '70000000'));
    const m = await page.evaluate(`(async () => {
      const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      let t = performance.now(); openReportWithdrawal(); await frame(); const openMs = performance.now() - t;
      const dialog = document.getElementById('reportWithdrawalDialog'), list = document.getElementById('reportWithdrawalList');
      const search = document.getElementById('reportWithdrawalSearch'), sort = document.getElementById('reportWithdrawalSort');
      const dr = dialog.getBoundingClientRect(), before = search.getBoundingClientRect().top;
      const rowsVisible = ${VISIBLE_ROWS};
      list.scrollTop = list.scrollHeight; await frame();
      const sr = search.getBoundingClientRect();
      const searchFixed = Math.abs(sr.top - before) < 1 && sr.top >= dr.top && sr.bottom <= dr.bottom;
      const lastVisible = ${ROWS}.at(-1).getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1;
      const times = [];
      for (const q of ['박', '박새', '2026-1', '70000000-0000-4000-8000-0000000002', '없는 종']) { t = performance.now(); search.value = q; search.dispatchEvent(new Event('input')); await frame(); times.push(performance.now() - t); }
      search.value = ''; search.dispatchEvent(new Event('input'));
      const sortTimes = [];
      for (const v of ['oldest', 'species', 'site', 'newest']) { t = performance.now(); sort.value = v; sort.dispatchEvent(new Event('change')); await frame(); sortTimes.push(performance.now() - t); }
      const shown = el => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && b.bottom > dr.top && b.top < dr.bottom; };
      const buttons = [...dialog.querySelectorAll('button, select, input, summary')].filter(shown);
      const small = buttons.map(b => b.getBoundingClientRect()).filter(b => b.height < 44 || (b.width < 44));
      const texts = [...dialog.querySelectorAll('.monthTideHeader strong, label, #reportWithdrawalCount, summary, .withdrawalReceipt strong, .withdrawalMeta, .withdrawalNumber, .withdrawalReceipt button, select, input')].filter(shown);
      const fonts = texts.map(e => parseFloat(getComputedStyle(e).fontSize));
      return { openMs, searchMs: Math.max(...times), sortMs: Math.max(...sortTimes), dialog: { x: dr.left, y: dr.top, w: dr.width, h: dr.height },
        dialogScrolls: dialog.scrollHeight > dialog.clientHeight + 1, overflowX: dialog.scrollWidth > dialog.clientWidth + 1 || list.scrollWidth > list.clientWidth + 1,
        rowsVisible, searchFixed, lastVisible, smallTargets: small.length, minFont: Math.min(...fonts), total: reportWithdrawalReceipts.size };
    })()`);
    assert.equal(m.total, 300);
    assert.ok(m.dialog.x >= 0 && m.dialog.y >= 0 && m.dialog.x + m.dialog.w <= vp.width + 0.5 && m.dialog.y + m.dialog.h <= vp.height + 0.5, '대화상자가 화면 안에 있다 ' + JSON.stringify(m.dialog));
    if (vp.mobile) assert.ok(m.dialog.w >= vp.width - 0.5 && m.dialog.h >= vp.height - 0.5, '모바일은 전체 화면 ' + JSON.stringify(m.dialog));
    else assert.ok(m.dialog.w >= 640 && m.dialog.w <= 900, 'PC 폭 640~900px ' + m.dialog.w);
    assert.equal(m.dialogScrolls, false, '대화상자 전체가 아니라 목록만 스크롤한다');
    assert.equal(m.overflowX, false, '가로 넘침 없음');
    assert.ok(m.rowsVisible >= vp.minRows, `한 화면에 ${vp.minRows}건 이상: ${m.rowsVisible}`);
    assert.ok(m.searchFixed && m.lastVisible, '목록 끝까지 스크롤해도 검색창이 같은 자리에 보이고 마지막 항목에 닿는다');
    assert.equal(m.smallTargets, 0, '보이는 버튼·입력·접기 단추는 모두 44×44px 이상');
    assert.ok(m.minFont >= 14, '본문 글자 14px 이상: ' + m.minFont);
    assert.ok(m.openMs < 500 && m.searchMs < 300 && m.sortMs < 300, `300건 열기·검색·정렬 속도 ${JSON.stringify([m.openMs, m.searchMs, m.sortMs].map(Math.round))}`);
    if (vp.mobile) {
      // 가상 키보드: 보이는 높이가 줄어도 검색창과 결과가 함께 보인다(레이아웃 높이를 줄여 근사한다).
      await page.evaluate("document.getElementById('reportWithdrawalList').scrollTop = 0; document.getElementById('reportWithdrawalSearch').focus();");
      await page.resize(Math.round(vp.height * 0.55));
      const k = await page.evaluate(`new Promise(r => setTimeout(() => { const s = document.getElementById('reportWithdrawalSearch').getBoundingClientRect();
        r({ search: s.top >= 0 && s.bottom <= innerHeight, rows: ${VISIBLE_ROWS}, focused: document.activeElement.id }); }, 300))`);
      assert.ok(k.search && k.rows >= 3 && k.focused === 'reportWithdrawalSearch', '키보드 근사(높이 55%)에서 검색창과 결과 3건 이상 ' + JSON.stringify(k));
    }
  } finally { await page.close(); }
});

test('검색·정렬: 종명·장소·접수번호·관찰일 검색, 4가지 정렬과 같은 날짜의 일정한 보조 순서, 건수 표시', async () => {
  const page = await browser.open({ width: 1366, height: 768 });
  try {
    const r = await page.evaluate(`(() => {
      ${CLEAR}
      const sites = siteData.filter(s => Number(s.id) > 0).slice(0, 2);
      const items = [['b1', '참새', '2026-11-02', sites[1]], ['a1', '까치', '2026-11-02', sites[0]], ['c1', '까치', '2026-11-02', sites[1]],
        ['d1', '박새', '2026-10-30', null], ['e1', '까치', '2026-12-01', sites[0]], ['f1', null, null, null]];
      const id = k => k.padEnd(8, '0') + '-0000-4000-8000-000000000001';
      for (const [k, species, observedOn, site] of items) {
        localStorage.setItem('birdmap.reportWithdrawal.' + id(k), id(k) + '.' + 'a'.repeat(64));
        if (species) localStorage.setItem('birdmap.myReports.meta.' + id(k), JSON.stringify({ species, observedOn, siteId: site ? Number(site.id) : null }));
      }
      openReportWithdrawal();
      const sort = document.getElementById('reportWithdrawalSort'), search = document.getElementById('reportWithdrawalSearch');
      const order = v => { sort.value = v; sort.dispatchEvent(new Event('change')); return ${ROWS}.map(x => x.dataset.receipt.slice(0, 2)); };
      const find = q => { search.value = q; search.dispatchEvent(new Event('input')); const out = { ids: ${ROWS}.map(x => x.dataset.receipt.slice(0, 2)).sort(), count: document.getElementById('reportWithdrawalCount').textContent }; return out; };
      const collator = new Intl.Collator('ko'), [s0, s1] = sites.map(s => s.name);
      return { newest: order('newest'), oldest: order('oldest'), species: order('species'), site: order('site'), options: [...sort.options].map(o => o.textContent),
        bySpecies: find('까치'), bySite: find(s1), byId: find('d1000000'), byMonth: find('2026-11'), none: find('없는 종'), siteOrder: collator.compare(s0, s1) };
    })()`);
    assert.deepEqual(r.options, ['관찰일 최신순', '관찰일 오래된 순', '종명 가나다순', '장소 가나다순']);
    // 같은 날짜(11-02)는 종명 → 장소 → 접수번호 순서. 정보 없는 항목은 항상 맨 뒤.
    const sameDay = r.siteOrder < 0 ? ['a1', 'c1', 'b1'] : ['c1', 'a1', 'b1'];
    assert.deepEqual(r.newest, ['e1', ...sameDay, 'd1', 'f1']);
    assert.deepEqual(r.oldest, ['d1', ...sameDay, 'e1', 'f1']);
    assert.deepEqual(r.species, ['e1', ...sameDay.filter(x => x !== 'b1'), 'd1', 'b1', 'f1']);
    const [first, second] = r.siteOrder < 0 ? [['e1', 'a1'], ['c1', 'b1']] : [['c1', 'b1'], ['e1', 'a1']];
    assert.deepEqual(r.site, [...first, ...second, 'd1', 'f1'], '장소순: 장소 → 최신 날짜 → 종명, 장소 없는 항목은 뒤');
    assert.deepEqual(r.bySpecies.ids, ['a1', 'c1', 'e1']);
    assert.equal(r.bySpecies.count, '전체 6건 · 검색 결과 3건');
    assert.deepEqual(r.bySite.ids, ['b1', 'c1']);
    assert.deepEqual(r.byId.ids, ['d1']);
    assert.deepEqual(r.byMonth.ids, ['a1', 'b1', 'c1']);
    assert.deepEqual(r.none.ids, []);
    assert.equal(r.none.count, '전체 6건 · 검색 결과 0건');
  } finally { await page.close(); }
});

test('목록 맨 아래 항목을 철회해도 결과가 그 행 자리에 보이고, 요청은 그 행의 코드 하나만 보낸다', async () => {
  for (const vp of [{ width: 1366, height: 768 }, { width: 390, height: 844, mobile: true }]) {
    const page = await browser.open(vp);
    try {
      await page.evaluate(CLEAR + SEED(60, '71000000'));
      const r = await page.evaluate(`(async () => {
        openReportWithdrawal();
        const list = document.getElementById('reportWithdrawalList'); list.scrollTop = list.scrollHeight;
        const last = ${ROWS}.at(-1), id = last.dataset.receipt, code = reportWithdrawalReceipts.get(id).code;
        last.querySelector('button.withdrawalWithdraw').click();
        await new Promise(r => { const t = setInterval(() => { if (!reportWithdrawalBusy) { clearInterval(t); r(); } }, 10); });
        await new Promise(r => requestAnimationFrame(r));
        const row = list.querySelector('[data-receipt="' + id + '"]'), b = row.getBoundingClientRect(), l = list.getBoundingClientRect();
        window.__withdrawStatus = 403;
        const other = ${ROWS}.at(-1), otherId = other.dataset.receipt; other.querySelector('button.withdrawalWithdraw').click();
        await new Promise(r => { const t = setInterval(() => { if (!reportWithdrawalBusy) { clearInterval(t); r(); } }, 10); });
        const failed = list.querySelector('[data-receipt="' + otherId + '"]');
        return { done: row.classList.contains('done'), text: row.textContent, inView: b.top >= l.top - 1 && b.bottom <= l.bottom + 1, again: !!row.querySelector('#reportWithdrawalAgain'),
          request: window.__withdrawRequests[0], code, gone: !BirdmapMyReports.readAll().has(id), size: reportWithdrawalReceipts.size,
          failedText: failed.querySelector('.withdrawalOutcome.failed')?.textContent, failedKept: BirdmapMyReports.readAll().has(otherId), requests: window.__withdrawRequests.length };
      })()`);
      assert.ok(r.done && r.text.includes('제보를 철회했습니다.') && r.inView && r.again, '결과 카드가 같은 자리에 보인다 ' + JSON.stringify(r).slice(0, 300));
      assert.equal(r.request.id + '.' + JSON.parse(r.request.body).withdrawalCode, r.code);
      assert.deepEqual(Object.keys(JSON.parse(r.request.body)), ['withdrawalCode']);
      assert.ok(r.gone && r.size === 59);
      assert.ok(r.failedText?.includes('철회 코드를 확인') && r.failedKept && r.requests === 2, '실패하면 그 행에 이유를 보이고 코드를 남긴다');
    } finally { await page.close(); }
  }
});

test('Web Locks 없는 두 탭이 100건씩 동시에 저장해도 200건이 남고, 다른 탭의 열린 목록에도 반영된다', async () => {
  const a = await browser.open({ width: 1366, height: 768, init: NO_LOCKS }), b = await browser.open({ width: 1366, height: 768, init: NO_LOCKS });
  try {
    await a.evaluate(CLEAR);
    await b.evaluate('openReportWithdrawal()');
    const save = prefix => `(async () => { if (navigator.locks) throw new Error('locks present');
      await Promise.all(Array.from({ length: 100 }, async (_, i) => { const code = '${prefix}-0000-4000-8000-' + String(i).padStart(12, '0') + '.' + 'b'.repeat(64);
        await new Promise(r => setTimeout(r, Math.random() * 5)); await rememberReportWithdrawal(code); await rememberReportWithdrawal(code, { species: '합성 박새', observedOn: '2026-12-01', siteId: null }); })); })()`;
    await Promise.all([a.evaluate(save('72000000')), b.evaluate(save('73000000'))]);
    const counts = await Promise.all([a, b].map(p => p.evaluate(`new Promise(r => setTimeout(() => r({ stored: BirdmapMyReports.readAll().size, listed: reportWithdrawalReceipts.size,
      withMeta: [...BirdmapMyReports.readAll().values()].filter(e => e.species).length, text: document.getElementById('reportWithdrawalCount').textContent }), 500))`)));
    for (const c of counts) assert.ok(c.stored === 200 && c.listed === 200 && c.withMeta === 200, JSON.stringify(c));
    assert.ok(counts[1].text.startsWith('전체 200건'), '열린 목록이 다른 탭의 저장을 반영한다: ' + counts[1].text);
  } finally { await a.close(); await b.close(); }
});

test('손상된 저장값·저장 실패·공용 기기 "저장 안 함"에서도 정상 코드와 새 코드를 잃지 않는다', async () => {
  const page = await browser.open({ width: 390, height: 844, mobile: true });
  try {
    const r = await page.evaluate(`(async () => {
      ${CLEAR}
      ${SEED(5, '74000000')}
      localStorage.setItem('birdmap.reportWithdrawal.broken', '{broken');
      localStorage.setItem('birdmap.myReports.meta.74000000-0000-4000-8000-000000000001', '{broken');
      localStorage.setItem('birdmap.myReports.v1', '{broken');
      const damaged = ['birdmap.reportWithdrawal.broken', 'birdmap.myReports.meta.74000000-0000-4000-8000-000000000001', 'birdmap.myReports.v1'].map(k => localStorage.getItem(k));
      openReportWithdrawal();
      const first = { rows: ${ROWS}.length, count: document.getElementById('reportWithdrawalCount').textContent };
      const fresh = '74000000-0000-4000-8000-000000000099.' + 'c'.repeat(64);
      // 실제 접수 흐름처럼 코드만 먼저 저장하고, 서버 응답 뒤 목록 정보를 더한다.
      const remember = async (code, meta, noStore) => { const first = await rememberReportWithdrawal(code, undefined, noStore); const second = await rememberReportWithdrawal(code, meta, noStore); return first === second ? second : [first, second]; };
      const saved = await remember(fresh, { species: '합성 물총새', observedOn: '2026-12-02', siteId: null });
      // 저장 공간 부족: 새 코드는 메모리에 남고 '저장 안 됨'으로 표시된다.
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function () { throw new DOMException('synthetic quota', 'QuotaExceededError'); };
      const quotaCode = '74000000-0000-4000-8000-000000000098.' + 'd'.repeat(64);
      const quota = await remember(quotaCode, { species: '합성 딱새', observedOn: '2026-12-02', siteId: null });
      Storage.prototype.setItem = setItem;
      // 공용 기기: 저장하지 않기로 고른 코드.
      const memoryCode = '74000000-0000-4000-8000-000000000097.' + 'e'.repeat(64);
      const memory = await remember(memoryCode, { species: '합성 오목눈이', observedOn: '2026-12-02', siteId: null }, true);
      const unsavedRows = ${ROWS}.filter(x => x.querySelector('.withdrawalTag')).map(x => x.dataset.receipt).sort();
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('denied')) } });
      const memoryRow = document.querySelector('[data-receipt="74000000-0000-4000-8000-000000000097"]');
      memoryRow.querySelector('.withdrawalMore').click();
      [...memoryRow.querySelectorAll('button')].find(b => b.textContent === '코드 복사').click();
      await new Promise(r => setTimeout(r, 50));
      return { first, saved, quota, memory, unsavedRows, copyBox: memoryRow.querySelector('.withdrawalCodeBox')?.value === memoryCode,
        storedKeys: Object.keys(localStorage).filter(k => k.includes('000000000097') || k.includes('000000000098')).length,
        storedFresh: BirdmapMyReports.readAll().get(fresh.slice(0, 36)), damagedKept: damaged.every((v, i) => localStorage.getItem(['birdmap.reportWithdrawal.broken', 'birdmap.myReports.meta.74000000-0000-4000-8000-000000000001', 'birdmap.myReports.v1'][i]) === v),
        total: reportWithdrawalReceipts.size };
    })()`);
    assert.equal(r.first.rows, 5, '손상값이 있어도 정상 5건이 보인다');
    assert.ok(r.first.count.includes('읽을 수 없는 저장값 1건'), r.first.count);
    assert.equal(r.saved, true);
    assert.equal(r.storedFresh?.species, '합성 물총새');
    assert.equal(r.quota, false, '저장 실패는 성공으로 알리지 않는다');
    assert.equal(r.memory, 'memory');
    assert.deepEqual(r.unsavedRows, ['74000000-0000-4000-8000-000000000097', '74000000-0000-4000-8000-000000000098']);
    assert.equal(r.storedKeys, 0, '저장 안 함·저장 실패 코드는 브라우저 저장소에 없다');
    assert.ok(r.copyBox, '자동 복사가 안 되면 그 행에 코드를 보여 직접 복사하게 한다');
    assert.ok(r.damagedKept, '손상값을 지우거나 덮어쓰지 않는다');
    assert.equal(r.total, 8);
  } finally { await page.close(); }
});

test('이 기기에서 모두 지우기: 확인한 건수만 지우고 서버로 요청하지 않으며, 다른 탭이 그사이 저장한 코드는 남긴다', async () => {
  const a = await browser.open({ width: 1366, height: 768 }), b = await browser.open({ width: 1366, height: 768 });
  try {
    await a.evaluate(CLEAR + SEED(50, '75000000'));
    const late = Array.from({ length: 20 }, (_, i) => '76000000-0000-4000-8000-' + String(i).padStart(12, '0') + '.' + 'f'.repeat(64));
    const saving = b.evaluate(`(async () => { for (const code of ${JSON.stringify(late)}) { await rememberReportWithdrawal(code); await new Promise(r => setTimeout(r, 3)); } })()`);
    const r = await a.evaluate(`(async () => {
      openReportWithdrawal(); document.getElementById('reportWithdrawalTools').open = true;
      await new Promise(r => setTimeout(r, 10));
      await clearReportWithdrawals();
      return { confirm: window.__confirms.at(-1), message: document.getElementById('reportWithdrawalMessage').textContent, requests: window.__withdrawRequests.length };
    })()`);
    await saving;
    const left = await a.evaluate("[...BirdmapMyReports.readAll().keys()]");
    const confirmed = Number(/제보 (\d+)건/.exec(r.confirm)[1]);
    assert.ok(r.confirm.includes('서버의 제보는 철회되지 않') && r.confirm.includes('되돌릴 수 없'), '삭제 범위와 복구 불가를 안내한다');
    assert.equal(r.requests, 0, '서버 철회 요청을 보내지 않는다');
    assert.ok(left.every(id => id.startsWith('76000000')), '확인한 기존 50건은 모두 지웠다');
    assert.equal(left.length + (confirmed - 50), 20, `확인 뒤 저장된 코드는 남는다(확인 ${confirmed}건, 남음 ${left.length}건)`);
    assert.equal(await a.evaluate("Object.keys(localStorage).filter(k => k.startsWith('birdmap.myReports.meta.75000000')).length"), 0, '지운 제보의 목록 정보도 남지 않는다');
  } finally { await a.close(); await b.close(); }
});

test('보호종·위치 가림·비공개 제보는 인근 탐조지를 저장하지 않고, 이전 화면(main)도 새로 저장한 코드를 읽는다', async () => {
  const page = await browser.open({ width: 1366, height: 768 });
  try {
    const r = await page.evaluate(`(() => {
      const site = siteData.find(s => Number(s.id) > 0), at = { lat: Number(site.lat), lon: Number(site.lon) };
      const meta = (payload, visibility) => reportWithdrawalMetadata({ species: '합성', observedOn: '2026-12-01', ...at, ...payload }, { publicVisibility: visibility });
      return { site: Number(site.id), open: meta({}, 'public_unverified').siteId, hidden: meta({ hideLocation: true }, 'public_unverified').siteId,
        withheld: meta({}, 'withheld').siteId, missing: meta({}, undefined).siteId, fields: Object.keys(meta({}, 'public_unverified')).sort().join() };
    })()`);
    assert.equal(r.open, r.site, '자동 공개된 일반 제보만 인근 탐조지를 붙인다');
    assert.deepEqual([r.hidden, r.withheld, r.missing], [null, null, null]);
    assert.equal(r.fields, 'observedOn,siteId,species', '좌표는 목록 정보에 들어가지 않는다');
    const rollback = await page.evaluate(`(async () => {
      ${CLEAR}
      const code = '77000000-0000-4000-8000-000000000001.' + 'a'.repeat(64);
      await rememberReportWithdrawal(code, undefined); await rememberReportWithdrawal(code, { species: '합성', observedOn: '2026-12-01', siteId: null });
      const saved = []; // main(4dbd473) loadReportWithdrawalReceipts와 같은 규칙
      for (let i = 0; i < localStorage.length; i++) { const key = localStorage.key(i); if (!key || !key.startsWith('birdmap.reportWithdrawal.')) continue;
        const value = localStorage.getItem(key); if (/^[0-9a-f-]{36}\\.[0-9a-f]{64}$/.test(value) && key === 'birdmap.reportWithdrawal.' + value.slice(0, 36)) saved.push(value); }
      return { saved, code };
    })()`);
    assert.deepEqual(rollback.saved, [rollback.code]);
  } finally { await page.close(); }
});

test('백업은 암호화할 때 쓴 UTF-8 파일만 연다(UTF-16으로 다시 저장한 파일은 Chrome에서도 거부)', async () => {
  const page = await browser.open({ width: 1366, height: 768 });
  try {
    const r = await page.evaluate(`(async () => {
      const entries = [{ code: '75000000-0000-4000-8000-000000000001.' + 'a'.repeat(64), species: '합성 박새', observedOn: '2026-12-01', siteId: null }];
      const text = await BirdmapMyReports.encrypt(entries, 'synthetic utf16 check 2026');
      const u16 = new Uint8Array(2 + text.length * 2); u16[0] = 0xff; u16[1] = 0xfe;
      for (let i = 0; i < text.length; i++) { u16[2 + 2 * i] = text.charCodeAt(i) & 255; u16[3 + 2 * i] = text.charCodeAt(i) >> 8; }
      const open = async bytes => { try { return (await BirdmapMyReports.decrypt(new File([bytes], 'x.birdmap'), 'synthetic utf16 check 2026')).length; } catch { return 'rejected'; } };
      return { utf8: await open(new TextEncoder().encode(text)), utf16: await open(u16) };
    })()`);
    assert.deepEqual(r, { utf8: 1, utf16: 'rejected' });
  } finally { await page.close(); }
});
