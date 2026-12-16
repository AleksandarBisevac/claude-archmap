import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSchema } from '../scripts/lib/jsonschema.mjs';

// Case ids (fi1..fi10) lead every title so the suite prints them first.
// fileindex.mjs: the committed file index (tracked files of a commit, sizes, line counts, caps).
// Fixture repos are built in os.tmpdir() with `git init`; every name in them is fictional.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const FILEINDEX = join(ROOT, 'scripts', 'fileindex.mjs');
const LIB = join(ROOT, 'scripts', 'lib', 'prescan', 'fileindex.mjs');
const SCHEMA_PATH = join(ROOT, 'schema', 'archmap-files.schema.json');

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...args) => execFileSync('git', [...GIT, ...args], { cwd, encoding: 'utf8' });
const gitBuf = (cwd, ...args) => execFileSync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 });

const tmpDirs = [];
process.on('exit', () => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};

const PNG = (n) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, n]);
const GITLINK = '1234567890abcdef1234567890abcdef12345678';

// files: { relPath: string|Buffer }. `links` are symlinks { relPath: target }, `exec` are paths made executable,
// `gitlinks` are submodule links { relPath: sha } (a mode 160000 entry, no submodule checkout needed).
function makeRepo(files, { links = {}, exec = [], gitlinks = {}, commit = true } = {}) {
  const dir = tmp('archmap-fileindex-');
  git(dir, 'init', '-q');
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  for (const rel of exec) chmodSync(join(dir, rel), 0o755);
  for (const [rel, target] of Object.entries(links)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    symlinkSync(target, join(dir, rel));
  }
  git(dir, 'add', '-A');
  for (const [rel, sha] of Object.entries(gitlinks)) git(dir, 'update-index', '--add', '--cacheinfo', `160000,${sha},${rel}`);
  if (commit) git(dir, 'commit', '-q', '-m', 'fixture');
  return dir;
}
const head = (repo) => git(repo, 'rev-parse', 'HEAD').trim();

