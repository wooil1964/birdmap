/* 자동 공개 제보 화면 연결(실제 Chrome, 현재 index.html): 붉은 출현 마커, 최근 출현 제보 목록 통합(관찰일 순·15건 제한),
 * 클릭 이동·팝업, 제보자 이름 비노출, 관리자 공개 중지 뒤 제거, 승인 전환 시 중복 없음. PC(1366)와 모바일(375, touch).
 * Run: PLAYWRIGHT_MODULE=... CHROME_PATH=... POPUP_DEPENDENCY_CACHE=... node docs/pending-ui/browser.cjs
 * 합성 공개 API(기존 publication 고정물)만 쓰고, 외부 요청은 계속하지 않는다. */
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const assert = require('node:assert/strict'), { createHash } = require('node:crypto');
const pw = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const SITE_COUNT = require('../site-data-guard/guard.cjs').expected().siteData.length;
const ROOT = path.resolve(path.join(__dirname, '../..'));
const OUT = path.resolve(process.env.PENDING_UI_OUTPUT || path.join(ROOT, '.ci-results/pending-ui'));
const SHOTS = process.env.PENDING_UI_SHOTS && path.resolve(process.env.PENDING_UI_SHOTS);
const CACHE = process.env.POPUP_DEPENDENCY_CACHE;
assert.ok(CACHE && fs.statSync(CACHE).isDirectory(), 'POPUP_DEPENDENCY_CACHE must name an existing URL-hash cache');
fs.mkdirSync(OUT, { recursive: true }); if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const harness = fs.readFileSync(path.join(ROOT, 'docs/p1-publication-final-audit/browser/publication_chrome_final_r4.mjs'), 'utf8');
const hook = harness.match(/function hook\(\)\{[\s\S]*?\r?\n\}\r?\n\r?\nclass CDP/);
assert.ok(hook, 'existing publication fixture is available');
const fixture = hook[0].replace(/\r?\n\r?\nclass CDP$/, '');
const checks = [], errors = [];
const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const CDN = new Set(['cdn.jsdelivr.net', 'code.jquery.com', 'cdnjs.cloudflare.com', 'netdna.bootstrapcdn.com']);
const mime = p => ({ '.html': 'text/html;charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' })[path.extname(p)] || 'application/octet-stream';
const server = http.createServer((req, res) => {
  try {
    const u = new URL(req.url, 'http://local'), file = path.resolve(ROOT, '.' + (u.pathname === '/' ? '/index.html' : decodeURIComponent(u.pathname)));
    if (req.method !== 'GET' || !file.startsWith(ROOT + path.sep)) throw Error('blocked');
    res.writeHead(200, { 'Content-Type': mime(file), 'Cache-Control': 'no-store' }); res.end(fs.readFileSync(file));
  } catch { res.writeHead(404); res.end(); }
});
function check(value, name, evidence) { assert.ok(value, name + (evidence ? ': ' + JSON.stringify(evidence) : '')); checks.push({ name, ...(evidence ? { evidence } : {}) }); }

// 승인 3건(관찰일 2·5·9일 전)과 자동 공개 16건(0·1·3·4·6·7·8·10~18일 전). 합쳐서 최근 60일 안 19건 → 목록은 상위 15건.
function seed() {
  const day = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  window.__day = day;
  const approvedDays = [2, 5, 9], pendingDays = [0, 1, 3, 4, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18];
  __mock.approved = approvedDays.map(n => __mock.spot({ id: 'approved-' + n, lat: 34.5 + n * 0.1, lon: 126.5 + n * 0.1, species: ['흰꼬리수리'], history: [{ id: 'h' + n, species: ['흰꼬리수리'], date: day(n), reporter: '공개이름' + n }] }));
  __mock.pendingSpots = pendingDays.map(n => Object.assign({ id: 'auto-' + n, verified: false, lat: 35.2 + n * 0.05, lon: 127.2 + n * 0.05, species: ['노랑부리저어새'], date: day(n) },
    n === 0 || n === 4 ? { reporter: '동의이름' + n } : {},
    n === 1 ? { locationHidden: true, approximate: true } : {}));
  // (동의한 이름은 서버가 reporter 로 실어 보낸다. 나머지는 필드 자체가 없다.)
  // 서버가 verified:false 로 표시하지 않은 대기 자료(과거 정책·잘못 온 응답)는 지도에도 목록에도 들어가면 안 된다.
  // 전체 제보 검색(보관함) 응답: 승인 제보 이력을 공개 계약에 맞게 돌려준다(승인 건 클릭 때 위치 카드가 이 응답으로 확인한다).
  const fixtureFetch = window.fetch;
  window.fetch = (input, options) => {
    const u = new URL(String(input), location.href);
    if (u.hostname.endsWith('workers.dev') && u.pathname === '/reports/capabilities') {
      return Promise.resolve(Response.json({ok:true,quickReport:{nonBreedingConfirmation:true,ownerWithdrawal:true}}));
    }
    if (u.hostname.endsWith('workers.dev') && u.pathname.endsWith('/withdraw')) {
      const id = u.pathname.split('/')[2];
      if (options?.method !== 'POST' || u.search || options.cache !== 'no-store') throw Error('Invalid withdrawal request');
      if (JSON.parse(options.body).withdrawalCode !== (window.__expectedWithdrawalCode || 'a'.repeat(64))) {
        return Promise.resolve(Response.json({ok:false,error:{code:'REPORT_OWNERSHIP_REQUIRED',message:'접수 번호와 철회 코드를 확인해 주세요.'}},{status:403}));
      }
      window.__withdrawals = (window.__withdrawals || 0) + 1;
      __mock.approved = __mock.approved.filter(spot => spot.id !== id);
      __mock.revision = String(BigInt(__mock.revision) + 1n);
      return Promise.resolve(Response.json({ok: true, id, status: 'withdrawn', publicVisibility: 'not_published'}));
    }
    if (u.hostname.endsWith('workers.dev') && u.pathname === '/reports/search') {
      return Promise.resolve(new Response(JSON.stringify({ ok: true, serverTime: new Date().toISOString(), offset: Number(u.searchParams.get('offset') || 0), limit: 20, total: __mock.approved.length, hasMore: false, reports: Number(u.searchParams.get('offset') || 0) ? [] : __mock.approved.map(sp => Object.assign({}, sp.history[0], { locationHidden: false, target: { kind: 'spot', spotId: sp.id } })),
        publication: { contract: 'publication-v1', epoch: __mock.epoch, revision: __mock.revision, projection: 'nonbreeding-location-v2-autopublic-v1', nonce: u.searchParams.get('nonce') } }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }));
    }
    return fixtureFetch(input, options);
  };
  __mock.pendingSpots.push({ id: 'not-allowed', lat: 36.9, lon: 128.9, species: ['직박구리'], date: day(0) });
}

