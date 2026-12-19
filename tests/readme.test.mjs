import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

// Case ids (r1, r2, ...) lead every title so the suite prints them first.
// The top-level README is what a prospective user reads: the command table must be the frontmatter of
// commands/*.md, every cost, turn and context figure must be the tracked evidence profile the row cites (the full cost
// table is in the evals README, the README summarises it), and the text must carry no machine path and no "planned" or "pre-release" wording left over from before the build worked.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const README = join(ROOT, 'README.md');
const EVALS_DIR = join(ROOT, 'skills', 'architecture-map', 'evals');
const EVIDENCE_PREFIX = 'skills/architecture-map/evals/evidence/';
const readReadme = () => readFileSync(README, 'utf8');
const readEvidence = (rel) => JSON.parse(readFileSync(join(ROOT, EVIDENCE_PREFIX, rel), 'utf8'));

// A Markdown section by its `## ` heading, up to the next `## ` heading.
const section = (text, heading) => {
  const start = text.indexOf(`\n## ${heading}`);
  assert.ok(start >= 0, `the README has a "## ${heading}" section`);
  const rest = text.slice(start + 1);
  const end = rest.indexOf('\n## ', 3);
  return end < 0 ? rest : rest.slice(0, end);
};
// Table cells, split on unescaped pipes; an escaped pipe (\|) inside a cell is a literal pipe.
const cells = (line) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'));
// The rows of the first table whose header row starts with `head`, as { header, rows }.
const table = (text, head) => {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.startsWith(`| ${head}`));
  assert.ok(at >= 0, `a table whose header starts with "${head}"`);
  const rows = [];
  for (let i = at + 2; i < lines.length && lines[i].startsWith('|'); i++) rows.push(cells(lines[i]));
  return { header: cells(lines[at]), rows };
};
const column = (header, name) => {
  const i = header.findIndex((c) => c.startsWith(name));
  assert.ok(i >= 0, `a column "${name}"`);
  return i;
};

// --- r1: the command table is the frontmatter of commands/*.md ---------------------------------------------------
const frontmatter = (file) => {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(file, 'utf8'));
  assert.ok(m, `${file} starts with a frontmatter block`);
  const fm = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (kv) fm[kv[1]] = kv[2].trim().replace(/^"(.*)"$/, '$1');
  }
  return fm;
};
const commandsOnDisk = () => {
  const dir = join(ROOT, 'commands');
  const plugin = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).name;
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => ({ name: `/${plugin}:${f.slice(0, -3)}`, fm: frontmatter(join(dir, f)) }));
};

const checkCommandTable = (text, onDisk = commandsOnDisk()) => {
  const { header, rows } = table(section(text, 'What it adds'), 'Command');
  const [cmd, args, what] = ['Command', 'Arguments', 'What it does'].map((n) => column(header, n));
  const unquote = (c) => c.replace(/^`(.*)`$/, '$1');
  assert.deepEqual(rows.map((r) => unquote(r[cmd])).sort(), onDisk.map((c) => c.name), 'one row per file of commands/, and no other');
  for (const c of onDisk) {
    const row = rows.find((r) => unquote(r[cmd]) === c.name);
    const hint = c.fm['argument-hint'] ?? '';
    assert.equal(row[args], hint === '' ? 'none' : `\`${hint}\``, `${c.name}: the arguments cell is the argument-hint of its file`);
    assert.equal(row[what], c.fm.description, `${c.name}: the description cell is the description of its file`);
  }
};

// --- r2: every cost figure is the evidence profile its row cites ------------------------------------------------
const orchestratorOf = (j) => j.byAgent.find((a) => a.agent === 'orchestrator');
const usd = (j) => (Math.round(j.total.costUsd * 100) / 100).toFixed(2);
const kTokens = (j) => (orchestratorOf(j).maxContext / 1000).toFixed(1);
// One file gives one figure; several give "low to high" (or the one figure when they agree).
const span = (values, unit) => {
  const sorted = [...values].sort((a, b) => Number(a) - Number(b));
  const [lo, hi] = [sorted[0], sorted[sorted.length - 1]];
  return `${lo === hi ? lo : `${lo} to ${hi}`}${unit}`;
};
// "with skill `a.json`, `b.json`; baseline `c.json`; before `d.json`" -> { 'with skill': [...], baseline: [...], before: [...] }
const citations = (cell) => {
  const out = {};
  for (const part of cell.split(';')) {
    const m = /^\s*(with skill|baseline|before)\s+(.*)$/.exec(part);
    assert.ok(m, `the evidence cell part "${part.trim()}" starts with "with skill", "baseline" or "before"`);
    out[m[1]] = [...m[2].matchAll(/`([^`]+\.json)`/g)].map((x) => x[1]);
    assert.ok(out[m[1]].length >= 1, `"${m[1]}" cites at least one file`);
  }
  return out;
};
const expectationCounts = () =>
  Object.fromEntries(
    JSON.parse(readFileSync(join(EVALS_DIR, 'evals.json'), 'utf8')).evals.map((e) => [String(e.id), (e.expectations ?? e.assertions).length]),
  );

// P13.8: the one LLM build of the mixed-platform fixture (a build, not an eval and not a self-build) is a row of the
// evals README's full cost table and a row of its build table; both re-derive from the one profile they cite. The map
// counts of that build are not derivable (its model is not tracked), so only the profile's figures are checked.
const MIXED_PROFILE = 'iteration-3/mixed-with-skill-1.json';
const modelSplit = (j, model) => {
  const m = j.byModel.find((x) => x.model === model);
  assert.ok(m, `the profile has a ${model} byModel row`);
  return `${m.turns} turns, ${(Math.round(m.costUsd * 100) / 100).toFixed(2)} USD`;
};
const checkMixedBuild = (text, evalsReadme, read = readEvidence) => {
  const j = read(MIXED_PROFILE);
  const { header, rows } = table(section(text, 'What a build costs'), 'Eval');
  const mixed = rows.filter((r) => /^mixed-platform build\b/.test(r[column(header, 'Eval')]));
  assert.equal(mixed.length, 1, 'one mixed-platform build row in the full cost table');
  const [r] = mixed;
  assert.equal(r[column(header, 'With skill')], `${usd(j)} USD`, 'mixed build: the cost is total.costUsd of the profile');
  assert.equal(r[column(header, 'Orchestrator turns')], String(orchestratorOf(j).turns), 'mixed build: the turns are the orchestrator row of the profile');
  assert.equal(r[column(header, 'Orchestrator max context')], `${kTokens(j)} K`, 'mixed build: the max context is the orchestrator maxContext of the profile');
  assert.equal(r[column(header, 'Baseline, no skill')], '-');
  assert.equal(r[column(header, 'Before')], '-');
  assert.equal(r[column(header, 'Result')], 'model validates');
  assert.deepEqual(citations(r[column(header, 'Evidence')]), { 'with skill': [MIXED_PROFILE] }, 'mixed build: the cost row cites the profile');
  const theirs = table(evalsReadme, 'Build | Evidence');
  const rowsOf = theirs.rows.filter((x) => /^mixed-platform build\b/.test(x[0]));
  assert.equal(rowsOf.length, 1, 'one mixed-platform build row in the evals README build table');
  const [e] = rowsOf;
  const at = (n) => e[column(theirs.header, n)];
  assert.equal(at('Evidence'), `\`evidence/${MIXED_PROFILE}\``, 'mixed build: the evals README row cites the profile');
  assert.equal(at('Cost'), `${usd(j)} USD`, 'mixed build: the evals README cost is total.costUsd of the profile');
  assert.equal(at('Orchestrator turns'), String(orchestratorOf(j).turns), 'mixed build: the evals README turns are the orchestrator row of the profile');
  assert.equal(at('Orchestrator max context'), `${kTokens(j)} K`, 'mixed build: the evals README max context is the orchestrator maxContext of the profile');
  assert.equal(at('Opus'), modelSplit(j, 'claude-opus-5-5'), 'mixed build: the Opus split is the byModel row of the profile');
  assert.equal(at('Sonnet'), modelSplit(j, 'claude-sonnet-5-5'), 'mixed build: the Sonnet split is the byModel row of the profile');
  assert.equal(j.rates.date, text.match(/rate table dated (\d{4}-\d{2}-\d{2})/)?.[1], 'mixed build: the profile was priced at the stated rate table date');
};

