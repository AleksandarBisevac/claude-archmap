import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Case ids (pc1..pc6) lead every title so the suite prints them first.
// prescan.mjs core: inventory, stack detection, area partitioning, generic recipe.
// Fixture repos are built in os.tmpdir() with `git init`; every name in them is fictional.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PRESCAN = join(ROOT, 'scripts', 'prescan.mjs');

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...args) => execFileSync('git', [...GIT, ...args], { cwd, encoding: 'utf8' });

const tmpDirs = [];
process.on('exit', () => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

// files: { relPath: string|Buffer }. `untracked` paths are written but never `git add`ed; `force`
// paths are added with -f so they are tracked even though .gitignore matches them.
function makeRepo(files, { untracked = [], force = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'archmap-prescan-'));
  tmpDirs.push(dir);
  git(dir, 'init', '-q');
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  // `add -A` leaves .gitignore'd paths out; forced ones go in with -f; held ones are un-staged again.
  git(dir, 'add', '-A');
  if (force.length) git(dir, 'add', '-f', '--', ...force);
  if (untracked.length) git(dir, 'rm', '-q', '--cached', '--', ...untracked);
  git(dir, 'commit', '-q', '-m', 'fixture');
  return dir;
}

// A path that does not exist, derived from a fresh mkdtemp parent so no two runs share the name.
function missingPath() {
  const parent = mkdtempSync(join(tmpdir(), 'archmap-missing-'));
  tmpDirs.push(parent);
  return join(parent, 'missing');
}

const run = (repo, ...extra) => {
  const r = spawnSync(process.execPath, [PRESCAN, repo, ...extra], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};
const scan = (repo, ...extra) => {
  const r = run(repo, ...extra);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

// "**" crosses "/", "*" does not.
const globRe = (g) =>
  new RegExp(
    '^' +
      g
        .split('**')
        .map((p) => p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*'))
        .join('.*') +
      '$',
  );

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
const MIXED = {
  '.gitignore': 'node_modules/\n.venv/\n*.log\n',
  'README.md': '# Fictional shop\n',
  'docker-compose.yml': 'services:\n  api:\n    build: ./api\n',
  '.github/workflows/ci.yml': 'name: ci\non: push\n',
  'api/pyproject.toml': '[project]\nname = "shop-api"\ndependencies = ["fastapi", "sqlalchemy"]\n',
  'api/Dockerfile': 'FROM python:3.12\n',
  'api/app/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
  'api/app/models.py': 'from sqlalchemy import Column\n',
  'api/app/routes.py': 'x = 1\n',
  'api/migrations/0001_init.sql': 'create table t (id int);\n',
  'web/package.json': JSON.stringify({ name: 'shop-web', dependencies: { react: '18.0.0', vite: '5.0.0' } }),
  'web/index.html': '<div id="root"></div>\n',
  'web/src/main.tsx': 'export {};\n',
  'web/src/App.tsx': 'export const App = () => null;\n',
  'web/src/api.ts': 'export const get = () => fetch("/api/items");\n',
  'services/gateway/package.json': JSON.stringify({ name: 'gateway', main: 'src/server.js', dependencies: { express: '4.19.0' } }),
  'services/gateway/src/server.js': 'const express = require("express");\n',
  'services/gateway/src/routes.js': 'module.exports = {};\n',
  'services/gateway/src/util.js': 'module.exports = {};\n',
  'data/shop.sqlite': PNG,
  'data/analytics.duckdb': PNG,
  'assets/logo.png': PNG,
  'node_modules/leftpad/index.js': 'module.exports = 1;\n',
  'web/node_modules/dep/index.js': 'module.exports = 1;\n',
  'api/.venv/lib/site.py': 'x = 1\n',
  'debug.log': 'noise\n',
  'tools/notes.txt': 'untracked but not ignored\n',
};
// web/node_modules is tracked on purpose: a tracked vendored file must still be skipped.
const MIXED_OPTS = { untracked: ['tools/notes.txt'], force: ['web/node_modules/dep/index.js'] };
// What the inventory must keep: text files that are not vendored, ignored, binary or DB files.
const MIXED_SOURCES = Object.keys(MIXED).filter(
  (f) => !/(^|\/)(node_modules|\.venv)\//.test(f) && !/\.(png|sqlite|duckdb|log)$/.test(f),
);

test('pc1 lists files via git ls-files, honouring .gitignore, vendored dirs and binaries', () => {
  const repo = makeRepo(MIXED, MIXED_OPTS);
  const out = scan(repo);
  assert.equal(out.schemaVersion, 1);
  assert.equal(out.commit, git(repo, 'rev-parse', 'HEAD').trim());
  const total = out.areas.reduce((n, a) => n + a.files, 0);
  assert.equal(total, MIXED_SOURCES.length, 'every kept source file is counted in exactly one area');
  const outText = JSON.stringify(out);
  assert.ok(!outText.includes('node_modules'), 'vendored dirs are skipped');
  assert.ok(!outText.includes('debug.log'), 'gitignored files are not inventoried');
});

test('pc2 detects stacks from pyproject/requirements and package.json deps', () => {
  const repo = makeRepo(MIXED, MIXED_OPTS);
  assert.deepEqual(scan(repo).stacks, ['containers', 'node-backend', 'pipelines', 'python', 'ts-frontend']); // the Dockerfile in MIXED names the containers stack, its .github/workflows file the pipelines stack

  const pyOnly = makeRepo({ 'requirements.txt': 'flask\n', 'app.py': 'x = 1\n' });
  assert.deepEqual(scan(pyOnly).stacks, ['python']);

  const nodeOnly = makeRepo({
    'package.json': JSON.stringify({ dependencies: { fastify: '4.0.0' } }),
    'index.js': 'x\n',
  });
  assert.deepEqual(scan(nodeOnly).stacks, ['node-backend']);

  const none = makeRepo({ 'main.go': 'package main\n' });
  assert.deepEqual(scan(none).stacks, []);
});

test('pc3 partitions into at most 8 areas with disjoint globs covering every source file', () => {
  const repo = makeRepo(MIXED, MIXED_OPTS);
  const { areas } = scan(repo);
  assert.ok(areas.length >= 3 && areas.length <= 8, `got ${areas.length} areas`);
  const ids = areas.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length, 'area ids are unique');
  for (const a of areas) {
    assert.ok(a.title && Array.isArray(a.globs) && a.globs.length > 0 && Array.isArray(a.stacks));
  }
  const res = areas.map((a) => ({ a, res: a.globs.map(globRe) }));
  for (const f of MIXED_SOURCES) {
    const hit = res.filter((x) => x.res.some((r) => r.test(f))).map((x) => x.a.id);
    assert.equal(hit.length, 1, `${f} matched by ${JSON.stringify(hit)}`);
  }
  const owner = (f) => res.find((x) => x.res.some((r) => r.test(f))).a;
  // P13.12: an area's stacks are the code stacks plus the platform stacks found inside it; api/ holds a Dockerfile, so it
  // carries containers after python. The web and gateway areas hold no platform file and keep their code stacks only.
  assert.deepEqual(owner('api/app/main.py').stacks, ['python', 'containers']);
  assert.deepEqual(owner('web/src/App.tsx').stacks, ['ts-frontend']);
  assert.deepEqual(owner('services/gateway/src/server.js').stacks, ['node-backend']);
  assert.notEqual(owner('api/app/main.py').id, owner('web/src/App.tsx').id, 'backend and frontend are separate areas');
});

test('pc4 caps a wide repo at 8 areas and splits monorepo workspaces', () => {
  const wide = {};
  for (let i = 0; i < 14; i++) for (let j = 0; j < 4; j++) wide[`mod${String(i).padStart(2, '0')}/f${j}.py`] = `x = ${j}\n`;
  wide['top.py'] = 'x = 1\n';
  const repo = makeRepo(wide);
  const { areas } = scan(repo);
  assert.ok(areas.length <= 8, `got ${areas.length}`);
  const res = areas.map((a) => a.globs.map(globRe));
  for (const f of Object.keys(wide)) {
    assert.equal(res.filter((rs) => rs.some((r) => r.test(f))).length, 1, f);
  }

  const mono = {
    'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
    'packages/alpha/package.json': JSON.stringify({ name: 'alpha', dependencies: { express: '4.0.0' } }),
    'packages/alpha/index.js': 'a\n',
    'packages/alpha/lib.js': 'a\n',
    'packages/beta/package.json': JSON.stringify({ name: 'beta', dependencies: { react: '18.0.0' } }),
    'packages/beta/index.jsx': 'b\n',
    'packages/beta/lib.js': 'b\n',
  };
  const m = scan(makeRepo(mono));
  const globs = m.areas.flatMap((a) => a.globs);
  assert.ok(globs.some((g) => g.startsWith('packages/alpha')), JSON.stringify(globs));
  assert.ok(globs.some((g) => g.startsWith('packages/beta')), JSON.stringify(globs));
  assert.ok(!m.areas.some((a) => a.globs.some((g) => g.startsWith('packages/alpha')) && a.globs.some((g) => g.startsWith('packages/beta'))));
});

test('pc5 lists sqlite and duckdb files in sources without reading them, plus generic hints', () => {
  const repo = makeRepo(MIXED, MIXED_OPTS);
  const out = scan(repo);
  assert.deepEqual(out.sources, [
    { kind: 'duckdb', path: 'data/analytics.duckdb', status: 'found' },
    { kind: 'sqlite', path: 'data/shop.sqlite', status: 'found' },
  ]);
  const g = out.extracts.generic;
  assert.ok(g.entryPoints.includes('api/app/main.py'), JSON.stringify(g.entryPoints));
  assert.ok(g.entryPoints.includes('services/gateway/src/server.js'));
  assert.deepEqual(g.topLevelDirs, ['.github', 'api', 'services', 'tools', 'web']);
  assert.ok(g.containers.includes('docker-compose.yml') && g.containers.includes('api/Dockerfile'));
  assert.deepEqual(g.ci, ['.github/workflows/ci.yml']);
});

test('pc6 output is byte-identical across runs, honours --out and --scope, and plugs in extractors', () => {
  const repo = makeRepo(MIXED, MIXED_OPTS);
  const a = run(repo);
  const b = run(repo);
  assert.equal(a.status, 0);
  assert.equal(a.stdout, b.stdout);
  assert.ok(a.stdout.endsWith('\n'));

  const outDir = mkdtempSync(join(tmpdir(), 'archmap-prescan-out-'));
  tmpDirs.push(outDir);
  const outFile = join(outDir, 'prescan.json');
  const c = run(repo, '--out', outFile);
  assert.equal(c.status, 0);
  assert.equal(readFileSync(outFile, 'utf8'), a.stdout);

  const scoped = scan(repo, '--scope', 'web');
  assert.ok(scoped.areas.every((x) => x.globs.every((g) => g.startsWith('web/'))), JSON.stringify(scoped.areas));
  assert.deepEqual(scoped.stacks, ['ts-frontend']);

  assert.equal(run(missingPath()).status, 2);
});

test('pc7 prescan() runs plug-in extractors (detect/extract) and files their fragment under extracts', async () => {
  const { prescan } = await import(pathToFileURL(PRESCAN).href);
  const repo = makeRepo({ 'a/x.txt': 'hello\n', 'a/y.txt': 'yo\n', 'a/z.txt': 'z\n' });
  const seen = [];
  const plugin = {
    id: 'fake',
    detect: (inv) => inv.files.includes('a/x.txt'),
    extract: (files, read) => {
      seen.push(files.length);
      return { greeting: read('a/x.txt').trim() };
    },
  };
  const off = { id: 'never', detect: () => false, extract: () => assert.fail('must not run') };
  const out = await prescan(repo, { extractors: [plugin, off] });
  assert.deepEqual(out.extracts.fake, { greeting: 'hello' });
  assert.ok(out.stacks.includes('fake') && !out.stacks.includes('never'));
  assert.deepEqual(seen, [3]);
});

// ---------------------------------------------------------------------------------------------
// P10.2: per-area extracts. prescan writes <work>/extracts/<area>.json so the orchestrator never slices JSON.

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const workDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'archmap-work-'));
  tmpDirs.push(d);
  return d;
};
const sliceOf = (repo) => {
  const work = workDir();
  const r = run(repo, '--out', join(work, 'prescan.json'));
  assert.equal(r.status, 0, r.stderr);
  const pre = readJson(join(work, 'prescan.json'));
  return { work, pre, slice: (id) => readJson(join(work, 'extracts', `${id}.json`)) };
};

