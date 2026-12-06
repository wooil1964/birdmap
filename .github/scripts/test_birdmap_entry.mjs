import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const code = readFileSync(new URL('../../assets/birdmap-entry.js', import.meta.url), 'utf8');

function visit({ search = '', referrer = '', session = new Map(), blockStorage = false, blockDialog = false, history = { state: null } } = {}) {
  let opened = 0;
  let closed = 0;
  let visitCafe;
  const dialog = {
    showModal() {
      if (blockDialog) throw new Error('dialog unavailable');
      opened++;
    },
    close() { closed++; },
    querySelector() { return { addEventListener(_event, callback) { visitCafe = callback; } }; },
  };
  history.replaceState = state => { history.state = state; };
  const environment = {
    URL,
    URLSearchParams,
    location: { search },
    document: { referrer, getElementById: () => dialog },
    history,
    get sessionStorage() {
      if (blockStorage) throw new Error('storage unavailable');
      return { getItem: key => session.get(key), setItem: (key, value) => session.set(key, value) };
    },
  };
  runInNewContext(code, environment);
  return { opened, visitCafe, get closed() { return closed; } };
}

test('직접 접속은 탭에서 한 번만 표시하며 독립 탭에서는 다시 표시한다', () => {
  const session = new Map();
  const first = visit({ session });
  assert.equal(first.opened, 1);
  first.visitCafe();
  assert.equal(first.closed, 1);
  assert.equal(visit({ session, search: '?site=49' }).opened, 0);
  assert.equal(visit({ search: '?site=49' }).opened, 1);
});

test('공식 링크와 특정 카페 경로만 안내를 생략하고 유입 정보는 저장하지 않는다', () => {
  const session = new Map();
  assert.equal(visit({ session, search: '?from=deulmoe-cafe&site=49' }).opened, 0);
  assert.deepEqual([...session], [['birdmap.cafeIntroSeen', '1']]);
  assert.equal(visit({ session }).opened, 0);
  for (const referrer of ['https://cafe.naver.com/withbirds/49', 'https://m.cafe.naver.com/withbirds']) {
    assert.equal(visit({ referrer }).opened, 0);
  }
  for (const referrer of ['https://cafe.naver.com/', 'https://cafe.naver.com/withbirds-other', 'https://cafe.naver.com.example/withbirds']) {
    assert.equal(visit({ referrer }).opened, 1);
  }
});

test('저장소 접근 실패 시 현재 이력에서 새로고침을 기억하고 기존 이력 값을 보존한다', () => {
  const history = { state: { previous: true } };
  assert.equal(visit({ blockStorage: true, history }).opened, 1);
  assert.equal(history.state.previous, true);
  assert.equal(visit({ blockStorage: true, history }).opened, 0);
});

test('안내창을 열 수 없으면 지도가 진행되며 세션에 표시 완료를 기록하지 않는다', () => {
  const session = new Map();
  assert.equal(visit({ blockDialog: true, session }).opened, 0);
  assert.equal(visit({ session }).opened, 1);
});
