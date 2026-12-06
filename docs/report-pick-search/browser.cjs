/* Report-location panel with place search: actual Chrome on the current index.html.
 * Run: PLAYWRIGHT_MODULE=... CHROME_PATH=... POPUP_DEPENDENCY_CACHE=... node docs/report-pick-search/browser.cjs
 * Synthetic publication API, GPS and tiles (existing fixture); a fake Kakao Maps SDK answers locally; no external request continues. */
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const assert = require('node:assert/strict'), { createHash } = require('node:crypto');
const pw = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
// Site count comes from the validated expectation (PR base + approval ledgers), never from the page.
const SITE_COUNT = require('../site-data-guard/guard.cjs').expected().siteData.length;
const ROOT = path.resolve(path.join(__dirname, '../..'));
const OUT = path.resolve(process.env.REPORT_PICK_OUTPUT || path.join(ROOT, '.ci-results/report-pick-search'));
const SHOTS = process.env.REPORT_PICK_SCREENSHOTS && path.resolve(process.env.REPORT_PICK_SCREENSHOTS);
const CACHE = process.env.POPUP_DEPENDENCY_CACHE;
assert.ok(CACHE && fs.statSync(CACHE).isDirectory(), 'POPUP_DEPENDENCY_CACHE must name an existing URL-hash cache');
fs.mkdirSync(OUT, { recursive: true }); if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const harness = fs.readFileSync(path.join(ROOT, 'docs/p1-publication-final-audit/browser/publication_chrome_final_r4.mjs'), 'utf8');
const hook = harness.match(/function hook\(\)\{[\s\S]*?\r?\n\}\r?\n\r?\nclass CDP/);
assert.ok(hook, 'existing publication fixture is available');
const fixture = hook[0].replace(/\r?\n\r?\nclass CDP$/, '');
const checks = [], errors = [], network = { local: 0, cached: 0, syntheticTiles: 0, kakaoSdk: 0, blocked: 0, missingCache: [] };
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
// REPORT_PICK_SOFT=1 (local before/after comparison only): record failed checks and keep going.
const SOFT = process.env.REPORT_PICK_SOFT === '1', softFailed = [];
function check(value, name, evidence) { if (!value && SOFT) { softFailed.push(name); console.log('FAIL ' + name); return; } assert.ok(value, name + (evidence ? ': ' + JSON.stringify(evidence) : '')); checks.push({ name, ...(evidence ? { evidence } : {}) }); }

// Fake Kakao Maps SDK served for dapi.kakao.com (same API shape: kakao.maps.load + services.Places/Geocoder/Status).
const FAKE_SDK = `(function(){
  var S={OK:'OK',ZERO_RESULT:'ZERO_RESULT',ERROR:'ERROR'};
  function ask(kind){return function(q,cb,opt){window.__kakaoAnswer(kind,q,cb,opt);};}
  window.kakao={maps:{load:function(cb){setTimeout(cb,0);},services:{Status:S,
    Places:function(){this.keywordSearch=ask('keyword');},
    Geocoder:function(){this.addressSearch=ask('address');this.coord2Address=function(x,y,cb){window.__kakaoCoord(x,y,cb);};}}}};
})();`;
// Runs in the page after the publication fixture: Kakao answers and a controllable visual viewport (keyboard).
function kakaoAndKeyboard() {
  const place = (place_name, road_address_name, address_name, y, x) => ({ place_name, road_address_name, address_name, y: String(y), x: String(x) });
  const keyword = {
    '주남저수지': [
      place('주남저수지', '경남 창원시 의창구 동읍 주남로101번길 9', '경남 창원시 의창구 동읍 월잠리 1', 35.3182, 128.6753),
      place('주남저수지 생태학습관', '경남 창원시 의창구 동읍 주남로 101', '경남 창원시 의창구 동읍 월잠리 2', 35.3141, 128.6740),
      place('주남저수지 탐조대', '', '경남 창원시 의창구 동읍 월잠리 3', 35.3182, 128.6753),
      place('주남저수지 람사르문화관', '경남 창원시 의창구 동읍 주남로 101', '경남 창원시 의창구 동읍 월잠리 4', 35.3100, 128.6800),
      place('주남저수지 주차장', '', '경남 창원시 의창구 동읍 월잠리 5', 35.3090, 128.6810)],
    '서울특별시 중구 세종대로 110': [
      place('서울특별시청', '서울 중구 세종대로 110', '서울 중구 태평로1가 31', 37.5666805, 126.9784147),
      place('서울도서관', '서울 중구 세종대로 110', '서울 중구 태평로1가 31', 37.5663, 126.9779)],
    '부분오류': [place('부분오류 공원', '서울 종로구 세종로 1', '서울 종로구 세종로 1', 37.57, 126.97)],
    // Requested samples (synthetic coordinates near the real places; the real Kakao service is never called).
    '창북중학교': [place('창북중학교', '서울 도봉구 해등로 222', '서울 도봉구 창동 101', 37.6540, 127.0480)],
    '쌍문역': [place('쌍문역 4호선', '서울 도봉구 도봉로 486-1', '서울 도봉구 창동 18', 37.6486, 127.0347)],
    '창동역': [place('창동역 1호선', '서울 도봉구 마들로11길 77', '서울 도봉구 창동 135-1', 37.6532, 127.0477)]
  };
  const address = {
    '서울특별시 중구 세종대로 110': [{ address_name: '서울 중구 세종대로 110', y: '37.5666805', x: '126.9784147',
      road_address: { address_name: '서울 중구 세종대로 110', building_name: '서울특별시청' }, address: { address_name: '서울 중구 태평로1가 31' } }],
    '경남 창원시 의창구 동읍 월잠리 1': [{ address_name: '경남 창원시 의창구 동읍 월잠리 1', y: '35.3201', x: '128.6702',
      road_address: null, address: { address_name: '경남 창원시 의창구 동읍 월잠리 1' } }],
    '망월리 2696': [{ address_name: '인천 강화군 하점면 망월리 2696', y: '37.7451', x: '126.3812',
      road_address: null, address: { address_name: '인천 강화군 하점면 망월리 2696' } }],
    '서울 도봉구 해등로 222': [{ address_name: '서울 도봉구 해등로 222', y: '37.6540', x: '127.0480',
      road_address: { address_name: '서울 도봉구 해등로 222', building_name: '창북중학교' }, address: { address_name: '서울 도봉구 창동 101' } }]
  };
  // Reverse lookup for map taps: 'ok' answers, 'fail' returns ERROR, 'hold' keeps the callback for out-of-order tests.
  window.__coord = []; window.__coordMode = 'ok'; window.__coordHeld = [];
  window.__kakaoCoord = (x, y, cb) => {
    window.__coord.push({ x, y });
    const ok = () => cb([{ road_address: { address_name: '도로명 ' + Number(y).toFixed(5) }, address: { address_name: '지번 ' + Number(y).toFixed(5) } }], 'OK');
    if (window.__coordMode === 'hold') return window.__coordHeld.push({ ok, fail: () => cb([], 'ERROR'), y });
    if (window.__coordMode === 'fail') return setTimeout(() => cb([], 'ERROR'), 5);
    setTimeout(ok, 5);
  };
  window.__kakao = [];
  window.__kakaoAnswer = (kind, q, cb, opt) => {
    window.__kakao.push({ kind, q, size: opt && opt.size, at: performance.now() });
    if (q === '응답없음') return;
    if (q === '쿼터초과' || (q === '부분오류' && kind === 'address')) return setTimeout(() => cb([], 'ERROR'), 5);
    const rows = (kind === 'keyword' ? keyword : address)[q] || [];
    setTimeout(() => cb(rows.slice(0, opt.size), rows.length ? 'OK' : 'ZERO_RESULT'), 5);
  };
  const vv = new EventTarget(); vv.offsetTop = 0; vv.height = innerHeight;
  addEventListener('resize', () => { if (!vv.keyboard) vv.height = innerHeight; });
  Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => vv });
}