async function openPage(browser, origin, width, height, touch) {
  const label = width + 'x' + height;
  const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch, deviceScaleFactor: touch ? 2 : 1 });
  page.on('pageerror', error => errors.push(label + ': ' + error.message));
  await page.addInitScript({ content: 'window.__nativeConfirm = window.confirm.bind(window);(' + fixture + ')();(' + seed.toString() + ')();' });
  await page.route('**/*', async route => {
    const request = route.request(), u = new URL(request.url());
    if (request.method() !== 'GET') return route.abort();
    if (u.origin === origin) return route.continue();
    if (u.pathname.startsWith('/tiles/') || /(^|\.)tile\.openstreetmap\.org$/.test(u.hostname)) return route.fulfill({ status: 200, contentType: 'image/png', body: tile });
    if (CDN.has(u.hostname)) {
      const file = path.join(CACHE, createHash('sha256').update(u.href).digest('hex'));
      if (fs.existsSync(file)) return route.fulfill({ status: 200, contentType: mime(u.pathname), body: fs.readFileSync(file) });
    }
    return route.abort();
  });
  // 접속 안내(assets/birdmap-entry.js)는 이 시험 범위 밖: 같은 탭에서 이미 본 것으로 두고 주소는 그대로 연다(전용 시험: test_birdmap_entry_browser.mjs).
  await page.addInitScript({ content: "try{sessionStorage.setItem('birdmap.cafeIntroSeen','1')}catch(e){}" });
  await page.goto(origin, { waitUntil: 'load' });
  await page.waitForFunction(count => window.L && Object.keys(markerRegistry).length === count && publicationAllowed()
    && Object.keys(reportPendingLayers).length === 16 && recentReportEntries().filter(e => e.kind === 'pending').length === 16
    && document.querySelectorAll('#recentReportsList .recentReportItem').length === 15 && document.querySelectorAll('#recentReportsList .recentReportSpecies').length === 15, SITE_COUNT, { timeout: 30000 });
  return { page, label };
}
// 모바일 팝업은 화면 아래를 덮으므로 다음 줄을 누르기 전에 사용자가 하듯 팝업을 닫는다.
const press = async (page, selector, touch) => {
  await page.evaluate(() => map_7010a44f6ac2025090f0fe07508ed485.closePopup());
  await page.waitForTimeout(200);
  return touch ? page.tap(selector, { timeout: 8000 }) : page.click(selector, { timeout: 8000 });
};
const items = page => page.evaluate(() => [...document.querySelectorAll('#recentReportsList .recentReportItem')].map(n => ({
  species: n.querySelector('.recentReportSpecies').textContent, meta: (n.querySelector('.recentReportMeta') || {}).textContent || '',
  date: (n.querySelector('.recentReportMeta') && n.querySelector('.recentReportMeta').lastChild || {}).textContent || '' })));
const popupState = page => page.evaluate(() => {
  const m = map_7010a44f6ac2025090f0fe07508ed485, p = m._popup, c = m.getCenter(), src = p && p._source;
  const find = o => Object.keys(o).find(k => o[k] === src);
  return { open: !!p && m.hasLayer(p), pending: src ? find(reportPendingLayers) : null, approved: src ? find(reportSpotLayers) : null,
    center: [c.lat, c.lng], text: p && p.getContent ? String(p.getContent()).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 160) : '' };
});
// recentReportDateText 와 같은 형식(올해면 M/D, 아니면 YYYY. M. D.)
const dateText = (page, n) => page.evaluate(n => { const d = new Date(__day(n) + 'T00:00:00Z'), y = Number(kstDateText().slice(0, 4));
  return d.getUTCFullYear() === y ? (d.getUTCMonth() + 1) + '/' + d.getUTCDate() : d.getUTCFullYear() + '. ' + (d.getUTCMonth() + 1) + '. ' + d.getUTCDate() + '.'; }, n);
const openPopupOf = (page, id) => page.waitForFunction(id => { const m = map_7010a44f6ac2025090f0fe07508ed485, p = m._popup; return p && m.hasLayer(p) && (p._source === reportPendingLayers[id] || p._source === reportSpotLayers[id]); }, id, { timeout: 8000 });

