/* 회귀: 저작권 안내는 PC 제목 상자의 저작권 링크, 모바일 탐조 메뉴의 '저작권 및 이용 안내'에서 화면 중앙 안내창으로 연다.
   - 제목 상자에는 펼치는 안내가 없고, 위치·크기는 기존 지도와 같다. 지도 위에 새 고정 저작권 문구·버튼이 없다.
   - 모바일 메뉴 항목은 화면 안에서 가려지지 않고 다른 지도 UI와 겹치지 않으며, 탐조 메뉴를 접거나 지도 팝업 시트가 열리거나 최근 제보 시트를 펼치면 숨는다.
   - 안내창은 가운데에 화면 안으로 열리고, 기존 문구 세 문장을 그대로 보여 준다.
   - 닫기 버튼, Esc, 바깥 클릭으로 닫히고 연 버튼으로 초점이 돌아오며, 닫은 뒤 지도 조작이 된다.
   - 모바일에서 필터 패널을 여는 순간(첫 그리기 전)부터 GPS 도구가 검색창·검색 결과를 가리지 않고, 실제 검색이 된다.
   실제 index.html을 Chromium(CDP)으로 띄워 실제 경계 좌표, elementFromPoint, 실제 마우스·키 입력으로 검증한다.
   실행: node --test .github/scripts/test_copyright_dialog.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PAGE_URL = pathToFileURL(join(ROOT, 'index.html')).href;
const CHROME = ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium/chrome-linux/chrome',
  process.env.CHROME_PATH].filter(Boolean).find((path) => existsSync(path));

const VIEWPORTS = [
  { width: 1920, height: 1080 }, { width: 1366, height: 768 }, { width: 1024, height: 768 },
  { width: 320, height: 568, mobile: true }, { width: 360, height: 640, mobile: true },
  { width: 390, height: 844, mobile: true }, { width: 412, height: 915, mobile: true },
  { width: 844, height: 390, mobile: true }, { width: 915, height: 412, mobile: true }, { width: 568, height: 320, mobile: true },
];
// 기존 지도(PR #123 이전·이후 동일)의 제목 상자 경계 [left, top, right, bottom].
const TITLE = { 1920: [50, 10, 325, 92], 1366: [50, 10, 325, 92], 1024: [50, 10, 325, 92],
  320: [8, 8, 264, 59], 360: [8, 8, 304, 59], 390: [8, 8, 334, 59], 412: [8, 8, 356, 59], 844: [8, 8, 788, 59], 915: [8, 8, 859, 59], 568: [8, 8, 512, 59] };
const PARAGRAPHS = ['© 2026 들뫼생태연구회. All rights reserved.',
  '전국탐조지도는 들뫼생태연구회가 운영하는 탐조 정보 서비스입니다. 자체 제작 자료의 무단 복제, 재배포 및 외부 사이트 내 무단 삽입을 금합니다.',
  '외부 제공 지도, 데이터 및 오픈소스 구성 요소에는 각각의 이용 조건이 적용됩니다.'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let proc, socket, profile, seq = 0;
const pending = new Map();
function send(method, params = {}, sessionId) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

test.before(async () => {
  assert.ok(CHROME, '사전 설치된 Chromium을 찾지 못했다');
  profile = mkdtempSync(join(tmpdir(), 'birdmap-copyright-'));
  proc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', '--no-sandbox', '--disable-gpu',
    '--disable-dev-shm-usage', '--hide-scrollbars', '--user-data-dir=' + profile, 'about:blank'],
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
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result);
  });
});
test.after(() => {
  try { socket.close(); } catch { /* 이미 닫힘 */ }
  if (proc) proc.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* 임시 프로필 */ }
});