const LINKED = {
  'api/main.py':
    'from fastapi import FastAPI\nfrom worker.tasks import run\napp = FastAPI()\n\n@app.get("/items/{item_id}")\ndef get_item(item_id):\n    return run(item_id)\n',
  'api/models.py': 'x = 1\n',
  'api/util.py': 'y = 2\n',
  'worker/tasks.py': 'def run(i):\n    return i\n',
  'worker/__init__.py': '',
  'worker/other.py': 'z = 3\n',
  'web/package.json': JSON.stringify({ name: 'web', dependencies: { react: '18.0.0' } }),
  'web/src/api.ts': 'import { base } from "./http";\nexport const getItem = () => fetch("/items/42");\n',
  'web/src/http.ts': 'export const base = "";\n',
  'web/src/App.tsx': 'import { getItem } from "./api";\nexport const App = () => { getItem(); return null; };\n',
};

test('pc8 the import and call edges between areas are listed with source and target file, on both sides', () => {
  const { pre, slice } = sliceOf(makeRepo(LINKED));
  assert.deepEqual(pre.areas.map((a) => a.id).sort(), ['api', 'web', 'worker']);
  for (const a of pre.areas) assert.equal(a.extract, `extracts/${a.id}.json`, 'each area points at its extract file');

  const api = slice('api');
  assert.deepEqual(
    api.links.filter((l) => l.kind === 'import'),
    [{ kind: 'import', dir: 'out', from: 'api/main.py', to: 'worker/tasks.py', other: 'worker' }],
  );
  const worker = slice('worker');
  assert.deepEqual(
    worker.links.filter((l) => l.kind === 'import'),
    [{ kind: 'import', dir: 'in', from: 'api/main.py', to: 'worker/tasks.py', other: 'api' }],
  );

  // the call edge: web fetches a path that an api route serves
  const out = slice('web').links.filter((l) => l.kind === 'http');
  assert.equal(out.length, 1, JSON.stringify(slice('web').links));
  assert.deepEqual([out[0].dir, out[0].other, out[0].via], ['out', 'api', 'GET /items/{item_id}']);
  assert.match(out[0].from, /^web\/src\/api\.ts:2$/);
  assert.match(out[0].to, /^api\/main\.py:5(-\d+)?$/);
  const inn = api.links.filter((l) => l.kind === 'http');
  assert.deepEqual(inn.map((l) => [l.dir, l.other, l.from, l.to]), [['in', 'web', out[0].from, out[0].to]]);

  // edges inside one area are listed too, but as plain "from > to" rows
  assert.deepEqual(slice('web').imports, ['web/src/App.tsx > web/src/api.ts', 'web/src/api.ts > web/src/http.ts']);
});

test('pc9 the explorer agent file plus the area summary is under 12 K characters for every area of every fixture repo; an oversized area keeps every row in its full extract and only the summary is capped', () => {
  const brief = readFileSync(join(ROOT, 'agents', 'archmap-explorer.md'), 'utf8').length;
  for (const name of ['python-api', 'node-api', 'ts-web']) {
    const { pre, slice, work } = sliceOf(join(ROOT, 'tests', 'fixtures', 'repos', name));
    for (const a of pre.areas) {
      const size = readFileSync(join(work, 'extracts', `${a.id}.summary.json`), 'utf8').length;
      assert.ok(brief + size < 12000, `${name}/${a.id}: agent file ${brief} + summary ${size} chars`);
      assert.ok(12000 - (brief + size) >= 400, `${name}/${a.id}: the agent file plus the summary keeps 400 characters of room under 12000: ${12000 - (brief + size)}`);
      assert.equal(slice(a.id).area, a.id);
    }
  }

  const wide = { 'big/package.json': JSON.stringify({ name: 'big', dependencies: { express: '4.0.0' } }), 'big/a.js': 'x\n', 'big/b.js': 'x\n' };
  const lines = ["const express = require('express');", 'const app = express();'];
  for (let i = 0; i < 280; i++) lines.push(`app.get('/route-number-${String(i).padStart(3, '0')}/:id', handlerNumber${i});`);
  wide['big/routes.js'] = lines.join('\n') + '\n';
  for (const d of ['one', 'two']) for (let i = 0; i < 3; i++) wide[`${d}/f${i}.py`] = 'x = 1\n';
  const { slice, pre, work } = sliceOf(makeRepo(wide));
  const id = pre.areas.find((a) => a.globs.some((g) => g.startsWith('big/'))).id;
  const s = slice(id);
  assert.equal(s.routes.length, 280, 'the full extract keeps every route');
  assert.ok(!(s.truncated && s.truncated.routes > 0), `nothing is trimmed from the full extract: ${JSON.stringify(s.truncated)}`);
  const sum = readJson(join(work, 'extracts', `${id}.summary.json`));
  assert.ok(JSON.stringify(sum).length + brief < 12000, `summary is ${JSON.stringify(sum).length} chars`);
  assert.ok(12000 - (JSON.stringify(sum).length + brief) >= 400, `the oversized area keeps 400 characters of room under 12000: ${12000 - (JSON.stringify(sum).length + brief)}`);
  assert.equal(sum.counts.routes, 280, 'the summary counts every route');
  assert.ok(sum.routes.length > 0 && sum.routes.length < 280, `the summary carries the first rows only (${sum.routes.length})`);
});

