// Native D1 (Miniflare/workerd) check of the birding-issue SQL added for PR #117 (0012, corrections,
// discovery, run history). Synthetic data only, local D1, no network (the iNaturalist fetch is stubbed).
// Usage: node docs/reviews/birding-issues-cumulative/native-d1.mjs <miniflare node_modules dir> [output.json]
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [toolchain, output] = process.argv.slice(2);
const api = resolve('reports-api');
const load = path => import(pathToFileURL(join(api, path)).href);
const { splitDDL } = await load('local-test/helpers.mjs');
const { publishBirdingIssues, birdingIssueStatement, birdingIssuePayload } = await load('src/birding-issues.js');
const { storeIssueSource, withdrawIssueSource } = await load('src/birding-issue-sources.js');
const { discoverBirdingIssues } = await load('src/birding-issue-discovery.js');
const { kstDateString } = await load('src/shared.js');
const { Miniflare, convertV4MiniflareOptions } = createRequire(import.meta.url)(join(resolve(toolchain), 'miniflare'));
const mf = new Miniflare(convertV4MiniflareOptions({ name: 'birding-issues-native', modules: true,
  script: 'export default {fetch(){return new Response("local-only")}}', compatibilityDate: '2026-09-24',
  d1Databases: { REPORTS_DB: 'birding-issues-native-only' }, d1Persist: false, host: '127.0.0.1', port: 0, cf: false }));