async function open({ width, height, mobile = false }) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Runtime.enable', {}, sessionId);
  // 자동 시험 방문이 Cloudflare Web Analytics 통계에 섞이지 않도록 통계 전송만 막는다(비컨 스크립트는 그대로 받는다).
  await send('Network.enable', {}, sessionId);
  await send('Network.setBlockedURLs', { urls: ['*cloudflareinsights.com/cdn-cgi/rum*'] }, sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }, sessionId);
  // 모바일 가로 화면은 (hover:none) and (pointer:coarse) 조건으로 모바일 배치가 된다.
  await send('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false }, sessionId);
  // 접속 안내(assets/birdmap-entry.js)는 이 시험 범위 밖: 같은 탭에서 이미 본 것으로 두고 주소는 그대로 연다(전용 시험: test_birdmap_entry_browser.mjs).
  // 문서 시작 스크립트는 Page 영역을 켜야 적용된다.
  await send('Page.enable', {}, sessionId);
  await send('Page.addScriptToEvaluateOnNewDocument', { source: "try{sessionStorage.setItem('birdmap.cafeIntroSeen','1')}catch(e){}" }, sessionId);
  await send('Page.navigate', { url: PAGE_URL }, sessionId);
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.text + ' ' + (exceptionDetails.exception?.description || ''));
    return result.value;
  };
  for (let i = 0; i < 100; i++) {
    if (await evaluate("document.readyState==='complete'").catch(() => false)) break;
    await sleep(100);
  }
  // 지도 컨트롤·GPS 배치와 최근 제보 시트 높이 반영을 기다린다.
  await sleep(1500);
  const click = async ([x, y]) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId);
    }
    await sleep(200);
  };
  const key = async (name, code) => {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code }, sessionId);
    }
    await sleep(200);
  };
  const escape = () => key('Escape', 27);
  const search = async (text) => { await send('Input.insertText', { text }, sessionId); await key('Enter', 13); };
  return { evaluate, click, escape, search, close: () => send('Target.closeTarget', { targetId }) };
}

const LAYOUT = `(function(){
  function rect(e){var r=e.getBoundingClientRect();return [Math.round(r.left),Math.round(r.top),Math.round(r.right),Math.round(r.bottom)];}
  function shown(e){if(!e)return false;var s=getComputedStyle(e);return !!e.getClientRects().length&&s.display!=='none'&&s.visibility!=='hidden';}
  function overlap(a,b){return a[0]<b[2]&&b[0]<a[2]&&a[1]<b[3]&&b[1]<a[3];}
  function control(e){if(!shown(e))return null;var R=rect(e),h=document.elementFromPoint((R[0]+R[2])/2,(R[1]+R[3])/2);
    return {rect:R,center:[Math.round((R[0]+R[2])/2),Math.round((R[1]+R[3])/2)],text:e.textContent.replace(/\\s+/g,' ').trim(),tag:e.tagName,
      controls:e.getAttribute('aria-controls'),onTop:!!h&&e.contains(h),inView:R[0]>=0&&R[1]>=0&&R[2]<=innerWidth&&R[3]<=innerHeight};}
  var title=document.getElementById('mapTitleBox'),menu=document.getElementById('copyrightMenuBtn'),hits=[];
  var m=control(menu);
  if(m){var others={'지도 출처':'.leaflet-control-attribution','인장':'#jinhoSeal','축척':'.leaflet-control-scale','GPS':'#birdmapGps',
    '확대·축소':'.leaflet-control-zoom','바탕지도':'.birdmap-basemap','최근 제보':'#recentReportsBox','최근 제보 다시 열기':'#birdmapRecentReopen',
    '제목 상자':'#mapTitleBox','상단 버튼':'#topBtnRow > button:not(#copyrightMenuBtn), #reportPickWrap > button'};
    Object.keys(others).forEach(function(name){document.querySelectorAll(others[name]).forEach(function(e){if(shown(e)&&overlap(m.rect,rect(e)))hits.push(name);});});}
  // 제목 상자·탐조 메뉴·안내창·지도 제공자 출처 밖에 보이는 저작권 문구가 있으면 새 고정 문구다.
  var stray=[].filter.call(document.body.querySelectorAll('*'),function(e){return shown(e)&&[].some.call(e.childNodes,function(n){return n.nodeType===3&&/저작권|© 2026/.test(n.textContent);})&&
    !e.closest('#mapTitleBox,#topBtnRow,#copyrightDialog,.leaflet-control-attribution');}).map(function(e){return e.id||e.className||e.tagName;});
  var attr=document.querySelector('.leaflet-control-attribution'),attrCovered=[];
  if(shown(attr)){var a=attr.getBoundingClientRect();for(var i=1;i<20;i++){var x=a.left+a.width*i/20,y=(a.top+a.bottom)/2,p=document.elementFromPoint(x,y);if(!p||!attr.contains(p))attrCovered.push(Math.round(x)+','+Math.round(y));}}
  return {title:rect(title),details:!!title.querySelector('details'),oldLabel:!!document.getElementById('birdmapCopyright'),
    link:control(title.querySelector('.copyright')),menu:m,overlaps:hits,stray:stray,attrCovered:attrCovered};
})()`;
const MENU_TOGGLE = `(function(){var e=document.getElementById('birdmapExploreMenuToggle');if(!e||!e.getClientRects().length||getComputedStyle(e).display==='none')return null;
  var r=e.getBoundingClientRect();return [Math.round((r.left+r.right)/2),Math.round((r.top+r.bottom)/2)];})()`;
