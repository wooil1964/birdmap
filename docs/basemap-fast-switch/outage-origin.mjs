// Long-outage recovery (r3) in real Chrome across real origins: the page from http://127.0.0.1:<A> (this repository's
// index.html and assets), the tile Worker and OSM from a local TLS mock reached through --host-resolver-rules, so CORS,
// browser storage and the difference between the diagnostic fetch and screen <img> tiles are the browser's own. No tile
// leaves the machine. The basemap controller's timers of 20 s and more run on a virtual clock the harness moves (hours in
// seconds); shorter timers and everything else run in real time.
//   CHROME_PATH=... node docs/basemap-fast-switch/outage-origin.mjs [repo=.] [result=.ci-results/basemap-outage/outage.json]
// Requires openssl (a throwaway certificate per run; nothing is committed). Without it the run fails.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { deflateSync } from 'node:zlib';

const [repo = '.', resultPath = '.ci-results/basemap-outage/outage.json'] = process.argv.slice(2);
const ROOT = resolve(repo), WORKER_HOST = 'birdmap-vworld-tiles.birdmap-vworld-isolated.workers.dev', OSM_HOST = 'tile.openstreetmap.org';
const LISTED = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8')).outage?.cases;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const MIB = 1048576, CHUNK = 65536;

// Images: a real 256 x 256 PNG (and 64 x 64), a 256 x 256 JPEG made by Chrome itself at start.
function crc32(buf) { let c = ~0; for (const b of buf) { c ^= b; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
// Rows of `fill` bytes, each led by filter type 0 (a valid PNG a decoder accepts).
function rows(size, fill) { const raw = Buffer.alloc(size * (size * 3 + 1), fill); for (let y = 0; y < size; y++) raw[y * (size * 3 + 1)] = 0; return raw; }
function png(size, fill) { const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2; return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows(size, fill))), chunk('IEND', Buffer.alloc(0))]); }
const PNG = png(256, 90), PNG64 = png(64, 90), OSMPNG = png(256, 200);
let JPEG = null;

// Throwaway certificate (Chrome is told to ignore its errors for this profile only).
const work = mkdtempSync(join(tmpdir(), 'birdmap-outage-'));
try { execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=' + WORKER_HOST, '-keyout', join(work, 'key.pem'), '-out', join(work, 'cert.pem')], { stdio: 'ignore' }); }
catch { console.log('HARNESS openssl is required'); process.exit(1); }

// Page server: static files under the repository root only.
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon' };
const pageServer = http.createServer((req, res) => {
  const path = resolve(ROOT, '.' + decodeURIComponent(new URL(req.url, 'http://x').pathname));
  const file = path === ROOT ? join(ROOT, 'index.html') : path;
  if (!(file === ROOT || file.startsWith(ROOT + sep)) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(readFileSync(file));
});
await new Promise(r => pageServer.listen(0, '127.0.0.1', r));
const ORIGIN = 'http://127.0.0.1:' + pageServer.address().port, PAGE = ORIGIN + '/index.html';

// The mock Worker answers as the production reply() does (no-store, Vary, nosniff, no-referrer, CORS only for the
// allowed origin, no Retry-After or Expose-Headers unless a case asks). `mock.worker(req)` decides each answer.
const mock = { errors: [], log: [], inflight: 0, maxProbeInflight: 0, probeInflight: 0, allowed: ORIGIN, worker: null };
const OK = req => req.path.includes('/satellite/') ? { status: 200, type: 'image/jpeg', body: JPEG } : { status: 200, type: 'image/png', body: PNG };
const DOWN = () => ({ status: 502, type: 'text/plain', body: Buffer.from('tiles_unavailable') });
const tlsServer = https.createServer({ key: readFileSync(join(work, 'key.pem')), cert: readFileSync(join(work, 'cert.pem')) }, (req, res) => answer(req, res).catch(error => { mock.errors.push(String(error.message)); res.destroy(); }));
async function answer(req, res) {
  const host = String(req.headers.host || '').split(':')[0];
  if (host === OSM_HOST) { res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }); return res.end(OSMPNG); }
  const entry = { path: req.url, dest: req.headers['sec-fetch-dest'], mode: req.headers['sec-fetch-mode'], origin: req.headers.origin || null, t: Date.now(), sent: 0, closedEarly: false, status: null };
  mock.log.push(entry); mock.inflight++;
  const probe = entry.dest === 'empty';
  if (probe) { mock.probeInflight++; mock.maxProbeInflight = Math.max(mock.maxProbeInflight, mock.probeInflight); }
  let done = false; const finish = () => { if (done) return; done = true; mock.inflight--; if (probe) mock.probeInflight--; };
  res.on('close', () => { if (!res.writableFinished) entry.closedEarly = true; finish(); });
  const a = mock.worker({ ...entry, path: req.url });
  if (a.delay) await sleep(a.delay);
  if (a.hang || res.destroyed) return;
  const allow = entry.origin && entry.origin === mock.allowed ? { 'Access-Control-Allow-Origin': entry.origin } : {};
  const head = { 'Content-Type': a.type || 'text/plain', 'Cache-Control': 'no-store', 'CDN-Cache-Control': 'no-store', 'Cloudflare-CDN-Cache-Control': 'no-store', Vary: 'Origin, Referer', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...allow, ...(a.headers || {}) };
  if (a.status === 302) { entry.status = 302; res.writeHead(302, { ...head, Location: a.location }); return res.end(); }
  const body = a.body || Buffer.alloc(0);
  if (a.length !== false) head['Content-Length'] = String(a.length ?? body.length);
  entry.status = a.status; res.writeHead(a.status, head);
  if (!a.slow) { entry.sent = body.length; return res.end(body); }
  // A slow stream: 64 KiB every 20 ms with backpressure, stopping when the browser closes the connection.
  for (let i = 0; i < body.length && !res.destroyed; i += CHUNK) {
    const ok = res.write(body.subarray(i, i + CHUNK)); entry.sent += Math.min(CHUNK, body.length - i);
    if (!ok) await new Promise(r => { const go = () => { res.off('drain', go); res.off('close', go); r(); }; res.on('drain', go); res.on('close', go); });
    await sleep(20);
  }
  if (!res.destroyed) res.end();
}
await new Promise(r => tlsServer.listen(0, '127.0.0.1', r));
const MOCK_PORT = tlsServer.address().port;