async function scenario(page, label, touch) {
  // 모바일은 최근 제보 시트가 접힌 채 시작하므로 사용자가 하듯 먼저 펼친다.
  if (touch && (await page.getAttribute('#recentReportsBox .birdmap-sheet-actions button:first-child', 'aria-expanded')) !== 'true') {
    await page.tap('#recentReportsBox .birdmap-sheet-actions button:first-child');
    await page.waitForFunction(() => document.querySelector('#recentReportsBox .birdmap-sheet-actions button:first-child').getAttribute('aria-expanded') === 'true');
    await page.waitForTimeout(400);
  }
  // 1) 마커: 자동 공개 점이 승인 점과 같은 붉은 출현 점 스타일이다(황색 아님).
  const style = await page.evaluate(() => { const o = l => ({ color: l.options.color, fill: l.options.fillColor, op: l.options.fillOpacity, r: l.options.radius, kind: l.options.birdmapMarkerKind });
    return { approved: o(reportSpotLayers['approved-2']), pending: o(reportPendingLayers['auto-0']) }; });
  check(style.pending.color === '#d32f2f' && style.pending.fill === '#d32f2f' && JSON.stringify(style.pending) === JSON.stringify(style.approved) && style.pending.kind === 'report', label + ' 자동 공개 마커 = 승인 마커와 같은 붉은 스타일', style);
  check(await page.evaluate(() => !reportPendingLayers['not-allowed'] && Object.keys(reportPendingLayers).length === 16), label + ' verified:false 가 아닌 자료는 그리지 않는다');
  // 2) 최근 목록: 승인 + 자동 공개, 관찰일 최신순, 15건.
  const list = await items(page);
  const expectedDates = []; for (let n = 0; n <= 14; n++) expectedDates.push(await dateText(page, n));
  const gotDates = list.map(i => i.date);
  check(list.length === 15 && JSON.stringify(gotDates) === JSON.stringify(expectedDates), label + ' 최근 목록: 승인+자동 공개 합쳐 관찰일 최신순 15건', { gotDates, expectedDates, list: list.map(i => i.species + '|' + i.meta), html: null });
  const speciesCounts = list.reduce((a, i) => (a[i.species] = (a[i.species] || 0) + 1, a), {});
  check(speciesCounts['흰꼬리수리'] === 3 && speciesCounts['노랑부리저어새'] === 12 && !list.some(i => i.species.includes('직박구리')), label + ' 승인 3건·자동 공개 12건, 허용되지 않은 자료는 제외', speciesCounts);
  check((await page.evaluate(() => document.getElementById('recentReportsCount').textContent)) === '15건', label + ' 건수 표시 15건');
  const text = await page.evaluate(() => document.body.innerText + [...document.querySelectorAll('.leaflet-tooltip')].map(n => n.textContent).join());
  const names = list.filter(i => /동의이름/.test(i.meta)).map(i => i.meta.replace(/\d+\/\d+$/, ''));
  check(list[0].meta.includes('동의이름0') && list.filter(i => /동의이름/.test(i.meta)).length === 2 && !/익명 제보.*동의이름|동의이름.*익명 제보/.test(list[0].meta), label + ' 공개에 동의한 이름만 표시(응답에 이름이 없는 자동 공개 줄은 이름 없음)', names);
  check(await page.evaluate(() => [...document.querySelectorAll('#recentReportsList .recentReportItem')].filter(n => !/동의이름|공개이름/.test(n.textContent)).every(n => !/탐조|이름/.test(n.querySelector('.recentReportMeta').textContent))), label + ' 이름이 없는 줄에는 이름 문구가 없다');
  // 3) 클릭 이동(종명 글자를 누르면 기존처럼 종 검색이 열리므로 행의 날짜·이름 줄을 누른다): 가장 최근 자동 공개 건(첫 줄).
  await press(page, '#recentReportsList .recentReportItem:nth-child(1 of .recentReportItem) .recentReportMeta', touch);
  await openPopupOf(page, 'auto-0');
  let st = await popupState(page);
  check(st.open && st.pending === 'auto-0' && Math.abs(st.center[0] - 35.2) < 0.01 && Math.abs(st.center[1] - 127.2) < 0.01, label + ' 목록 클릭 → 해당 자동 공개 마커로 이동하고 팝업 열림', st);
  check(/노랑부리저어새/.test(st.text) && /관찰일/.test(st.text) && !/미검증|관리자 확인|자동 공개/.test(st.text), label + ' 팝업: 출현종·관찰일만, 미검증·관리자 확인 전 문구 없음', st.text);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, label + '-pending-open.png') });
  // 위치 가림 건(2번째 줄): 공개된 대략점으로 이동한다.
  await press(page, '#recentReportsList .recentReportItem:nth-child(2 of .recentReportItem) .recentReportMeta', touch);
  await openPopupOf(page, 'auto-1');
  st = await popupState(page);
  check(st.pending === 'auto-1' && Math.abs(st.center[0] - 35.25) < 0.01 && /대략/.test(st.text), label + ' 위치 가림 건은 공개된 대략 위치로 이동', st);
  // 승인 건(3번째 줄)은 기존 동작(공개 제보 위치 카드)을 그대로 쓴다: 지도가 그 제보 위치로 이동한다.
  await press(page, '#recentReportsList .recentReportItem:nth-child(3 of .recentReportItem) .recentReportMeta', touch);
  await page.waitForFunction(() => { const c = map_7010a44f6ac2025090f0fe07508ed485.getCenter(); return Math.abs(c.lat - 34.7) < 0.5 && Math.abs(c.lng - 126.7) < 0.5; }, null, { timeout: 8000 });
  check(true, label + ' 승인 건 클릭은 기존처럼 동작(해당 위치로 이동)');
  // 3-1) 툴팁에도 상태 문구(미검증·관리자 확인 전)가 없다.
  const tip = await page.evaluate(() => { const l = reportPendingLayers['auto-0']; return String(l.getTooltip().getContent()); });
  check(/노랑부리저어새/.test(tip) && !/미검증|관리자 확인|승인 대기/.test(tip), label + ' 툴팁: 출현종만, 상태 문구 없음', tip);
  // 3-2) 새로고침·응답 순서: 승인/자동 공개 응답의 순서와 도착 순서를 바꿔 여러 번 새로고침해도 목록은 같고 중복·누락이 없다.
  const snapshot = () => page.evaluate(() => ({
    rows: [...document.querySelectorAll('#recentReportsList .recentReportItem')].map(n => n.querySelector('.recentReportSpecies').textContent + '|' + n.querySelector('.recentReportMeta').lastChild.textContent),
    layers: Object.keys(reportPendingLayers).sort().join(), approvedLayers: Object.keys(reportSpotLayers).sort().join(), ids: recentReportEntries().map(e => e.kind + ':' + e.spotId) }));
  const base = await snapshot();
  for (let i = 0; i < 6; i++) {
    await page.evaluate(async i => {
      if (i % 2 === 0) { __mock.pendingSpots.reverse(); __mock.approved.reverse(); }
      else { __mock.pendingSpots.sort((a, b) => (a.id.length - b.id.length) || (a.id < b.id ? 1 : -1)); __mock.approved.sort((a, b) => (a.id < b.id ? 1 : -1)); }
      __mock.revision = String(BigInt(__mock.revision) + 1n);
      if (i % 3 === 0) { await loadPendingReports(); await loadApprovedReports(); } else { await loadApprovedReports(); await loadPendingReports(); }
      await publicationRecheck();
    }, i);
    const snap = await snapshot();
    check(JSON.stringify(snap) === JSON.stringify(base) && new Set(snap.ids).size === snap.ids.length && snap.rows.length === 15, label + ' 새로고침 ' + (i + 1) + '회(응답 순서·도착 순서 변경): 목록·마커 동일, 누락·중복 없음', { rows: snap.rows.length, ids: snap.ids.length });
  }
  // 3-3) 주기적 새로고침(대기 시간 포함)에도 같다.
  await page.waitForTimeout(1200);
  check(JSON.stringify(await snapshot()) === JSON.stringify(base), label + ' 시간이 지난 뒤에도 같은 목록');
  // 3-4) 14일 유효기간 만료(서버가 응답에서 뺌): 목록·마커에서 제거되고 열린 팝업도 닫힌다.
  await press(page, '#recentReportsList .recentReportItem:nth-child(5 of .recentReportItem) .recentReportMeta', touch);
  await openPopupOf(page, 'auto-4');
  await page.evaluate(async () => { __mock.pendingSpots = __mock.pendingSpots.filter(x => x.id !== 'auto-4'); __mock.revision = String(BigInt(__mock.revision) + 1n); await loadApprovedReports(); await loadPendingReports(); });
  const expired = await page.evaluate(() => ({ layer: !!reportPendingLayers['auto-4'], entries: recentReportEntries().filter(e => e.spotId === 'auto-4').length, popup: !!(map_7010a44f6ac2025090f0fe07508ed485._popup && map_7010a44f6ac2025090f0fe07508ed485.hasLayer(map_7010a44f6ac2025090f0fe07508ed485._popup)), items: document.querySelectorAll('#recentReportsList .recentReportItem').length }));
  check(!expired.layer && expired.entries === 0 && !expired.popup && expired.items === 15, label + ' 유효기간 만료 → 마커·팝업·목록에서 제거(다음 건이 채움)', expired);
  // 4) 관리자 공개 중지: 대기 목록에서 빠지면 마커·목록에서 사라지고 열린 팝업도 닫힌다.
  await press(page, '#recentReportsList .recentReportItem:nth-child(1 of .recentReportItem) .recentReportMeta', touch);
  await openPopupOf(page, 'auto-0');
  await page.evaluate(async () => { __mock.pendingSpots = __mock.pendingSpots.filter(s => s.id !== 'auto-0'); __mock.revision = String(BigInt(__mock.revision) + 1n); await loadApprovedReports(); await loadPendingReports(); });
  const after = await page.evaluate(() => ({ layer: !!reportPendingLayers['auto-0'], popup: !!(map_7010a44f6ac2025090f0fe07508ed485._popup && map_7010a44f6ac2025090f0fe07508ed485.hasLayer(map_7010a44f6ac2025090f0fe07508ed485._popup)),
    count: document.querySelectorAll('#recentReportsList .recentReportItem').length, pendingLayers: Object.keys(reportPendingLayers).length, entries: recentReportEntries().filter(e => e.spotId === 'auto-0').length }));
  check(!after.layer && !after.popup && after.count === 15 && after.pendingLayers === 14 && after.entries === 0, label + ' 공개 중지 → 마커·팝업·목록에서 제거(다음 건이 목록을 채움)', after);
  // 5) 승인으로 전환되면 같은 제보가 목록에 두 번 나오지 않는다(붉은 승인 점 하나만).
  await page.evaluate(async () => {
    __mock.approved = __mock.approved.concat([__mock.spot({ id: 'auto-3', lat: 35.35, lon: 127.35, species: ['노랑부리저어새'], history: [{ id: 'h-auto-3', species: ['노랑부리저어새'], date: __day(3), reporter: '' }] })]);
    __mock.revision = String(BigInt(__mock.revision) + 1n); await loadApprovedReports(); await loadPendingReports();
  });
  const promoted = await page.evaluate(() => ({ pendingLayer: !!reportPendingLayers['auto-3'], approvedLayer: !!reportSpotLayers['auto-3'],
    entries: recentReportEntries().filter(e => e.spotId === 'auto-3').length, total: document.querySelectorAll('#recentReportsList .recentReportItem').length }));
  check(!promoted.pendingLayer && promoted.approvedLayer && promoted.entries === 1 && promoted.total === 15, label + ' 승인 전환 시 중복 없이 한 건만', promoted);
  // 6) 자동 공개가 모두 내려가면 승인 건만 남는다.
  await page.evaluate(async () => { __mock.pendingSpots = []; __mock.revision = String(BigInt(__mock.revision) + 1n); await loadApprovedReports(); await loadPendingReports(); });
  const rest = await page.evaluate(() => ({ pending: Object.keys(reportPendingLayers).length, items: document.querySelectorAll('#recentReportsList .recentReportItem').length }));
  check(rest.pending === 0 && rest.items === 4, label + ' 자동 공개가 모두 내려가면 승인 건만 남는다', rest);
  // 7) 빈 목록 안내: '승인된'이 아니라 '출현 제보'로 안내한다(자동 공개 제보도 목록에 들어가므로).
  const empty = await page.evaluate(async () => {
    __mock.approved = []; __mock.pendingSpots = []; __mock.revision = String(BigInt(__mock.revision) + 1n); await loadApprovedReports(); await loadPendingReports();
    const none = document.getElementById('recentReportsList').textContent.trim();
    __mock.approved = [__mock.spot({ id: 'old-1', lat: 34.9, lon: 126.9, species: ['흰꼬리수리'], history: [{ id: 'old-h', species: ['흰꼬리수리'], date: '2020-01-02', reporter: '' }] })];
    __mock.revision = String(BigInt(__mock.revision) + 1n); await loadApprovedReports(); await loadPendingReports();
    return { none, old: document.getElementById('recentReportsList').textContent.trim() };
  });
  check(empty.none === '최근 출현 제보가 없습니다.' && empty.old === '최근 ' + 60 + '일간 출현 제보가 없습니다.' && !/승인된/.test(empty.none + empty.old), label + ' 빈 목록 안내 문구', empty);
  // 8) 제보 입력창 안내: 번식 관련 제보는 접수할 수 없음을 알리고 관리자 검토 대기로 설명하지 않는다.
  const hint = await page.evaluate(() => document.querySelector('.reportHint').textContent.trim());
  check(hint === '제보하신 내용은 접수 즉시 지도에 표시될 수 있습니다. 확인이 필요한 제보는 관리자 검토 후 공개됩니다. 둥지·번식 관련 제보는 접수할 수 없습니다.', label + ' 제보 입력창 안내 문구', hint);
  const id = '10000000-0000-4000-8000-000000000100';
  await page.evaluate(async id => {
    localStorage.setItem(BirdmapMyReports.legacyPrefix+id,id+'.'+'a'.repeat(64));
    loadReportWithdrawalReceipts();
    __mock.approved = [__mock.spot({id, history: [{id,species:['까치'],date:__day(1)}]}),
      __mock.spot({id:'preserved', history: [{id:'preserved',species:['박새'],date:__day(2)}]})];
    __mock.revision = String(BigInt(__mock.revision) + 1n);
    await publicationRecheck();
  }, id);
  await page.evaluate(() => { window.confirm = window.__nativeConfirm; });
  await press(page, '#reportWithdrawalOpen', touch);
  const withdraw = page.locator('#reportWithdrawalList').getByRole('button', {name:'철회', exact:true});
  check((await page.locator('#reportWithdrawalList').textContent()).includes(id), label + ' 기존 저장 항목은 접수번호로 표시');
  page.once('dialog', dialog => dialog.dismiss());
  await withdraw.click();
  check(await page.evaluate(() => !window.__withdrawals), label + ' 확인 취소 시 철회 요청을 보내지 않는다');
  page.once('dialog', dialog => dialog.accept());
  await withdraw.click();
  await page.waitForFunction(id => document.getElementById('reportWithdrawalMessage').textContent==='제보를 철회했습니다.' &&
    publicationAllowed() && reportSpotLayers.preserved && !reportSpotLayers[id], id);
  check(await page.evaluate(() => window.__withdrawals===1 && !reportWithdrawalReceipts.size), label + ' 확인 후 철회한 제보만 지도와 내 접수 목록에서 사라진다');
}

