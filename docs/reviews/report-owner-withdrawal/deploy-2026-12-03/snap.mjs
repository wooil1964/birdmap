// Read-only production snapshot for the PR #119 rollout (D1 SELECTs through the d1-rest read guard + public GETs).
// Usage: node snap.mjs <repo dir> <out.json> [baseline.json]
// Prints counts, hashes and public card summaries only: no reporter names, notes, IDs or coordinates.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [repo, out, basePath] = process.argv.slice(2);
const { read, stats, PRODUCTION_DB } = await import(pathToFileURL(repo + '/reports-api/tools/d1-rest.mjs'));
const T = { account_id: '1d697c22a32447b386b9fac6a3538597' };
const q = sql => read(T, PRODUCTION_DB, sql);
const h = v => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const NEW = ['report_owner_proofs', 'report_owner_withdrawals', 'report_owner_restorations'];

const objs = await q("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name NOT IN ('_cf_KV','d1_migrations') ORDER BY type,name");
const ours = objs.filter(o => NEW.includes(o.tbl_name) || NEW.includes(o.name) || /^report_owner_/.test(o.name));
const existing = objs.filter(o => !ours.includes(o));
const byStatus = async t => Object.fromEntries((await q(`SELECT status,COUNT(*) n FROM ${t} GROUP BY status ORDER BY status`)).map(r => [r.status, r.n]));
const count = async t => (await q(`SELECT COUNT(*) n FROM ${t}`))[0].n;
const d1 = {
  existingObjects: existing.length, existingSchemaHash: h(existing),
  withdrawalObjects: ours.map(o => o.type + ':' + o.name).sort(),
  withdrawalRows: Object.fromEntries(await Promise.all(ours.filter(o => o.type === 'table').map(async o => [o.name, await count(o.name)]))),
  reports: await byStatus('reports'), checklists: await byStatus('checklists'),
  rows: Object.fromEntries(await Promise.all(['reports', 'checklists', 'sightings', 'raw_submissions', 'reviews', 'audit_log', 'birding_issue_entries', 'birding_issue_runs', 'taxa']
    .map(async t => [t, await count(t)]))),
  // Content fingerprints (hashes only): any edit to an existing report/checklist/ledger row changes them.
  reportsHash: h(await q('SELECT * FROM reports ORDER BY id')),
  checklistsHash: h(await q('SELECT * FROM checklists ORDER BY checklist_id')),
  issuesHash: h(await q('SELECT * FROM birding_issue_entries ORDER BY 1')),
  fkViolations: (await q('PRAGMA foreign_key_check')).length,
};

const B = 'https://birdmap-reports.wooil-birdmap.workers.dev', H = { Origin: 'https://wooil1964.github.io' };
const nonce = () => randomBytes(16).toString('hex');
const get = async p => { const r = await fetch(B + p, { headers: H, cache: 'no-store' }); return { status: r.status, body: await r.json().catch(() => null) }; };
const head = await get('/reports/public-state?nonce=' + nonce()), a = head.body?.publication;
const qs = p => `${p}${p.includes('?') ? '&' : '?'}contract=publication-v1&nonce=${nonce()}&expectedEpoch=${a?.epoch}&expectedRevision=${a?.revision}`;
const [approved, pending, recent, caps] = await Promise.all([get(qs('/reports/approved')), get(qs('/reports/pending')), get(qs('/reports/recent-sites?birdingIssues=1')), get('/reports/capabilities')]);
const spots = approved.body?.spots || [], cards = recent.body?.birdingIssues || [];
const api = {
  status: { head: head.status, approved: approved.status, pending: pending.status, recent: recent.status, caps: caps.status },
  publication: a && { revision: a.revision, projection: a.projection },
  spots: spots.length, locationHidden: spots.filter(s => s.locationHidden).length, pendingSpots: (pending.body?.spots || []).length,
  coordHash: h([...spots, ...(pending.body?.spots || [])].map(s => [s.id, s.lat, s.lon, !!s.locationHidden, !!s.approximate])),
  approvedHash: h(spots), recentSites: (recent.body?.sites || recent.body?.spots || []).length,
  cards: cards.length, cardsHash: h(cards), cardSummary: cards.map(c => [c.siteName || c.site?.name || c.siteId, c.kinds, (c.species || []).map(s => s.name || s.koreanName || s).join('/')]),
  ownerWithdrawal: caps.body?.quickReport?.ownerWithdrawal ?? null, capsKeys: Object.keys(caps.body?.quickReport || {}).sort(),
};
const snap = { at: new Date().toISOString(), d1, api, d1Reads: stats.reads, rowsWrittenByReads: stats.rowsWrittenByReads };
writeFileSync(out, JSON.stringify(snap, null, 1));
console.log(JSON.stringify(snap, null, 1));
if (basePath) {
  const b = JSON.parse(readFileSync(basePath, 'utf8')), diffs = [];
  const cmp = (k, x, y) => { if (JSON.stringify(x) !== JSON.stringify(y)) diffs.push(`${k}: ${JSON.stringify(x)} -> ${JSON.stringify(y)}`); };
  for (const k of Object.keys(d1)) cmp('d1.' + k, b.d1[k], d1[k]);
  for (const k of Object.keys(api)) cmp('api.' + k, b.api[k], api[k]);
  console.log(diffs.length ? 'DIFFS\n  ' + diffs.join('\n  ') : 'NO DIFFS');
}
