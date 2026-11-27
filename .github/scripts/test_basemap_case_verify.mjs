// basemap_case_verify.mjs must accept exactly the fixed base-map case list and refuse everything that only looks like it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { GROUPS, SUMMARIES, loadCases, checkCaseList, verifyGroup, verifyPartial, checkGroupDir, checkPartialDir, checkAll } from './basemap_case_verify.mjs';

const cases = loadCases(), SHA = 'a'.repeat(40), ENV = { sha: SHA, runId: '7', runAttempt: '1' };
const entry = id => { const p = id.split(':'); return p[0] === 'fault' ? { id, size: p[1], scenario: p.at(-1), ok: true } : { id, size: p[1], scenario: p[0], ok: true }; };
const groupResult = (g, ids = cases.faults.groups[g]) => ({ schema: 'basemap-faults/v1', group: g, sha: SHA, passed: ids.length, failed: 0, results: ids.map(entry) });
const partial = () => ({ results: cases.partialRepair.cases.map(name => ({ name, exceptions: [] })), interruptionResults: cases.partialRepair.interruptions.map(name => ({ name, exceptions: [] })) });
const OUTPUT = ['{"name":"transient_429"}', SUMMARIES[0], SUMMARIES[1], ''].join('\n');
const rejects = (fn, re) => assert.throws(fn, re);

test('the fixed list holds 67 fault cases (15 layout, 33 pc, 3 wide, 16 mobile) in three groups, 19 + 6 partial-repair cases', () => {
  checkCaseList(cases);
  assert.deepEqual(GROUPS.map(g => cases.faults.groups[g].length), [4, 29, 34]);
  // The two 844x390 layouts are different cases.
  assert.ok(cases.faults.all.includes('layout:844x390:mobile-touch') && cases.faults.all.includes('layout:844x390:desktop'));
});

test('complete, passing results are accepted', () => {
  for (const g of GROUPS) assert.equal(verifyGroup(cases, g, groupResult(g), SHA).length, cases.faults.groups[g].length);
  assert.equal(verifyPartial(cases, partial(), OUTPUT).length, 25);
});

test('fault group results that only look complete are refused', () => {
  const g = 'layout-wide-mobile', ids = cases.faults.groups[g], other = cases.faults.groups['pc-other'][0];
  const withResults = results => ({ ...groupResult(g), results, passed: results.length });
  rejects(() => verifyGroup(cases, g, withResults([]), SHA), /0 cases/);                                            // nothing checked
  rejects(() => verifyGroup(cases, g, withResults(ids.slice(1).map(entry)), SHA), /missing/);                     // one missing
  rejects(() => verifyGroup(cases, g, withResults([...ids, ids[3]].map(entry)), SHA), /duplicate/);              // one twice
  rejects(() => verifyGroup(cases, g, withResults([...ids.slice(1), other].map(entry)), SHA), /unexpected/);     // same count, one swapped
  const wrongMode = ids.map(id => id === 'fault:mobile:390x844:mobile:rapid_normal' ? 'fault:mobile:390x844:desktop:rapid_normal' : id);
  rejects(() => verifyGroup(cases, g, withResults(wrongMode.map(entry)), SHA), /unexpected/);                     // wrong screen mode
  const sameLabel = ids.map(id => id === 'layout:844x390:desktop' ? 'layout:844x390:mobile-touch' : id);
  rejects(() => verifyGroup(cases, g, withResults(sameLabel.map(entry)), SHA), /duplicate.*missing/);             // same label, other case
  rejects(() => verifyGroup(cases, g, withResults([...ids, 'fault:pc:1366x768:desktop:new_case'].map(entry)), SHA), /unexpected/);
  rejects(() => verifyGroup(cases, g, { ...groupResult(g), results: { length: ids.length } }, SHA), /not an array/);
  rejects(() => verifyGroup(cases, g, withResults(ids.map((id, i) => i === 5 ? { ...entry(id), ok: false } : entry(id))), SHA), /did not pass/);
  rejects(() => verifyGroup(cases, g, withResults([...ids.map(entry), { harness: 'NO_DEVTOOLS' }]), SHA), /did not pass/);
  rejects(() => verifyGroup(cases, g, withResults(ids.map((id, i) => i === 0 ? { ...entry(id), size: '375x667' } : entry(id))), SHA), /labelled/);
  rejects(() => verifyGroup(cases, g, { ...groupResult(g), failed: 1 }, SHA), /summary/);
  rejects(() => verifyGroup(cases, 'pc-other', groupResult(g), SHA), /belongs to group/);                         // wrong selection
  rejects(() => verifyGroup(cases, 'pc', groupResult('pc-other'), SHA), /unknown group/);
  rejects(() => verifyGroup(cases, g, { ...groupResult(g), sha: 'b'.repeat(40) }, SHA), /commit/);               // other commit
});