async function crossDeviceWithdrawal(browser, origin) {
  const id = '10000000-0000-4000-8000-000000000101';
  const {page:desktop} = await openPage(browser, origin, 1366, 800, false);
  const {page:phone} = await openPage(browser, origin, 375, 812, true);
  try {
    const code = await desktop.evaluate(async id => {
      const code = id+'.'+publicationNonce()+publicationNonce();
      await rememberReportWithdrawal(code);
      return code;
    }, id);
    check(await phone.evaluate(() => !reportWithdrawalReceipts.size), '새 기기는 다른 브라우저의 철회 코드를 가져오지 않는다');
    await phone.evaluate(async ([id, code]) => {
      window.__expectedWithdrawalCode = code.split('.')[1];
      window.confirm = window.__nativeConfirm;
      __mock.approved.push(__mock.spot({id,history:[{id,species:['까치'],date:__day(1)}]}));
      __mock.revision = String(BigInt(__mock.revision) + 1n);
      await publicationRecheck();
    }, [id, code]);
    // 철회 대상 지점이 지도에 그려진 뒤에 시험한다(느린 러너에서 앞선 갱신이 늦게 끝나는 경우).
    await phone.waitForFunction(id => !!reportSpotLayers[id], id, {timeout: 15000});
    await phone.tap('#reportWithdrawalOpen');
    check((await phone.locator('#reportWithdrawalHelp').textContent()).includes('카페 쪽지로 관리자에게 비공개로 철회를 요청'), '분실 안내에 관리자 비공개 요청 경로가 있다');
    await phone.tap('#reportWithdrawalTools summary');
    await phone.locator('#reportWithdrawalCode').fill(id+'.'+'0'.repeat(64));
    phone.once('dialog', dialog => dialog.accept());
    await phone.tap('#reportWithdrawalSubmit');
    await phone.waitForFunction(() => document.getElementById('reportWithdrawalMessage').textContent.includes('철회 코드를 확인'));
    const wrong = await phone.evaluate(id => ({layer: !!reportSpotLayers[id], withdrawals: window.__withdrawals || 0}), id);
    check(wrong.layer && !wrong.withdrawals, '새 기기에서 잘못 입력한 코드로 제보를 철회할 수 없다', wrong);
    await phone.locator('#reportWithdrawalCode').fill(code);
    phone.once('dialog', dialog => dialog.accept());
    await phone.tap('#reportWithdrawalSubmit');
    await phone.waitForFunction(id => window.__withdrawals===1 && publicationAllowed() && !reportSpotLayers[id],id);
    check(await phone.evaluate(() => !reportWithdrawalReceipts.size && !location.search), '새 기기에서 복사한 코드로 철회하고 브라우저 저장·주소에 코드를 남기지 않는다');
  } finally { await desktop.close(); await phone.close(); }
}