const readEvalsReadme = () => readFileSync(join(EVALS_DIR, 'README.md'), 'utf8');
// `text` is the evals README, which holds the full table; `evalsReadme` is the same file, read for its build table.
const checkCostTable = (text, read = readEvidence, expectations = expectationCounts(), evalsReadme = readEvalsReadme()) => {
  const costs = section(text, 'What a build costs');
  assert.ok(costs.includes(EVIDENCE_PREFIX), `the section says the cited files are under ${EVIDENCE_PREFIX}`);
  const { header, rows } = table(costs, 'Eval');
  const at = Object.fromEntries(
    ['Eval', 'With skill', 'Baseline, no skill', 'Orchestrator turns', 'Orchestrator max context', 'Before', 'Result', 'Evidence'].map((n) => [n, column(header, n)]),
  );
  const evalRows = rows.filter((r) => /^\d\b/.test(r[at.Eval]));
  assert.deepEqual(evalRows.map((r) => r[at.Eval].match(/^\d/)[0]), ['1', '2', '3', '4', '5'], 'one row per eval, 1 to 5, in order');
  // P9.7: self-build rows, a build, its update and (BF2.2) the fresh build; P14.2: the update of that build;
  // BUG-147-1t1: the update of that map, then the max build that is the committed map
  const selfRows = rows.filter((r) => /^self-build\b/.test(r[at.Eval]));
  assert.deepEqual(selfRows.map((r) => (/^self-build update\b/.test(r[at.Eval]) ? 'update' : 'build')), ['build', 'update', 'build', 'update', 'update', 'build'], 'six self-build rows: the build, its update, the fresh build, its two updates, then the max build that is the committed map');
  assert.deepEqual(selfRows.map((r) => /the committed map/.test(r[at.Eval])), [false, false, false, false, false, true], 'the last self-build row is the committed map');
  const cited = new Set();
  for (const r of [...evalRows, ...selfRows]) {
    const id = r[at.Eval];
    const self = selfRows.includes(r);
    const ev = citations(r[at.Evidence]);
    for (const f of Object.values(ev).flat()) {
      assert.ok(existsSync(join(ROOT, EVIDENCE_PREFIX, f)), `${id}: the cited ${f} exists`);
      cited.add(f);
    }
    const e = self ? 'self' : id.match(/^\d/)[0];
    const name = (f, iteration, config) => new RegExp(`^iteration-${iteration}/${e}-${config}-skill-\\d+\\.json$`).test(f);
    const withSkill = ev['with skill'] ?? [];
    // P14.2: the update of the 1.1.0 head (the fourth self-build row) and the rows after it are profiled in iteration 3
    const iteration = self && selfRows.indexOf(r) >= 3 ? 3 : 2;
    assert.ok(withSkill.length >= 1 && withSkill.every((f) => name(f, iteration, 'with')), `${id}: "with skill" cites iteration-${iteration} with-skill runs of this eval`);
    const js = withSkill.map(read);
    assert.equal(r[at['With skill']], span(js.map(usd), ' USD'), `${id}: the with-skill cost is total.costUsd of ${withSkill.join(', ')}`);
    assert.equal(r[at['Orchestrator turns']], span(js.map((j) => String(orchestratorOf(j).turns)), ''), `${id}: the turns are the orchestrator row of ${withSkill.join(', ')}`);
    assert.equal(r[at['Orchestrator max context']], span(js.map(kTokens), ' K'), `${id}: the max context is the orchestrator maxContext of ${withSkill.join(', ')}`);
    if (self) {
      assert.equal(ev.baseline, undefined, 'the self-build has no baseline run');
      assert.equal(r[at['Baseline, no skill']], '-');
      assert.equal(r[at.Before], '-');
    } else {
      assert.ok(ev.baseline?.length === 1 && name(ev.baseline[0], '[12]', 'without'), `${id}: "baseline" cites one without-skill run of this eval`);
      assert.equal(r[at['Baseline, no skill']], `${usd(read(ev.baseline[0]))} USD`, `${id}: the baseline is total.costUsd of ${ev.baseline[0]}`);
      assert.ok(ev.before?.length === 1 && name(ev.before[0], 1, 'with'), `${id}: "before" cites the iteration-1 with-skill run of this eval`);
      const b = read(ev.before[0]);
      assert.equal(r[at.Before], `${usd(b)} USD, ${orchestratorOf(b).turns} turns, ${kTokens(b)} K`, `${id}: the before cell is cost, turns and max context of ${ev.before[0]}`);
      const grades = [...r[at.Result].matchAll(/(\d+)\/(\d+)/g)];
      assert.ok(grades.length >= 1, `${id}: the result cell carries a grade`);
      for (const g of grades) assert.equal(Number(g[2]), expectations[e], `${id}: a grade is out of the ${expectations[e]} expectations of eval ${e} in evals.json`);
    }
  }
  // P9.7: the update caveat restates the update's and the build's cost and gives the median context of each, from the
  // profiles their rows cite
  const [build, update] = selfRows.slice(0, 2).map((r) => read(citations(r[at.Evidence])['with skill'][0]));
  const flat = costs.replace(/\s+/g, ' ');
  const caveat = flat.match(/it cost ([\d.]+ USD) against the build's ([\d.]+ USD); its orchestrator's median context was ([\d.]+) K tokens, against ([\d.]+) K for the build/);
  assert.ok(caveat, 'the update caveat: cost and median context of the update against the build');
  assert.equal(caveat[1], `${usd(update)} USD`, 'the update caveat: the cost is total.costUsd of the update profile');
  assert.equal(caveat[2], `${usd(build)} USD`, "the update caveat: the build's cost is total.costUsd of the build profile");
  assert.equal(caveat[3], (orchestratorOf(update).medianContext / 1000).toFixed(1), 'the update caveat: the median context is the orchestrator medianContext of the update profile');
  assert.equal(caveat[4], (orchestratorOf(build).medianContext / 1000).toFixed(1), "the update caveat: the build's median context is the orchestrator medianContext of the build profile");
  // BUG-147-1t1: the committed-map caveat gives the max build's figures against the balanced update of the same commit
  const [run6, run7] = [selfRows[4], selfRows[5]].map((r) => read(citations(r[at.Evidence])['with skill'][0]));
  const maxCaveat = flat.match(/\(run 7, the last `self-build` row\): it cost ([\d.]+) USD in (\d+) orchestrator turns, with every agent on Opus, against ([\d.]+) USD for the balanced update of the same commit \(run 6\)/);
  assert.ok(maxCaveat, 'the committed-map caveat: the max build against the balanced update');
  assert.deepEqual(maxCaveat.slice(1), [usd(run7), String(orchestratorOf(run7).turns), usd(run6)], 'the committed-map caveat: the run 7 and run 6 figures are those of their profiles');
  assert.ok(run7.byModel.every((m) => /opus/.test(m.model)), 'the committed-map caveat: every agent of run 7 ran on Opus');
  // P14.3: the update caveat names the update, the build it updates, and the figures of both profiles
  const [fresh, committed] = [selfRows[2], selfRows[3]].map((r) => read(citations(r[at.Evidence])['with skill'][0]));
  const committedCaveat = flat.match(/the build made at commit `([0-9a-f]{7,})` \(the run 4 row, the third `self-build` row, ([\d.]+ USD) in (\d+) orchestrator turns\), run at `([0-9a-f]{7,})`: it cost ([\d.]+ USD) in (\d+) orchestrator turns, and its orchestrator's median context was ([\d.]+) K tokens, against ([\d.]+) K for the build/);
  assert.ok(committedCaveat, 'the committed-map caveat: the build, its commit, and the cost, turns and median context of the update against the build');
  assert.equal(committedCaveat[2], `${usd(fresh)} USD`, "the committed-map caveat: the build's cost is total.costUsd of the run 4 profile");
  assert.equal(committedCaveat[3], String(orchestratorOf(fresh).turns), "the committed-map caveat: the build's turns are the orchestrator row of the run 4 profile");
  assert.equal(committedCaveat[5], `${usd(committed)} USD`, 'the committed-map caveat: the update cost is total.costUsd of the committed-map profile');
  assert.equal(committedCaveat[6], String(orchestratorOf(committed).turns), 'the committed-map caveat: the update turns are the orchestrator row of the committed-map profile');
  assert.equal(committedCaveat[7], (orchestratorOf(committed).medianContext / 1000).toFixed(1), 'the committed-map caveat: the update median context is the orchestrator medianContext of the committed-map profile');
  assert.equal(committedCaveat[8], (orchestratorOf(fresh).medianContext / 1000).toFixed(1), "the committed-map caveat: the build's median context is the orchestrator medianContext of the run 4 profile");
  assert.ok(flat.includes('is a fresh build, not an update'), 'the committed-map caveat says the committed map is a fresh build, not an update');
  // the rate table every cited profile was priced at is the date the README states
  const date = text.match(/rate table dated (\d{4}-\d{2}-\d{2})/)?.[1];
  assert.ok(date, 'the evals README states the date of the rate table');
  for (const f of cited) assert.equal(read(f).rates.date, date, `${f} was priced at the rate table dated ${date}`);
  checkMixedBuild(text, evalsReadme, read);
};

// --- r3: no machine path and no planned or pre-release wording -----------------------------------------------------
// An absolute (/x, C:\), home-relative (~/) or parent-relative (../) path, as tests/evals.test.mjs detects it.
const PATH_LIKE = new RegExp(
  [
    '(^|[\\s"\'`(=:])~[\\/\\\\]',
    '[A-Za-z]:[\\\\/]',
    '(^|[\\s"\'`(=:])\\/[A-Za-z.][\\w.-]*\\/',
    '(^|[\\s"\'`(=:])\\/(tmp|etc|var|opt|usr|mnt|private|home|Users)\\b',
    '\\.\\.[\\/\\\\]',
  ].join('|'),
  'm',
);
const STALE_WORDING = /\bplanned\b|\bpre-?release\b|release candidate|not usable yet|coming soon/i;
const pluginVersion = () => JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
const checkWording = (readme, version = pluginVersion()) => {
  const text = readme.replace(/\bhttps?:\/\/[^\s)"'<>]+/g, 'URL'); // a web address is no machine path
  const path = text.match(PATH_LIKE);
  assert.equal(path, null, `no machine path in the README${path ? `: "${text.slice(Math.max(0, path.index - 20), path.index + 30)}"` : ''}`);
  const stale = text.match(STALE_WORDING);
  assert.equal(stale, null, `no planned or pre-release wording in the README${stale ? `: "${stale[0]}"` : ''}`);
  const status = section(text, 'Status');
  assert.match(status, /\breleased\b/i, 'the status says the plugin is released');
  assert.ok(new RegExp(`\\bversion ${version.replace(/\./g, '\\.')}\\b`, 'i').test(status), `the status names version ${version}, the version plugin.json carries`);
  assert.ok(status.includes('](CHANGELOG.md)'), 'the status links CHANGELOG.md');
  assert.match(status, /six commands/i, 'the status keeps the sentence about the six commands');
  assert.match(status, /test suite/i, 'the status keeps the tests');
  assert.match(status, /evals/i, 'the status keeps the evals');
};

// --- r4: what a build delivers carries the self-build counts of the evals README, and the method section ------------
// The committed map is the repository's own docs/architecture/: the README links its viewer, and the counts it states
// are those of the committed model and of the evals README's committed-map row.
const VIEWER = 'docs/architecture/archmap.html';
// P13.17: the committed example viewer carries the viewer script this checkout ships, byte for byte (the Play on graph
// control and FLOW_TICK_MS are in it), so the public example cannot fall behind assets/viewer/viewer.js again.
const viewerScriptIn = (html) => [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].filter((m) => !/application\/json/.test(m[1])).map((m) => m[2]);
const checkCommittedViewerIsCurrent = (html, shipped = readFileSync(join(ROOT, 'assets', 'viewer', 'viewer.js'), 'utf8')) => {
  const scripts = viewerScriptIn(html);
  assert.equal(scripts.length, 1, `${VIEWER} carries exactly one inline viewer script`);
  for (const marker of ['Play on graph', 'FLOW_TICK_MS']) {
    assert.ok(shipped.includes(marker), `assets/viewer/viewer.js still has ${marker}`);
    assert.ok(scripts[0].includes(marker), `${VIEWER} predates the viewer: it lacks ${marker}; re-render it with scripts/render.mjs`);
  }
  assert.ok(scripts[0].includes(shipped.trim()), `${VIEWER} embeds an older viewer.js than the one in assets/viewer; re-render it with scripts/render.mjs`);
};
const readCommittedModel = () => JSON.parse(readFileSync(join(ROOT, 'docs', 'architecture', 'architecture.model.json'), 'utf8'));
const checkDeliversAndMethod = (text, evalsReadme = readEvalsReadme(), model = readCommittedModel()) => {
  const delivers = section(text, 'What a build delivers');
  for (const w of ['file:line', 'confidence', 'provenance', 'CRUD', 'sequence', 'view', 'offline', 'issues overlay', 'staleness']) {
    assert.match(delivers, new RegExp(w, 'i'), `"What a build delivers" names ${w}`);
  }
  assert.ok(delivers.includes(`](${VIEWER})`), `"What a build delivers" links the committed viewer ${VIEWER}`);
  assert.ok(existsSync(join(ROOT, VIEWER)), `the committed viewer ${VIEWER} exists`);
  const theirs = table(evalsReadme, 'Build | Evidence');
  const ours = table(delivers, 'Nodes');
  const committed = theirs.rows.filter((r) => r[0].startsWith('self-build') && /the committed map/.test(r[0]));
  assert.ok(committed.length === 1 && ours.rows.length === 1, 'one self-build count row on each side: the committed map');
  const [self] = committed;
  for (const name of ours.header) {
    assert.equal(ours.rows[0][column(ours.header, name)], self[column(theirs.header, name)], `the self-build ${name} count is the evals README's`);
    assert.equal(ours.rows[0][column(ours.header, name)], String(model[name.toLowerCase()].length), `the self-build ${name} count is the committed model's`);
  }
  // P9.7: the committed map is the update of a build, or (BF2.2) a build, at the commit the committed model records
  const builtAt = delivers.replace(/\s+/g, ' ').match(/(?:built|updated) with `\/archmap:(?:build|update)` at commit `([0-9a-f]{7,40})`/)?.[1];
  assert.ok(builtAt, '"What a build delivers" names the commit the committed map was built or updated at');
  assert.ok(String(model.meta?.commit ?? '').startsWith(builtAt), `the committed model records commit ${builtAt}`);
  // the cost table's committed-map row is the one self-build row so marked, citing the profile the evals README row names
  const costCommitted = table(section(evalsReadme, 'What a build costs'), 'Eval').rows.filter((r) => r[0].startsWith('self-build') && /the committed map/.test(r[0]));
  assert.equal(costCommitted.length, 1, 'one self-build row of the cost table is the committed map');
  const [costSelf] = costCommitted;
  const profile = self[column(theirs.header, 'Evidence')].match(/`evidence\/([^`]+\.json)`/)?.[1];
  assert.ok(profile && costSelf.at(-1).includes(`\`${profile}\``), `the cost table self-build row cites ${profile}, the committed map's profile`);
  const how = section(evalsReadme, 'How these numbers were measured');
  for (const s of ['scripts/cost-profile.mjs', '--json --basename', 'stream-json', 'evals.json', 'score-recall.mjs', EVIDENCE_PREFIX, 'node --test']) {
    assert.ok(how.includes(s), `the method section names ${s}`);
  }
  // the stated test count is a lower bound of the top-level test() cases the suite holds
  const stated = how.match(/more than (\d+) test cases/)?.[1];
  assert.ok(stated, 'the method section states the test count as "more than N test cases"');
  const testsDir = join(ROOT, 'tests');
  const count = readdirSync(testsDir)
    .filter((f) => f.endsWith('.test.mjs'))
    .reduce((n, f) => n + (readFileSync(join(testsDir, f), 'utf8').match(/^\s*test\(/gm) ?? []).length, 0);
  assert.ok(count > Number(stated), `the suite holds ${count} test cases, more than the ${stated} stated`);
};

