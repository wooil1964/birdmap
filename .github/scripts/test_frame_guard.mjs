/* 회귀: 외부 홈페이지가 전국탐조지도를 iframe·object로 삽입하면 index.html 첫머리의 프레임 감지 코드가
   지도·외부 자원을 불러오기 전에 멈추고 안내와 공식 지도 링크만 보인다.
   - 최상위 접속, ?site= 주소, 공유 링크, 같은 출처 틀은 그대로 지도가 동작한다.
   - 다른 출처·중첩·혼합 출처 틀, 스크립트를 허용한 sandbox 틀, object 요소, 틀 안의 공유 링크는 막고
     지도 초기화와 Worker·지도 타일·통계 요청이 한 건도 없다. robots noindex 메타는 그대로 남는다.
   - 공식 지도 링크를 실제로 누르면 틀 밖 새 창에서 지도가 열린다. 새 창을 열 수 없는 sandbox 틀에서도 주소가 보인다.
   - 스크립트를 끈 sandbox="" 틀은 감지 코드가 돌지 못하지만 지도도 동작하지 않는다(알려진 한계, 요청 0건만 확인).
   JavaScript 프레임 감지는 완전한 보안 차단 수단이 아니다: HTML을 복사해 감지 코드를 지운 경우는 막지 못한다.
   시험 페이지(attacker.test 등)와 wooil1964.github.io/birdmap/은 CDP Fetch로 브라우저 안에서만 만들어 저장소 파일을 보여 준다.
   CDN 라이브러리 외의 외부 요청(Worker·타일·Cloudflare 통계 등)은 기록만 하고 실패시켜 운영 자원을 쓰지 않는다.
   실행: node --test .github/scripts/test_frame_guard.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, extname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHROME = ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium/chrome-linux/chrome',
  process.env.CHROME_PATH].filter(Boolean).find((path) => existsSync(path));
const BM = 'https://wooil1964.github.io/birdmap/';
const CDN = new Set(['cdn.jsdelivr.net', 'code.jquery.com', 'cdnjs.cloudflare.com', 'netdna.bootstrapcdn.com']);
const GUARD_TEXT = ['전국탐조지도는 외부 홈페이지 내 삽입을 허용하지 않습니다.', '들뫼생태연구회 공식 전국탐조지도에서 이용해 주세요.'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const frame = (src, attrs = '') => `<iframe src="${src}" ${attrs} style="width:100%;height:600px;border:0"></iframe>`;
const page = (body) => `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>`
  + `<body style="margin:0">${body}</body></html>`;
const PAGES = {
  'https://attacker.test/cross': page(frame(BM)),
  'https://attacker.test/nested': page(frame('https://attacker2.test/inner')),
  'https://attacker2.test/inner': page(frame(BM)),
  'https://attacker.test/mixed': page(frame(BM + '__frametest/same')),
  'https://attacker.test/sandbox-scripts': page(frame(BM, 'sandbox="allow-scripts"')),
  'https://attacker.test/sandbox-scripts-same': page(frame(BM, 'sandbox="allow-scripts allow-same-origin"')),
  'https://attacker.test/sandbox-none': page(frame(BM, 'sandbox=""')),
  'https://attacker.test/object': page(`<object data="${BM}" type="text/html" style="width:100%;height:600px"></object>`),
  'https://attacker.test/share': page(frame(BM + 'share/9/')),
  [BM + '__frametest/same']: page(frame(BM)),
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml' };

let proc, socket, profile, seq = 0;
const pending = new Map();
const contexts = new Map(); // sessionId:contextId -> { sid, id }
let requests = []; // 지도 문서(/birdmap/)가 낸 요청: { host, blocked }
const pages = []; // 붙잡은 최상위 창 { targetId, sessionId } (시험 탭과 링크로 새로 열린 창)
function send(method, params = {}, sessionId) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    // 답이 없는 명령 때문에 시험 전체가 멈추지 않게 한다.
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' 응답 없음')); }, 15000);
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}
const quiet = (promise) => promise.catch(() => undefined);

function respond(requestId, status, type, body, sid) {
  return quiet(send('Fetch.fulfillRequest', { requestId, responseCode: status, body: Buffer.from(body).toString('base64'),
    responseHeaders: [{ name: 'Content-Type', value: type }, { name: 'Cache-Control', value: 'no-store' },
      { name: 'Access-Control-Allow-Origin', value: '*' }] }, sid));
}
function onPaused({ requestId, request }, sid) {
  const url = new URL(request.url);
  const key = url.origin + url.pathname;
  if (PAGES[key]) return respond(requestId, 200, TYPES['.html'], PAGES[key], sid);
  if (key.startsWith(BM)) {
    let path = join(ROOT, decodeURIComponent(key.slice(BM.length)));
    if (key.endsWith('/')) path = join(path, 'index.html');
    if (existsSync(path) && statSync(path).isFile()) return respond(requestId, 200, TYPES[extname(path)] || 'application/octet-stream', readFileSync(path), sid);
    return respond(requestId, 404, 'text/plain', 'not found', sid);
  }
  if (CDN.has(url.host)) return quiet(send('Fetch.continueRequest', { requestId }, sid));
  return quiet(send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sid));
}
// 멈춘 채 붙은 대상(새 창 등)은 재개 전까지 Runtime.enable에 답하지 않으므로, 요청 가로채기를 켜고 재개한 뒤 Runtime을 켠다.
function setup(sid) {
  return Promise.all([
    send('Network.enable', {}, sid),
    // 자동 시험 방문이 Cloudflare Web Analytics 통계에 섞이지 않도록 통계 전송을 막는다(아래 Fetch에서도 실패시킨다).
    send('Network.setBlockedURLs', { urls: ['*cloudflareinsights.com/cdn-cgi/rum*'] }, sid),
    send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sid),
    // 다른 출처 틀(별도 프로세스)도 요청 전에 붙잡아 같은 방식으로 응답한다.
    send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sid),
    send('Runtime.runIfWaitingForDebugger', {}, sid),
    send('Runtime.enable', {}, sid),
  ].map(quiet));
}

test.before(async () => {
  assert.ok(CHROME, '사전 설치된 Chromium을 찾지 못했다');
  profile = mkdtempSync(join(tmpdir(), 'birdmap-frame-guard-'));
  proc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', '--no-sandbox', '--disable-gpu',
    '--disable-dev-shm-usage', '--hide-scrollbars', '--no-first-run', '--user-data-dir=' + profile, 'about:blank'],
  { stdio: ['ignore', 'pipe', 'pipe'] });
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
    const sid = message.sessionId, p = message.params || {};
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result);
      return;
    }
    if (message.method === 'Target.attachedToTarget') {
      const { type, targetId } = p.targetInfo;
      if (type === 'page') pages.push({ targetId, sessionId: p.sessionId, ready: setup(p.sessionId) });
      else if (type === 'iframe') quiet(setup(p.sessionId));
      else quiet(send('Runtime.runIfWaitingForDebugger', {}, p.sessionId));
    } else if (message.method === 'Runtime.executionContextCreated' && p.context.auxData?.isDefault) {
      contexts.set(sid + ':' + p.context.id, { sid, id: p.context.id });
    } else if (message.method === 'Runtime.executionContextDestroyed') {
      contexts.delete(sid + ':' + p.executionContextId);
    } else if (message.method === 'Runtime.executionContextsCleared') {
      for (const key of [...contexts.keys()]) if (key.startsWith(sid + ':')) contexts.delete(key);
    } else if (message.method === 'Network.requestWillBeSent') {
      const doc = p.documentURL || '';
      if (doc.startsWith(BM) && !doc.includes('__frametest') && p.type !== 'Document') {
        const host = new URL(p.request.url).host;
        requests.push({ host, blocked: host !== 'wooil1964.github.io' && !CDN.has(host) });
      }
    } else if (message.method === 'Fetch.requestPaused') {
      onPaused(p, sid);
    }
  });
  // 시험 탭과 링크로 새로 열리는 창 모두 첫 요청 전에 붙잡아, 운영 주소로 나가지 않고 저장소 파일을 받게 한다.
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
});
test.after(() => {
  try { socket.close(); } catch { /* 이미 닫힘 */ }
  if (proc) proc.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* 임시 프로필 */ }
});

