// Read-only: one fresh-profile headless Chrome load of the live site, records base-map tile requests and the controller state.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const OBSERVE_MS = Number(process.env.OBSERVE_MS || 80000);
const out = process.argv[2];
const profile = mkdtempSync(join(tmpdir(), 'bm-fresh-'));
const proc = spawn(process.env.CHROME_PATH, ['--headless=new', '--remote-debugging-port=0', '--no-first-run', '--disable-gpu', '--window-size=1366,768', '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
const ws = await new Promise((res, rej) => {
  let buf = '';
  proc.stderr.on('data', d => { buf += d; const m = buf.match(/ws:\/\/\S+/); if (m) res(m[0]); });
  setTimeout(() => rej(Error('no devtools')), 15000);
});
const browser = new WebSocket(ws); await new Promise(r => browser.addEventListener('open', r));
let id = 0; const pending = new Map(); const listeners = [];
browser.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } else listeners.forEach(f => f(m)); });
const send = (method, params = {}, sessionId) => new Promise(r => { const i = ++id; pending.set(i, r); browser.send(JSON.stringify({ id: i, method, params, sessionId })); });
const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank' });
const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true });
const s = (m, p) => send(m, p, sessionId);
await s('Network.enable'); await s('Page.enable'); await s('Runtime.enable');
await s('Network.setCacheDisabled', { cacheDisabled: true });
await s('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });

let t0 = 0; const now = () => Date.now() - t0;
const reqs = new Map(); const events = []; const states = []; const consoleMsgs = [];
const kind = url => /birdmap-vworld-tiles/.test(url) ? 'vworld' : /tile\.openstreetmap\.org/.test(url) ? 'osm' : '';
listeners.push(m => {
  if (m.sessionId !== sessionId) return;
  const p = m.params || {};
  if (m.method === 'Network.requestWillBeSent') { const k = kind(p.request.url); if (k) reqs.set(p.requestId, { k, path: new URL(p.request.url).pathname.replace(/^\/tiles/, ''), t: now() }); }
  if (m.method === 'Network.responseReceivedExtraInfo' && reqs.has(p.requestId)) { const r = reqs.get(p.requestId); r.status = p.statusCode; r.upstream = p.headers['x-tile-upstream'] || p.headers['X-Tile-Upstream'] || ''; r.placement = p.headers['cf-placement'] || ''; r.tr = now(); }
  if (m.method === 'Network.responseReceived' && reqs.has(p.requestId)) { const r = reqs.get(p.requestId); r.status ??= p.response.status; r.tr ??= now(); }
  if (m.method === 'Network.loadingFailed' && reqs.has(p.requestId)) { const r = reqs.get(p.requestId); r.failed = p.blockedReason || p.corsErrorStatus?.corsError || p.errorText; r.tf = now(); }
  if (m.method === 'Runtime.consoleAPICalled') consoleMsgs.push({ t: now(), type: p.type, text: p.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 200) });
});

const probe = `(() => { const c = document.querySelector('.birdmap-basemap'); const st = c && c.querySelector('[role=status], .birdmap-basemap__status');
  const pressed = c ? [...c.querySelectorAll('button[aria-pressed=true]')].map(b => b.textContent.trim()) : [];
  const m = window.map_7010a44f6ac2025090f0fe07508ed485;
  return { notice: c && c.getAttribute('data-notice'), status: st && st.textContent.trim(), pressed, retryVisible: !!(c && c.querySelector('.birdmap-basemap__retry:not([hidden])')),
    zoom: m && m.getZoom(), osmImgs: document.querySelectorAll('img[src*="openstreetmap"]').length, vwImgs: document.querySelectorAll('img[src*="birdmap-vworld-tiles"]').length }; })()`;

t0 = Date.now();
await s('Page.navigate', { url: 'https://wooil1964.github.io/birdmap/?fresh-audit=' + t0 });
let last = '';
while (now() < OBSERVE_MS) {
  await new Promise(r => setTimeout(r, 500));
  const r = await s('Runtime.evaluate', { expression: probe, returnByValue: true });
  const v = r.result?.result?.value; if (!v) continue;
  const key = JSON.stringify({ n: v.notice, st: v.status, p: v.pressed, rv: v.retryVisible });
  if (key !== last) { states.push({ t: now(), ...v }); last = key; }
}
const env = await s('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => ({
  localStorage: Object.keys(localStorage), basemapPref: localStorage.getItem('birdmap.basemap.preference'), sessionStorage: Object.keys(sessionStorage),
  swControlled: !!(navigator.serviceWorker && navigator.serviceWorker.controller), swRegs: navigator.serviceWorker ? (await navigator.serviceWorker.getRegistrations()).length : -1,
  cacheKeys: self.caches ? await caches.keys() : [], online: navigator.onLine, ua: navigator.userAgent.slice(0, 80) }))()` });
const list = [...reqs.values()].sort((a, b) => a.t - b.t);
const summary = {};
for (const r of list) { const k = r.k + ' ' + (r.status ?? 'none') + ' ' + (r.upstream || '') + (r.failed ? ' ' + r.failed : ''); summary[k] = (summary[k] || 0) + 1; }
const result = { startedAt: new Date(t0).toISOString(), observeMs: OBSERVE_MS, summary, states, env: env.result?.result?.value, console: consoleMsgs.filter(c => /tile|지도|basemap|vworld/i.test(c.text)).slice(0, 20), requests: list };
writeFileSync(out, JSON.stringify(result, null, 1));
console.log(JSON.stringify({ startedAt: result.startedAt, summary, states, env: result.env }, null, 1));
console.log('first vworld req', list.find(r => r.k === 'vworld'), 'first osm req', list.find(r => r.k === 'osm'));
browser.close(); proc.kill(); setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch {} process.exit(0); }, 1000);
