import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spokeModel } from './helpers/layout-fixtures.mjs';

// Case ids (b1..b4) lead every title so the suite prints them first. (tests/benchmark.test.mjs has its own b-ids.)
// The layout benchmark (tests/bench/layout.bench.mjs) holds the CPU and work budgets that tests/layout.test.mjs used to assert.
const BENCH = fileURLToPath(new URL('./bench/layout.bench.mjs', import.meta.url));
const BUDGETS = fileURLToPath(new URL('./bench/layout-budgets.json', import.meta.url));
const LAYOUT_TEST = fileURLToPath(new URL('./layout.test.mjs', import.meta.url));
const { measureGroupedStates } = await import(BENCH);
const { viewProjection, folderGroups, layoutGroupState } = await import('../scripts/layout.mjs');

const tmp = mkdtempSync(join(tmpdir(), 'archmap-bench-'));
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));
const run = (...args) => spawnSync(process.execPath, [BENCH, ...args], { encoding: 'utf8' });

test('b1 the benchmark module measures the spoke fixture: its passes, routings, searches and repairs equal the layout stats of the same run, and measuring changes nothing in the output', async () => {
  const { row, states } = await measureGroupedStates('spoke');
  const m = spokeModel();
  const sub = viewProjection(m, m.views[0]);
  const g = folderGroups(sub.nodes);
  const sum = { passes: 0, routes: 0, searched: 0, repairs: 0 };
  let n = 0;
  for (const id of [null, ...g.list.map((x) => x.id)]) {
    const stats = {};
    await layoutGroupState(sub, g, id, { stats });
    for (const k of Object.keys(sum)) sum[k] += stats[k];
    // the measured state is the one drawn without any stats record, on groups of its own
    const plain = await layoutGroupState(sub, folderGroups(sub.nodes), id);
    assert.equal(JSON.stringify(states[id ?? '']), JSON.stringify(plain), `${id ?? 'overview'}: measuring changed the output`);
    n++;
  }
  assert.ok(n > 2 && row.states === n, `the overview and each open group are measured (${row.states} of ${n})`);
  assert.ok(sum.passes >= n && sum.routes > 0 && sum.searched > 0, `the spoke fixture does work (${JSON.stringify(sum)})`);
  for (const k of Object.keys(sum)) assert.equal(row[k], sum[k], `${k}: the benchmark measured ${row[k]}, the layout's stats record ${sum[k]}`);
  assert.ok(Number.isFinite(row.cpuMs) && row.cpuMs >= 0, 'the CPU time is recorded');
});

test('b2 node tests/bench/layout.bench.mjs --assert exits 1 with a named line when a budget in a temporary budgets file is lowered below the measure, and 0 when it holds', () => {
  const measured = run('--only', 'spoke', '--json');
  assert.equal(measured.status, 0, measured.stderr);
  const repairs = JSON.parse(measured.stdout).targets.spoke.repairs;
  assert.ok(Number.isInteger(repairs) && repairs >= 0, `the spoke fixture's repairs are measured (${repairs})`);
  const budgets = JSON.parse(readFileSync(BUDGETS, 'utf8'));
  assert.ok('SPOKE_REPAIRS_MAX' in budgets && 'HUB_ROUTE_BUDGET' in budgets, 'the committed budgets name the layout budgets');
  const at = (value) => { const f = join(tmp, `budgets-${value}.json`); writeFileSync(f, JSON.stringify({ ...budgets, SPOKE_REPAIRS_MAX: value })); return f; };
  const over = run('--only', 'spoke', '--assert', '--budgets', at(repairs - 1));
  assert.equal(over.status, 1, `over budget exits 1 (${over.stderr})`);
  assert.match(over.stderr, new RegExp(`SPOKE_REPAIRS_MAX: measured ${repairs}, over the budget of ${repairs - 1}`), 'the exceeded budget is named');
  assert.doesNotMatch(over.stderr, /HUB_/, 'only the exceeded budget is named (the budgets of targets not run are skipped)');
  const held = run('--only', 'spoke', '--assert', '--budgets', at(repairs));
  assert.equal(held.status, 0, held.stderr);
  assert.equal(held.stderr, '', 'nothing is reported when every budget holds');
  assert.equal(run('--bogus').status, 2, 'an unknown argument is a usage error');
});

test('b3 tests/layout.test.mjs no longer holds cpuBound, CPU_BUDGETS_ASSERTED, process.cpuUsage or any HUB_*_BUDGET, HUB_SEARCH_MAX or SPOKE_REPAIRS_MAX bound', () => {
  const src = readFileSync(LAYOUT_TEST, 'utf8');
  for (const word of ['cpuBound', 'CPU_BUDGETS_ASSERTED', 'process.cpuUsage', 'HUB_SEARCH_MAX', 'SPOKE_REPAIRS_MAX']) assert.ok(!src.includes(word), `layout.test.mjs still holds ${word}`);
  assert.equal(/HUB_\w*BUDGET/.test(src), false, 'layout.test.mjs still holds a HUB_*_BUDGET bound');
  for (const word of ['STATE_PASSES_MAX', 'HUB_CAP_CPU_MAX_MS', 'HUB_CAP_ALL_CPU_MAX_MS', 'L31_PROBE_MAX']) assert.ok(!src.includes(word), `layout.test.mjs still holds ${word}`);
  // and the budgets are in the benchmark's file instead
  const budgets = JSON.parse(readFileSync(BUDGETS, 'utf8'));
  for (const k of ['HUB_PASS_BUDGET', 'HUB_ROUTE_BUDGET', 'STATE_PASSES_MAX', 'HUB_SEARCH_MAX', 'SPOKE_REPAIRS_MAX', 'HUB_CAP_CPU_MAX_MS', 'HUB_CAP_ALL_CPU_MAX_MS', 'L31_PROBE_MAX']) assert.ok(Number.isFinite(budgets[k]), `${k} is missing from layout-budgets.json`);
});

// P22-R6: the CPU time differs from run to run, so it is printed only when asked for.
test('b4 two default runs of the benchmark print identical text, the work counts without a CPU time; --cpu adds the CPU block and --json carries it', () => {
  const only = ['--only', 'spoke,er-hub'];
  const first = run(...only), second = run(...only);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.stdout, first.stdout, 'two default runs print different text');
  assert.match(first.stdout, /^target +passes +routes/, 'the work counts are printed');
  assert.match(first.stdout, /^spoke +\d+ +\d+/m, 'a row per target');
  assert.doesNotMatch(first.stdout, /cpu| ms$/im, 'no CPU time is printed by default');
  const timed = run(...only, '--cpu');
  assert.equal(timed.status, 0, timed.stderr);
  assert.ok(timed.stdout.startsWith(first.stdout.trimEnd()), '--cpu prints the same counts first');
  assert.match(timed.stdout, /^cpu time .*\nspoke +\d+ ms\ner-hub +\d+ ms$/m, '--cpu adds the CPU time of each target');
  const { targets } = JSON.parse(run(...only, '--json').stdout);
  for (const name of ['spoke', 'er-hub']) assert.ok(Number.isFinite(targets[name].cpuMs), `--json carries the CPU time of ${name}`);
});