const run = (repo, ...extra) => {
  const r = spawnSync(process.execPath, [FILEINDEX, repo, ...extra], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};
const build = (repo, ...extra) => {
  const r = run(repo, '--commit', head(repo), ...extra);
  assert.equal(r.status, 0, r.stderr);
  return { text: r.stdout, index: JSON.parse(r.stdout) };
};

const lineCount = (buf) => {
  const s = buf.toString('latin1');
  if (!s.length) return 0;
  return (s.match(/\n/g) || []).length + (s.endsWith('\n') ? 0 : 1);
};
const rowsOf = (index) => index.dirs.flatMap((e) => (e.f ?? []).map((r) => [e.d === '' ? r[0] : `${e.d}/${r[0]}`, r[1], r[2]]));
const listedPaths = (index) => rowsOf(index).map((r) => r[0]);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

// The multi-purpose fixture. The unlisted and skipped parts are named so each case can pin them.
const BIG = Buffer.from('line of text that repeats\n'.repeat(Math.ceil((600 * 1024) / 26)));
const FILES = {
  'README.md': '# Fictional shop\n',
  'package.json': '{"name":"shop","main":"src/server.js"}\n',
  Dockerfile: 'FROM node:18\n',
  '.github/workflows/ci.yml': 'name: ci\non: push\n',
  'src/server.js': 'const a = 1;\nconst b = 2;\n',
  'src/util/helpers.js': 'export const h = 1;\nexport const g = 2;',
  'src/util/Zed.js': '// naïve café\nx\n',
  'src/util/empty.txt': '',
  'src/util/deep/d.js': 'd\n',
  'src/util-extra/x.js': 'x\n',
  'B/b.js': 'b\n',
  'notes/crlf.txt': 'a\r\nb\r\n',
  'notes/lone-newline.txt': '\n',
  // skipped directories
  'tests/fixtures/data/a.json': '{"a":1}\n',
  'tests/fixtures/b.json': '{"b":2}\n',
  'tests/fixtures/c.json': '{"c":3}\n',
  'docs/audit/audit-plan.json': '{}\n',
  'docs/audit/journal/2026-01.jsonl': '{"k":1}\n',
  'node_modules/dep/index.js': 'module.exports = 1;\n',
  'web/node_modules/dep/index.js': 'module.exports = 2;\n',
  // not listed: counted in x
  'assets/logo.png': PNG(1),
  'assets/icon.png': PNG(2),
  'package-lock.json': '{"lockfileVersion":3}\n',
  'public/app.min.js': 'var a=1;\n',
  'big/huge.txt': BIG,
  'tools/run.sh': '#!/bin/sh\ntouch "$(dirname "$0")/../ran.marker"\n',
};
const OPTS = { links: { 'src/link.js': 'server.js' }, gitlinks: { 'ext/sub': GITLINK }, exec: ['tools/run.sh'] };
const LISTED = [
  '.github/workflows/ci.yml',
  'B/b.js',
  'Dockerfile',
  'README.md',
  'notes/crlf.txt',
  'notes/lone-newline.txt',
  'package.json',
  'src/server.js',
  'src/util-extra/x.js',
  'src/util/Zed.js',
  'src/util/deep/d.js',
  'src/util/empty.txt',
  'src/util/helpers.js',
  'tools/run.sh',
];
const UNLISTED = { assets: 2, big: 1, '': 1, public: 1, src: 1, ext: 1 }; // dir -> count in x
const SKIPPED = { 'tests/fixtures': 3, 'docs/audit': 2, node_modules: 1, 'web/node_modules': 1 }; // dir -> files

test('fi1 two runs over one commit give byte-identical text, and a dirty work tree or an untracked file changes nothing', () => {
  const repo = makeRepo(FILES, OPTS);
  const a = build(repo).text;
  const b = build(repo).text;
  assert.equal(a, b, 'two runs differ');
  assert.ok(a.endsWith('}\n') && !a.endsWith('\n\n'), 'one trailing newline');
  assert.ok(a.split('\n').length > 5, 'fixed indentation, one entry per line - not a single line');
  // the work tree moves on: edit a tracked file, delete one, add an untracked one, stage something new
  writeFileSync(join(repo, 'src/server.js'), 'changed\n'.repeat(50));
  rmSync(join(repo, 'README.md'));
  writeFileSync(join(repo, 'untracked.txt'), 'never committed\n');
  writeFileSync(join(repo, 'staged.txt'), 'staged only\n');
  git(repo, 'add', 'staged.txt');
  assert.equal(build(repo).text, a, 'the work tree leaked into the index');
  assert.ok(!a.includes('untracked.txt') && !a.includes('staged.txt'));
  // the repo path does not appear in the output (no absolute path, no machine name)
  assert.ok(!a.includes(repo) && !a.includes(tmpdir()), 'an absolute path leaked');
  // --out writes the same bytes and prints nothing
  const out = join(tmp('archmap-fileindex-out-'), 'architecture.files.json');
  const r = run(repo, '--commit', head(repo), '--out', out);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(out, 'utf8'), a);
  assert.equal(r.stdout, '', 'nothing on stdout when --out is given');
});

test('fi2 directories and files are in code-unit order and the root directory is the empty string', () => {
  const { index } = build(makeRepo(FILES, OPTS));
  const ds = index.dirs.map((e) => e.d);
  assert.equal(ds[0], '', 'the root comes first and is the empty string');
  assert.deepEqual(ds, [...ds].sort(), 'dirs are not in code-unit order');
  // "-" sorts before "/": src/util-extra is before src/util/deep, though src/util is before both
  assert.ok(ds.indexOf('src/util') < ds.indexOf('src/util-extra') && ds.indexOf('src/util-extra') < ds.indexOf('src/util/deep'), ds.join(' | '));
  // "." and uppercase sort before lowercase
  assert.ok(ds.indexOf('.github/workflows') < ds.indexOf('B') && ds.indexOf('B') < ds.indexOf('src'), ds.join(' | '));
  const util = index.dirs.find((e) => e.d === 'src/util');
  assert.deepEqual(util.f.map((r) => r[0]), ['Zed.js', 'empty.txt', 'helpers.js'], 'files sorted by name in code-unit order');
  const root = index.dirs.find((e) => e.d === '');
  assert.deepEqual(root.f.map((r) => r[0]), ['Dockerfile', 'README.md', 'package.json']);
  assert.deepEqual(index.skipped.map((s) => s.dir), index.skipped.map((s) => s.dir).sort(), 'skipped rows are in code-unit order');
  assert.equal(new Set(ds).size, ds.length, 'a directory appears once');
});

