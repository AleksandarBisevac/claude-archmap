import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The script chain end to end over a temp git copy of the fictional node-api repo, with no LLM: the explorer
// fragments and the synthesizer object are hand-written fixtures (tests/fixtures/e2e/). Nothing from the
// fixture repo is executed; the scripts only read it. Case ids (e1, e2, ...) lead every title.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SCRIPTS = join(ROOT, 'scripts');
const REPO_SRC = join(ROOT, 'tests/fixtures/repos/node-api');
const E2E = join(ROOT, 'tests/fixtures/e2e');

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const run = (script, args, opts = {}) =>
  execFileSync(process.execPath, [join(SCRIPTS, script), ...args], { encoding: 'utf8', ...opts });
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' }).trim();
const ids = (arr) => arr.map((x) => x.id);

const work = mkdtempSync(join(tmpdir(), 'archmap-e2e-'));
const repo = join(work, 'node-api');
const out = join(work, 'out');
mkdirSync(out);
after(() => rmSync(work, { recursive: true, force: true }));
const P = {
  prescan: join(out, 'prescan.json'),
  model: join(out, 'architecture.model.json'),
  layout: join(out, 'architecture.layout.json'),
  html: join(out, 'archmap.html'),
  issues: join(out, 'issues.json'),
  ledger: join(out, 'usage.jsonl'),
};
const GENERATED_AT = '2026-10-29T00:00:00Z';
const ISSUE_TEXT = 'E2E-SECRET-ISSUE-TEXT-should-never-reach-clean-html';

// a step runs a script, asserts it exits 0 (execFileSync throws otherwise) and records a ledger row
const step = (phase, script, args, label) => {
  const t0 = Date.now();
  const stdout = run(script, args);
  run('usage.mjs', ['add', P.ledger, '--phase', phase, '--label', label ?? script, '--tokens', '0',
    '--duration-ms', String(Date.now() - t0)]);
  return stdout;
};

const state = {};