// PR #119 후속(F-1·F-5·사용 편의): 메뉴 찾기, 코드 복사·지우기, 재전송 중 코드 보존, 철회 뒤 다시 제보.
async function withdrawalFollowups(browser, origin, width, height, touch) {
  const {page, label} = await openPage(browser, origin, width, height, touch);
  try {
    const box = await page.locator('#reportWithdrawalOpen').boundingBox();
    check(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height && box.height >= 28,
      label + ' 내 제보 관리 버튼이 첫 화면 안에 보인다', box);
    // F-1: 첫 전송이 거절되면 코드를 지우고, 앞선 전송의 결과를 모르는 재전송이 거절되면 코드를 남긴다.
    const retry = await page.evaluate(async () => {
      const calls = [], answers = [], fixtureFetch = window.fetch;
      window.fetch = (input, options) => {
        const u = new URL(String(input), location.href);
        if (u.hostname.endsWith('workers.dev') && u.pathname === '/reports' && options?.method === 'POST') { calls.push(JSON.parse(options.body)); return answers.shift()(); }
        return fixtureFetch(input, options);
      };
      const refuse = (status, code) => () => Promise.resolve(Response.json({ok:false,error:{code,message:'합성 거절'}},{status}));
      const registeredSite = siteData.find(site => Number(site.id) > 0);
      REPORTS_HIDE_LOCATION_UI_ENABLED = true;
      const send = async (species, hide = false) => {
        document.getElementById('reportSpecies').value = species;
        document.getElementById('reportObservedOn').value = __day(1);
        document.getElementById('reportNonBreedingConfirmed').checked = true;
        document.getElementById('reportHideLocation').checked = hide;
        reportPicked = {lat: registeredSite.lat, lon: registeredSite.lon}; reportTurnstileToken = 'synthetic-' + calls.length;
        submitReport();
        await new Promise(resolve => { const t = setInterval(() => { if (!reportSubmitting) { clearInterval(t); resolve(); } }, 20); });
      };
      const kept = id => BirdmapMyReports.readAll().has(id);
      reportSubmissionAttempt = null; answers.push(refuse(400, 'CAPTCHA_REQUIRED'));
      await send('까치');
      const first = {sent: calls.length, kept: kept(calls[0].request_id)};
      reportSubmissionAttempt = null; answers.push(() => Promise.reject(new TypeError('Failed to fetch')), refuse(429, 'RATE_LIMITED'));
      await send('박새'); await send('박새');
      const [lost, again] = calls.slice(1);
      function accept(visibility) {
        return () => Promise.resolve(Response.json({
          ok:true, id:calls.at(-1).request_id, status:'pending', ownerWithdrawal:true, publicVisibility:visibility
        }, {status:201}));
      }
      answers.push(accept('public_unverified'), accept('withheld'), accept('public_unverified'));
      await send('까치');
      await send('합성 보호종');
      await send('박새',true);
      answers.push(async () => {
        const payload = calls.at(-1);
        await forgetReportWithdrawal(payload.request_id+'.'+payload.withdrawalCode);
        return accept('public_unverified')();
      });
      await send('직박구리');
      window.fetch = fixtureFetch;
      const deletedWhileSending = !BirdmapMyReports.readAll().has(calls.at(-1).request_id);
      const stored = calls.slice(3,6).map(payload => BirdmapMyReports.readAll().get(payload.request_id));
      return {first, sameAttempt: lost.request_id === again.request_id && lost.withdrawalCode === again.withdrawalCode,
        kept: kept(lost.request_id), listed: reportWithdrawalReceipts.get(lost.request_id)?.code === lost.request_id + '.' + lost.withdrawalCode,
        deletedWhileSending,
        storedSpecies: stored.every((entry,index) => entry?.species === calls[index+3].species && entry.observedOn === calls[index+3].observedOn),
        safeLocation: stored[0]?.siteId === Number(registeredSite.id) && stored[1]?.siteId === null && stored[2]?.siteId === null,
        safeFields: stored.every(entry => entry && Object.keys(entry).sort().join(',') === 'code,observedOn,siteId,species')};
    });
    check(retry.first.sent === 1 && !retry.first.kept, label + ' 첫 전송이 거절되면 저장하지 않은 철회 코드를 지운다', retry);
    check(retry.sameAttempt && retry.kept && retry.listed, label + ' 응답을 못 받은 전송 뒤 재전송이 거절돼도 철회 코드를 남긴다', retry);
    check(retry.storedSpecies && retry.safeLocation && retry.safeFields, label + ' 접수 성공 시 목록 정보를 저장하고 비공개·가림 제보의 지점 정보와 정확 좌표는 제외한다', retry);
    check(retry.deletedWhileSending, label + ' 늦게 온 접수 응답이 이미 지운 철회 코드를 되살리지 않는다');
    await page.evaluate(() => Promise.all([...reportWithdrawalReceipts.values()].map(entry => forgetReportWithdrawal(entry.code))));
    // F-5: 코드 복사와 이 기기에서 지우기.
    const id = '10000000-0000-4000-8000-000000000102', code = id + '.' + 'a'.repeat(64);
    await page.evaluate(async code => {
      Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: text => { window.__copied = text; return Promise.resolve(); }}});
      window.confirm = window.__nativeConfirm; await rememberReportWithdrawal(code);
    }, code);
    await press(page, '#reportWithdrawalOpen', touch);
    const row = page.locator('#reportWithdrawalList .withdrawalReceipt');
    if (SHOTS) await page.screenshot({path: path.join(SHOTS, 'withdrawal-dialog-' + label + '.png')});
    // 좁은 화면은 코드 복사·지우기를 '더보기' 안에 접어 둔다.
    if (touch) await row.locator('.withdrawalMore').click();
    await row.getByRole('button', {name: '코드 복사'}).click();
    await page.waitForFunction(() => document.getElementById('reportWithdrawalMessage').textContent.includes('복사했습니다'));
    check(await page.evaluate(code => window.__copied === code, code), label + ' 코드 복사는 접수번호가 포함된 전체 코드를 복사한다');
    const hint = await page.locator('#reportWithdrawalDialog').textContent();
    check(hint.includes('나만 보는 곳에 보관') && hint.includes('공용 기기') && hint.includes('들뫼생태연구회 카페 쪽지'), label + ' 보관·공용 기기·분실 안내가 보인다');
    check(await page.evaluate(() => { const a = document.querySelector('#reportWithdrawalHelp a');
      return !!a && a.href === 'https://cafe.naver.com/withbirds' && a.target === '_blank' && /noopener/.test(a.rel); }), label + ' 분실 안내의 카페 주소가 새 창으로 열린다');
    page.once('dialog', dialog => dialog.dismiss());
    await row.getByRole('button', {name: '이 기기에서 지우기'}).click();
    check(await page.evaluate(id => BirdmapMyReports.readAll().has(id), id), label + ' 지우기를 취소하면 코드를 남긴다');
    page.once('dialog', dialog => dialog.accept());
    await row.getByRole('button', {name: '이 기기에서 지우기'}).click();
    await page.waitForFunction(id => !BirdmapMyReports.readAll().has(id), id);
    check(await page.evaluate(id => !BirdmapMyReports.readAll().has(id) && !reportWithdrawalReceipts.size
      && !document.querySelector('#reportWithdrawalList .withdrawalReceipt'), id), label + ' 이 기기에서 지우면 브라우저 저장소와 목록에서 사라진다');
    // 철회 뒤 올바른 종명·위치로 다시 제보하기.
    check(await page.locator('#reportWithdrawalAgain').isHidden(), label + ' 철회 전에는 다시 제보 버튼이 없다');
    await page.evaluate(async id => {
      __mock.approved.push(__mock.spot({id, history: [{id, species: ['까치'], date: __day(1)}]}));
      __mock.revision = String(BigInt(__mock.revision) + 1n); await publicationRecheck();
    }, id);
    await page.locator('#reportWithdrawalTools summary').click();
    await page.locator('#reportWithdrawalCode').fill(code);
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#reportWithdrawalSubmit').click();
    await page.waitForFunction(() => document.getElementById('reportWithdrawalMessage').textContent === '제보를 철회했습니다.');
    await page.locator('#reportWithdrawalAgain').click();
    check(await page.evaluate(() => !document.getElementById('reportWithdrawalDialog').open && document.body.classList.contains('reportPicking')),
      label + ' 철회 뒤 다시 제보를 누르면 위치 선택부터 새 제보를 시작한다');
    if (SHOTS) await page.screenshot({path: path.join(SHOTS, 'withdrawal-followups-' + label + '.png')});
  } finally { await page.close(); }
}