const rect = (page, selector) => page.evaluate(s => { const n = document.querySelector(s); if (!n) return null; const r = n.getBoundingClientRect(), c = getComputedStyle(n); return { x: r.x, y: r.y, w: r.width, h: r.height, top: r.top, bottom: r.bottom, left: r.left, right: r.right, visible: c.display !== 'none' && c.visibility !== 'hidden' && r.width > 0 && r.height > 0 }; }, selector);
const state = page => page.evaluate(() => {
  const m = map_7010a44f6ac2025090f0fe07508ed485, c = m.getCenter();
  return { picking: document.body.classList.contains('reportPicking'), picked: reportPicked, source: reportLocationSource, lat: c.lat, lon: c.lng, zoom: m.getZoom(),
    note: document.querySelector('.rpsNote').textContent, results: document.querySelectorAll('.rpsResults button').length, listHidden: document.querySelector('.rpsResults').hidden,
    confirm: !document.getElementById('reportConfirmBtn').hidden, status: document.getElementById('reportPickStatus').textContent, gps: document.getElementById('reportGpsPickBtn').textContent,
    input: (document.querySelector('.rpsForm input') || {}).value, requests: __kakao.length };
}).then(async s => ({ ...s, ...await temp(page) }));
// Temporary point: dashed red circle markers on the map, open popups, the popup text and reverse lookups sent.
const tempState = () => {
  let temps = 0;
  map_7010a44f6ac2025090f0fe07508ed485.eachLayer(l => { if (l.options && l.options.dashArray === '3,3' && l.options.color === '#d32f2f') temps++; });
  // Leaflet fades a closed popup out for 200 ms before removing it: count only the ones not fading.
  const open = [...document.querySelectorAll('.rpsPopup')].filter(n => n.style.opacity !== '0'), q = open[0];
  return { temps, popups: open.length, coords: window.__coord ? __coord.length : 0,
    pop: q && { title: q.querySelector('b').textContent, addr: (q.querySelector('.rpsPopAddr') || {}).textContent, coord: q.querySelector('.rpsPopCoord').textContent, go: q.querySelector('.rpsPopGo').textContent } };
};
const temp = page => page.evaluate('(' + tempState + ')()');
const mapRect = async page => rect(page, '#' + await page.evaluate(() => map_7010a44f6ac2025090f0fe07508ed485.getContainer().id));
// Tap a map point dx px right of centre, above the panel; returns the expected coordinates.
async function tapMap(page, touch, dx, dy = 0) {
  const map = await mapRect(page), panelTop = (await rect(page, '#reportPickPanel')).top;
  let x = Math.round(map.x + map.w / 2 + dx), y = Math.round(map.y + Math.min(map.h / 2, panelTop - 60) + dy);
  // A tap on the open popup is not a map tap (by design). Touch hit-testing snaps a few px onto nearby targets,
  // so keep a 16 px margin: step below the popup if there is room above the panel, else beside it.
  // A fading popup still catches taps for 200 ms, so it counts too.
  const r = await page.evaluate(([x, y]) => { const q = document.querySelector('.rpsPopup'); if (!q) return null; const r = q.getBoundingClientRect(); return x > r.left - 16 && x < r.right + 16 && y > r.top - 16 && y < r.bottom + 16 ? { l: r.left, r: r.right, b: r.bottom } : null; }, [x, y]);
  if (r && r.b + 22 < panelTop - 8) y = Math.min(Math.round(r.b + 22 + Math.abs(dy) / 4), Math.round(panelTop - 8));
  else if (r) x = r.l - 24 - Math.abs(dx) / 8 > map.x + 10 ? Math.round(r.l - 24 - Math.abs(dx) / 8) : Math.round(r.r + 24 + Math.abs(dx) / 8);
  const expected = await page.evaluate(([x, y]) => { const ll = map_7010a44f6ac2025090f0fe07508ed485.containerPointToLatLng([x, y]); return { lat: ll.lat, lon: ll.lng }; }, [x - map.x, y - map.y]);
  if (touch) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y);
  return expected;
}
const near = (a, b) => a && b && Math.abs(a.lat - b.lat) < 1e-4 && Math.abs(a.lon - b.lon) < 1e-4;
const settle = page => page.waitForTimeout(450);  // longer than the 300 ms lookup delay
const ASSET = '/assets/birdmap-report-pick-search.js';
// sdk: 'ok' serves the fake SDK, 'fail' aborts the script, 'broken' serves a script without kakao.maps.
// key: true serves the asset with a synthetic key (the real key never leaves for the fake SDK); false with an empty key.
async function openPage(browser, origin, width, height, touch, { sdk = 'ok', key = true } = {}) {
  const label = width + 'x' + height + (sdk !== 'ok' ? '-sdk-' + sdk : '') + (key ? '' : '-nokey');
  const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch, deviceScaleFactor: touch ? 2 : 1 });
  page.sdkRequests = [];
  page.on('pageerror', error => errors.push(label + ': ' + error.message));
  await page.addInitScript({ content: '(' + fixture + ')();(' + kakaoAndKeyboard.toString() + ')();' });
  await page.route('**/*', async route => {
    const request = route.request(), u = new URL(request.url());
    if (request.method() !== 'GET') { network.blocked++; return route.abort(); }
    if (u.origin === origin && u.pathname === ASSET) {
      network.local++;
      const source = fs.readFileSync(path.join(ROOT, ASSET), 'utf8');
      assert.equal(source.match(/var KAKAO_JS_KEY = '[^']*';/g).length, 1, 'one KAKAO_JS_KEY line');
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: source.replace(/var KAKAO_JS_KEY = '[^']*';/, "var KAKAO_JS_KEY = '" + (key ? 'synthetic-js-key' : '') + "';") });
    }
    if (u.origin === origin) { network.local++; return route.continue(); }
    if (u.hostname === 'dapi.kakao.com' && u.pathname === '/v2/maps/sdk.js') {
      network.kakaoSdk++; page.sdkRequests.push(Object.fromEntries(u.searchParams));
      if (sdk === 'fail') return route.abort();
      if (sdk === 'delay') await new Promise(resolve => setTimeout(resolve, 1500));  // SDK still loading when the user cancels
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: sdk === 'broken' ? 'window.kakao = {};' : FAKE_SDK });
    }
    if (u.pathname.startsWith('/tiles/') || /(^|\.)tile\.openstreetmap\.org$/.test(u.hostname)) { network.syntheticTiles++; return route.fulfill({ status: 200, contentType: 'image/png', body: tile }); }
    if (CDN.has(u.hostname)) {
      const file = path.join(CACHE, createHash('sha256').update(u.href).digest('hex'));
      if (fs.existsSync(file)) { network.cached++; return route.fulfill({ status: 200, contentType: mime(u.pathname), body: fs.readFileSync(file) }); }
      network.missingCache.push(u.href);
    }
    network.blocked++; return route.abort();
  });
  // 접속 안내(assets/birdmap-entry.js)는 이 시험 범위 밖: 같은 탭에서 이미 본 것으로 두고 주소는 그대로 연다(전용 시험: test_birdmap_entry_browser.mjs).
  await page.addInitScript({ content: "try{sessionStorage.setItem('birdmap.cafeIntroSeen','1')}catch(e){}" });
  await page.goto(origin, { waitUntil: 'load' });
  await page.waitForFunction(count => window.L && Object.keys(markerRegistry).length === count && publicationAllowed() && !document.getElementById('reportToggleBtn').hidden, SITE_COUNT);
  await page.click('#reportToggleBtn');
  await page.waitForSelector('#reportPickPanel.rpsCompact', { state: 'visible' });
  return { page, label };
}
// The popup's report button is fully on screen and is the element actually hit at its centre.
const buttonUsable = page => page.evaluate(() => {
  const open = [...document.querySelectorAll('.rpsPopup')].filter(n => n.style.opacity !== '0');
  const b = open[0] && open[0].querySelector('.rpsPopGo'); if (!b) return { ok: false };
  const r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
  return { ok: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && !!hit && b.contains(hit), rect: { l: r.left, t: r.top, r: r.right, b: r.bottom }, hit: hit && (hit.id || String(hit.className)) };
});
const center = page => page.evaluate(() => { const c = map_7010a44f6ac2025090f0fe07508ed485.getCenter(); return { lat: c.lat, lon: c.lng, zoom: map_7010a44f6ac2025090f0fe07508ed485.getZoom() }; });
async function tapAt(page, touch, x, y) { if (touch) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y); }

