import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { buildInventory } from '../scripts/lib/prescan/inventory.mjs';

// Case ids (ex1, ex2, ...) lead every title so the suite prints them first.
// tests/fixtures/repos/bookshop is the fictional app behind the second demo map. It is test data, so prescan skips it and
// the self-map never takes it in. It is read as text only: nothing here imports, builds or runs it.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const APP = 'tests/fixtures/repos/bookshop';
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

test('ex1 tests/fixtures/repos/bookshop has a README that says it is a fictional demo, is never run, and that its dependencies are never installed', () => {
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
test('ex5 the committed self-map of this repository holds nothing of the bookshop fixture', () => {
  const dir = 'docs/architecture';
  const outputs = ['architecture.model.json', 'architecture.files.json', 'architecture.layout.json', 'archmap.html'];
  for (const f of outputs) assert.ok(!read(`${dir}/${f}`).includes('bookshop'), `${dir}/${f} names the bookshop`);
  const { nodes } = JSON.parse(read(`${dir}/architecture.model.json`));
  assert.ok(nodes.length > 0, 'the self-map has no nodes');
  const owners = nodes.filter((n) => (n.paths ?? []).some((p) => /^examples(\/|$)/.test(p)));
  assert.deepEqual(owners.map((n) => n.id), [], 'a node of the self-map owns the examples directory');
});

// The inventory of this repository lists the example under skipped test data, and takes none of it in as product.
test('ex4 the prescan inventory of this repository skips tests/fixtures/repos/bookshop as test data', () => {
  const { files, skipped } = buildInventory(ROOT);
  const inApp = (p) => p.startsWith(`${APP}/`);
  assert.deepEqual(files.filter(inApp), [], 'files of the example are inventoried as the product');
  const rows = skipped.filter((s) => inApp(s.path));
  assert.ok(rows.length > 0, 'the example is not listed as skipped');
  for (const r of rows) assert.match(r.reason, /test data/, r.path);
});

// The columns each CREATE TABLE declares: the body is split at the commas outside parentheses, and a line that opens
// with a constraint keyword is not a column.
const declaredTables = (sql) => {
  const tables = new Map();
  for (const m of sql.matchAll(/\bCREATE TABLE (\w+)\s*\(/g)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < sql.length && depth > 0; i++) depth += sql[i] === '(' ? 1 : sql[i] === ')' ? -1 : 0;
    const body = sql.slice(start, i - 1);
    const parts = [];
    let d = 0;
    let from = 0;
    for (let k = 0; k < body.length; k++) {
      if (body[k] === '(') d++;
      else if (body[k] === ')') d--;
      else if (body[k] === ',' && d === 0) { parts.push(body.slice(from, k)); from = k + 1; }
    }
    parts.push(body.slice(from));
    const cols = parts.map((x) => x.trim().split(/\s+/)[0]).filter((w) => w && !/^(PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT)$/i.test(w));
    tables.set(m[1], cols);
  }
  return tables;
};

test('ex6 every foreign key of the bookshop migrations names a table the migrations declare and a column that table has', () => {
  const dir = `${APP}/db/migrations`;
  const sql = readdirSync(join(ROOT, dir)).filter((f) => f.endsWith('.sql')).sort()
    .map((f) => read(`${dir}/${f}`).replace(/--.*$/gm, '')).join('\n');
  const tables = declaredTables(sql);
  const refs = [...sql.matchAll(/\bREFERENCES\s+(\w+)\s*\(([^)]*)\)/g)];
  assert.equal(refs.length, [...sql.matchAll(/\bREFERENCES\b/g)].length, 'a REFERENCES has no (column) list');
  assert.ok(refs.length >= 4, `foreign keys: ${refs.length}`);
  for (const [, table, columns] of refs) {
    assert.ok(tables.has(table), `a foreign key points at ${table}, which no migration declares`);
    for (const c of columns.split(',').map((x) => x.trim())) {
      assert.ok(tables.get(table).includes(c), `a foreign key points at ${table}.${c}, which is not a column of it`);
    }
  }
});

// The second demo's map: the committed build of the example, the source of the ER, CRUD and lineage pictures and of the Pages demo/.
test('ex7 the committed map of the bookshop is its own: one entity per migration table, access rows, a viewer, and nothing of this repository', () => {
  const dir = `${APP}/docs/architecture`;
  for (const f of ['architecture.model.json', 'architecture.files.json', 'architecture.layout.json', 'archmap.html']) assert.ok(existsSync(join(ROOT, dir, f)), `${dir}/${f} is not committed`);
  const model = JSON.parse(read(`${dir}/architecture.model.json`));
  assert.equal(model.meta.project, 'bookshop');
  const sql = readdirSync(join(ROOT, `${APP}/db/migrations`)).filter((f) => f.endsWith('.sql')).map((f) => read(`${APP}/db/migrations/${f}`)).join('\n');
  const tables = [...sql.matchAll(/\bCREATE TABLE (\w+)/g)].map((m) => m[1]);
  assert.equal(model.entities.length, tables.length, 'an entity per declared table');
  assert.ok(model.relations.length >= 4, 'foreign keys are relations');
  assert.ok(model.access.length > 0, 'the map has no data access rows');
  const owned = new Set(model.nodes.map((n) => n.id));
  for (const a of model.access) assert.ok(owned.has(a.node), `an access row names ${a.node}, which is no node`);
  assert.doesNotMatch(read(`${dir}/archmap.html`), /claude-archmap|\/Users\//, 'the example viewer names this repository or a local path');
});
