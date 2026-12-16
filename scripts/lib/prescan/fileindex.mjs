// fileindex.mjs - the file index: the tracked files of one commit, as the viewer's Explorer panel reads them.
//
// The index is a pure function of the git tree of a commit (paths, blob sizes, blob contents): `git ls-tree -r -l -z`
// lists mode, blob id, size and path, `git cat-file --batch` (fed in chunks) gives the line counts, and nothing is read
// from the work tree, so a dirty tree or an untracked file changes nothing. Every git call is `execFileSync('git', [...])`
// with an argument array: no shell, and no scanned file is ever executed or checked out.
//
//   { schemaVersion, commit, scope, counts{files,listed,dirs,bytes,lines,skipped,unlisted},
//     dirs[{d, f[[name, bytes, lines]], x?}], skipped[{dir, files, reason}], collapsed[{dir, files, bytes, lines}],
//     marks{entry, manifests, ci, containers} }
//
// `d` is the repo-relative directory ("" for the root); dirs and rows are in code-unit order; `lines` is null for a blob
// that could not be read. `x` is how many files of the directory are not listed: binaries, lockfiles, minified bundles,
// source maps, files over 512 KB (the inventory's rule, notListedKind), symlinks and submodule links - counted, never
// read. Whole directories of test data, audit records and vendored or generated code are `skipped` rows. Above FILES_CAP
// rows, capFileIndex collapses directories into `collapsed`. counts.bytes and counts.lines total every listed file, the
// collapsed ones included; counts.files = listed + skipped + unlisted + the files of collapsed[].
// Node >= 18, ESM, zero dependencies.

import { execFileSync } from 'node:child_process';
import {
  AUDIT_DIR,
  AUDIT_REASON,
  MAX_FILE_BYTES,
  byCodeUnit,
  isAuditPath,
  notListedKind,
  skippedDirOf,
  testDataOf,
  testDataReason,
} from './inventory.mjs';
import { genericRecipe } from './generic.mjs';
import { nodeResolver } from '../owner.mjs';

export const SCHEMA_VERSION = 1;
export const FILES_CAP = 5000;
const CHUNK_IDS = 2000; // blob ids per `git cat-file --batch` call
const CHUNK_BYTES = 16 * 1024 * 1024; // blob bytes per call, so no output buffer limit is ever hit
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

const git = (repo, args, opts = {}) => execFileSync('git', args, { cwd: repo, maxBuffer: GIT_MAX_BUFFER, stdio: ['pipe', 'pipe', 'pipe'], ...opts });

/** A scope as repo-relative path ("" for the whole repo); throws for one that leaves the repo. */
export function normaliseScope(scope) {
  const s = String(scope ?? '').replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (s === '.') return '';
  if (s.startsWith('/') || s.split('/').includes('..')) throw new Error(`--scope must be a path inside the repo: ${scope}`);
  return s;
}

/** The full sha of `commit` in the repository at `repo`; throws a readable error for a non-repository or an unknown commit. */
export function resolveCommit(repo, commit) {
  try {
    git(repo, ['rev-parse', '--git-dir']);
  } catch {
    throw new Error(`not a git repository: ${repo}`);
  }
  const name = String(commit ?? '');
  if (!name || name.startsWith('-')) throw new Error(`unknown commit: ${name}`);
  try {
    return git(repo, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]).toString('utf8').trim();
  } catch {
    throw new Error(`unknown commit: ${name}`);
  }
}

/**
 * Every entry of the tree of `commit` (under `scope`): [{mode, type, id, size, path}], `size` null for a submodule link.
 * `git ls-tree -r -l -z`, paths from the repository root, in git's order.
 */
export function listTree(repo, commit, scope = '') {
  const args = ['ls-tree', '-r', '-l', '-z', '--full-tree', commit];
  if (scope) args.push('--', scope);
  const out = [];
  for (const rec of git(repo, args).toString('utf8').split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [mode, type, id, size] = rec.slice(0, tab).split(/ +/);
    out.push({ mode, type, id, size: /^\d+$/.test(size) ? Number(size) : null, path: rec.slice(tab + 1) });
  }
  return out;
}

// The number of lines of a blob: newline bytes, plus one when the last line has no newline. An empty blob has none.
function countLines(buf) {
  if (buf.length === 0) return 0;
  let n = 0;
  for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, i + 1)) n++;
  return buf[buf.length - 1] === 10 ? n : n + 1;
}

/**
 * Read blobs through `git cat-file --batch`, in chunks bounded by count and by total bytes (`sizes` are the ls-tree sizes).
 * Returns a Map id -> {lines, text?}; lines is null for a missing object; `text` (utf8) only for ids in `wantText`.
 */