// --- r6: the roadmap after 1.0.0 exists, has a v1.1 heading and the benchmark item, and the README links it ------------
const ROADMAP = join(ROOT, 'docs', 'roadmap.md');
const readRoadmap = () => (existsSync(ROADMAP) ? readFileSync(ROADMAP, 'utf8') : null);
const checkRoadmap = (roadmap, readme) => {
  assert.notEqual(roadmap, null, 'docs/roadmap.md exists');
  assert.match(roadmap, /^#{1,3} .*\bv1\.1\b/m, 'the roadmap has a v1.1 heading');
  assert.match(roadmap, /^#{1,3} .*\bbenchmark\b/im, 'the roadmap has a benchmark item heading');
  for (const w of ['BUG-5-6o1', 'drift gate', 'ownership', 'churn', 'coverage', 'state machine', 'architecture diff', 'recall']) {
    assert.match(roadmap, new RegExp(w, 'i'), `the roadmap names ${w}`);
  }
  assert.ok(/\]\(docs\/roadmap\.md\)/.test(readme), 'the README links docs/roadmap.md');
  checkV11Closed(roadmap, readme);
};

// The v1.1 item is closed the way the benchmark and BUG-5-6o1 items are: a heading that carries the close date, then a
// "Closed on <date> by" paragraph that names the evidence, and every path it names exists. The README names the four
// new node kinds in "What a build delivers".
const V11_CLOSE_DATE = '2026-11-03';
const checkV11Closed = (roadmap, readme, exists = existsSync) => {
  const heading = roadmap.match(/^#{1,3} .*\bv1\.1\b.*$/m)?.[0] ?? '';
  assert.match(heading, new RegExp(`closed on ${V11_CLOSE_DATE}$`), 'the v1.1 heading carries the close date');
  const start = roadmap.indexOf(heading);
  const rest = roadmap.slice(start + heading.length);
  const item = rest.slice(0, rest.indexOf('\n## ') < 0 ? undefined : rest.indexOf('\n## '));
  assert.match(item, new RegExp(`^\\s*Closed on ${V11_CLOSE_DATE} by `), 'the v1.1 item opens with its evidence paragraph');
  const evidence = item.split('\n\n')[1] ?? '';
  const paths = [...evidence.replace(/\s+/g, ' ').matchAll(/`((?:tests|skills)\/[^`\s]+)`/g)].map((m) => m[1]);
  for (const want of [
    'tests/fixtures/repos/mixed-platform',
    'tests/prescan-containers.test.mjs',
    'tests/prescan-pipelines.test.mjs',
    'tests/prescan-iac.test.mjs',
    'tests/prescan-data-platform.test.mjs',
    'tests/schema.test.mjs',
    'skills/architecture-map/evals/evidence/iteration-3/mixed-with-skill-1.json',
  ]) assert.ok(paths.includes(want), `the evidence paragraph names ${want}`);
  for (const kind of ['containers', 'pipelines', 'iac', 'data-platform']) {
    assert.match(evidence, new RegExp(`\`${kind}\``), `the evidence paragraph names the ${kind} fixture`);
  }
  for (const p of paths) assert.ok(exists(join(ROOT, p)), `the evidence path ${p} exists`);
  const delivers = section(readme, 'What a build delivers').replace(/\s+/g, ' ');
  for (const [name, re] of [
    ['compose services', /compose services/i],
    ['pipelines and jobs', /pipelines and jobs/i],
    ['IaC resources', /IaC resources/i],
    ['dbt models and sources', /dbt models and sources/i],
  ]) assert.match(delivers, re, `What a build delivers names ${name}`);
};

// --- r8: both READMEs link the benchmark report, and every link resolves ----------------------------------------
// The top-level README links it from its cost section; the evals README from its own benchmark section, beside the
// protocol and the candidates. A link resolves against the directory of the file that carries it.
const EVALS_README = join(EVALS_DIR, 'README.md');
const linksTo = (text, name) =>
  [...text.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)].map((m) => m[1]).filter((target) => target.split('/').pop() === name);
const checkBenchmarkLinks = (readme, evalsReadme, exists = existsSync) => {
  const cost = section(readme, 'Cost');
  const top = linksTo(cost, 'BENCHMARK.md');
  assert.ok(top.length >= 1, 'the README cost section links BENCHMARK.md');
  for (const l of top) assert.ok(exists(join(ROOT, l)), `the README link ${l} resolves`);
  const sentence = cost.replace(/\s+/g, ' ').split(/(?<=\.) /).find((s) => s.includes('BENCHMARK.md'));
  assert.match(sentence, /\b1\.0\.0\b/, 'the sentence says which build was benchmarked');
  assert.match(sentence, /other\b.*plugins/i, 'the sentence says what it was compared with');
  const bench = section(evalsReadme, 'Benchmark against other plugins');
  for (const name of ['BENCHMARK.md', 'PROTOCOL.md', 'CANDIDATES.md']) {
    const ls = linksTo(bench, name);
    assert.ok(ls.length >= 1, `the evals README benchmark section links ${name}`);
    for (const l of ls) assert.ok(exists(join(EVALS_DIR, l)), `the evals README link ${l} resolves`);
  }
};

test('r1 the README command table has one row per commands/*.md, with its argument-hint and description verbatim', () => {
  checkCommandTable(readReadme());
});

test('r2 every cost, baseline, turn, context and before figure of the full cost table in the evals README equals the evidence profile its row cites', () => {
  checkCostTable(readEvalsReadme());
});

test('r3 the README carries no machine path and no planned, pre-release or not-usable-yet wording, and its status is released, with the version plugin.json carries and a CHANGELOG link', () => {
  const text = readReadme();
  checkWording(text);
  // 1.1 adds the platform node kinds and the flow player to the 1.0.0 application map; the status says so in one sentence
  const status = section(text, 'Status');
  for (const phrase of [/compose\s+services/i, /pipelines\s+and\s+jobs/i, /IaC\s+resources/i, /dbt\s+models\s+and\s+sources/i, /flow\s+player/i]) {
    assert.match(status, phrase, `the status says what 1.1 adds: ${phrase}`);
  }
});

test('r4 what a build delivers names the model contents with the self-build counts of the evals README, and the method section of the evals README names the scripts, the evidence directory and the test count', () => {
  checkDeliversAndMethod(readReadme());
});

