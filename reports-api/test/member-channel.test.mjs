// R14: the member Worker's service-binding channel (submit, owner withdrawal, status) on the canonical path.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { handleRequest } from '../src/public.js';
import { environments, input, post, uuid } from '../local-test/helpers.mjs';
import { canonicalDb, yesterdayKst } from './helpers.mjs';

const KEY = 'k'.repeat(40), REF = 'm'.repeat(43);
const call = (env, path, { method = 'POST', body, key = KEY, ref = REF, origin } = {}) => handleRequest(new Request('https://reports.internal' + path, {
  method, headers: { 'Content-Type': 'application/json', ...(key === null ? {} : { 'X-Birdmap-Member-Key': key }), ...(ref === null ? {} : { 'X-Birdmap-Member-Ref': ref }), ...(origin ? { Origin: origin } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}) }), env);

test('member channel: secret required, no Turnstile or Origin, existing checks kept, owner withdrawal', async t => {
  const db = canonicalDb({ strict: false });
  t.after(() => db.sqlite.close());
  for (const file of ['0009_birding_issues.sql', '0011_birding_issue_updates.sql', '0012_birding_issue_curation.sql', '0013_report_owner_withdrawal.sql'])
    db.sqlite.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  const binding = { ...db, withSession: () => db };
  const { pub } = environments(binding);
  Object.assign(pub, { REPORTS_OWNER_WITHDRAWAL: 'true', REPORTS_PUBLICATION_REQUIRED: 'true' });
  const old = globalThis.fetch;
  globalThis.fetch = async url => { throw Error('no external call expected: ' + url); }; // Turnstile must not be asked
  t.after(() => { globalThis.fetch = old; });
  const code = 'd'.repeat(64);
  const body = { ...input(41, { observedOn: yesterdayKst(), withdrawalCode: code, birdingIssuesConsent: false, reporter: undefined, namePublic: false }) };
  delete body.turnstileToken;

  const err = async (r, status, codeName) => { const j = await r.json(); assert.deepEqual([r.status, j.error?.code], [status, codeName], JSON.stringify(j)); };
  await err(await call(pub, '/reports', { body }), 403, 'MEMBER_CHANNEL_DISABLED');      // not configured: no channel
  pub.MEMBER_SUBMIT_KEY = KEY;
  await err(await call(pub, '/reports', { body, key: 'x'.repeat(40) }), 403, 'MEMBER_CHANNEL_REJECTED');
  await err(await call(pub, '/reports', { body, ref: 'short' }), 400, 'MEMBER_REF_INVALID');
  await err(await call(pub, '/reports/approved', { method: 'GET' }), 404, 'NOT_FOUND'); // reads are not on this channel
  await err(await call(pub, '/reports', { body, key: null, ref: null }), 403, 'ORIGIN_NOT_ALLOWED'); // without the channel: as before
  await err(await call(pub, '/reports', { body: { ...body, request_id: uuid(42), note: '둥지 확인' } }), 400, 'BREEDING_REPORT_NOT_ALLOWED');

  const r = await call(pub, '/reports', { body });
  const receipt = await r.json();
  assert.equal(r.status, 201, JSON.stringify(receipt));
  assert.equal(receipt.id, body.request_id);
  const row = () => db.sqlite.prepare('SELECT status, species, reporter FROM reports WHERE id=?').get(body.request_id);
  assert.equal(row().status, 'pending');
  assert.equal(row().reporter, null);
  assert.equal((await call(pub, '/reports', { body })).status, 201);                     // same request again: same report
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM reports').get().n, 1);
  const st = await call(pub, '/reports/' + body.request_id + '/status', { method: 'GET' });
  assert.equal(st.status, 200);

  await err(await call(pub, '/reports/' + body.request_id + '/withdraw', { body: { withdrawalCode: 'e'.repeat(64) } }), 403, 'REPORT_OWNERSHIP_REQUIRED');
  const w = await call(pub, '/reports/' + body.request_id + '/withdraw', { body: { withdrawalCode: code } });
  assert.equal(w.status, 200, await w.clone().text());
  assert.equal(row().status, 'rejected');
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM report_owner_withdrawals WHERE report_id=?').get(body.request_id).n, 1);

  // the ordinary public form still needs Origin + Turnstile
  const plain = await post(pub, input(43, { observedOn: yesterdayKst() }));
  assert.notEqual(plain.status, 201);
});
