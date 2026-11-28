// Read-only post-maintenance check of the live site (VWorld maintenance 2026-11-27 18:00 ~ 11-28 00:00 KST).
// Changes nothing remote: GET requests and headless Chrome page loads with a throwaway profile only. Blocking the tile
// Worker (step recovery) is done inside the test browser (CDP Network.setBlockedURLs); blocked requests never leave it.
// Usage (Git Bash):
//   CHROME_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe" node post-maintenance-check.mjs out.json [--only=origin,worker,fresh,recovery,features]
// Budget: origin 1 + worker 4 requests; fresh 2 loads (PC, mobile); recovery 2 loads; features 1 load with 4 base-map
// switches (~100-250 tiles). Run once; do not loop.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SITE = 'https://wooil1964.github.io/birdmap/';
const WORKER = 'https://birdmap-vworld-tiles.birdmap-vworld-isolated.workers.dev/tiles';
const out = process.argv[2] || 'post-maintenance-check.json';
const onlyArg = process.argv.find(a => a.startsWith('--only='));
const only = onlyArg ? onlyArg.slice(7).split(',') : ['origin', 'worker', 'fresh', 'recovery', 'features'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = { startedAt: new Date().toISOString(), steps: {} };

// ---------- 1. VWorld origin: not redirected to the maintenance notice ----------
async function origin() {
  // A deliberately invalid key: no credential leaves this PC. Before maintenance this returned 200 XML (key error).
  const r = await fetch('https://api.vworld.kr/req/wmts/1.0.0/INVALID/Base/7/49/109.png', { redirect: 'manual', cache: 'no-store' });
  const location = r.headers.get('location') || '';
  const type = r.headers.get('content-type') || '';
  const body = /xml|text/.test(type) ? (await r.text()).replace(/\s+/g, ' ').slice(0, 160) : '';
  const maintenance = r.status >= 300 && r.status < 400 && /notice/i.test(location);
  return { pass: !maintenance && r.status === 200, status: r.status, location, type, body,
    note: maintenance ? 'still redirected to the VWorld notice: maintenance not over, stop and retry later' : '' };
}

// ---------- 2. Tile Worker: one tile per type, sequential ----------
async function worker() {
  const tiles = [['/7/109/49.png', 'image/png'], ['/satellite/7/109/49.jpeg', 'image/jpeg'], ['/hybrid/7/109/49.png', 'image/png'], ['/10/873/396.png', 'image/png']];
  const rows = [];
  for (const [path, want] of tiles) {
    const t = Date.now();
    const r = await fetch(WORKER + path, { cache: 'no-store', headers: { Origin: 'https://wooil1964.github.io', Referer: SITE } });
    const bytes = new Uint8Array(await r.arrayBuffer());
    rows.push({ path, status: r.status, type: (r.headers.get('content-type') || '').split(';')[0], bytes: bytes.length, ms: Date.now() - t,
      upstream: r.headers.get('x-tile-upstream') || '', placement: r.headers.get('cf-placement') || '',
      ok: r.status === 200 && (r.headers.get('content-type') || '').startsWith(want) && bytes.length > 100 });
    await sleep(500);
  }
  return { pass: rows.every(r => r.ok), rows };
}

// ---------- Chrome helper ----------
async function chrome() {
  const profile = mkdtempSync(join(tmpdir(), 'bm-check-'));
  const proc = spawn(process.env.CHROME_PATH, ['--headless=new', '--remote-debugging-port=0', '--no-first-run', '--disable-gpu', '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const ws = await new Promise((res, rej) => {
    let buf = ''; proc.stderr.on('data', d => { buf += d; const m = buf.match(/ws:\/\/\S+/); if (m) res(m[0]); });
    setTimeout(() => rej(Error('Chrome DevTools did not start (CHROME_PATH?)')), 15000);
  });
  const sock = new WebSocket(ws); await new Promise(r => sock.addEventListener('open', r));
  let id = 0; const pending = new Map(); const listeners = [];
  sock.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } else listeners.forEach(f => f(m)); });
  const send = (method, params = {}, sessionId) => new Promise(r => { const i = ++id; pending.set(i, r); sock.send(JSON.stringify({ id: i, method, params, sessionId })); });
  return {
    send, listeners,
    close() { try { sock.close(); } catch {} proc.kill(); setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch {} }, 1000); }
  };
}