// Page instrumentation, before any page script: the virtual clock for the controller's long timers, the diagnostic
// fetches it sends, writes of the saved choice, the trial layers it adds (opacity 0) and a visibility switch.
const INIT = `(function(){var off=0,seq=0,list=new Map(),st=window.setTimeout,ct=window.clearTimeout,pn=performance.now.bind(performance),dn=Date.now;
performance.now=function(){return pn()+off;};Date.now=function(){return dn()+off;};
window.setTimeout=function(f,ms){if(!(ms>=20000)||String(new Error().stack).indexOf('birdmap-basemap.js')<0)return st.apply(window,arguments);var a=[].slice.call(arguments,2),id='v'+(++seq);list.set(id,{f:f,a:a,due:performance.now()+ms});return id;};
window.clearTimeout=function(id){if(!(typeof id==='string'&&list.delete(id)))ct(id);};
window.__vc={next:function(){var m=1e15,n=performance.now();list.forEach(function(t){m=Math.min(m,t.due-n);});return m;},step:function(ms){off+=ms;var n=performance.now(),due=Array.from(list).filter(function(e){return e[1].due<=n;}).sort(function(x,y){return x[1].due-y[1].due;});due.forEach(function(e){if(list.delete(e[0]))e[1].f.apply(window,e[1].a);});return due.length;},now:function(){return performance.now();}};
window.__probes=[];var of=window.fetch;window.fetch=function(u){if(String(u).indexOf('${WORKER_HOST}')>=0)window.__probes.push({t:performance.now(),u:String(u).replace(/^.*\\/tiles/,'')});return of.apply(this,arguments);};
window.__writes=[];var si=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){if(k==='birdmap.basemap.preference')window.__writes.push(String(v));return si.apply(this,arguments);};
window.__hidden=false;Object.defineProperty(document,'hidden',{configurable:true,get:function(){return window.__hidden;}});
window.__setHidden=function(h){window.__hidden=h;document.dispatchEvent(new Event('visibilitychange'));return true;};})();`;
// Pans of 640 px around a square: past Leaflet's kept buffer (2 tiles), so each move requests new tiles.
// Added after load: trial layers (onAdd with opacity 0) and partial-repair starts (createTile with a repair permit).
const WATCH = `(function(){if(window.__watching)return 1;window.__watching=1;window.__trials=[];window.__repairs=[];var add=L.GridLayer.prototype.onAdd;L.GridLayer.prototype.onAdd=function(m){if(this._birdmapKind&&this.options.opacity===0)window.__trials.push({t:performance.now(),kind:this._birdmapKind});return add.apply(this,arguments);};
var make=L.TileLayer.prototype.createTile;L.TileLayer.prototype.createTile=function(c,d){if(this._birdmapRepair)window.__repairs.push({t:performance.now(),active:birdmapBasemap.getState().partialRetryActive});return make.apply(this,arguments);};return 1;})()`;
const ST = '(function(){var g=birdmapBasemap.getState();return {active:g.active,preference:g.preference,reason:g.reason,locked:g.locked,overlay:g.overlay,overlayLocked:g.overlayLocked,phase:g.recoveryPhase,lastProbe:g.lastProbe,lastTrial:g.lastTrial,attempts:g.recoveryAttempts,trials:g.trialsInWindow,nextInMs:g.nextAttemptInMs,busyInMs:g.busyInMs,stableInMs:g.stableInMs,active2:g.partialRetryActive,now:performance.now()};})()';
const MAP = "(function(){for(var k in window){try{if(/^map_[0-9a-f]{32}$/.test(k)&&window[k] instanceof L.Map)return window[k];}catch(e){}}})()";

class Browser {
  static async launch() {
    const profile = join(work, 'profile');
    const proc = spawn(process.env.CHROME_PATH, ['--headless=new', '--remote-debugging-port=0', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--ignore-certificate-errors',
      `--host-resolver-rules=MAP ${WORKER_HOST} 127.0.0.1:${MOCK_PORT}, MAP ${OSM_HOST} 127.0.0.1:${MOCK_PORT}`, '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    const ws = await new Promise((ok, no) => { const t = setTimeout(() => no(Error('NO_DEVTOOLS')), 30000); proc.stderr.on('data', d => { stderr += d; const m = stderr.match(/ws:\/\/\S+/); if (m) { clearTimeout(t); ok(m[0]); } }); });
    const socket = new WebSocket(ws); await new Promise(r => socket.addEventListener('open', r));
    return new Browser(proc, socket);
  }
  constructor(proc, socket) {
    Object.assign(this, { proc, socket, seq: 0, pending: new Map(), listeners: [] });
    socket.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); m.error ? p.reject(Error(JSON.stringify(m.error))) : p.resolve(m.result); } else if (m.method) for (const l of this.listeners) l(m); });
  }
  send(method, params = {}, sessionId) { const id = ++this.seq; return new Promise((ok, no) => { this.pending.set(id, { resolve: ok, reject: no }); this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }); }
  async context() { return (await this.send('Target.createBrowserContext', {})).browserContextId; }
  async open(contextId, { width = 1366, height = 768, mobile = false, touch = false, ua = null } = {}) {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank', browserContextId: contextId });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const exceptions = [], consoleErrors = [], network = [];
    const listener = m => {
      if (m.sessionId !== sessionId) return;
      if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; exceptions.push(String(d.exception?.description || d.text).split('\n')[0].slice(0, 160)); }
      else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push(m.params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 200));
      else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') consoleErrors.push(String(m.params.entry.text).slice(0, 200));
      else if (m.method === 'Network.requestWillBeSent') network.push({ id: m.params.requestId, url: m.params.request.url, type: m.params.type });
      else if (m.method === 'Network.responseReceived') { const n = network.find(x => x.id === m.params.requestId); if (n) Object.assign(n, { status: m.params.response.status, fromDiskCache: m.params.response.fromDiskCache, fromServiceWorker: m.params.response.fromServiceWorker }); }
      else if (m.method === 'Network.dataReceived') { const n = network.find(x => x.id === m.params.requestId); if (n) n.received = (n.received || 0) + m.params.dataLength; }
    };
    this.listeners.push(listener);
    for (const d of ['Page', 'Runtime', 'Network', 'Log']) await this.send(d + '.enable', {}, sessionId);
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }, sessionId);
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT }, sessionId);
    // 접속 안내(assets/birdmap-entry.js)는 이 시험 범위 밖: 같은 탭에서 이미 본 것으로 두고 주소는 그대로 연다(전용 시험: test_birdmap_entry_browser.mjs).
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: "try{sessionStorage.setItem('birdmap.cafeIntroSeen','1')}catch(e){}" }, sessionId);
    const evaluate = async expression => { const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId); if (exceptionDetails) throw Error(exceptionDetails.text + ' ' + (exceptionDetails.exception?.description || '')); return result.value; };
    const p = { sessionId, evaluate, exceptions, consoleErrors, network, writes: [],
      async load() { await browser.send('Page.navigate', { url: PAGE }, sessionId); await sleep(300);
        for (let i = 0; i < 150 && !(await evaluate("typeof birdmapBasemap!=='undefined'&&!!birdmapBasemap&&!!window.L").catch(() => false)); i++) await sleep(200);
        await evaluate(WATCH); },
      async reload() { this.writes.push(...await evaluate('window.__writes')); await this.load(); },
      state: () => evaluate(ST), close: async () => { browser.listeners = browser.listeners.filter(l => l !== listener); await browser.send('Target.closeTarget', { targetId }); },
      offline: on => browser.send('Network.emulateNetworkConditions', { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, sessionId) };
    if (ua) await this.send('Emulation.setUserAgentOverride', { userAgent: ua }, sessionId);
    if (touch) await this.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId);
    await p.load();
    return p;
  }
  dispose() { try { this.socket.close(); } catch {} this.proc.kill(); }
}

