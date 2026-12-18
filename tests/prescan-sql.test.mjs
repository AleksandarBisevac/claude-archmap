import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Case ids (sq1..sq4) lead every title so the suite prints them first.
// The language-neutral SQL extractor of prescan (scripts/lib/prescan/sql.mjs): DDL in .sql files is extracted whatever the
// repository's languages, not only when the python extractor is active.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const REPOS = join(ROOT, 'tests', 'fixtures', 'repos');
const { prescan, areaExtracts, loadExtractors } = await import(pathToFileURL(join(ROOT, 'scripts', 'prescan.mjs')).href);

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const tmpDirs = [];
process.on('exit', () => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});
function makeRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'archmap-sql-'));
  tmpDirs.push(dir);
  execFileSync('git', [...GIT, 'init', '-q'], { cwd: dir });
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  execFileSync('git', [...GIT, 'add', '-A'], { cwd: dir });
  execFileSync('git', [...GIT, 'commit', '-q', '-m', 'fixture'], { cwd: dir });
  return dir;
}

const MIGRATION = `-- the first migration
CREATE TABLE accounts (
  id    integer PRIMARY KEY,
  email text NOT NULL
);

CREATE TABLE notes (
  id         integer,
  account_id integer NOT NULL REFERENCES accounts (id),
  body       text,
  PRIMARY KEY (id)
);

CREATE TABLE tags (
  note_id integer NOT NULL,
  label   text NOT NULL,
  PRIMARY KEY (note_id, label),
  FOREIGN KEY (note_id) REFERENCES notes (id)
);
`;

const fields = (columns) => columns.map((c) => `${c.name} ${c.type}${c.pk ? ' pk' : ''}${c.fk ? ` fk=${c.fk}` : ''}`);

test('sq1 a repository with only .ts and .sql files yields the tables, columns and foreign keys of its migrations', async () => {
  const dir = makeRepo({
    'package.json': '{"name":"svc","version":"1.0.0"}\n',
    'src/index.ts': 'export const answer: number = 42;\n',
    'db/migrations/001_init.sql': MIGRATION,
  });
  const out = await prescan(dir);
  assert.ok(!out.stacks.includes('python'), `no python stack: ${out.stacks}`);
  assert.equal(out.extracts.python, undefined, 'the python extractor is not active');
  const sql = out.extracts.sql;
  assert.ok(sql, `extracts.sql is present: ${Object.keys(out.extracts)}`);
  assert.deepEqual(
    sql.sqlTables.map((t) => `${t.table} ${t.op} ${t.evidence[0].path}:${t.evidence[0].lines}`),
    ['accounts ddl db/migrations/001_init.sql:2-5', 'notes ddl db/migrations/001_init.sql:7-12', 'tags ddl db/migrations/001_init.sql:14-19'],
  );
  const byTable = Object.fromEntries(sql.sqlTables.map((t) => [t.table, fields(t.columns)]));
  assert.deepEqual(byTable.accounts, ['id integer pk', 'email text']);
  assert.deepEqual(byTable.notes, ['id integer pk', 'account_id integer fk=accounts.id', 'body text']);
  assert.deepEqual(byTable.tags, ['note_id integer pk fk=notes.id', 'label text pk']);

  // the area slices carry them as table rows (merge.mjs makes the entities from those) and as sqlTables rows
  const tables = areaExtracts(out).flatMap((a) => a.slice.tables);
  assert.deepEqual(tables.map((t) => `${t.orm} ${t.table} ${t.file}:${t.lines}`).sort(), [
    'sql accounts db/migrations/001_init.sql:2-5',
    'sql notes db/migrations/001_init.sql:7-12',
    'sql tags db/migrations/001_init.sql:14-19',
  ]);
  assert.deepEqual(tables.find((t) => t.table === 'notes').fields, ['id integer pk', 'account_id integer fk=accounts.id', 'body text']);
  const rows = areaExtracts(out).flatMap((a) => a.slice.sqlTables);
  assert.deepEqual(rows, ['accounts ddl db/migrations/001_init.sql:2', 'notes ddl db/migrations/001_init.sql:7', 'tags ddl db/migrations/001_init.sql:14']);
});

test('sq2 the bookshop fixture (TypeScript service, SQL migrations) gets its tables, columns and foreign keys', async () => {
  const out = await prescan(join(REPOS, 'bookshop'));
  const sql = out.extracts.sql;
  assert.ok(sql, 'extracts.sql is present');
  const byTable = Object.fromEntries(sql.sqlTables.filter((t) => t.columns).map((t) => [t.table, t]));
  assert.deepEqual(Object.keys(byTable).sort(), ['authors', 'books', 'customers', 'inventory', 'order_items', 'orders', 'payments']);
  assert.deepEqual(fields(byTable.books.columns), ['id integer pk', 'author_id integer fk=authors.id', 'title text', 'isbn text', 'price_cents integer']);
  assert.deepEqual(fields(byTable.order_items.columns), [
    'order_id integer pk fk=orders.id', 'book_id integer pk fk=books.id', 'quantity integer', 'unit_price_cents integer',
  ]);
  assert.equal(byTable.payments.evidence[0].path, 'db/migrations/003_payments.sql');
  assert.ok(sql.sqlTables.every((t) => t.op === 'ddl'), 'only DDL rows: the .ts string literals are the node scanner\'s');
});

test('sq3 a python repository keeps exactly its extract: no sql extract beside python, the .sql rows still in the python one', async () => {
  const all = await loadExtractors();
  assert.ok(all.some((p) => p.id === 'sql'), 'the sql plug-in is loaded');
  const withSql = await prescan(join(REPOS, 'python-api'));
  const withoutSql = await prescan(join(REPOS, 'python-api'), { extractors: all.filter((p) => p.id !== 'sql') });
  assert.equal(withSql.extracts.sql, undefined, 'python reads the .sql files itself');
  assert.equal(JSON.stringify(withSql), JSON.stringify(withoutSql), 'the whole result is byte-identical with and without the sql plug-in');
  const fines = withSql.extracts.python.sqlTables.filter((t) => t.table === 'fines');
  assert.deepEqual(fines.map((t) => `${t.op} ${t.evidence[0].path}:${t.evidence[0].lines}`), ['ddl app/schema.sql:2-6']);
  assert.ok(Array.isArray(fines[0].columns) && fines[0].columns.length > 0, 'the CREATE TABLE keeps its columns');
  const tables = areaExtracts(withSql).flatMap((a) => a.slice.tables.filter((t) => t.table === 'fines'));
  assert.equal(tables.length, 1, 'one table row for fines, not two');
});

test('sq4 a repository with no .sql file runs no sql extract, and a .sql file of another kind (a query) adds no row', async () => {
  const none = await prescan(makeRepo({ 'package.json': '{"name":"x"}\n', 'src/a.ts': 'export const a = 1;\n' }));
  assert.equal(none.extracts.sql, undefined);
  const dir = makeRepo({
    'src/a.ts': 'export const a = 1;\n',
    'queries/top.sql': 'SELECT id, name FROM customers WHERE id > 1;\n',
  });
  const out = await prescan(dir);
  assert.deepEqual(out.extracts.sql.sqlTables, []);
  assert.equal(out.extracts.sql.scanned, 1);
});
