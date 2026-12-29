/* 회귀: 접속 안내 제거 후 실제 index.html·Chromium(CDP)으로 바로 지도 이용이 가능한지 검증한다.
   직접 접속, 카페 경유, 외부 링크, 개별 탐조지, 공유 링크, 모바일에서 안내창이 존재하지 않아야 한다.
   카페 링크·지도 조작·탐조지 팝업은 유지한다.
   운영 데이터 보호: 로컬 서버로 열고, localhost 밖으로 나가는 GET 이외 요청을 차단한다.
   실행: node --test .github/scripts/test_birdmap_entry_browser.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFile, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, extname, join, resolve, sep } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHROME = ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium/chrome-linux/chrome',
  process.env.CHROME_PATH].filter(Boolean).find((path) => existsSync(path));
const MAP = 'map_7010a44f6ac2025090f0fe07508ed485';
const KEY = 'birdmap.cafeIntroSeen';
const READY = "typeof L!=='undefined'&&typeof markerRegistry!=='undefined'&&Object.keys(markerRegistry).length>0&&document.readyState==='complete'";
const DIALOG = "!!document.getElementById('birdmapEntryDialog')";
const POPUP = "(document.querySelector('.leaflet-popup-content')||{}).textContent||''";
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let proc, socket, profile, server, origin, seq = 0;
const pending = new Map(), listeners = new Set();
function send(method, params = {}, sessionId) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

test.before(async () => {
  assert.ok(CHROME, '사전 설치된 Chromium을 찾지 못했다');
  server = createServer((req, res) => {
    let file = join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (!file.startsWith(ROOT + sep) && file !== ROOT) { res.writeHead(403); return res.end(); }
    try { if (statSync(file).isDirectory()) file = join(file, 'index.html'); } catch { /* 404 below */ }
    readFile(file, (error, data) => {
      if (error) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = 'http://127.0.0.1:' + server.address().port;
  profile = mkdtempSync(join(tmpdir(), 'birdmap-entry-'));
  proc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--hide-scrollbars', '--host-resolver-rules=MAP cafe.naver.com ~NOTFOUND, MAP m.cafe.naver.com ~NOTFOUND',
    '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DevTools 미기동:\n' + stderr.slice(0, 500))), 30000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk;
      const match = stderr.match(/ws:\/\/\S+/);
      if (match) { clearTimeout(timer); resolve(match[0]); }
    });
  });
  socket = new WebSocket(endpoint);
  await new Promise((resolve) => socket.addEventListener('open', resolve));
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      return message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result);
    }
    for (const listener of listeners) listener(message);
  });
});
test.after(() => {
  try { socket.close(); } catch { /* 이미 닫힘 */ }
  if (proc) proc.kill();
  if (server) server.close();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* 임시 프로필 */ }
});

const newSession = async () => (await send('Target.createBrowserContext')).browserContextId;