// 지도 문서의 상태: 안내 여부, 지도 초기화, 남은 robots 메타, 공식 링크
const STATE = `(function(){var t=document.body?document.body.innerText:'',a=document.getElementById('birdmapFrameGuardLink'),r;
  if(a)r=a.getBoundingClientRect();var top;try{top=window.top===window.self}catch(e){top=false}
  return {url:location.href,top:top,text:t,guard:t.indexOf(${JSON.stringify(GUARD_TEXT[0])})>=0,
    leaflet:document.querySelectorAll('.leaflet-container').length,markers:document.querySelectorAll('.leaflet-marker-icon').length,
    popup:document.querySelectorAll('.leaflet-popup').length,
    paint:performance.getEntriesByType('paint').some(function(e){return e.name==='first-contentful-paint';}),
    robots:[].map.call(document.head.querySelectorAll('meta[name="robots"]'),function(m){return m.content;}),
    link:a?{href:a.href,target:a.target,text:a.textContent,rect:[r.left,r.top,r.width,r.height]}:null,
    wide:document.documentElement.scrollWidth>innerWidth+1};})()`;
async function birdmapFrames() {
  const frames = [];
  for (const { sid, id } of [...contexts.values()]) {
    const result = await quiet(send('Runtime.evaluate', { expression: STATE, contextId: id, returnByValue: true }, sid));
    const value = result?.result?.value;
    if (value && value.url.startsWith(BM) && !value.url.includes('__frametest')) frames.push({ sid, ...value });
  }
  return frames;
}

