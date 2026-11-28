// F1 reproduction in Chrome (Codex PR #114 stale_confirm_on_move), built from outage-origin.mjs with one case.
//   CHROME_PATH=... node f1-stale-confirm-repro.mjs <repo checkout> <result.json>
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


// F1 reproduction (Codex stale_confirm_on_move): the trial's first batch loads, and inside that same 'load' event the map
// pans 700 px east; the new tiles (x >= 1753 at z11) answer only after 6 s. The adoption moment records the trial view.
const HOOK = `(function(){window.__adopt=[];var add=L.GridLayer.prototype.onAdd,op=L.GridLayer.prototype.setOpacity;
L.GridLayer.prototype.onAdd=function(map){if(this._birdmapKind&&this.options.opacity===0&&!window.__pan){window.__pan=1;var l=this;l.once('load',function(){window.__first=l._viewTiles();map.panBy([700,0],{animate:false});window.__afterPan=l._viewTiles();});}return add.apply(this,arguments);};
L.GridLayer.prototype.setOpacity=function(v){if(this._birdmapKind&&this.options.opacity===0&&v===1){var m=this._map,o=false;m.eachLayer(function(x){if(x._url&&x._url.indexOf('openstreetmap')>=0)o=true;});var w=this._viewTiles();window.__adopt.push({total:w.total,loaded:w.loaded,osmStillShown:o});}return op.apply(this,arguments);};return 1;})()`;
const CASES = [
  { id: 'F1_stale_confirm_on_move', run: async ctx => {
    const { p } = await lockedPage(ctx); await p.evaluate(HOOK);
    mock.worker = req => { const m = /\/(\d+)\/(\d+)\/(\d+)\.(png|jpeg)/.exec(req.path); return req.dest === 'image' && m && +m[1] === 11 && +m[2] >= 1753 ? { ...OK(req), delay: 6000 } : OK(req); };
    await advance(p, 80000); const s = await wait(p, s => s.active === 'vworld' && s.reason === 'ready', 20000);
    const c = { first: await p.evaluate('window.__first'), afterPan: await p.evaluate('window.__afterPan'), adopt: await p.evaluate('window.__adopt'), state: { active: s.active, lastTrial: s.lastTrial, trials: s.trials } };
    const a = c.adopt[0];
    c.ok = c.first?.total > 0 && c.first.loaded === c.first.total && c.afterPan?.loaded < c.afterPan?.total && c.adopt.length === 1 && a.loaded >= 0.9 * a.total && a.osmStillShown === true && s.active === 'vworld';
    return [c, p]; } }
];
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