test('e1 prescan, merge, validate --repo, layout and render all exit 0 on the fixture and the clean HTML has no issue text', () => {
  cpSync(REPO_SRC, repo, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'initial');
  state.head1 = git(repo, 'rev-parse', 'HEAD');

  // prescan: areas the fragments refer to are really there
  step('prescan', 'prescan.mjs', [repo, '--out', P.prescan]);
  const pre = readJson(P.prescan);
  assert.equal(pre.commit, state.head1);
  assert.ok(ids(pre.areas).includes('src'), 'prescan finds the src area');

  // merge the hand-written explorer fragments plus the synthesizer object
  step('merge', 'merge.mjs', [join(E2E, 'fragments'), '--out', P.model, '--synth', join(E2E, 'synth.json'),
    '--commit', state.head1, '--project', 'node-api', '--profile', 'balanced', '--generated-at', GENERATED_AT]);
  const model = readJson(P.model);
  assert.equal(model.meta.commit, state.head1);
  assert.deepEqual(Object.keys(model.meta.coverage).sort(), ['books', 'express', 'queues']);
  assert.deepEqual(ids(model.nodes), ['books-api', 'email-queue', 'email-worker', 'library-db', 'orders-api']);

  // every evidence {path, lines} exists in the repo at meta.commit
  const v = run('validate.mjs', [P.model, '--repo', repo]);
  assert.match(v, /^OK: no findings$/m);
  assert.match(v, /evidence: checked/);

  step('layout', 'layout.mjs', [P.model, '--out', P.layout]);
  const layout = readJson(P.layout);
  assert.deepEqual(Object.keys(layout.graph.nodes).sort(), ids(model.nodes));

  // an issues overlay exists beside the model; the default (clean) render must not carry any of it
  writeFileSync(P.issues, JSON.stringify({
    schemaVersion: '1.0',
    issues: [{
      id: 'E2E-01', sev: 'low', category: 'design', title: ISSUE_TEXT, anchor: { node: 'books-api' },
      summary: ISSUE_TEXT, impact: ISSUE_TEXT, fix: ISSUE_TEXT, detail: ISSUE_TEXT,
      evidence: [{ path: 'src/books/books.controller.ts', lines: '5-46' }], source: 'archmap',
    }],
  }));
  run('validate.mjs', [P.model, '--issues', P.issues, '--repo', repo]);
  step('render', 'render.mjs', [P.model, '--layout', P.layout, '--issues', P.issues, '--out', P.html]);
  const html = readFileSync(P.html, 'utf8');
  assert.ok(html.includes('books-api'), 'the model is in the page');
  assert.ok(!html.includes(ISSUE_TEXT), 'issue text leaked into the clean HTML');
  assert.ok(!html.includes('E2E-01'), 'issue id leaked into the clean HTML');
  assert.doesNotMatch(html, /id="archmap-issues"/);
  assert.doesNotMatch(html, /id=["']issues-switch["']/);
});

test('e2 the user locks a node with notes and pins it; a scripted commit is mapped by diffmap to exactly its area, nodes and entity', () => {
  // user-authored: locked + notes in the model, pinned (moved) in the layout
  const model = readJson(P.model);
  const books = model.nodes.find((n) => n.id === 'books-api');
  books.locked = true;
  books.notes = 'Owned by the books team; do not reword.';
  writeFileSync(P.model, JSON.stringify(model, null, 2) + '\n');
  const layout = readJson(P.layout);
  state.pin = { ...layout.graph.nodes['books-api'], x: layout.graph.nodes['books-api'].x + 400, y: 777, pinned: true };
  layout.graph.nodes['books-api'] = state.pin;
  writeFileSync(P.layout, JSON.stringify(layout, null, 2) + '\n');
  state.layoutBefore = readJson(P.layout);

  // scripted change: a new route file and a changed entity file
  writeFileSync(join(repo, 'src/books/reviews.controller.ts'), [
    "import { Body, Controller, Get, Post } from '@nestjs/common';",
    '',
    "@Controller('reviews')",
    'export class ReviewsController {',
    '  @Get()',
    '  list() {',
    '    return [];',
    '  }',
    '',
    '  @Post()',
    '  create(@Body() dto: { text: string }) {',
    '    return dto;',
    '  }',
    '}',
    '',
  ].join('\n'));
  const entityPath = join(repo, 'src/entities/book.entity.ts');
  const before = readFileSync(entityPath, 'utf8');
  const after = before.replace('  @Column()\n  title: string;\n',
    '  @Column()\n  title: string;\n\n  @Column({ nullable: true })\n  isbn?: string;\n');
  assert.notEqual(after, before, 'the scripted entity change applied');
  writeFileSync(entityPath, after);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'add reviews route, book isbn');
  state.head2 = git(repo, 'rev-parse', 'HEAD');
  assert.notEqual(state.head2, state.head1);

  const report = JSON.parse(run('diffmap.mjs', [P.model, '--repo', repo, '--json']));
  assert.equal(report.base, state.head1);
  assert.equal(report.head, state.head2);
  assert.deepEqual(report.files, ['src/books/reviews.controller.ts', 'src/entities/book.entity.ts']);
  assert.deepEqual(report.areas, ['books']);
  assert.deepEqual(report.nodes, ['books-api', 'library-db']);
  assert.deepEqual(report.dependents, ['orders-api']);
  assert.deepEqual(report.entities, ['books']);
  assert.deepEqual(report.sequences, ['list-books']);
  assert.deepEqual(report.uncovered, []);
});

test('e3 update re-merge keeps locked, notes and pinned; unaffected positions are unchanged; meta.commit is the new HEAD', () => {
  const before = readJson(P.model);
  step('merge', 'merge.mjs', [join(E2E, 'update'), '--out', P.model, '--previous', P.model, '--areas', 'books',
    '--commit', state.head2, '--generated-at', GENERATED_AT], 'books');
  const model = readJson(P.model);
  assert.equal(model.meta.commit, state.head2);
  assert.deepEqual(ids(model.nodes), ['books-api', 'email-queue', 'email-worker', 'library-db', 'orders-api', 'reviews-api']);

  // user-authored fields survive
  const books = model.nodes.find((n) => n.id === 'books-api');
  assert.equal(books.locked, true);
  assert.equal(books.notes, 'Owned by the books team; do not reword.');
  // the changed entity is re-analysed; the other areas' elements are carried over untouched
  assert.ok(model.entities.find((e) => e.id === 'books').fields.some((f) => f.name === 'isbn'));
  for (const id of ['orders-api', 'email-queue', 'email-worker']) {
    assert.deepEqual(model.nodes.find((n) => n.id === id), before.nodes.find((n) => n.id === id), id);
  }
  assert.ok(model.edges.some((e) => e.id === 'orders-calls-books'), 'the cross-area edge of an untouched area is kept');
  assert.deepEqual(model.sequences, before.sequences);

  // evidence of the updated model holds at the new HEAD
  run('validate.mjs', [P.model, '--repo', repo]);

  // seeded layout: pinned and unaffected nodes keep their positions
  step('layout', 'layout.mjs', [P.model, '--layout', P.layout, '--out', P.layout], 'update');
  const layout = readJson(P.layout);
  assert.deepEqual(layout.graph.nodes['books-api'], state.pin, 'pinned node is exactly where the user put it');
  for (const id of ['orders-api', 'email-queue', 'email-worker', 'library-db']) {
    assert.deepEqual(layout.graph.nodes[id], state.layoutBefore.graph.nodes[id], `${id} moved`);
  }
  assert.ok(layout.graph.nodes['reviews-api'], 'the new node is placed');

  step('render', 'render.mjs', [P.model, '--layout', P.layout, '--out', P.html], 'update');
  const html = readFileSync(P.html, 'utf8');
  assert.ok(html.includes('reviews-api'));
  assert.ok(html.includes(state.head2));
});

test('e4 the usage ledger has a row per step and prints per-phase totals', () => {
  const rows = readFileSync(P.ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => r.phase),
    ['prescan', 'merge', 'layout', 'render', 'merge', 'layout', 'render']);
  const text = run('usage.mjs', ['print', P.ledger]);
  for (const phase of ['prescan', 'merge', 'layout', 'render']) assert.match(text, new RegExp(phase));
  const json = JSON.parse(run('usage.mjs', ['print', P.ledger, '--json']));
  assert.deepEqual(json.phases.map((p) => [p.phase, p.rows]), [['prescan', 1], ['merge', 2], ['layout', 2], ['render', 2]]);
  assert.equal(json.total.rows, 7);
  assert.equal(json.total.tokens, 0);
  assert.equal(json.total.unknownTokens, 0);
  assert.equal(json.total.unknownDuration, 0);
});