// One page in a fresh browser context: tile request log, exceptions, a state probe.
async function page(c, { width, height, mobile }) {
  const { result: { browserContextId } } = await c.send('Target.createBrowserContext');
  const { result: { targetId } } = await c.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => c.send(m, p, sessionId);
  await s('Network.enable'); await s('Page.enable'); await s('Runtime.enable');
  await s('Network.setCacheDisabled', { cacheDisabled: true });
  await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile: !!mobile });
  if (mobile) await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  let t0 = Date.now(); const reqs = new Map(); const exceptions = [];
  const kind = url => /birdmap-vworld-tiles/.test(url) ? 'vworld' : /tile\.openstreetmap\.org/.test(url) ? 'osm' : '';
  c.listeners.push(m => {
    if (m.sessionId !== sessionId) return; const p = m.params || {};
    if (m.method === 'Network.requestWillBeSent') { const k = kind(p.request.url); if (k) reqs.set(p.requestId, { k, t: Date.now() - t0 }); }
    if (m.method === 'Network.responseReceivedExtraInfo' && reqs.has(p.requestId)) { const r = reqs.get(p.requestId); r.status = p.statusCode; r.upstream = p.headers['x-tile-upstream'] || ''; }
    if (m.method === 'Network.responseReceived' && reqs.has(p.requestId)) reqs.get(p.requestId).status ??= p.response.status;
    if (m.method === 'Network.loadingFailed' && reqs.has(p.requestId)) reqs.get(p.requestId).failed = p.blockedReason || p.errorText;
    if (m.method === 'Runtime.exceptionThrown') exceptions.push((p.exceptionDetails.exception?.description || p.exceptionDetails.text || '').split('\n')[0].slice(0, 160));
  });
  const evaluate = async (expression, awaitPromise = false) => (await s('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })).result?.result?.value;
  const state = () => evaluate(`(() => { const c = document.querySelector('.birdmap-basemap'); const st = c && c.querySelector('.birdmap-basemap__status');
    const r = c && c.querySelector('.birdmap-basemap__retry');
    return c ? { active: c.getAttribute('data-active-provider'), preference: c.getAttribute('data-preference'), notice: c.getAttribute('data-notice'),
      status: st && st.textContent.trim(), retryVisible: !!(r && !r.hidden) } : null; })()`);
  const waitFor = async (pred, ms) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await state(); if (v && pred(v)) return v; await sleep(250); } return v; };
  const tally = () => { const sum = {}; for (const r of reqs.values()) { const k = r.k + ' ' + (r.status ?? 'none') + (r.upstream ? ' ' + r.upstream : '') + (r.failed ? ' ' + r.failed : ''); sum[k] = (sum[k] || 0) + 1; } return sum; };
  const go = async () => { reqs.clear(); t0 = Date.now(); await s('Page.navigate', { url: SITE + '?post-maintenance-check=' + t0 }); };
  const vworldShown = v => v && v.active !== 'osm' && /표시 중$/.test(v.status || '') && !v.retryVisible;
  return { s, evaluate, state, waitFor, tally, go, exceptions, vworldShown, reqs, now: () => Date.now() - t0 };
}

// ---------- 3. Fresh profile: VWorld is the first map (PC and mobile) ----------
async function fresh(c) {
  const rows = [];
  for (const vp of [{ name: 'pc-1366', width: 1366, height: 768 }, { name: 'mobile-390', width: 390, height: 844, mobile: true }]) {
    const p = await page(c, vp); await p.go();
    const v = await p.waitFor(p.vworldShown, 20000);
    const storage = await p.evaluate(`(async () => ({ basemapPref: localStorage.getItem('birdmap.basemap.preference'),
      swRegs: navigator.serviceWorker ? (await navigator.serviceWorker.getRegistrations()).length : -1, caches: self.caches ? (await caches.keys()).length : -1 }))()`, true);
    const tiles = p.tally();
    const vwOk = Object.entries(tiles).filter(([k]) => k.startsWith('vworld 200')).reduce((a, [, n]) => a + n, 0);
    const vwBad = Object.entries(tiles).filter(([k]) => k.startsWith('vworld') && !k.startsWith('vworld 200') && !/ABORTED/.test(k)).reduce((a, [, n]) => a + n, 0);
    rows.push({ viewport: vp.name, pass: p.vworldShown(v) && vwOk > 0 && vwBad === 0 && v.preference === 'vworld', state: v, tiles, storage, readyMs: p.now(), exceptions: p.exceptions });
  }
  return { pass: rows.every(r => r.pass), rows };
}

