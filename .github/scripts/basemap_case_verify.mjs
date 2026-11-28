// Checks base-map results against the fixed case list (docs/basemap-fast-switch/cases.json), never against itself:
// every case exactly once, every one passed, nothing unexpected, all from this run's commit. Nothing checked = failure.
//   node .github/scripts/basemap_case_verify.mjs group <group> <dir>   one fault group: <dir>/result.json
//   node .github/scripts/basemap_case_verify.mjs partial <dir>         partial repair: <dir>/partial-repair.json, output.log
//   node .github/scripts/basemap_case_verify.mjs outage <dir>          long-outage recovery: <dir>/outage.json
//   node .github/scripts/basemap_case_verify.mjs all <dir>             every downloaded artifact of this run
// group/partial/outage write <dir>/verified.json (commit, run, cases) for the final `all` check.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// The existing totals, stated independently of the list: 15 layout (9 layout + 6 phone toggles), 33 pc, 3 wide,
// 16 mobile fault cases; 19 partial-repair cases and 6 interruptions with 120 and 69 checks; 15 long-outage cases (r3; O13 and O14 added for the Codex PR #114 F1 and mobile reviews).
export const TOTALS = { layout: 15, pc: 33, wide: 3, mobile: 16, faults: 67, partial: 19, interruptions: 6, outage: 15 };
export const SUMMARIES = ['{"partialRepairChecks":120,"passed":true}', '{"interruptionChecks":69,"passed":true}'];
export const GROUPS = ['pc-recovery', 'pc-other', 'layout-wide-mobile'];
export const loadCases = () => JSON.parse(readFileSync(new URL('../../docs/basemap-fast-switch/cases.json', import.meta.url), 'utf8'));

const fail = message => { throw new Error(message); };
const readJson = (file, what) => {
  if (!existsSync(file)) fail(`${what}: ${file} is missing`);
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (error) { fail(`${what}: ${file} is not valid JSON (${error.message})`); }
};
// Exactly the expected ids, each once. Reports duplicates, missing and unexpected ids together.
export function sameCases(what, actual, expected) {
  if (!Array.isArray(actual) || !Array.isArray(expected)) fail(`${what}: not a list`);
  const seen = new Set(), duplicate = [];
  for (const id of actual) { if (typeof id !== 'string' || !id) fail(`${what}: case without an id`); if (seen.has(id)) duplicate.push(id); seen.add(id); }
  const missing = expected.filter(id => !seen.has(id)), unexpected = [...seen].filter(id => !expected.includes(id));
  if (duplicate.length || missing.length || unexpected.length || !actual.length)
    fail(`${what}: ${actual.length} cases; duplicate ${JSON.stringify(duplicate)}, missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(unexpected)}`);
}

export function checkCaseList(cases) {
  const all = cases?.faults?.all, groups = cases?.faults?.groups;
  if (!Array.isArray(all) || all.length !== TOTALS.faults) fail(`case list: ${TOTALS.faults} fault cases expected`);
  sameCases('case list', all, [...new Set(all)]);
  const count = re => all.filter(id => re.test(id)).length;
  const kinds = { layout: count(/^(layout|mobile-toggle):/), pc: count(/^fault:pc:/), wide: count(/^fault:wide:/), mobile: count(/^fault:mobile:/) };
  for (const k of Object.keys(kinds)) if (kinds[k] !== TOTALS[k]) fail(`case list: ${kinds[k]} ${k} cases, ${TOTALS[k]} expected`);
  if (!groups || JSON.stringify(Object.keys(groups)) !== JSON.stringify(GROUPS)) fail(`case list: groups must be ${GROUPS.join(', ')}`);
  sameCases('groups together', GROUPS.flatMap(g => groups[g]), all);
  const pr = cases.partialRepair;
  if (pr?.cases?.length !== TOTALS.partial) fail(`case list: ${TOTALS.partial} partial-repair cases expected`);
  if (pr?.interruptions?.length !== TOTALS.interruptions) fail(`case list: ${TOTALS.interruptions} interruptions expected`);
  sameCases('partial-repair list', pr.cases, [...new Set(pr.cases)]);
  sameCases('interruption list', pr.interruptions, [...new Set(pr.interruptions)]);
  const out = cases.outage?.cases;
  if (!Array.isArray(out) || out.length !== TOTALS.outage || !out.every(id => /^outage:\d+x\d+:O\d+_[a-z_]+$/.test(id))) fail(`case list: ${TOTALS.outage} outage cases expected`);
  sameCases('outage list', out, [...new Set(out)]);
}