// 모바일 최근 제보 시트의 펼치기·접기 버튼(같은 버튼) 가운데 좌표와 현재 펼침 여부
const SHEET_TOGGLE = `(function(){var s=document.getElementById('recentReportsBox'),e=s&&s.querySelector('.birdmap-sheet-actions button');if(!e||!e.getClientRects().length)return null;
  var r=e.getBoundingClientRect();return {at:[Math.round((r.left+r.right)/2),Math.round((r.top+r.bottom)/2)],expanded:s.classList.contains('birdmap-sheet-expanded')};})()`;

const DIALOG = `(function(){
  var d=document.getElementById('copyrightDialog'),r=d.getBoundingClientRect();
  var points=[[r.left+10,r.top+10],[r.right-10,r.top+10],[r.left+10,r.bottom-10],[r.right-10,r.bottom-10],[(r.left+r.right)/2,(r.top+r.bottom)/2]];
  var close=d.querySelector('.copyrightDialogClose').getBoundingClientRect();
  return {open:d.open,modal:d.matches(':modal'),dx:Math.round((r.left+r.right)/2-innerWidth/2),dy:Math.round((r.top+r.bottom)/2-innerHeight/2),
    inView:r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight,
    onTop:points.every(function(p){var h=document.elementFromPoint(p[0],p[1]);return !!h&&d.contains(h);}),
    reachable:d.scrollHeight<=d.clientHeight+1||/auto|scroll/.test(getComputedStyle(d).overflowY),
    paragraphs:[].map.call(d.querySelectorAll('p'),function(p){return p.textContent;}),
    focus:document.activeElement===d.querySelector('.copyrightDialogClose'),
    closeButton:[Math.round((close.left+close.right)/2),Math.round((close.top+close.bottom)/2)],
    inside:[Math.round(r.left+24),Math.round(r.top+24)],outside:[2,Math.round(innerHeight/2)]};
})()`;
const IS_OPEN = "document.getElementById('copyrightDialog').open";
const where = (v) => v.width + 'x' + v.height + (v.mobile ? ' 모바일' : ' PC');
const TRIGGER_TEXT = { pc: '© 2026 들뫼생태연구회', mobile: '저작권 및 이용 안내' };
// PC는 제목 상자 링크, 모바일은 탐조 메뉴 항목이 안내창을 연다.
const trigger = (m, viewport) => (viewport.mobile ? m.menu : m.link);
const FOCUS_ON = (viewport) => viewport.mobile ? "document.activeElement===document.getElementById('copyrightMenuBtn')"
  : "document.activeElement===document.querySelector('#mapTitleBox .copyright')";

