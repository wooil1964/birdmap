(() => {
  'use strict';

  const seenKey = 'birdmap.cafeIntroSeen';
  const dialog = document.getElementById('birdmapEntryDialog');
  if (!dialog || typeof dialog.showModal !== 'function') return;

  // 들뫼생태연구회 카페: 주소 withbirds, 카페 ID 30520110 (2026-12-06 카페 페이지의 g_sClubId·게시글 틀 주소로 확인).
  // 확인한 게시글 주소 형식만 받는다. PC 게시글 틀 /ArticleRead.nhn?clubid=…, PC 새 화면 /f-e/cafes/<ID>/…,
  // 모바일 /ca-fe/web/cafes/<ID>/…. 확인하지 못한 형식은 추정으로 넣지 않는다(안내가 한 번 더 뜰 뿐이다).
  const cafePaths = {
    'cafe.naver.com': /^\/(?:withbirds|f-e\/cafes\/30520110)(?:\/|$)/,
    'm.cafe.naver.com': /^\/(?:withbirds|ca-fe\/web\/cafes\/30520110)(?:\/|$)/,
  };

  function fromCafe() {
    // The official link can be copied. This signal only controls the introduction.
    if (new URLSearchParams(location.search).get('from') === 'deulmoe-cafe') return true;
    try {
      const referrer = new URL(document.referrer);
      if (referrer.protocol !== 'https:' || !Object.hasOwn(cafePaths, referrer.hostname)) return false;
      if (cafePaths[referrer.hostname].test(referrer.pathname)) return true;
      return referrer.hostname === 'cafe.naver.com' && referrer.pathname === '/ArticleRead.nhn' &&
        referrer.searchParams.get('clubid') === '30520110';
    } catch {
      return false;
    }
  }

  function wasSeen() {
    try {
      if (sessionStorage.getItem(seenKey) === '1') return true;
    } catch { /* Storage can be disabled by the browser. */ }
    return history.state?.[seenKey] === true;
  }

  function remember() {
    try {
      sessionStorage.setItem(seenKey, '1');
    } catch {
      // Keep reload and back/forward of this entry working without browser storage.
      try {
        history.replaceState({ ...history.state, [seenKey]: true }, '');
      } catch { /* The map and both choices still work without persistence. */ }
    }
  }

  if (wasSeen()) return;
  if (fromCafe()) {
    remember();
    return;
  }

  dialog.querySelector('a').addEventListener('click', () => dialog.close());
  try {
    dialog.showModal();
  } catch {
    return;
  }
  remember();
})();