// outage.json of outage-origin.mjs: every listed case once, each passed, from this commit, the summary consistent.
export function verifyOutage(cases, result, sha) {
  checkCaseList(cases);
  if (!result || typeof result !== 'object' || !Array.isArray(result.results)) fail('outage: results is not an array');
  if (result.schema !== 'basemap-outage/v1') fail(`outage: schema ${JSON.stringify(result.schema)}`);
  if (sha !== undefined && result.sha !== sha) fail(`outage: result from commit ${result.sha}, not ${sha}`);
  const bad = result.results.filter(r => !r || typeof r !== 'object' || r.ok !== true || 'harness' in r || r.checks?.ok !== true || !Array.isArray(r.exceptions) || r.exceptions.length);
  if (bad.length) fail(`outage: ${bad.length} case(s) did not pass: ${JSON.stringify(bad.map(r => r?.id ?? r?.harness ?? r)).slice(0, 400)}`);
  if (result.failed !== 0 || result.passed !== result.results.length) fail(`outage: summary says ${result.passed} passed, ${result.failed} failed`);
  sameCases('outage', result.results.map(r => r.id), cases.outage.cases);
  return result.results.map(r => r.id);
}

// One fault group's result.json: a real results array, each case passed and labelled consistently with its id.
export function verifyGroup(cases, group, result, sha) {
  checkCaseList(cases);
  if (!GROUPS.includes(group)) fail(`unknown group ${JSON.stringify(group)}`);
  if (!result || typeof result !== 'object' || !Array.isArray(result.results)) fail(`${group}: results is not an array`);
  if (result.group !== group) fail(`${group}: result belongs to group ${JSON.stringify(result.group)}`);
  if (sha !== undefined && result.sha !== sha) fail(`${group}: result from commit ${result.sha}, not ${sha}`);
  const bad = result.results.filter(r => !r || typeof r !== 'object' || r.ok !== true || 'harness' in r);
  if (bad.length) fail(`${group}: ${bad.length} case(s) did not pass: ${JSON.stringify(bad.map(r => r?.id ?? r?.harness ?? r)).slice(0, 400)}`);
  for (const r of result.results) {
    const parts = String(r.id).split(':');
    const consistent = parts[0] === 'fault' ? parts[1] === r.size && parts.at(-1) === r.scenario : parts[0] === r.scenario && parts[1] === r.size;
    if (!consistent) fail(`${group}: case ${r.id} is labelled ${r.size}/${r.scenario}`);
  }
  if (result.failed !== 0 || result.passed !== result.results.length) fail(`${group}: summary says ${result.passed} passed, ${result.failed} failed`);
  sameCases(group, result.results.map(r => r.id), cases.faults.groups[group]);
  return result.results.map(r => r.id);
}

// partial-repair.json plus its console output: every case and interruption once, each summary printed exactly once.
export function verifyPartial(cases, partial, output) {
  checkCaseList(cases);
  if (!partial || !Array.isArray(partial.results) || !Array.isArray(partial.interruptionResults)) fail('partial repair: results are not arrays');
  for (const r of [...partial.results, ...partial.interruptionResults]) if (!Array.isArray(r?.exceptions) || r.exceptions.length) fail(`partial repair: ${r?.name} has page exceptions`);
  sameCases('partial-repair cases', partial.results.map(r => r?.name), cases.partialRepair.cases);
  sameCases('interruptions', partial.interruptionResults.map(r => r?.name), cases.partialRepair.interruptions);
  if (typeof output !== 'string') fail('partial repair: output missing');
  const lines = output.split(/\r?\n/);
  for (const [key, line] of [['partialRepairChecks', SUMMARIES[0]], ['interruptionChecks', SUMMARIES[1]]]) {
    const mentions = lines.filter(l => l.includes(`"${key}"`)).length, exact = lines.filter(l => l === line).length;
    if (mentions !== 1 || exact !== 1) fail(`partial repair: ${line} printed ${exact} time(s), ${mentions} summary line(s) for ${key}`);
  }
  return [...cases.partialRepair.cases, ...cases.partialRepair.interruptions];
}

