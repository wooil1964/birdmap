/* 회귀: 접속 안내(assets/birdmap-entry.js)를 실제 index.html·실제 Chromium(CDP)으로 검증한다.
   다른 브라우저 시험은 세션 값으로 안내를 건너뛰므로, 안내창이 뜨는 기본 접속은 이 파일만 다룬다.
   - 직접 접속·출처 미확인·외부 링크·기존 공유 주소·개별 탐조지·잘못된 ID: 안내 표시. 공식 링크·확인된 카페 글: 생략.
   - 같은 탭(새로고침·재접속·뒤로·앞으로)에서는 다시 뜨지 않고, 새 탭·새 브라우저 세션에서는 다시 뜬다.
   - 안내 중에는 지도가 조작되지 않고(모달), 닫은 뒤 휠·드래그·핀치가 되며 탐조지 팝업과 지도 중심이 그대로다.
   - 세션 저장소가 막히거나 쓰기가 실패해도 지도는 동작한다(같은 기록 안 새로고침은 history.state로 기억).
   - 카페 방문 버튼은 새 탭(opener 없음)으로 열고 안내를 닫는다. Tab은 안내창 안에 머물고 Esc로 닫힌다.
   운영 데이터 보호: 로컬 서버로 열고, localhost 밖으로 나가는 GET 이외 요청(이용 통계 등)은 모두 막는다.
   카페 새 탭은 호스트 해석을 막아 실제 카페에 접속하지 않는다.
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
const DIALOG = "document.getElementById('birdmapEntryDialog').open";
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

test('직접 접속: 안내가 모달로 뜨고, 계속 이용하기로 닫은 뒤 휠·드래그가 되며 같은 탭에서는 다시 뜨지 않는다', async () => {
  const page = await open('/');
  assert.equal(await page.dialog(), true, '직접 접속은 안내 표시');
  assert.equal(await page.evaluate("document.activeElement.textContent.trim()"), '전국탐조지도 계속 이용하기', '첫 초점은 계속 이용하기');
  assert.equal(await page.evaluate("(()=>{const r=document.getElementById('birdmapEntryDialog').getBoundingClientRect();const e=document.elementFromPoint(r.x+r.width/2,r.y+12);return !!e&&!!e.closest('#birdmapEntryDialog')})()"), true, '안내창이 맨 위');
  const z0 = await page.zoom();
  await page.wheel();
  assert.equal(await page.zoom(), z0, '안내 중에는 휠로 지도가 움직이지 않는다');
  await page.clickIn('#birdmapEntryDialog button');
  assert.equal(await page.dialog(), false, '계속 이용하기로 닫힘');
  assert.deepEqual(await page.session(), [KEY], '세션 저장은 표시 기록 한 개뿐');
  assert.deepEqual(await page.evaluate('Object.keys(localStorage).filter(k=>/cafe|intro|entry/i.test(k))'), [], '영구 저장소에 안내 기록을 남기지 않는다');
  await page.wheel();
  assert.ok(await page.zoom() > z0, '닫은 뒤 휠 확대');
  const before = await page.center();
  await page.drag();
  const after = await page.center();
  assert.ok(before[0] !== after[0] || before[1] !== after[1], '닫은 뒤 드래그 이동');
  await page.reload();
  assert.equal(await page.dialog(), false, '새로고침은 다시 표시하지 않는다');
  await page.go('/?site=50');
  assert.equal(await page.dialog(), false, '같은 탭 재접속은 다시 표시하지 않는다');
  await page.history(-1);
  assert.equal(await page.dialog(), false, '뒤로 가기');
  await page.history(1);
  assert.equal(await page.dialog(), false, '앞으로 가기');
  const other = await open('/', { context: page.context });
  assert.equal(await other.dialog(), true, '같은 브라우저의 새 탭은 다시 표시');
  await other.close();
  await done(page);
  const restarted = await open('/');
  assert.equal(await restarted.dialog(), true, '새 브라우저 세션은 다시 표시');
  await done(restarted);
});

test('공식 카페 링크와 확인된 카페 글 출처는 안내를 생략하고, 출처 미확인·외부·유사 주소는 안내한다', async () => {
  const official = await open('/?from=deulmoe-cafe&site=49');
  assert.equal(await official.dialog(), false, '공식 링크는 안내 생략');
  assert.match(await official.popup(), /호미곶/, '공식 링크의 site 팝업');
  assert.deepEqual(await official.session(), [KEY]);
  const tab = await open('/', { context: official.context });
  assert.equal(await tab.dialog(), true, '공식 링크 뒤 새 탭 직접 접속은 안내(탭 단위)');
  await tab.close();
  await done(official);
  const cases = [
    ['https://cafe.naver.com/withbirds/123', false],
    ['https://m.cafe.naver.com/withbirds', false],
    ['https://cafe.naver.com/ArticleRead.nhn?articleid=1&clubid=30520110', false],
    ['https://cafe.naver.com/f-e/cafes/30520110/articles/1', false],
    ['https://m.cafe.naver.com/ca-fe/web/cafes/30520110/articles/1', false],
    ['https://example.com/birding', true],
    ['https://cafe.naver.com/withbirdsfake/1', true],
    ['https://cafe.naver.com/ArticleRead.nhn?clubid=12345678&articleid=1', true],
    ['https://cafe.naver.com/f-e/cafes/12345678/articles/1', true],
    ['http://cafe.naver.com/withbirds/1', true],
  ];
  for (const [referrer, shown] of cases) {
    const page = await open('/', { referrer });
    assert.equal(await page.evaluate('document.referrer'), referrer, '출처 전달');
    assert.equal(await page.dialog(), shown, referrer);
    await done(page);
  }
});

test('기존 공유 주소·개별 탐조지 주소: 안내를 닫으면 팝업과 지도 중심이 그대로다', async () => {
  const share = await open('/share/49/');
  assert.ok(await share.waitFor("location.search==='?site=49'&&" + READY, 15000), '공유 페이지가 ?site=49로 이동');
  await share.settle();
  assert.ok(await share.waitFor("!!document.querySelector('.leaflet-popup-content')", 10000));
  assert.equal(await share.dialog(), true, '공유 페이지 경유는 안내 표시(현행 정책)');
  await share.clickIn('#birdmapEntryDialog button');
  assert.match(await share.popup(), /호미곶/, '공유 주소 팝업 유지');
  await done(share);

  const page = await open('/?site=49');
  assert.ok(await page.waitFor("!!document.querySelector('.leaflet-popup-content')", 10000));
  assert.equal(await page.dialog(), true);
  const before = { popup: await page.popup(), center: await page.center() };
  await page.clickIn('#birdmapEntryDialog button');
  assert.equal(await page.dialog(), false);
  assert.deepEqual({ popup: await page.popup(), center: await page.center() }, before, '팝업과 지도 중심 유지');
  await done(page);
});

test('잘못된 탐조지 주소에서도 안내를 닫고 지도를 쓸 수 있다', async () => {
  for (const query of ['?site=99999', '?site=abc%3Cscript%3E', '?site=', '?site=49&site=50', '?from=other']) {
    const page = await open('/' + query);
    assert.equal(await page.dialog(), true, query);
    await page.clickIn('#birdmapEntryDialog button');
    assert.equal(await page.dialog(), false, query);
    await sleep(1000);
    const z0 = await page.zoom();
    await page.wheel();
    assert.ok(await page.zoom() > z0, query + ' 휠 확대');
    await done(page);
  }
});

test('세션 저장소 차단·쓰기 실패: 지도는 정상이고 같은 기록의 새로고침은 다시 묻지 않는다', async () => {
  const BLOCK = "Object.defineProperty(window,'sessionStorage',{configurable:true,get(){throw new DOMException('blocked','SecurityError')}});";
  const FULL = "(()=>{const set=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){if(this===window.sessionStorage)throw new DOMException('full','QuotaExceededError');return set.call(this,k,v)}})();";
  for (const [name, source] of [['차단', BLOCK], ['쓰기 실패', FULL]]) {
    const page = await open('/?site=49', { init: [source] });
    assert.equal(await page.dialog(), true, name);
    await page.clickIn('#birdmapEntryDialog button');
    assert.equal(await page.evaluate("history.state&&history.state['birdmap.cafeIntroSeen']"), true, name + ': 현재 기록에 표시 완료');
    await page.reload();
    assert.equal(await page.dialog(), false, name + ': 새로고침은 다시 묻지 않는다');
    await sleep(1000);
    const z0 = await page.zoom();
    await page.wheel();
    assert.ok(await page.zoom() > z0, name + ': 지도 조작');
    await done(page);
  }
});

test('카페 방문 버튼은 opener 없는 새 탭으로 열고 안내를 닫는다', async () => {
  const page = await open('/');
  const created = [];
  const known = new Set((await send('Target.getTargets')).targetInfos.map((t) => t.targetId));
  const watch = (m) => { if (m.method === 'Target.targetCreated' && m.params.targetInfo.type === 'page' && !known.has(m.params.targetInfo.targetId)) created.push(m.params.targetInfo); };
  listeners.add(watch);
  await send('Target.setDiscoverTargets', { discover: true });
  assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#birdmapEntryDialog a,#mapTitleBox .birdmapCafeLink')].map(a=>[a.href,a.target,a.rel])"),
    [['https://cafe.naver.com/withbirds', '_blank', 'noopener noreferrer'], ['https://cafe.naver.com/withbirds', '_blank', 'noopener noreferrer']]);
  await page.clickIn('#birdmapEntryDialog a');
  await sleep(1000);
  await send('Target.setDiscoverTargets', { discover: false });
  listeners.delete(watch);
  assert.equal(created.length, 1, '새 탭 한 개');
  assert.equal(created[0].canAccessOpener, false, '새 탭은 지도 창에 접근할 수 없다');
  for (const t of created) await send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  await send('Target.activateTarget', { targetId: page.targetId });
  assert.equal(await page.dialog(), false, '방문하기를 누르면 안내 닫힘');
  const z0 = await page.zoom();
  await page.wheel();
  assert.ok(await page.zoom() > z0, '카페 방문 뒤 지도 조작');
  await page.go('/');
  assert.equal(await page.dialog(), false, '카페 방문 뒤 같은 탭 재접속은 다시 묻지 않는다');
  await done(page);
});

test('키보드: Tab은 안내창 밖 지도 컨트롤로 나가지 않고 Esc로 닫힌다', async () => {
  const page = await open('/');
  for (let i = 0; i < 4; i++) {
    await page.key('Tab', 9);
    assert.equal(await page.evaluate("(()=>{const a=document.activeElement;return a===document.body||!!a.closest('#birdmapEntryDialog')})()"), true, 'Tab ' + (i + 1));
  }
  await page.key('Escape', 27);
  assert.equal(await page.dialog(), false, 'Esc로 닫힘');
  await page.reload();
  assert.equal(await page.dialog(), false, 'Esc로 닫아도 같은 탭에서는 다시 묻지 않는다');
  await done(page);
});

test('모바일: 안내를 탭으로 닫으면 팝업이 남고 핀치 확대가 된다', async () => {
  for (const [width, height] of [[320, 568], [360, 800], [568, 320]]) {
    const page = await open('/?site=49', { width, height, mobile: true });
    assert.ok(await page.waitFor("!!document.querySelector('.leaflet-popup-content')", 10000));
    assert.equal(await page.dialog(), true);
    const inside = await page.evaluate("(()=>{const r=document.getElementById('birdmapEntryDialog').getBoundingClientRect();return r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight})()");
    assert.equal(inside, true, width + 'x' + height + ' 안내창이 화면 안');
    const z0 = await page.zoom();
    await page.pinch({ keepPopup: true });
    assert.equal(await page.zoom(), z0, '안내 중 핀치 무시');
    const at = await page.evaluate("(()=>{const r=document.querySelector('#birdmapEntryDialog button').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2,r.height]})()");
    assert.ok(at[2] >= 44, '계속 이용하기 버튼 높이 44px 이상');
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at[0], y: at[1] }] }, page.sessionId);
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, page.sessionId);
    await sleep(500);
    assert.equal(await page.dialog(), false, '탭으로 닫힘');
    assert.match(await page.popup(), /호미곶/, '팝업 유지');
    await page.pinch();
    assert.ok(await page.zoom() > z0, width + 'x' + height + ' 핀치 확대');
    await done(page);
  }
});
