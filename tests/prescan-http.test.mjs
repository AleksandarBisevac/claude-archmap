import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Case ids (ph1..ph3) lead every title so the suite prints them first.
// Outbound HTTP calls of plain JavaScript and Node service code: extracted when no frontend is detected.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const { default: tsPlugin, extractTsFrontend } = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'prescan', 'ts-frontend.mjs')).href);
const { prescan, areaExtracts } = await import(pathToFileURL(join(ROOT, 'scripts', 'prescan.mjs')).href);

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const tmpDirs = [];
process.on('exit', () => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});
function makeRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'archmap-http-'));
  tmpDirs.push(dir);
  const git = (...a) => execFileSync('git', [...GIT, ...a], { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  return dir;
}

const REPO = {
  'package.json': JSON.stringify({ name: 'fictional-shop', dependencies: { express: '4.19.0' } }),
  'server/app.js': [
    "const express = require('express');",
    'const app = express();',
    "app.get('/api/items', (req, res) => res.json([]));",
    "app.post('/api/orders', (req, res) => res.json({}));",
    'module.exports = app;',
    '',
  ].join('\n'),
  'service/notify.js': [
    "async function send(body) {",
    "  return fetch('https://mail.example.invalid/v1/send', { method: 'POST', body });",
    '}',
    "const status = () => fetch('https://mail.example.invalid/v1/status');",
    'module.exports = { send, status };',
    '',
  ].join('\n'),
  'server/util.js': 'module.exports = { a: 1 };\n',
  'server/config.js': 'module.exports = { b: 2 };\n',
  'service/util.js': 'module.exports = { c: 3 };\n',
  'service/config.js': 'module.exports = { d: 4 };\n',
  'web/util.js': 'export const e = 5;\n',
  'web/config.js': 'export const f = 6;\n',
  'web/api.js': [
    "export const items = () => fetch('/api/items');",
    "export const order = (b) => fetch('/api/orders', { method: 'POST', body: b });",
    '',
  ].join('\n'),
};

const row = (c) => `${c.client} ${c.method} ${c.url} ${c.evidence[0].path}:${c.evidence[0].lines}`;

test('ph1 a Node service with fetch calls to an external host and a plain web/api.js calling /api routes yield outbound calls when no frontend is detected', async () => {
  const out = await prescan(makeRepo(REPO));
  assert.ok(!out.stacks.includes('ts-frontend'), `no frontend stack: ${out.stacks}`);
  const ts = out.extracts['ts-frontend'];
  assert.deepEqual(ts.apiCalls.map(row), [
    'fetch POST https://mail.example.invalid/v1/send service/notify.js:2',
    'fetch GET https://mail.example.invalid/v1/status service/notify.js:4',
    'fetch GET /api/items web/api.js:1',
    'fetch POST /api/orders web/api.js:2',
  ]);
  // only the calls: no routes, stores, clients or env keys of the frontend extractor
  for (const k of ['routes', 'stores', 'clients', 'envKeys']) assert.deepEqual(ts[k], [], k);

  // the calls reach the area extracts and the browser calls are matched to the routes they name
  const slices = areaExtracts(out).map((a) => a.slice);
  const calls = slices.flatMap((s) => s.httpCalls.map((c) => `${c.method} ${c.url}`)).sort();
  assert.deepEqual(calls, ['GET /api/items', 'GET https://mail.example.invalid/v1/status', 'POST /api/orders', 'POST https://mail.example.invalid/v1/send']);
  const links = slices.flatMap((s) => s.links.filter((l) => l.kind === 'http' && l.dir === 'out'));
  assert.deepEqual(links.map((l) => `${l.from} > ${l.to} via ${l.via}`).sort(), [
    'web/api.js:1 > server/app.js:3 via GET /api/items',
    'web/api.js:2 > server/app.js:4 via POST /api/orders',
  ]);
});

test('ph2 a client created with a base url in plain JavaScript is extracted with the base joined to its path', () => {
  const files = {
    'lib/client.js': [
      "import axios from 'axios';",
      "const http = axios.create({ baseURL: 'https://billing.example.invalid/v2' });",
      "export const invoices = () => http.get('/invoices');",
      '',
    ].join('\n'),
  };
  const frag = tsPlugin.extract(Object.keys(files), (p) => files[p] ?? null);
  assert.deepEqual(frag.apiCalls.map(row), ['axios GET https://billing.example.invalid/v2/invoices lib/client.js:3']);
});

test('ph3 a repo with a detected frontend keeps its extract: the ts-web fixture is unchanged and still holds routes and stores', () => {
  const dir = join(ROOT, 'tests', 'fixtures', 'repos', 'ts-web');
  const walk = (rel = '') =>
    readdirSync(join(dir, rel)).flatMap((n) => {
      const r = rel ? `${rel}/${n}` : n;
      return statSync(join(dir, r)).isDirectory() ? walk(r) : [r];
    });
  const files = walk().sort();
  const read = (p) => readFileSync(join(dir, p), 'utf8');
  const full = extractTsFrontend(files, read);
  assert.deepEqual(tsPlugin.extract(files, read), full);
  assert.ok(full.routes.length > 0 && full.stores.length > 0 && full.apiCalls.length > 0);
  assert.ok(tsPlugin.detect({ files, read }));
});