// Codex review of PR #104 head 19d0fa1: reproduction checks for P1, P2 and P4 (P3 needs a slow SDK page).
async function reviewDefects(page, label, touch, width, height) {
  await page.evaluate(() => { window.__modalOpens = 0; const open = window.openReportModal; window.openReportModal = function () { __modalOpens++; return open.apply(this, arguments); }; });
  const modal = () => page.evaluate(() => ({ opens: __modalOpens, shown: document.getElementById('reportModal').style.display === 'flex', coord: document.getElementById('reportCoord').textContent, picked: reportPicked }));

  // P1: the fading popup of a replaced point must not confirm the new point.
  await tapMap(page, touch, -60); await settle(page);
  await tapMap(page, touch, 60, 30);
  const stale = await page.evaluate(() => {
    const old = [...document.querySelectorAll('.rpsPopup')].find(n => n.style.opacity === '0');
    if (!old) return { found: false };
    const b = old.querySelector('.rpsPopGo'); b.click();
    return { found: true, disabled: b.disabled };
  });
  let m = await modal();
  check(stale.found && stale.disabled && m.opens === 0 && !m.shown, label + ' P1 fading popup of a replaced point is disabled and cannot confirm', { stale, m });
  // Double click on the current button opens the form once, with the coordinates the popup shows.
  await settle(page);
  const shown = (await temp(page)).pop.coord;
  await page.evaluate(() => { const b = document.querySelector('.rpsPopup:not([style*="opacity: 0"]) .rpsPopGo'); b.click(); b.click(); });
  m = await modal();
  check(m.opens === 1 && m.shown && m.coord === shown && shown === '위도 ' + m.picked.lat + ' · 경도 ' + m.picked.lon, label + ' P1 double click opens the form once with the shown coordinates', { m, shown });
  await page.evaluate(() => closeReportModal());

  // P2: a GPS answer arriving after a newer choice (search, tap, ×) changes nothing.
  const ui = () => page.evaluate(() => ({ picked: reportPicked, source: reportLocationSource, picking: document.body.classList.contains('reportPicking'), warn: document.getElementById('reportPickWarn').textContent,
    gps: document.getElementById('reportGpsPickBtn').textContent, gpsDisabled: document.getElementById('reportGpsPickBtn').disabled }));
  await page.click('#reportToggleBtn');
  await page.evaluate(() => __mock.geo.length = 0);
  await page.click('#reportGpsPickBtn');
  await search(page, '쌍문역'); await page.locator('.rpsResults button').first().click();
  let before = await ui();
  check(before.picked.lat === 37.6486 && !before.gpsDisabled && before.gps === '현재 위치', label + ' P2 newer search releases the pending GPS button', before);
  await page.evaluate(() => __mock.geo.at(-1).ok({ coords: { latitude: 35.0961, longitude: 128.9488, accuracy: 25 }, timestamp: Date.now() }));
  let after = await ui();
  check(JSON.stringify(after) === JSON.stringify(before), label + ' P2 late GPS success after a search changes nothing', { before, after });

  await page.click('#reportGpsPickBtn');
  // Close the search popup first: on a short landscape map the test tap could otherwise land on its button (fonts differ on CI).
  await page.evaluate(() => map_7010a44f6ac2025090f0fe07508ed485.closePopup()); await page.waitForTimeout(250);
  const tapped = await tapMap(page, touch, -30, 20); await settle(page);
  before = await ui();
  await page.evaluate(() => __mock.geo.at(-1).error({ code: 1 }));
  after = await ui();
  check(near(before.picked, tapped) && JSON.stringify(after) === JSON.stringify(before) && after.warn === '', label + ' P2 late GPS failure after a tap changes nothing', { before, after });

  await page.click('#reportGpsPickBtn');
  await page.click('.rpsClose');
  await page.evaluate(() => __mock.geo.at(-1).ok({ coords: { latitude: 35.0961, longitude: 128.9488, accuracy: 25 }, timestamp: Date.now() }));
  after = await ui();
  check(!after.picked && !after.picking && after.source === null, label + ' P2 late GPS success after × changes nothing', after);

  // Normal GPS (no newer choice) still sets the location.
  if (!(await ui()).picking) await page.click('#reportToggleBtn');
  await page.click('#reportGpsPickBtn');
  await page.evaluate(() => __mock.geo.at(-1).ok({ coords: { latitude: 35.0961, longitude: 128.9488, accuracy: 25 }, timestamp: Date.now() }));
  after = await ui();
  check(after.picked.lat === 35.0961 && after.source === 'gps' && after.picking, label + ' P2 normal GPS still works', after);

  // D1 (full review of 9cc66f1): confirming a popup is the newest choice; a GPS answer started before it changes nothing.
  const pinned = await tapMap(page, touch, -40, 30); await settle(page);
  const pinnedText = (await temp(page)).pop.coord;
  await page.click('#reportGpsPickBtn');
  await page.evaluate(() => document.querySelector('.rpsPopup:not([style*="opacity: 0"]) .rpsPopGo').click());
  await page.evaluate(() => __mock.geo.at(-1).ok({ coords: { latitude: 35.0961, longitude: 128.9488, accuracy: 25 }, timestamp: Date.now() }));
  m = await modal(); after = await ui();
  check(m.shown && near(m.picked, pinned) && m.coord === pinnedText && after.source === 'map' && !after.gpsDisabled, label + ' D1 GPS started before the popup confirm changes nothing', { m, after, pinned, pinnedText });
  await page.evaluate(() => closeReportModal()); await page.click('#reportToggleBtn');

  // P4: points near the left/right edges, just under the title box and just above the panel: button usable, map unmoved.
  await search(page, '창동역'); await page.locator('.rpsResults button').first().click(); await page.waitForTimeout(250);
  const map = await mapRect(page), panelTop = (await rect(page, '#reportPickPanel')).top, title = await rect(page, '#mapTitleBox');
  const midY = Math.round(map.y + Math.min(map.h / 2, panelTop - 60) + 40);
  const spots = { left: [map.x + 14, midY], right: [map.x + map.w - 14, midY + 20], 'under title': [Math.round(map.x + map.w / 2 + 50), Math.round(title.bottom + 14)], 'above panel': [Math.round(map.x + map.w / 2 - 50), Math.round(panelTop - 14)] };
  for (const [name, [x, y]] of Object.entries(spots)) {
    // Taps that would land on a control or the panel are not map taps; skip that spot rather than test the wrong thing.
    const free = await page.evaluate(([x, y]) => { const n = document.elementFromPoint(x, y); return !!n && !!n.closest('.leaflet-container') && !n.closest('.leaflet-control,.rpsPopup'); }, [x, y]);
    if (!free) { await page.evaluate(() => map_7010a44f6ac2025090f0fe07508ed485.closePopup()); }
    const c0 = await center(page);
    await tapAt(page, touch, x, y); await settle(page);
    const usable = await buttonUsable(page), c1 = await center(page);
    check(usable.ok && JSON.stringify(c0) === JSON.stringify(c1), label + ' P4 popup button usable at the ' + name + ' and the map does not move', { x, y, usable, c0, c1 });
  }
  await shot(page, label.replace(/ /g, '-'), 'p4-edges');
  await page.click('.rpsClose');
}