async function open(path, { context, width = 1366, height = 800, mobile = false, init = [], referrer } = {}) {
  context ??= await newSession();
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId: context });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const entryErrors = [], blocked = [];
  const listener = (m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      if (String(d.url || '').includes('birdmap-entry.js') || /birdmap-entry/.test(d.exception?.description || '')) entryErrors.push(d.exception?.description || d.text);
    }
    if (m.method === 'Fetch.requestPaused') {
      const { requestId, request } = m.params;
      const local = request.url.startsWith(origin);
      if ((!local && request.method !== 'GET') || /cloudflareinsights\.com\/cdn-cgi\/rum/.test(request.url)) {
        blocked.push(request.method + ' ' + request.url);
        send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId).catch(() => {});
      } else send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {});
    }
  };
  listeners.add(listener);
  await send('Runtime.enable', {}, sessionId);
  await send('Page.enable', {}, sessionId);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }, sessionId);
  await send('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false }, sessionId);
  for (const source of init) await send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId);
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.text + ' ' + (exceptionDetails.exception?.description || ''));
    return result.value;
  };
  const waitFor = async (expression, ms = 40000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) if (await evaluate(expression).catch(() => false)) return true;
    return false;
  };
  const settle = async () => { assert.ok(await waitFor(READY), '지도 초기화'); await sleep(1500); };
  const go = async (url, extra = {}) => { await send('Page.navigate', { url, ...extra }, sessionId); await sleep(300); await settle(); };
  const page = {
    sessionId, targetId, context, evaluate, waitFor, settle, entryErrors, blocked,
    go: (p, extra) => go(origin + p, extra),
    dialog: () => evaluate(DIALOG),
    popup: () => evaluate(POPUP),
    center: () => evaluate(`(()=>{const c=${MAP}.getCenter();return [+c.lat.toFixed(6),+c.lng.toFixed(6),${MAP}.getZoom()]})()`),
    zoom: () => evaluate(`${MAP}.getZoom()`),
    session: () => evaluate('(()=>{try{return Object.keys(sessionStorage).sort()}catch(e){return null}})()'),
    async clickIn(selector) {
      const at = await evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', clickCount: 1 }, sessionId);
      await sleep(400);
    },
    async key(key, code) {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code }, sessionId);
      await sleep(250);
    },
    async wheel() {
      await evaluate(`${MAP}.closePopup();0`); await sleep(300);
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: width / 2, y: height / 2 + 40, deltaX: 0, deltaY: -300 }, sessionId);
      await sleep(1500);
    },
    async drag() {
      await evaluate(`${MAP}.closePopup();0`); await sleep(300);
      const [x, y] = [width / 2, height / 2 + 40];
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId);
      for (let i = 1; i <= 10; i++) { await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + i * 15, y: y + i * 8, button: 'left', buttons: 1 }, sessionId); await sleep(20); }
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + 150, y: y + 80, button: 'left', clickCount: 1 }, sessionId);
      await sleep(1200);
    },
    async pinch({ keepPopup = false } = {}) {
      if (!keepPopup) { await evaluate(`${MAP}.closePopup();0`); await sleep(300); }
      await send('Input.synthesizePinchGesture', { x: width / 2, y: height * 0.6, scaleFactor: 2.5, gestureSourceType: 'touch' }, sessionId);
      await sleep(1500);
    },
    async reload() { await send('Page.reload', {}, sessionId); await sleep(300); await settle(); },
    async history(step) {
      const { currentIndex, entries } = await send('Page.getNavigationHistory', {}, sessionId);
      await send('Page.navigateToHistoryEntry', { entryId: entries[currentIndex + step].id }, sessionId);
      await sleep(300); await settle();
    },
    async close() { listeners.delete(listener); await send('Target.closeTarget', { targetId }).catch(() => {}); },
  };
  await send('Page.navigate', { url: origin + path, ...(referrer ? { referrer, referrerPolicy: 'unsafeUrl' } : {}) }, sessionId);
  await sleep(300);
  await settle();
  return page;
}
const done = async (page) => {
  assert.deepEqual(page.entryErrors, [], '안내 스크립트 오류 없음');
  assert.ok(!page.blocked.some((x) => !/cloudflareinsights|^POST https:\/\/birdmap-events/.test(x)), '예상 밖의 외부 쓰기 요청 없음: ' + page.blocked.join(', '));
  await page.close();
  await send('Target.disposeBrowserContext', { browserContextId: page.context }).catch(() => {});
};

const assertDirectEntry = async (page) => {
  assert.equal(await page.dialog(), false, '접속 안내창 없음');
  assert.equal(await page.evaluate("!!document.querySelector('script[src*=birdmap-entry]')"), false, '안내 스크립트 미로딩');
  const keys = await page.session();
  assert.ok(keys === null || !keys.includes(KEY), '새 접속 안내 기록 없음');
  assert.equal(await page.evaluate("history.state?.['birdmap.cafeIntroSeen'] === true"), false, '새 접속 안내 이력 없음');
};

test('직접 접속: 조작 가능하며 새로고침·새 탭에도 안내가 없다', async () => {
  const page = await open('/');
  await assertDirectEntry(page);
  const z0 = await page.zoom();
  await page.wheel();
  assert.ok(await page.zoom() > z0, '바로 휠 확대');
  const before = await page.center();
  await page.drag();
  const after = await page.center();
  assert.ok(before[0] !== after[0] || before[1] !== after[1], '바로 드래그 이동');
  await page.reload();
  await assertDirectEntry(page);
  const other = await open('/', { context: page.context });
  await assertDirectEntry(other);
  await other.close();
  await done(page);
});