test('e5 the driver chain (pipeline.mjs plan, finish, render) on the fixture passes validate --repo and writes a self-contained HTML', () => {
  const repo5 = join(work, 'node-api-driver');
  cpSync(REPO_SRC, repo5, { recursive: true });
  git(repo5, 'init', '-q');
  git(repo5, 'add', '-A');
  git(repo5, 'commit', '-q', '-m', 'initial');
  const w = join(work, 'driver-work');
  const o = join(work, 'driver-out');
  const drive = (...args) => JSON.parse(run('pipeline.mjs', args));
  const plan = drive('plan', repo5, '--work', w, '--out', o, '--project', 'node-api', '--generated-at', GENERATED_AT);
  assert.equal(plan.exit, 0);
  assert.ok(plan.agents.length > 0, 'plan lists the explorer calls');
  cpSync(join(E2E, 'pipeline/fragments'), join(w, 'fragments'), { recursive: true });
  const finish = drive('finish', '--work', w);
  assert.equal(finish.exit, 0);
  assert.equal(finish.agents[0].subagent_type, 'archmap-synthesizer');
  cpSync(join(E2E, 'synth.json'), join(w, 'synth.json'));
  const render = drive('render', '--work', w);
  assert.equal(render.exit, 0);
  const v = run('validate.mjs', [render.files.model, '--repo', repo5]);
  assert.match(v, /^OK: no findings$/m);
  assert.match(v, /evidence: checked/);
  const html = readFileSync(render.files.html, 'utf8');
  assert.ok(html.includes('books-api'), 'the model is in the page');
  assert.doesNotMatch(html, /\b(?:src|srcset|href)\s*=\s*['"]?\s*(?:https?:)?\/\//i, 'no remote src or href');
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+stylesheet/i, 'scripts and styles are inline');
  assert.doesNotMatch(html.replace(/<script type="application\/json"[\s\S]*?<\/script>/g, ''), /\bfetch\(\s*['"`]https?:/, 'no remote fetch');
});

test('efx1 the whole chain on the fixture writes architecture.files.json at meta.commit and the HTML carries the archmap-files block', () => {
  const repo9 = join(work, 'node-api-files');
  cpSync(REPO_SRC, repo9, { recursive: true });
  git(repo9, 'init', '-q');
  git(repo9, 'add', '-A');
  git(repo9, 'commit', '-q', '-m', 'initial');
  const w = join(work, 'files-work');
  const o = join(work, 'files-out');
  const drive = (...args) => JSON.parse(run('pipeline.mjs', args));
  assert.equal(drive('plan', repo9, '--work', w, '--out', o, '--project', 'node-api', '--generated-at', GENERATED_AT).exit, 0);
  cpSync(join(E2E, 'pipeline/fragments'), join(w, 'fragments'), { recursive: true });
  assert.equal(drive('finish', '--work', w).exit, 0);
  cpSync(join(E2E, 'synth.json'), join(w, 'synth.json'));
  const render = drive('render', '--work', w);
  assert.equal(render.exit, 0);
  const index = readJson(join(o, 'architecture.files.json'));
  assert.equal(index.commit, readJson(render.files.model).meta.commit);
  assert.equal(index.commit, git(repo9, 'rev-parse', 'HEAD'));
  assert.ok(index.dirs.some((d) => d.f.some((f) => f[0] === 'books.controller.ts')), 'the tracked files are listed');
  const html = readFileSync(render.files.html, 'utf8');
  // render.mjs --files is P20.3's: until render.mjs takes the option the driver says the index was not embedded
  const takesFiles = /--files\b/.test(run('render.mjs', ['--help']));
  assert.equal(render.fileIndex.embedded, takesFiles);
  const block = /<script type="application\/json" id="archmap-files">([\s\S]*?)<\/script>/.exec(html);
  if (takesFiles) {
    assert.ok(block, 'the HTML carries the archmap-files block');
    assert.equal(JSON.parse(block[1]).commit, index.commit, 'the embedded index is the sidecar');
  } else assert.equal(block, null, 'render.mjs does not take --files yet: no block');
});

// e6: the mixed fixture (an API, a compose file, a workflow, a Terraform module, a dbt project) through the whole
// no-LLM chain. The one explorer fragment is the API node, the only thing a script cannot name by itself; every
// container, pipeline, resource and dbt element comes from the prescan extractors through merge --extracts.
const MIXED_SRC = join(ROOT, 'tests/fixtures/repos/mixed-platform');
const MIXED_API_FRAGMENT = {
  area: 'misc',
  nodes: [{
    id: 'parcel-api', zone: 'service', kind: 'route-group', title: 'Parcel API', paths: ['src/**'], level: 2,
    role: 'HTTP API that lists parcels and reads one by id.',
    evidence: [{ path: 'src/server.js', lines: '1-17' }],
  }],
  edges: [], entities: [], access: [],
  coverage: ['.github/**', 'src/**'],
};

// one full chain over a fresh git copy of the fixture; returns the bytes of the three artifacts and the checks' output
const runMixedChain = (name) => {
  const mrepo = join(work, `mixed-${name}`);
  const w = join(work, `mixed-${name}-work`);
  const frags = join(w, 'fragments');
  cpSync(MIXED_SRC, mrepo, { recursive: true });
  // fixed dates make the commit id, and so meta.commit, the same in both copies
  const gitFixed = (...args) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: mrepo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: GENERATED_AT, GIT_COMMITTER_DATE: GENERATED_AT } }).trim();
  gitFixed('init', '-q');
  gitFixed('add', '-A');
  gitFixed('commit', '-q', '-m', 'initial');
  const commit = gitFixed('rev-parse', 'HEAD');
  mkdirSync(frags, { recursive: true });
  const f = { prescan: join(w, 'prescan.json'), model: join(w, 'model.json'), layout: join(w, 'layout.json'), html: join(w, 'archmap.html') };

  run('prescan.mjs', [mrepo, '--out', f.prescan]);
  const pre = readJson(f.prescan);
  for (const area of pre.areas) {
    writeFileSync(join(frags, `${area.id}.json`), JSON.stringify(area.id === 'misc'
      ? MIXED_API_FRAGMENT
      : { area: area.id, nodes: [], edges: [], entities: [], access: [], coverage: ['*'] }));
  }
  run('merge.mjs', [frags, '--out', f.model, '--extracts', join(w, 'extracts'), '--repo', mrepo, '--commit', commit,
    '--project', 'parcel-platform', '--profile', 'balanced', '--generated-at', GENERATED_AT]);
  const validated = run('validate.mjs', [f.model, '--repo', mrepo]);
  run('layout.mjs', [f.model, '--out', f.layout]);
  run('render.mjs', [f.model, '--layout', f.layout, '--out', f.html]);
  return { pre, validated, model: readFileSync(f.model, 'utf8'), layout: readFileSync(f.layout, 'utf8'), html: readFileSync(f.html, 'utf8') };
};

test('e6 the mixed fixture goes through prescan, merge, validate --repo, layout and render with nodes of all four new kinds and the API, every element with evidence, byte-identical on a second run', () => {
  const first = runMixedChain('a');
  assert.deepEqual(first.pre.stacks.map((s) => s.id ?? s).sort(), ['containers', 'data-platform', 'iac', 'node-backend', 'pipelines']);
  assert.match(first.validated, /^OK: no findings$/m);
  assert.match(first.validated, /evidence: checked/);

  const model = JSON.parse(first.model);
  const byId = Object.fromEntries(model.nodes.map((n) => [n.id, n]));
  const kindsOf = (re) => model.nodes.filter((n) => re.test(n.kind)).map((n) => n.id);
  // the API the explorer named, and one node of each platform kind, each citing the file it comes from
  assert.ok(byId['parcel-api'], 'the API node');
  assert.deepEqual(model.nodes.filter((n) => n.evidence.some((e) => e.path === 'docker-compose.yml')).map((n) => n.id).sort(), ['api', 'db'], 'containers: the compose services');
  assert.deepEqual(kindsOf(/^pipeline$/), ['parcel-api-ci']);
  assert.deepEqual(kindsOf(/^job$/), ['parcel-api-ci-build-and-push', 'parcel-api-ci-test']);
  assert.deepEqual(kindsOf(/^resource$/), ['aws-db-instance-parcels', 'aws-instance-api', 'aws-vpc-main']);
  assert.deepEqual(kindsOf(/^model$/), ['parcels-by-status', 'stg-parcels']);
  assert.deepEqual(kindsOf(/^source$/), ['parcels-db-parcels']);
  assert.ok(model.edges.some((e) => e.type === 'lineage'), 'dbt lineage edges');
  assert.ok(model.edges.some((e) => e.id === 'aws-instance-api-depends-aws-db-instance-parcels'), 'a Terraform reference edge');
  assert.ok(model.edges.some((e) => e.id === 'parcel-api-ci-build-and-push-depends-parcel-api-ci-test'), 'a workflow needs edge');
  assert.ok(model.entities.some((e) => e.name === 'parcels'), 'the table the code queries');

  // every element carries evidence at a real line (validate --repo checked the lines exist)
  for (const [kind, list] of [['node', model.nodes], ['edge', model.edges], ['entity', model.entities]]) {
    for (const el of list) assert.ok(Array.isArray(el.evidence) && el.evidence.length > 0, `${kind} ${el.id} has evidence`);
  }

  const layout = JSON.parse(first.layout);
  assert.deepEqual(Object.keys(layout.graph.nodes).sort(), ids(model.nodes));
  for (const id of ['parcel-api', 'aws-vpc-main', 'stg-parcels', 'parcel-api-ci']) assert.ok(first.html.includes(id), `${id} is in the page`);

  // a second run over a second copy of the fixture is byte-identical in the model, the layout and the page
  const second = runMixedChain('b');
  assert.equal(second.model, first.model, 'the model is byte-identical');
  assert.equal(second.layout, first.layout, 'the layout is byte-identical');
  assert.equal(second.html, first.html, 'the page is byte-identical');
});

// BUG-13: two `node --test` runs of the suite in one checkout must not disturb each other. Every test works in its
// own mkdtemp directory; these two cases hold that. e7 runs real suite files twice at once, e8 reads the test files
// for the shapes that would share a path between two runs.
const runSuiteFiles = (files) => new Promise((resolve) => {
  // NODE_TEST_CONTEXT marks a process as a child of a running test; left in, `node --test` would run nothing
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  // the reporter is named: a piped child defaults to tap on Node 18, 20 and 22 and to spec only on 24
  const child = spawn(process.execPath, ['--test', '--test-reporter=spec', ...files.map((f) => join(ROOT, 'tests', f))], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.on('data', (d) => { text += d; });
  child.stderr.on('data', (d) => { text += d; });
  child.on('close', (code) => resolve({ code, text }));
});
const fixtureFiles = (dir = join(ROOT, 'tests/fixtures')) => readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? fixtureFiles(join(dir, e.name)) : [join(dir, e.name)])).sort();

