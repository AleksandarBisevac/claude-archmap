// sql.mjs - the language-neutral SQL file extractor of prescan.
//
//   { scanned, sqlTables[], skipped{sqlTables}, truncated{sqlTables} }
// Plain SQL in .sql files (a schema, a migration or a dump kept beside the code), whatever languages the repository is
// written in: one row per table, op and statement, {table, op, columns?, evidence: [{path, lines}]}. A CREATE TABLE row
// carries its `columns` [{name, type, pk, fk}] (column constraints and table-level PRIMARY KEY / FOREIGN KEY ... REFERENCES),
// which makes it a declared table. This plug-in keeps the DDL rows only (op ddl): a repository without python has no
// raw-SQL scan of its string literals, and a .sql file there is as often a dbt model or a query as a schema. A repository
// with python is read by the python extractor, which keeps every op of a .sql file through `sqlFileRows` below, so the
// python extract is the same with or without this plug-in (prescan.mjs does not run it beside python).
// Items sort by path then line, each kind has a ceiling counted in `truncated`. The files are only read as text.
// The default export is the plug-in object ({ id, detect, scans, extract }) that prescan.mjs loads.
// Node >= 18, ESM, zero dependencies.

import { byCodeUnit } from './inventory.mjs';
import { sqlStatements } from './generic.mjs';

export const KINDS = ['sqlTables'];
export const MAX_ITEMS = 20000; // per kind: a ceiling against a pathological repo
const MAX_TEXT = 200;

const clip = (s) => (typeof s === 'string' ? s.slice(0, MAX_TEXT) : s);
export const isSqlFile = (p) => /\.sql$/i.test(p);

/**
 * The rows of one .sql file: { rows: [{table, op, columns?, evidence}], skipped }, one row per table, op and statement.
 * `skipped` counts the table names a template placeholder hides, never guessed.
 */
export function sqlFileRows(path, src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
  const lineOf = (off) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const { statements, skipped } = sqlStatements(src);
  const rows = [];
  for (const st of statements) {
    const x = lineOf(st.a);
    const y = lineOf(Math.max(st.a, st.b - 1));
    const ev = [{ path, lines: y > x ? `${x}-${y}` : `${x}` }];
    for (const r of st.refs) rows.push({ ...r, table: clip(r.table), evidence: ev });
  }
  return { rows, skipped };
}

const lineNo = (item) => Number(item.evidence[0].lines.split('-')[0]);

/** Extract the DDL rows of every .sql file in `files` (repo-relative paths), reading them through `read`. */
export function extractSql(files, read) {
  const rows = [];
  let skipped = 0;
  let scanned = 0;
  for (const path of files.filter(isSqlFile).slice().sort(byCodeUnit)) {
    const src = read(path);
    if (typeof src !== 'string') continue;
    scanned++;
    const got = sqlFileRows(path, src);
    skipped += got.skipped;
    rows.push(...got.rows.filter((r) => r.op === 'ddl'));
  }
  rows.sort((a, b) => byCodeUnit(a.evidence[0].path, b.evidence[0].path) || lineNo(a) - lineNo(b));
  return {
    scanned,
    skipped: { sqlTables: skipped },
    sqlTables: rows.slice(0, MAX_ITEMS),
    truncated: { sqlTables: Math.max(0, rows.length - MAX_ITEMS) },
  };
}

const plugin = {
  id: 'sql',
  // The stack is not named (a .sql file says no language); the extractor runs wherever one is inventoried.
  detect: () => false,
  scans: (inventory) => inventory.files.some(isSqlFile),
  // python reads the .sql files itself: prescan.mjs leaves this plug-in out of a repository where it runs
  coveredBy: 'python',
  extract: extractSql,
};

export default plugin;