test('r5 the README checks fail on a missing or altered command row, a tampered cost, turn, context, baseline or before figure, a wrong grade, a machine path and planned wording', () => {
  const text = readReadme();
  const evals = readEvalsReadme();
  // the unbroken text passes, so each failure below is the edit's
  checkCommandTable(text);
  checkCostTable(evals);
  checkWording(text);
  checkDeliversAndMethod(text);
  const swap = (from, to) => {
    assert.ok(text.includes(from), `the README carries ${from}`);
    return text.replace(from, to);
  };
  // the cost table and its caveats are in two sections of the evals README, so the edits stay inside that section
  const costs = section(evals, 'What a build costs');
  const swapCost = (from, to) => {
    assert.ok(costs.includes(from), `the cost section carries ${from}`);
    return evals.replace(costs, () => costs.replace(from, to));
  };
  const rowOf = (doc) => (re) => {
    const l = doc.split('\n').find((x) => re.test(x));
    assert.ok(l, `a row matching ${re}`);
    return l;
  };
  const row = rowOf(text);
  const costRow = rowOf(costs);
  // commands: a dropped row, an altered description, an altered hint
  const build = row(/^\| `\/archmap:build` \|/);
  assert.throws(() => checkCommandTable(swap(`${build}\n`, '')), /one row per file/);
  assert.throws(() => checkCommandTable(swap(build, build.replace('Build the', 'Make the'))), /description cell/);
  assert.throws(() => checkCommandTable(swap(build, build.replace('--publish', '--push'))), /arguments cell/);
  // costs: a with-skill cost, a baseline, a turn count, a context, a before figure, a grade, a cited file
  const one = costRow(/^\| 1 \(/);
  const c = cells(one);
  const tamper = (i, to) => {
    const next = [...c];
    next[i] = to;
    return swapCost(one, `| ${next.join(' | ')} |`);
  };
  const { header } = table(costs, 'Eval');
  assert.throws(() => checkCostTable(tamper(column(header, 'With skill'), '1.17 USD')), /with-skill cost/);
  assert.throws(() => checkCostTable(tamper(column(header, 'Baseline, no skill'), '1.56 USD')), /baseline is/);
  assert.throws(() => checkCostTable(tamper(column(header, 'Orchestrator turns'), '10')), /turns are/);
  assert.throws(() => checkCostTable(tamper(column(header, 'Orchestrator max context'), '61.0 K')), /max context/);
  assert.throws(() => checkCostTable(tamper(column(header, 'Before'), '13.78 USD, 37 turns, 278.9 K')), /before cell/);
  assert.throws(() => checkCostTable(tamper(column(header, 'Result'), '7/8 expectations')), /expectations of eval 1/);
  assert.throws(() => checkCostTable(tamper(column(header, 'Evidence'), c[column(header, 'Evidence')].replace('1-with-skill-1.json`;', '1-with-skill-9.json`;'))), /exists/);
  // a tampered profile behind an unchanged README
  const inflated = (rel) => {
    const j = readEvidence(rel);
    if (rel === 'iteration-2/4-with-skill-1.json') j.total.costUsd += 0.05;
    return j;
  };
  assert.throws(() => checkCostTable(evals, inflated), /with-skill cost/);
  // P13.8: the mixed-platform build rows of both tables of the evals README
  const mixedRow = costRow(/^\| mixed-platform build /);
  assert.throws(() => checkCostTable(swapCost(mixedRow, mixedRow.replace(/\| \d+ \| /, '| 10 | '))), /mixed build: the turns/);
  assert.throws(() => checkCostTable(swapCost(mixedRow, mixedRow.replace(/\| \d+\.\d USD \|/, '| 9.9 USD |').replace(/\| 0\.\d\d USD \|/, '| 0.99 USD |'))), /mixed build: the cost/);
  assert.throws(() => checkCostTable(swapCost(mixedRow, mixedRow.replace('model validates', 'ok'))), /model validates|Result/);
  assert.throws(() => checkCostTable(swapCost(`${mixedRow}\n`, '')), /one mixed-platform build row/);
  const evalsMixed = table(evals, 'Build | Evidence').rows.find((x) => /^mixed-platform build /.test(x[0]));
  assert.ok(evalsMixed, 'the evals README carries the mixed-platform build row');
  const evalsTamper = (i, to) => {
    const line = `| ${evalsMixed.join(' | ')} |`;
    assert.ok(evals.includes(line), 'the mixed-platform row is the line its cells give');
    return evals.replace(line, `| ${evalsMixed.map((x, k) => (k === i ? to : x)).join(' | ')} |`);
  };
  const { header: eh } = table(evals, 'Build | Evidence');
  const withEvals = (t) => checkCostTable(evals, readEvidence, undefined, t);
  assert.throws(() => withEvals(evalsTamper(column(eh, 'Opus'), '9 turns, 0.99 USD')), /Opus split/);
  assert.throws(() => withEvals(evalsTamper(column(eh, 'Sonnet'), '1 turns, 0.19 USD')), /Sonnet split/);
  assert.throws(() => withEvals(evalsTamper(column(eh, 'Orchestrator max context'), '99.9 K')), /evals README max context/);
  assert.throws(() => withEvals(evalsTamper(column(eh, 'Evidence'), '`evidence/iteration-3/mixed-with-skill-2.json`')), /evals README row cites/);
  // wording: a machine path, planned wording, a dropped status
  assert.throws(() => checkWording(`${text}\nSee /Users/someone/checkout/README.md.\n`), /machine path/);
  assert.throws(() => checkWording(`${text}\nThe export command is planned.\n`), /planned or pre-release/);
  assert.throws(() => checkWording(text.replaceAll('](CHANGELOG.md)', ']')), /links CHANGELOG/);
  assert.throws(() => checkWording(text, '9.9.9'), /names version 9\.9\.9/);
  assert.throws(() => checkWording(`${text}\nThis is a release candidate.\n`), /planned or pre-release/);
  // delivers: an altered self-build count
  const counts = row(/^\| \d+ \| \d+ \| \d+ \| \d+ \| \d+ \|$/);
  assert.throws(() => checkDeliversAndMethod(swap(counts, counts.replace(/^\| \d+/, '| 99'))), /self-build Nodes count/);
  // delivers: a dropped viewer link, a committed model that moved on from the counts, a cost row citing another run
  assert.throws(() => checkDeliversAndMethod(swap('](docs/architecture/archmap.html)', ']')), /links the committed viewer/);
  const grown = readCommittedModel();
  grown.nodes.push({ id: 'extra' });
  assert.throws(() => checkDeliversAndMethod(text, undefined, grown), /Nodes count is the committed model's/);
  assert.throws(() => checkDeliversAndMethod(text, swapCost('`iteration-3/self-with-skill-7.json`', '`iteration-2/self-with-skill-4.json`')), /committed map's profile/);
  // P9.7: the update row, its caveat; BF2.2: the committed-map row and the commit it was built at
  const update = costRow(/^\| self-build update /);
  assert.throws(() => checkCostTable(swapCost(update, update.replace(/\| \d+ \| /, '| 12 | '))), /self-build update.*turns are/);
  const committedRow = costRow(/^\| self-build \(.*, the committed map \|/);
  assert.throws(() => checkCostTable(swapCost(committedRow, committedRow.replace(', the committed map', ''))), /last self-build row is the committed map/);
  assert.throws(() => checkCostTable(swapCost(update, update.replace('self-build update', 'self-build'))), /the build, its update, the fresh build/);
  assert.throws(() => checkCostTable(swapCost(committedRow, committedRow.replace(/\| \d+ \| /, '| 17 | '))), /self-build.*turns are/);
  // P14.2: the mark moved with the update: run 4's row carrying it again makes two committed-map rows, and the committed row's profile is iteration 3's
  const run4Row = costRow(/^\| self-build \(balanced, no issues\) \| 1\.65 USD /);
  assert.throws(() => checkCostTable(swapCost(run4Row, run4Row.replace('no issues)', 'no issues), the committed map'))), /last self-build row is the committed map/);
  assert.throws(() => checkCostTable(swapCost(committedRow, committedRow.replace('iteration-3/self-with-skill-7.json', 'iteration-2/self-with-skill-4.json'))), /cites iteration-3 with-skill runs/);
  assert.throws(() => checkCostTable(swapCost(`${update}\n`, '')), /the build, its update, the fresh build/);
  assert.throws(() => checkCostTable(swapCost('context was 47.3 K', 'context was 54.6 K')), /median context is the orchestrator medianContext of the update/);
  assert.throws(() => checkCostTable(swapCost('against 46.4 K for the build', 'against 57.6 K for the build')), /build's median context/);
  assert.throws(() => checkCostTable(swapCost("against the build's 1.00 USD", "against the build's 1.11 USD")), /build's cost/);
  assert.throws(() => checkDeliversAndMethod(swap('at commit `8b60510`, after', 'at commit `8174e41`, after')), /committed model records commit 8174e41/);
  // P14.3: the committed-map caveat against its profiles
  assert.throws(() => checkCostTable(swapCost('cost 0.92 USD in 11 orchestrator turns', 'cost 0.93 USD in 11 orchestrator turns')), /update cost is total\.costUsd/);
  assert.throws(() => checkCostTable(swapCost('0.92 USD in 11 orchestrator turns, and', '0.92 USD in 12 orchestrator turns, and')), /update turns are/);
  assert.throws(() => checkCostTable(swapCost('was 43.7 K tokens', 'was 47.3 K tokens')), /update median context/);
  assert.throws(() => checkCostTable(swapCost('against 55.2 K for the build', 'against 46.4 K for the build')), /build's median context is the orchestrator medianContext of the run 4/);
  assert.throws(() => checkCostTable(swapCost('1.65 USD in 16 orchestrator turns)', '1.65 USD in 15 orchestrator turns)')), /build's turns are/);
  assert.throws(() => checkCostTable(swapCost('is a fresh build, not an update', 'is an update')), /committed-map caveat/);
  assert.throws(() => checkCostTable(swapCost('it cost 4.49 USD in 7', 'it cost 4.48 USD in 7')), /run 7 and run 6 figures/);
  // BF2.2: the build wording and the update wording both name the commit; neither wording, no commit
  checkDeliversAndMethod(swap('built with `/archmap:build` at commit', 'updated with `/archmap:update` at commit'));
  assert.throws(() => checkDeliversAndMethod(swap('built with `/archmap:build` at commit', 'made at commit')), /names the commit the committed map was built or updated at/);
});

test('r6 docs/roadmap.md closes the v1.1 item with a close date and an evidence paragraph, keeps the benchmark item, and the README names the four new kinds and links it', () => {
  checkRoadmap(readRoadmap(), readReadme());
});

test('r7 the roadmap check fails on a missing file, a missing v1.1 heading, a missing benchmark item and an unlinked README', () => {
  const roadmap = readRoadmap();
  const text = readReadme();
  // the unbroken pair passes, so each failure below is the edit's
  checkRoadmap(roadmap, text);
  assert.throws(() => checkRoadmap(null, text), /roadmap\.md exists/);
  assert.throws(() => checkRoadmap(roadmap.replace(/^(#{1,3} .*)\bv1\.1\b/gm, '$1next'), text), /v1\.1 heading/);
  assert.throws(() => checkRoadmap(roadmap.replace(/benchmark/gi, 'comparison'), text), /benchmark/);
  assert.throws(() => checkRoadmap(roadmap, text.replace('](docs/roadmap.md)', ']')), /links docs\/roadmap\.md/);
  // the v1.1 item, closed: no close date, no evidence paragraph, a dropped evidence path, a missing path, an unnamed kind
  assert.throws(() => checkRoadmap(roadmap.replace(/(^#{1,3} .*\bv1\.1\b.*), closed on [-0-9]+$/m, '$1'), text), /close date/);
  assert.throws(() => checkRoadmap(roadmap.replace('Closed on 2026-11-03 by the four extractors', 'The four extractors'), text), /evidence paragraph/);
  assert.throws(() => checkRoadmap(roadmap.replace('`tests/prescan-iac.test.mjs`', 'the iac test'), text), /names tests\/prescan-iac\.test\.mjs/);
  assert.throws(() => checkV11Closed(roadmap, text, () => false), /exists/);
  assert.throws(() => checkRoadmap(roadmap, text.replace(/dbt\s+models\s+and\s+sources/gi, 'dbt things')), /names dbt models and sources/);
  assert.throws(() => checkRoadmap(roadmap, text.replace(/compose\s+services/gi, 'containers')), /names compose services/);
});

test('r8 both the README cost section and the evals README benchmark section link BENCHMARK.md, and each link resolves', () => {
  checkBenchmarkLinks(readReadme(), readFileSync(EVALS_README, 'utf8'));
});

test('r9 the benchmark link check fails on a dropped link, a link that does not resolve and a missing evals README section', () => {
  const text = readReadme();
  const evals = readFileSync(EVALS_README, 'utf8');
  checkBenchmarkLinks(text, evals); // the unbroken pair passes, so each failure below is the edit's
  const top = linksTo(section(text, 'Cost'), 'BENCHMARK.md')[0];
  assert.throws(() => checkBenchmarkLinks(text.replaceAll(`](${top})`, ']'), evals), /README cost section links BENCHMARK\.md/);
  assert.throws(() => checkBenchmarkLinks(text.replaceAll(`](${top})`, `](${top.replace('BENCHMARK.md', 'benchmark/BENCHMARK.md')})`), evals), /README link .* resolves/);
  assert.throws(() => checkBenchmarkLinks(text, evals.replace(/\]\(BENCHMARK\.md\)/g, ']')), /evals README benchmark section links BENCHMARK\.md/);
  assert.throws(() => checkBenchmarkLinks(text, evals.replace(/\]\(benchmark\/CANDIDATES\.md\)/g, '](CANDIDATES.md)')), /evals README link CANDIDATES\.md resolves/);
  assert.throws(() => checkBenchmarkLinks(text, evals.replace('## Benchmark against other plugins', '## Elsewhere')), /Benchmark against other plugins/);
  assert.throws(() => checkBenchmarkLinks(text, evals, () => false), /resolves/);
});

test('r10 the committed example viewer embeds the current viewer script, with the flow player; a viewer without the player or an older script fails the check', () => {
  const html = readFileSync(join(ROOT, VIEWER), 'utf8');
  checkCommittedViewerIsCurrent(html);
  assert.throws(() => checkCommittedViewerIsCurrent(html.replaceAll('Play on graph', 'Play')), /lacks Play on graph/);
  assert.throws(() => checkCommittedViewerIsCurrent(html.replaceAll('FLOW_TICK_MS', 'TICK_MS')), /lacks FLOW_TICK_MS/);
  const shipped = readFileSync(join(ROOT, 'assets', 'viewer', 'viewer.js'), 'utf8');
  assert.throws(() => checkCommittedViewerIsCurrent(html, `${shipped}\n// a later change\n`), /older viewer\.js/);
});

// --- r11: the README says how to run the pipeline where /plugin install is unavailable --------------------------------
// A cloud session or a headless container clones the plugin and drives scripts/pipeline.mjs itself: plan, then the
// explorer briefs, finish, the synthesizer brief, render. The section names each step and the agent files it follows.
const checkNoInstallSection = (text) => {
  const heading = text.match(/^## .*without `?\/plugin install`?.*$/im)?.[0];
  assert.ok(heading, 'the README has a "## ... without /plugin install" section');
  const body = section(text, heading.slice(3)).replace(/\s+/g, ' ');
  for (const step of ['plan', 'finish', 'render']) {
    assert.match(body, new RegExp(`pipeline\\.mjs ${step}\\b`), `the section names pipeline.mjs ${step}`);
  }
  assert.ok(body.includes('git clone'), 'the section says to clone the plugin');
  for (const agent of ['agents/archmap-explorer.md', 'agents/archmap-synthesizer.md']) {
    assert.ok(body.includes(agent), `the section names ${agent}`);
    assert.ok(existsSync(join(ROOT, agent)), `${agent} exists`);
  }
  assert.match(body, /general-purpose/, 'the section says the briefs go to general-purpose agents');
  return body;
};

// --- r12: the design notes describe the BF8 viewer, and the changelog's Unreleased section lists its fixes ----------
// The viewer section of docs/design.md names each behaviour of the readable, grouped overview; the Unreleased section of
// CHANGELOG.md (up to the next version heading) carries one line per fix.
const DESIGN = join(ROOT, 'docs', 'design.md');
const CHANGELOG = join(ROOT, 'CHANGELOG.md');
const checkDesignViewer = (design) => {
  const viewer = section(design, '7. Viewer').replace(/\s+/g, ' ');
  for (const [name, re] of [
    ['per-view layout', /per-view layouts?/i],
    ['the optional views key of the layout file', /`views`/],
    ['edge aggregation', /aggregat(?:e|ed|es|ion)\b.*\bedges?|\bedges?\b.*\baggregat/i],
    ['verified, inferred and mixed edge styling', /verified.*inferred.*mixed/i],
    ['grouping by the folder of node paths', /group(?:s|ed|ing)?\b.*\bfolder/i],
    ['groups open collapsed, one at a time', /collapsed/i],
    ['the Show all control', /Show all N relations/],
    ['the per-view layout contents (positions and grouped states, not pins)', /one layout per view id \(node, zone and edge positions, and the grouped states\)/],
    ['a pin in graph not carrying into the views', /pin in `graph` does not carry into the views/],
    ['the always-shown lines and the capped others', /always shown; only the other lines are capped at `LINE_SHOW_MAX`/],
    ['the shared owner resolver', /scripts\/lib\/owner\.mjs/],
    ['the wide figure panel with a dock slot', /80vw/],
    ['the coverage and sources section', /coverage and sources/i],
    ['the figure camera (BF9)', /Figure camera/],
    ['one layout unit as one CSS pixel at 100%', /One layout unit is one CSS pixel at 100%/],
    ['Fit on both axes, capped at 100%', /Fit shows the whole drawing on both axes and is capped at 100%/],
    ['zoom at the cursor and the drag threshold', /zoom at the cursor.*4px threshold/i],
    ['the zoom keys', /`0` is 100%, and `1` or `f` is Fit/],
    ['roving focus', /roving focus/i],
    ['the print rules', /print stylesheet/i],
  ]) assert.match(viewer, re, `the design's viewer section names ${name}`);
  return viewer;
};
// The body of the section that starts at `from` (a heading line), up to the next '## [' heading, and where that next
// heading starts (-1 at the end of the file).
const changelogSection = (changelog, from) => {
  const rest = changelog.slice(from + 1);
  const end = rest.indexOf('\n## [', 3);
  return { body: end < 0 ? rest : rest.slice(0, end), next: end < 0 ? -1 : from + 1 + end };
};
// The BF8 entries live under Unreleased until a release moves them under the new version heading, and stay under that
// heading when later entries open Unreleased again. The section that holds them is the first one, in file order from
// Unreleased on, whose list items name the per-view layouts; where it starts is -1 when none does.
const bf8At = (changelog) => {
  for (let at = changelog.indexOf('\n## [Unreleased]'); at >= 0; ) {
    const { body, next } = changelogSection(changelog, at);
    if (/^- /m.test(body) && /per-view layouts?/i.test(body)) return at;
    at = next;
  }
  return -1;
};
const checkUnreleased = (changelog) => {
  const start = changelog.indexOf('\n## [Unreleased]');
  assert.ok(start >= 0, 'the changelog has an Unreleased section');
  const holder = bf8At(changelog);
  let body = holder < 0 ? '' : changelogSection(changelog, holder).body;
  body = body.replace(/\s+/g, ' ');
  for (const [name, re] of [
    // BF9: figure scale, zoom and pan (the BF8 entries moved under the 1.3.2 heading at its release)
    ['zoom and pan input', /zoom at the cursor/i],
    ['the zoom keys', /`\+`, `-`, `0`, `1` and `f`/],
    ['reveal and the per-view camera', /keeps its own camera/i],
    ['the print stylesheet', /print stylesheet/i],
    ['roving focus', /roving focus/i],
    ['the standard figure size', /one layout unit is one CSS pixel/i],
    ['Fit capped at 100%', /capped at 100%/i],
    ['the ER aspect bound', /aspect bound/i],
    ['sparse re-compaction', /re-compacted/i],
    ['readable text and contrast', /at least 11px/i],
    ['badges clear of boxes', /clear of box edges/i],
    ['the dark-theme edge shade', /edge shade/i],
    ['landing below the sticky nav', /below the sticky nav/i],
    ['zone boxes fitting their labels', /fits its label/i],
  ]) assert.match(body, re, `the Unreleased section lists ${name}`);
  return body;
};

// The section that holds the BF8 entries: where it starts (its '\n## [' heading) and its body including the heading line.
const entriesHolder = (changelog) => {
  const at = bf8At(changelog);
  return { at, body: changelogSection(changelog, at).body };
};
// The entries under that heading, without the heading line.
const entriesOf = (changelog) => {
  const { body } = entriesHolder(changelog);
  return body.slice(body.indexOf('\n') + 1);
};
// The changelog with the entries removed from the section that holds them, its heading kept.
const emptyEntries = (changelog) => {
  const { at, body } = entriesHolder(changelog);
  return changelog.slice(0, at + 1 + body.indexOf('\n')) + '\n' + changelog.slice(at + 1 + body.length);
};

test('r12 docs/design.md describes per-view layout, edge aggregation, folder grouping and the Show all control, and CHANGELOG Unreleased lists the BF8 fixes', () => {
  const design = readFileSync(DESIGN, 'utf8');
  const changelog = readFileSync(CHANGELOG, 'utf8');
  checkDesignViewer(design);
  checkUnreleased(changelog);
  // a design without the control, or a changelog with an empty Unreleased section, fails the check
  assert.throws(() => checkDesignViewer(design.replaceAll('Show all N relations', 'Show more')), /Show all control/);
  // the negative case empties the section that holds the entries: Unreleased, or the first version heading after it once a release moved them
  const emptied = emptyEntries(changelog);
  assert.notEqual(emptied, changelog, 'the negative case removed the entries');
  assert.throws(() => checkUnreleased(emptied), /Unreleased section lists/);
});

test('r12b the changelog check follows the entries when a release moves them under the new version heading (BF8-R6)', () => {
  const entries = entriesOf(readFileSync(CHANGELOG, 'utf8'));
  assert.match(entries, /^- /m, 'the changelog holds entries to move');
  const doc = (body) => `# Changelog\n\n## [Unreleased]\n\n## [9.9.9] - 2099-01-01\n${body}\n## [1.0.0] - 2000-01-01\n\n### Added\n- an older entry about per-view layouts, aggregation, the Show all N relations control and lockfile counts\n`;
  checkUnreleased(doc(entries)); // entries under the new first version heading, Unreleased empty: still passes
  // the older sections are not scanned for the entries: with the new heading emptied too, the check fails
  assert.throws(() => checkUnreleased(doc('')), /Unreleased section lists/);
});

test('r11 the README has a section on running the pipeline without /plugin install that names pipeline.mjs plan, finish and render, the clone and the agent files', () => {
  const text = readReadme();
  checkNoInstallSection(text);
  const heading = text.match(/^## .*without `?\/plugin install`?.*$/im)[0];
  assert.throws(() => checkNoInstallSection(text.replace(heading, '## Elsewhere')), /without \/plugin install/);
  assert.throws(() => checkNoInstallSection(text.replace(/pipeline\.mjs finish/g, 'pipeline.mjs end')), /pipeline\.mjs finish/);
  assert.throws(() => checkNoInstallSection(text.replace(/agents\/archmap-synthesizer\.md/g, 'agents/x.md')), /archmap-synthesizer/);
});

// --- r13: the committed layout is current (P20-R64) ------------------------------------------------------------------
// layout.mjs is seeded by design: the previous layout is its seed. So the committed layout is current exactly when
// laying out the committed model, seeded with it, reproduces it byte for byte.
const checkCommittedLayoutIsCurrent = async (layoutText) => {
  const { layoutModel } = await import('../scripts/layout.mjs');
  const model = JSON.parse(readFileSync(join(ROOT, 'docs', 'architecture', 'architecture.model.json'), 'utf8'));
  const fresh = `${JSON.stringify(await layoutModel(model, { layout: JSON.parse(layoutText) }), null, 2)}\n`;
  assert.ok(fresh === layoutText, 'docs/architecture/architecture.layout.json is what scripts/layout.mjs writes for the committed model seeded with it; re-run it and commit the result');
};

test('r13 laying out the committed model seeded with the committed layout reproduces architecture.layout.json byte for byte; a moved node fails the check', async () => {
  const text = readFileSync(join(ROOT, 'docs', 'architecture', 'architecture.layout.json'), 'utf8');
  await checkCommittedLayoutIsCurrent(text);
  const moved = JSON.parse(text);
  const [first] = Object.keys(moved.graph.nodes);
  moved.graph.nodes[first].x += 1000;
  await assert.rejects(() => checkCommittedLayoutIsCurrent(`${JSON.stringify(moved, null, 2)}\n`), /re-run it and commit/);
});

// --- r14: the committed self-map names the project and its public repository (BUG-145-1t1, BUG-146-1t1), at a
// commit of this history that is not older than the v1.4.0 release (BUG-147-1t1).
const V140 = '52dec83c32498c1787f740138e0e29ff7770b70a';
const git = (...args) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
const isAncestor = (a, b) => git('merge-base', '--is-ancestor', a, b).status === 0;
const checkSelfMapCommit = (commit) => {
  assert.match(commit, /^[0-9a-f]{40}$/, 'the self-map records a full commit');
  assert.ok(isAncestor(commit, 'HEAD'), `the self-map commit ${commit} is an ancestor of HEAD`);
  assert.ok(isAncestor(V140, commit), `the self-map commit ${commit} is not older than v1.4.0`);
};
const REPO_URL = 'https://github.com/AleksandarBisevac/claude-archmap';
const checkSelfMapIdentity = (model, html) => {
  assert.equal(model.meta.project, 'archmap', 'the self-map names its project archmap');
  assert.equal(model.meta.repoUrl, REPO_URL, 'the self-map links its evidence to the public repository');
  assert.match(html, /<title>archmap · architecture map<\/title>/, 'the committed viewer title names archmap');
  assert.ok(html.includes(REPO_URL), 'the committed viewer is rendered from the model that carries repoUrl');
  const overlay = html.match(/<script\b[^>]*id="archmap-issues"[^>]*>([\s\S]*?)<\/script>/)?.[1].trim() ?? '';
  assert.ok(['', 'null'].includes(overlay), 'the committed viewer carries no issues overlay');
};

test('r14 the committed self-map has project archmap and the GitHub repoUrl, and its viewer is rendered from it without an issues overlay', () => {
  const model = readCommittedModel();
  const html = readFileSync(join(ROOT, VIEWER), 'utf8');
  checkSelfMapIdentity(model, html);
  assert.ok(!model.entities.some((e) => /^sqlite_/i.test(e.name)), 'BUG-154-n05: the catalogue of SQLite is no entity of archmap');
  assert.throws(() => checkSelfMapIdentity({ ...model, meta: { ...model.meta, project: 'repo' } }, html), /names its project archmap/);
  assert.throws(() => checkSelfMapIdentity({ ...model, meta: { ...model.meta, repoUrl: undefined } }, html), /links its evidence/);
  assert.throws(() => checkSelfMapIdentity(model, `${html}<script type="application/json" id="archmap-issues">{"issues":[]}</script>`), /no issues overlay/);
});

// What r15 does with the clone it runs in: a clone with history runs the check; a shallow clone (or an export without
// .git) skips it locally, but fails when CI is set, because a CI that cannot run r15 would never notice a stale commit.
const selfMapHistoryVerdict = (isShallowOutput, ci) => {
  if (isShallowOutput === 'false') return 'run';
  return ci ? 'fail' : 'skip';
};

// What the r15 test does with a verdict: a 'fail' fails the test itself (not only the helper), a 'skip' is returned to
// the caller to skip, a 'run' checks the committed commit.
const runSelfMapHistoryCheck = (isShallowOutput, ci) => {
  const verdict = selfMapHistoryVerdict(isShallowOutput, ci);
  assert.notEqual(verdict, 'fail', 'CI must check out the full history (fetch-depth: 0 with tags) so r15 runs instead of skipping');
  if (verdict === 'skip') return 'skip';
  checkSelfMapCommit(readCommittedModel().meta.commit);
  assert.throws(() => checkSelfMapCommit('549c3c35bb9e0815db4fc2c67b98d8d6b2f3598f'), /not older than v1\.4\.0/);
  return 'run';
};

test('r15 the committed self-map commit is an ancestor of HEAD and not older than v1.4.0; the 1.1.0 commit fails the check', (t) => {
  if (runSelfMapHistoryCheck(git('rev-parse', '--is-shallow-repository').stdout.trim(), process.env.CI) === 'skip') t.skip('needs the full git history');
});

test('r15 fails on a shallow clone when CI is set, and ci.yml\'s checkout has fetch-depth 0', () => {
  assert.equal(selfMapHistoryVerdict('true', 'true'), 'fail', 'a shallow clone fails r15 in CI');
  assert.equal(selfMapHistoryVerdict('', 'true'), 'fail', 'a clone without history fails r15 in CI');
  assert.equal(selfMapHistoryVerdict('true', undefined), 'skip', 'a shallow clone still skips r15 outside CI');
  assert.equal(selfMapHistoryVerdict('true', ''), 'skip', 'an empty CI variable is not CI');
  assert.equal(selfMapHistoryVerdict('false', 'true'), 'run', 'a full clone runs r15 in CI');
  // R26: r15 itself, not only the verdict, fails on a fail verdict, and does not fail on a skip
  assert.throws(() => runSelfMapHistoryCheck('true', 'true'), /full history/, 'r15 fails on a shallow clone in CI');
  assert.throws(() => runSelfMapHistoryCheck('', 'true'), /full history/, 'r15 fails on a clone without history in CI');
  assert.equal(runSelfMapHistoryCheck('true', undefined), 'skip', 'r15 skips on a shallow clone outside CI');
  const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  // R25: the step's own lines only; the next step (a line opening with "- ") ends it
  const checkout = ci.match(/uses:\s*actions\/checkout@[^\n]*\n((?:(?![ \t]*- )[ \t]+[^\n]*\n?)*)/)?.[1] ?? '';
  assert.doesNotMatch(checkout, /setup-node|node-version/, 'the checkout step captured the step after it');
  assert.match(checkout, /^\s*fetch-depth:\s*0\s*$/m, 'ci.yml checks out with fetch-depth: 0');
  assert.match(checkout, /^\s*fetch-tags:\s*true\s*$/m, 'ci.yml checks out with tags');
});

// --- r16 to r20: the page a visitor reads first: hero, install, comparison, cost summary, privacy, vendored ELK ------
const DEMO = 'https://aleksandarbisevac.github.io/claude-archmap/';
const flatten = (s) => s.replace(/\s+/g, ' ');
const lineOf = (text, needle) => text.split('\n').findIndex((l) => l.includes(needle)) + 1;
const attr = (tag, name) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];

const checkHero = (text) => {
  const hero = text.slice(0, text.indexOf('\n## '));
  const lines = hero.split('\n').filter((l) => l.trim() !== '');
  assert.equal(lines[0], '# archmap', 'the README opens with the name');
  assert.match(lines[1], /file:line.*offline HTML.*git diffs/, 'a one-line pitch follows the name');
  const links = Object.fromEntries([...lines[2].matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(Object.keys(links), ['Live demo', 'Install', 'How it works', 'Changelog'], 'the link row follows the pitch');
  assert.equal(links['Live demo'], DEMO, 'the link row names the live demo');
  const anchors = [...text.matchAll(/^##+ (.*)$/gm)].map((m) => `#${m[1].toLowerCase().replace(/[^\w\- ]/g, '').replace(/ /g, '-')}`);
  assert.ok(anchors.includes(links.Install), 'the Install link is the anchor of a section');
  for (const name of ['How it works', 'Changelog']) assert.ok(existsSync(join(ROOT, links[name])), `the ${name} link resolves`);
  const badges = [...hero.matchAll(/\[!\[[^\]]+\]\(([^)]+)\)\]\([^)]+\)/g)].map((m) => m[1]);
  assert.ok(badges.length >= 1 && badges.length <= 5, `one to five badges with alt text and a link, not ${badges.length}`);
  assert.equal([...hero.matchAll(/!\[/g)].length, badges.length, 'every Markdown image of the hero is a badge');
  for (const [name, re] of [['CI', /ci\.yml/], ['release', /release/], ['license', /license/i], ['Node', /node/i]]) assert.ok(badges.some((b) => re.test(b)), `a ${name} badge`);
  const linked = hero.match(/<a href="([^"]+)">\s*<picture>([\s\S]*?)<\/picture>\s*<\/a>/);
  assert.ok(linked, 'a picture element inside a link');
  assert.equal(linked[1], DEMO, 'the picture links to the live demo');
  for (const scheme of ['dark', 'light']) {
    const source = (linked[2].match(/<source\b[^>]*>/g) ?? []).find((x) => x.includes(`prefers-color-scheme: ${scheme}`));
    assert.equal(source && attr(source, 'srcset'), `docs/media/graph-${scheme}.png`, `the picture has a ${scheme} source from docs/media`);
  }
  // every picture of the page has alt text and a committed file
  const imgs = text.match(/<img\b[^>]*>/g) ?? [];
  assert.ok(linked[2].includes('<img'), 'the picture has an img');
  for (const img of imgs) {
    assert.ok((attr(img, 'alt') ?? '').length > 20, `alt text that describes the picture: ${img}`);
    assert.ok(attr(img, 'src')?.startsWith('docs/media/') && existsSync(join(ROOT, attr(img, 'src'))), `a committed picture: ${img}`);
  }
};

const INSTALL_LINES = ['/plugin marketplace add AleksandarBisevac/claude-plugins', '/plugin install archmap@quality-gates'];
const checkInstall = (text) => {
  const install = section(text, 'Install').split('\n');
  const at = [...INSTALL_LINES, '/archmap:build'].map((l) => install.indexOf(l));
  assert.ok(at.every((i) => i > 0), 'the Install section has the two marketplace lines and /archmap:build, each on its own line');
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'in the order they are typed');
  assert.ok(lineOf(text, '## Install') + at[2] <= 60, '/archmap:build comes within the first 60 lines');
};

// A cell of the comparison is the cell of docs/design.md section 14.1, so the README claims nothing the research did not record.
const COMPARED = ['ER fields/PK/FK', 'Sequences', 'Evidence', 'Issues overlay', 'Incremental', 'Stable layout'];
// The two benchmarked tools that section 14.1 does not list: each cell with the BENCHMARK.md words it is taken from, in the
// tool's own section or, for the issues layer, in the sentence about every candidate. `n/s` cells have no such words.
const NO_ISSUES = /No candidate produces an issues layer/;
const BENCHMARKED = {
  'oh-my-mermaid': {
    'ER fields/PK/FK': ['n/s'],
    Sequences: ['on one of three repositories', /It drew sequence diagrams on one repository/],
    Evidence: ['paths in element descriptions', /element descriptions that carry paths/],
    'Issues overlay': ['no', NO_ISSUES],
    Incremental: ['n/s'],
    'Stable layout': ['n/s'],
  },
  'cc-codemaps': {
    'ER fields/PK/FK': ['tables and fields, as text', /a data file with every table and its fields/],
    Sequences: ['numbered steps, as text', /a flows file with numbered steps/],
    Evidence: ['file or folder per component', /each row names its implementing file or folder/],
    'Issues overlay': ['no', NO_ISSUES],
    Incremental: ['n/s'],
    'Stable layout': ['no diagram', /It renders no diagram/],
  },
};
const checkBenchmarkedRows = (ours, rows, benchmark) => {
  const intro = benchmark.slice(0, benchmark.indexOf('\n## '));
  for (const [tool, cellsOf] of Object.entries(BENCHMARKED)) {
    assert.ok(intro.includes(`\`${tool}\``), `BENCHMARK.md names ${tool} as a candidate`);
    const at = benchmark.indexOf(`\n### ${tool}\n`);
    assert.ok(at >= 0, `BENCHMARK.md has a section on ${tool}`);
    const own = flatten(benchmark.slice(at + 1).split(/\n##+ /)[0]);
    assert.deepEqual(Object.keys(cellsOf), COMPARED, `${tool}: every compared column is pinned`);
    for (const [c, [value, words]] of Object.entries(cellsOf)) {
      assert.equal(rows.get(tool)[column(ours.header, c)], value, `${tool}: the ${c} cell is BENCHMARK.md's`);
      if (value === 'n/s') continue;
      assert.match(words === NO_ISSUES ? flatten(benchmark) : own, words, `${tool}: BENCHMARK.md carries the words behind the ${c} cell`);
    }
  }
};
const checkComparison = (text, design = readFileSync(DESIGN, 'utf8'), benchmark = readFileSync(join(EVALS_DIR, 'BENCHMARK.md'), 'utf8')) => {
  const why = section(text, 'Why archmap');
  assert.ok(why.includes('2026-10-28') && why.includes('docs/design.md') && linksTo(why, 'BENCHMARK.md').length >= 1, 'the comparison is dated and names its two sources');
  assert.doesNotMatch(why, /★|\bstars?\b/i, 'no star counts');
  const theirs = table(design.slice(design.indexOf('### 14.1')), 'Item');
  const ours = table(why, 'Tool');
  const nameOf = (c) => c.match(/^\[([^\]]+)\]/)?.[1] ?? c.replace(/ \(official.*$/, '');
  const rows = new Map(ours.rows.map((r) => [nameOf(r[0]), r]));
  for (const d of theirs.rows) {
    const r = rows.get(nameOf(d[0]));
    assert.ok(r, `the comparison has ${nameOf(d[0])}`);
    for (const c of COMPARED) assert.equal(r[column(ours.header, c)], d[column(theirs.header, c)].replaceAll('**', ''), `${nameOf(d[0])}: the ${c} cell is the design's`);
    rows.delete(nameOf(d[0]));
  }
  assert.deepEqual([...rows.keys()], ['**archmap**', 'oh-my-mermaid', 'cc-codemaps'], 'the other rows are archmap and the two benchmarked tools section 14.1 does not list');
  checkBenchmarkedRows(ours, rows, benchmark);
};

// The three-row summary is derived from the full table of the evals README: the range of the rows each line covers.
const checkCostSummary = (text, evalsReadme = readEvalsReadme()) => {
  const cost = section(text, 'Cost');
  assert.ok(cost.includes('](skills/architecture-map/evals/README.md#what-a-build-costs)'), 'the summary links the full table');
  assert.ok(!text.includes('\n## What a build costs'), 'the full table is not in the README');
  const full = table(section(evalsReadme, 'What a build costs'), 'Eval');
  const { header, rows } = table(cost, 'Run');
  assert.equal(rows.length, 3, 'the README keeps a three-row cost summary');
  const range = (want, name) => {
    const nums = full.rows.filter((r) => want.test(r[0])).flatMap((r) => r[column(full.header, name)].match(/\d+(?:\.\d+)?/g) ?? []);
    return nums.length ? span([...new Set(nums)], name === 'Orchestrator turns' ? '' : ' USD') : '-';
  };
  for (const [i, label, want] of [[0, /evals 1, 4 and 5/, /^[145] /], [1, /eval 2/, /^2 /], [2, /^Update/, /^self-build update/]]) {
    assert.match(rows[i][0], label);
    for (const [ours, theirs] of [['With the skill', 'With skill'], ['Same prompt, no skill', 'Baseline, no skill'], ['Orchestrator turns', 'Orchestrator turns']]) {
      assert.equal(rows[i][column(header, ours)], range(want, theirs), `${rows[i][0]}: ${ours} is the range of the full table's rows`);
    }
  }
  const build = rows[0][column(header, 'With the skill')];
  assert.ok(flatten(section(text, 'Install')).includes(`cost ${build}`), 'the quickstart states the cost of a build of the summary');
  const max = full.rows.find((r) => /the committed map/.test(r[0]));
  assert.ok(flatten(cost).includes(`took ${max[column(full.header, 'With skill')]}`), 'the cost of the committed map is the full table\'s');
};

const checkPrivacy = (text) => {
  const privacy = flatten(section(text, 'Privacy'));
  for (const [name, re] of [
    ['what stays local', /stays on your machine.*scripts.*no network request/i],
    ['that agents send code to the model', /agents send code to the model/i],
    ['what --db connects to', /`--db` connects to.*database named by the DSN you pass.*information_schema.*never rows/i],
    ['that the model sees the DSN', /the model sees it/i],
    ['what --publish uploads', /`--publish` uploads.*HTML map.*artifact/i],
    ['that nothing is uploaded without it', /Without `--publish`, nothing is uploaded/i],
  ]) assert.match(privacy, re, `the Privacy section says ${name}`);
};
// "No network request" is a claim about scripts/: no script imports a network module or calls fetch.
const NETWORK = /from '(?:node:)?(?:https?|http2|net|tls|dgram|dns)'|(?:require|import)\('(?:node:)?(?:https?|http2|net|tls|dgram|dns)'\)|^(?!\s*(?:\/\/|\*)).*(?<![\w.$])fetch\(|['"](?:ls-remote|fetch)['"]/m;
const scriptsWithNetwork = () =>
  readdirSync(join(ROOT, 'scripts'), { recursive: true })
    .map((f) => String(f))
    .filter((f) => f.endsWith('.mjs') && !f.includes('prescan')) // the prescan extractors hold the names of calls they look for
    .filter((f) => NETWORK.test(readFileSync(join(ROOT, 'scripts', f), 'utf8')));

const checkVendored = (text) => {
  const req = flatten(section(text, 'Requirements'));
  assert.ok(req.includes('assets/viewer/elk.bundled.js') && existsSync(join(ROOT, 'assets', 'viewer', 'elk.bundled.js')), 'the vendored bundle is named by its path');
  assert.match(req, /minified/, 'it is said to be minified');
  assert.match(req, /EPL-2\.0/, 'its license is named');
  assert.match(req, /Why it is vendored:\*\* .*no `npm install`/, 'the reason it is vendored is given');
  const notice = readFileSync(join(ROOT, 'assets', 'viewer', 'ELK-NOTICE.md'), 'utf8');
  const version = notice.match(/\| Version \| (\d+\.\d+\.\d+)/)?.[1];
  assert.ok(version && req.includes(version), 'the version is the one of ELK-NOTICE.md');
};

test('r16 the README opens with the pitch, the link row with the live demo, at most five badges and a light and dark picture linked to the demo; the install lines and /archmap:build are in the first 60 lines', () => {
  const text = readReadme();
  checkHero(text);
  checkInstall(text);
  assert.throws(() => checkHero(text.replace(`[Live demo](${DEMO})`, '[Live demo](#x)')), /names the live demo/);
  assert.throws(() => checkHero(text.replace(`<a href="${DEMO}">`, '<a href="#x">')), /links to the live demo/);
  assert.throws(() => checkHero(text.replace('srcset="docs/media/graph-dark.png"', 'srcset="x.png"')), /dark source/);
  assert.throws(() => checkHero(text.replace(/alt="[^"]+"/, 'alt=""')), /alt text/);
  const badge = text.match(/^\[!\[CI\].*$/m)[0];
  assert.throws(() => checkHero(text.replace(badge, `${badge}\n${badge}\n${badge}`)), /one to five badges/);
  assert.throws(() => checkInstall(text.replace('## Install', `${'\n'.repeat(40)}## Install`)), /first 60 lines/);
  assert.throws(() => checkInstall(text.replace(INSTALL_LINES[1], '/plugin install other')), /two marketplace lines/);
});

test('r17 every cell of the comparison is the cell of docs/design.md section 14.1 or is backed by BENCHMARK.md, with the date and the sources and no star count', () => {
  const text = readReadme();
  checkComparison(text);
  assert.throws(() => checkComparison(text.replace('no (force layout)', 'no')), /graphify: the Stable layout cell/);
  assert.throws(() => checkComparison(text.replace('| cc-', '| x').replace('[knossos]', '[knossos2]')), /has knossos/);
  assert.throws(() => checkComparison(text.replace('## Why archmap\n', '## Why archmap\n\n90k★\n')), /star counts/);
  // the two benchmarked rows: an altered cell, and a BENCHMARK.md that no longer says what a cell claims
  assert.throws(() => checkComparison(text.replace('| paths in element descriptions | no |', '| paths in element descriptions | yes |')), /oh-my-mermaid: the Issues overlay cell/);
  assert.throws(() => checkComparison(text.replace('| no | n/s | no diagram |', '| no | yes | no diagram |')), /cc-codemaps: the Incremental cell/);
  const benchmark = readFileSync(join(EVALS_DIR, 'BENCHMARK.md'), 'utf8');
  assert.throws(() => checkComparison(text, undefined, benchmark.replace('No candidate produces an issues layer', 'It is one run')), /words behind the Issues overlay cell/);
  assert.throws(() => checkComparison(text, undefined, benchmark.replace('It renders no diagram', 'It draws')), /words behind the Stable layout cell/);
});

test('r18 the README keeps a three-row cost summary that links the full table of the evals README and states its figures', () => {
  const text = readReadme();
  checkCostSummary(text);
  assert.throws(() => checkCostSummary(text.replace('| 2.40 to 2.61 USD |', '| 2.00 to 2.61 USD |')), /With the skill is the range/);
  assert.throws(() => checkCostSummary(text.replace('cost 1.16 to 1.65 USD', 'cost 1.00 USD')), /quickstart states/);
  assert.throws(() => checkCostSummary(text.replaceAll('evals/README.md#what-a-build-costs', 'evals/README.md')), /links the full table/);
});

test('r19 the Privacy section says what stays local, that agents send code to the model, what --db connects to and what --publish uploads, and no script opens a network connection', () => {
  const text = readReadme();
  checkPrivacy(text);
  for (const [from, name] of [['agents send\ncode to the model', /agents send code/], ['no network request', /stays local/], ['`--db` connects to', /--db connects/], ['`--publish` uploads', /--publish uploads/]]) {
    assert.ok(text.includes(from), `the README carries ${from}`);
    assert.throws(() => checkPrivacy(text.replace(from, 'x')), name);
  }
  assert.deepEqual(scriptsWithNetwork(), [], 'no script imports a network module, calls fetch or runs a git network command');
});

test('r20 the README names the vendored minified ELK bundle with its version, its license and why it is vendored', () => {
  const text = readReadme();
  checkVendored(text);
  assert.throws(() => checkVendored(text.replaceAll('EPL-2.0', 'a license')), /its license/);
  assert.throws(() => checkVendored(text.replace('Why it is vendored', 'Note')), /reason it is vendored/);
});

// --- r21: the always-on token cost has a record in the repo ----------------------------------------------------------
// The figures are the output of `claude plugin details`, which the suite cannot run; the check holds the README to the
// recorded total, the record to its own rows and the rows to the components on disk.
const pluginManifestVersion = () => JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
const checkAlwaysOn = (text, evalsReadme = readEvalsReadme(), manifestVersion = pluginManifestVersion) => {
  const record = section(evalsReadme, 'Always-on token cost');
  const total = Number(flatten(record).match(/(\d+) tokens in total/)?.[1]);
  const { rows } = table(record, 'Component');
  const names = (dir) => readdirSync(join(ROOT, dir)).map((f) => f.replace(/\.md$/, ''));
  assert.deepEqual(rows.map((r) => r[0].replaceAll('`', '')).sort(), ['skills', 'agents', 'commands'].flatMap(names).sort(), 'one row per skill, agent and command');
  const sum = rows.reduce((n, r) => n + Number(r[1]), 0);
  assert.ok(Math.abs(sum - total) <= 5 * rows.length, `the rows add up to ${sum}, the total ${total} within their rounding to tens`);
  const adds = flatten(section(text, 'What it adds'));
  assert.equal(Number(adds.match(/about (\d+) tokens in every session/)?.[1]), Math.round(total / 10) * 10, 'the README states the recorded total, rounded to tens');
  assert.ok(adds.includes('](skills/architecture-map/evals/README.md#always-on-token-cost)'), 'the README links the record');
  // The measurement names its command, date and versions, and the README names the same two versions.
  const flat = flatten(record);
  const measured = flat.match(/estimates `([^`]*plugin details[^`]*)` printed on (\d{4}-\d{2}-\d{2}) for plugin version (\d+\.\d+\.\d+) with Claude Code (\d+\.\d+\.\d+): (\d+) tokens in total/);
  assert.ok(measured, 'the record names its command, date, plugin version and Claude Code version');
  assert.equal(Number(measured[5]), total, 'the record states one total');
  const [, , , pluginVersion, claudeVersion] = measured; // [0] is the match, then command, date
  // R68: a release bumps plugin.json; the figure is of the version it was measured on, so a bump flags it as stale until it is measured again
  assert.equal(pluginVersion, manifestVersion(), 'the always-on measurement is of the plugin version plugin.json carries: measure again after a version bump');
  assert.match(adds, new RegExp(`plugin version ${pluginVersion.replaceAll('.', '\\.')}\\b`), 'the README names the plugin version of the measurement');
  assert.match(adds, new RegExp(`Claude Code ${claudeVersion.replaceAll('.', '\\.')}\\b`), 'the README names the Claude Code version of the measurement');
};

test('r21 the always-on token cost of the README is the total recorded in the evals README, whose rows are the components on disk', () => {
  const text = readReadme();
  const evals = readEvalsReadme();
  checkAlwaysOn(text);
  assert.throws(() => checkAlwaysOn(text.replace('about 970 tokens', 'about 500 tokens')), /states the recorded total/);
  assert.throws(() => checkAlwaysOn(text, evals.replace('| `architecture-map` | 310 |', '| `architecture-map` | 110 |')), /rows add up/);
  assert.throws(() => checkAlwaysOn(text, evals.replace('| `update` | 50 |\n', '')), /one row per skill/);
  assert.throws(() => checkAlwaysOn(text.replace('Code 2.1.352', 'Code 2.0.0')), /Claude Code version of the measurement/);
  assert.throws(() => checkAlwaysOn(text.replace('plugin version 1.4.0', 'plugin version 1.3.0')), /plugin version of the measurement/);
  assert.throws(() => checkAlwaysOn(text, evals.replace(/printed on\s+2026-12-18/, 'printed')), /names its command, date/);
  // a version bump in plugin.json with no new measurement flags the record
  assert.throws(() => checkAlwaysOn(text, evals, () => '1.5.0'), /measure again after a version bump/);
});
