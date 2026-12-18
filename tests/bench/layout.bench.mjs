// Layout benchmark: the work counts and CPU time of laying out the grouped fixtures and the ER fixtures of
// tests/helpers/layout-fixtures.mjs. CPU time and work counts depend on the machine and on the layout's tuning, so they are not bounds
// of the test gate (tests/layout.test.mjs holds behaviour only); they are measured here and compared against tests/bench/layout-budgets.json.
//
//   node tests/bench/layout.bench.mjs                      the table of every target's work counts (the same text on every run)
//   node tests/bench/layout.bench.mjs --cpu                the table, then the CPU time of every target (differs from run to run)
//   node tests/bench/layout.bench.mjs --json               the work counts and the CPU time as one JSON object
//   node tests/bench/layout.bench.mjs --assert             exit 1, naming each budget exceeded, when a measure is over its budget
//   --budgets <file>   budgets to compare against (default: layout-budgets.json beside this file)
//   --only <a,b,..>    run only the named targets (budgets of targets not run are skipped)
//
// The file does not match the default patterns of `node --test`, so no test run executes it. Zero dependencies.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GROUPED_FIXTURES, erClusters, erHub, erChain } from '../helpers/layout-fixtures.mjs';

const layout = await import('../../scripts/layout.mjs');
const { viewProjection, folderGroups, layoutGroupState, layoutModel } = layout;

export const BUDGETS_PATH = fileURLToPath(new URL('./layout-budgets.json', import.meta.url));

const cpuMsSince = (c0) => { const u = process.cpuUsage(c0); return (u.user + u.system) / 1000; };
const sub1 = (m) => viewProjection(m, m.views[0]);

// The grouped fixture's states (the overview, then each open group) laid out with a stats record each, on one group object, as the
// layout's own callers do. Returns the row and the state drawn for each id (null: the overview).
export async function measureGroupedStates(fixture) {
  const c0 = process.cpuUsage();
  const m = GROUPED_FIXTURES[fixture]();
  const sub = sub1(m);
  const g = folderGroups(sub.nodes);
  const row = { passes: 0, routes: 0, searched: 0, repairs: 0, maxStatePasses: 0, states: 0 };
  const states = {};
  for (const id of [null, ...g.list.map((x) => x.id)]) {
    const stats = {};
    states[id ?? ''] = await layoutGroupState(sub, g, id, { stats });
    row.passes += stats.passes;
    row.routes += stats.routes;
    row.searched += stats.searched;
    row.repairs += stats.repairs;
    row.maxStatePasses = Math.max(row.maxStatePasses, stats.passes);
    row.states++;
  }
  row.cpuMs = cpuMsSince(c0);
  return { row, states };
}

const measureGrouped = async (fixture) => (await measureGroupedStates(fixture)).row;

const measureEr = (build) => async () => {
  const c0 = process.cpuUsage();
  const stats = {};
  await layoutModel(build(), { stats });
  return { erPasses: stats.erPasses, cpuMs: cpuMsSince(c0) };
};

// the growth-cap checks: the layouts of open states at several caps, tightest first (its rungs are the looser caps' runs)
const HUB_CAP_STATES = ['grp:zb-web:src/core', 'grp:zb-web:src/administration'];
const HUB_CAP_ALL_CAPS = [0.5, 0.35, 0.3, 0.25];
const measureCaps = (caps, pick) => async () => {
  const c0 = process.cpuUsage();
  const m = GROUPED_FIXTURES.hub();
  const sub = sub1(m);
  const g = folderGroups(sub.nodes);
  const ids = pick(g.list.map((x) => x.id));
  let layouts = 0;
  for (const growth of [...caps].reverse()) for (const id of ids) { await layoutGroupState(sub, g, id, { growth }); layouts++; }
  return { layouts, cpuMs: cpuMsSince(c0) };
};

// the scan for a pruned-and-kept state: groups smallest first, at slack 3 then 1, stopping at the first (the layout's own stats record)
const keptOverLegacy = (stats) => (stats.prunes ?? []).some((p) => p.legacy > p.beat + p.slack && p.crowd <= p.beat + p.slack);
const measureScan = async () => {
  const c0 = process.cpuUsage();
  const m = GROUPED_FIXTURES.hub();
  const sub = sub1(m);
  const g = folderGroups(sub.nodes);
  const order = [...g.list].sort((a, b) => a.nodes.length - b.nodes.length);
  let probes = 0;
  scan: for (const { id } of order) {
    probes++;
    for (const slack of [3, 1]) {
      const probe = { slack };
      await layoutGroupState(sub, g, id, { growth: 0.25, stats: probe });
      if (keptOverLegacy(probe)) break scan;
    }
  }
  return { probes, cpuMs: cpuMsSince(c0) };
};

