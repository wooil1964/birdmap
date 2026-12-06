/* Actual Leaflet/mobile-sheet regression with synthetic publication, GPS and tiles.
 * Run: PLAYWRIGHT_MODULE=... CHROME_PATH=... POPUP_DEPENDENCY_CACHE=... node docs/current-location/popup-regression.cjs
 * POPUP_DEPENDENCY_CACHE contains original dependency bytes named sha256(URL).
 * No external request is continued; missing cached dependencies fail the run. */
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const assert = require('node:assert/strict'), { createHash } = require('node:crypto');
const pw = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const ROOT = path.resolve(process.env.POPUP_TEST_ROOT || path.join(__dirname, '../..'));
const OUT = path.resolve(process.env.POPUP_TEST_OUTPUT || path.join(ROOT, '.ci-results/popup-regression'));
// Validated against the PR base and approval ledgers before any page opens; never read back from the page.
// POPUP_TEST_ROOT may point at another checkout for manual comparisons; the guard applies to this repository only.
const guard = require('../site-data-guard/guard.cjs'), GUARDED = ROOT === path.resolve(__dirname, '../..');
const SITE_COUNT = GUARDED ? guard.expected().siteData.length : 0;
const CACHE = process.env.POPUP_DEPENDENCY_CACHE;
assert.ok(CACHE && fs.statSync(CACHE).isDirectory(), 'POPUP_DEPENDENCY_CACHE must name an existing URL-hash cache');
fs.mkdirSync(OUT, { recursive: true });
// Reuse the existing synthetic public-state fixture without executing its browser runner.
const harness = fs.readFileSync(path.join(ROOT, 'docs/p1-publication-final-audit/browser/publication_chrome_final_r4.mjs'), 'utf8');
const hook = harness.match(/function hook\(\)\{[\s\S]*?\r?\n\}\r?\n\r?\nclass CDP/);
assert.ok(hook, 'existing publication fixture is available');
const fixture = hook[0].replace(/\r?\n\r?\nclass CDP$/, '');
const checks = [], errors = [], network = { local: 0, cached: 0, syntheticTiles: 0, blocked: 0, continuedExternal: 0, missingCache: [] };
const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const CDN = new Set(['cdn.jsdelivr.net', 'code.jquery.com', 'cdnjs.cloudflare.com', 'netdna.bootstrapcdn.com']);
const mime = p => ({ '.html': 'text/html;charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf' })[path.extname(p)] || 'application/octet-stream';
let browser;
const server = http.createServer((req, res) => {
  try {
    const u = new URL(req.url, 'http://local'), file = path.resolve(ROOT, '.' + (u.pathname === '/' ? '/index.html' : decodeURIComponent(u.pathname)));
    if (req.method !== 'GET' || !file.startsWith(ROOT + path.sep)) throw Error('blocked');
    res.writeHead(200, { 'Content-Type': mime(file), 'Cache-Control': 'no-store' }); res.end(fs.readFileSync(file));
  } catch { res.writeHead(404); res.end(); }
});
function check(value, name, evidence) { assert.ok(value, name + (evidence ? ': ' + JSON.stringify(evidence) : '')); checks.push({ name, ...(evidence ? { evidence } : {}) }); }
function syntheticReportFixture() {
  const old = window.fetch.bind(window), m = window.__mock;
  // Real /reports/approved spots use the root report ID, which is also in their history.
  m.approved = [m.spot({ id: 'popup-report', history: [{ id: 'popup-report', species: ['직박구리'], date: new Date().toISOString().slice(0, 10), reporter: '합성검증' }] })];
  window.fetch = (input, options = {}) => {
    const u = new URL(String(input), location.href);
    if (u.hostname.endsWith('workers.dev') && u.pathname === '/reports/search') {
      const offset = Number(u.searchParams.get('offset') || 0), reports = offset ? [] : [{ id: 'popup-report', species: ['직박구리'], date: new Date().toISOString().slice(0, 10), reporter: '합성검증', locationHidden: false, target: { kind: 'spot', spotId: 'popup-report' } }];
      return Promise.resolve(new Response(JSON.stringify({ ok: true, serverTime: new Date().toISOString(), offset, limit: 20, total: 1, hasMore: false, reports, publication: { contract: 'publication-v1', epoch: m.epoch, revision: m.revision, projection: 'nonbreeding-location-v2-autopublic-v1', nonce: u.searchParams.get('nonce') } }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }));
    }
    return old(input, options);
  };
}
async function snapshot(page) {
  return page.evaluate(() => {
    const p = window.__popup, node = p.getElement(), r = node && node.getBoundingClientRect(), descriptor = Object.getOwnPropertyDescriptor(p.options, 'autoPan');
    return { own: !!descriptor, descriptor: descriptor || null, value: p.options.autoPan, offset: Object.getOwnPropertyDescriptor(p.options, 'offset') || null, tag: !!node && node.classList.contains('birdmap-gps-tag'), gps: !!node && node.classList.contains('birdmap-gps-popup'), sheet: !!node && node.classList.contains('birdmap-mobile-popup'), width: r && r.width, height: r && r.height, top: r && r.top, bottom: r && r.bottom };
  });
}
function sameOptions(actual, expected) { return actual.own === expected.own && actual.value === expected.value && JSON.stringify(actual.descriptor) === JSON.stringify(expected.descriptor) && actual.gps === expected.gps
  && JSON.stringify(actual.offset) === JSON.stringify(expected.offset) && !actual.tag && !expected.tag; }