test('fi3 test data, docs/audit and vendored directories are skipped rows with a reason and a file count, and none of their files is listed', () => {
  const { index, text } = build(makeRepo(FILES, OPTS));
  const byDir = Object.fromEntries(index.skipped.map((s) => [s.dir, s]));
  assert.deepEqual(Object.fromEntries(index.skipped.map((s) => [s.dir, s.files])), SKIPPED, JSON.stringify(index.skipped));
  assert.match(byDir['tests/fixtures'].reason, /test data/);
  assert.match(byDir['docs/audit'].reason, /audit/);
  assert.match(byDir.node_modules.reason, /vendor|generated/);
  assert.match(byDir['web/node_modules'].reason, /vendor|generated/);
  for (const s of index.skipped) assert.ok(typeof s.reason === 'string' && s.reason.length > 0);
  assert.equal(index.counts.skipped, sum(Object.values(SKIPPED)));
  for (const p of listedPaths(index)) {
    assert.ok(!/^(tests\/fixtures|docs\/audit|node_modules|web\/node_modules)\//.test(p), `${p} is listed but its directory is skipped`);
  }
  assert.ok(!index.dirs.some((e) => /^(tests\/fixtures|docs\/audit|node_modules|web\/node_modules)(\/|$)/.test(e.d)), 'a skipped directory has a dirs[] entry');
  assert.ok(!text.includes('audit-plan.json') && !text.includes('a.json'), 'a file under a skipped directory is named');
});

test('fi4 binary, lockfile, minified, oversized, symlink and submodule files are counted in x and never read', () => {
  const repo = makeRepo(FILES, OPTS);
  const shimDir = tmp('archmap-fileindex-shim-');
  const log = join(shimDir, 'git.log');
  const stdinLog = join(shimDir, 'git.stdin');
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(
    join(shimDir, 'git'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncase "$*" in\n  *cat-file*--batch*) tee -a "${stdinLog}" | "${real}" "$@" ;;\n  *) exec "${real}" "$@" ;;\nesac\n`,
  );
  chmodSync(join(shimDir, 'git'), 0o755);
  const r = spawnSync(process.execPath, [FILEINDEX, repo, '--commit', head(repo)], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${shimDir}${delimiter}${process.env.PATH}` },
  });
  assert.equal(r.status, 0, r.stderr);
  const index = JSON.parse(r.stdout);
  const x = Object.fromEntries(index.dirs.filter((e) => e.x).map((e) => [e.d, e.x]));
  assert.deepEqual(x, UNLISTED, JSON.stringify(x));
  assert.equal(index.counts.unlisted, sum(Object.values(UNLISTED)));
  assert.deepEqual(listedPaths(index).sort(), LISTED, 'exactly the readable text files are rows');
  for (const e of index.dirs) for (const row of e.f ?? []) assert.ok(Number.isInteger(row[2]), `${e.d}/${row[0]} has no line count`);
  // never read: only the blob ids of listed files reach `git cat-file --batch`
  assert.ok(existsSync(stdinLog), 'line counts are read through git cat-file --batch');
  const asked = new Set(readFileSync(stdinLog, 'utf8').split('\n').filter(Boolean));
  const blob = (p) => git(repo, 'rev-parse', `HEAD:${p}`).trim();
  for (const p of LISTED) assert.ok(asked.has(blob(p)), `${p} was not read`);
  for (const p of ['assets/logo.png', 'assets/icon.png', 'package-lock.json', 'public/app.min.js', 'big/huge.txt', 'src/link.js', 'tests/fixtures/b.json', 'docs/audit/audit-plan.json', 'node_modules/dep/index.js']) {
    assert.ok(!asked.has(blob(p)), `${p} was read`);
  }
  assert.ok(!asked.has(GITLINK), 'the submodule commit was read');
  assert.equal(asked.size, LISTED.length, `read ${asked.size} blobs: ${[...asked].join(' ')}`);
});

