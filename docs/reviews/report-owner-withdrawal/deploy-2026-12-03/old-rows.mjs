// Read-only (SELECT through the d1-rest read guard): hashes the reports/checklists rows received before a time,
// so a deploy can show existing rows are untouched even when new reports arrive meanwhile. Prints counts and hashes only.
// usage: node old-rows.mjs <repo dir> <ISO time, e.g. 2026-12-03T09:30:00Z>
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const [repo, before] = process.argv.slice(2);
if (!repo || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(before || '')) { console.error('usage: <repo dir> <ISO time>'); process.exit(2); }
const { read, PRODUCTION_DB } = await import(pathToFileURL(repo + '/reports-api/tools/d1-rest.mjs'));
const T = { account_id: '1d697c22a32447b386b9fac6a3538597' }, q = (s, ...p) => read(T, PRODUCTION_DB, s, p);
const h = v => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const r = await q('SELECT * FROM reports WHERE received_at < ?1 ORDER BY id', before);
const c = await q('SELECT * FROM checklists WHERE checklist_id IN (SELECT id FROM reports WHERE received_at < ?1) ORDER BY checklist_id', before);
console.log('old reports', r.length, h(r), 'old checklists', c.length, h(c));
const n = await q('SELECT r.status, c.status cs FROM reports r JOIN checklists c ON c.checklist_id=r.id WHERE r.received_at >= ?1', before);
console.log('newer rows', JSON.stringify(n));