test('pc10 a merged leftover bucket is named misc (misc-2, misc-3 for more) and its title lists its member directories, never an id joined with plus signs', () => {
  const files = {};
  for (let i = 0; i < 14; i++) for (let j = 0; j < 4; j++) files[`mod${String(i).padStart(2, '0')}/f${j}.py`] = `x = ${j}\n`;
  files['top.py'] = 'x = 1\n';
  const { areas } = scan(makeRepo(files));
  const ids = areas.map((a) => a.id);
  assert.ok(!ids.some((i) => i.includes('+')), ids.join(','));
  assert.equal(new Set(ids).size, ids.length);
  const miscs = areas.filter((a) => /^misc(-\d+)?$/.test(a.id));
  assert.ok(miscs.length >= 1, ids.join(','));
  assert.equal(miscs[0].id, 'misc');
  assert.ok(miscs.length >= 2, `further buckets are misc-2, misc-3: ${ids.join(',')}`);
  for (const [i, a] of miscs.entries()) {
    assert.equal(a.id, i === 0 ? 'misc' : `misc-${i + 1}`, 'misc, misc-2, misc-3 in order');
    const dirs = a.globs.map((g) => g.split('/')[0]).filter((d) => /^mod\d+$/.test(d));
    assert.ok(dirs.length >= 1, `${a.id} holds ${dirs.length} directories`);
    for (const d of dirs) assert.ok(a.title.includes(d), `${a.id}: title ${a.title} lists ${d}`);
  }
});

// ---------------------------------------------------------------------------------------------
// P10.10: prescan writes the full extract for the script and a capped summary for the explorer.

test('pc11 prescan writes extracts/<area>.json in full and extracts/<area>.summary.json with counts per kind, the first rows and the note that entities, relations and queue edges are made by script', () => {
  const brief = readFileSync(join(ROOT, 'agents', 'archmap-explorer.md'), 'utf8').length;
  for (const name of ['python-api', 'node-api', 'ts-web']) {
    const { pre, work } = sliceOf(join(ROOT, 'tests', 'fixtures', 'repos', name));
    for (const a of pre.areas) {
      assert.equal(a.extract, `extracts/${a.id}.json`);
      assert.equal(a.summary, `extracts/${a.id}.summary.json`, `${name}/${a.id}: the area points at its summary`);
      const full = readJson(join(work, a.extract));
      const text = readFileSync(join(work, a.summary), 'utf8');
      assert.ok(text.length + brief < 12000, `${name}/${a.id}: ${text.length} chars`);
      assert.ok(12000 - (text.length + brief) >= 400, `${name}/${a.id}: 400 characters of room under 12000: ${12000 - (text.length + brief)}`);
      const sum = JSON.parse(text);
      assert.equal(sum.area, a.id);
      assert.equal(sum.extract, a.extract, 'the summary names the full extract it summarises');
      assert.match(sum.note, /entities, relations and queue edges[^.]*\bscript\b/i, `${name}/${a.id}: ${sum.note}`);
      const kinds = Object.keys(full).filter((k) => Array.isArray(full[k]) && k !== 'globs' && k !== 'stacks');
      assert.ok(kinds.length >= 3, JSON.stringify(kinds));
      for (const k of kinds) {
        assert.equal(sum.counts[k], full[k].length, `${name}/${a.id}: counts.${k}`);
        if (Array.isArray(sum[k])) {
          assert.ok(sum[k].length <= full[k].length, `${name}/${a.id}: ${k} rows`);
          assert.deepEqual(sum[k], full[k].slice(0, sum[k].length), `${name}/${a.id}: the summary's ${k} are the first rows`);
        }
      }
    }
  }
  // the node fixture's src area: the counts say how much there is although the summary shows less
  const { pre, work } = sliceOf(join(ROOT, 'tests', 'fixtures', 'repos', 'node-api'));
  const src = pre.areas.find((a) => a.id === 'src');
  const sum = readJson(join(work, src.summary));
  assert.ok(sum.counts.routes >= 20 && sum.counts.tables >= 4 && sum.counts.queues >= 1, JSON.stringify(sum.counts));
  // byte-identical across runs
  const again = sliceOf(join(ROOT, 'tests', 'fixtures', 'repos', 'node-api'));
  assert.equal(readFileSync(join(again.work, src.summary), 'utf8'), readFileSync(join(work, src.summary), 'utf8'));
  assert.equal(readFileSync(join(again.work, src.extract), 'utf8'), readFileSync(join(work, src.extract), 'utf8'));
});

test('pc12 file databases opened by path in js and ts (new duckdb.Database, new Database with a database extension, DuckDBInstance.create) and python reach the area extract as store rows with their path, whether or not the file exists', () => {
  const repo = makeRepo({
    'package.json': '{"name":"x","dependencies":{"express":"4"}}',
    'api/db.ts':
      "import duckdb from 'duckdb';\nimport Database from 'better-sqlite3';\n\n" +
      "export const wh = new duckdb.Database('./data/wh.duckdb');\n" +
      "export const cache = new Database('var/cache.db');\n" +
      "export const mem = new duckdb.Database(':memory:');\n" +
      "export const other = new Database('not-a-database.txt');\n" +
      '// const old = new duckdb.Database("data/old.duckdb");\n',
    'api/etl.py': 'import sqlite3\n\nCONN = sqlite3.connect("var/etl.sqlite")\n',
  });
  const out = JSON.parse(execFileSync(process.execPath, [PRESCAN, repo], { encoding: 'utf8' }));
  const rows = [...out.extracts.generic.stores, ...out.extracts.python.stores].map((s) => `${s.kind} ${s.path} ${s.evidence[0].path}:${s.evidence[0].lines}`);
  assert.deepEqual(rows, [
    'duckdb data/wh.duckdb api/db.ts:4',
    'sqlite var/cache.db api/db.ts:5',
    'sqlite var/etl.sqlite api/etl.py:3',
  ]);
  assert.deepEqual(out.sources, [], 'none of the three files is in the repository');
});

// ---------------------------------------------------------------------------------------------
// P10.13: SQL in string literals is a schema: python strings and js/ts template literals give statement rows in the
// owning area's extract, CREATE TABLE statements give tables with their columns, and the summary counts the tables
// that queries name and nothing declares.

test('pc13 SQL in python strings and js/ts template literals reaches the area extract: sqlTables rows per statement, CREATE TABLE as a table with fields and fk, and the summary counts the tables only queries name', () => {
  const repo = makeRepo({
    'tools/etl.py':
      'def run(conn):\n' +
      '    conn.executescript("""\n' +
      '        CREATE TABLE IF NOT EXISTS depots (id INTEGER PRIMARY KEY, name TEXT);\n' +
      '        CREATE TABLE IF NOT EXISTS pallets (id INTEGER PRIMARY KEY, depot_id INTEGER REFERENCES depots(id));\n' +
      '    """)\n' +
      '    conn.execute("INSERT INTO pallets (depot_id) VALUES (1)")\n' +
      '    conn.execute("SELECT * FROM depots d JOIN forklifts f ON f.depot = d.id")\n',
    'api/package.json': '{"name":"api","dependencies":{"express":"4"}}',
    'api/db.js':
      "const rows = await db.query(`\n  SELECT * FROM forklifts\n  WHERE depot = ${depot}\n`);\n" +
      'await db.query(`INSERT INTO shifts (a) VALUES ($1)`, [1]);\n' +
      'await db.query(`DELETE FROM ${table}`);\n' +
      "// await db.query('SELECT * FROM commented_out');\n" +
      "const note = 'select the best from the rest';\n",
  });
  const { pre, slice, work } = sliceOf(repo);
  const rows = (id) => slice(id).sqlTables;
  const all = pre.areas.flatMap((a) => rows(a.id));
  assert.deepEqual(
    all.slice().sort(),
    [
      'depots ddl tools/etl.py:3', 'depots select tools/etl.py:7', 'forklifts select api/db.js:2', 'forklifts select tools/etl.py:7',
      'pallets ddl tools/etl.py:4', 'pallets insert tools/etl.py:6', 'shifts insert api/db.js:5',
    ].sort(),
  );
  const tables = pre.areas.flatMap((a) => slice(a.id).tables.filter((t) => t.orm === 'sql'));
  const pallets = tables.find((t) => t.name === 'pallets');
  assert.deepEqual(pallets.fields, ['id INTEGER pk', 'depot_id INTEGER fk=depots.id']);
  assert.deepEqual([pallets.file, pallets.line], ['tools/etl.py', 4]);
  const area = pre.areas.find((a) => slice(a.id).sqlTables.some((r) => r.startsWith('pallets')));
  const sum = readJson(join(work, area.summary));
  assert.equal(sum.counts.inferredTables, 2, 'forklifts and shifts: queried, declared nowhere (depots and pallets are declared by CREATE TABLE)');
  assert.equal(sum.counts.sqlTables, slice(area.id).sqlTables.length);
  assert.ok(!('inferredTables' in slice(area.id)), 'the full extract holds rows only');
  assert.match(sum.note, /inferred/i);
});

// ---------------------------------------------------------------------------------------------
// P10.14: workspace apps are listed by script, and the partition never folds two of them into one bucket.