test('fi5 bytes equal the blob sizes and line counts are right, including a file with no trailing newline', () => {
  const repo = makeRepo(FILES, OPTS);
  const { index } = build(repo);
  const rows = rowsOf(index);
  assert.equal(rows.length, LISTED.length);
  for (const [p, bytes, lines] of rows) {
    const body = gitBuf(repo, 'cat-file', 'blob', `HEAD:${p}`);
    assert.equal(bytes, Number(git(repo, 'cat-file', '-s', `HEAD:${p}`)), `${p} bytes`);
    assert.equal(bytes, body.length, `${p} bytes vs content`);
    assert.equal(lines, lineCount(body), `${p} lines`);
  }
  const row = (p) => rows.find((r) => r[0] === p);
  assert.deepEqual(row('src/util/helpers.js').slice(2), [2], 'no trailing newline: the last line still counts');
  assert.deepEqual(row('src/util/empty.txt').slice(1), [0, 0], 'an empty file is 0 bytes, 0 lines');
  assert.deepEqual(row('notes/lone-newline.txt').slice(1), [1, 1]);
  assert.deepEqual(row('notes/crlf.txt').slice(1), [6, 2]);
  assert.equal(row('src/util/Zed.js')[1], Buffer.byteLength('// naïve café\nx\n'), 'bytes, not characters');
  assert.equal(index.counts.lines, sum(rows.map((r) => r[2])));
  assert.equal(index.counts.bytes, sum(rows.map((r) => r[1])));
  const files = git(repo, 'ls-files').split('\n').filter(Boolean);
  assert.equal(index.counts.files, files.length, 'counts.files is every tracked file');
  assert.equal(index.counts.listed, LISTED.length);
  assert.equal(index.counts.dirs, index.dirs.length);
  assert.equal(index.counts.files, index.counts.listed + index.counts.skipped + index.counts.unlisted + sum((index.collapsed ?? []).map((c) => c.files)));
  assert.equal(index.schemaVersion, 1);
  assert.equal(index.commit, head(repo));
  assert.equal(index.scope, '');
  assert.deepEqual(Object.keys(index.marks).sort(), ['ci', 'containers', 'entry', 'manifests']);
  assert.ok(index.marks.manifests.includes('package.json'), JSON.stringify(index.marks));
  assert.ok(index.marks.ci.includes('.github/workflows/ci.yml'), JSON.stringify(index.marks));
  assert.ok(index.marks.containers.includes('Dockerfile'), JSON.stringify(index.marks));
  assert.ok(index.marks.entry.includes('src/server.js'), JSON.stringify(index.marks));
});

test('fi6 --scope lists only the subtree and keeps repo-relative paths', () => {
  const repo = makeRepo(FILES, OPTS);
  const { index } = build(repo, '--scope', 'src');
  assert.equal(index.scope, 'src');
  assert.deepEqual(index.dirs.map((e) => e.d), ['src', 'src/util', 'src/util-extra', 'src/util/deep']);
  assert.deepEqual(listedPaths(index).sort(), LISTED.filter((p) => p.startsWith('src/')));
  assert.equal(index.counts.files, git(repo, 'ls-files', 'src').split('\n').filter(Boolean).length);
  assert.equal(index.counts.unlisted, 1, 'the symlink under src');
  assert.equal(index.counts.skipped, 0);
  assert.ok(!JSON.stringify(index).includes('README.md'), 'a file outside the scope is named');
  for (const list of Object.values(index.marks)) for (const p of list) assert.ok(p.startsWith('src/'), `mark ${p} is outside the scope`);
  // a trailing slash names the same scope
  assert.equal(build(repo, '--scope', 'src/').text, build(repo, '--scope', 'src').text);
});