// Every target, in table order: name -> async () => row.
export const TARGETS = {
  ...Object.fromEntries(Object.keys(GROUPED_FIXTURES).map((f) => [f, () => measureGrouped(f)])),
  'er-clusters': measureEr(erClusters),
  'er-hub': measureEr(erHub),
  'er-chain-12': measureEr(() => erChain(12)),
  'er-chain-40': measureEr(() => erChain(40)),
  'er-chain-100': measureEr(() => erChain(100)),
  'hub-caps': measureCaps([0.5, 0.35, 0.3, 0.29, 0.25], () => HUB_CAP_STATES),
  'hub-caps-all-b': measureCaps(HUB_CAP_ALL_CAPS.slice(0, 2), (ids) => ids),
  'hub-caps-all-d': measureCaps(HUB_CAP_ALL_CAPS.slice(1), (ids) => ids.filter((_, i) => i % 2 === 0)),
  'hub-caps-all-e': measureCaps(HUB_CAP_ALL_CAPS.slice(1), (ids) => ids.filter((_, i) => i % 2 === 1)),
  'l31-scan': measureScan,
};

// The budgets: name -> the measure it bounds, taken from the rows of the targets run (undefined: its target was not run).
export const BUDGET_MEASURES = {
  HUB_PASS_BUDGET: (r) => r.hub?.passes, // pack-and-route passes over the hub fixture's states
  HUB_ROUTE_BUDGET: (r) => r.hub?.routes, // routings over the hub fixture's states
  STATE_PASSES_MAX: (r) => r.hub?.maxStatePasses, // the most passes one hub state took
  HUB_SEARCH_MAX: (r) => r.hub?.searched, // states settled by the router's searches over the hub fixture's states
  SPOKE_REPAIRS_MAX: (r) => r.spoke?.repairs, // lines the track repair re-routed over the spoke fixture's states
  HUB_CAP_CPU_MAX_MS: (r) => r['hub-caps']?.cpuMs, // the growth-cap check of two heavy open states, five caps
  HUB_CAP_ALL_CPU_MAX_MS: (r) => { // the all-states growth-cap checks: the slowest of the three
    const v = ['hub-caps-all-b', 'hub-caps-all-d', 'hub-caps-all-e'].map((k) => r[k]?.cpuMs).filter((x) => x !== undefined);
    return v.length ? Math.max(...v) : undefined;
  },
  L31_PROBE_MAX: (r) => r['l31-scan']?.probes, // groups probed by the scan for a pruned-and-kept state
};

export async function measure(names = Object.keys(TARGETS)) {
  const rows = {};
  for (const name of names) {
    if (!TARGETS[name]) throw new Error(`unknown target ${name} (known: ${Object.keys(TARGETS).join(', ')})`);
    rows[name] = await TARGETS[name]();
  }
  return rows;
}

// The budgets a set of rows is over: one line each, naming the budget.
export function overBudget(rows, budgets) {
  const lines = [];
  for (const [name, bound] of Object.entries(budgets)) {
    const of = BUDGET_MEASURES[name];
    if (!of) { lines.push(`${name}: not a known budget`); continue; }
    const got = of(rows);
    if (got === undefined) continue;
    if (!Number.isFinite(got) || got > bound) lines.push(`${name}: measured ${typeof got === 'number' && got % 1 ? Math.round(got) : got}, over the budget of ${bound}`);
  }
  return lines;
}

const COUNT_COLS = ['passes', 'routes', 'searched', 'repairs', 'maxStatePasses', 'erPasses', 'layouts', 'probes'];
const cell = (v) => (v === undefined ? '-' : String(v));
// The work counts are exact and the same on every machine, so the default text is byte-stable; the CPU time is a second block, on request.
export function table(rows, { cpu = false } = {}) {
  const names = Object.keys(rows), w = Math.max(6, ...names.map((n) => n.length));
  const head = ['target'.padEnd(w), ...COUNT_COLS.map((c) => c.padStart(14))].join(' ');
  const body = names.map((n) => [n.padEnd(w), ...COUNT_COLS.map((c) => cell(rows[n][c]).padStart(14))].join(' '));
  if (!cpu) return [head, ...body].join('\n');
  const times = names.map((n) => `${n.padEnd(w)} ${String(Math.round(rows[n].cpuMs)).padStart(8)} ms`);
  return [head, ...body, '', 'cpu time (machine dependent)', ...times].join('\n');
}

async function main(argv) {
  const opts = { json: false, cpu: false, assert: false, budgets: BUDGETS_PATH, only: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--cpu') opts.cpu = true;
    else if (a === '--assert') opts.assert = true;
    else if (a === '--budgets' && argv[i + 1]) opts.budgets = argv[++i];
    else if (a === '--only' && argv[i + 1]) opts.only = argv[++i].split(',').filter(Boolean);
    else { console.error(`usage: node tests/bench/layout.bench.mjs [--json] [--cpu] [--assert] [--budgets <file>] [--only <target,..>]\nunknown argument: ${a}`); return 2; }
  }
  let budgets = null;
  if (opts.assert) {
    try { budgets = JSON.parse(readFileSync(opts.budgets, 'utf8')); } catch (e) { console.error(`cannot read the budgets ${opts.budgets}: ${e.message}`); return 2; }
  }
  let rows;
  try { rows = await measure(opts.only ?? undefined); } catch (e) { console.error(e.message); return 2; }
  console.log(opts.json ? JSON.stringify({ targets: rows }, null, 1) : table(rows, opts));
  if (!opts.assert) return 0;
  const over = overBudget(rows, budgets);
  for (const line of over) console.error(`over budget - ${line}`);
  return over.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
