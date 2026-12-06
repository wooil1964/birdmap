(() => {
  'use strict';

  const seenKey = 'birdmap.cafeIntroSeen';
  const dialog = document.getElementById('birdmapEntryDialog');
  if (!dialog || typeof dialog.showModal !== 'function') return;

  function fromCafe() {
    // The official link can be copied. This signal only controls the introduction.
    if (new URLSearchParams(location.search).get('from') === 'deulmoe-cafe') return true;
    try {
      const referrer = new URL(document.referrer);
      return referrer.protocol === 'https:' &&
        ['cafe.naver.com', 'm.cafe.naver.com'].includes(referrer.hostname) &&
        /^\/withbirds(?:\/|$)/.test(referrer.pathname);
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