// A small hand-made index for the pure cap: dir -> row count (every row 10 bytes, 2 lines).
const mkIndex = (spec, extra = {}) => {
  const dirs = Object.entries(spec)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([d, n]) => ({ d, f: Array.from({ length: n }, (_, i) => [`f${String(i).padStart(3, '0')}.js`, 10, 2]) }));
  const listed = sum(Object.values(spec));
  return {
    schemaVersion: 1,
    commit: 'a'.repeat(40),
    scope: '',
    counts: { files: listed + 5, listed, dirs: dirs.length, bytes: listed * 10, lines: listed * 2, skipped: 2, unlisted: 3 },
    dirs,
    skipped: [{ dir: 'tests/fixtures', files: 2, reason: 'test data' }],
    marks: { entry: [], manifests: [], ci: [], containers: [] },
    ...extra,
  };
};

test('fi7 the cap collapses unmapped and uncited directories first, largest first, ties by path, and the counts add up', async () => {
  const { capFileIndex, FILES_CAP } = await import(LIB);
  assert.equal(FILES_CAP, 5000);
  const spec = { 'src/core': 6, lib: 3, big: 10, mid: 4, small: 4 };
  const keep = (p) => p.startsWith('src/core/') || p === 'lib/f001.js'; // one file of lib is cited
  const idx = mkIndex(spec);
  const frozen = JSON.stringify(idx);
  const collapsedDirs = (r) => (r.collapsed ?? []).map((c) => c.dir).sort();
  const check = (r, cap) => {
    assert.ok(r.counts.listed <= cap, `listed ${r.counts.listed} > cap ${cap}`);
    assert.equal(r.counts.listed, sum(r.dirs.map((e) => e.f.length)));
    assert.equal(r.counts.dirs, r.dirs.length);
    assert.equal(r.counts.files, r.counts.listed + r.counts.skipped + r.counts.unlisted + sum((r.collapsed ?? []).map((c) => c.files)), 'counts do not add up');
    assert.equal(r.counts.files, idx.counts.files, 'the cap never changes how many files there are');
    assert.equal(r.counts.bytes, sum(r.dirs.flatMap((e) => e.f.map((row) => row[1]))) + sum((r.collapsed ?? []).map((c) => c.bytes)));
    assert.equal(r.counts.lines, sum(r.dirs.flatMap((e) => e.f.map((row) => row[2]))) + sum((r.collapsed ?? []).map((c) => c.lines)));
    for (const c of r.collapsed ?? []) {
      assert.deepEqual(Object.keys(c).sort(), ['bytes', 'dir', 'files', 'lines']);
      assert.equal(c.files, spec[c.dir]);
      assert.equal(c.bytes, spec[c.dir] * 10);
      assert.equal(c.lines, spec[c.dir] * 2);
      assert.ok(!r.dirs.some((e) => e.d === c.dir), `${c.dir} is both collapsed and listed`);
    }
    assert.deepEqual((r.collapsed ?? []).map((c) => c.dir), (r.collapsed ?? []).map((c) => c.dir).sort(), 'collapsed[] is in code-unit order');
  };
  // under the cap: nothing changes
  const same = capFileIndex(idx, { cap: 27, keep });
  assert.deepEqual(collapsedDirs(same), []);
  assert.deepEqual(same.dirs, idx.dirs);
  // 27 rows, cap 17: the largest unmapped directory goes first
  let r = capFileIndex(idx, { cap: 17, keep });
  check(r, 17);
  assert.deepEqual(collapsedDirs(r), ['big']);
  // cap 13: big, then the tie between mid and small is broken by path (mid first)
  r = capFileIndex(idx, { cap: 13, keep });
  check(r, 13);
  assert.deepEqual(collapsedDirs(r), ['big', 'mid']);
  // cap 12: all three unmapped directories; the mapped and the cited one survive
  r = capFileIndex(idx, { cap: 12, keep });
  check(r, 12);
  assert.deepEqual(collapsedDirs(r), ['big', 'mid', 'small']);
  assert.deepEqual(r.dirs.map((e) => e.d), ['lib', 'src/core']);
  // cap 8: only now are directories with a kept file collapsed, the larger (src/core) first
  r = capFileIndex(idx, { cap: 8, keep });
  check(r, 8);
  assert.deepEqual(collapsedDirs(r), ['big', 'mid', 'small', 'src/core']);
  assert.deepEqual(r.dirs.map((e) => e.d), ['lib']);
  assert.equal(JSON.stringify(idx), frozen, 'capFileIndex changed its input');
  // same input, same output
  assert.deepEqual(capFileIndex(idx, { cap: 13, keep }), capFileIndex(idx, { cap: 13, keep }));
});