const wait = async (p, pred, ms = 15000) => { const end = Date.now() + ms; let s; while (Date.now() < end) { s = await p.state(); if (pred(s)) return s; await sleep(150); } return s; };
const view = (p, lat, lng, z) => p.evaluate(`(function(){var m=${MAP};m.setView([${lat},${lng}],${z},{animate:false});return 1;})()`);
const panBy = (p, x, y) => p.evaluate(`(function(){var m=${MAP};m.panBy([${x},${y}],{animate:false});return 1;})()`);
const choose = (p, label) => p.evaluate(`document.querySelector('.birdmap-basemap__choice[aria-label="${label}"]').click()`);
const workerLog = from => mock.log.slice(from);
// Waits until nothing is in flight at the mock and no trial runs (trials and probes end in real time).
async function quiet(p, ms = 20000) { const end = Date.now() + ms; await sleep(150); while (Date.now() < end) { const s = await p.state(); if (mock.inflight === 0 && s.phase !== 'trial') { await sleep(150); if (mock.inflight === 0) return; } await sleep(100); } }
// Moves the page's virtual clock `ms` forward, timer by timer, letting each probe or trial finish in between.
async function advance(p, ms, { cap = Infinity, onStep } = {}) {
  let left = ms;
  for (let n = 0; left > 0; n++) {
    if (n > 5000) throw Error('advance spin');
    await quiet(p);
    const step = Math.max(0, Math.min(left, cap, await p.evaluate('window.__vc.next()')));
    await p.evaluate(`window.__vc.step(${step})`); left -= step;
    if (onStep) await onStep(await p.evaluate('performance.now()'));
  }
  await quiet(p);
}
const probesOf = p => p.evaluate('window.__probes');
const gaps = (list, from) => list.map((x, i) => Math.round(x.t - (i ? list[i - 1].t : from)));
const within = (v, lo, hi) => v >= lo && v <= hi;
const LOCKED = s => s.locked && s.active === 'osm';
const L_BASE = '브이월드 일반지도 선택', L_SAT = '브이월드 위성영상 선택', L_HYB = '브이월드 하이브리드 선택', L_OSM = 'OSM 지도 선택';

// Opens a page with VWorld down, waits for the lock and returns the page with its lock time (virtual).
async function lockedPage(ctx, size, answer = DOWN) { mock.worker = answer; const p = await browser.open(ctx, size); await view(p, 36.3, 127.6, 11); const s = await wait(p, LOCKED); return { p, lockedAt: s.now, s }; }

// The harness's own count of a layer's view (not the controller's): every tile of the map's view at its (target) zoom
// inside window.KOREA_VIEW_BOUNDS; loaded = the <img> of that key complete, with pixels and Leaflet's loaded class.
const SHARE = `window.__share=function(l){var m=l._map,z=Math.round(m._animatingZoom?m._animateToZoom:m.getZoom()),b=m.getBounds(),k=L.latLngBounds(window.KOREA_VIEW_BOUNDS),nw=m.project(b.getNorthWest(),z),se=m.project(b.getSouthEast(),z),total=0,loaded=0,outside=0;
 for(var y=Math.floor(nw.y/256);y<=Math.ceil(se.y/256)-1;y++)for(var x=Math.floor(nw.x/256);x<=Math.ceil(se.x/256)-1;x++){var tb=L.latLngBounds(m.unproject([x*256,(y+1)*256],z),m.unproject([(x+1)*256,y*256],z));if(!k.overlaps(tb)){outside++;continue;}total++;var t=l._tiles[x+':'+y+':'+z],i=t&&t.el;if(i&&i.complete&&i.naturalWidth>0&&i.className.indexOf('leaflet-tile-loaded')>=0)loaded++;}
 return {z:z,total:total,loaded:loaded,outside:outside,share:total?Math.round(loaded/total*1000)/1000:0};};`;