export function readBlobs(repo, ids, sizes, wantText = new Set()) {
  const out = new Map();
  const todo = [...new Set(ids)];
  let at = 0;
  while (at < todo.length) {
    const chunk = [];
    let bytes = 0;
    while (at < todo.length && chunk.length < CHUNK_IDS && (chunk.length === 0 || bytes + (sizes.get(todo[at]) ?? 0) <= CHUNK_BYTES)) {
      bytes += sizes.get(todo[at]) ?? 0;
      chunk.push(todo[at++]);
    }
    const buf = git(repo, ['cat-file', '--batch'], { input: `${chunk.join('\n')}\n`, maxBuffer: bytes + chunk.length * 128 + 1024 * 1024 });
    let pos = 0;
    for (const id of chunk) {
      const nl = buf.indexOf(10, pos);
      const header = buf.toString('latin1', pos, nl).split(' ');
      if (header[1] === 'missing' || header.length < 3) {
        out.set(id, { lines: null });
        pos = nl + 1;
        continue;
      }
      const size = Number(header[2]);
      const body = buf.subarray(nl + 1, nl + 1 + size);
      out.set(id, { lines: countLines(body), ...(wantText.has(id) ? { text: body.toString('utf8') } : {}) });
      pos = nl + 1 + size + 1;
    }
  }
  return out;
}

// The skipped directory a path sits in, as { dir, reason }, or null. The same order as the inventory: vendored or generated,
// the audit records, then test data (judged on the path relative to the scope).
function skippedOf(path, scope) {
  const vendored = skippedDirOf(path);
  if (vendored) {
    const segs = path.split('/');
    return { dir: segs.slice(0, segs.indexOf(vendored) + 1).join('/'), reason: `inside vendored or generated directory ${vendored}` };
  }
  if (isAuditPath(path)) return { dir: AUDIT_DIR, reason: AUDIT_REASON };
  const data = testDataOf(path, scope);
  return data ? { dir: data.dir, reason: testDataReason(data) } : null;
}

const SYMLINK_MODE = '120000';

/**
 * Build the full (uncapped) index of `commit`. `repo` is any directory of the work tree or the repository itself.
 * Returns the index object; see the header for its shape.
 */
export function buildFileIndex(repo, { commit, scope = '' } = {}) {
  const sha = resolveCommit(repo, commit);
  const sc = normaliseScope(scope);
  const entries = listTree(repo, sha, sc);
  const dirs = new Map(); // d -> { f: [], x: 0 }
  const skipped = new Map(); // dir -> { dir, files, reason }
  const sizes = new Map();
  const pending = []; // listed files, to be read: { d, name, path, id, size }
  const dirOf = (d) => {
    if (!dirs.has(d)) dirs.set(d, { f: [], x: 0 });
    return dirs.get(d);
  };
  let unlisted = 0;
  let skippedFiles = 0;
  for (const e of entries) {
    const slash = e.path.lastIndexOf('/');
    const d = slash === -1 ? '' : e.path.slice(0, slash);
    const skip = skippedOf(e.path, sc);
    if (skip) {
      const row = skipped.get(skip.dir) ?? { dir: skip.dir, files: 0, reason: skip.reason };
      row.files++;
      skipped.set(skip.dir, row);
      skippedFiles++;
      continue;
    }
    // a symlink or a submodule link is not a file of the project: counted, its target never followed
    if (e.mode === SYMLINK_MODE || e.type !== 'blob' || e.size === null || notListedKind(e.path, e.size, MAX_FILE_BYTES)) {
      dirOf(d).x++;
      unlisted++;
      continue;
    }
    sizes.set(e.id, e.size);
    pending.push({ d, name: e.path.slice(slash + 1), path: e.path, id: e.id, size: e.size });
  }
  const manifestIds = new Set(pending.filter((p) => p.name === 'package.json').map((p) => p.id));
  const blobs = readBlobs(repo, pending.map((p) => p.id), sizes, manifestIds);
  const texts = new Map(pending.filter((p) => manifestIds.has(p.id)).map((p) => [p.path, blobs.get(p.id)?.text ?? null]));
  let bytes = 0;
  let lines = 0;
  for (const p of pending) {
    const n = blobs.get(p.id)?.lines ?? null;
    dirOf(p.d).f.push([p.name, p.size, n]);
    bytes += p.size;
    if (n !== null) lines += n;
  }
  const dirRows = [...dirs.keys()].sort(byCodeUnit).map((d) => {
    const e = dirs.get(d);
    const row = { d, f: e.f.sort((a, b) => byCodeUnit(a[0], b[0])) };
    if (e.x > 0) row.x = e.x;
    return row;
  });
  const listed = pending.length;
  const recipe = genericRecipe(pending.map((p) => p.path).sort(byCodeUnit), (p) => texts.get(p) ?? null);
  return {
    schemaVersion: SCHEMA_VERSION,
    commit: sha,
    scope: sc,
    counts: { files: entries.length, listed, dirs: dirRows.length, bytes, lines, skipped: skippedFiles, unlisted },
    dirs: dirRows,
    skipped: [...skipped.values()].sort((a, b) => byCodeUnit(a.dir, b.dir)),
    collapsed: [],
    marks: { entry: recipe.entryPoints, manifests: recipe.manifests, ci: recipe.ci, containers: recipe.containers },
  };
}