test('fi7b the CLI applies the cap with the model: mapped files (node paths) and cited files (any evidence) survive', () => {
  const files = { 'README.md': 'r\n' };
  const put = (dir, n) => {
    for (let i = 0; i < n; i++) files[`${dir}/f${i}.js`] = `${dir} ${i}\n`;
  };
  put('src/core', 6);
  put('lib', 3);
  put('big', 10);
  put('mid', 4);
  put('small', 4);
  const repo = makeRepo(files);
  const dir = tmp('archmap-fileindex-model-');
  const model = {
    nodes: [{ id: 'core', level: 1, paths: ['src/core/**'], evidence: [{ path: 'README.md', lines: '1' }] }],
    entities: [{ id: 'e', evidence: [{ path: 'lib/f1.js', lines: '1' }] }],
    edges: [],
  };
  writeFileSync(join(dir, 'model.json'), JSON.stringify(model));
  // 28 rows; mapped (6) + cited (3) + the cited README.md (1) are kept, so the cap of 14 collapses big, then mid (not small)
  const { index } = build(repo, '--model', join(dir, 'model.json'), '--cap', '14');
  assert.deepEqual((index.collapsed ?? []).map((c) => c.dir), ['big', 'mid'], JSON.stringify(index.collapsed));
  assert.ok(index.counts.listed <= 14);
  assert.equal(index.counts.files, 28);
  assert.equal(index.counts.files, index.counts.listed + index.counts.skipped + index.counts.unlisted + sum(index.collapsed.map((c) => c.files)));
  const listed = listedPaths(index);
  for (const p of ['src/core/f0.js', 'src/core/f5.js', 'lib/f1.js', 'README.md']) assert.ok(listed.includes(p), `${p} did not survive`);
  // without a model nothing is mapped or cited: the same cap collapses by size and path alone, README.md (the root) is not exempt
  const bare = build(repo, '--cap', '14').index;
  assert.ok(bare.counts.listed <= 14);
  assert.ok((bare.collapsed ?? []).some((c) => c.dir === 'big'));
  // a cap that is not a positive integer is a usage error
  for (const bad of ['0', 'x', '-3', '1.5']) assert.equal(run(repo, '--commit', head(repo), '--cap', bad).status, 2, `--cap ${bad}`);
});