const CASES = [
  { id: 'outage:1366x768:O1_cors_ok', run: async ctx => {
    const { p } = await lockedPage(ctx); mock.worker = OK; const n = mock.log.length;
    await advance(p, 80000); const s = await wait(p, s => s.active === 'vworld' && s.reason === 'ready');
    const after = workerLog(n), probeAt = after.findIndex(x => x.dest === 'empty');
    const c = { probes: after.filter(x => x.dest === 'empty').length, probe: after[probeAt], imagesBeforeProbe: after.slice(0, probeAt).length, images: after.filter(x => x.dest === 'image').length, state: s, corsErrors: p.consoleErrors.filter(e => /CORS|Access-Control/i.test(e) && e.includes(WORKER_HOST)) };
    c.ok = c.probes === 1 && c.probe.mode === 'cors' && c.probe.origin === ORIGIN && c.imagesBeforeProbe === 0 && c.images > 0 && after.every(x => x.dest === 'empty' || x.dest === 'image')
      && s.lastProbe === 'ok' && s.lastTrial === 'confirm' && c.corsErrors.length === 0;
    return [c, p]; } },
  { id: 'outage:1366x768:O2_six_hour_outage', run: async ctx => {
    const { p, lockedAt } = await lockedPage(ctx); const n = mock.log.length;
    await advance(p, 6 * 3600000); const probes = await probesOf(p), g = gaps(probes, lockedAt), after = workerLog(n);
    const fast = [[60000, 75000], [120000, 135000], [240000, 255000], [480000, 495000]];
    // Bounds on the count: shortest and longest pauses (plus about a second of real time per step).
    const span = 6 * 3600000, minFast = 900000, maxFast = 960000, most = 4 + Math.floor((span - minFast) / 900000), least = 4 + Math.floor((span - maxFast - 60000) / 1080000);
    const c = { probes: probes.length, gaps: g, images: after.filter(x => x.dest === 'image').length, probeRequests: after.filter(x => x.dest === 'empty').length, least, most };
    c.ok = c.images === 0 && c.probeRequests === c.probes && g.slice(0, 4).every((x, i) => within(x, fast[i][0], fast[i][1] + 2000)) && g.slice(4).every(x => within(x, 900000, 1082000)) && within(c.probes, least, most);
    return [c, p]; } },
  { id: 'outage:1366x768:O3_image_checks', run: async ctx => {
    const bad = [{ status: 200, type: 'text/plain', body: PNG }, { status: 200, type: 'text/html', body: Buffer.from('<!doctype html><title>notice</title>') }, { status: 200, type: 'image/png', body: PNG.subarray(0, 100) },
      { status: 200, type: 'image/png', body: Buffer.alloc(0) }, { status: 200, type: 'image/png', body: PNG64 },
      { status: 200, type: 'image/png', body: Buffer.alloc(3 * MIB, 1), slow: true }, { status: 200, type: 'image/png', body: Buffer.alloc(3 * MIB, 1), slow: true, length: false },
      { status: 302, location: 'https://www.vworld.kr/notice/serviceNotice.html' }];
    let k = 0; const { p } = await lockedPage(ctx); const n = mock.log.length;
    mock.worker = req => req.dest === 'empty' ? bad[Math.min(k++, bad.length - 1)] : DOWN();
    await advance(p, 5350000); const s = await p.state(), after = workerLog(n), probes = after.filter(x => x.dest === 'empty');
    const big = probes.slice(5, 7).map(x => x.sent), received = p.network.filter(x => x.type === 'Fetch').slice(5, 7).map(x => x.received || 0);
    const c = { probes: probes.length, statuses: probes.map(x => x.status), bigSent: big, bigReceived: received, closedEarly: probes.slice(5, 7).map(x => x.closedEarly), images: after.filter(x => x.dest === 'image').length,
      trials: (await p.evaluate('window.__trials')).length, noticeRequests: p.network.filter(x => /vworld\.kr/.test(x.url)).length, state: s };
    // 3 MiB: the stream stops past 2 MiB (with Content-Length: before reading); the mock never sends it all.
    c.ok = c.probes === 8 && c.images === 0 && c.trials === 0 && s.lastProbe === 'fail' && s.attempts === 9 && c.noticeRequests === 0
      && big.every(b => b < 3 * MIB) && c.closedEarly.every(Boolean) && received[1] <= 2 * MIB + 2 * CHUNK && received[0] <= 2 * MIB;
    return [c, p]; } },
  { id: 'outage:1366x768:O4_partial_outage_cache', run: async ctx => {
    const { p } = await lockedPage(ctx); mock.worker = req => req.dest === 'empty' ? OK(req) : DOWN(); const w0 = (await p.evaluate('window.__writes')).length;
    await advance(p, 80000); const s = await p.state(), probe = p.network.filter(x => x.type === 'Fetch').at(-1);
    const c = { state: s, trials: (await p.evaluate('window.__trials')).length, trialLayersLeft: await p.evaluate(`(function(){var m=${MAP},n=0;m.eachLayer(function(l){if(l._birdmapKind)n++;});return n;})()`),
      osmShown: await p.evaluate(`(function(){var m=${MAP},o=0;m.eachLayer(function(l){if(l._url&&l._url.indexOf('openstreetmap')>=0)o++;});return o;})()`), writes: (await p.evaluate('window.__writes')).length - w0,
      probeCache: probe && { fromDiskCache: probe.fromDiskCache, fromServiceWorker: probe.fromServiceWorker } };
    c.ok = s.active === 'osm' && s.locked && s.lastProbe === 'ok' && s.lastTrial === 'fail' && s.attempts === 2 && c.trials === 1 && c.trialLayersLeft === 0 && c.osmShown === 1 && c.writes === 0
      && c.probeCache && c.probeCache.fromDiskCache === false && c.probeCache.fromServiceWorker === false;
    return [c, p]; } },
  { id: 'outage:1366x768:O5_ninety_percent_boundary', run: async ctx => {
    mock.worker = OK; const cal = await browser.open(ctx); await view(cal, 36.3, 127.6, 11); await wait(cal, s => s.reason === 'ready');
    const total = await cal.evaluate(`(function(){var m=${MAP},t=0;m.eachLayer(function(l){if(l._birdmapKind)t=l._viewTiles().total;});return t;})()`); await cal.close();
    const need = Math.ceil(0.9 * total), out = { total, need };
    for (const [label, failing, expect] of [['at', total - need, 'confirm'], ['below', total - need + 1, 'fail']]) {
      const { p } = await lockedPage(ctx); let failed = 0; mock.worker = req => req.dest === 'image' && failed < failing ? (failed++, DOWN()) : OK(req);
      await advance(p, 80000); const s = await p.state(); out[label] = { failing, lastTrial: s.lastTrial, active: s.active }; await p.close();
      out[label].ok = s.lastTrial === expect && (expect === 'confirm' ? s.active === 'vworld' : s.active === 'osm');
    }
    out.ok = total >= 10 && out.at.ok && out.below.ok; return [out, null]; } },
  { id: 'outage:1366x768:O6_late_answer', run: async ctx => {
    const { p } = await lockedPage(ctx); const n = mock.log.length; mock.maxProbeInflight = 0;
    mock.worker = req => req.dest === 'empty' ? { ...OK(req), delay: 9000 } : OK(req);
    await quiet(p); await p.evaluate('window.__vc.step(' + Math.max(0, await p.evaluate('window.__vc.next()')) + ')'); await sleep(500);
    const sent = workerLog(n).filter(x => x.dest === 'empty').length; await choose(p, L_SAT); await sleep(400); const onSat = await wait(p, s => s.active === 'satellite' && s.reason === 'ready');
    await sleep(10000); await choose(p, L_BASE); await sleep(600); const s = await p.state(), probe = workerLog(n).find(x => x.dest === 'empty');
    const c = { sentBeforeSwitch: sent, aborted: probe && probe.closedEarly, maxProbeInflight: mock.maxProbeInflight, onSatellite: onSat.active, state: s };
    c.ok = sent === 1 && c.aborted === true && c.maxProbeInflight === 1 && onSat.active === 'satellite' && s.active === 'osm' && s.locked && s.lastProbe === 'aborted' && s.attempts === 1 && s.nextInMs > 30000;
    return [c, p]; } },
  ...[['1366x768', {}], ['390x844', { width: 390, height: 844, mobile: true }]].map(([size, dims]) => ({ id: `outage:${size}:O7_hidden_online_bypass`, run: async ctx => {
    const { p } = await lockedPage(ctx, dims); const before = (await probesOf(p)).length, due = (await p.state()).nextInMs;
    for (let i = 0; i < 10; i++) { await p.evaluate('window.__setHidden(true)'); await p.evaluate('window.__setHidden(false)'); await p.offline(true); await sleep(50); await p.offline(false); await sleep(50); }
    await sleep(1500); const afterFlaps = (await probesOf(p)).length - before, dueAfter = (await p.state()).nextInMs;
    await p.evaluate('window.__setHidden(true)'); await advance(p, 100000); const hiddenProbes = (await probesOf(p)).length - before;
    const shownAt = await p.evaluate('performance.now()'); await p.evaluate('window.__setHidden(false)'); await sleep(2500); const list = await probesOf(p);
    const c = { afterFlaps, due, dueAfter, hiddenProbes, afterShown: list.length - before, delayMs: list.length > before ? Math.round(list[before].t - shownAt) : null };
    c.ok = afterFlaps === 0 && dueAfter <= due && dueAfter > due - 10000 && hiddenProbes === 0 && c.afterShown === 1 && c.delayMs >= 950 && c.delayMs < 2500;
    return [c, p]; } })),
  { id: 'outage:1366x768:O8_flapping_two_hours', run: async ctx => {
    mock.worker = OK; const p = await browser.open(ctx); await view(p, 36.3, 127.6, 11); await wait(p, s => s.reason === 'ready');
    const start = await p.evaluate('performance.now()'); let up = true, moves = 0, maxTrialsInWindow = 0;
    mock.worker = req => up ? OK(req) : DOWN();
    await advance(p, 7200000, { cap: 60000, onStep: async now => { up = Math.floor((now - start) / 60000) % 2 === 1; if (Math.floor((now - start) / 300000) > moves) { moves++; const d = [[640, 0], [0, 640], [-640, 0], [0, -640]][moves % 4]; await panBy(p, d[0], d[1]); }
      maxTrialsInWindow = Math.max(maxTrialsInWindow, (await p.state()).trials); } });
    const trials = (await p.evaluate('window.__trials')).map(x => x.t), repairs = await p.evaluate('window.__repairs'), s = await p.state();
    const windowMax = (list, span) => Math.max(0, ...list.map(t => list.filter(u => u <= t && t - u < span).length));
    const c = { trials: trials.length, trialsPer30Min: windowMax(trials, 1800000), maxTrialsInWindowSeen: maxTrialsInWindow, trialsInWindowAtEnd: s.trials, trialsInLast30: trials.filter(t => s.now - t < 1800000).length,
      imageFailures: mock.log.filter(x => x.dest === 'image' && x.status === 502).length, probes: (await probesOf(p)).length, final: s.active + '/' + s.reason,
      repairs: repairs.length, repairsPer60s: windowMax(repairs.map(r => r.t), 60000), repairsConcurrentMax: Math.max(0, ...repairs.map(r => r.active + 1)), moves };
    c.ok = c.trials >= 1 && c.trialsPer30Min <= 3 && c.maxTrialsInWindowSeen <= 3 && c.trialsInWindowAtEnd === c.trialsInLast30 && c.repairsPer60s <= 8 && c.repairsConcurrentMax <= 2;
    return [c, p]; } },
  { id: 'outage:1366x768:O9_rate_limited', run: async ctx => {
    const busy = (extra = {}) => ({ status: 429, type: 'text/plain', body: Buffer.from('rate_limited'), ...extra }), out = {};
    for (const [label, answers, expect] of [
      ['default', [busy(), busy()], g => within(g[1], 60000, 77000) && within(g[2], 60000, 77000)],
      ['retryAfter', [busy({ headers: { 'Retry-After': '120', 'Access-Control-Expose-Headers': 'Retry-After' } })], g => within(g[1], 120000, 137000)],
      ['lasting', Array(20).fill(busy()), g => within(g[1], 60000, 77000) && within(g[2], 60000, 77000) && within(g[3], 120000, 137000)]]) {
      const { p, lockedAt } = await lockedPage(ctx); let k = 0; mock.worker = req => req.dest === 'empty' ? (k < answers.length ? answers[k++] : OK(req)) : OK(req);
      await advance(p, label === 'lasting' ? 420000 : 230000); const s = await p.state(), g = gaps(await probesOf(p), lockedAt);
      out[label] = { gaps: g, lastProbe: s.lastProbe, attempts: s.attempts, active: s.active };
      out[label].ok = expect(g) && (label === 'lasting' ? s.active === 'osm' && s.attempts === 2 : s.active === 'vworld' && s.attempts === 1); await p.close();
    }
    out.ok = out.default.ok && out.retryAfter.ok && out.lasting.ok; return [out, null]; } },
  { id: 'outage:1366x768:O10_saved_choice', run: async ctx => {
    mock.worker = OK; const p = await browser.open(ctx); await view(p, 36.3, 127.6, 11); await wait(p, s => s.reason === 'ready');
    await choose(p, L_OSM); const clicked = await p.evaluate('window.__writes.slice()'); const n = mock.log.length;
    await p.reload(); const first = await p.state(); mock.worker = DOWN; await advance(p, 7200000);
    mock.worker = OK; await advance(p, 3600000); await p.reload(); const second = await p.state(); const tail = await p.evaluate('window.__writes.slice()');
    const c = { clicked, writesAfterClick: p.writes.slice(clicked.length).concat(tail), first: first.active + '/' + first.preference, second: second.active + '/' + second.preference,
      stored: await p.evaluate("localStorage.getItem('birdmap.basemap.preference')"), workerRequests: workerLog(n).length };
    c.ok = clicked.join() === 'osm' && c.writesAfterClick.length === 0 && c.first === 'osm/osm' && c.second === 'osm/osm' && c.stored === 'osm' && c.workerRequests === 0;
    return [c, p]; } },
  { id: 'outage:1366x768:O11_hybrid', run: async ctx => {
    const out = {};
    { mock.worker = req => req.path.includes('/satellite/') ? DOWN() : OK(req); const p = await browser.open(ctx); await p.evaluate("localStorage.setItem('birdmap.basemap.preference','hybrid')"); await p.reload();
      await view(p, 36.3, 127.6, 11); await wait(p, LOCKED); const n = mock.log.length; await advance(p, 3600000); const after = workerLog(n), s = await p.state();
      out.a = { overlayRequests: after.filter(x => x.path.includes('/hybrid/')).length, probes: after.filter(x => x.dest === 'empty').map(x => x.path.split('/')[2]), active: s.active };
      out.a.ok = out.a.overlayRequests === 0 && out.a.probes.length >= 5 && out.a.probes.every(k => k === 'satellite') && s.active === 'osm'; await p.close(); }
    { let stage = 0; mock.worker = req => !req.path.includes('/hybrid/') ? OK(req) : stage === 0 || (stage === 1 && req.dest === 'image') ? DOWN() : OK(req);
      const p = await browser.open(ctx); await p.evaluate("localStorage.setItem('birdmap.basemap.preference','hybrid')"); await p.reload(); await view(p, 36.3, 127.6, 11);
      const first = await wait(p, s => s.active === 'satellite' && s.overlayLocked);
      // T1 (Codex PR #114): the measured window starts once the first satellite batch has finished (no tile of it still
      // loading, nothing in flight at the mock); from then on the satellite layer's own tile starts and loads are counted.
      const satDone = `(function(){var m=${MAP},t=null;m.eachLayer(function(l){if(l._birdmapKind==='satellite')t=l;});return !!t&&!t._loading&&t._noTilesToLoad();})()`;
      for (let i = 0; i < 100 && !(await p.evaluate(satDone)); i++) await sleep(150);
      const satelliteSettled = await p.evaluate(satDone); await quiet(p);
      const tagSatellite = `(function(){var m=${MAP},t=null;m.eachLayer(function(l){if(l._birdmapKind==='satellite')t=l;});if(t&&!t.__mark){t.__mark=1;t.__starts=0;t.__loads=0;t.on('tileloadstart',function(){t.__starts++;});t.on('tileload',function(){t.__loads++;});}return !!t&&t.__mark===1;})()`; await p.evaluate(tagSatellite);
      stage = 1; const n = mock.log.length, net = p.network.length;
      await advance(p, 80000); const mid = await p.state(); stage = 2; await advance(p, 140000); const s = await wait(p, s => s.active === 'hybrid'), after = workerLog(n);
      out.b = { first: first.active, mid: mid.active + '/' + mid.lastTrial, final: s.active, trials: (await p.evaluate('window.__trials')).map(x => x.kind), sameSatelliteLayer: await p.evaluate(`(function(){var m=${MAP},t=null;m.eachLayer(function(l){if(l._birdmapKind==='satellite')t=l;});return !!t&&t.__mark===1&&t.options.opacity!==0;})()`),
        satelliteProbes: after.filter(x => x.dest === 'empty' && x.path.includes('/satellite/')).length, overlayProbes: after.filter(x => x.dest === 'empty' && x.path.includes('/hybrid/')).length,
        satelliteSettled, satelliteImages: after.filter(x => x.dest !== 'empty' && x.path.includes('/satellite/')).length,
        satelliteBrowserRequests: p.network.slice(net).filter(x => x.url.includes('/satellite/')).length,
        satelliteTileReloads: await p.evaluate(`(function(){var m=${MAP},t=null;m.eachLayer(function(l){if(l._birdmapKind==='satellite')t=l;});return t?{starts:t.__starts,loads:t.__loads}:null;})()`) };
      out.b.ok = first.active === 'satellite' && out.b.mid === 'satellite/fail' && s.active === 'hybrid' && out.b.trials.join() === 'overlay,overlay' && out.b.sameSatelliteLayer === true && out.b.satelliteProbes === 0 && out.b.overlayProbes === 2
        && satelliteSettled === true && out.b.satelliteImages === 0 && out.b.satelliteBrowserRequests === 0 && out.b.satelliteTileReloads?.starts === 0 && out.b.satelliteTileReloads?.loads === 0; await p.close(); }
    out.ok = out.a.ok && out.b.ok; return [out, null]; } },
  { id: 'outage:1366x768:O12_tabs_and_cors_refusal', run: async ctx => {
    const out = {};
    { mock.worker = DOWN; const tabs = []; for (let i = 0; i < 3; i++) { const t = await browser.open(ctx); await view(t, 36.3, 127.6, 11); tabs.push({ t, at: (await wait(t, LOCKED)).now }); }
      await choose(tabs[0].t, L_OSM); const aBefore = (await probesOf(tabs[0].t)).length;
      for (const { t } of tabs) await advance(t, 1800000);
      const d = await browser.open(ctx); const ds = await d.state();
      const per = []; for (const { t, at } of tabs.slice(1)) { const g = gaps(await probesOf(t), at); per.push({ probes: g.length, ok: g.length >= 4 && within(g[0], 60000, 77000) && within(g[1], 120000, 137000) && within(g[2], 240000, 257000) }); }
      const bc = await Promise.all(tabs.slice(1).map(x => x.t.state()));
      out.a = { tabA: { probesAfterOsm: (await probesOf(tabs[0].t)).length - aBefore, active: (await tabs[0].t.state()).active }, tabD: ds.active + '/' + ds.preference, others: bc.map(s => s.active + '/' + s.preference), per };
      out.a.ok = out.a.tabA.probesAfterOsm === 0 && out.a.tabD === 'osm/osm' && out.a.others.every(x => x === 'osm/vworld') && per.every(x => x.ok);
      for (const { t } of tabs) await t.close(); await d.close(); }
    { mock.worker = OK; mock.allowed = 'https://wooil1964.github.io'; const p = await browser.open(await browser.context()); await view(p, 35.2, 128.9, 11); const shown = await wait(p, s => s.reason === 'ready');
      mock.worker = DOWN; await view(p, 37.5, 129.1, 11); await wait(p, LOCKED); mock.worker = OK; await advance(p, 80000); const s = await p.state();
      out.b = { screenBefore: shown.active, lastProbe: s.lastProbe, active: s.active, exceptions: p.exceptions.length, note: 'documented limit: a Worker that refuses this origin stops the automatic return (the explicit retry still works)' };
      out.b.ok = shown.active === 'vworld' && s.lastProbe === 'fail' && s.active === 'osm' && p.exceptions.length === 0; mock.allowed = ORIGIN; await p.close(); }
    out.ok = out.a.ok && out.b.ok; return [out, null]; } },
  // F1 residual (Codex PR #114 final review): a trial verdict follows the screen shown when it runs. The hook moves the map
  // inside the trial layer's own Leaflet event, after the controller's handler (registered before addTo) has run:
  //   a/b: the 13th or 12th tile error of the first screen (all its 24 tiles fail), then a 1600 px pan to tiles that load;
  //        Leaflet merges the move into the batch still loading (no new 'loading');
  //   c: the first screen 24/24, a 700 px pan inside its 'load' to tiles answering after 6 s;
  //   d: the first screen 20/24 (83 %, a failure at its end), a 1600 px pan inside that 'load' to tiles that load;
  //   e: no move, every tile fails: the trial fails at the 13th error, before its batch ends;
  //   f: pans (a square of 700 px) and zooms (11 and 12) every 500 ms with every tile answering after 1 s: no batch
  //      decides, the trial's own limits end it, one probe before it and none during it.
  { id: 'outage:1366x768:O13_verdict_follows_view', run: async ctx => {
    const out = {}, tileX = req => { const m = /\/(\d+)\/(\d+)\/(\d+)\.(png|jpeg)/.exec(req.path); return req.dest === 'image' && m && +m[1] === 11 ? +m[2] : null; };
    const isTile = req => req.dest === 'image' && /\/\d+\/\d+\/\d+\.(png|jpeg)/.test(req.path);
    const HOOK = `(function(){${SHARE}
var F=window.__f1={adopt:[],end:null,pan:null,loadingAfterPan:0,errors:0,loads:0,moves:0},M=window.__mode,add=L.GridLayer.prototype.onAdd,rem=L.GridLayer.prototype.onRemove,op=L.GridLayer.prototype.setOpacity;
var range=function(l,m){var r=l._pxBoundsToTileRange(l._getTiledPixelBounds(m.getCenter())),w=l._viewTiles();return {min:r.min.x,max:r.max.x,total:w.total,loaded:w.loaded,failed:w.failed.length};};
var mine=function(l){return l._birdmapKind&&l.options.opacity===0&&F.layer===l;};
L.GridLayer.prototype.onAdd=function(map){var l=this;if(l._birdmapKind&&l.options.opacity===0&&!F.layer){F.layer=l;F.start=performance.now();
 var pan=function(){F.before=range(l,map);F.pan={errors:F.errors,loading:!!l._loading};l.on('loading',function(){F.loadingAfterPan++;});map.panBy([M.dx,0],{animate:false});F.after=range(l,map);};
 l.on('tileerror',function(){F.errors++;if(M.kind==='error'&&F.errors===M.n&&!F.pan)pan();});
 l.on('load',function(e){F.loads++;if(M.kind==='load'&&!F.pan&&!(e&&e.cancelled))pan();});
 if(M.kind==='storm'){var iv=setInterval(function(){if(F.end||F.adopt.length||F.moves>=200){clearInterval(iv);return;}var d=[[700,0],[0,700],null,[-1400,0],[0,-1400],null][F.moves%6];F.moves++;if(d)map.panBy(d,{animate:false});else map.setZoom(map.getZoom()===11?12:11,{animate:false});},500);}}
 return add.apply(this,arguments);};
L.GridLayer.prototype.onRemove=function(map){if(mine(this)&&!F.end)F.end={ms:performance.now()-F.start,errors:F.errors,loads:F.loads};return rem.apply(this,arguments);};
L.GridLayer.prototype.setOpacity=function(v){if(mine(this)&&v===1){var o=false;this._map.eachLayer(function(x){if(x._url&&x._url.indexOf('openstreetmap')>=0)o=true;});var w=this._viewTiles();F.adopt.push({total:w.total,loaded:w.loaded,failed:w.failed.length,osmStillShown:o,own:window.__share(this)});}return op.apply(this,arguments);};return 1;})()`;
    const sub = async (mode, worker) => {
      const { p } = await lockedPage(ctx); await p.evaluate(`window.__mode=${JSON.stringify(mode)}`); await p.evaluate(HOOK);
      const probes0 = (await probesOf(p)).length; mock.worker = worker; await advance(p, mode.kind === 'storm' ? 100000 : 80000); await sleep(300);
      const s = await p.state(), f = await p.evaluate('(function(){var F=window.__f1,c=Object.assign({},F);delete c.layer;return c;})()'), probes = await probesOf(p);
      const r = { ...f, state: { active: s.active, lastTrial: s.lastTrial, attempts: s.attempts, trials: s.trials, nextInMs: s.nextInMs }, probes: probes.length - probes0,
        probesDuringTrial: probes.filter(x => x.t > f.start && (!f.end || x.t < f.start + f.end.ms)).length, exceptions: p.exceptions.length };
      await p.close(); return r;
    };
    const adopted = r => r.adopt.length === 1 && r.adopt[0].loaded >= 0.9 * r.adopt[0].total && r.adopt[0].own?.share >= 0.9 && r.adopt[0].osmStillShown === true && r.state.active === 'vworld' && r.state.lastTrial === 'confirm' && r.state.trials === 1 && r.exceptions === 0;
    for (const [key, n] of [['a', 13], ['b', 12]]) {
      const r = out[key] = await sub({ kind: 'error', n, dx: 1600 }, req => { const x = tileX(req); return x !== null && x < 1753 ? DOWN() : OK(req); });
      r.ok = adopted(r) && r.pan?.errors === n && r.pan.loading === true && r.loadingAfterPan === 0 && r.before.max < 1753 && r.after.min >= 1753 && r.before.total === 24 && r.adopt[0].failed === 0;
    }
    { const r = out.c = await sub({ kind: 'load', dx: 700 }, req => { const x = tileX(req); return x !== null && x >= 1753 ? { ...OK(req), delay: 6000 } : OK(req); });
      r.ok = adopted(r) && r.before?.loaded === r.before.total && r.before.total > 0 && r.after.loaded < r.after.total; }
    { const r = out.d = await sub({ kind: 'load', dx: 1600 }, req => { const x = tileX(req); return x === 1747 ? DOWN() : OK(req); });
      r.ok = adopted(r) && r.before?.total === 24 && r.before.loaded < 0.9 * r.before.total && r.before.failed > 0 && r.after.min >= 1753 && r.loadingAfterPan === 1; }
    { const r = out.e = await sub({ kind: 'none' }, req => tileX(req) !== null ? DOWN() : OK(req));
      r.ok = r.state.lastTrial === 'fail' && r.state.attempts === 2 && r.state.active === 'osm' && r.adopt.length === 0 && r.end && r.end.errors >= 13 && r.end.errors < 24 && r.end.loads === 0 && r.exceptions === 0; }
    { const r = out.f = await sub({ kind: 'storm' }, req => isTile(req) ? { ...OK(req), delay: 1000 } : OK(req));
      // Either limit may end it: the 30 s cap (cancelled, stage kept) or 12 s without a tile of the layer answering (failed).
      const cap = r.state.lastTrial === 'cancel' && r.state.attempts === 1 && r.end?.ms >= 29000, idle = r.state.lastTrial === 'fail' && r.state.attempts === 2 && r.end?.ms >= 11500;
      r.ok = (cap || idle) && r.end.ms <= 31000 && r.state.trials === 1 && r.state.active === 'osm' && r.adopt.length === 0 && r.moves >= 10
        && r.probes === 1 && r.probesDuringTrial === 0 && r.state.nextInMs > 0 && r.state.nextInMs <= (cap ? 30000 : 120000) && r.exceptions === 0; }
    out.ok = ['a', 'b', 'c', 'd', 'e', 'f'].every(k => out[k].ok === true); return [out, null]; } },
  // Mobile and moving maps (Codex PR #114 mobile review): a trial is adopted only once the map has stopped and at least
  // 90 % of every valid tile the view needs has loaded. At each adoption the harness records its own count: the tiles of
  // the map's view at its (target) zoom, inside window.KOREA_VIEW_BOUNDS, loaded = an <img> of that key complete with
  // pixels and Leaflet's loaded class; and whether the map was moving (drag, pan animation, zoom animation, zoom rest).
  //   a: phone (390x844, mobile UA, touch): a real touch drag of 250 px held while the first batch (tiles after 1.5 s)
  //      ends; Leaflet creates no tile during a touch drag; then the finger lifts;
  //   b: two animated zooms 400 ms apart while the first screen loads (z11 after 1.5 s, z12 after 0.6 s): the second is
  //      a burst, so after it ends z13 is not created until the zoom settles while z12 finishes underneath;
  //   c: PC mouse fling (inertia), tiles after 1.2 s;  d: PC mouse drag of 300 px held while the first batch ends;
  //   e: one animated zoom while the first screen loads (z11 after 1.5 s, z12 at once: it loads during the animation);  f: a view across the domestic edge (z9, 36.0, 131.0), no move;
  //   g: Hybrid: the label overlay trial with a mouse drag held over its first batch;  h: no move, all tiles load.
  { id: 'outage:1366x768:O14_trial_view_while_moving', run: async ctx => {
    const out = {}, PHONE = { width: 390, height: 844, mobile: true, touch: true, ua: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36' };
    const isTile = req => req.dest === 'image' && /\/\d+\/\d+\/\d+\.(png|jpeg)/.test(req.path);
    const HOOK = `(function(){var F=window.__m={adopt:[],loads:0,loadsMoving:0,start:null},M=window.__mode,add=L.GridLayer.prototype.onAdd,op=L.GridLayer.prototype.setOpacity;
${SHARE}
var moving=function(l){var m=l._map;return {drag:!!(m.dragging&&m.dragging.moving()),pan:!!(m._panAnim&&m._panAnim._inProgress),zoom:!!m._animatingZoom,rest:!!l._zoomRest};};
var any=function(v){return v.drag||v.pan||v.zoom||v.rest;};
L.GridLayer.prototype.onAdd=function(map){var l=this;if(l._birdmapKind&&l.options.opacity===0&&!F.layer){F.layer=l;F.kind=l._birdmapKind;F.start=performance.now();
 l.on('load',function(e){if(e&&e.cancelled)return;F.loads++;if(any(moving(l)))F.loadsMoving++;if(F.loads===1)F.first=window.__share(l);});}
 return add.apply(this,arguments);};
L.GridLayer.prototype.setOpacity=function(v){if(this===F.layer&&v===1){var o=false;this._map.eachLayer(function(x){if(x._url&&x._url.indexOf('openstreetmap')>=0)o=true;});F.adopt.push(Object.assign(window.__share(this),{moving:moving(this),osmStillShown:o,ms:Math.round(performance.now()-F.start)}));}return op.apply(this,arguments);};return 1;})()`;
    const M = (p, type, x, y, extra = {}) => browser.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra }, p.sessionId);
    const T = (p, type, pts) => browser.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y]) => ({ x, y })) }, p.sessionId);
    const F = p => p.evaluate('(function(){var c=Object.assign({},window.__m);delete c.layer;return c;})()');
    // A point of the bare map (no control or panel over it), near the middle.
    const spot = p => p.evaluate(`(function(){var m=${MAP},c=m.getContainer(),r=c.getBoundingClientRect(),x=Math.round(r.left+r.width/2);for(var d=0;d<r.height/2-40;d+=20)for(var s of [1,-1]){var y=Math.round(r.top+r.height/2+s*d),e=document.elementFromPoint(x,y);if(e&&c.contains(e)&&!e.closest('.leaflet-control')&&(e.classList.contains('leaflet-tile')||e===c||e.closest('.leaflet-tile-pane')))return [x,y];}return [x,Math.round(r.top+r.height/2)];})()`);
    // Steps the virtual clock to the probe, then waits (real time) until the trial layer is added.
    const toTrial = async p => { for (let i = 0; i < 60; i++) { if (await p.evaluate('window.__m.start!==null')) return true; const s = await p.state(); if (s.phase !== 'probe' && s.phase !== 'trial') await p.evaluate('window.__vc.step(Math.max(0,window.__vc.next()))'); await sleep(100); } return false; };
    const until = async (p, pred, ms) => { const end = Date.now() + ms; let f; while (Date.now() < end) { f = await F(p); if (pred(f)) return f; await sleep(100); } return F(p); };
    // Each part in its own browser context (its own storage).
    const prep = async (size, worker, mode, setup) => {
      const c = await browser.context(); const { p } = setup ? await setup(c) : await lockedPage(c, size); await p.evaluate(`window.__mode=${JSON.stringify(mode)}`); await p.evaluate(HOOK);
      mock.worker = worker; const trial = await toTrial(p); return { p, trial };
    };
    const finish = async (p, r) => { const s = await p.state(); Object.assign(r, await F(p), { state: { active: s.active, overlay: s.overlay, lastTrial: s.lastTrial, trials: s.trials }, exceptions: p.exceptions.length }); await p.close(); return r; };
    const still = a => a && !a.moving.drag && !a.moving.pan && !a.moving.zoom && !a.moving.rest;
    const good = (r, active = 'vworld') => r.trial === true && r.adopt.length === 1 && r.adopt[0].share >= 0.9 && still(r.adopt[0]) && r.state.active === active && r.state.lastTrial === 'confirm' && r.state.trials === 1 && r.exceptions === 0;
    const late = ms => req => isTile(req) ? { ...OK(req), delay: ms } : OK(req);
    { const { p, trial } = await prep(PHONE, late(1500), { kind: 'hold' }); const r = { trial };
      const [x, y] = await spot(p); await T(p, 'touchStart', [[x, y]]); for (let i = 1; i <= 10; i++) { await T(p, 'touchMove', [[x - 25 * i, y]]); await sleep(30); }
      r.mid = await until(p, f => f.loads >= 1, 15000); await sleep(800); r.mid = { loads: r.mid.loads, adopted: (await F(p)).adopt.length, view: await p.evaluate('window.__share(window.__m.layer)'), mobileLeaflet: await p.evaluate('L.Browser.mobile&&L.Browser.touch') };
      await sleep(150); await T(p, 'touchEnd', []); await until(p, f => f.adopt.length > 0, 15000);
      out.a = await finish(p, r); r.ok = good(r) && r.mid.mobileLeaflet === true && r.mid.adopted === 0 && r.mid.view.share < 0.9 && r.loadsMoving >= 1; }
    const byZoom = ms => req => { const m = /\/(\d+)\/\d+\/\d+\.(png|jpeg)/.exec(req.path); return isTile(req) && m && ms[+m[1]] ? { ...OK(req), delay: ms[+m[1]] } : OK(req); };
    const zoomIn = p => p.evaluate(`(function(){${MAP}.zoomIn();return 1;})()`);
    { const { p, trial } = await prep(undefined, byZoom({ 11: 1500, 12: 600 }), { kind: 'none' }); const r = { trial };
      await sleep(100); await zoomIn(p); await sleep(400); await zoomIn(p); await until(p, f => f.adopt.length > 0, 15000);
      out.b = await finish(p, r); r.ok = good(r) && r.adopt[0].z === 13; }
    { const { p, trial } = await prep(undefined, late(1200), { kind: 'hold' }); const r = { trial }; const [x, y] = await spot(p);
      await M(p, 'mousePressed', x, y); for (let i = 1; i <= 10; i++) { await M(p, 'mouseMoved', x - 10 * i, y); await sleep(10); } await M(p, 'mouseReleased', x - 100, y);
      r.inertia = await p.evaluate(`!!(${MAP}._panAnim&&${MAP}._panAnim._inProgress)`); await until(p, f => f.adopt.length > 0, 15000);
      out.c = await finish(p, r); r.ok = good(r) && r.inertia === true; }
    { const { p, trial } = await prep(undefined, late(1200), { kind: 'hold' }); const r = { trial }; const [x, y] = await spot(p);
      await M(p, 'mousePressed', x, y); for (let i = 1; i <= 10; i++) { await M(p, 'mouseMoved', x - 30 * i, y); await sleep(30); }
      r.mid = await until(p, f => f.loads >= 1, 15000); await sleep(800); r.mid = { loads: r.mid.loads, adopted: (await F(p)).adopt.length };
      await M(p, 'mouseReleased', x - 300, y); await until(p, f => f.adopt.length > 0, 15000);
      out.d = await finish(p, r); r.ok = good(r) && r.mid.loads >= 1 && r.mid.adopted === 0; }
    { const { p, trial } = await prep(undefined, byZoom({ 11: 1500 }), { kind: 'none' }); const r = { trial };
      await sleep(300); await zoomIn(p); await until(p, f => f.adopt.length > 0, 15000);
      out.e = await finish(p, r); r.ok = good(r) && r.adopt[0].z === 12; }
    { const { p, trial } = await prep(undefined, OK, { kind: 'none' }, async c => { mock.worker = DOWN; const p = await browser.open(c); await view(p, 36.0, 131.0, 9); await wait(p, LOCKED); return { p }; });
      const r = { trial }; await until(p, f => f.adopt.length > 0, 15000); out.f = await finish(p, r); r.ok = good(r) && r.adopt[0].outside > 0 && r.adopt[0].z === 9; }
    { const setup = async c => { mock.worker = req => req.path.includes('/hybrid/') ? DOWN() : OK(req); const p = await browser.open(c); await p.evaluate("localStorage.setItem('birdmap.basemap.preference','hybrid')"); await p.reload();
        await view(p, 36.3, 127.6, 11); await wait(p, s => s.active === 'satellite' && s.overlayLocked); return { p }; };
      const { p, trial } = await prep(undefined, req => req.path.includes('/hybrid/') && isTile(req) ? { ...OK(req), delay: 1200 } : OK(req), { kind: 'hold' }, setup); const r = { trial }; const [x, y] = await spot(p);
      await M(p, 'mousePressed', x, y); for (let i = 1; i <= 10; i++) { await M(p, 'mouseMoved', x - 30 * i, y); await sleep(30); }
      r.mid = await until(p, f => f.loads >= 1, 15000); await sleep(800); r.mid = { loads: r.mid.loads, adopted: (await F(p)).adopt.length };
      await M(p, 'mouseReleased', x - 300, y); await until(p, f => f.adopt.length > 0, 15000);
      out.g = await finish(p, r); r.ok = r.kind === 'overlay' && r.trial === true && r.adopt.length === 1 && r.adopt[0].share >= 0.9 && still(r.adopt[0]) && r.state.active === 'hybrid' && r.state.lastTrial === 'confirm' && r.mid.adopted === 0 && r.exceptions === 0; }
    { const { p, trial } = await prep(undefined, OK, { kind: 'none' }); const r = { trial }; await until(p, f => f.adopt.length > 0, 15000);
      out.h = await finish(p, r); r.ok = good(r) && r.adopt[0].share === 1 && r.adopt[0].osmStillShown === true; }
    out.ok = 'abcdefgh'.split('').every(k => out[k]?.ok === true); return [out, null]; } }
];