async function openTab(url, { width = 1366, height = 768, mobile = false } = {}) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  let page;
  for (let i = 0; i < 100 && !(page = pages.find((x) => x.targetId === targetId)); i++) await sleep(50);
  assert.ok(page, '시험 탭에 붙지 못했다');
  await page.ready;
  const { sessionId } = page;
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }, sessionId);
  if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId);
  requests = [];
  await send('Page.navigate', { url }, sessionId);
  return { targetId, sessionId, close: () => quiet(send('Target.closeTarget', { targetId })) };
}
// 지도 문서가 안내를 띄우거나 지도를 그릴 때까지 기다린다.
async function settle(done, timeout = 20000) {
  let frames = [];
  for (const start = Date.now(); Date.now() - start < timeout; await sleep(250)) {
    frames = await birdmapFrames();
    if (done(frames)) break;
  }
  return frames;
}
const mapReady = (frames) => frames.some((f) => f.leaflet > 0 && f.markers > 100);

async function expectMap(url, name, extra) {
  const tab = await openTab(url);
  try {
    const frames = await settle((list) => mapReady(list) && (!extra || extra(list)));
    const map = frames.find((f) => f.leaflet > 0);
    assert.ok(map, `${name}: 지도가 초기화되지 않았다`);
    assert.ok(map.markers > 100, `${name}: 마커 ${map.markers}개`);
    assert.equal(map.guard, false, `${name}: 정상 접속에 차단 안내가 보인다`);
    assert.deepEqual(map.robots, ['noindex'], `${name}: robots 메타`);
    if (extra) assert.ok(extra(frames), `${name}: 추가 조건`);
    return { frames, requests: [...requests] };
  } finally { await tab.close(); }
}

test('정상 접속(최상위·?site=·공유 링크·같은 출처 틀)은 지도가 그대로 동작한다', async () => {
  const top = await expectMap(BM, '최상위');
  assert.equal(top.frames.find((f) => f.leaflet > 0).top, true);
  // 대조: 지도가 동작하면 Worker·타일 등 외부 요청이 생긴다(이 시험에서는 기록만 하고 실패시킨다).
  assert.ok(top.requests.some((r) => r.blocked), '최상위 지도의 외부 요청이 기록되지 않았다');
  await expectMap(BM + '?site=9', '?site=9', (frames) => frames.some((f) => f.popup > 0));
  await expectMap(BM + 'share/9/', '공유 링크', (frames) => frames.some((f) => f.url.includes('site=9') && f.popup > 0));
  const same = await expectMap(BM + '__frametest/same', '같은 출처 틀');
  assert.equal(same.frames.find((f) => f.leaflet > 0).top, false, '같은 출처 틀 안에서 열리지 않았다');
});