const run = () => ({ sha: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT });
export function checkGroupDir(cases, group, dir, env = run()) {
  const ids = verifyGroup(cases, group, readJson(join(dir, 'result.json'), group), env.sha);
  if (existsSync(join(dir, 'partial-repair.json'))) fail(`${group}: partial repair ran in this job too`);
  return { kind: 'faults', group, ...env, cases: ids };
}
export function checkPartialDir(cases, dir, env = run()) {
  const out = join(dir, 'output.log');
  const ids = verifyPartial(cases, readJson(join(dir, 'partial-repair.json'), 'partial repair'), existsSync(out) ? readFileSync(out, 'utf8') : undefined);
  return { kind: 'partial-repair', ...env, cases: ids };
}

export function checkOutageDir(cases, dir, env = run()) {
  const ids = verifyOutage(cases, readJson(join(dir, 'outage.json'), 'outage'), env.sha);
  return { kind: 'outage', ...env, cases: ids };
}

// Every artifact of this run: the three groups, partial repair and the outage cases, each verified in its job and again here from the raw
// results, all from the same commit and run, together exactly the fixed list.
export function checkAll(cases, dir, env = run()) {
  if (!env.sha || !env.runId) fail('commit and run unknown');
  const name = n => `${n}-diagnostics-${env.sha}`, expected = [...GROUPS.map(g => name('basemap-faults-' + g)), name('basemap-partial-repair'), name('basemap-outage')];
  const present = existsSync(dir) ? readdirSync(dir) : [];
  const missing = expected.filter(n => !present.includes(n)), unexpected = present.filter(n => n.startsWith('basemap-') && !expected.includes(n));
  if (missing.length || unexpected.length) fail(`artifacts: missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(unexpected)}`);
  const ids = [], same = (what, v) => { for (const k of ['sha', 'runId']) if (v?.[k] !== env[k]) fail(`${what}: ${k} ${v?.[k]} is not this run's ${env[k]}`); };
  for (const g of GROUPS) {
    const d = join(dir, name('basemap-faults-' + g)), stamp = readJson(join(d, 'verified.json'), g + ' verification');
    same(g, stamp);
    const again = checkGroupDir(cases, g, d, env);
    sameCases(g + ' verification', stamp.cases, again.cases);
    ids.push(...again.cases);
  }
  sameCases('all fault groups', ids, cases.faults.all);
  const d = join(dir, name('basemap-partial-repair')), stamp = readJson(join(d, 'verified.json'), 'partial-repair verification');
  same('partial repair', stamp);
  const again = checkPartialDir(cases, d, env);
  sameCases('partial-repair verification', stamp.cases, again.cases);
  const o = join(dir, name('basemap-outage')), outStamp = readJson(join(o, 'verified.json'), 'outage verification');
  same('outage', outStamp);
  const outAgain = checkOutageDir(cases, o, env);
  sameCases('outage verification', outStamp.cases, outAgain.cases);
  return { faults: ids.length, partial: again.cases.length, outage: outAgain.cases.length };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, a, b] = process.argv.slice(2), cases = loadCases();
  try {
    if (process.env.GITHUB_ACTIONS === 'true' && !process.env.GITHUB_SHA) fail('GITHUB_SHA missing');
    if (mode === 'group') { const v = checkGroupDir(cases, a, b); writeFileSync(join(b, 'verified.json'), JSON.stringify(v, null, 2) + '\n'); console.log(`${a}: ${v.cases.length} cases, each once, all passed`); }
    else if (mode === 'partial') { const v = checkPartialDir(cases, a); writeFileSync(join(a, 'verified.json'), JSON.stringify(v, null, 2) + '\n'); console.log(`partial repair: ${v.cases.length} cases and interruptions, 120 and 69 checks, each once`); }
    else if (mode === 'outage') { const v = checkOutageDir(cases, a); writeFileSync(join(a, 'verified.json'), JSON.stringify(v, null, 2) + '\n'); console.log(`outage: ${v.cases.length} cases, each once, all passed`); }
    else if (mode === 'all') { const v = checkAll(cases, a); console.log(`all base-map jobs: ${v.faults} fault cases, ${v.partial} partial-repair cases and ${v.outage} outage cases, each exactly once, commit ${process.env.GITHUB_SHA}`); }
    else fail('usage: group <group> <dir> | partial <dir> | outage <dir> | all <dir>');
  } catch (error) { console.error('BASEMAP CASES: ' + error.message); process.exitCode = 1; }
}