test('저작권 안내는 PC 제목 상자 링크·모바일 탐조 메뉴 항목에만 있고 제목 상자를 바꾸지 않으며 다른 지도 UI와 겹치지 않는다', async () => {
  for (const viewport of VIEWPORTS) {
    const page = await open(viewport);
    try {
      const m = await page.evaluate(LAYOUT);
      assert.equal(m.details, false, where(viewport) + ' : 제목 상자에 펼치는 안내가 남아 있다');
      // 왼쪽·위는 정확히, 오른쪽은 글꼴 차이(Windows 맑은 고딕↔Linux 대체 글꼴) ±12px, 아래는 ±4px(한 줄≈15px 증감은 잡힌다)
      const t = TITLE[viewport.width], tol = [0, 0, 12, 4];
      assert.ok(m.title.every((v, i) => Math.abs(v - t[i]) <= tol[i]), where(viewport) + ' : 제목 상자 위치·크기가 바뀌었다 ' + JSON.stringify(m.title) + ' 기준 ' + JSON.stringify(t));
      assert.equal(m.oldLabel, false, where(viewport) + ' : 지도 하단 고정 저작권 문구가 남아 있다');
      assert.deepEqual(m.stray, [], where(viewport) + ' : 제목 상자·탐조 메뉴 밖에 저작권 문구가 보인다');
      assert.deepEqual(m.attrCovered, [], where(viewport) + ' : 지도 제공자 출처 표시가 가려졌다');
      const own = trigger(m, viewport), other = viewport.mobile ? m.link : m.menu;
      assert.equal(other, null, where(viewport) + ' : ' + (viewport.mobile ? '모바일에 제목 상자 저작권 줄' : 'PC에 탐조 메뉴 저작권 항목') + '이 보인다');
      assert.ok(own, where(viewport) + ' : 저작권 안내를 여는 ' + (viewport.mobile ? '탐조 메뉴 항목' : '제목 상자 링크') + '이 없다');
      assert.equal(own.tag, 'BUTTON');
      assert.equal(own.controls, 'copyrightDialog');
      assert.equal(own.text, viewport.mobile ? TRIGGER_TEXT.mobile : TRIGGER_TEXT.pc);
      assert.equal(own.inView, true, where(viewport) + ' : 저작권 안내 버튼이 화면 밖에 있다 ' + JSON.stringify(own.rect));
      assert.equal(own.onTop, true, where(viewport) + ' : 저작권 안내 버튼이 다른 요소에 가려졌다');
      if (viewport.mobile) {
        assert.deepEqual(m.overlaps, [], where(viewport) + ' : 탐조 메뉴 저작권 항목이 겹친다 ' + JSON.stringify(own.rect));
        // 지도 가운데에 둔 마커의 44px 누름 영역(가운데 ±20px)은 저작권 항목이 덮지 않는다.
        const centre = await page.evaluate("(function(){var c=map_7010a44f6ac2025090f0fe07508ed485.getContainer().getBoundingClientRect(),x=c.left+c.width/2,y=c.top+c.height/2,b=document.getElementById('copyrightMenuBtn');return [[0,0],[-20,0],[20,0],[0,-20],[0,20]].filter(function(d){var h=document.elementFromPoint(x+d[0],y+d[1]);return h&&b.contains(h);});})()");
        assert.deepEqual(centre, [], where(viewport) + ' : 저작권 항목이 지도 가운데 마커 누름 영역을 덮는다 ' + JSON.stringify(own.rect));
        // 탐조 메뉴를 접으면 함께 숨고, 다시 펼치면 같은 자리에 나온다.
        const toggle = await page.evaluate(MENU_TOGGLE);
        assert.ok(toggle, where(viewport) + ' : 탐조 메뉴 버튼이 없다');
        await page.click(toggle);
        assert.equal((await page.evaluate(LAYOUT)).menu, null, where(viewport) + ' : 탐조 메뉴를 접어도 저작권 항목이 보인다');
        await page.click(toggle);
        assert.deepEqual((await page.evaluate(LAYOUT)).menu?.rect, own.rect, where(viewport) + ' : 탐조 메뉴를 펼쳐도 저작권 항목이 같은 자리에 나오지 않는다');
        // 지도 팝업 시트가 열려 있으면 시트 위로 옮긴 마커를 덮지 않도록 숨고, 닫으면 같은 자리에 돌아온다.
        await page.evaluate("(function(){var s=siteData.find(function(s){return window[s.markerVar];});window[s.markerVar].addTo(map_7010a44f6ac2025090f0fe07508ed485).openPopup();})()");
        await sleep(500);
        assert.equal((await page.evaluate(LAYOUT)).menu, null, where(viewport) + ' : 지도 팝업 시트가 열려 있는데 저작권 항목이 보인다');
        await page.evaluate('void map_7010a44f6ac2025090f0fe07508ed485.closePopup()');
        await sleep(300);
        assert.deepEqual((await page.evaluate(LAYOUT)).menu?.rect, own.rect, where(viewport) + ' : 팝업을 닫아도 저작권 항목이 같은 자리에 나오지 않는다');
        // 최근 제보 시트를 펼치면 숨고(늘어난 줄이 GPS를 시트 쪽으로 밀고 항목이 시트·출처와 겹치므로), 접으면 같은 자리에 돌아온다. 두 번 반복한다.
        for (let i = 0; i < 2; i++) {
          const sheet = await page.evaluate(SHEET_TOGGLE);
          assert.ok(sheet && !sheet.expanded, where(viewport) + ' : 접힌 최근 제보 시트의 펼치기 버튼이 없다');
          await page.click(sheet.at); await sleep(400);
          assert.equal((await page.evaluate(SHEET_TOGGLE))?.expanded, true, where(viewport) + ' : 최근 제보 시트가 펼쳐지지 않았다');
          assert.equal((await page.evaluate(LAYOUT)).menu, null, where(viewport) + ' : 최근 제보 시트를 펼쳤는데 저작권 항목이 보인다');
          await page.click((await page.evaluate(SHEET_TOGGLE)).at); await sleep(400);
          assert.deepEqual((await page.evaluate(LAYOUT)).menu?.rect, own.rect, where(viewport) + ' : 최근 제보 시트를 접어도 저작권 항목이 같은 자리에 나오지 않는다');
        }
      }
    } finally { await page.close(); }
  }
});