const BLOCKED = [
  ['다른 출처 iframe', 'https://attacker.test/cross', 1],
  ['중첩 iframe(다른 출처 2단)', 'https://attacker.test/nested', 1],
  ['혼합 출처(다른 출처 → 같은 출처 → 지도)', 'https://attacker.test/mixed', 1],
  ['sandbox="allow-scripts"', 'https://attacker.test/sandbox-scripts', 1],
  ['sandbox="allow-scripts allow-same-origin"', 'https://attacker.test/sandbox-scripts-same', 1],
  ['object 요소', 'https://attacker.test/object', 1],
  ['틀 안의 공유 링크', 'https://attacker.test/share', 1],
];
for (const [name, url] of BLOCKED) {
  test(`외부 삽입 차단: ${name}`, async () => {
    const tab = await openTab(url);
    try {
      let frames = await settle((list) => list.some((f) => f.guard && f.paint));
      await sleep(1500); // 차단 뒤 늦게 생길 요청까지 본다.
      frames = await birdmapFrames();
      const blocked = frames.filter((f) => f.guard);
      assert.equal(blocked.length, 1, `${name}: 차단 안내 ${blocked.length}개`);
      const [f] = blocked;
      // 안내가 DOM에만 있고 화면에 그려지지 않으면(첫 콘텐츠 그리기 없음) 빈 틀만 보인다.
      assert.equal(f.paint, true, `${name}: 차단 안내가 화면에 그려지지 않았다`);
      for (const line of GUARD_TEXT) assert.ok(f.text.includes(line), `${name}: 안내 문구 누락 ${line}`);
      assert.ok(f.text.includes(BM), `${name}: 공식 주소가 보이지 않는다`);
      assert.deepEqual(f.link && [f.link.href, f.link.target, f.link.text], [BM, '_blank', '공식 전국탐조지도 바로가기']);
      assert.equal(f.leaflet, 0, `${name}: 지도가 초기화됐다`);
      assert.deepEqual(f.robots, ['noindex'], `${name}: robots 메타`);
      assert.equal(frames.some((x) => x.leaflet > 0), false, `${name}: 다른 틀에서 지도가 동작한다`);
      const leaked = requests.filter((r) => r.blocked).map((r) => r.host);
      assert.deepEqual(leaked, [], `${name}: 차단 후 Worker·타일·통계 요청 ${leaked.join(', ')}`);
    } finally { await tab.close(); }
  });
}

test('스크립트를 끈 sandbox="" 틀: 감지 코드는 돌지 못하지만 지도도 동작하지 않고 외부 요청이 없다(알려진 한계)', async () => {
  const tab = await openTab('https://attacker.test/sandbox-none');
  try {
    await sleep(4000);
    const frames = await birdmapFrames();
    assert.equal(frames.some((f) => f.leaflet > 0), false);
    assert.deepEqual(requests.filter((r) => r.blocked).map((r) => r.host), []);
  } finally { await tab.close(); }
});

// 실제 마우스 누름을 지도 틀에 보낸다. 다른 출처 틀은 별도 프로세스라 그 틀의 세션으로 보내야 닿는다.
// 시험 페이지의 틀은 왼쪽 위(0,0)에 테두리 없이 붙어 있어 틀 좌표와 화면 좌표가 같다.
async function clickLink() {
  const [f] = await settle((list) => list.some((x) => x.guard && x.link));
  assert.ok(f && f.link, '공식 링크를 찾지 못했다');
  const [x, y, w, h] = f.link.rect;
  const before = pages.length;
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x: x + w / 2, y: y + h / 2, button: 'left', clickCount: 1 }, f.sid);
  }
  for (let i = 0; i < 20 && pages.length === before; i++) await sleep(250);
  await sleep(500);
  return pages.slice(before);
}

test('공식 지도 링크를 누르면 틀 밖 새 창에서 지도가 열린다(PC·모바일)', async () => {
  for (const view of [{}, { width: 390, height: 844, mobile: true }]) {
    const tab = await openTab('https://attacker.test/cross', view);
    try {
      const [f] = await settle((list) => list.some((x) => x.guard));
      assert.equal(f.wide, false, '안내가 화면 폭을 넘는다');
      const opened = await clickLink();
      assert.equal(opened.length, 1, '새 창이 열리지 않았다');
      await opened[0].ready;
      const frames = await settle(mapReady);
      const map = frames.find((x) => x.leaflet > 0 && x.top === true);
      assert.ok(map && map.markers > 100, '새 창의 지도가 동작하지 않는다');
      assert.equal(map.guard, false);
      await quiet(send('Target.closeTarget', { targetId: opened[0].targetId }));
    } finally { await tab.close(); }
  }
});

test('새 창을 열 수 없는 sandbox 틀에서도 공식 주소가 보이고, 누르면 아무 데도 이동하지 않는다', async () => {
  const tab = await openTab('https://attacker.test/sandbox-scripts');
  try {
    const opened = await clickLink();
    assert.equal(opened.length, 0, 'sandbox가 막아야 할 새 창이 열렸다');
    const frames = await birdmapFrames();
    const f = frames.find((x) => x.guard);
    assert.ok(f && f.text.includes(BM), '안내와 공식 주소가 그대로 남아야 한다');
  } finally { await tab.close(); }
});
