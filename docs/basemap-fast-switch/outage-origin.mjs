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
  async open(contextId, { width = 1366, height = 768, mobile = false } = {}) {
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
    const evaluate = async expression => { const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId); if (exceptionDetails) throw Error(exceptionDetails.text + ' ' + (exceptionDetails.exception?.description || '')); return result.value; };
    const p = { sessionId, evaluate, exceptions, consoleErrors, network, writes: [],
      async load() { await browser.send('Page.navigate', { url: PAGE }, sessionId); await sleep(300);
        for (let i = 0; i < 150 && !(await evaluate("typeof birdmapBasemap!=='undefined'&&!!birdmapBasemap&&!!window.L").catch(() => false)); i++) await sleep(200);
        await evaluate(WATCH); },
      async reload() { this.writes.push(...await evaluate('window.__writes')); await this.load(); },
      state: () => evaluate(ST), close: async () => { browser.listeners = browser.listeners.filter(l => l !== listener); await browser.send('Target.closeTarget', { targetId }); },
      offline: on => browser.send('Network.emulateNetworkConditions', { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, sessionId) };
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
    out.ok = out.a.ok && out.b.ok; return [out, null]; } }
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