test('저작권 안내창은 가운데 화면 안에 열리고 닫기·Esc·바깥 클릭으로 닫힌 뒤 지도 조작이 된다', async () => {
  for (const viewport of VIEWPORTS) {
    const page = await open(viewport);
    try {
      const label = trigger(await page.evaluate(LAYOUT), viewport)?.center;
      assert.ok(label, where(viewport) + ' : 저작권 안내를 여는 버튼이 없다');
      await page.click(label);
      const d = await page.evaluate(DIALOG);
      assert.equal(d.open && d.modal, true, where(viewport) + ' : 안내창이 모달로 열리지 않았다');
      assert.ok(Math.abs(d.dx) <= 1 && Math.abs(d.dy) <= 1, where(viewport) + ' : 안내창이 가운데가 아니다 ' + d.dx + ',' + d.dy);
      assert.equal(d.inView, true, where(viewport) + ' : 안내창이 화면 밖으로 나갔다');
      assert.equal(d.onTop, true, where(viewport) + ' : 안내창이 다른 요소에 가려졌다');
      assert.equal(d.reachable, true, where(viewport) + ' : 넘친 안내를 스크롤할 수 없다');
      assert.deepEqual(d.paragraphs, PARAGRAPHS, where(viewport) + ' : 저작권 문구가 달라졌다');
      assert.equal(d.focus, true, where(viewport) + ' : 열면 닫기 버튼에 초점이 가지 않는다');

      await page.click(d.inside);
      assert.equal(await page.evaluate(IS_OPEN), true, where(viewport) + ' : 안내창 안을 눌렀는데 닫혔다');
      await page.escape();
      assert.equal(await page.evaluate(IS_OPEN), false, where(viewport) + ' : Esc로 닫히지 않았다');
      assert.equal(await page.evaluate(FOCUS_ON(viewport)), true, where(viewport) + ' : 닫은 뒤 초점이 연 버튼으로 돌아오지 않았다');

      await page.click(label);
      await page.click(d.closeButton);
      assert.equal(await page.evaluate(IS_OPEN), false, where(viewport) + ' : 닫기 버튼으로 닫히지 않았다');
      assert.equal(await page.evaluate(FOCUS_ON(viewport)), true, where(viewport) + ' : 닫기 버튼으로 닫은 뒤 초점이 연 버튼으로 돌아오지 않았다');

      await page.click(label);
      const before = await page.evaluate("typeof map_7010a44f6ac2025090f0fe07508ed485==='object'?JSON.stringify([map_7010a44f6ac2025090f0fe07508ed485.getZoom(),map_7010a44f6ac2025090f0fe07508ed485.getCenter()]):null");
      await page.click(d.outside);
      assert.equal(await page.evaluate(IS_OPEN), false, where(viewport) + ' : 바깥을 눌러도 닫히지 않았다');
      if (before) {
        const after = await page.evaluate("JSON.stringify([map_7010a44f6ac2025090f0fe07508ed485.getZoom(),map_7010a44f6ac2025090f0fe07508ed485.getCenter()])");
        assert.equal(after, before, where(viewport) + ' : 바깥 클릭이 지도까지 전달됐다');
        const zoom = await page.evaluate(`(function(){var e=document.querySelector('.leaflet-control-zoom-in');var r=e.getBoundingClientRect();
          var x=Math.round((r.left+r.right)/2),y=Math.round((r.top+r.bottom)/2),h=document.elementFromPoint(x,y);
          return {point:[x,y],onTop:!!h&&e.contains(h),zoom:map_7010a44f6ac2025090f0fe07508ed485.getZoom()};})()`);
        assert.equal(zoom.onTop, true, where(viewport) + ' : 닫은 뒤 확대 버튼이 가려져 있다');
        await page.click(zoom.point);
        await sleep(500);
        assert.ok(await page.evaluate('map_7010a44f6ac2025090f0fe07508ed485.getZoom()') > zoom.zoom, where(viewport) + ' : 닫은 뒤 지도 확대가 되지 않는다');
      }
      // 반복해서 열고 닫아도 같은 상태로 돌아온다.
      for (let i = 0; i < 3; i++) {
        await page.click(label);
        assert.equal(await page.evaluate(IS_OPEN), true);
        await page.escape();
        assert.equal(await page.evaluate(IS_OPEN), false);
      }
      assert.deepEqual(trigger(await page.evaluate(LAYOUT), viewport)?.rect, trigger(await page.evaluate(LAYOUT), viewport)?.rect);
    } finally { await page.close(); }
  }
});