test('partial-repair results and summaries are checked case by case', () => {
  const p = partial();
  rejects(() => verifyPartial(cases, { ...p, results: [...p.results, p.results[0]] }, OUTPUT), /duplicate/);      // ran twice
  rejects(() => verifyPartial(cases, { ...p, results: p.results.slice(1) }, OUTPUT), /missing/);
  rejects(() => verifyPartial(cases, { ...p, interruptionResults: [...p.interruptionResults.slice(1), { name: 'G_new', exceptions: [] }] }, OUTPUT), /unexpected/);
  rejects(() => verifyPartial(cases, { ...p, results: { length: 19 } }, OUTPUT), /not arrays/);
  rejects(() => verifyPartial(cases, { ...p, results: p.results.map((r, i) => i ? r : { ...r, exceptions: ['TypeError'] }) }, OUTPUT), /exceptions/);
  rejects(() => verifyPartial(cases, p, OUTPUT + SUMMARIES[0] + '\n'), /printed 2/);                              // summary twice
  rejects(() => verifyPartial(cases, p, OUTPUT.replace(SUMMARIES[1], '')), /printed 0/);                         // summary missing
  rejects(() => verifyPartial(cases, p, OUTPUT.replace(SUMMARIES[0], '{"partialRepairChecks":119,"passed":true}')), /printed 0/);
  rejects(() => verifyPartial(cases, p, undefined), /output missing/);
});

test('artifacts: missing, corrupt, mixed commits and a second partial-repair run are refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'basemap-verify-'));
  try {
    const dirOf = n => join(root, `${n}-diagnostics-${SHA}`);
    const build = () => {
      rmSync(root, { recursive: true, force: true }); mkdirSync(root);
      for (const g of GROUPS) { const d = dirOf('basemap-faults-' + g); mkdirSync(d); writeFileSync(join(d, 'result.json'), JSON.stringify(groupResult(g))); writeFileSync(join(d, 'verified.json'), JSON.stringify(checkGroupDir(cases, g, d, ENV))); }
      const d = dirOf('basemap-partial-repair'); mkdirSync(d); writeFileSync(join(d, 'partial-repair.json'), JSON.stringify(partial())); writeFileSync(join(d, 'output.log'), OUTPUT);
      writeFileSync(join(d, 'verified.json'), JSON.stringify(checkPartialDir(cases, d, ENV)));
    };
    build(); assert.deepEqual(checkAll(cases, root, ENV), { faults: 67, partial: 25 });
    build(); rmSync(dirOf('basemap-faults-pc-other'), { recursive: true }); rejects(() => checkAll(cases, root, ENV), /missing/);
    build(); mkdirSync(join(root, `basemap-faults-pc-other-diagnostics-${'b'.repeat(40)}`)); rejects(() => checkAll(cases, root, ENV), /unexpected/);
    build(); rmSync(join(dirOf('basemap-faults-pc-recovery'), 'result.json')); rejects(() => checkAll(cases, root, ENV), /is missing/);
    build(); writeFileSync(join(dirOf('basemap-faults-pc-recovery'), 'result.json'), '{"results": ['); rejects(() => checkAll(cases, root, ENV), /not valid JSON/);
    build(); writeFileSync(join(dirOf('basemap-partial-repair'), 'partial-repair.json'), ''); rejects(() => checkAll(cases, root, ENV), /not valid JSON/);
    build(); rmSync(join(dirOf('basemap-partial-repair'), 'verified.json')); rejects(() => checkAll(cases, root, ENV), /is missing/);
    build(); { const f = join(dirOf('basemap-faults-pc-other'), 'verified.json'), v = JSON.parse(readFileSync(f, 'utf8')); writeFileSync(f, JSON.stringify({ ...v, sha: 'b'.repeat(40) })); } rejects(() => checkAll(cases, root, ENV), /sha/);
    build(); { const f = join(dirOf('basemap-faults-pc-other'), 'result.json'); writeFileSync(f, JSON.stringify({ ...groupResult('pc-other'), sha: 'b'.repeat(40) })); } rejects(() => checkAll(cases, root, ENV), /commit/);
    build(); { const f = join(dirOf('basemap-partial-repair'), 'verified.json'), v = JSON.parse(readFileSync(f, 'utf8')); writeFileSync(f, JSON.stringify({ ...v, runId: '8' })); } rejects(() => checkAll(cases, root, ENV), /runId/);
    build(); writeFileSync(join(dirOf('basemap-faults-pc-other'), 'partial-repair.json'), '{}'); rejects(() => checkAll(cases, root, ENV), /partial repair ran/);
    build(); rejects(() => checkAll(cases, root, { ...ENV, sha: undefined }), /unknown/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a failing harness piped into tee still fails the CI step', () => {
  // GitHub runs `shell: bash` as bash -eo pipefail; without pipefail the same pipeline would hide the failure.
  const hidden = spawnSync('bash', ['-e', '-c', 'node -e "process.exit(3)" | cat']), caught = spawnSync('bash', ['-eo', 'pipefail', '-c', 'node -e "process.exit(3)" | cat']);
  assert.equal(hidden.status, 0); assert.equal(caught.status, 3);
  const workflow = readFileSync(new URL('../workflows/publication-security-ci.yml', import.meta.url), 'utf8');
  assert.match(workflow, /shell: bash\r?\n\s+run: \|\r?\n\s+mkdir -p \.ci-results\/basemap-partial-repair\r?\n\s+node docs\/basemap-fast-switch\/partial-repair\.mjs [^\n]*\| tee /);
});