// After a search failure: GPS and a map tap still set the location through the existing code.
async function fallbackStillWorks(page, label, touch) {
  await page.click('#reportGpsPickBtn');
  await page.evaluate(() => __mock.geo.at(-1).ok({ coords: { latitude: 35.0961, longitude: 128.9488, accuracy: 25 }, timestamp: Date.now() }));
  let s = await page.evaluate(() => ({ picked: reportPicked, source: reportLocationSource }));
  check(s.picked && s.picked.lat === 35.0961 && s.source === 'gps', label + ' GPS works after a search failure', s);
  const map = await rect(page, '#' + await page.evaluate(() => map_7010a44f6ac2025090f0fe07508ed485.getContainer().id));
  const x = Math.round(map.x + map.w / 2 - 31), y = Math.round(map.y + Math.min(map.h / 2, (await rect(page, '#reportPickPanel')).top - 60));
  if (touch) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y);
  await page.waitForFunction(() => reportLocationSource === 'map');
  s = await page.evaluate(() => ({ picked: reportPicked, source: reportLocationSource, confirm: !document.getElementById('reportConfirmBtn').hidden }));
  check(s.picked && s.source === 'map' && s.confirm, label + ' map tap works after a search failure', s);
  await settle(page);
  const t = await temp(page);
  check(t.temps === 1 && t.popups === 1 && t.pop.go === '이 위치로 제보하기', label + ' map tap popup works after a search failure', t);
}
async function search(page, text) {
  const input = page.locator('.rpsForm input');
  await input.fill(text); await input.press('Enter');
  await page.waitForFunction(() => document.querySelector('.rpsNote').textContent !== '검색 중…', null, { timeout: 5000 });
}
async function shot(page, label, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, label + '-' + name + '.png') }); }

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await pw.chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  try {
    const widths = process.env.REPORT_PICK_WIDTHS && process.env.REPORT_PICK_WIDTHS.split(',').map(Number);
    for (const [width, height, touch] of [[1440, 900, false], [1280, 720, false], [1024, 768, false], [390, 844, true], [360, 800, true], [320, 568, true], [844, 390, true]].filter(([w]) => !widths || widths.includes(w))) {
      const { page, label } = await openPage(browser, origin, width, height, touch);
      try {
        await shot(page, label, '1-panel');

        // Layout: two rows, small, GPS and search side by side, × at the right end, no cancel button.
        const panel = await rect(page, '#reportPickPanel'), title = await rect(page, '.rpsHead strong'), close = await rect(page, '.rpsClose');
        const gps = await rect(page, '#reportGpsPickBtn'), input = await rect(page, '.rpsForm input');
        check(panel.w <= 248 && panel.w >= Math.min(248, width - 16) - 1, label + ' panel is at most 248px wide', panel);
        check(panel.h <= (touch ? 108 : 96), label + ' panel is two short rows', panel);
        check(panel.left >= 0 && panel.right <= width && panel.bottom <= height, label + ' panel inside the viewport', panel);
        check(close.visible && close.right <= panel.right && close.left > title.right && Math.abs((close.top + close.bottom) - (title.top + title.bottom)) < 8, label + ' title left, × right on the first row', { title, close });
        check(gps.visible && input.visible && gps.bottom <= input.bottom + 1 && gps.top >= input.top - 1 && gps.right < input.left && gps.top > title.bottom - 2, label + ' GPS left and search right on the second row', { gps, input });
        check(!touch || (gps.h >= 44 && input.h >= 44 && close.w >= 40), label + ' touch targets stay large enough', { gps, input, close });
        check(!(await rect(page, '#reportCancelBtn')).visible && !(await rect(page, '#reportPickStatus')).visible && !(await rect(page, '.reportPickPanelBtns')).visible, label + ' no cancel button, hint or empty button row');
        check(await page.evaluate(() => document.querySelector('.rpsForm input').placeholder === '주소·장소명 검색' && document.getElementById('reportGpsPickBtn').textContent === '현재 위치'), label + ' labels');
        check(await page.evaluate(() => { const i = document.querySelector('.rpsForm input'); return i.scrollWidth <= i.clientWidth + 1; }), label + ' placeholder is not clipped');

        // Search: Enter only; the SDK is loaded on the first Enter with the JavaScript key; address + keyword calls.
        const center = await state(page);
        check(page.sdkRequests.length === 0, label + ' Kakao SDK is not loaded before the first search');
        await page.locator('.rpsForm input').fill('주남저수지');
        check((await state(page)).requests === 0, label + ' typing alone sends no request (no autocomplete)');
        await page.locator('.rpsForm input').press('Enter');
        await page.waitForSelector('.rpsResults button');
        let s = await state(page);
        const calls = await page.evaluate(() => __kakao.map(c => c.kind + ':' + c.q + ':' + c.size).sort());
        const sdkQuery = page.sdkRequests[0] || {};
        check(page.sdkRequests.length === 1 && sdkQuery.appkey === 'synthetic-js-key' && sdkQuery.libraries === 'services' && sdkQuery.autoload === 'false', label + ' SDK loaded once with the JavaScript key, services, autoload=false', page.sdkRequests);
        check(JSON.stringify(calls) === JSON.stringify(['address:주남저수지:5', 'keyword:주남저수지:5']), label + ' one Geocoder.addressSearch and one Places.keywordSearch per Enter', calls);
        const rows = await page.$$eval('.rpsResults button', list => list.map(b => ({ name: b.querySelector('b').textContent, address: (b.querySelector('span') || {}).textContent })));
        check(rows.length === 3 && rows[0].name === '주남저수지' && rows[0].address === '경남 창원시 의창구 동읍 주남로101번길 9' && rows[1].name === '주남저수지 생태학습관' && rows[2].name === '주남저수지 람사르문화관',
          label + ' place names: three results, duplicate point removed, road address shown', rows);
        check(await page.evaluate(() => (document.querySelector('.rpsCredit') || {}).textContent === '검색: 카카오'), label + ' Kakao credit shown with results');
        const results = await rect(page, '.rpsResults');
        check(results.bottom <= height && (await rect(page, '#reportPickPanel')).top >= 0, label + ' results fit on screen', results);
        await shot(page, label, '2-results');
        check(!s.picked && s.picking, label + ' results do not set a location', s);

        // Choosing a result moves the map and places the one temporary point with its popup (no extra Kakao call).
        await page.locator('.rpsResults button').nth(1).click();
        s = await state(page);
        check(Math.abs(s.lat - 35.3141) < 1e-4 && Math.abs(s.lon - 128.6740) < 1e-4 && s.zoom === 16 && (s.lat !== center.lat), label + ' result moves the map to its coordinates', s);
        check(s.picked && s.picked.lat === 35.3141 && s.picked.lon === 128.674 && s.source === 'map' && s.picking && s.listHidden && s.note === '' && s.confirm, label + ' result becomes the temporary point at its exact coordinates', s);
        check(s.temps === 1 && s.popups === 1 && s.pop.title === '주남저수지 생태학습관' && s.pop.addr === '경남 창원시 의창구 동읍 주남로 101' && s.pop.go === '이 위치로 제보하기' && s.coords === 0 && s.requests === 2,
          label + ' popup shows place name, address and the report button without another Kakao call', s);
        const popupBox = await rect(page, '.rpsPopup'), panelBox = await rect(page, '#reportPickPanel');
        check(popupBox.visible && popupBox.top >= 0 && popupBox.left >= 0 && popupBox.right <= width && popupBox.bottom <= panelBox.top + 1, label + ' popup on screen and above the panel', { popupBox, panelBox });
        await shot(page, label, '3-moved');

        // The popup button confirms this point and opens the existing report form.
        await page.click('.rpsPopGo');
        s = await state(page);
        check(await page.evaluate(() => document.getElementById('reportModal').style.display === 'flex') && s.picked.lat === 35.3141 && !s.picking && s.popups === 0 && s.temps === 1
          && await page.evaluate(() => document.getElementById('reportCoord').textContent === '위도 35.3141 · 경도 128.674'), label + ' popup button confirms the coordinates into the report form', s);
        await page.evaluate(() => pickReportLocationAgain());

        // Zoom control while picking does not place a point.
        const zoomBefore = s.zoom;
        await page.click('.leaflet-control-zoom-out');
        await page.waitForFunction(z => { const m = map_7010a44f6ac2025090f0fe07508ed485; return m.getZoom() === z && !m._animatingZoom; }, zoomBefore - 1, { timeout: 3000 }).catch(() => {});
        s = await state(page);
        check(s.zoom === zoomBefore - 1 && s.picked.lat === 35.3141 && s.picking && s.temps === 1, label + ' zoom control still zooms and does not pick', s);

        // A map tap without confirming replaces the point: one marker, a new popup, one address lookup.
        const before = s, expected = await tapMap(page, touch, 23);
        await page.waitForFunction(() => reportPicked && reportPicked.lat !== 35.3141);
        s = await state(page);
        check(near(s.picked, expected) && s.source === 'map', label + ' map tap sets the report location', { picked: s.picked, expected });
        check(s.picking && s.confirm && s.status === '지도에서 선택한 위치' && s.note === '' && (await rect(page, '#reportPickStatus')).visible, label + ' picked state shows status and confirm button, hint cleared', s);
        check(s.temps === 1 && s.popups === 1 && s.pop.title === '선택한 위치' && s.pop.addr === '주소 확인 중…' && s.pop.coord === '위도 ' + s.picked.lat + ' · 경도 ' + s.picked.lon, label + ' tap replaces the search point and popup', s);
        await page.waitForFunction(() => document.querySelector('.rpsPopAddr').textContent !== '주소 확인 중…');
        s = await state(page);
        check(s.coords === 1 && s.pop.addr === '도로명 ' + s.picked.lat.toFixed(5), label + ' one reverse lookup fills the tapped address', s);
        check(s.lat === before.lat && s.lon === before.lon && s.zoom === before.zoom, label + ' tap popup and its late address never move the map', { before, after: s });
        await shot(page, label, '4-picked');

        // Repeated taps: still one marker; the lookup waits 300 ms after a tap, so only a tap left alone that long is asked.
        // (popup closed between taps so a short landscape map has room; the subject is one marker and one lookup)
        // The page records when each point is set: a slow runner whose taps are more than 300 ms apart gets one lookup
        // per settled tap by design, so the bound counts those gaps instead of failing on runner speed.
        const sentBefore = s.coords;
        await page.evaluate(() => { window.__setAt = []; const set = window.setReportLocation; window.setReportLocation = function () { __setAt.push(performance.now()); return set.apply(this, arguments); }; });
        for (const dx of [-40, 10, 45]) { await page.evaluate(() => map_7010a44f6ac2025090f0fe07508ed485.closePopup()); await tapMap(page, touch, dx); }
        const last = (await state(page)).picked;
        await settle(page);
        s = await state(page);
        const gaps = await page.evaluate(() => { const t = __setAt.splice(0); return t.slice(1).map((v, i) => Math.round(v - t[i])); });
        const burst = s.coords - sentBefore, allowed = 1 + gaps.filter(g => g >= 300).length;
        check(gaps.length === 2 && s.temps === 1 && s.popups === 1 && burst >= 1 && burst <= allowed && s.pop.addr === '도로명 ' + last.lat.toFixed(5), label + ' repeated taps keep one marker and send one lookup (plus one per gap over 300 ms)', { burst, allowed, gaps, s });

        // Lookups answered out of order: the older answer never overwrites the newer point.
        await page.evaluate(() => { __coordMode = 'hold'; __coordHeld.length = 0; });
        await tapMap(page, touch, -30, 10); await settle(page);
        await tapMap(page, touch, 30, 25); await settle(page);
        const newest = (await state(page)).picked;
        await page.evaluate(() => { __coordHeld[1].ok(); });
        await page.waitForTimeout(30);
        await page.evaluate(() => { __coordHeld[0].ok(); });
        await page.waitForTimeout(30);
        s = await state(page);
        check(await page.evaluate(() => __coordHeld.length) === 2 && s.temps === 1 && s.pop.addr === '도로명 ' + newest.lat.toFixed(5) && near(s.picked, newest), label + ' out-of-order lookups keep the newest address', s);

        // Address lookup failure: the popup says so and the point is still reportable by its coordinates.
        await page.evaluate(() => { __coordMode = 'fail'; });
        const failedAt = await tapMap(page, touch, -15, 35); await settle(page);
        s = await state(page);
        check(s.pop.addr === '주소를 확인할 수 없습니다. 좌표로 제보합니다.' && near(s.picked, failedAt), label + ' failed lookup falls back to coordinates', s);
        await page.click('.rpsPopGo');
        check(await page.evaluate(() => document.getElementById('reportModal').style.display === 'flex'), label + ' coordinate-only point opens the report form');
        await page.evaluate(() => { pickReportLocationAgain(); __coordMode = 'hold'; __coordHeld.length = 0; });

        // A lookup still pending when a search result is chosen does not touch the search popup.
        await tapMap(page, touch, 20, 45); await settle(page);
        await search(page, '창동역');
        await page.locator('.rpsResults button').first().click();
        await page.evaluate(() => __coordHeld[0].ok()); await page.waitForTimeout(30);
        s = await state(page);
        check(s.temps === 1 && s.popups === 1 && s.pop.title === '창동역 1호선' && s.pop.addr === '서울 도봉구 마들로11길 77' && s.picked.lat === 37.6532, label + ' late tap lookup does not overwrite a newer search point', s);
        await page.evaluate(() => { __coordMode = 'ok'; });

        // Requested samples: lot-number, road-name and place-name searches all place the same popup.
        for (const [q, title, addr, lat] of [['망월리 2696', '인천 강화군 하점면 망월리 2696', undefined, 37.7451], ['서울 도봉구 해등로 222', '서울 도봉구 해등로 222', '창북중학교', 37.654],
          ['창북중학교', '창북중학교', '서울 도봉구 해등로 222', 37.654], ['쌍문역', '쌍문역 4호선', '서울 도봉구 도봉로 486-1', 37.6486]]) {
          await search(page, q);
          await page.locator('.rpsResults button').first().click();
          s = await state(page);
          check(s.picked.lat === lat && Math.abs(s.lat - lat) < 1e-4 && s.temps === 1 && s.popups === 1 && s.pop.title === title && s.pop.addr === addr, label + ' search "' + q + '" places the temporary point', s);
        }

        // Base maps: the temporary point and popup are overlays and survive each base-map choice.
        if (width === 1440 || width === 390) {
          for (const choice of ['vworld', 'satellite', 'hybrid', 'osm']) {
            const switched = await page.evaluate(c => { if (!window.birdmapBasemap) return false; birdmapBasemap.setPreference(c); return true; }, choice);
            const dx = { vworld: -60, satellite: 60, hybrid: -20, osm: 20 }[choice];
            const at = await tapMap(page, touch, dx);
            await settle(page);
            s = await state(page);
            check(near(s.picked, at) && s.temps === 1 && s.popups === 1 && !!s.pop.addr, label + ' tap point and popup on base map ' + choice + (switched ? '' : ' (base-map controller absent)'), { switched, ...s });
          }
          await page.evaluate(() => { if (window.birdmapBasemap) birdmapBasemap.setPreference('vworld'); });
        }

        // No cache: the same query asks Kakao again. Road-name and lot-number addresses, no result, quota/error, partial failure.
        const asked = (await state(page)).requests;
        await search(page, '주남저수지');
        s = await state(page);
        check(s.requests === asked + 2 && s.results === 3 && page.sdkRequests.length === 1, label + ' repeated query asks Kakao again (nothing cached), SDK not reloaded', { requests: s.requests, sdk: page.sdkRequests.length });
        await search(page, '서울특별시 중구 세종대로 110');
        let found = await page.$$eval('.rpsResults button', list => list.map(b => ({ name: b.querySelector('b').textContent, address: (b.querySelector('span') || {}).textContent })));
        check(found.length === 2 && found[0].name === '서울 중구 세종대로 110' && found[0].address === '서울특별시청' && found[1].name === '서울도서관', label + ' road-name address first, same-point place merged', found);
        await search(page, '경남 창원시 의창구 동읍 월잠리 1');
        found = await page.$$eval('.rpsResults button', list => list.map(b => ({ name: b.querySelector('b').textContent, address: (b.querySelector('span') || {}).textContent })));
        check(found.length === 1 && found[0].name === '경남 창원시 의창구 동읍 월잠리 1' && found[0].address === undefined, label + ' lot-number address result', found);
        // Keep the popup open until the deferred search move, then exercise a late update.
        const transition = await page.evaluate(() => new Promise((resolve, reject) => {
          const m = map_7010a44f6ac2025090f0fe07508ed485;
          const popup = L.popup({ autoPan: true }).setLatLng(m.getCenter()).setContent('Regression popup').openOn(m);
          const timeout = setTimeout(() => reject(new Error('zoom animation did not start')), 1500);
          m.once('zoomanim', () => {
            clearTimeout(timeout);
            const animating = !!m._animatingZoom;
            document.querySelector('.rpsResults button').click();
            const openWhileDeferred = m.hasLayer(popup);
            setTimeout(() => {
              popup.update();
              resolve({ animating, openWhileDeferred, openAfterUpdate: m.hasLayer(popup), autoPan: popup.options.autoPan });
            }, 750);
          });
          m.zoomOut();
        }));
        const { animating, openWhileDeferred, openAfterUpdate, autoPan } = transition;
        check(animating && openWhileDeferred && !openAfterUpdate && autoPan, label + ' deferred search closes the popup before the move and survives a late update', transition);
        await page.waitForFunction(() => Math.abs(map_7010a44f6ac2025090f0fe07508ed485.getCenter().lat - 35.3201) < 1e-4, null, { timeout: 3000 }).catch(() => {});
        s = await state(page);
        check(Math.abs(s.lat - 35.3201) < 1e-4 && Math.abs(s.lon - 128.6702) < 1e-4 && s.zoom === 16 && s.picked.lat === 35.3201 && s.source === 'map' && s.temps === 1 && s.popups === 1 && s.pop.title === '경남 창원시 의창구 동읍 월잠리 1',
          label + ' address result moves the map (even mid zoom animation) and places its popup', { ...s, animating });
        await search(page, '없는장소'); s = await state(page);
        check(s.note === '검색 결과가 없습니다.' && s.results === 0 && s.listHidden, label + ' no result message', s);
        await search(page, '쿼터초과'); s = await state(page);
        check(s.note === '검색하지 못했습니다. 지도에서 직접 지정해 주세요.' && s.listHidden, label + ' quota exceeded / ERROR status message', s);
        await search(page, '부분오류'); s = await state(page);
        check(s.results === 1 && s.note === '', label + ' one API failing still shows the other API results', s);
        check(!!(await state(page)).picked, label + ' searching never clears a picked location');

        // GPS keeps working from the moved button.
        await page.click('#reportGpsPickBtn');
        check((await state(page)).gps === '확인 중…' && await page.evaluate(() => document.getElementById('reportGpsPickBtn').disabled), label + ' GPS busy label');
        await page.evaluate(() => __mock.geo.at(-1).ok({ coords: { latitude: 35.0961, longitude: 128.9488, accuracy: 25 }, timestamp: Date.now() }));
        s = await state(page);
        check(s.picked.lat === 35.0961 && s.picked.lon === 128.9488 && s.source === 'gps' && s.gps === '다시 찾기' && s.status === '현재 위치 · 오차 약 25m' && s.picking, label + ' GPS sets the location as before', s);
        check(s.temps === 1 && s.popups === 0, label + ' GPS replaces the temporary point and keeps its old look (no popup)', s);
        await page.evaluate(() => __mock.geo.length = 0);
        await page.click('#reportGpsPickBtn');
        await page.evaluate(() => __mock.geo.at(-1).error({ code: 1 }));
        check((await page.textContent('#reportPickWarn')).includes('권한') && (await state(page)).gps === '다시 찾기', label + ' GPS denial message unchanged');
        await shot(page, label, '5-gps');

        // Confirm opens the existing report form; its GPS button keeps its own label.
        await page.click('#reportConfirmBtn');
        check(await page.evaluate(() => document.getElementById('reportModal').style.display === 'flex' && document.querySelector('#reportModal .reportGpsBtn').textContent === '현재 위치 사용' && !document.body.classList.contains('reportPicking')), label + ' confirm opens the unchanged report form');
        await page.evaluate(() => closeReportModal());

        // × closes the picker and clears everything.
        await page.click('#reportToggleBtn'); await search(page, '주남저수지');
        await page.click('.rpsClose');
        s = await state(page);
        check(!s.picking && !s.picked && s.input === '' && s.listHidden && s.note === '' && !(await rect(page, '#reportPickPanel')).visible && !await page.evaluate(() => document.getElementById('reportToggleBtn').hidden), label + ' × closes and clears the picker', s);

        // × while a tap lookup is pending: marker and popup go, the late answer changes nothing.
        await page.click('#reportToggleBtn');
        await page.evaluate(() => { __coordMode = 'hold'; __coordHeld.length = 0; });
        await tapMap(page, touch, 12); await settle(page);
        await page.click('.rpsClose');
        await page.evaluate(() => __coordHeld[0].ok()); await page.waitForTimeout(30);
        s = await state(page);
        check(!s.picked && s.temps === 0 && s.popups === 0 && !s.picking, label + ' × clears the point; a late lookup does nothing', s);
        // × right after a tap (before the lookup delay): no lookup is sent at all.
        const sent = s.coords;
        await page.click('#reportToggleBtn');
        await tapMap(page, touch, -12);
        await page.click('.rpsClose'); await settle(page);
        s = await state(page);
        check(s.coords === sent && s.temps === 0 && s.popups === 0, label + ' × before the lookup delay sends no lookup', s);
        await page.evaluate(() => { __coordMode = 'ok'; });

        // Keyboard: the panel and its results rise above the on-screen keyboard.
        if (touch) {
          await page.click('#reportToggleBtn');
          await page.locator('.rpsForm input').focus();
          const keyboard = Math.round(height * 0.42);
          await page.evaluate(k => { const vv = visualViewport; vv.keyboard = true; vv.height = innerHeight - k; vv.dispatchEvent(new Event('resize')); }, keyboard);
          let p = await rect(page, '#reportPickPanel');
          check(p.bottom <= height - keyboard - 4 && p.top >= 0, label + ' panel above the keyboard', { panel: p, keyboard });
          await page.locator('.rpsForm input').fill('주남저수지');
          await page.locator('.rpsForm input').press('Enter');
          await page.waitForSelector('.rpsResults button');
          p = await rect(page, '#reportPickPanel');
          check(p.bottom <= height - keyboard - 4 && p.top >= 0, label + ' results above the keyboard', { panel: p, keyboard });
          await shot(page, label, '6-keyboard');
          await page.locator('.rpsResults button').first().click();
          await page.evaluate(() => { const vv = visualViewport; vv.keyboard = false; vv.height = innerHeight; vv.dispatchEvent(new Event('resize')); });
          await page.waitForTimeout(50);
          check(await page.evaluate(() => document.getElementById('reportPickPanel').style.bottom === ''), label + ' panel returns to its place when the keyboard closes');
          await page.click('.rpsClose');
        }
        console.log('PASS ' + label);
      } catch (error) { await page.screenshot({ path: path.join(OUT, 'failure-' + label + '.png') }).catch(() => {}); throw error; }
      finally { await page.close(); }
    }

    // Review defects P1–P4 (Codex, PR #104 head 19d0fa1): stale popup confirm, late GPS, lookup after cancel, edge popups.
    for (const [width, height, touch] of [[1440, 900, false], [390, 844, true], [844, 390, true]].filter(([w]) => !widths || widths.includes(w))) {
      const { page, label } = await openPage(browser, origin, width, height, touch);
      try { await reviewDefects(page, label + ' review', touch, width, height); console.log('PASS ' + label + ' review'); }
      catch (error) { await page.screenshot({ path: path.join(OUT, 'failure-' + label + '-review.png') }).catch(() => {}); throw error; }
      finally { await page.close(); }
    }
    for (const [width, height, touch] of [[1440, 900, false], [360, 800, true]].filter(([w]) => !widths || widths.includes(w))) {
      const { page, label } = await openPage(browser, origin, width, height, touch, { sdk: 'delay' });
      try {
        // P3: × while the SDK is still loading for a tap lookup: no coord2Address call once it loads.
        await tapMap(page, touch, 20); await settle(page);
        check(page.sdkRequests.length === 1, label + ' tap lookup started the SDK load', page.sdkRequests.length);
        await page.click('.rpsClose');
        await page.waitForTimeout(2000);
        const t = await temp(page);
        check(t.coords === 0 && t.temps === 0 && t.popups === 0, label + ' P3 cancel during SDK load sends no reverse lookup', t);
        // Two settled taps after the load: each is asked once (2 calls), and the popup shows the newest point.
        await page.click('#reportToggleBtn');
        await tapMap(page, touch, -20); await settle(page);
        await tapMap(page, touch, 30, 30); await settle(page);
        await page.waitForFunction(() => document.querySelector('.rpsPopAddr') && document.querySelector('.rpsPopAddr').textContent !== '주소 확인 중…', null, { timeout: 5000 });
        const u = await temp(page), picked = await page.evaluate(() => reportPicked);
        check(u.coords === 2 && u.pop.addr === '도로명 ' + picked.lat.toFixed(5), label + ' P3 after the load: one lookup per settled tap, newest address shown', u);
        console.log('PASS ' + label);
      } catch (error) { await page.screenshot({ path: path.join(OUT, 'failure-' + label + '.png') }).catch(() => {}); throw error; }
      finally { await page.close(); }
    }

    // Kakao outages on a PC and a phone: SDK blocked, SDK without kakao.maps, callbacks never answered, and no key at all.
    for (const [width, height, touch] of [[1440, 900, false], [360, 800, true]]) {
      for (const sdk of ['fail', 'broken']) {
        const { page, label } = await openPage(browser, origin, width, height, touch, { sdk });
        try {
          await search(page, '주남저수지');
          let s = await state(page);
          check(s.note === '검색하지 못했습니다. 지도에서 직접 지정해 주세요.' && s.listHidden && s.requests === 0, label + ' SDK failure shows a short message', s);
          await search(page, '주남저수지');
          check(page.sdkRequests.length === 2, label + ' next Enter retries the SDK load', page.sdkRequests.length);
          await shot(page, label, 'error');
          await fallbackStillWorks(page, label, touch);
          console.log('PASS ' + label);
        } catch (error) { await page.screenshot({ path: path.join(OUT, 'failure-' + label + '.png') }).catch(() => {}); throw error; }
        finally { await page.close(); }
      }
      const slow = await openPage(browser, origin, width, height, touch);
      try {
        const input = slow.page.locator('.rpsForm input');
        await input.fill('응답없음'); await input.press('Enter');
        const started = Date.now();
        await slow.page.waitForFunction(() => document.querySelector('.rpsNote').textContent.startsWith('검색하지'), null, { timeout: 12000 });
        check(Date.now() - started >= 7000, slow.label + ' unanswered Kakao call times out with the failure message', Date.now() - started);
        await fallbackStillWorks(slow.page, slow.label + ' timeout', touch);
        console.log('PASS ' + slow.label + ' timeout');
      } finally { await slow.page.close(); }
      const off = await openPage(browser, origin, width, height, touch, { key: false });
      try {
        const gps = await rect(off.page, '#reportGpsPickBtn'), panel = await rect(off.page, '#reportPickPanel');
        check(!(await off.page.$('.rpsForm')) && gps.visible && panel.w <= 248, off.label + ' empty key hides only the search box', { gps, panel });
        check(off.page.sdkRequests.length === 0, off.label + ' empty key never loads the Kakao SDK');
        await fallbackStillWorks(off.page, off.label, touch);
        const t = await temp(off.page);
        check(off.page.sdkRequests.length === 0 && t.coords === 0 && t.pop.addr === '주소를 확인할 수 없습니다. 좌표로 제보합니다.', off.label + ' empty key: tap popup uses coordinates, no lookup', t);
        console.log('PASS ' + off.label);
      } finally { await off.page.close(); }
    }
  } finally { await browser.close(); }
  check(errors.length === 0, 'no browser JavaScript errors', errors);
  check(network.missingCache.length === 0, 'all dependencies cached; no external requests continued', network);
})().catch(error => { errors.push(error.stack); process.exitCode = 1; console.error(error); }).finally(() => {
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({ passed: checks.length, failed: errors.length, checks, errors, network, scope: 'Actual Chrome and Leaflet; synthetic report API, GPS, tiles, Kakao Maps SDK and keyboard; no external requests' }, null, 2));
  server.close(); console.log('PASS checks: ' + checks.length + '; errors: ' + errors.length + (SOFT ? '; soft failures: ' + softFailed.length : ''));
});
