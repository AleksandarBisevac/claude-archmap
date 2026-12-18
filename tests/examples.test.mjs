import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { buildInventory } from '../scripts/lib/prescan/inventory.mjs';

// Case ids (ex1, ex2, ...) lead every title so the suite prints them first.
// examples/bookshop is the fictional app behind the second demo map. It is read as text only: nothing here imports, builds
// or runs it.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const APP = 'examples/bookshop';
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

test('ex1 examples/bookshop has a README that says it is a fictional demo, is never run, and that its dependencies are never installed', () => {
  const readme = read(`${APP}/README.md`);
  assert.match(readme, /fictional demo/i);
  assert.match(readme, /never run/i);
  assert.match(readme, /dependencies are never installed by this repository/i);
});

test('ex2 the bookshop migrations declare at least five tables and at least four foreign keys, each to a declared table', () => {
  const dir = `${APP}/db/migrations`;
  const sql = readdirSync(join(ROOT, dir)).filter((f) => f.endsWith('.sql')).sort()
    .map((f) => read(`${dir}/${f}`).replace(/--.*$/gm, '')).join('\n');
  const tables = [...sql.matchAll(/\bCREATE TABLE (\w+)/g)].map((m) => m[1]);
  const targets = [...sql.matchAll(/\bREFERENCES (\w+)/g)].map((m) => m[1]);
  assert.ok(tables.length >= 5, `tables: ${tables}`);
  assert.equal(new Set(tables).size, tables.length, `a table is declared twice: ${tables}`);
  assert.ok(targets.length >= 4, `foreign keys to: ${targets}`);
  for (const t of targets) assert.ok(tables.includes(t), `a foreign key points at ${t}, which no migration declares`);
});

test('ex3 the dependencies of the example stay its own: the root of the repository has no package.json, or one without dependencies', () => {
  const manifest = existsSync(join(ROOT, 'package.json')) ? JSON.parse(read('package.json')) : {};
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.deepEqual(Object.keys(manifest[key] ?? {}), [], `the root package.json has ${key}`);
  }
});

// The outcome the skip is for, held on the committed files: a build that takes the example in turns this red.
test('ex5 the committed self-map of this repository holds nothing of examples/bookshop', () => {
  const dir = 'docs/architecture';
  const outputs = ['architecture.model.json', 'architecture.files.json', 'architecture.layout.json', 'archmap.html'];
  for (const f of outputs) assert.ok(!read(`${dir}/${f}`).includes('bookshop'), `${dir}/${f} names the bookshop`);
  const { nodes } = JSON.parse(read(`${dir}/architecture.model.json`));
  assert.ok(nodes.length > 0, 'the self-map has no nodes');
  const owners = nodes.filter((n) => (n.paths ?? []).some((p) => /^examples(\/|$)/.test(p)));
  assert.deepEqual(owners.map((n) => n.id), [], 'a node of the self-map owns the examples directory');
});

// Not true yet (BUG-158-n05): prescan skips an examples directory only below a tests or fixtures one (pc18 in prescan-core.test.mjs pins
// that), so a top-level examples/ is product. Changing it changes a released rule for every repository: the owner's call.
test('ex4 the prescan inventory of this repository skips examples/bookshop as test data', { todo: 'BUG-158-n05: prescan keeps a top-level examples/ directory; needs an owner decision' }, () => {
  const { files, skipped } = buildInventory(ROOT);
  const inApp = (p) => p.startsWith(`${APP}/`);
  assert.deepEqual(files.filter(inApp), [], 'files of the example are inventoried as the product');
  const rows = skipped.filter((s) => inApp(s.path));
  assert.ok(rows.length > 0, 'the example is not listed as skipped');
  for (const r of rows) assert.match(r.reason, /test data/, r.path);
});
