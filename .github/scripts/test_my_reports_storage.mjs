/* 내 제보 관리(assets/birdmap-my-reports.js) 저장·백업 회귀 시험. 브라우저 없이 Node에서 실제 모듈 파일을 실행한다.
   저장소는 탭끼리 공유되는 가짜 localStorage다. 실행: node --test .github/scripts/test_my_reports_storage.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SOURCE = readFileSync(join(ROOT, 'assets', 'birdmap-my-reports.js'), 'utf8');
const CODE_PREFIX = 'birdmap.reportWithdrawal.';
const META_PREFIX = 'birdmap.myReports.meta.';

class FakeStorage {
  constructor() { this.map = new Map(); this.log = []; this.failSet = null; this.dropSet = null; this.denied = false; }
  guard() { if (this.denied) throw new DOMException('synthetic denied', 'SecurityError'); }
  get length() { this.guard(); return this.map.size; }
  key(index) { this.guard(); return [...this.map.keys()][index] ?? null; }
  getItem(name) { this.guard(); return this.map.has(name) ? this.map.get(name) : null; }
  setItem(name, value) {
    this.guard();
    if (this.failSet?.(name, value)) throw new DOMException('synthetic quota', 'QuotaExceededError');
    this.log.push(['set', name]);
    if (!this.dropSet?.(name)) this.map.set(name, String(value));
  }
  removeItem(name) { this.guard(); this.log.push(['remove', name]); this.map.delete(name); }
  snapshot() { return JSON.stringify([...this.map].sort()); }
}

// 한 번 부를 때마다 같은 저장소를 쓰는 새 탭(새 모듈 인스턴스)이 생긴다. Web Locks(navigator.locks)는 없다.
function tab(storage) {
  return new Function('window', 'localStorage', 'navigator', SOURCE + '\nreturn window.BirdmapMyReports;')({}, storage, {});
}

// main(이전 화면)의 저장 코드 그대로: 롤백했을 때 목록이 어떻게 보이는지 확인한다.
const oldPage = storage => ({
  list() {
    const saved = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key || !key.startsWith(CODE_PREFIX)) continue;
      const code = storage.getItem(key);
      if (/^[0-9a-f-]{36}\.[0-9a-f]{64}$/.test(code) && key === CODE_PREFIX + code.slice(0, 36)) saved.push(code);
    }
    return saved.sort();
  },
  remember(code) { storage.setItem(CODE_PREFIX + code.slice(0, 36), code); },
  forget(code) { const key = CODE_PREFIX + code.slice(0, 36); if (storage.getItem(key) === code) storage.removeItem(key); },
});

const hex = (n, width) => n.toString(16).padStart(width, '0');
const code = (n, fill = 'a') => `30000000-0000-4000-8000-${hex(n, 12)}.${fill.repeat(64)}`;
const meta = n => ({ species: '합성 종 ' + (n % 37), observedOn: `2026-${String(1 + n % 12).padStart(2, '0')}-${String(1 + n % 28).padStart(2, '0')}`, siteId: n % 3 ? n : null });
const yieldRandomly = () => new Promise(resolve => (Math.random() < .5 ? setImmediate : queueMicrotask)(resolve));
const fileOf = text => new File([text], 'backup.birdmap', { type: 'application/json' });

test('신규 저장은 main과 같은 접수번호별 키에 코드를 쓰고 목록 정보는 별도 키에 둔다', async () => {
  const storage = new FakeStorage(), page = tab(storage);
  assert.equal(SOURCE.includes('navigator.locks'), false, 'Web Locks에 의존하지 않는다');
  assert.equal(await page.saveReceipt({ code: code(1) }), true);
  assert.equal(await page.saveReceipt({ code: code(1), ...meta(1) }, true), true);
  assert.equal(storage.getItem(CODE_PREFIX + code(1).slice(0, 36)), code(1));
  assert.deepEqual(JSON.parse(storage.getItem(META_PREFIX + code(1).slice(0, 36))), meta(1));
  assert.deepEqual(oldPage(storage).list(), [code(1)], 'main 화면도 같은 코드를 읽는다');
  assert.deepEqual([...page.readAll().values()], [{ code: code(1), ...meta(1) }]);
  oldPage(storage).remember(code(2));
  assert.deepEqual(page.readAll().get(code(2).slice(0, 36)), { code: code(2) }, 'main이 저장한 코드도 목록에 나온다');
});

test('Web Locks 없는 두 탭이 100건씩 동시에 저장해도 200건이 모두 남고 서로의 키를 건드리지 않는다', async () => {
  const storage = new FakeStorage(), a = tab(storage), b = tab(storage);
  const save = async (page, n) => { await yieldRandomly(); await page.saveReceipt({ code: code(n) }); await yieldRandomly(); await page.saveReceipt({ code: code(n), ...meta(n) }, true); };
  await Promise.all(Array.from({ length: 200 }, (_, n) => save(n % 2 ? a : b, n)));
  assert.equal(a.readAll().size, 200);
  assert.equal(b.readAll().size, 200);
  assert.ok([...a.readAll().values()].every(entry => entry.species), '모든 항목에 목록 정보가 남는다');
  const ownKeys = new Set(Array.from({ length: 200 }, (_, n) => [CODE_PREFIX + code(n).slice(0, 36), META_PREFIX + code(n).slice(0, 36)]).flat());
  assert.ok(storage.log.every(([op, name]) => op === 'set' && ownKeys.has(name)), '공유 키를 다시 쓰지 않는다(읽고-고쳐-쓰기 없음)');
  assert.equal(storage.log.length, 400, '항목마다 코드 1번, 정보 1번만 쓴다');
});

test('등록·백업 복원·삭제가 여러 탭에서 동시에 일어나도 결과가 정확하다', async () => {
  const storage = new FakeStorage(), writer = tab(storage), restorer = tab(storage), remover = tab(storage);
  for (let n = 0; n < 50; n++) await writer.saveReceipt({ code: code(n), ...meta(n) });
  const backup = Array.from({ length: 50 }, (_, i) => ({ code: code(100 + i), ...meta(100 + i) }));
  const [, imported] = await Promise.all([
    (async () => { for (let n = 200; n < 250; n++) { await yieldRandomly(); await writer.saveReceipt({ code: code(n), ...meta(n) }); } })(),
    restorer.importReceipts(backup, () => true, new Map()),
    (async () => { for (let n = 0; n < 25; n++) { await yieldRandomly(); await remover.removeReceipt(code(n)); } })(),
  ]);
  const expected = [...Array.from({ length: 25 }, (_, i) => 25 + i), ...Array.from({ length: 50 }, (_, i) => 100 + i), ...Array.from({ length: 50 }, (_, i) => 200 + i)].map(n => code(n)).sort();
  assert.deepEqual([...writer.readAll().values()].map(entry => entry.code).sort(), expected);
  assert.deepEqual(imported, { added: 50, enriched: 0, conflicts: 0, failed: 0, total: 50 });
  assert.ok(Array.from({ length: 25 }, (_, n) => storage.getItem(META_PREFIX + code(n).slice(0, 36))).every(value => value === null), '지운 항목의 목록 정보도 지운다');
});

test('손상된 저장값은 그 항목만 건너뛰고 지우지 않으며, 정상 항목과 새 저장은 그대로 된다', async () => {
  const storage = new FakeStorage(), page = tab(storage);
  for (let n = 0; n < 5; n++) await page.saveReceipt({ code: code(n), ...meta(n) });
  const damaged = {
    [CODE_PREFIX + 'broken']: '{broken',
    [CODE_PREFIX + code(90).slice(0, 36)]: code(91),                        // 다른 접수번호의 코드
    [CODE_PREFIX + code(92).slice(0, 36)]: code(92).toUpperCase(),
    [CODE_PREFIX + code(93).slice(0, 36)]: code(93) + 'x',
    [META_PREFIX + code(1).slice(0, 36)]: '{not json',
    [META_PREFIX + code(2).slice(0, 36)]: JSON.stringify({ species: '', observedOn: '2026-02-30', siteId: -1 }),
    [META_PREFIX + code(3).slice(0, 36)]: JSON.stringify({ ...meta(3), future: 'field' }),
    [META_PREFIX + code(94).slice(0, 36)]: JSON.stringify(meta(94)),         // 코드 없는 정보
    'birdmap.myReports.v1': '{broken',
  };
  for (const [name, value] of Object.entries(damaged)) storage.map.set(name, value);
  const before = storage.snapshot();
  const all = page.readAll();
  assert.equal(all.size, 5, '정상 코드 5건은 모두 보인다');
  assert.equal(all.skipped, 4, '읽을 수 없는 코드 값 4건을 센다');
  assert.deepEqual(all.get(code(1).slice(0, 36)), { code: code(1) }, '정보가 깨지면 코드만 보인다');
  assert.deepEqual(all.get(code(2).slice(0, 36)), { code: code(2) });
  assert.deepEqual(all.get(code(3).slice(0, 36)), { code: code(3), ...meta(3) }, '모르는 필드는 무시한다');
  assert.equal(storage.snapshot(), before, '읽기만으로는 아무것도 바꾸지 않는다');
  assert.equal(await page.saveReceipt({ code: code(6), ...meta(6) }), true, '손상값이 있어도 새 코드를 저장한다');
  assert.equal(page.readAll().size, 6);
  for (const [name, value] of Object.entries(damaged)) assert.equal(storage.getItem(name), value, '손상값도 덮어쓰지 않는다: ' + name);
});

test('용량 초과·접근 차단·쓰기 무시는 실패로 알리고 성공으로 세지 않는다', async () => {
  const storage = new FakeStorage(), page = tab(storage);
  await page.saveReceipt({ code: code(1), ...meta(1) });
  const before = storage.snapshot();
  storage.failSet = name => name.startsWith(CODE_PREFIX);
  await assert.rejects(page.saveReceipt({ code: code(2), ...meta(2) }), /quota/);
  assert.equal(storage.snapshot(), before);
  storage.failSet = name => name.startsWith(META_PREFIX);
  assert.equal(await page.saveReceipt({ code: code(3), ...meta(3) }), true, '정보 저장만 실패하면 코드는 남는다');
  assert.deepEqual(page.readAll().get(code(3).slice(0, 36)), { code: code(3) });
  storage.failSet = null; storage.dropSet = () => true;
  await assert.rejects(page.saveReceipt({ code: code(4) }), /did not keep/, '저장소가 값을 버리면 실패로 본다');
  storage.dropSet = null; storage.denied = true;
  assert.throws(() => page.readAll(), /denied/);
  await assert.rejects(page.saveReceipt({ code: code(5) }), /denied/);
  storage.denied = false;
  assert.deepEqual([...page.readAll().keys()].sort(), [code(1), code(3)].map(c => c.slice(0, 36)).sort());
});

test('5,000건을 넘어도 새 코드를 저장하고 모두 읽는다', async () => {
  const storage = new FakeStorage(), page = tab(storage);
  for (let n = 0; n < 6000; n++) storage.map.set(CODE_PREFIX + code(n).slice(0, 36), code(n));
  assert.equal(await page.saveReceipt({ code: code(6000), ...meta(6000) }), true);
  assert.equal(page.readAll().size, 6001);
});

test('늦은 접수 응답은 지운 코드를 되살리지 않고, 같은 접수번호의 다른 코드는 거부한다', async () => {
  const storage = new FakeStorage(), page = tab(storage);
  await page.saveReceipt({ code: code(1) });
  await page.removeReceipt(code(1));
  assert.equal(await page.saveReceipt({ code: code(1), ...meta(1) }, true), false);
  assert.equal(page.readAll().size, 0);
  assert.equal(storage.getItem(META_PREFIX + code(1).slice(0, 36)), null);
  await page.saveReceipt({ code: code(2) });
  await assert.rejects(page.saveReceipt({ code: code(2, 'b') }), /Conflicting/);
  assert.equal(page.readAll().get(code(2).slice(0, 36)).code, code(2));
});

test('백업 복원: 같은 접수번호의 다른 코드는 기존 코드를 지키고, 일부 저장 실패는 정확히 센다', async () => {
  const storage = new FakeStorage(), page = tab(storage);
  await page.saveReceipt({ code: code(1) });
  await page.saveReceipt({ code: code(2), ...meta(2) });
  const backup = [{ code: code(1, 'b'), ...meta(1) }, { code: code(2), ...meta(99) }, ...Array.from({ length: 9 }, (_, i) => ({ code: code(10 + i), ...meta(10 + i) }))];
  const before = storage.snapshot();
  let writes = 0;
  storage.failSet = name => name.startsWith(CODE_PREFIX) && ++writes % 3 === 0;
  const first = await page.importReceipts(backup, () => true, new Map());
  assert.deepEqual(first, { added: 6, enriched: 0, conflicts: 1, failed: 3, total: 11 });
  assert.equal(page.readAll().get(code(1).slice(0, 36)).code, code(1), '기존 정상 코드를 덮어쓰지 않는다');
  assert.deepEqual(page.readAll().get(code(2).slice(0, 36)), { code: code(2), ...meta(2) }, '기존 정보도 그대로다');
  assert.equal(page.readAll().size, 8, '실제로 저장한 6건만 늘었다');
  assert.ok(before.length < storage.snapshot().length);
  storage.failSet = null;
  const second = await page.importReceipts(backup, () => true, new Map([[code(30).slice(0, 36), { code: code(30) }]]));
  assert.deepEqual(second, { added: 3, enriched: 0, conflicts: 1, failed: 0, total: 11 }, '다시 불러오면 실패한 3건만 더한다');
  assert.equal(page.readAll().size, 11);
  const unsaved = new Map([[code(40).slice(0, 36), { code: code(40) }]]);
  const clash = await page.importReceipts([{ code: code(40, 'c') }], () => true, unsaved);
  assert.equal(clash.conflicts, 1, '저장 못 한 메모리 코드와 다른 코드도 충돌로 본다');
  let current = true;
  const stopped = await page.importReceipts(Array.from({ length: 5 }, (_, i) => ({ code: code(50 + i) })), () => { const now = current; current = false; return now; }, new Map());
  assert.equal(stopped.added, 0, '창을 닫으면 그 뒤 항목은 쓰지 않는다');
});

test('이 기기에서 모두 지우기는 확인한 코드·손상값·남은 정보만 지우고 그사이 저장된 코드는 남긴다', async () => {
  const storage = new FakeStorage(), page = tab(storage), other = tab(storage);
  for (let n = 0; n < 30; n++) await page.saveReceipt({ code: code(n), ...meta(n) });
  storage.map.set(CODE_PREFIX + 'broken', '{broken');
  storage.map.set(META_PREFIX + code(77).slice(0, 36), JSON.stringify(meta(77)));
  const confirmed = [...page.readAll().values()].map(entry => entry.code);
  const [result] = await Promise.all([page.removeAll(confirmed), (async () => { await yieldRandomly(); await other.saveReceipt({ code: code(500), ...meta(500) }); })()]);
  assert.deepEqual(result, { removed: 30, failed: 0 });
  assert.deepEqual([...storage.map.keys()].sort(), [CODE_PREFIX + code(500).slice(0, 36), META_PREFIX + code(500).slice(0, 36)].sort());
});

test('롤백: 이전 화면(main)이 새 버전에서 저장한 코드를 모두 보고 철회·삭제할 수 있다', async () => {
  const storage = new FakeStorage(), page = tab(storage), old = oldPage(storage);
  const codes = Array.from({ length: 20 }, (_, n) => code(n));
  await Promise.all(codes.map(async (c, n) => { await yieldRandomly(); if (n % 2) await page.saveReceipt({ code: c, ...meta(n) }); else old.remember(c); }));
  assert.deepEqual(old.list(), [...codes].sort(), '구버전 탭이 신버전 저장분을 모두 본다');
  assert.deepEqual([...page.readAll().values()].map(entry => entry.code).sort(), [...codes].sort(), '신버전 탭이 구버전 저장분을 모두 본다');
  old.forget(codes[1]);
  assert.equal(page.readAll().has(codes[1].slice(0, 36)), false, '구버전에서 지운 코드는 신버전 목록에서도 빠진다');
  await page.removeAll([]);
  assert.equal(storage.getItem(META_PREFIX + codes[1].slice(0, 36)), null, '코드 없이 남은 정보는 모두 지우기에서 정리된다');
});

test('암호화 매개변수는 그대로이고 Node 독립 복호화로 확인된다', async () => {
  const page = tab(new FakeStorage());
  const entries = [{ code: code(1), ...meta(1) }, { code: code(2) }];
  const password = '합성 백업 암호 문장 2026';
  const file = JSON.parse(await page.encrypt(entries, password.normalize('NFD')));
  assert.deepEqual(Object.keys(file).sort(), ['ciphertext', 'format', 'iv', 'salt', 'version']);
  const salt = Buffer.from(file.salt, 'base64'), iv = Buffer.from(file.iv, 'base64'), body = Buffer.from(file.ciphertext, 'base64');
  assert.equal(salt.length, 16); assert.equal(iv.length, 12);
  const key = pbkdf2Sync(Buffer.from(password.normalize('NFC')), salt, 600000, 32, 'sha256');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from('birdmap-my-reports:1'));
  decipher.setAuthTag(body.subarray(body.length - 16));
  const plain = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString('utf8');
  assert.deepEqual(JSON.parse(plain), entries, '새 백업은 NFC로 정규화한 암호로 만든다');
  assert.deepEqual(await page.decrypt(fileOf(JSON.stringify(file)), password.normalize('NFC')), entries);
  await assert.rejects(page.decrypt(fileOf(JSON.stringify(file)), 'wrong synthetic password'), /Wrong password/);
});

// 아래 파일은 정규화 이전 모듈(PR #122 0482d31)로 만든 실제 백업이다.
const OLD_BACKUPS = {
  "entries": [
    {
      "code": "20000000-0000-4000-8000-000000000001.1111111111111111111111111111111111111111111111111111111111111111",
      "species": "합성 노랑부리저어새",
      "observedOn": "2026-11-03",
      "siteId": null
    },
    {
      "code": "20000000-0000-4000-8000-000000000002.2222222222222222222222222222222222222222222222222222222222222222"
    }
  ],
  "fixtures": {
    "ascii": "{\"format\":\"birdmap-my-reports\",\"version\":1,\"salt\":\"GlJJ3VdtfR2AV5ZHUu8a/Q==\",\"iv\":\"xBmvtEJv8sPiAXmD\",\"ciphertext\":\"mqpq4b/FnuakZmA4ugDTCLM09rAM8a6cA0z059HgEzMYao2X5yFdAHfW0XHSLM0M+b09q31esx4rY/oSvtorCYvHbyNfSx3qt5ZsRlzEGr2PUHZ+RGjTSz/a6tGW0vskiomC16RPG5kT+IwRdel8APMEovtsrT/pMXUykCOHkR0mzkmdGVPlXQy/H2hZjlvwz1LoNdpOEpfDS0/dtsQAG088ZMn/5wEvgLc1FFd9kFsEXjoqiCWtZakQ9rO51jz9lM1wSMnT5IF8xSQfsi7ie8J/JrFT/iiqWhbRbsYBMJvuq0DxAj6pknL+RBC6y5oafXpFVgOjYRa7CGdX6oN9GoIp/bBPs2LHFh6yTq6eb/5RuueMdBKwR3tJ2a4737t09DeKXSFPCnIQMUdhrGaJWEweebEBObOEVv+ddT2wN6t1IwG+\"}",
    "koreanNfd": "{\"format\":\"birdmap-my-reports\",\"version\":1,\"salt\":\"TPcEd65LPQah9d9hLGZfsw==\",\"iv\":\"lntYhUwH+2J+wcol\",\"ciphertext\":\"Sy2J/l1N8qXfv6vDCVGEF6fIw/jdzhG9Yb26OPbE3y11NwlflWl4Vldt3tq70NssgmGr0gTW1dmRF+LE3QKXmPBcfFwJGaaz6i6JuCTbGL8tlGN76GxmtTcPJwuiYo16IvJaJjrmKUpd8jXI3JxomGsh3GM/WpEZ1D9+NqxFkB3xo/pdVJneUgq8gDKLdqpZw18ZGjJUWtu6UAFjSwlSG/z2CNTIDOtnn0nrLvUUIA+XNjrNBHrvGBk+7/Cm5UsoRO3RVkUiZ57Ccvrx3pZVx6qA/jSJNWJdEFl/P6DQGCtIoWvwaxEuEJcfQrvydw5/PotduAg8dNhiRmKlvjnvylwj63Ny1j8+oy5f1WUj4ktwE1L+hV9MTdhGAfGoB+VGlUUmHjviRx5/a9r/WUU3UxRZHvuMRrtPTVmrLhV7sST1aQlL\"}",
    "koreanNfc": "{\"format\":\"birdmap-my-reports\",\"version\":1,\"salt\":\"NzeM3XEOZHdFh+xoU1Mm3Q==\",\"iv\":\"iheCSuyl4KYTEqQC\",\"ciphertext\":\"hTcX2qTPBCqCRbMld/RVwa4ftJinb6gUqveyeIvLZczV8yKZ8ZN+P2rir64urA0jLBr1ly0239j4asV2k4Ji2y9EBv0dCyAasCxzhWsTTTKl+plMqHQYGOFVPCTQEDj3wdmXIOP+3lFuqlzxIIBguy20IHBm0MU51RxWe43nw9HdFH+uYfGTerbqpX/HTk+34+Tn+fBRp4toSb0kBwdDHp/ex0+r7fSmSr0rbpW8/9zp1nuusBEZFHCZvfGqaOSHuHYeIDlQLoS/RtJKCaxBvuPyaHuOuAFYTVOw38VnS14e4OMg1+susHeIKoNxx3uiPRnV+fEJRueRDADqDhLQ2cmkI7EcKkkP6R6qaIW5loNnehPK7IT9Is+WyCZbP+iIMFzi5IBDGnGLvO/X/qrnvGVAYzZG7qR4sHim/cZdWYpub8qk\"}"
  }
};

test('정규화 이전에 만든 기존 암호화 백업도 그대로 열린다', async () => {
  const page = tab(new FakeStorage());
  const korean = '합성 한글 백업 암호 2026';
  assert.deepEqual(await page.decrypt(fileOf(OLD_BACKUPS.fixtures.ascii), 'synthetic old backup 2026'), OLD_BACKUPS.entries);
  assert.deepEqual(await page.decrypt(fileOf(OLD_BACKUPS.fixtures.koreanNfc), korean.normalize('NFC')), OLD_BACKUPS.entries);
  assert.deepEqual(await page.decrypt(fileOf(OLD_BACKUPS.fixtures.koreanNfc), korean.normalize('NFD')), OLD_BACKUPS.entries, 'NFC로 만든 백업을 NFD 입력으로');
  assert.deepEqual(await page.decrypt(fileOf(OLD_BACKUPS.fixtures.koreanNfd), korean.normalize('NFD')), OLD_BACKUPS.entries);
  assert.deepEqual(await page.decrypt(fileOf(OLD_BACKUPS.fixtures.koreanNfd), korean.normalize('NFC')), OLD_BACKUPS.entries, 'NFD로 만든 백업을 NFC 입력으로');
  await assert.rejects(page.decrypt(fileOf(OLD_BACKUPS.fixtures.ascii), 'synthetic old backup 2025'), /Wrong password/);
});

test('취약 암호를 가려낸다', () => {
  const page = tab(new FakeStorage());
  for (const weak of ['aaaaaaaaaaaa', 'abababababab', 'abcdefghijkl', '123456789012', 'password1234', 'qwertyqwerty', '111122223333', 'birdmap12345'])
    assert.equal(page.weakPassword(weak), true, weak);
  for (const strong of ['synthetic old backup 2026', '합성 한글 백업 암호 2026', 'mybirdmapbackup2026', 'g7#Lq9!vR2@x'])
    assert.equal(page.weakPassword(strong), false, strong);
});
