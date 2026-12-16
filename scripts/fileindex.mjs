#!/usr/bin/env node
// fileindex.mjs - the file index of one commit: the tracked files, their sizes and line counts, in a deterministic JSON file.
//
//   node scripts/fileindex.mjs <repoDir> --commit <sha> [--scope <path>] [--model <model.json>] [--cap <n>] [--out <file>]
//
// Prints (or writes to --out) the index of docs/architecture/architecture.files.json, shaped by
// schema/archmap-files.schema.json: { schemaVersion, commit, scope, counts, dirs[{d, f[[name, bytes, lines]], x?}],
// skipped[{dir, files, reason}], collapsed[{dir, files, bytes, lines}], marks{entry, manifests, ci, containers} }.
// It is a pure function of the git tree of --commit (`git ls-tree -r -l -z`, `git cat-file --batch`): the work tree, the
// index and untracked files play no part, and no scanned file is executed. Keys and rows are in code-unit order, one
// directory per line, no timestamps and no absolute paths, so two runs over one commit are byte-identical.
// --scope keeps repo-relative paths and lists only that subtree. --cap n (default 5000) is the most listed rows: above it
// whole directories collapse into `collapsed` (see capFileIndex); with --model, a file that a node's `paths` map or any
// evidence cites is collapsed last. Exit 0 ok; 2 on a usage error, a directory that is not a git repository, a repository
// without commits or an unknown commit - and then nothing is written.

import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FILES_CAP, buildFileIndex, capFileIndex, fileIndexText, normaliseScope } from './lib/prescan/fileindex.mjs';
import { nodeResolver } from './lib/owner.mjs';

const USAGE = 'usage: node scripts/fileindex.mjs <repoDir> --commit <sha> [--scope <path>] [--model <model.json>] [--cap <n>] [--out <file>]';

function parseArgs(argv) {
  const opts = { repo: null, commit: null, scope: '', model: null, cap: FILES_CAP, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--commit', '--scope', '--model', '--cap', '--out'].includes(a)) {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      opts[a.slice(2)] = argv[++i];
    } else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else if (opts.repo === null) opts.repo = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  if (opts.repo === null) throw new Error('missing <repoDir>');
  if (opts.commit === null) throw new Error('missing --commit <sha>: the index is built from a commit, never from the work tree');
  if (typeof opts.cap === 'string') {
    if (!/^[1-9][0-9]*$/.test(opts.cap)) throw new Error(`--cap must be a positive integer: ${opts.cap}`);
    opts.cap = Number(opts.cap);
  }
  opts.scope = normaliseScope(opts.scope);
  return opts;
}

// Every path an `evidence` array anywhere in the model cites.
function citedPaths(model) {
  const out = new Set();
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'evidence' && Array.isArray(x)) for (const e of x) if (e && typeof e.path === 'string') out.add(e.path);
        walk(x);
      }
    }
  };
  walk(model);
  return out;
}

// keep(path): the file is mapped by a node of the model or cited by evidence. Without a model nothing is.
function keeper(modelPath) {
  if (!modelPath) return () => false;
  let model;
  try {
    model = JSON.parse(readFileSync(modelPath, 'utf8'));
  } catch (e) {
    throw new Error(`--model ${modelPath} is not readable JSON: ${e.message}`);
  }
  const nodes = new Map((Array.isArray(model?.nodes) ? model.nodes : []).filter((n) => n && typeof n.id === 'string').map((n) => [n.id, n]));
  const owner = nodeResolver(nodes);
  const cited = citedPaths(model);
  return (path) => cited.has(path) || owner(path) !== null;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`fileindex: ${e.message}\n${USAGE}\n`);
    return 2;
  }
  try {
    if (!statSync(opts.repo).isDirectory()) throw new Error(`not a directory: ${opts.repo}`);
    const keep = keeper(opts.model);
    const index = capFileIndex(buildFileIndex(opts.repo, { commit: opts.commit, scope: opts.scope }), { cap: opts.cap, keep });
    const text = fileIndexText(index);
    if (opts.out) {
      mkdirSync(dirname(resolve(opts.out)), { recursive: true });
      writeFileSync(opts.out, text);
    } else process.stdout.write(text);
    return 0;
  } catch (e) {
    process.stderr.write(`fileindex: ${e.message}\n`);
    return 2;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