// 필터 패널을 연 클릭 처리 직후(첫 그리기 전)와 이후 1.5초 동안 그린 직후마다, 패널 안에 보이는 검색창·검색 버튼·결과 수·결과 목록과
// GPS 도구의 겹침과, 검색창 가운데를 누르면 GPS 도구가 눌리는지를 기록한다.
const WATCH_FILTER = `(function(){
  window.__filterHits=[];
  function rect(e){var r=e.getBoundingClientRect();return [r.left,r.top,r.right,r.bottom];}
  function record(when){var p=document.getElementById('birdmapPanel');if(getComputedStyle(p).display==='none')return;
    var P=rect(p),g=rect(document.getElementById('birdmapGps')),hits=[];
    document.querySelectorAll('#searchBox,#searchBox+button,#resultCount,#searchResultsWrap').forEach(function(e){if(!e.getClientRects().length)return;var r=rect(e);
      if(Math.min(r[2],P[2],g[2])>Math.max(r[0],P[0],g[0])&&Math.min(r[3],P[3],g[3])>Math.max(r[1],P[1],g[1]))hits.push(e.id||'검색 버튼');});
    var s=rect(document.getElementById('searchBox')),h=document.elementFromPoint((s[0]+s[2])/2,(s[1]+s[3])/2);
    if(h&&document.getElementById('birdmapGps').contains(h))hits.push('검색창 터치=GPS');
    if(hits.length)window.__filterHits.push(when+' '+hits.join(','));}
  window.__filterRecord=record;
  document.addEventListener('click',function(e){if(e.target.id!=='togglePanelBtn')return;
    queueMicrotask(function(){record('연 직후');});
    var t0=performance.now();requestAnimationFrame(function frame(){setTimeout(function(){record(Math.round(performance.now()-t0)+'ms');},0);if(performance.now()-t0<1500)requestAnimationFrame(frame);});});
})()`;
const BUTTON = (id) => `(function(){var e=document.getElementById('${id}');if(!e||!e.getClientRects().length||getComputedStyle(e).display==='none')return null;
  var r=e.getBoundingClientRect(),x=Math.round((r.left+r.right)/2),y=Math.round((r.top+r.bottom)/2),h=document.elementFromPoint(x,y);return {point:[x,y],onTop:!!h&&e.contains(h)};})()`;