const KEYS = ['schemaVersion', 'commit', 'scope', 'counts', 'dirs', 'skipped', 'collapsed', 'marks'];
const rowPath = (d, name) => (d === '' ? name : `${d}/${name}`);

/**
 * Keep an index within `cap` listed rows. A pure function: the input is not changed. Whole directories collapse into
 * `collapsed` rows {dir, files, bytes, lines} (every file of the directory, listed or not) in a fixed order: directories
 * with no file `keep(path)` accepts first, then those with one; within each group the directory with the most rows first,
 * ties by path in code-unit order; it stops as soon as the rows fit. `keep(path)` is the caller's: true for a file that a
 * model node maps or any evidence cites. Directories without rows (only unlisted files) have nothing to save and stay.
 */
export function capFileIndex(index, { cap = FILES_CAP, keep = () => false } = {}) {
  const limit = Number.isInteger(cap) && cap >= 0 ? cap : FILES_CAP;
  const base = [...(index.collapsed ?? [])];
  let listed = index.dirs.reduce((n, e) => n + e.f.length, 0);
  const order = index.dirs
    .filter((e) => e.f.length > 0)
    .map((e) => ({ e, kept: e.f.some((r) => keep(rowPath(e.d, r[0]))) }))
    .sort((a, b) => Number(a.kept) - Number(b.kept) || b.e.f.length - a.e.f.length || byCodeUnit(a.e.d, b.e.d));
  const gone = new Set();
  const added = [];
  let unlistedGone = 0;
  for (const { e } of order) {
    if (listed <= limit) break;
    gone.add(e.d);
    listed -= e.f.length;
    const x = e.x ?? 0;
    unlistedGone += x;
    added.push({
      dir: e.d,
      files: e.f.length + x,
      bytes: e.f.reduce((n, r) => n + r[1], 0),
      lines: e.f.reduce((n, r) => n + (r[2] ?? 0), 0),
    });
  }
  const dirs = index.dirs.filter((e) => !gone.has(e.d)).map((e) => ({ ...e, f: e.f.map((r) => [...r]) }));
  const out = {};
  for (const k of KEYS) if (k in index) out[k] = index[k];
  for (const k of Object.keys(index)) if (!(k in out)) out[k] = index[k];
  out.dirs = dirs;
  out.collapsed = [...base, ...added].sort((a, b) => byCodeUnit(a.dir, b.dir));
  out.counts = { ...index.counts, listed, dirs: dirs.length, unlisted: (index.counts?.unlisted ?? 0) - unlistedGone };
  return out;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// every path an `evidence` array anywhere in the model cites
function citedPaths(model) {
  const out = new Set();
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (isObj(v)) {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'evidence' && Array.isArray(x)) for (const e of x) if (isObj(e) && typeof e.path === 'string') out.add(e.path);
        walk(x);
      }
    }
  };
  walk(model);
  return out;
}

/**
 * The `keep(path)` rule of capFileIndex for one model, the one rule the CLI (scripts/fileindex.mjs --model) and the
 * pipeline (render's sidecar) share: a file is kept when a node's `paths` map it (the owner rule of lib/owner.mjs) or
 * any `evidence` array of the model cites it. A model that is not an object, or that maps and cites nothing, keeps nothing.
 */
export function keepForModel(model) {
  const nodes = new Map((isObj(model) && Array.isArray(model.nodes) ? model.nodes : []).filter((n) => isObj(n) && typeof n.id === 'string').map((n) => [n.id, n]));
  const owner = nodeResolver(nodes);
  const cited = citedPaths(model);
  return (path) => cited.has(path) || owner(path) !== null;
}

/**
 * The index as text: deterministic JSON, keys in the fixed order of the header, two-space indentation, one directory (or
 * skipped or collapsed row) per line so adding a file changes one line, one trailing newline.
 */
export function fileIndexText(index) {
  const j = (v) => JSON.stringify(v);
  const keys = [...KEYS.filter((k) => k in index), ...Object.keys(index).filter((k) => !KEYS.includes(k)).sort(byCodeUnit)];
  const parts = keys.map((k) => {
    const v = index[k];
    if (k === 'marks' && v && typeof v === 'object' && !Array.isArray(v)) {
      const inner = Object.keys(v).map((m) => `    ${j(m)}: ${j(v[m])}`);
      return `  ${j(k)}: {\n${inner.join(',\n')}\n  }`;
    }
    if (Array.isArray(v) && v.length > 0 && v.every((x) => x !== null && typeof x === 'object')) {
      return `  ${j(k)}: [\n${v.map((x) => `    ${j(x)}`).join(',\n')}\n  ]`;
    }
    return `  ${j(k)}: ${j(v)}`;
  });
  return `{\n${parts.join(',\n')}\n}\n`;
}