test('e7 two concurrent runs of the same suite files both pass and leave tests/fixtures untouched', async () => {
  const files = ['issues.test.mjs', 'usage.test.mjs', 'merge.test.mjs'];
  const before = fixtureFiles().map((f) => [f, readFileSync(f, 'utf8')]);
  const [a, b] = await Promise.all([runSuiteFiles(files), runSuiteFiles(files)]);
  for (const r of [a, b]) assert.match(r.text, /ℹ tests [1-9]\d*\n/, 'the child ran at least one test');
  assert.equal(a.code, 0, `run A went red:\n${a.text.split('\n').filter((l) => /^(not ok|✖)/.test(l)).join('\n')}`);
  assert.equal(b.code, 0, `run B went red:\n${b.text.split('\n').filter((l) => /^(not ok|✖)/.test(l)).join('\n')}`);
  assert.deepEqual(fixtureFiles().map((f) => [f, readFileSync(f, 'utf8')]), before, 'a run changed a fixture');
});

test('e7b a piped child run prints the spec summary line on every Node major, not the tap one', async () => {
  const r = await runSuiteFiles(['issues.test.mjs']);
  assert.equal(r.code, 0, 'the child run is green');
  assert.match(r.text, /ℹ tests [1-9]\d*\n/, 'the spec summary line is there');
  assert.doesNotMatch(r.text, /^# tests /m, 'no tap summary line');
});

test('e8 no test file writes to a path two runs would share: a write target under the checkout, /tmp, or a fixed name under os.tmpdir()', () => {
  const TESTS = join(ROOT, 'tests');
  const writes = /\b(writeFileSync|appendFileSync|mkdirSync|rmSync)\(/;
  // (a copy's first argument is its source, which is only read, so cp and rename are not looked at)
  // the first argument of a write call: a path rooted in the checkout, a literal /tmp path, or join(tmpdir(), '<fixed name>')
  const shared = /\b(writeFileSync|appendFileSync|mkdirSync|rmSync)\(\s*(?:join\(\s*(?:ROOT|SCRIPTS|REPO_SRC|E2E|FIXTURES?)\b|join\(\s*tmpdir\(\)\s*,\s*['"`]|['"`]\/tmp\b|['"`]tests\/)/;
  const bad = [];
  for (const name of readdirSync(TESTS).filter((f) => f.endsWith('.test.mjs')).sort()) {
    readFileSync(join(TESTS, name), 'utf8').split('\n').forEach((line, i) => {
      if (line.includes('// guard-sample') || line.includes('const shared =')) return;
      if (writes.test(line) && shared.test(line)) bad.push(`${name}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(bad, []);
  // the guard can fail: each shape it names is caught
  for (const line of ["writeFileSync(join(ROOT, 'docs/x'), '')", "rmSync(join(tmpdir(), 'archmap-fixed'), {})", "mkdirSync('/tmp/archmap')", "appendFileSync(join(FIXTURES, 'a'), b)"]) { // guard-sample
    assert.ok(shared.test(line), line);
  }
  for (const line of ["writeFileSync(join(work, 'a'), '')", "mkdirSync(join(tmp, 'x'), { recursive: true })", "rmSync(tmp, { recursive: true })"]) { // guard-sample
    assert.ok(!shared.test(line), line);
  }
});