test('fi7c the CLI and the pipeline cap one model identically through the shared exported keep helper keepForModel', async () => {
  const { keepForModel } = await import(LIB);
  assert.equal(typeof keepForModel, 'function', 'fileindex.mjs exports keepForModel(model)');
  // the helper: a node path glob maps a file, any evidence path cites one; no model (or a model of nothing) keeps nothing
  const model = {
    nodes: [{ id: 'core', level: 1, paths: ['src/core/**'], evidence: [{ path: 'README.md', lines: '1' }] }],
    entities: [{ id: 'e', evidence: [{ path: 'lib/f1.js', lines: '1' }] }],
    edges: [],
  };
  const keep = keepForModel(model);
  assert.equal(typeof keep, 'function');
  for (const p of ['src/core/f0.js', 'README.md', 'lib/f1.js']) assert.equal(keep(p), true, `${p} is kept`);
  for (const p of ['big/f0.js', 'lib/f2.js', 'src/other/x.js']) assert.equal(keep(p), false, `${p} is not kept`);
  assert.equal(keepForModel(null)('README.md'), false);
  assert.equal(keepForModel({})('README.md'), false);
  // neither caller keeps its own copy of the rule: both import the one helper
  for (const f of [FILEINDEX, join(ROOT, 'scripts', 'pipeline.mjs')]) {
    const src = readFileSync(f, 'utf8');
    assert.match(src, /\bkeepForModel\b/, `${f} uses keepForModel`);
    assert.ok(!/function\s+citedPaths\b|function\s+keeperOf\b/.test(src), `${f} still carries its own copy of the keep rule`);
  }
  // the CLI (--model --cap) caps one repository exactly as the library does with the shared helper (what pipeline.mjs calls)
  const files = { 'README.md': 'r\n' };
  for (const [dir, n] of [['src/core', 6], ['lib', 3], ['big', 10], ['mid', 4], ['small', 4]]) {
    for (let i = 0; i < n; i++) files[`${dir}/f${i}.js`] = `${dir} ${i}\n`;
  }
  const repo = makeRepo(files);
  const dir = tmp('archmap-fileindex-keep-');
  writeFileSync(join(dir, 'model.json'), JSON.stringify(model));
  const { buildFileIndex, capFileIndex, fileIndexText } = await import(LIB);
  const cli = run(repo, '--commit', head(repo), '--model', join(dir, 'model.json'), '--cap', '14');
  assert.equal(cli.status, 0, cli.stderr);
  const lib = fileIndexText(capFileIndex(buildFileIndex(repo, { commit: head(repo) }), { cap: 14, keep }));
  assert.equal(cli.stdout, lib, 'the CLI and the pipeline path cap one model to the same bytes');
  assert.deepEqual(JSON.parse(cli.stdout).collapsed.map((c) => c.dir), ['big', 'mid']);
});

const walk = (v, f) => {
  f(v);
  if (Array.isArray(v)) for (const x of v) walk(x, f);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, f);
};

test('fi8 the output validates against schema/archmap-files.schema.json, which has no additionalProperties false', () => {
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
  let closed = 0;
  walk(schema, (n) => {
    if (n && typeof n === 'object' && !Array.isArray(n) && n.additionalProperties === false) closed++;
  });
  assert.equal(closed, 0, 'additionalProperties: false would break readers of a newer index');
  assert.deepEqual([...schema.required].sort(), ['commit', 'counts', 'dirs', 'schemaVersion']);
  const repo = makeRepo(FILES, OPTS);
  for (const extra of [[], ['--scope', 'src'], ['--cap', '5']]) {
    const { index } = build(repo, ...extra);
    assert.deepEqual(validateSchema(schema, index), [], `--${extra.join(' ')}`);
  }
  // a newer index with extra keys still validates; a broken one does not
  const ok = build(repo).index;
  assert.deepEqual(validateSchema(schema, { ...ok, imports: [], extra: 1 }), []);
  const { commit, ...noCommit } = ok;
  assert.ok(validateSchema(schema, noCommit).some((e) => e.keyword === 'required'));
  assert.ok(validateSchema(schema, { ...ok, dirs: 'x' }).length > 0);
  assert.ok(validateSchema(schema, { ...ok, counts: { ...ok.counts, files: 'many' } }).length > 0);
  assert.ok(validateSchema(schema, { ...ok, dirs: [{ d: 1, f: [] }] }).length > 0);
});