async function openSite(page, siteId = '195') {
  await page.evaluate(siteId => {
    birdmapLocation.clear();
    const s = siteData.find(s => s.id === siteId), marker = window[s.markerVar], map = map_7010a44f6ac2025090f0fe07508ed485;
    marker.addTo(map); map.setView(marker.getLatLng(), 13, { animate: false }); marker.openPopup();
    window.__popup = marker.getPopup(); window.__marker = marker;
  }, siteId);
  await page.waitForTimeout(450);
}
// Real marker clicks must place the geographic anchor above the measured fixed sheet once,
// without changing coordinates, zoom, or taking control again after a user pans.
async function mobileMarkerPanRegression(page, label, width) {
  if (![320, 360, 390, 844].includes(width)) return;
  const original = await page.evaluate(() => {
    birdmapLocation.clear(); map_7010a44f6ac2025090f0fe07508ed485.closePopup(); setBirdmapPanelOpen(false);
    return ['195', '114'].map(id => {
      const s = siteData.find(s => s.id === id), m = window[s.markerVar];
      return { id, point: m.getLatLng(), anchor: m.options.icon.options.iconAnchor };
    });
  });
  async function clickSite(id) {
    const click = await page.evaluate(id => {
      const s = siteData.find(s => s.id === id), marker = window[s.markerVar], map = map_7010a44f6ac2025090f0fe07508ed485;
      marker.addTo(map); map.setView(marker.getLatLng(), 13, { animate: false });
      const c = map.getContainer().getBoundingClientRect(), sheet = map._popup?.getElement(), r = sheet?.classList.contains('birdmap-mobile-popup') && sheet.getBoundingClientRect();
      const p = map.latLngToContainerPoint(marker.getLatLng()), target = L.point(map.getSize().x * .63, r ? r.top - c.top - 65 : map.getSize().y * .58);
      map.panBy(p.subtract(target), { animate: false });
      const b = marker.getElement().getBoundingClientRect();
      window.__marker = marker;
      return { x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2 };
    }, id);
    await page.mouse.click(click.x, click.y);
    await page.waitForFunction(() => map_7010a44f6ac2025090f0fe07508ed485._popup === __marker.getPopup());
    await page.evaluate(() => { window.__popup = __marker.getPopup(); });
    await page.waitForTimeout(150);
  }
  async function aligned(name) {
    const v = await page.evaluate(() => {
      const map = map_7010a44f6ac2025090f0fe07508ed485, c = map.getContainer().getBoundingClientRect(), r = __popup.getElement().getBoundingClientRect(), p = map.latLngToContainerPoint(__marker.getLatLng());
      return { x: p.x, y: p.y, targetX: (r.left + r.right) / 2 - c.left, targetY: r.top - c.top - 30,
        gap: r.top - c.top - p.y, zoom: map.getZoom(), sheet: { left: r.left, top: r.top, right: r.right, height: r.height }, map: { left: c.left, top: c.top, width: c.width, height: c.height } };
    });
    check(Math.abs(v.x - v.targetX) <= 2 && Math.abs(v.y - v.targetY) <= 2 && v.zoom === 13,
      label + ' ' + name + ' marker is centered 30px above the actual sheet without zooming', v);
    return v;
  }
  await clickSite('195'); await aligned('first click');
  await page.screenshot({ path: path.join(OUT, 'marker-above-sheet-first-' + label + '.png') });
  const drag = await page.evaluate(() => {
    const m = map_7010a44f6ac2025090f0fe07508ed485, c = m.getContainer(), r = c.getBoundingClientRect(), s = __popup.getElement().getBoundingClientRect(), p = m.project(m.getCenter(), m.getZoom());
    const clear = (x, y) => { const n = document.elementFromPoint(x, y); return n && c.contains(n) && !n.closest('.leaflet-control,.leaflet-marker-icon,.leaflet-popup,#topUiWrap,#birdmapPanel,#birdmapGps,.birdmap-basemap'); };
    for (const y of [s.top - 60, s.top - 95, s.top - 130]) for (const x of [r.left + r.width * .25, r.left + r.width * .65]) {
      if (clear(x, y) && clear(x + 37, y - 19)) return { x, y, before: { x: p.x, y: p.y } };
    }
    return null;
  });
  check(!!drag, label + ' an unobstructed map area is available for a real user drag', drag);
  await page.mouse.move(drag.x, drag.y); await page.mouse.down(); await page.mouse.move(drag.x + 37, drag.y - 19, { steps: 8 }); await page.mouse.up();
  await page.waitForTimeout(700); // Let Leaflet's normal drag inertia finish before checking for later recentering.
  const panned = await page.evaluate(() => { const m = map_7010a44f6ac2025090f0fe07508ed485, p = m.project(m.getCenter(), m.getZoom()); return { x: p.x, y: p.y }; });
  check(Math.hypot(panned.x - drag.before.x, panned.y - drag.before.y) > 8, label + ' real map drag moves away from selection alignment', { before: drag.before, panned });
  await page.waitForTimeout(850);
  const afterPan = await page.evaluate(() => { const m = map_7010a44f6ac2025090f0fe07508ed485, p = m.project(m.getCenter(), m.getZoom()); return { x: p.x, y: p.y }; });
  check(Math.abs(afterPan.x - panned.x) <= 1 && Math.abs(afterPan.y - panned.y) <= 1, label + ' later manual pan is not pulled back', { panned, afterPan });
  await clickSite('114'); await aligned('another marker click');
  await page.screenshot({ path: path.join(OUT, 'marker-above-sheet-other-' + label + '.png') });
  await page.evaluate(() => map_7010a44f6ac2025090f0fe07508ed485.closePopup());
  await clickSite('114'); await aligned('reopened marker click');
  await page.screenshot({ path: path.join(OUT, 'marker-above-sheet-reopen-' + label + '.png') });
  // The sheet schedules its one frame before these microtasks run. A later gesture or GPS
  // request must cancel/skip that pending pan rather than win the viewport back in the frame.
  for (const kind of ['input', 'GPS']) {
    await page.evaluate(kind => {
      const m = map_7010a44f6ac2025090f0fe07508ed485; m.closePopup();
      m.once('popupopen', e => queueMicrotask(() => {
        m.stop();
        const originalPan = m.panBy, pans = [];
        m.panBy = function () { pans.push(Array.from(arguments[0])); return originalPan.apply(this, arguments); };
        if (kind === 'input') m.getContainer().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Shift' }));
        else {
          const p = e.popup._source.getLatLng(), target = { layer: e.popup._source, point: { lat: p.lat, lng: p.lng }, label: '합성 공개 목적지' };
          birdmapLocation.guide(() => target, e.popup);
        }
        const p = m.project(m.getCenter(), m.getZoom());
        window.__selectionRace = { originalPan, pans, before: { x: p.x, y: p.y }, zoom: m.getZoom() };
      }));
    }, kind);
    await page.evaluate(() => {
      const m = map_7010a44f6ac2025090f0fe07508ed485, s = siteData.find(s => s.id === '195'), marker = window[s.markerVar];
      marker.addTo(m); m.setView(marker.getLatLng(), 13, { animate: false }); marker.openPopup();
      window.__marker = marker; window.__popup = marker.getPopup();
    });
    await page.waitForTimeout(150);
    const race = await page.evaluate(() => {
      const m = map_7010a44f6ac2025090f0fe07508ed485, r = __selectionRace, p = m.project(m.getCenter(), m.getZoom()); m.panBy = r.originalPan;
      return { before: r.before, after: { x: p.x, y: p.y }, pans: r.pans, zoomBefore: r.zoom, zoomAfter: m.getZoom(), guiding: birdmapLocation.state().guiding };
    });
    check(race.pans.length === 0 && race.zoomBefore === race.zoomAfter && Math.abs(race.before.x - race.after.x) <= 1 && Math.abs(race.before.y - race.after.y) <= 1 && (kind !== 'GPS' || race.guiding),
      label + ' ' + kind + ' started after sheet layout wins over the pending selection pan', race);
    await page.evaluate(() => birdmapLocation.clear());
  }
  await openSite(page, '114');
  await start(page);
  const guide = await page.evaluate(() => {
    const m = map_7010a44f6ac2025090f0fe07508ed485, p = m.project(m.getCenter(), m.getZoom());
    window.__selectionGuideMoves = 0; window.__selectionGuideMove = () => __selectionGuideMoves++; m.on('movestart', __selectionGuideMove);
    return { x: p.x, y: p.y, zoom: m.getZoom() };
  });
  await page.getByRole('button', { name: '상세정보 펼치기', exact: true }).click();
  await page.waitForTimeout(200);
  const held = await page.evaluate(() => {
    const m = map_7010a44f6ac2025090f0fe07508ed485, p = m.project(m.getCenter(), m.getZoom()); m.off('movestart', __selectionGuideMove);
    return { x: p.x, y: p.y, zoom: m.getZoom(), moves: __selectionGuideMoves, guiding: birdmapLocation.state().guiding };
  });
  check(held.guiding && held.moves === 0 && held.zoom === guide.zoom && Math.abs(held.x - guide.x) <= 1 && Math.abs(held.y - guide.y) <= 1,
    label + ' opening details during active GPS makes no selection pan', { guide, held });
  const unchanged = await page.evaluate(() => ['195', '114'].map(id => {
    const s = siteData.find(s => s.id === id), m = window[s.markerVar]; return { id, point: m.getLatLng(), anchor: m.options.icon.options.iconAnchor };
  }));
  check(JSON.stringify(original) === JSON.stringify(unchanged), label + ' marker coordinates and icon anchors remain unchanged', { original, unchanged });
  await page.evaluate(() => { birdmapLocation.clear(); map_7010a44f6ac2025090f0fe07508ed485.closePopup(); });
}
async function start(page, pending = false, position = null) {
  const before = await page.evaluate(() => __mock.geo.length);
  await page.getByRole('button', { name: '내 위치 찾기', exact: true }).click();
  await page.waitForFunction(n => __mock.geo.length > n, before);
  if (pending) return;
  await page.evaluate(position => { const p = __popup._source.getLatLng(); __mock.geo.at(-1).ok({ coords: position || { latitude: p.lat + 0.002, longitude: p.lng + 0.002, accuracy: 25 }, timestamp: Date.now() }); }, position);
  await page.waitForSelector('.birdmap-gps-guide');
  await page.waitForTimeout(100);
}
async function stopButton(page) {
  const more = page.getByRole('button', { name: '위치 도구 열기', exact: true });
  if (await more.isVisible()) await more.click();
  await page.getByRole('button', { name: '안내 종료', exact: true }).click();
}
async function restored(page, name, baseline) {
  const state = await snapshot(page);
  check(sameOptions(state, baseline), name + ' restores exact own descriptor and GPS class', { before: baseline, after: state });
  check(await page.evaluate(() => !birdmapLocation.state().guiding && !document.querySelector('.birdmap-gps-guide')), name + ' ends guidance');
}
async function layout(page, name) {
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ' no horizontal page overflow');
  const state = await snapshot(page);
  if (state.sheet) check(state.top >= -1 && state.bottom <= await page.evaluate(() => innerHeight + 1), name + ' sheet remains within viewport', state);
  check(await page.evaluate(() => { const r = document.querySelector('#birdmapGpsLocate').getBoundingClientRect(); return r.width >= 44 && r.height >= 44 && r.left >= 0 && r.right <= innerWidth; }), name + ' GPS control remains usable');
}
// Verify a site opens compact, expands, and folds back without hiding its title.
async function compactSiteSheet(page, label) {
  const start = await page.evaluate(() => {
    const node = __popup.getElement(); if (!node.classList.contains('birdmap-mobile-popup')) return null;
    const vh = visualViewport ? visualViewport.height : innerHeight, title = document.getElementById('mapTitleBox').getBoundingClientRect();
    const low = Math.min(180, vh * .45), high = Math.max(180, Math.min(vh - 80, vh - title.bottom - 16));
    const small = Math.min(240, Math.max(180, innerHeight * .30)), button = node.querySelector('.birdmap-popup-actions button:first-child');
    return { height: node.getBoundingClientRect().height, compact: Math.round(Math.max(low, Math.min(high, small))),
      max: Math.round(high), label: button.textContent, expanded: button.getAttribute('aria-expanded') };
  });
  if (!start) return;
  check(Math.abs(start.height - start.compact) <= 2 && start.height <= 241 && start.label === '펼치기' && start.expanded === 'false',
    label + ' initial site popup is compact', start);
  await page.getByRole('button', { name: '상세정보 펼치기', exact: true }).click();
  const full = await page.evaluate(() => ({ height: __popup.getElement().getBoundingClientRect().height,
    label: __popup.getElement().querySelector('.birdmap-popup-actions button:first-child').textContent }));
  check(Math.abs(full.height - start.max) <= 2 && full.height >= start.height && full.label === '접기', label + ' site popup expands', full);
  await page.evaluate(() => { const n = __popup.getElement().querySelector('.leaflet-popup-content'); n.scrollTop = n.scrollHeight; });
  await page.getByRole('button', { name: '상세정보 접기', exact: true }).click();
  const folded = await page.evaluate(() => ({ height: __popup.getElement().getBoundingClientRect().height,
    label: __popup.getElement().querySelector('.birdmap-popup-actions button:first-child').textContent,
    scroll: __popup.getElement().querySelector('.leaflet-popup-content').scrollTop }));
  check(Math.abs(folded.height - start.compact) <= 2 && folded.label === '펼치기' && folded.scroll === 0,
    label + ' site popup refolds with top details visible', folded);
}
// Both GPS endpoints and the distance label must be on the map and outside the folded details.
async function guideView(page) {
  return page.evaluate(() => {
    const node = __popup.getElement(), r = node.getBoundingClientRect(), m = map_7010a44f6ac2025090f0fe07508ed485, c = m.getContainer().getBoundingClientRect();
    const d = document.querySelector('.birdmap-gps-dot').getBoundingClientRect(), p = m.latLngToContainerPoint(__popup._source.getLatLng()), t = document.querySelector('.birdmap-gps-distance').getBoundingClientRect();
    const cover = (a, b) => a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
    const dest = { left: c.left + p.x - 1, right: c.left + p.x + 1, top: c.top + p.y - 1, bottom: c.top + p.y + 1 };
    const inMap = b => b.left >= c.left && b.right <= c.right && b.top >= c.top && b.bottom <= c.bottom;
    const recent = document.querySelector('#recentReportsBox'), rr = recent && recent.getClientRects().length && getComputedStyle(recent).display !== 'none' ? recent.getBoundingClientRect() : null;
    return { compact: node.classList.contains('birdmap-gps-compact'), height: Math.round(r.height), top: r.top, bottom: r.bottom, wrapper: getComputedStyle(node.querySelector('.leaflet-popup-content-wrapper')).display,
      bar: node.querySelector('.birdmap-report-location-bar button')?.textContent || null, sheetToggle: node.querySelector('.birdmap-popup-actions button:first-child')?.textContent || null,
      dotIn: inMap(d), destIn: inMap(dest), dotCovered: cover(d, r), destCovered: cover(dest, r), labelCovered: cover(t, r), recentOverlap: !!rr && cover(r, rr) && !node.classList.contains('birdmap-mobile-popup'),
      guiding: birdmapLocation.state().guiding, line: !!document.querySelector('.birdmap-gps-guide'), dot: !!document.querySelector('.birdmap-gps-dot') };
  });
}
// Desktop: the open popup shrinks to the species/site name tag, clear of the line; marker or tag reopens it.
async function tagView(page) {
  return page.evaluate(() => {
    const node = __popup.getElement(), r = node.getBoundingClientRect(), m = map_7010a44f6ac2025090f0fe07508ed485, c = m.getContainer().getBoundingClientRect();
    const d = document.querySelector('.birdmap-gps-dot').getBoundingClientRect(), p = m.latLngToContainerPoint(__popup._source.getLatLng());
    const a = { x: c.left + p.x, y: c.top + p.y }, b = { x: (d.left + d.right) / 2, y: (d.top + d.bottom) / 2 };
    let lineCovered = false;
    for (let i = 0; i <= 200; i++) { const x = a.x + (b.x - a.x) * i / 200, y = a.y + (b.y - a.y) * i / 200; if (x > r.left && x < r.right && y > r.top && y < r.bottom) lineCovered = true; }
    const button = node.querySelector('.birdmap-gps-tag-button');
    return { tagged: node.classList.contains('birdmap-gps-tag'), name: button && getComputedStyle(button).display !== 'none' ? button.textContent : null, width: Math.round(r.width),
      lineCovered, tagInMap: r.left >= c.left && r.right <= c.right && r.top >= c.top && r.bottom <= c.bottom, geo: __mock.geo.length };
  });
}
async function desktopView(page) { return { ...(await guideView(page)), ...(await tagView(page)) }; }
function tagClear(v, name) { return v.tagged && v.name === name && v.wrapper === 'none' && v.height <= 40 && v.tagInMap && guideVisible(v) && !v.lineCovered; }
async function clickMarker(page) {
  const p = await page.evaluate(() => { const r = __popup._source.getElement().getBoundingClientRect(); return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 }; });
  await page.mouse.click(p.x, p.y); await page.waitForTimeout(150);
}
async function desktopTag(page, label, name) {
  let v = await desktopView(page);
  check(tagClear(v, name), label + ' desktop popup shrinks to the name tag clear of the guide', v);
  const geo = v.geo;
  for (let round = 1; round <= 2; round++) {
    await clickMarker(page); v = await desktopView(page);
    check(!v.tagged && v.wrapper !== 'none' && v.guiding && v.line, label + ' same marker reopens details during guide #' + round, v);
    await clickMarker(page); v = await desktopView(page);
    check(tagClear(v, name), label + ' same marker refolds to the name tag #' + round, v);
    await page.getByRole('button', { name: name + ' 상세정보 보기', exact: true }).click(); await page.waitForTimeout(150); v = await desktopView(page);
    check(!v.tagged && v.wrapper !== 'none' && v.guiding && v.line, label + ' name tag click reopens details #' + round, v);
    await clickMarker(page); v = await desktopView(page);
    check(tagClear(v, name), label + ' marker refolds after a tag reopen #' + round, v);
  }
  check(v.geo === geo, label + ' reopen/refold makes no new GPS request', { before: geo, after: v.geo });
  await page.screenshot({ path: path.join(OUT, 'desktop-tag-' + label.replace(/\W+/g, '-') + '.png') });
}
// Near, just-north and diagonal users; then another marker gets its normal details and ends the guide cleanly.
async function desktopTagScenarios(page, label) {
  if (await page.evaluate(() => matchMedia('(max-width:700px), (hover:none) and (pointer:coarse) and (max-width:1023px) and (max-height:500px)').matches)) return;
  for (const [kind, dlat, dlng] of [['near', 0.0003, 0], ['north', 0.004, 0], ['south-east', -0.003, 0.004]]) {
    await openSite(page); const baseline = await snapshot(page);
    const name = await page.evaluate(() => siteData.find(s => s.id === '195').name);
    const position = await page.evaluate(([dlat, dlng]) => { const p = __marker.getLatLng(); return { latitude: p.lat + dlat, longitude: p.lng + dlng, accuracy: 25 }; }, [dlat, dlng]);
    // A 30 m line is a few pixels long, so wait for it to exist rather than to look visible.
    await start(page, true); await page.evaluate(position => __mock.geo.at(-1).ok({ coords: position, timestamp: Date.now() }), position);
    await page.waitForSelector(".birdmap-gps-guide", { state: "attached" }); await page.waitForTimeout(150);
    const v = await desktopView(page);
    check(tagClear(v, name), label + ' ' + kind + ' user: tag clears the dot, line and distance', v);
    await page.screenshot({ path: path.join(OUT, 'desktop-tag-' + kind + '-' + label + '.png') });
    if (kind !== 'south-east') { await page.evaluate(() => birdmapLocation.clear()); await restored(page, label + ' ' + kind + ' clear', baseline); continue; }
    const other = await page.evaluate(() => {
      const old = __popup, marker = window[siteData.find(s => s.id === '114').markerVar], node = old.getElement();
      marker.openPopup(); const next = marker.getPopup().getElement();
      return { guiding: birdmapLocation.state().guiding, oldTag: !!node && node.classList.contains('birdmap-gps-tag'), oldButton: !!node && !!node.querySelector('.birdmap-gps-tag-button'),
        open: map_7010a44f6ac2025090f0fe07508ed485._popup === marker.getPopup(), nextTag: next.classList.contains('birdmap-gps-tag'), nextWrapper: getComputedStyle(next.querySelector('.leaflet-popup-content-wrapper')).display };
    });
    check(!other.guiding && !other.oldTag && !other.oldButton && other.open && !other.nextTag && other.nextWrapper !== 'none', label + ' another marker during guide opens its normal details', other);
    check(sameOptions(await snapshot(page), baseline), label + ' another marker restores the guided popup options');
    await page.evaluate(() => { birdmapLocation.clear(); map_7010a44f6ac2025090f0fe07508ed485.closePopup(); });
  }
}
function guideVisible(state) { return state.guiding && state.line && state.dot && state.dotIn && state.destIn && !state.dotCovered && !state.destCovered && !state.labelCovered; }
// Report-ID cards (species links in site history, recent 15) are not mobile sheets; they fold into their own bar.
async function reportCardFold(page, label) {
  const mobile = await page.evaluate(() => matchMedia('(max-width:700px), (hover:none) and (pointer:coarse) and (max-width:1023px) and (max-height:500px)').matches);
  let state = await guideView(page);
  if (!mobile) {
    check(!state.compact && state.bar === null, label + ' desktop report card has no mobile bar', state);
    await desktopTag(page, label + ' report card', '직박구리');
    check(await page.evaluate(() => openPublicReportLocation('popup-report', '직박구리')), label + ' same report click is handled');
    const v = await desktopView(page);
    check(!v.tagged && v.wrapper !== 'none' && v.guiding && v.line, label + ' same report click reopens the card and keeps the guide', v);
    return;
  }
  check(state.compact && state.height <= 72 && state.wrapper === 'none' && state.bar === '정보 보기' && !state.recentOverlap, label + ' report card folds into a small bottom bar', state);
  check(guideVisible(state), label + ' report guide endpoints, line and distance stay clear', state);
  for (let round = 1; round <= 2; round++) {
    await page.getByRole('button', { name: '제보 위치 정보 보기', exact: true }).click();
    state = await guideView(page);
    check(!state.compact && state.wrapper !== 'none' && state.bar === '접기' && state.guiding && state.line, label + ' report details reopen during guide #' + round, state);
    await page.getByRole('button', { name: '제보 위치 정보 접기', exact: true }).click();
    state = await guideView(page);
    check(state.compact && state.bar === '정보 보기' && guideVisible(state), label + ' report fold returns to the guide view #' + round, state);
  }
  await page.screenshot({ path: path.join(OUT, 'report-guide-' + label + '.png') });
}
// Ordinary report spot and fixed red point popups are mobile sheets with the same 64px bar.
async function sheetPathFold(page, label, kind) {
  const opened = await page.evaluate(kind => {
    birdmapLocation.clear(); const m = map_7010a44f6ac2025090f0fe07508ed485; m.closePopup();
    const s = siteSpotData[0];
    if (kind === 'fixed' && !siteSpotLayers[0]) { openReportEntry({ kind: 'fixed', spotId: s.id, lat: s.lat, lon: s.lon }, true); m.closePopup(); }
    const layer = kind === 'report' ? reportSpotLayers['popup-report'] : siteSpotLayers[0];
    if (!layer) return false;
    if (!m.hasLayer(layer)) layer.addTo(m);
    m.setView(layer.getLatLng(), 13, { animate: false }); layer.openPopup();
    window.__popup = layer.getPopup(); window.__marker = layer;
    return !!__popup.getElement().querySelector(kind === 'report' ? '[data-location-report]' : '[data-location-fixed]');
  }, kind);
  check(opened, label + ' ' + kind + ' popup offers GPS guidance');
  await page.waitForTimeout(450);
  const baseline = await snapshot(page);
  await start(page);
  let state = await guideView(page);
  check(state.compact === baseline.sheet && (baseline.sheet ? state.height === 64 && guideVisible(state) : state.guiding && state.line && state.dotIn && state.destIn), label + ' ' + kind + ' popup folds on mobile and keeps the guide visible', state);
  if (!baseline.sheet) await desktopTag(page, label + ' ' + kind, await page.evaluate(kind => kind === 'report' ? '직박구리' : siteSpotData[0].species.join(' · '), kind));
  if (baseline.sheet) {
    await page.getByRole('button', { name: '상세정보 펼치기', exact: true }).click();
    await page.getByRole('button', { name: '상세정보 접기', exact: true }).click();
    state = await guideView(page);
    check(state.compact && state.height === 64 && guideVisible(state), label + ' ' + kind + ' sheet refolds to the guide view', state);
  }
  await stopButton(page); await restored(page, label + ' ' + kind + ' stop', baseline);
  await page.evaluate(() => { birdmapLocation.clear(); map_7010a44f6ac2025090f0fe07508ed485.closePopup(); });
}
async function compactAndSparkle(page, label, baseline) {
  const state = await page.evaluate(() => {
    const sheet = __popup.getElement(), dot = document.querySelector('.birdmap-gps-dot'), toggle = sheet.querySelector('.birdmap-popup-actions button:first-child');
    return { compact: sheet.classList.contains('birdmap-gps-compact'), height: sheet.getBoundingClientRect().height, reopen: toggle?.textContent, animation: getComputedStyle(dot).animationName, running: dot.getAnimations().some(a => a.playState === 'running') };
  });
  check(state.animation === 'birdmapGpsSparkle' && state.running, label + ' current location visibly sparkles', state);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  check(await page.evaluate(() => getComputedStyle(document.querySelector('.birdmap-gps-dot')).animationName === 'none'), label + ' reduced motion stops sparkle');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  check(state.compact === baseline.sheet, label + ' only mobile guidance compacts the sheet', state);
  if (baseline.sheet) {
    check(state.height === 64 && state.reopen === '펼치기', label + ' mobile guide leaves a 64px reopen bar', state);
    check(guideVisible(await guideView(page)), label + ' site guide endpoints, line and distance stay clear', await guideView(page));
    await page.getByRole('button', { name: '상세정보 펼치기', exact: true }).click();
    const reopened = await snapshot(page);
    check(await page.evaluate(() => !__popup.getElement().classList.contains('birdmap-gps-compact') && birdmapLocation.state().guiding), label + ' user reopen preserves the live guide');
    check(Math.abs(reopened.height - baseline.height) <= 2, label + ' user reopen restores previous sheet height', { before: baseline, after: reopened });
    await page.getByRole('button', { name: '상세정보 접기', exact: true }).click();
    const refolded = await guideView(page);
    check(refolded.compact && refolded.height === 64 && guideVisible(refolded), label + ' site sheet 접기 returns to the guide view', refolded);
    await page.getByRole('button', { name: '상세정보 펼치기', exact: true }).click();
    check((await guideView(page)).sheetToggle === '접기', label + ' repeated reopen offers 접기 again');
  } else {
    const desktop = await guideView(page);
    check(desktop.guiding && desktop.line && desktop.dotIn && desktop.destIn && !desktop.compact, label + ' desktop guide keeps both endpoints on the map', desktop);
    await desktopTag(page, label + ' site', await page.evaluate(() => siteData.find(s => s.id === '195').name));
  }
}
async function desktopBounds(page, name, panel = false) {
  await page.waitForTimeout(450);
  const bounds = await page.evaluate(() => {
    const p = __popup.getElement().getBoundingClientRect(), g = document.querySelector('#birdmapGps').getBoundingClientRect(), n = document.querySelector('#birdmapPanel'), r = n.getClientRects().length && getComputedStyle(n).display !== 'none' ? n.getBoundingClientRect() : null;
    const area = (a, b) => b ? Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)) : 0;
    return { top: p.top, bottom: p.bottom, left: p.left, right: p.right, width: innerWidth, height: innerHeight, panelOverlap: area(p, r), toolOverlap: area(p, g) };
  });
  check(bounds.top >= -1 && bounds.bottom <= bounds.height + 1 && bounds.left >= -1 && bounds.right <= bounds.width + 1, name + ' popup stays in viewport', bounds);
  if (panel) check(bounds.panelOverlap <= 1, name + ' popup clears filter panel', bounds);
  check(bounds.toolOverlap <= 1, name + ' GPS tools clear ordinary popup', bounds);
  return bounds;
}
// Pin the original reported route, rather than relying on the general site-195 fixture.
async function madoRegressions(page, label, width) {
  if (width !== 1280 && width !== 1024) return;
  await openSite(page, '114');
  const destination = await page.evaluate(() => {
    const site = siteData.find(s => s.id === '114'), node = __popup.getElement(), point = __marker.getLatLng();
    return { id: site.id, name: site.name, title: node.querySelector('h4')?.textContent, buttonId: node.querySelector('[data-location-site]')?.dataset.locationSite, lat: point.lat, lon: point.lng, expectedLat: site.lat, expectedLon: site.lon };
  });
  check(destination.id === '114' && destination.name === '마도' && destination.title === '마도' && destination.buttonId === '114' && destination.lat === destination.expectedLat && destination.lon === destination.expectedLon, label + ' exact Mado 114 destination and marker', destination);
  await page.evaluate(() => setBirdmapPanelOpen(true));
  check(await page.locator('#birdmapPanel').isVisible(), label + ' Mado regression filter panel is open');
  const baseline = await snapshot(page), busan = { latitude: 35.1796, longitude: 129.0756, accuracy: 25 };
  await start(page, false, busan);
  await desktopBounds(page, label + ' Busan to Mado guidance', true);
  await stopButton(page);
  await restored(page, label + ' Busan to Mado stop', baseline);
  const stopped = await desktopBounds(page, label + ' Busan to Mado stopped', true);
  check(stopped.top >= 0, label + ' Busan to Mado stopped top is nonnegative', stopped);
  await page.screenshot({ path: path.join(OUT, 'stopped-mado-' + label + '.png') });
  await start(page, false, busan);
  await page.evaluate(() => { birdmapLocation.setTracking(true); __mock.watches.get(__mock.watchSeq).error({ code: 2 }); });
  const failed = await desktopBounds(page, label + ' Busan to Mado GPS failure', true);
  check(failed.top >= 0, label + ' Busan to Mado GPS failure top is nonnegative', failed);
  await page.evaluate(() => { birdmapLocation.clear(); setBirdmapPanelOpen(false); });
}
async function landscapeToolsRegression(page, label, width) {
  if (width !== 844) return;
  await openSite(page, '114');
  await start(page, false, { latitude: 35.1796, longitude: 129.0756, accuracy: 25 });
  // A verified GPS guide should keep the public marker live while reducing the bottom sheet.
  await page.getByRole('button', { name: '위치 도구 열기', exact: true }).click();
  await page.waitForTimeout(100);
  const bounds = await page.evaluate(() => {
    const sheet = __popup.getElement(), g = document.querySelector('#birdmapGps').getBoundingClientRect(), s = sheet.getBoundingClientRect(), details = document.querySelector('.birdmap-gps-details'), button = sheet.querySelector('.birdmap-popup-actions button:first-child');
    return { toolTop: g.top, toolBottom: g.bottom, sheetTop: s.top, sheetBottom: s.bottom, sheetHeight: s.height, compact: sheet.classList.contains('birdmap-gps-compact'), reopen: button && button.textContent === '펼치기', detailsWidth: details.getBoundingClientRect().width, scrollWidth: details.scrollWidth, clientWidth: details.clientWidth, scrollHeight: details.scrollHeight, clientHeight: details.clientHeight, overflow: getComputedStyle(details).overflowY };
  });
  check(bounds.toolTop >= 0 && bounds.toolBottom <= bounds.sheetTop - 8 && bounds.sheetBottom <= 390, label + ' expanded GPS tools clear compact Mado sheet and viewport', bounds);
  check(bounds.compact && bounds.sheetHeight >= 58 && bounds.sheetHeight <= 72 && bounds.reopen, label + ' Mado bottom sheet is compact with reopen control', bounds);
  check(bounds.clientHeight > 0 && bounds.overflow === 'auto', label + ' landscape GPS details allow scrolling when necessary', bounds);
  check(bounds.detailsWidth >= 260 && bounds.scrollWidth <= bounds.clientWidth, label + ' landscape GPS details retain full width without horizontal scrolling', bounds);
  await page.screenshot({ path: path.join(OUT, 'expanded-tools-mado-' + label + '.png') });
  await page.getByRole('button', { name: '상세정보 펼치기', exact: true }).click();
  check(await page.evaluate(() => !__popup.getElement().classList.contains('birdmap-gps-compact') && birdmapLocation.state().guiding), label + ' manual reopen preserves GPS guide');
  await page.evaluate(() => birdmapCollapseMobilePopupForGps(__popup));
  await page.getByRole('button', { name: '안내 종료', exact: true }).click();
  check(await page.evaluate(() => !birdmapLocation.state().guiding && !!document.querySelector('.birdmap-gps-dot')), label + ' scrolled stop button ends guide and keeps position');
  await page.getByRole('button', { name: '위치 도구 열기', exact: true }).click();
  await page.getByRole('button', { name: '위치 지우기', exact: true }).click();
  check(await page.evaluate(() => !birdmapLocation.state().located && !document.querySelector('.birdmap-gps-dot')), label + ' scrolled clear button removes position');
}
async function followupRegressions(page, label, width) {
  if (width !== 1440 && width !== 1024) return;
  await openSite(page);
  await page.evaluate(() => setBirdmapPanelOpen(true));
  const far = { latitude: 35.1796, longitude: 129.0756, accuracy: 25 };
  await start(page, false, far);
  await desktopBounds(page, label + ' northwestern destination guidance', true);
  await stopButton(page);
  await desktopBounds(page, label + ' far destination stopped', true);
  await page.screenshot({ path: path.join(OUT, 'stopped-northwest-' + label + '.png') });
  await start(page, false, far);
  await page.evaluate(() => { birdmapLocation.setTracking(true); __mock.watches.get(__mock.watchSeq).error({ code: 2 }); });
  await desktopBounds(page, label + ' far destination GPS failure', true);
  await page.evaluate(() => { birdmapLocation.clear(); setBirdmapPanelOpen(false); });
  // Drive the same animated tile style churn as a drag, without real map requests.
  const work = await page.evaluate(async () => {
    const m = map_7010a44f6ac2025090f0fe07508ed485, node = m.getContainer(), original = node.getBoundingClientRect;
    let reads = 0; node.getBoundingClientRect = function () { reads++; return original.call(this); };
    const tile = document.querySelector('.leaflet-tile') || document.querySelector('.leaflet-tile-pane');
    for (let i = 0; i < 120; i++) { tile.style.transform = 'translate(' + i + 'px,0)'; await Promise.resolve(); }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    node.getBoundingClientRect = original;
    return reads;
  });
  check(work <= 4, label + ' tile drag churn does not recalculate GPS placement per mutation', { containerReads: work, tileMutations: 120 });
  await openSite(page);
  await page.evaluate(() => {
    birdmapLocation.locate();
    __mock.geo.at(-1).ok({ coords: { latitude: 35.1796, longitude: 129.0756, accuracy: 25 }, timestamp: Date.now() });
    const p = __marker.getLatLng(), target = { layer: __marker, point: { lat: p.lat, lng: p.lng }, label: '합성 공개 목적지' };
    let first = true;
    window.__guidePending = birdmapLocation.guide(() => first ? (first = false, new Promise(resolve => window.__releaseDestination = () => resolve(target))) : target, __popup);
  });
  await page.waitForFunction(() => typeof __releaseDestination === 'function');
  await page.evaluate(() => birdmapLocation.setTracking(true));
  check(await page.evaluate(() => birdmapLocation.state().guiding && !birdmapLocation.state().tracking && /확인이 끝난 뒤/.test(document.querySelector('#birdmapGpsStatus').textContent)), label + ' pending destination tracking gives a wait message without cancelling guide');
  await page.evaluate(async () => { __releaseDestination(); await __guidePending; __mock.geo.at(-1).ok({ coords: { latitude: 35.1796, longitude: 129.0756, accuracy: 25 }, timestamp: Date.now() }); });
  await page.waitForSelector('.birdmap-gps-guide');
  check(await page.evaluate(() => birdmapLocation.state().guiding && !/공개 위치를 확인할 수 없어/.test(document.querySelector('#birdmapGpsStatus').textContent)), label + ' original destination proof completes after tracking race');
  await page.evaluate(() => birdmapLocation.clear());
  // Every public fixed point must behave identically when first created by search.
  await page.evaluate(() => publicationRefresh());
  await page.waitForFunction(() => publicationAllowed());
  const fixed = await page.evaluate(() => {
    map_7010a44f6ac2025090f0fe07508ed485.closePopup();
    return siteSpotData.map((s, i) => {
      if (siteSpotLayers[i]) map_7010a44f6ac2025090f0fe07508ed485.removeLayer(siteSpotLayers[i]);
      delete siteSpotLayers[i];
      openReportEntry({ kind: 'fixed', spotId: s.id, lat: s.lat, lon: s.lon }, true);
      const node = siteSpotLayers[i].getPopup().getElement();
      return { id: s.id, kakao: !!node.querySelector('a[href*="kakao"]'), tmap: !!node.querySelector('a[href*="tmap"]'), gps: !!node.querySelector('[data-location-fixed]'), buttons: node.querySelector('.spotRouteButtons')?.outerHTML };
    });
  });
  for (const row of fixed) check(row.kakao && row.tmap && row.gps, label + ' search-created fixed point has all public destination buttons', row);
  await openSite(page);
}
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await pw.chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  const widths = process.env.POPUP_TEST_WIDTHS && process.env.POPUP_TEST_WIDTHS.split(',').map(Number);
  for (const [width, height, touch] of [[1440, 1000, false], [1440, 900, false], [1280, 720, false], [1024, 768, false], [768, 1024, true], [320, 568, true], [360, 800, true], [390, 844, true], [844, 390, true]].filter(([w]) => !widths || widths.includes(w))) {
    const label = width + 'x' + height, page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
    page.on('pageerror', error => errors.push(label + ': ' + error.message));
    if (GUARDED) await page.addInitScript({ content: guard.INIT_SCRIPT });
    await page.addInitScript({ content: '(' + fixture + ')();(' + syntheticReportFixture.toString() + ')();' });
    await page.route('**/*', async route => {
      const request = route.request(), u = new URL(request.url());
      if (request.method() !== 'GET') { network.blocked++; return route.abort(); }
      if (u.origin === origin) { network.local++; return route.continue(); }
      if (u.pathname.startsWith('/tiles/') || /(^|\.)tile\.openstreetmap\.org$/.test(u.hostname)) { network.syntheticTiles++; return route.fulfill({ status: 200, contentType: 'image/png', body: tile }); }
      if (CDN.has(u.hostname)) {
        const file = path.join(CACHE, createHash('sha256').update(u.href).digest('hex'));
        if (fs.existsSync(file)) { network.cached++; return route.fulfill({ status: 200, contentType: mime(u.pathname), body: fs.readFileSync(file) }); }
        network.missingCache.push(u.href);
      }
      network.blocked++; return route.abort();
    });
    try {
      // 접속 안내(assets/birdmap-entry.js)는 이 시험 범위 밖: 같은 탭에서 이미 본 것으로 두고 주소는 그대로 연다(전용 시험: test_birdmap_entry_browser.mjs).
      await page.addInitScript({ content: "try{sessionStorage.setItem('birdmap.cafeIntroSeen','1')}catch(e){}" });
      await page.goto(origin, { waitUntil: 'load' });
      await page.waitForFunction(count => window.birdmapLocation && window.L && Object.keys(markerRegistry).length === (count || siteData.length) && publicationAllowed(), SITE_COUNT);
      await page.evaluate(() => {
        window.__popupEvents = [];
        map_7010a44f6ac2025090f0fe07508ed485.on('popupopen popupclose', e => __popupEvents.push({ type: e.type, report: !!e.popup._birdmapReportLocation, at: performance.now() }));
        const status = document.querySelector('#birdmapGpsStatus');
        new MutationObserver(() => __popupEvents.push({ type: 'GPS status', text: status.textContent, at: performance.now() })).observe(status, { childList: true });
      });
      check(await page.evaluate(count => L.version === '1.9.3' && siteData.length === (count || siteData.length) && __mock.geo.length === 0, SITE_COUNT), label + ' actual Leaflet, validated site count and no automatic GPS');
      if (GUARDED) { const data = guard.compare(await page.evaluate(guard.REPORT)), map = guard.compareMap(await page.evaluate(guard.mapProbe()));
        check(data.pass && map.pass, label + ' runtime site data and markers equal validated data', { data, map }); }
      const desktop = await page.evaluate(() => {
        const p = window[siteData.find(s => s.id === '195').markerVar].getPopup(), d = Object.getOwnPropertyDescriptor(p.options, 'autoPan');
        return { own: !!d, descriptor: d || null, value: p.options.autoPan, offset: Object.getOwnPropertyDescriptor(p.options, 'offset') || null, tag: false, gps: false };
      });
      await mobileMarkerPanRegression(page, label, width);
      await openSite(page); const baseline = await snapshot(page);
      await compactSiteSheet(page, label);
      await start(page); let held = await snapshot(page);
      check(held.value === false && held.gps, label + ' guidance temporarily suppresses autoPan and adds GPS class', held);
      await compactAndSparkle(page, label, baseline);
      await stopButton(page); await restored(page, label + ' stop button', baseline);
      const ended = await snapshot(page);
      check(Math.abs(ended.width - baseline.width) <= 2 && Math.abs(ended.height - baseline.height) <= 2, label + ' original popup dimensions restored', { before: baseline, after: ended });
      check(await page.evaluate(() => !!document.querySelector('.birdmap-gps-dot')), label + ' stopping guidance retains blue point');
      await layout(page, label + ' stopped');
      await start(page); await page.evaluate(() => map_7010a44f6ac2025090f0fe07508ed485.closePopup());
      // Closing a mobile sheet also releases its independent autoPan suppression.
      const closed = await snapshot(page);
      check(!closed.sheet && sameOptions(closed, desktop), label + ' close releases GPS and mobile-sheet holds', { before: desktop, after: closed });
      await openSite(page); check(sameOptions(await snapshot(page), baseline), label + ' reopening preserves original popup settings');
      await compactSiteSheet(page, label + ' reopened');
      if (width === 1440) {
        await page.evaluate(() => {
          const m = map_7010a44f6ac2025090f0fe07508ed485; m.closePopup();
          const p = m.latLngToContainerPoint(__marker.getLatLng()), size = m.getSize();
          m.panBy([p.x - (size.x - 10), p.y - (size.y - 10)], { animate: false });
          window.__autoPanStarts = 0; m.on('autopanstart', () => __autoPanStarts++); __marker.openPopup();
        });
        await page.waitForTimeout(700);
        const edge = await snapshot(page);
        check(await page.evaluate(() => __autoPanStarts > 0), label + ' reopened popup fires Leaflet autopanstart at viewport edge');
        check(edge.top >= -1 && edge.bottom <= height + 1, label + ' restored autoPan brings edge popup inside viewport', edge);
      }
      await start(page); await page.evaluate(() => birdmapLocation.clear()); await restored(page, label + ' clear', baseline);
      await start(page, true); await page.evaluate(() => { birdmapLocation.stopGuide(); __mock.geo.at(-1).ok({ coords: { latitude: 37.48261942, longitude: 126.81234982, accuracy: 25 }, timestamp: Date.now() }); });
      await page.waitForTimeout(80); await restored(page, label + ' pending GPS cancellation', baseline);
      await start(page); await page.evaluate(() => map_7010a44f6ac2025090f0fe07508ed485.removeLayer(__marker));
      check(!(await snapshot(page)).gps && !await page.evaluate(() => birdmapLocation.state().guiding), label + ' removed destination ends hold');
      await openSite(page); await start(page); await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); delete document.hidden; });
      await restored(page, label + ' visibility cleanup', baseline);
      await start(page); await page.evaluate(() => dispatchEvent(new Event('pagehide'))); await restored(page, label + ' pagehide cleanup', baseline);
      if (width === 1440 || width === 390) {
        const other = width === 1440 ? { width: 390, height: 844 } : { width: 1440, height: 1000 };
        await openSite(page); await start(page); await page.setViewportSize(other); await page.waitForTimeout(250);
        held = await snapshot(page); check(held.value === false && held.gps, label + ' resize retains GPS hold');
        await stopButton(page); const resized = await snapshot(page);
        check(!resized.gps && (other.width < 700 ? resized.sheet && resized.value === false : !resized.sheet && sameOptions(resized, desktop)), label + ' resized stop restores current sheet/desktop state', resized);
        await page.setViewportSize({ width, height }); await page.waitForTimeout(250);
        check(sameOptions(await snapshot(page), baseline), label + ' round-trip viewport restores original descriptor');
        await layout(page, label + ' resized');
      }
      await desktopTagScenarios(page, label);
      await followupRegressions(page, label, width);
      await madoRegressions(page, label, width);
      await landscapeToolsRegression(page, label, width);
      await page.evaluate(() => { publicationInvalidate(); return publicationRefresh(); });
      const reportOpened = await page.evaluate(() => openPublicReportLocation('popup-report', '직박구리'));
      check(reportOpened, label + ' real report popup opens through synthetic exact-ID proof', reportOpened ? undefined : await page.evaluate(() => ({ state: publicationState, allowed: publicationAllowed(), canonical: reportPublicSpots, index: reportSearchIndex.map(e => ({ ...e, witness: reporterStatsWitnesses.get(e) })), calls: __mock.actions.slice(-12), status: document.querySelector('#birdmapReportLocationStatus')?.textContent })));
      await page.evaluate(() => { window.__popup = map_7010a44f6ac2025090f0fe07508ed485._popup; __popup.on('remove', () => __popupEvents.push({ type: 'report removal stack', stack: new Error().stack })); }); await page.waitForTimeout(100);
      const reportBefore = await snapshot(page); check(reportBefore.own && reportBefore.value === false, label + ' report popup originally owns false');
      await start(page);
      check(await page.evaluate(() => birdmapLocation.state().guiding), label + ' report guidance remains active', await page.evaluate(() => __popupEvents.slice(-8)));
      await reportCardFold(page, label);
      await stopButton(page); await restored(page, label + ' report stop preserves false', reportBefore);
      check(await page.evaluate(() => { const n = __popup.getElement(); return !n.classList.contains('birdmap-gps-compact') && !n.querySelector('.birdmap-report-location-bar') && getComputedStyle(n.querySelector('.leaflet-popup-content-wrapper')).display !== 'none'; }), label + ' report stop restores the full card');
      await start(page); await page.evaluate(() => birdmapLocation.clear()); await restored(page, label + ' report clear', reportBefore);
      check(await page.evaluate(() => !__popup.getElement().classList.contains('birdmap-gps-compact') && !__popup.getElement().querySelector('.birdmap-report-location-bar')), label + ' report clear restores the full card');
      await start(page); await page.evaluate(() => publicationInvalidate('synthetic popup regression'));
      check(!await page.evaluate(() => birdmapLocation.state().guiding) && sameOptions(await snapshot(page), reportBefore), label + ' publication invalidation restores report popup');
      await page.evaluate(() => { publicationInvalidate(); return publicationRefresh(); });
      await page.waitForFunction(() => publicationAllowed());
      await sheetPathFold(page, label, 'report');
      await sheetPathFold(page, label, 'fixed');
      await openSite(page); await start(page); await page.screenshot({ path: path.join(OUT, 'guide-' + label + '.png') });
      // GPS guidance, popups, directions and sheets have all run: protected data must still be untouched.
      if (GUARDED) { const data = guard.compare(await page.evaluate(guard.REPORT)); check(data.pass, label + ' protected data unchanged after GPS, popup and directions scenarios', data); }
      await page.evaluate(() => map_7010a44f6ac2025090f0fe07508ed485.remove());
      const unloaded = await snapshot(page);
      check(sameOptions(unloaded, desktop), label + ' map unload releases all popup options', { before: desktop, after: unloaded });
      check(!await page.evaluate(() => birdmapLocation.state().located || birdmapLocation.state().guiding), label + ' map unload destroys GPS state');
      console.log('PASS ' + label);
    } catch (error) { await page.screenshot({ path: path.join(OUT, 'failure-' + label + '.png') }).catch(() => {}); fs.writeFileSync(path.join(OUT, 'failure-state-' + label + '.json'), JSON.stringify(await page.evaluate(() => ({ events: window.__popupEvents, state: window.birdmapLocation?.state(), publication: window.publicationState })).catch(() => ({})), null, 2)); throw error; }
    finally { await page.close(); }
  }
  check(errors.length === 0, 'no browser JavaScript errors', errors);
  check(network.missingCache.length === 0 && network.continuedExternal === 0, 'all dependencies cached; no external requests continued', network);
})().catch(error => { errors.push(error.stack); process.exitCode = 1; console.error(error); }).finally(async () => {
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({ passed: checks.length, failed: errors.length, checks, errors, network, scope: 'Real Leaflet and current mobile-sheet source; synthetic public API, GPS, tiles; no external requests or deployments' }, null, 2));
  if (browser) await browser.close(); server.close(); console.log('PASS checks: ' + checks.length + '; errors: ' + errors.length);
});