const out = { checks: [] };
const check = (name, ok, detail) => out.checks.push({ name, pass: !!ok, ...(detail === undefined ? {} : { detail }) });
const day = (base, offset) => new Date(Date.parse(base + 'T00:00:00Z') + offset * 86400000).toISOString().slice(0, 10);
try {
  const db = await mf.getD1Database('REPORTS_DB');
  const apply = async file => db.batch(splitDDL(readFileSync(file, 'utf8')).map(sql => db.prepare(sql)));
  for (const file of ['schema.sql', '../docs/long-term-db-phase2a/migrations/0001_core.sql',
    '../docs/long-term-db-phase2d1/migrations/0003_captcha_redemptions.sql', 'migrations/0009_birding_issues.sql',
    'migrations/0011_birding_issue_updates.sql', 'migrations/0012_birding_issue_curation.sql']) await apply(join(api, file));
  const n = async sql => (await db.prepare(sql).first()).n;
  const authority = async () => {
    const row = await db.prepare('SELECT epoch, revision FROM public_publication_state WHERE id=1').first();
    return { epoch: row.epoch, revision: String(row.revision) };
  };
  const cards = async date => birdingIssuePayload(await birdingIssueStatement(db, date).all(), date);
  const today = kstDateString(), now = new Date(), actor = 'curator@example.test';
  const lead = (extra = {}) => ({ region: 'capital', species: '노랑지빠귀', identification: 'tentative', source: 'nie',
    sourceUrl: 'https://www.nie.re.kr/fixture/native-a', observedOn: today, sourceVerified: true, nonBreeding: true,
    nonSensitive: true, protectedSpeciesExcluded: true, ...extra });
  const inat = (id, grade, name) => ({ id, observed_on: today, quality_grade: grade, license_code: 'cc-by', captive: false,
    obscured: false, geoprivacy: null, taxon_geoprivacy: 'open', place_ids: [6891, 10996], description: null,
    created_at: now.toISOString(), updated_at: now.toISOString(),
    taxon: { id: 800000 + id, name, rank: 'species', preferred_common_name: 'Synthetic', threatened: false } });
  let results = [inat(1, 'needs_id', 'Turdus naumanni'), inat(2, 'research', 'Orthornis novus')];
  const fetcher = async () => new Response(JSON.stringify({ total_results: results.length, results }), { status: 200 });

  const a = crypto.randomUUID(), b = crypto.randomUUID();
  await storeIssueSource(db, a, lead(), actor, now);
  const discovered = await discoverBirdingIssues(db, today, { enabled: true, fetcher });
  check('외부 발굴 INSERT…SELECT…ON CONFLICT DO NOTHING 저장', discovered.status === 'ok' && discovered.stored === 2, discovered);
  const again = await discoverBirdingIssues(db, today, { enabled: true, fetcher });
  check('같은 버전 재발굴은 중복 행 없음', again.stored === 0 && await n("SELECT COUNT(*) n FROM birding_issue_sources WHERE source='inaturalist'") === 2, again);

  const first = await authority();
  const settled = await Promise.allSettled([publishBirdingIssues(db, today, first, crypto.randomUUID(), { sourceResults: [discovered] }),
    publishBirdingIssues(db, today, first, crypto.randomUUID(), { sourceResults: [discovered] })]);
  check('동시 발행 2회: 성공 이력 1건', await n("SELECT COUNT(*) n FROM birding_issue_runs WHERE status='success'") === 1,
    settled.map(item => item.status));
  check('원장 3행(json_each 경로 인자 포함 후보 검사)', await n('SELECT COUNT(*) n FROM birding_issue_entries') === 3);
  const day0 = await cards(today);
  check('광역권 카드 2개, 원문 주소 비노출', day0.length === 2 && !/inaturalist\.org|nie\.re\.kr/.test(JSON.stringify(day0)),
    day0.map(card => card.area));

  // Withdraw A, register its correction B; the next day B takes over A's slot (UPDATE … FROM json_each).
  await withdrawIssueSource(db, a, now);
  await storeIssueSource(db, b, lead({ identification: 'confirmed', correctsId: a, sourceUrl: 'https://www.nie.re.kr/fixture/native-b' }), actor, now);
  results = [inat(1, 'research', 'Turdus naumanni'), inat(2, 'research', 'Orthornis novus')];
  const fixed = await discoverBirdingIssues(db, day(today, 1), { enabled: true, fetcher });
  check('외부 동정 변경은 정정 버전 1건(이전 버전 철회)', fixed.corrected === 1 &&
    await n("SELECT COUNT(*) n FROM birding_issue_sources WHERE external_id='inaturalist:1' AND withdrawn_at IS NOT NULL") === 1, fixed);
  await publishBirdingIssues(db, day(today, 1), await authority(), crypto.randomUUID(), { sourceResults: [fixed] });
  const run = await db.prepare("SELECT * FROM birding_issue_runs WHERE run_day=? AND status='success'").bind(day(today, 1)).first();
  check('정정 2건이 기존 자리를 이어받음(원장 행 수 불변)', run.corrected_count === 2 &&
    await n('SELECT COUNT(*) n FROM birding_issue_entries') === 3 && await n('SELECT COUNT(*) n FROM birding_issue_entry_changes') === 2,
    { corrected: run.corrected_count, duplicates: run.duplicate_count });
  const day1 = (await cards(day(today, 1))).flatMap(card => card.sightings.map(s => [card.area, s.species, s.observations[0].identification]));
  check('정정본만 표시(추정 → 확정·커뮤니티 동정 확인)', JSON.stringify(day1.sort()) === JSON.stringify([
    ['경상권', 'Orthornis novus', 'community'], ['경상권', '노랑지빠귀', 'community'], ['수도권', '노랑지빠귀', 'confirmed']].sort()), day1);
  check('실행 이력 JSON 열', JSON.parse(run.source_results).some(item => item.source === 'inaturalist' && item.corrected === 1));

  // Manual rollback SQL then re-apply on native D1.
  const columns = async table => (await db.prepare(`PRAGMA table_info(${table})`).all()).results.map(c => c.name).join(',');
  await apply(join(api, 'migrations-rollback/0012_birding_issue_curation.down.sql'));
  check('롤백 SQL 뒤 0011 열 구성', !(await columns('birding_issue_sources')).includes('corrects_id') &&
    !(await columns('birding_issue_entries')).includes('issue_kind') && await n('SELECT COUNT(*) n FROM birding_issue_entries') === 3);
  await apply(join(api, 'migrations/0012_birding_issue_curation.sql'));
  check('롤백 후 0012 재적용', (await columns('birding_issue_runs')).includes('source_results'));
} catch (error) {
  check('예외 없음', false, String(error?.stack || error));
} finally { await mf.dispose(); }
out.pass = out.checks.every(item => item.pass);
console.log(JSON.stringify(out, null, 1));
if (output) writeFileSync(output, JSON.stringify(out, null, 1));
assert.ok(out.pass);