test('공식 카페 링크 및 외부 유입에도 모든 이용자가 바로 지도에 진입한다', async () => {
  const official = await open('/?from=deulmoe-cafe&site=49');
  await assertDirectEntry(official);
  assert.ok(await official.waitFor("!!document.querySelector('.leaflet-popup-content')", 10000));
  assert.match(await official.popup(), /호미곶/);
  await done(official);
  for (const referrer of ['https://cafe.naver.com/withbirds/123', 'https://example.com/birding']) {
    const page = await open('/', { referrer });
    assert.equal(await page.evaluate('document.referrer'), referrer, '출처 전달');
    await assertDirectEntry(page);
    await done(page);
  }
});

test('공유·개별 탐조지 주소에서 바로 탐조지 팝업이 표시된다', async () => {
  const share = await open('/share/49/');
  assert.ok(await share.waitFor("location.search==='?site=49'&&" + READY, 15000), '공유 페이지가 ?site=49로 이동');
  await assertDirectEntry(share);
  assert.ok(await share.waitFor("!!document.querySelector('.leaflet-popup-content')", 10000));
  assert.match(await share.popup(), /호미곶/);
  await done(share);

  const page = await open('/?site=49');
  await assertDirectEntry(page);
  assert.ok(await page.waitFor("!!document.querySelector('.leaflet-popup-content')", 10000));
  assert.match(await page.popup(), /호미곶/);
  await done(page);
});

test('잘못된 탐조지 주소에서도 안내 없이 지도를 쓸 수 있다', async () => {
  for (const query of ['?site=99999', '?site=abc%3Cscript%3E', '?site=', '?site=49&site=50', '?from=other']) {
    const page = await open('/' + query);
    await assertDirectEntry(page);
    const z0 = await page.zoom();
    await page.wheel();
    assert.ok(await page.zoom() > z0, query + ' 휠 확대');
    await done(page);
  }
});

test('상단 카페 링크는 opener 없는 새 탭으로 열리고 지도는 계속 조작된다', async () => {
  const page = await open('/');
  await assertDirectEntry(page);
  const created = [];
  const known = new Set((await send('Target.getTargets')).targetInfos.map((t) => t.targetId));
  const watch = (m) => { if (m.method === 'Target.targetCreated' && m.params.targetInfo.type === 'page' && !known.has(m.params.targetInfo.targetId)) created.push(m.params.targetInfo); };
  listeners.add(watch);
  await send('Target.setDiscoverTargets', { discover: true });
  assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#mapTitleBox .birdmapCafeLink')].map(a=>[a.href,a.target,a.rel])"),
    [['https://cafe.naver.com/withbirds', '_blank', 'noopener noreferrer']]);
  await page.clickIn('#mapTitleBox .birdmapCafeLink');
  await sleep(1000);
  await send('Target.setDiscoverTargets', { discover: false });
  listeners.delete(watch);
  assert.equal(created.length, 1, '새 탭 한 개');
  assert.equal(created[0].canAccessOpener, false, '새 탭은 지도 창에 접근할 수 없다');
  for (const t of created) await send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  await send('Target.activateTarget', { targetId: page.targetId });
  const z0 = await page.zoom();
  await page.wheel();
  assert.ok(await page.zoom() > z0, '카페 방문 뒤 지도 조작');
  await done(page);
});

test('모바일: 안내 없이 탐조지 팝업과 핀치 확대가 작동한다', async () => {
  for (const [width, height] of [[320, 568], [360, 800], [568, 320]]) {
    const page = await open('/?site=49', { width, height, mobile: true });
    await assertDirectEntry(page);
    assert.ok(await page.waitFor("!!document.querySelector('.leaflet-popup-content')", 10000));
    assert.match(await page.popup(), /호미곶/);
    const z0 = await page.zoom();
    await page.pinch();
    assert.ok(await page.zoom() > z0, width + 'x' + height + ' 핀치 확대');
    await done(page);
  }
});
