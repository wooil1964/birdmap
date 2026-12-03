// Read-only production map check (PC + phone). Any request other than GET/HEAD/OPTIONS is aborted and reported.
// usage: node prodcheck.cjs <playwright-core dir> <out dir> <label> <expect withdrawal: on|off>
const pw = require(process.argv[2]);
const fs = require('fs'), path = require('path');
const [, , , OUT, LABEL, EXPECT] = process.argv;
const URL0 = 'https://wooil1964.github.io/birdmap/';
const results = [];
const check = (name, pass, detail) => results.push({ name, pass: !!pass, detail });

async function run(browser, name, opts) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  const errors = [], blocked = [], bad = [], seen = {};
  page.on('pageerror', e => errors.push((e.message || '').slice(0, 200)));
  await page.route('**/*', r => {
    const m = r.request().method();
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return r.continue();
    const p = new URL(r.request().url()).pathname; if (p !== '/cdn-cgi/rum') blocked.push(m + ' ' + p); return r.abort();
  });
  page.on('response', r => {
    const u = new URL(r.url()), key = u.hostname.split('.')[0] + u.pathname;
    if (/weather_today|tide_today|tide_month|public-state|\/reports\/(approved|pending|recent-sites|capabilities)|contributors/.test(u.pathname)) seen[key] = r.status();
    if (r.status() >= 400 && !/tile|vworld|openstreetmap/i.test(u.hostname + u.pathname)) bad.push(r.status() + ' ' + key);
  });
  const caps = page.waitForResponse(r => r.url().includes('/reports/capabilities'), { timeout: 30000 }).then(r => r.json()).catch(() => null);
  await page.goto(URL0 + '?prodcheck=' + Date.now(), { waitUntil: 'load' });
  await page.waitForFunction(() => typeof markerRegistry === 'object' && Object.keys(markerRegistry).length > 100, null, { timeout: 30000 });
  await page.waitForTimeout(12000);
  const capsBody = await caps;
  const base = await page.evaluate(() => {
    const b = document.getElementById('reportWithdrawalOpen'), r = b.getBoundingClientRect();
    return { markers: Object.keys(markerRegistry).length, reportSpots: Object.keys(reportSpotLayers).length,
      tiles: document.querySelectorAll('img.leaflet-tile-loaded').length, notices: (window.loadedNotices || []).length,
      withdrawalHidden: b.hidden, withdrawalInView: !b.hidden && r.width > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth };
  });
  // Screenshots go to a public repository: hide the recent-report list (reporter nicknames) after the checks above.
  await page.addStyleTag({ content: '#recentReportsBox{visibility:hidden!important}' });
  // Search (same function as the 검색 button).
  const search = await page.evaluate(() => { document.getElementById('searchBox').value = '호미곶'; searchSite();
    return document.getElementById('searchResults').textContent.includes('호미곶'); });
  // Cumulative stats and contributor list.
  await page.evaluate(() => loadContributors().then(d => { if (d) openContributorsModal(); }));
  await page.waitForFunction(() => document.getElementById('contributorsContent').textContent.trim().length > 20, null, { timeout: 20000 }).catch(() => {});
  const stats = await page.evaluate(() => { const ok = document.getElementById('contributorsContent').textContent.trim().length > 20;
    closeContributorsModal(); return ok; });
  await page.evaluate(() => toggleNoticePanel(true));
  await page.waitForTimeout(800);
  const noticeCards = await page.evaluate(() => ({ cards: document.getElementById('noticeList').children.length, badge: document.getElementById('noticeBadge').textContent }));
  if (process.env.SHOTS) await page.screenshot({ path: path.join(OUT, `${LABEL}-${name}-issues.png`) });
  await page.evaluate(() => toggleNoticePanel(false));
  // Today panel: weather, monthly tide, issue cards.
  await page.evaluate(() => toggleTodayPanel(true));
  await page.waitForTimeout(5000);
  const today = await page.evaluate(() => ({ issueCards: document.querySelectorAll('#todayPanel .todayIssueCard').length,
    text: document.getElementById('todayPanel').textContent.length }));
  if (process.env.SHOTS) await page.screenshot({ path: path.join(OUT, `${LABEL}-${name}-today.png`) });
  await page.evaluate(() => toggleTodayPanel(false));
  let dialog = null;
  if (EXPECT === 'on' && !base.withdrawalHidden) {
    await (opts.hasTouch ? page.tap('#reportWithdrawalOpen') : page.click('#reportWithdrawalOpen'));
    await page.waitForTimeout(500);
    dialog = await page.evaluate(() => { const d = document.getElementById('reportWithdrawalDialog'), a = document.querySelector('#reportWithdrawalHelp a'), r = d.getBoundingClientRect();
      return { open: d.open, help: document.getElementById('reportWithdrawalHelp').textContent.includes('카페 쪽지로 관리자에게 비공개로 철회를 요청'),
        link: a && a.href === 'https://cafe.naver.com/withbirds' && a.target === '_blank' && /noopener/.test(a.rel),
        fits: r.left >= 0 && r.right <= innerWidth && r.top >= 0, list: document.querySelectorAll('#reportWithdrawalList .withdrawalReceipt').length }; });
    await page.screenshot({ path: path.join(OUT, `${LABEL}-${name}-withdrawal-dialog.png`) });
    await page.evaluate(() => document.getElementById('reportWithdrawalDialog').close());
  }
  await page.screenshot({ path: path.join(OUT, `${LABEL}-${name}-map.png`) });
  const pre = name + ' ';
  check(pre + '오류 없음', !errors.length, errors);
  check(pre + 'GET 외 요청 없음', !blocked.length, blocked);
  check(pre + '4xx·5xx 응답 없음(타일 제외)', !bad.length, bad);
  check(pre + '탐조지 마커', base.markers >= 240, base.markers);
  check(pre + '바탕지도 타일', base.tiles > 0, base.tiles);
  check(pre + '제보 지점 표시', base.reportSpots > 100, base.reportSpots);
  check(pre + '기상·조석·제보 API 200', ['weather_today', 'tide_today', 'tide_month'].every(k => Object.entries(seen).some(([u, s]) => u.includes(k) && s === 200))
    && Object.entries(seen).every(([, s]) => s === 200), seen);
  check(pre + '검색', search);
  check(pre + '누적 통계', stats);
  check(pre + '탐조 이슈 카드', noticeCards.cards === base.notices && noticeCards.cards > 0 && String(noticeCards.cards) === noticeCards.badge, noticeCards);
  check(pre + '오늘 탐조 패널(기상·조석)', today.text > 500, today);
  check(pre + 'capabilities ownerWithdrawal=' + EXPECT, (capsBody?.quickReport?.ownerWithdrawal === true) === (EXPECT === 'on'), capsBody?.quickReport);
  if (EXPECT === 'on') {
    check(pre + '내 제보 철회 버튼이 첫 화면에 보임', base.withdrawalInView, base);
    check(pre + '철회 창·카페 쪽지 안내·링크', dialog && dialog.open && dialog.help && dialog.link && dialog.fits && dialog.list === 0, dialog);
  } else check(pre + '내 제보 철회 버튼 숨김', base.withdrawalHidden, base);
  results.push({ name: pre + 'summary', pass: true, detail: { ...base, today, noticeCards } });
  await ctx.close();
}
(async () => {
  const browser = await pw.chromium.launch({ executablePath: process.env.CHROME_PATH });
  try {
    await run(browser, 'pc', { viewport: { width: 1366, height: 768 } });
    await run(browser, 'mobile', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  } catch (e) { check('unexpected', false, String(e.stack || e).slice(0, 600)); }
  await browser.close();
  for (const r of results) console.log((r.pass ? 'PASS ' : 'FAIL ') + r.name + (r.pass && !/summary/.test(r.name) ? '' : ' ' + JSON.stringify(r.detail)));
  const fail = results.filter(r => !r.pass).length;
  fs.writeFileSync(path.join(OUT, LABEL + '.json'), JSON.stringify(results, null, 1));
  console.log(JSON.stringify({ pass: results.length - fail, fail }));
  process.exitCode = fail ? 1 : 0;
})();