const APP_NAMES = ['atlas', 'billing', 'console', 'gateway', 'hub', 'ledger', 'tenant-router', 'web'];
const monorepo = (workspace = { 'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - 'packages/*'\n  - 'packages/kits/*'\n" }) => {
  const files = {
    ...workspace,
    'package.json': JSON.stringify({ name: 'fictional-root', private: true }),
    'README.md': '# Fictional workspace\n',
    'packages/db/package.json': JSON.stringify({ name: '@fict/db' }),
    'packages/db/src/schema.ts': 'export {};\n',
    'packages/db/src/client.ts': 'export {};\n',
    'packages/db/src/index.ts': 'export {};\n',
    'packages/kits/forms/package.json': JSON.stringify({ name: '@fict/forms' }),
    'packages/kits/forms/index.ts': 'export {};\n',
    'infra/main.tf': 'x\n',
    'scripts/release.sh': 'x\n',
  };
  for (const n of APP_NAMES) {
    files[`apps/${n}/package.json`] = JSON.stringify({ name: `@fict/${n}`, dependencies: { express: '4.0.0' } });
    files[`apps/${n}/src/main.ts`] = 'export {};\n';
  }
  files['apps/notes/readme.txt'] = 'a directory that is not a workspace member\n';
  return files;
};

test('pc14 prescan lists the workspace apps of a pnpm-workspace.yaml, package.json workspaces or turbo.json as {name, dir, manifest}; the partition keeps every app as its own area or the head of its area and merges leftovers among themselves only', async () => {
  const wantApps = APP_NAMES.map((n) => ({ name: `@fict/${n}`, dir: `apps/${n}`, manifest: `apps/${n}/package.json` }));
  const pnpm = scan(makeRepo(monorepo()));
  assert.deepEqual(pnpm.workspaceApps, wantApps, 'apps/notes has no package.json: not a member');

  const viaJson = scan(makeRepo({
    ...monorepo({}),
    'package.json': JSON.stringify({ name: 'r', workspaces: { packages: ['apps/*', '!apps/web', 'packages/*'] } }),
  }));
  assert.deepEqual(viaJson.workspaceApps.map((a) => a.dir), wantApps.map((a) => a.dir).filter((d) => d !== 'apps/web'), 'a negated member is left out');

  const viaTurbo = scan(makeRepo(monorepo({ 'turbo.json': '{"tasks":{"build":{}}}\n' })));
  assert.deepEqual(viaTurbo.workspaceApps, wantApps, 'turbo.json alone: apps/* and packages/* are the members');

  assert.deepEqual(scan(makeRepo({ 'apps/solo/package.json': '{"name":"solo"}', 'apps/solo/index.js': 'x\n' })).workspaceApps, [], 'no workspace declared, no app listed');

  // the partition: 8 apps, each with 2 files (small), plus other units; the cap is 8 areas
  const out = pnpm;
  const owner = (f) => out.areas.filter((a) => a.globs.map(globRe).some((r) => r.test(f)));
  for (const n of APP_NAMES) {
    const hit = owner(`apps/${n}/src/main.ts`);
    assert.equal(hit.length, 1, `apps/${n}`);
    assert.equal(hit[0].id, `apps-${n}`, `apps/${n} is the head of its area`);
    assert.equal(owner(`apps/${n}/package.json`)[0].id, hit[0].id);
  }
  // P10.15: the cap (8) yields by what the apps need; the leftovers keep at most LEFTOVER_AREAS (3) areas of their own
  assert.ok(out.areas.length <= APP_NAMES.length + 3, `${out.areas.length} areas`);
  assert.ok(out.areas.filter((a) => !APP_NAMES.some((n) => a.id === `apps-${n}`)).length <= 3, out.areas.map((a) => a.id).join());
  for (const n of APP_NAMES) assert.deepEqual(out.areas.find((a) => a.id === `apps-${n}`).globs, [`apps/${n}/**`], `apps/${n} has nothing folded into it`);
  assert.ok(!out.areas.some((a) => a.id.startsWith('misc') && a.globs.some((g) => g.startsWith('apps/') && !g.startsWith('apps/notes'))), 'no misc bucket holds an app');
  const appsIn = (a) => APP_NAMES.filter((n) => a.globs.some((g) => g === `apps/${n}/**`));
  for (const a of out.areas) assert.ok(appsIn(a).length <= 1, `${a.id} holds ${appsIn(a)}`);
  // every file is owned once
  const { partition } = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'prescan', 'partition.mjs')).href);
  const paths = Object.keys(monorepo());
  const areas = partition(paths, { containers: ['apps', 'packages', 'packages/kits'], apps: wantApps.map((a) => a.dir) });
  for (const f of paths) assert.equal(areas.filter((a) => a.paths.includes(f)).length, 1, f);
  // with only leftovers over the cap, the leftovers merge together first
  const few = partition(
    ['apps/a/package.json', 'apps/a/x.ts', 'apps/b/package.json', 'apps/b/x.ts', 'one/a.txt', 'two/a.txt', 'three/a.txt'],
    { containers: ['apps'], apps: ['apps/a', 'apps/b'], maxAreas: 3 },
  );
  assert.deepEqual(few.map((a) => a.id), ['apps-a', 'apps-b', 'misc'], 'the three leftovers share one bucket; the apps stay apart');
  // more apps than the cap: the cap yields to the apps, never the other way round
  const many = partition(
    ['apps/a/package.json', 'apps/b/package.json', 'apps/c/package.json', 'lib/x.ts'],
    { containers: ['apps'], apps: ['apps/a', 'apps/b', 'apps/c'], maxAreas: 2 },
  );
  assert.equal(many.length, 3);
  assert.ok(many.find((a) => a.id === 'apps-a' || a.id === 'apps-b' || a.id === 'apps-c').paths.length >= 1);
  assert.equal(many.reduce((n, a) => n + a.paths.length, 0), 4);
});

test('pc15 the full extract of an area holding a workspace app lists it under workspaceApps, and a middleware, guards or interceptors file or directory under middleware; two runs are byte-identical', () => {
  const repo = makeRepo({
    ...monorepo(),
    'apps/hub/src/middleware/auth.ts': 'export {};\n',
    'apps/hub/src/middleware/log.ts': 'export {};\n',
    'apps/hub/src/users/users.guard.ts': 'export {};\n',
    'apps/hub/src/audit.interceptor.ts': 'export {};\n',
    'apps/hub/src/middleware.test.ts': 'export {};\n',
    'apps/web/src/guards/session.ts': 'export {};\n',
  });
  const { pre, slice, work } = sliceOf(repo);
  const hub = slice('apps-hub');
  assert.deepEqual(hub.workspaceApps, [{ name: '@fict/hub', dir: 'apps/hub', manifest: 'apps/hub/package.json' }]);
  assert.deepEqual(hub.middleware, ['apps/hub/src/audit.interceptor.ts', 'apps/hub/src/middleware', 'apps/hub/src/users/users.guard.ts']);
  assert.deepEqual(slice('apps-web').middleware, ['apps/web/src/guards']);
  assert.ok(!('middleware' in slice('apps-ledger')), 'only where there is something');
  assert.deepEqual(slice('apps-ledger').workspaceApps.map((x) => x.dir), ['apps/ledger'], 'an area lists the apps it owns');
  const sum = readJson(join(work, pre.areas.find((a) => a.id === 'apps-hub').summary));
  assert.equal(sum.counts.workspaceApps, 1);
  assert.equal(sum.counts.middleware, 3);
  const a = run(repo);
  const b = run(repo);
  assert.equal(a.status, 0);
  assert.equal(a.stdout, b.stdout);
});

// ---------------------------------------------------------------------------------------------
// P10.15: leftovers keep areas of their own; they are never glued to one app to hold the cap.

test('pc16 partition with 8 workspace apps and 20 leftover units over maxAreas 8 keeps every app its own area and at least LEFTOVER_AREAS leftover areas; a leftover is folded into an app only when it is the single one left and smaller than SMALL; every path is owned once; two runs are byte-identical', async () => {
  const { partition, LEFTOVER_AREAS, SMALL } = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'prescan', 'partition.mjs')).href);
  assert.equal(LEFTOVER_AREAS, 3);
  assert.equal(SMALL, 3);
  const apps = APP_NAMES.map((n) => `apps/${n}`);
  const paths = [];
  for (const d of apps) paths.push(`${d}/package.json`, `${d}/src/main.ts`);
  // 20 leftover units, none small, so the small-leftover merge leaves them alone and the cap loop has to act
  for (let i = 0; i < 20; i++) {
    const dir = i < 12 ? `packages/widgets-${String(i).padStart(2, '0')}` : `tools-${String(i).padStart(2, '0')}`;
    for (let k = 0; k <= i % 4 + SMALL; k++) paths.push(`${dir}/src/f${k}.ts`);
  }
  const opts = { containers: ['apps', 'packages'], apps, maxAreas: 8 };
  const areas = partition(paths, opts);
  const appArea = (d) => areas.filter((a) => a.globs.includes(`${d}/**`));
  for (const d of apps) {
    const hit = appArea(d);
    assert.equal(hit.length, 1, d);
    assert.deepEqual(hit[0].globs, [`${d}/**`], `${d} is an area of its own, nothing folded into it`);
  }
  const leftovers = areas.filter((a) => !apps.some((d) => a.globs.includes(`${d}/**`)));
  assert.equal(leftovers.length, LEFTOVER_AREAS, `leftover areas: ${leftovers.map((a) => a.id)}`);
  assert.equal(areas.length, apps.length + LEFTOVER_AREAS, 'the cap yields by what the apps need');
  for (const f of paths) assert.equal(areas.filter((a) => a.paths.includes(f)).length, 1, f);
  assert.equal(JSON.stringify(partition(paths, opts)), JSON.stringify(areas), 'two runs are byte-identical');
  assert.equal(JSON.stringify(partition([...paths].reverse(), opts)), JSON.stringify(areas), 'input order does not matter');

  // the fold: the single leftover left over the cap, smaller than SMALL, joins the smallest app's area
  const three = ['apps/a/package.json', 'apps/b/package.json', 'apps/b/x.ts', 'apps/c/package.json', 'apps/c/x.ts'];
  const folded = partition([...three, 'lib/x.ts'], { containers: ['apps'], apps: ['apps/a', 'apps/b', 'apps/c'], maxAreas: 2 });
  assert.deepEqual(folded.map((a) => a.id), ['apps-a', 'apps-b', 'apps-c']);
  assert.deepEqual(folded[0].globs, ['apps/a/**', 'lib/**'], 'folded into the smallest app');
  // not smaller than SMALL: it keeps its own area
  const big = Array.from({ length: SMALL }, (_, i) => `lib/x${i}.ts`);
  const kept = partition([...three, ...big], { containers: ['apps'], apps: ['apps/a', 'apps/b', 'apps/c'], maxAreas: 2 });
  assert.deepEqual(kept.map((a) => a.id), ['apps-a', 'apps-b', 'apps-c', 'lib']);
  // two leftovers over the cap, fewer than LEFTOVER_AREAS: neither merged nor folded
  const two = partition([...three, ...big, 'docs/a.md', 'docs/b.md', 'docs/c.md'], { containers: ['apps'], apps: ['apps/a', 'apps/b', 'apps/c'], maxAreas: 2 });
  assert.deepEqual(two.map((a) => a.id), ['apps-a', 'apps-b', 'apps-c', 'docs', 'lib']);
  for (const a of two.filter((x) => x.id.startsWith('apps-'))) assert.equal(a.globs.length, 1, `${a.id} holds only its app`);
});

// P8.5, narrowed by P8.9: test data is not the product. A fictional express service with a python app under
// tests/fixtures, a react demo under tests/examples, and data under __fixtures__, testdata and test/samples directories
// at several depths. examples and samples are test data only below a tests, test, __tests__ or fixtures directory.
const TEST_DATA_REPO = {
  'package.json': JSON.stringify({ name: 'relay', main: 'src/server.js', dependencies: { express: '4.19.0' } }),
  'src/server.js': 'const express = require("express");\nconst app = express();\n',
  'src/routes.js': 'module.exports = {};\n',
  'tests/server.test.js': 'module.exports = {};\n',
  'tests/fixtures/repos/shop/pyproject.toml': '[project]\nname = "shop-api"\ndependencies = ["fastapi"]\n',
  'tests/fixtures/repos/shop/app/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
  'tests/examples/demo/package.json': JSON.stringify({ name: 'demo', dependencies: { react: '18.0.0', vite: '5.0.0' } }),
  'tests/examples/demo/src/main.tsx': 'export {};\n',
  'src/__fixtures__/order.json': '{"id": 1}\n',
  'pkg/parse/testdata/input.txt': 'one\n',
  'test/samples/client.ts': 'export const c = 1;\n',
  'src/fixture/seed.sqlite': PNG,
};
const TEST_DATA_RE = /(^|\/)(fixtures?|__fixtures__|testdata)\/|(^|\/)(tests?|__tests__|fixtures?)\/(.+\/)?(examples?|samples?)\//;
const TEST_DATA_PATHS = Object.keys(TEST_DATA_REPO).filter((f) => TEST_DATA_RE.test(f));

test('pc17 a file under a fixtures, __fixtures__ or testdata directory of the scan root, or an examples or samples directory below a tests or fixtures one, is inventoried as skipped with a reason naming test data, contributes to no stack and to no area; a scan whose root sits under a fixtures directory is unaffected', async () => {
  const { buildInventory } = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'prescan', 'inventory.mjs')).href);
  const repo = makeRepo(TEST_DATA_REPO);
  const inv = buildInventory(repo);
  const text = TEST_DATA_PATHS.filter((f) => !f.endsWith('.sqlite'));
  assert.deepEqual(inv.files, ['package.json', 'src/routes.js', 'src/server.js', 'tests/server.test.js'], 'only the product is inventoried');
  assert.deepEqual(inv.skipped.map((s) => s.path), [...text].sort(), 'every test data file is listed as skipped');
  for (const s of inv.skipped) assert.match(s.reason, /test data directory (fixtures?|__fixtures__|testdata|examples?|samples?)\b/, s.path);
  assert.deepEqual(inv.sources.map(({ path, status }) => [path, status]), [['src/fixture/seed.sqlite', 'skipped']]);
  assert.match(inv.sources[0].reason, /test data/, 'a database file in a fixture directory is skipped with a reason, as a vendored one is');

  const out = scan(repo);
  assert.ok(!out.stacks.includes('python') && !out.stacks.includes('ts-frontend'), `no stack from test data: ${out.stacks}`);
  assert.equal(out.areas.reduce((n, a) => n + a.files, 0), 4, 'the areas count only the product files');
  for (const a of out.areas) assert.ok(a.stacks.every((s) => s !== 'python' && s !== 'ts-frontend'), `${a.id}: ${a.stacks}`);
  const shown = JSON.stringify({ areas: out.areas, extracts: out.extracts });
  for (const f of TEST_DATA_PATHS) assert.ok(!shown.includes(f), `${f} reaches no area and no extract`);

  // judged relative to the scan root: a root, or a --scope, under a fixtures directory is the product of that scan
  const inner = scan(join(repo, 'tests', 'fixtures', 'repos', 'shop'));
  assert.ok(inner.stacks.includes('python'), `the fixture app scanned as its own root keeps its stack: ${inner.stacks}`);
  assert.equal(inner.areas.reduce((n, a) => n + a.files, 0), 2);
  const scoped = scan(repo, '--scope', 'tests/fixtures/repos/shop');
  assert.ok(scoped.stacks.includes('python'), `a scope under fixtures keeps its stack: ${scoped.stacks}`);
  assert.equal(scoped.areas.reduce((n, a) => n + a.files, 0), 2);
  assert.deepEqual(buildInventory(repo, { scope: 'tests/fixtures/repos/shop' }).skipped, []);
});

// P8.9: what prescan leaves out as test data is said, not silent; a product directory named examples or samples is kept.
test('pc18 prescan output lists the files skipped as test data with their reason and per directory counts, capped at SKIPPED_CAP files; an examples or samples directory is kept unless it sits below a tests, test, __tests__ or fixtures directory; two runs are byte-identical', async () => {
  const { SKIPPED_CAP } = await import(pathToFileURL(PRESCAN).href);
  const { buildInventory } = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'prescan', 'inventory.mjs')).href);
  assert.ok(Number.isInteger(SKIPPED_CAP) && SKIPPED_CAP > 0, `SKIPPED_CAP is exported: ${SKIPPED_CAP}`);
  const product = {
    'package.json': JSON.stringify({ name: 'relay', main: 'src/server.js', dependencies: { express: '4.19.0' } }),
    'src/server.js': 'const express = require("express");\n',
    'src/examples/handler.js': 'module.exports = {};\n',
    'samples/report.ts': 'export const r = 1;\n',
    'docs/examples/usage.md': '# usage\n',
  };
  const many = Object.fromEntries(Array.from({ length: SKIPPED_CAP + 5 }, (_, i) => [`tests/fixtures/many/f${String(i).padStart(3, '0')}.json`, '{}\n']));
  const testData = {
    'tests/examples/case.js': 'module.exports = {};\n',
    'test/samples/input.json': '{}\n',
    'src/__tests__/examples/a.js': 'module.exports = {};\n',
    'tests/unit/samples/b.txt': 'b\n',
    'fixtures/examples/c.txt': 'c\n',
    ...many,
  };
  const repo = makeRepo({ ...product, ...testData });
  const skippedPaths = Object.keys(testData).sort();

  const inv = buildInventory(repo);
  assert.deepEqual(inv.files, Object.keys(product).sort(), 'a product directory named examples or samples is inventoried');
  assert.deepEqual(inv.skipped.map((s) => s.path), skippedPaths);

  const r1 = run(repo);
  assert.equal(r1.status, 0, r1.stderr);
  const out = JSON.parse(r1.stdout);
  assert.equal(out.areas.reduce((n, a) => n + a.files, 0), Object.keys(product).length, 'the areas count the product files');
  const globs = out.areas.flatMap((a) => a.globs).map(globRe);
  for (const f of Object.keys(product)) assert.ok(globs.some((g) => g.test(f)), `${f} is in an area`);

  assert.ok(out.skipped && typeof out.skipped === 'object', `prescan output carries skipped: ${JSON.stringify(out.skipped)}`);
  assert.equal(out.skipped.count, skippedPaths.length, 'the count is every skipped file, not the capped list');
  assert.equal(out.skipped.files.length, SKIPPED_CAP, 'the file list is capped');
  assert.deepEqual(out.skipped.files.map((s) => s.path), skippedPaths.slice(0, SKIPPED_CAP), 'the first files in path order');
  for (const s of out.skipped.files) assert.match(s.reason, /test data directory (fixtures|__fixtures__|testdata|examples|samples)\b/, s.path);
  assert.deepEqual(out.skipped.dirs.map((d) => [d.dir, d.files]), [
    ['fixtures', 1],
    ['src/__tests__/examples', 1],
    ['test/samples', 1],
    ['tests/examples', 1],
    ['tests/fixtures', SKIPPED_CAP + 5],
    ['tests/unit/samples', 1],
  ], JSON.stringify(out.skipped.dirs));
  for (const d of out.skipped.dirs) assert.match(d.reason, /test data/, d.dir);
  assert.equal(run(repo).stdout, r1.stdout, 'two runs are byte-identical');

  // nothing skipped: the block is still there, empty
  const clean = scan(makeRepo(product));
  assert.deepEqual(clean.skipped, { count: 0, files: [], dirs: [] });
});

test('pc19 a path that must not exist is derived from a fresh mkdtemp directory, never a fixed name under tmpdir()', () => {
  const a = missingPath();
  const b = missingPath();
  assert.notEqual(a, b, 'two calls never share a path');
  assert.equal(existsSync(a), false);
  assert.equal(existsSync(dirname(a)), true, 'the parent is a real, private directory');
  assert.equal(run(a).status, 2);
  // no fixed-name join under the temp dir in this file: every name there is made by mkdtemp
  const fixed = /join\(\s*tmpdir\(\)\s*,\s*['"`][^'"`]*['"`]\s*\)/;
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n')
    .filter((l) => !/mkdtempSync\(/.test(l) && !l.includes('const fixed ='));
  assert.deepEqual(src.filter((l) => fixed.test(l)), []);
});

// BF6.1 (BUG-41): on a single-app repo the dominant source directory is split into its feature directories, and
// tooling and docs directories share one bucket instead of each taking an area (or the cap squeezing code together).
test('pc20 partition opens a dominant src/ (and src/features/) into feature areas, keeps tooling, docs and test directories out of the monolith count, and merges them into one bucket before any code unit merges', async () => {
  const { partition } = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'prescan', 'partition.mjs')).href);
  const files = (dir, n, ext = 'ts') => Array.from({ length: n }, (_, i) => `${dir}/f${i}.${ext}`);
  const support = [...files('.claude/hooks', 3, 'mjs'), ...files('.husky', 3, 'sh'), ...files('.prd', 3, 'md'), ...files('docs', 4, 'md'), ...files('docs/audit', 3, 'json')];
  const own = (areas, f) => areas.filter((a) => a.paths.includes(f));

  // one level: src/ holds five feature directories (each with a subdirectory) and a root file
  const feats = ['auth', 'billing', 'orders', 'search', 'users'];
  const flat = [
    'package.json',
    'src/index.ts',
    ...feats.flatMap((f) => [...files(`src/${f}`, 4), ...files(`src/${f}/sub`, 2)]),
    ...files('scripts', 4, 'mjs'),
    ...support,
  ];
  const a1 = partition(flat, {});
  assert.ok(!a1.some((a) => a.globs.includes('src/**')), `src/ is not one area: ${a1.map((a) => a.id)}`);
  for (const f of feats) {
    assert.ok(a1.some((a) => a.globs.includes(`src/${f}/**`)), `src/${f} is an area of its own: ${a1.map((a) => a.id)}`);
  }
  const bucket = own(a1, '.claude/hooks/f0.mjs');
  assert.equal(bucket.length, 1);
  for (const p of support) assert.equal(own(a1, p).length, 1, `${p} is owned once`);
  for (const p of support) assert.equal(own(a1, p)[0].id, bucket[0].id, `${p} shares the tooling and docs bucket`);
  assert.ok(!bucket[0].paths.some((p) => p.startsWith('src/') || p.startsWith('scripts/')), 'the bucket holds no code unit');
  assert.ok(a1.length <= 8, `within the cap: ${a1.length}`);
  for (const f of flat) assert.equal(own(a1, f).length, 1, `${f} is owned once`);

  // two levels: src/ is dominated by src/features/, which is dominated by its own feature directories
  const deep = [
    'package.json',
    ...['a', 'b', 'c', 'd'].flatMap((f) => [...files(`src/features/${f}`, 5), ...files(`src/features/${f}/ui`, 3)]),
    ...files('src/shared', 3),
    ...files('tests', 4),
    ...files('scripts', 4, 'mjs'),
    ...support,
  ];
  const a2 = partition(deep, {});
  assert.ok(!a2.some((a) => a.globs.includes('src/**') || a.globs.includes('src/features/**')), `neither src/ nor src/features/ is one area: ${a2.map((a) => a.id)}`);
  for (const f of ['a', 'b', 'c', 'd']) assert.ok(a2.some((a) => a.globs.includes(`src/features/${f}/**`)), `src/features/${f} is an area`);
  assert.equal(own(a2, 'tests/f0.ts')[0].id, own(a2, 'docs/f0.md')[0].id, 'a test directory is support and shares the bucket');
  for (const f of deep) assert.equal(own(a2, f).length, 1, `${f} is owned once`);

  // deterministic: two runs and a reversed input agree byte for byte
  assert.equal(JSON.stringify(partition(deep, {})), JSON.stringify(a2));
  assert.equal(JSON.stringify(partition([...deep].reverse(), {})), JSON.stringify(a2));
});

// BF6.2: the audit plugin's records (docs/audit/**) are not architecture: diffmap ignores them and so does the prescan.
test('pc21 files under docs/audit are inventoried as skipped with a reason naming the audit records and fall in no area, while other docs files stay mapped; the output counts them under skipped', async () => {
  const { buildInventory, isAuditPath } = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'prescan', 'inventory.mjs')).href);
  const auditFiles = {
    'docs/audit/audit-plan.json': '{"v":1}\n',
    'docs/audit/journal/2026-12.shard.jsonl': '{}\n',
    'docs/audit/evidence/P1.1.json': '{}\n',
  };
  // a database file under docs/audit is an audit record too (BF6.14): listed as a skipped source, never as found
  const auditDb = 'docs/audit/cache/audit.sqlite';
  const product = {
    'package.json': JSON.stringify({ name: 'relay', main: 'src/server.js', dependencies: { express: '4.19.0' } }),
    'src/server.js': 'const express = require("express");\n',
    'docs/guide.md': '# guide\n',
    'docs/architecture/overview.md': '# overview\n',
    'docs/auditing.md': '# not the audit directory\n',
  };
  const repo = makeRepo({ ...product, ...auditFiles, [auditDb]: 'SQLite format 3\n' });
  const inv = buildInventory(repo);
  const dbRow = inv.sources.find((s) => s.path === auditDb);
  assert.ok(dbRow, 'the audit database file is listed among the sources');
  assert.equal(dbRow.status, 'skipped', 'an audit database file is skipped, not found');
  assert.match(dbRow.reason, /audit records/);
  assert.ok(!inv.sources.some((s) => s.status === 'found' && isAuditPath(s.path)), 'no audit path is a found source');
  assert.deepEqual(inv.files, Object.keys(product).sort(), 'other docs files, and a docs/auditing.md sibling, stay inventoried');
  assert.deepEqual(inv.skipped.map((s) => s.path), Object.keys(auditFiles).sort(), 'every audit record is listed as skipped');
  for (const s of inv.skipped) assert.match(s.reason, /audit records/, s.path);

  const out = scan(repo);
  assert.equal(out.areas.reduce((n, a) => n + a.files, 0), Object.keys(product).length, 'the areas count only the non-audit files');
  const globs = out.areas.flatMap((a) => a.globs).map(globRe);
  // a broad docs/** glob may still cover an audit path; what counts is that the area file counts and the extracts leave them out
  for (const f of Object.keys(product)) assert.ok(globs.some((g) => g.test(f)), `${f} is in an area`);
  assert.ok(!JSON.stringify({ areas: out.areas, extracts: out.extracts }).includes('docs/audit/'), 'no audit path reaches an area or an extract');
  assert.equal(out.skipped.count, Object.keys(auditFiles).length);
  assert.deepEqual(out.skipped.files.map((s) => s.path), Object.keys(auditFiles).sort());
  assert.deepEqual(out.skipped.dirs.map((d) => [d.dir, d.files]), [['docs/audit', Object.keys(auditFiles).length]], 'one row for the audit directory');
  for (const d of out.skipped.dirs) assert.match(d.reason, /audit records/, d.dir);
  for (const s of out.skipped.files) assert.match(s.reason, /audit records/, s.path);
});

test('pc22 URL string constants naming a static asset (image, font, css, media extension) or a loopback host (localhost, 127.0.0.1, 0.0.0.0) are not reported as baseUrl clients; a real API base url still is', async () => {
  const { scanClients } = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'prescan', 'generic.mjs')).href);
  const files = {
    'src/a.ts': 'const image_url = "https://x/logo.png";\nconst API_URL = "https://api.example.invalid/v1";\n',
    'src/b.ts': 'export const config = { image_url: "https://x/logo.png?v=2" };\n',
    'src/c.ts': 'const image_url = "https://x/logo.png";\nconst font_url = "https://x/f.woff2";\nconst css_uri = "https://x/site.css";\nconst video_url = "https://x/clip.mp4";\n',
    'src/d.ts': 'const url = "http://localhost:3000";\nconst host = "http://127.0.0.1:8080/api";\nconst base = "http://0.0.0.0:9000";\n',
  };
  const list = Object.keys(files);
  const rows = scanClients(list, (p) => files[p], 'js').filter((c) => c.kind === 'baseUrl');
  assert.deepEqual(rows.map((c) => `${c.client} ${c.target}`), ['API_URL https://api.example.invalid/v1'], JSON.stringify(rows));
});

test('pc23 an area with no manifest of its own inherits the code stacks of the nearest manifest above it when it holds files of that language; an area with its own manifest keeps its own detection', () => {
  const byId = (out, f) => {
    const hit = out.areas.filter((a) => a.globs.map(globRe).some((r) => r.test(f)));
    assert.equal(hit.length, 1, `${f} matched by ${JSON.stringify(hit.map((a) => a.id))}`);
    return hit[0];
  };
  // single-app repo: express in the root package.json, code only under src/ and a tooling dir of shell/py scripts
  const files = {
    'package.json': JSON.stringify({ dependencies: { express: '4.0.0' } }),
    'src/index.ts': 'export const a = 1;\n',
    'src/routes/users.ts': 'export const u = 1;\n',
    'src/routes/orders.ts': 'export const o = 1;\n',
    'src/lib/util.ts': 'export const l = 1;\n',
    'ops/run.py': 'x = 1\n',
    'ops/jobs/j1.py': 'x = 1\n',
    'ops/jobs/j2.py': 'x = 1\n',
  };
  const repo = makeRepo(files);
  const out = scan(repo);
  assert.ok(out.stacks.includes('node-backend'), `root detection: ${out.stacks}`);
  for (const f of ['src/index.ts', 'src/routes/users.ts', 'src/lib/util.ts']) {
    assert.ok(byId(out, f).stacks.includes('node-backend'), `${f} area inherits the root stack: ${JSON.stringify(byId(out, f))}`);
  }
  // the ops area holds no TS/JS file, so the node stack is not added to it
  assert.deepEqual(byId(out, 'ops/run.py').stacks, ['python'], 'an area without files of the language does not inherit it');

  // an area with its own manifest keeps its own detection
  const own = makeRepo({
    'package.json': JSON.stringify({ dependencies: { express: '4.0.0' } }),
    'api/package.json': JSON.stringify({ dependencies: { react: '18.0.0' } }),
    'api/src/App.tsx': 'export const A = 1;\n',
    'api/src/b.tsx': 'export const B = 1;\n',
    'api/src/c.tsx': 'export const C = 1;\n',
    'tools/x.ts': 'export const x = 1;\n',
  });
  const o2 = scan(own);
  assert.deepEqual(byId(o2, 'api/src/App.tsx').stacks, ['ts-frontend'], 'the area with its own manifest keeps its own detection');
});

test('pc24 a python file under a top-level dot-directory adds no python stack to the repo; .github keeps its pipelines stack; a dot-directory file does not hide a real python tree', () => {
  const repo = makeRepo({
    'package.json': JSON.stringify({ dependencies: { react: '18.0.0' } }),
    'src/App.tsx': 'export const A = 1;\n',
    'src/b.tsx': 'export const B = 1;\n',
    '.claude/hooks/guard.py': 'x = 1\n',
    '.tools/helper.py': 'x = 1\n',
  });
  const out = scan(repo);
  assert.ok(!out.stacks.includes('python'), `a tooling script adds no repo stack: ${out.stacks}`);
  assert.ok(out.stacks.includes('ts-frontend'), `the real stack stays: ${out.stacks}`);

  // a real python tree beside the dot-directory still lists python
  const both = makeRepo({
    'package.json': JSON.stringify({ dependencies: { react: '18.0.0' } }),
    'src/App.tsx': 'export const A = 1;\n',
    'api/main.py': 'x = 1\n',
    '.claude/hooks/guard.py': 'x = 1\n',
  });
  assert.ok(scan(both).stacks.includes('python'), 'a real python directory keeps the stack');

  // .github is architecture: its pipelines stay detected
  const gh = makeRepo({
    'package.json': JSON.stringify({ dependencies: { react: '18.0.0' } }),
    'src/App.tsx': 'export const A = 1;\n',
    '.github/workflows/ci.yml': 'name: ci\non: push\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n',
  });
  assert.ok(scan(gh).stacks.includes('pipelines'), 'the .github pipelines stack is kept');
});

test('pc25 a Mongoose model reaches the area extract as a tables row of kind collection with its ref as fk=<Model>, and a row of any other ORM carries no kind key so existing extracts stay byte-identical', () => {
  const repo = makeRepo({
    'api/package.json': '{"name":"api","dependencies":{"express":"4","mongoose":"7"}}',
    'api/org.js': "const mongoose = require('mongoose');\nconst S = new mongoose.Schema({ title: String });\nmodule.exports = mongoose.model('Org', S);\n",
    'api/user.js':
      "const mongoose = require('mongoose');\nconst S = new mongoose.Schema({\n  email: String,\n  org: { type: mongoose.Schema.Types.ObjectId, ref: 'Org' },\n});\nmodule.exports = mongoose.model('User', S);\n",
    'api/db.js': "await db.query(`CREATE TABLE ledgers (id INTEGER PRIMARY KEY)`);\n",
  });
  const { pre, slice } = sliceOf(repo);
  const rows = pre.areas.flatMap((a) => slice(a.id).tables);
  const user = rows.find((t) => t.name === 'User');
  assert.ok(user, JSON.stringify(rows));
  assert.equal(user.kind, 'collection');
  assert.ok(user.fields.some((f) => /^org\s.*\bfk=Org$/.test(f)), JSON.stringify(user.fields));
  assert.equal(rows.find((t) => t.name === 'Org').kind, 'collection');
  const sql = rows.find((t) => t.name === 'ledgers');
  assert.ok(sql, JSON.stringify(rows));
  assert.equal('kind' in sql, false, 'a table row has no kind key');
});

test('pc26 a Mongoose field with no type is written as its bare name, not with the word null, and a field with a type is written as before', () => {
  const repo = makeRepo({
    'api/package.json': '{"name":"api","dependencies":{"express":"4","mongoose":"7"}}',
    'api/org.js': "const mongoose = require('mongoose');\nconst S = new mongoose.Schema({ title: String });\nmodule.exports = mongoose.model('Org', S);\n",
    'api/user.js':
      "const mongoose = require('mongoose');\nconst S = new mongoose.Schema({\n  email: String,\n  note: { index: true },\n  org: { type: mongoose.Schema.Types.ObjectId, ref: 'Org' },\n});\nmodule.exports = mongoose.model('User', S);\n",
  });
  const { pre, slice } = sliceOf(repo);
  const rows = pre.areas.flatMap((a) => slice(a.id).tables);
  const user = rows.find((t) => t.name === 'User');
  assert.ok(user, JSON.stringify(rows));
  assert.ok(user.fields.includes('note'), JSON.stringify(user.fields));
  assert.ok(!user.fields.some((f) => /\bnull\b|undefined/.test(f)), JSON.stringify(user.fields));
  assert.ok(user.fields.includes('email String'), JSON.stringify(user.fields));
  assert.ok(user.fields.includes('org mongoose.Schema.Types.ObjectId fk=Org'), JSON.stringify(user.fields));
});

// BF6.12 (BF6-R1): the owner kept DOMINANT_MIN = 30. A dominant unit under that size stays one area by design, and the
// header, the constant's comment and the CHANGELOG entry say so.
test('pc27 a dominant src/ of 20 files stays one area by design, a 30-file one is opened, and partition.mjs and the CHANGELOG state the threshold', async () => {
  const { partition } = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'prescan', 'partition.mjs')).href);
  const files = (dir, n, ext = 'ts') => Array.from({ length: n }, (_, i) => `${dir}/f${i}.${ext}`);
  const feats = ['auth', 'billing', 'orders', 'search'];
  const repo = (perFeature) => [
    'package.json',
    ...feats.flatMap((f) => files(`src/${f}`, perFeature)),
    ...files('scripts', 4, 'mjs'),
    ...files('docs', 3, 'md'),
  ];
  const small = partition(repo(5), {}); // 20 files under src/, over half of the 24 code files
  assert.ok(small.some((a) => a.globs.includes('src/**')), `a 20-file src/ is one area: ${small.map((a) => a.globs)}`);
  assert.ok(!small.some((a) => a.globs.some((g) => g.startsWith('src/') && g !== 'src/**')), 'no feature area under a 20-file src/');
  const big = partition(repo(8), {}); // 32 files under src/
  assert.ok(!big.some((a) => a.globs.includes('src/**')), `a 32-file src/ is opened: ${big.map((a) => a.globs)}`);
  for (const f of feats) assert.ok(big.some((a) => a.globs.includes(`src/${f}/**`)), `src/${f} is an area`);

  const src = readFileSync(join(ROOT, 'scripts', 'lib', 'prescan', 'partition.mjs'), 'utf8');
  const header = src.slice(0, src.indexOf('import '));
  assert.match(header, /under DOMINANT_MIN[^\n]*\n?[^\n]*by design|by design[^\n]*DOMINANT_MIN/i, 'the header says a dominant unit under DOMINANT_MIN stays one area by design');
  const constLine = src.split('\n').find((l) => l.startsWith('const DOMINANT_MIN'));
  assert.match(constLine, /by design/, 'the constant comment says so');
  const log = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
  // P17.1: the entry moved from Unreleased into the 1.3.0 release, so read that entry
  const released = log.slice(log.indexOf('## [1.3.0]'), log.indexOf('\n## [', log.indexOf('## [1.3.0]') + 1));
  assert.match(released, /fewer than 30[^.]*(one area|monolith)[^.]*by design|by design[^.]*fewer than 30/i, 'the 1.3.0 entry states it');
});

// BF6.13 (BF6-R2): a support (tooling / docs) area adds no repo stack, so it does not inherit one from the root manifest either.
test('pc28 a tooling area of .claude/*.mjs beside a root express manifest inherits no code stack, while a code area and a mixed misc bucket holding real code still inherit', () => {
  const byId = (out, f) => {
    const hit = out.areas.filter((a) => a.globs.map(globRe).some((r) => r.test(f)));
    assert.equal(hit.length, 1, `${f} matched by ${JSON.stringify(hit.map((a) => a.id))}`);
    return hit[0];
  };
  const repo = makeRepo({
    'package.json': JSON.stringify({ dependencies: { express: '4.0.0' } }),
    'src/index.ts': 'export const a = 1;\n',
    'src/routes/users.ts': 'export const u = 1;\n',
    'src/routes/orders.ts': 'export const o = 1;\n',
    'src/lib/util.ts': 'export const l = 1;\n',
    '.claude/hooks/guard.mjs': 'export const g = 1;\n',
    '.claude/hooks/log.mjs': 'export const l = 1;\n',
    '.claude/hooks/size.mjs': 'export const s = 1;\n',
  });
  const out = scan(repo);
  assert.ok(byId(out, 'src/index.ts').stacks.includes('node-backend'), 'the code area inherits the root stack');
  assert.ok(!byId(out, '.claude/hooks/guard.mjs').stacks.includes('node-backend'), `a tooling area adds no stack: ${JSON.stringify(byId(out, '.claude/hooks/guard.mjs'))}`);

  // a misc bucket that holds real code (non-support directories) still inherits
  const misc = makeRepo({
    'package.json': JSON.stringify({ dependencies: { express: '4.0.0' } }),
    'src/index.ts': 'export const a = 1;\n',
    'src/routes/users.ts': 'export const u = 1;\n',
    'src/routes/orders.ts': 'export const o = 1;\n',
    'src/lib/util.ts': 'export const l = 1;\n',
    'bin/run.js': 'x = 1;\n',
    'jobs/j1.js': 'x = 1;\n',
    '.claude/hooks/guard.mjs': 'export const g = 1;\n',
  });
  const m = scan(misc);
  assert.ok(byId(m, 'bin/run.js').stacks.includes('node-backend'), `a bucket with real code inherits: ${JSON.stringify(byId(m, 'bin/run.js'))}`);
});

// BF7.4-2fl (BUG-50-2fl): the audit record count is kept uncapped in skipped.audit, present only when above zero.
test('pc29 prescan output records skipped.audit as the count of docs/audit files among the skipped, only when there are some, so a repository without audit records keeps its skipped block unchanged', () => {
  const product = {
    'package.json': JSON.stringify({ name: 'relay', main: 'src/server.js', dependencies: { express: '4.19.0' } }),
    'src/server.js': 'const express = require("express");\n',
  };
  const repo = makeRepo({
    ...product,
    'tests/fixtures/a.json': '{}\n',
    'docs/audit/audit-plan.json': '{}\n',
    'docs/audit/journal/2026-01.jsonl': '{}\n',
    'docs/audit/journal/2026-02.jsonl': '{}\n',
  });
  const out = scan(repo);
  assert.equal(out.skipped.count, 4, JSON.stringify(out.skipped));
  assert.equal(out.skipped.audit, 3, `the audit records are counted: ${JSON.stringify(out.skipped)}`);
  assert.equal(scan(repo).skipped.audit, 3, 'stable across runs');

  const none = scan(makeRepo({ ...product, 'tests/fixtures/a.json': '{}\n' }));
  assert.equal(none.skipped.count, 1);
  assert.ok(!('audit' in none.skipped), `no audit key without audit records: ${JSON.stringify(none.skipped)}`);
});

// BF8.9 (BUG-57): binary files and files over 512 KB were dropped silently; they are now counted with a reason.
test('pc30 skipped reports binary and oversize counts with reasons, only when there are some, leaving count, files, dirs and audit unchanged; two runs are byte-identical', () => {
  const product = {
    'package.json': JSON.stringify({ name: 'relay', main: 'src/server.js', dependencies: { express: '4.19.0' } }),
    'src/server.js': 'const express = require("express");\n',
  };
  const big = Buffer.alloc(600 * 1024, 'a');
  const repo = makeRepo({
    ...product,
    'assets/logo.bin': Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02, 0x00, 0x03]),
    'assets/blob.dat': Buffer.from([0x00, 0xff, 0x00, 0xfe]),
    'src/generated.js': big,
  });
  const r1 = run(repo);
  assert.equal(r1.status, 0, r1.stderr);
  const out = JSON.parse(r1.stdout);
  assert.deepEqual(out.skipped.binary, { count: 2, reason: 'binary' }, JSON.stringify(out.skipped));
  assert.deepEqual(out.skipped.oversize, { count: 1, reason: 'over 512 KB' }, JSON.stringify(out.skipped));
  assert.equal(out.skipped.count, 0, 'the listed skipped count is unchanged by the new classes');
  assert.deepEqual(out.skipped.files, []);
  assert.deepEqual(out.skipped.dirs, []);
  assert.equal(run(repo).stdout, r1.stdout, 'byte-identical across runs');

  const none = scan(makeRepo({ ...product }));
  assert.ok(!('binary' in none.skipped) && !('oversize' in none.skipped), `no keys without such files: ${JSON.stringify(none.skipped)}`);
  assert.deepEqual(none.skipped, { count: 0, files: [], dirs: [] });
});

// BF8.14 (BUG-64): lockfiles, minified bundles and source maps were dropped silently; they are now counted with a reason.
test('pc31 skipped reports lockfile, minified and source-map counts with reasons, only when there are some, leaving the other skipped keys unchanged; two runs are byte-identical', () => {
  const product = {
    'package.json': JSON.stringify({ name: 'relay', main: 'src/server.js', dependencies: { express: '4.19.0' } }),
    'src/server.js': 'const express = require("express");\n',
  };
  const repo = makeRepo({
    ...product,
    'package-lock.json': '{"lockfileVersion":3}\n',
    'yarn.lock': '# yarn lockfile v1\n',
    'public/app.min.js': 'var a=1;\n',
    'public/site.min.css': 'a{color:red}\n',
    'public/vendor.min.js': 'var b=2;\n',
    'public/app.js.map': '{"version":3}\n',
  });
  const r1 = run(repo);
  assert.equal(r1.status, 0, r1.stderr);
  const out = JSON.parse(r1.stdout);
  assert.deepEqual(out.skipped.lockfile, { count: 2, reason: 'lockfile' }, JSON.stringify(out.skipped));
  assert.deepEqual(out.skipped.minified, { count: 3, reason: 'minified' }, JSON.stringify(out.skipped));
  assert.deepEqual(out.skipped.sourcemap, { count: 1, reason: 'source map' }, JSON.stringify(out.skipped));
  assert.equal(out.skipped.count, 0, 'the listed skipped count is unchanged by the new classes');
  assert.deepEqual(out.skipped.files, []);
  assert.deepEqual(out.skipped.dirs, []);
  assert.ok(!('binary' in out.skipped) && !('oversize' in out.skipped), `the other classes stay absent: ${JSON.stringify(out.skipped)}`);
  assert.equal(run(repo).stdout, r1.stdout, 'byte-identical across runs');

  const none = scan(makeRepo({ ...product }));
  assert.ok(!('lockfile' in none.skipped) && !('minified' in none.skipped) && !('sourcemap' in none.skipped), `no keys without such files: ${JSON.stringify(none.skipped)}`);
  assert.deepEqual(none.skipped, { count: 0, files: [], dirs: [] });
});

// P20.18-ng0 (P20-R4): the Budget paragraph lost the clause naming the calls that count; P20.10 flags an explorer under
// 6 calls from its self-reported count, so the explorer has to know what to count.
test('pc32 the explorer Budget paragraph names Read, Grep, Glob, Bash and Write as the calls that count, the final Write included, and the agent file keeps its length headroom', () => {
  const text = readFileSync(join(ROOT, 'agents', 'archmap-explorer.md'), 'utf8');
  const m = text.match(/^## Budget\n([\s\S]*?)(?=\n## )/m);
  assert.ok(m, 'the agent file has a Budget section');
  const budget = m[1].replace(/\s+/g, ' ');
  assert.match(budget, /\*\*20 tool calls\*\*/, 'the budget number stays');
  assert.match(budget, /at least 6/, 'the minimum stays');
  assert.match(budget, /Every Read, Grep, Glob, Bash and Write counts/, 'the countable calls are named');
  assert.match(budget, /final Write included/, 'the final Write counts');
  const { pre, work } = sliceOf(join(ROOT, 'tests', 'fixtures', 'repos', 'node-api'));
  for (const a of pre.areas) {
    const size = readFileSync(join(work, 'extracts', `${a.id}.summary.json`), 'utf8').length;
    assert.ok(12000 - (text.length + size) >= 400, `${a.id}: 400 characters of room under 12000 with the clause in: ${12000 - (text.length + size)}`);
  }
});
