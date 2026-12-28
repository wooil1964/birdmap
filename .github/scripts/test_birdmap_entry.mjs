import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const html = readFileSync(new URL('index.html', root), 'utf8');

test('접속 안내창의 마크업·스타일·스크립트가 제거되었다', () => {
  assert.doesNotMatch(html, /birdmapEntryDialog|birdmapEntryActions|birdmap-entry\.js|전국탐조지도 계속 이용하기/);
  assert.equal(existsSync(new URL('assets/birdmap-entry.js', root)), false);
});

test('상단 카페 링크와 저작권 및 이용 안내는 유지된다', () => {
  assert.match(html, /<a class="birdmapCafeLink" href="https:\/\/cafe\.naver\.com\/withbirds" target="_blank" rel="noopener noreferrer">/);
  assert.match(html, /id="copyrightMenuBtn"[^>]*>저작권 및 이용 안내<\/button>/);
});