// ---------- 4. OSM -> VWorld: automatic recovery after 60 s, and the explicit retry button ----------
async function recovery(c) {
  const rows = [];
  for (const mode of ['automatic', 'retry-button']) {
    const p = await page(c, { width: 1366, height: 768 });
    await p.s('Network.setBlockedURLs', { urls: ['*birdmap-vworld-tiles*'] });
    await p.go();
    const fell = await p.waitFor(v => v.active === 'osm' && v.retryVisible, 20000);
    const fellAt = p.now();
    await p.s('Network.setBlockedURLs', { urls: [] });
    if (mode === 'retry-button') await p.evaluate(`document.querySelector('.birdmap-basemap__retry').click()`);
    const back = await p.waitFor(p.vworldShown, mode === 'automatic' ? 90000 : 20000);
    rows.push({ mode, pass: !!(fell && fell.active === 'osm') && p.vworldShown(back), fellToOsm: fell, fellAtMs: fellAt, backAtMs: p.now(), final: back, tiles: p.tally(), exceptions: p.exceptions,
      expect: mode === 'automatic' ? 'back between ~61 s and ~75 s (60 s recovery + one screen)' : 'back within a few seconds of the click' });
  }
  return { pass: rows.every(r => r.pass), rows };
}

// ---------- 5. Main features on the VWorld map ----------
async function features(c) {
  const p = await page(c, { width: 1366, height: 768 }); await p.go();
  const first = await p.waitFor(p.vworldShown, 20000);
  await sleep(4000); // recent reports and the publication feed load after the map
  const checks = await p.evaluate(`(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms)); const out = {};
    const map = window.map_7010a44f6ac2025090f0fe07508ed485, sites = window.siteData || [];
    out.sites = sites.length;
    out.markersOnMap = sites.filter(s => window[s.markerVar] && map.hasLayer(window[s.markerVar])).length;
    out.recentReports = document.querySelectorAll('#recentReportsList .recentReportItem').length;
    document.getElementById('searchBox').value = '어청도'; window.searchSite(); await sleep(800);
    out.searchFound = /어청도/.test(document.getElementById('searchResults').textContent);
    window.toggleTodayPanel(true); await sleep(1500);
    out.todayPanelChars = document.getElementById('todayPanelBody').textContent.trim().length;
    window.toggleTodayPanel(false);
    const m = window[sites[0].markerVar]; m.openPopup(); await sleep(1500);
    const pop = document.querySelector('.leaflet-popup-content');
    out.popupName = !!(pop && pop.textContent.includes(sites[0].name));
    out.popupKakao = !!(pop && pop.querySelector('a[href*="kakao"]'));
    map.closePopup();
    return out; })()`, true);
  const basemaps = [];
  for (const [label, want] of [['위성', 'satellite'], ['하이브리드', 'hybrid'], ['OSM', 'osm'], ['일반', 'vworld']]) {
    await p.evaluate(`[...document.querySelectorAll('.birdmap-basemap__choice')].find(b => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
    await sleep(400);
    const v = await p.waitFor(x => x.active === want && /표시 중$/.test(x.status || ''), 20000);
    basemaps.push({ label, ok: !!(v && v.active === want && /표시 중$/.test(v.status || '')), state: v });
    await sleep(1500);
  }
  // The last click (일반) leaves the saved preference at 'vworld' in this throwaway profile only.
  const pass = p.vworldShown(first) && checks && checks.sites >= 229 && checks.markersOnMap > 0 && checks.searchFound && checks.todayPanelChars > 0
    && checks.popupName && checks.popupKakao && basemaps.every(b => b.ok) && p.exceptions.length === 0;
  return { pass, checks, basemaps, tiles: p.tally(), exceptions: p.exceptions,
    note: 'recentReports 0 is not a failure by itself (depends on approved reports in the last 14 days); compare with the site by eye if 0' };
}

try {
  if (only.includes('origin')) results.steps.origin = await origin();
  if (only.includes('worker')) results.steps.worker = await worker();
  const needChrome = ['fresh', 'recovery', 'features'].some(x => only.includes(x));
  if (needChrome && results.steps.origin && !results.steps.origin.pass) results.skipped = 'browser steps skipped: VWorld origin not back';
  else if (needChrome) {
    const c = await chrome();
    try {
      if (only.includes('fresh')) results.steps.fresh = await fresh(c);
      if (only.includes('recovery')) results.steps.recovery = await recovery(c);
      if (only.includes('features')) results.steps.features = await features(c);
    } finally { c.close(); }
  }
} catch (e) { results.error = String(e && e.stack || e).slice(0, 400); }
results.finishedAt = new Date().toISOString();
results.pass = !results.error && !results.skipped && Object.values(results.steps).every(s => s.pass);
writeFileSync(out, JSON.stringify(results, null, 1));
console.log(JSON.stringify(Object.fromEntries(Object.entries(results.steps).map(([k, v]) => [k, v.pass])), null, 0), 'overall', results.pass, results.skipped || '', results.error || '');
setTimeout(() => process.exit(results.pass ? 0 : 1), 1500);