const ids = CASES.map(c => c.id);
if (!Array.isArray(LISTED) || JSON.stringify([...LISTED].sort()) !== JSON.stringify([...ids].sort()) || new Set(ids).size !== ids.length) {
  console.log('CASES the harness and cases.json outage.cases differ: ' + JSON.stringify({ harness: ids, listed: LISTED })); process.exit(1);
}
const only = process.env.OUTAGE_ONLY ? process.env.OUTAGE_ONLY.split(',') : null;
const results = [];
const browser = await Browser.launch();
try {
  { const ctx = await browser.context(); const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId: ctx }); const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
    const { result } = await browser.send('Runtime.evaluate', { expression: "(function(){var c=document.createElement('canvas');c.width=c.height=256;var g=c.getContext('2d');g.fillStyle='#3a7';g.fillRect(0,0,256,256);return c.toDataURL('image/jpeg',0.8).split(',')[1];})()", returnByValue: true }, sessionId);
    JPEG = Buffer.from(result.value, 'base64'); await browser.send('Target.closeTarget', { targetId }); }
  for (const c of CASES) {
    if (only && !only.some(o => c.id.includes(o))) continue;
    const ctx = await browser.context(), t0 = Date.now(); mock.allowed = ORIGIN;
    let checks, page;
    try { [checks, page] = await c.run(ctx); } catch (error) { checks = { ok: false, error: String(error?.message ?? error).slice(0, 300) }; }
    const exceptions = page ? page.exceptions : [];
    if (page) await page.close().catch(() => {});
    await browser.send('Target.disposeBrowserContext', { browserContextId: ctx }).catch(() => {});
    const ok = checks.ok === true && exceptions.length === 0;
    results.push({ id: c.id, ok, seconds: Math.round((Date.now() - t0) / 1000), checks, exceptions });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${c.id} ${JSON.stringify(checks).slice(0, 1500)}`);
  }
} catch (error) { results.push({ harness: String(error?.message ?? error) }); console.log('HARNESS', String(error?.message ?? error)); }
finally { browser.dispose(); pageServer.close(); tlsServer.close(); await sleep(500); try { rmSync(work, { recursive: true, force: true }); } catch {} }
if (mock.errors.length) results.push({ harness: 'mock server errors: ' + JSON.stringify(mock.errors.slice(0, 5)) });
const failed = results.filter(r => r.ok !== true).length;
mkdirSync(dirname(resolve(resultPath)), { recursive: true });
const controllerSha256 = createHash('sha256').update(readFileSync(join(ROOT, 'assets/birdmap-basemap.js'))).digest('hex');
writeFileSync(resultPath, JSON.stringify({ schema: 'basemap-outage/v1', sha: process.env.GITHUB_SHA ?? null, controllerSha256, origin: 'page http://127.0.0.1, Worker and OSM via local TLS mock', passed: results.length - failed, failed, results }, null, 2) + '\n');
console.log(JSON.stringify({ outage: true, passed: results.length - failed, failed }));
if (failed) process.exitCode = 1;