const PANEL_OPEN = "getComputedStyle(document.getElementById('birdmapPanel')).display!=='none'";

test('모바일 필터 패널을 여는 순간부터 GPS 도구가 검색창·검색 결과를 가리지 않고 검색이 된다', async () => {
  for (const viewport of VIEWPORTS.filter((v) => v.mobile)) {
    const page = await open(viewport);
    try {
      await page.evaluate(WATCH_FILTER);
      let toggle = await page.evaluate(BUTTON('togglePanelBtn'));
      if (!toggle) { const menu = await page.evaluate(BUTTON('birdmapExploreMenuToggle')); if (menu) await page.click(menu.point); toggle = await page.evaluate(BUTTON('togglePanelBtn')); }
      assert.ok(toggle && toggle.onTop, where(viewport) + ' : 필터 열기 버튼을 누를 수 없다');
      // 열고 닫기를 반복해도 여는 순간부터 가리지 않는다.
      for (let i = 0; i < 3; i++) {
        await page.click(toggle.point);
        assert.equal(await page.evaluate(PANEL_OPEN), true, where(viewport) + ' : 필터 패널이 열리지 않았다');
        await sleep(1600);
        assert.deepEqual(await page.evaluate('window.__filterHits'), [], where(viewport) + ' ' + (i + 1) + '회 : GPS 도구가 검색 영역을 가렸다');
        if (i === 2) break;
        const close = await page.evaluate(BUTTON('togglePanelBtn'));
        assert.ok(close && close.onTop, where(viewport) + ' : 필터 숨기기 버튼이 가려졌다');
        await page.click(close.point);
        assert.equal(await page.evaluate(PANEL_OPEN), false, where(viewport) + ' : 필터 패널이 닫히지 않았다');
      }
      // 실제로 검색창을 눌러 입력하고 Enter로 검색한다(낮은 가로 화면은 사용자처럼 패널을 스크롤해 검색창을 보이게 한다).
      await page.evaluate("document.getElementById('searchBox').scrollIntoView({block:'nearest'})");
      const box = await page.evaluate(BUTTON('searchBox'));
      assert.ok(box && box.onTop, where(viewport) + ' : 검색창을 누를 수 없다');
      await page.click(box.point);
      assert.equal(await page.evaluate("document.activeElement.id"), 'searchBox', where(viewport) + ' : 검색창에 입력할 수 없다');
      await page.search('천수만');
      await sleep(500);
      assert.match(await page.evaluate("document.getElementById('searchResults').textContent"), /천수만/, where(viewport) + ' : 검색 결과가 나오지 않았다');
      await page.evaluate("window.__filterRecord('검색 뒤')");
      assert.deepEqual(await page.evaluate('window.__filterHits'), [], where(viewport) + ' : 검색 뒤 GPS 도구가 검색 영역을 가렸다');
    } finally { await page.close(); }
  }
});