test('fi9 an unknown commit, a directory that is not a git repository, a repository without commits and bad usage exit 2 with a message and write nothing', () => {
  const repo = makeRepo({ 'a.txt': 'a\n' });
  const outDir = tmp('archmap-fileindex-nowrite-');
  const out = join(outDir, 'architecture.files.json');
  const expect2 = (r, re, what) => {
    assert.equal(r.status, 2, `${what}: exit ${r.status} ${r.stderr}`);
    assert.equal(r.stdout, '', `${what}: wrote to stdout`);
    assert.ok(r.stderr.trim().length > 0, `${what}: no message`);
    if (re) assert.match(r.stderr, re, what);
    assert.ok(!existsSync(out), `${what}: wrote --out`);
  };
  expect2(run(repo, '--commit', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', '--out', out), /commit/i, 'unknown commit');
  expect2(run(repo, '--commit', 'no-such-ref', '--out', out), /commit/i, 'unknown ref');
  expect2(run(tmp('archmap-fileindex-nogit-'), '--commit', head(repo), '--out', out), /git/i, 'not a git repository');
  expect2(run(join(tmp('archmap-fileindex-gone-'), 'missing'), '--commit', head(repo), '--out', out), null, 'missing directory');
  const empty = makeRepo({}, { commit: false });
  expect2(run(empty, '--commit', 'HEAD', '--out', out), /commit/i, 'repository without commits');
  expect2(run(repo, '--out', out), /commit/i, 'no --commit');
  expect2(run(repo, '--commit', head(repo), '--bogus', '--out', out), null, 'unknown flag');
  expect2(run(repo, '--commit', head(repo), '--scope', '--out', out), null, 'flag without a value');
  const none = spawnSync(process.execPath, [FILEINDEX], { encoding: 'utf8' });
  assert.equal(none.status, 2, 'no arguments');
  assert.equal(none.stdout, '');
  // and a good run is exit 0
  assert.equal(run(repo, '--commit', head(repo), '--out', out).status, 0);
  assert.ok(existsSync(out));
});

test('fi10 git runs through execFileSync with an argument array: no shell, and no scanned file is executed', () => {
  for (const f of [FILEINDEX, LIB]) {
    const src = readFileSync(f, 'utf8');
    assert.ok(!/\bexecSync\b|\bexec\s*\(|shell\s*:\s*true|\beval\s*\(|new Function\b|\bfetch\s*\(|node:https?\b|node:net\b/.test(src), `${f} reaches a shell, the network or eval`);
    assert.ok(!/\bexecSync\b|[^e]spawnSync\b|\bspawn\b/.test(src.replace(/execFileSync/g, '')), `${f} uses a process API other than execFileSync`);
  }
  assert.match(readFileSync(LIB, 'utf8'), /execFileSync\(\s*'git'\s*,/, 'git is called with an argument array');
  // a tracked, executable script is only ever named, never run, and nothing is checked out
  const repo = makeRepo(FILES, OPTS);
  const marker = join(repo, 'ran.marker');
  assert.ok(!existsSync(marker));
  const before = git(repo, 'status', '--porcelain'); // the submodule link has no checkout, so it reads as deleted
  build(repo);
  assert.ok(!existsSync(marker), 'a scanned file was executed');
  assert.equal(git(repo, 'status', '--porcelain'), before, 'building the index touched the work tree');
  // every git call is a read-only plumbing command
  const shimDir = tmp('archmap-fileindex-shim2-');
  const log = join(shimDir, 'git.log');
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(shimDir, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexec "${real}" "$@"\n`);
  chmodSync(join(shimDir, 'git'), 0o755);
  const r = spawnSync(process.execPath, [FILEINDEX, repo, '--commit', head(repo)], { encoding: 'utf8', env: { ...process.env, PATH: `${shimDir}${delimiter}${process.env.PATH}` } });
  assert.equal(r.status, 0, r.stderr);
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  assert.ok(calls.length >= 2, 'git was not called through PATH');
  const allowed = new Set(['rev-parse', 'ls-tree', 'cat-file', 'rev-list']);
  for (const c of calls) {
    const words = c.split(' ');
    while (words[0] === '-C' || words[0] === '-c' || words[0].startsWith('--')) words.splice(0, words[0].startsWith('--') ? 1 : 2);
    assert.ok(allowed.has(words[0]), `git ${c} is not a read-only plumbing command`);
  }
});

test('fi11 the committed docs/architecture/architecture.files.json validates against the schema and its commit equals the committed model meta.commit', () => {
  const dir = join(ROOT, 'docs', 'architecture');
  assert.ok(existsSync(join(dir, 'architecture.files.json')), 'the self-map index is committed beside the model');
  const index = JSON.parse(readFileSync(join(dir, 'architecture.files.json'), 'utf8'));
  const model = JSON.parse(readFileSync(join(dir, 'architecture.model.json'), 'utf8'));
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
  assert.deepEqual(validateSchema(schema, index), []);
  assert.equal(index.commit, model.meta.commit);
  // the viewer embeds the committed sidecar
  assert.match(readFileSync(join(dir, 'archmap.html'), 'utf8'), /id="archmap-files"/);
});