async function portableMyReports(browser, origin) {
  const {page: desktop} = await openPage(browser, origin, 1366, 800, false);
  const {page: phone} = await openPage(browser, origin, 375, 812, true);
  const id = '10000000-0000-4000-8000-000000000201';
  const legacyId = '10000000-0000-4000-8000-000000000202';
  const existingId = '10000000-0000-4000-8000-000000000203';
  const password = 'birdmap synthetic test passphrase';
  const otherPassword = 'wrong synthetic passphrase';
  const sourceCode = id + '.' + 'a'.repeat(64);
  const legacyCode = legacyId + '.' + 'b'.repeat(64);
  const existingCode = existingId + '.' + 'c'.repeat(64);
  try {
    const siteName = await desktop.evaluate(async ([sourceCode, legacyCode]) => {
      const site = siteData.find(site => Number(site.id) > 0);
      await rememberReportWithdrawal(sourceCode);
      await rememberReportWithdrawal(sourceCode, {species: '합성 박새', observedOn: '2026-11-02', siteId: Number(site.id)});
      const oldId = BirdmapMyReports.idOf(legacyCode);
      localStorage.setItem(BirdmapMyReports.legacyPrefix + oldId, legacyCode);
      return site.name;
    }, [sourceCode, legacyCode]);
    await desktop.locator('#reportWithdrawalOpen').click();
    const rows = page => page.locator('#reportWithdrawalList .withdrawalReceipt');
    check(await rows(desktop).count() === 2, 'PC에서 신규 정보와 기존 접수번호 항목을 함께 표시');
    check((await rows(desktop).first().textContent()).includes(siteName), '등록 탐조지 인근 이름 표시');
    await desktop.locator('#reportWithdrawalSearch').fill(siteName);
    check(await rows(desktop).count() === 1, '탐조지명으로 검색');
    await desktop.locator('#reportWithdrawalSearch').fill('2026-11-02');
    check(await rows(desktop).count() === 1, '관찰일로 검색');
    await desktop.locator('#reportWithdrawalSearch').fill(legacyId);
    check((await rows(desktop).first().textContent()).includes('접수번호로 저장된 제보'), '접수번호로 기존 항목 검색');
    await desktop.locator('#reportWithdrawalSearch').clear();
    await desktop.locator('#reportWithdrawalTools summary').click();
    await desktop.locator('#reportBackupExport').click();
    await desktop.locator('#reportBackupPassword').fill(password);
    await desktop.locator('#reportBackupConfirm').fill(password);
    const incomingDownload = desktop.waitForEvent('download');
    await desktop.locator('#reportBackupSubmit').click();
    const download = await incomingDownload;
    const encrypted = fs.readFileSync(await download.path(), 'utf8');
    const envelope = JSON.parse(encrypted);
    const expectedName = await desktop.evaluate(() => 'birdmap-my-reports-' + kstDateText() + '.birdmap');
    check(download.suggestedFilename() === expectedName && /^birdmap-my-reports-\d{4}-\d{2}-\d{2}\.birdmap$/.test(expectedName) &&
      Object.keys(envelope).sort().join(',') === 'ciphertext,format,iv,salt,version' &&
      ![sourceCode, legacyCode, id, siteName, '합성 박새', '2026-11-02', password].some(value => encrypted.includes(value)),
    '다운로드 파일에는 형식과 암호문만 들어간다');
    const randomized = await desktop.evaluate(async password => {
      const rows = [...BirdmapMyReports.readAll().values()];
      const [a, b] = await Promise.all([BirdmapMyReports.encrypt(rows, password), BirdmapMyReports.encrypt(rows, password)]);
      return JSON.parse(a).salt !== JSON.parse(b).salt && JSON.parse(a).iv !== JSON.parse(b).iv;
    }, password);
    check(randomized, '같은 제보와 암호로 저장해도 솔트와 IV는 매번 다르다');

    await phone.evaluate(async code => {
      await rememberReportWithdrawal(code);
      await rememberReportWithdrawal(code, {species: '합성 참새', observedOn: '2026-10-01', siteId: null});
    }, existingCode);
    await phone.tap('#reportWithdrawalOpen');
    await phone.tap('#reportWithdrawalTools summary');
    await phone.tap('#reportBackupImport');
    const setFile = text => phone.locator('#reportBackupFile').setInputFiles({
      name: 'synthetic.birdmap', mimeType: 'application/json', buffer: Buffer.from(text)
    });
    const submitImport = async secret => {
      await phone.locator('#reportBackupPassword').fill(secret);
      await phone.tap('#reportBackupSubmit');
    };
    // 브라우저에 저장된 제보 키(코드·목록 정보) 전체를 그대로 비교한다.
    const before = () => phone.evaluate(() => JSON.stringify(Object.entries(localStorage)
      .filter(([key]) => key.startsWith(BirdmapMyReports.legacyPrefix) || key.startsWith(BirdmapMyReports.metaPrefix)).sort()));
    const original = await before();
    const waitUnreadable = () => phone.waitForFunction(() => document.getElementById('reportBackupStatus').textContent.includes('열지 못했습니다'));
    await setFile(encrypted);
    await submitImport(otherPassword);
    await waitUnreadable();
    check(await before() === original, '틀린 암호는 원래 저장 목록을 변경하지 않는다');
    await setFile(JSON.stringify({...envelope, ciphertext: (envelope.ciphertext.startsWith('A')?'B':'A')+envelope.ciphertext.slice(1)}));
    await submitImport(password);
    await waitUnreadable();
    check(await before() === original, '인증에 실패한 암호문은 원래 저장 목록을 변경하지 않는다');
    await setFile('{"format":"birdmap-my-reports","version":99}');
    await submitImport(password);
    await waitUnreadable();
    check(await before() === original, '지원하지 않는 형식은 원래 저장 목록을 변경하지 않는다');
    await setFile(encrypted);
    await phone.evaluate(() => {
      const decrypt = BirdmapMyReports.decrypt;
      window.__restoreDecrypt = () => { BirdmapMyReports.decrypt = decrypt; };
      BirdmapMyReports.decrypt = async (...args) => {
        await new Promise(resolve => {window.__resumeBackup = resolve;});
        try {return await decrypt(...args);}
        finally {window.__backupDecrypted = true;}
      };
    });
    await submitImport(password);
    await phone.tap('#reportBackupForm button:has-text("취소")');
    await phone.evaluate(() => window.__resumeBackup());
    await phone.waitForFunction(() => window.__backupDecrypted);
    check(await before() === original && await rows(phone).count() === 1, '복호화 중 취소해도 저장 목록이 유지된다');

    await phone.evaluate(() => window.__restoreDecrypt());
    await phone.tap('#reportBackupImport');
    await setFile(encrypted);
    await phone.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith(BirdmapMyReports.legacyPrefix)) throw new DOMException('synthetic quota', 'QuotaExceededError');
        return original.call(this, key, value);
      };
      window.__restoreStorage = () => { Storage.prototype.setItem = original; };
    });
    await submitImport(password);
    await phone.waitForFunction(() => document.getElementById('reportWithdrawalMessage').textContent.includes('2건은 저장하지 못했습니다'));
    check(await before() === original && await rows(phone).count() === 1 &&
      (await phone.locator('#reportWithdrawalMessage').textContent()).startsWith('백업을 일부만 불러왔습니다.'),
      '저장 실패한 제보는 성공으로 세지 않고 실패 건수를 알리며 기존 목록을 바꾸지 않는다');
    await phone.evaluate(() => window.__restoreStorage());
    await phone.tap('#reportBackupImport');
    await setFile(encrypted);
    await submitImport(password);
    await phone.waitForFunction(() => document.getElementById('reportBackupForm').hidden);
    check(await rows(phone).count() === 3 && (await rows(phone).first().textContent()).includes('합성 박새'),
      '다른 브라우저에서 백업을 열어 기존 제보와 합치고 관찰일 최신순으로 표시');
    await phone.locator('#reportWithdrawalSort').selectOption('oldest');
    check((await rows(phone).first().textContent()).includes('합성 참새'), '모바일 관찰일 오름차순 정렬');
    await phone.locator('#reportWithdrawalSort').selectOption('species');
    check((await rows(phone).first().textContent()).includes('합성 박새'), '모바일 종명 가나다순 정렬');
    const imported = await before();
    await phone.tap('#reportBackupImport');
    await setFile(encrypted);
    await submitImport(password);
    await phone.waitForFunction(() => document.getElementById('reportBackupForm').hidden);
    check(await before() === imported && await rows(phone).count() === 3, '같은 백업을 다시 열어도 중복 저장하지 않는다');
    const conflict = await desktop.evaluate(([existingId,password]) => BirdmapMyReports.encrypt([{
      code: existingId+'.'+'d'.repeat(64), species:'충돌 합성 항목', observedOn:'2026-12-01', siteId:null
    }],password), [existingId,password]);
    await phone.tap('#reportBackupImport');
    await setFile(conflict);
    await submitImport(password);
    await phone.waitForFunction(() => document.getElementById('reportBackupForm').hidden);
    check(await before() === imported && (await phone.locator('#reportWithdrawalMessage').textContent()).includes('기존 코드를 보존'),
      '같은 접수번호로 다른 코드가 들어오면 기존 코드를 유지한다');
    const mobileRow = phone.locator('[data-receipt="'+id+'"]');
    if (SHOTS) await phone.screenshot({path: path.join(SHOTS, 'my-reports-mobile.png')});
    await phone.evaluate(() => {window.confirm = window.__nativeConfirm;});
    phone.once('dialog', dialog => dialog.accept());
    await mobileRow.getByRole('button', {name:'철회',exact:true}).tap();
    await phone.waitForFunction(() => window.__withdrawals === 1 && document.getElementById('reportWithdrawalMessage').textContent === '제보를 철회했습니다.');
    // 철회한 행은 버튼 없이 결과 카드로 바뀌어 같은 자리에 남는다.
    check(await phone.locator('#reportWithdrawalList .withdrawalReceipt:not(.done)').count() === 2 &&
      await mobileRow.count() === 1 && await mobileRow.evaluate(row => row.classList.contains('done') && !row.querySelector('button.withdrawalWithdraw')) &&
      (await mobileRow.textContent()).includes('제보를 철회했습니다.') &&
      await phone.evaluate(id => !BirdmapMyReports.readAll().has(id) && !reportWithdrawalReceipts.has(id), id) && !(await phone.url()).includes(sourceCode),
      '가져온 제보를 코드 입력 없이 한 건만 철회하고 결과를 그 행에 표시한다');
    check(await phone.evaluate(() => !document.getElementById('reportWithdrawalCode').value), '자동 철회 경로는 수동 코드 입력란을 채우지 않는다');
  } finally { await desktop.close(); await phone.close(); }
}

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await pw.chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  try {
    for (const [w, h, touch] of [[1366, 800, false], [375, 812, true]]) {
      const { page, label } = await openPage(browser, origin, w, h, touch);
      await scenario(page, label, touch);
      await page.close();
    }
    await crossDeviceWithdrawal(browser, origin);
    await portableMyReports(browser, origin);
    for (const [w, h, touch] of [[1366, 800, false], [375, 812, true]]) await withdrawalFollowups(browser, origin, w, h, touch);
    check(errors.length === 0, '페이지 오류 없음', errors);
  } finally { await browser.close(); server.close(); }
  fs.writeFileSync(path.join(OUT, 'pending-ui.json'), JSON.stringify({ pass: checks.length, checks }, null, 1));
  console.log(JSON.stringify({ pass: checks.length, fail: 0 }));
})().catch(e => { console.error(String(e.stack).split(String.fromCharCode(10)).slice(0, 5).join(' | ')); try { fs.writeFileSync(path.join(OUT, 'pending-ui.json'), JSON.stringify({ pass: checks.length, failed: e.message, checks, errors }, null, 1)); } catch {} process.exit(1); });
