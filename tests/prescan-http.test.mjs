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
  // a fixed expected result, not the output of the function under test: both entry points must give it
  const expectedCounts = { apiCalls: 11, clients: 0, envKeys: 1, routes: 19, scanned: 21, stores: 8 };
  const expectedCalls = [
    'rtk-query GET /api/vehicles src/api/fleetApi.ts:10',
    'rtk-query POST /api/vehicles src/api/fleetApi.ts:14',
    'rtk-query GET /api/drivers/{id} src/api/fleetApi.ts:18',
    'fetch GET /api/drivers src/api/http.ts:8',
    'axios POST /api/vehicles/{vehicleId}/driver src/api/http.ts:13',
    'fetch POST /api/telemetry src/api/http.ts:17',
    'axios PUT /api/status src/api/http.ts:21',
    'axios GET /api/vehicles src/hooks/useVehicles.ts:5',
    'axios GET /api/vehicles/{id} src/hooks/useVehicles.ts:9',
    'axios DELETE /api/vehicles/{id} src/hooks/useVehicles.ts:15',
    'fetch GET /api/vehicles src/store/vehiclesSlice.ts:9',
  ];
  const expectedStores = ['getVehicles', 'addVehicle', 'getDriver', 'useVehicles', 'useVehicle', 'useRetireVehicle', 'useTripStore', 'vehicles'];
  // detect runs first and its decision is passed to the extract, the way prescan does it (the extract takes it as `detected` instead of
  // deriving it); a bare extract with no decision (which decides from the files), and extractTsFrontend itself, give the same result
  const detected = tsPlugin.detect({ files, read });
  assert.equal(detected, true);
  const runs = [
    ['extract after detect', tsPlugin.extract(files, read, { detected })],
    ['extract', tsPlugin.extract(files, read)],
    ['extractTsFrontend', extractTsFrontend(files, read)],
  ];
  for (const [name, frag] of runs) {
    const counts = Object.fromEntries(Object.keys(expectedCounts).map((k) => [k, Array.isArray(frag[k]) ? frag[k].length : frag[k]]));
    assert.deepEqual(counts, expectedCounts, name);
    assert.deepEqual(frag.apiCalls.map(row), expectedCalls, name);
    assert.deepEqual(frag.stores.map((x) => x.name), expectedStores, name);
    assert.ok(frag.routes.some((r) => r.evidence[0].path === 'src/App.tsx'), `${name}: routes of a frontend are kept`);
    assert.ok(frag.stores.some((x) => x.evidence[0].path === 'src/store/tripStore.ts'), `${name}: stores of a frontend are kept`);
  }
});

// R72, R77: the extract is given the decision of detect (nothing is cached between the two calls), and `detected: false` is the fetch-calls-only result
test('ph3b extract with detected false on frontend files gives the fetch-calls-only result, and detected true keeps the frontend extract', () => {
  const src = {
    'src/App.tsx': [
      "import { Route, Routes } from 'react-router-dom';",
      "import { api } from './api';",
      'export const App = () => <Routes><Route path="/fleet" element={<div />} /></Routes>;',
      '',
    ].join('\n'),
    'src/api.ts': "export const api = () => fetch('/api/vehicles');\nexport const ping = () => fetch('https://mail.example.invalid/v1/ping');\n",
  };
  const files = Object.keys(src).sort();
  const read = (p) => src[p] ?? null;
  assert.equal(tsPlugin.detect({ files, read }), true, 'the files are a frontend');
  const calls = tsPlugin.extract(files, read, { detected: false });
  assert.deepEqual(['routes', 'stores', 'clients', 'envKeys'].map((k) => calls[k].length), [0, 0, 0, 0], 'no frontend rows');
  assert.ok(calls.apiCalls.length > 0, 'the fetch calls are kept');
  const full = tsPlugin.extract(files, read, { detected: true });
  assert.ok(full.routes.length > 0, 'detected true keeps the routes');
  assert.deepEqual(full.apiCalls.map(row), calls.apiCalls.map(row), 'the calls are the same either way');
});

test('ph4 a frontend file the stack detection leaves out (under a top-level dot-directory) gives the extract the same fetch-calls-only decision as detect, with and without a scope', async () => {
  const uiFiles = {
    '.claude/ui/App.tsx': [
      "import { Route, Routes } from 'react-router-dom';",
      'export const App = () => <Routes><Route path="/panel" element={<div />} /></Routes>;',
      '',
    ].join('\n'),
  };
  const svc = { 'svc/notify.js': "export const ping = () => fetch('https://mail.example.invalid/v1/ping');\n" };
  // the same repo at its root and as a sub-directory of a monorepo scanned with --scope
  for (const [label, prefix, scope] of [['root', '', ''], ['scope', 'pkg/', 'pkg']]) {
    const files = Object.fromEntries(Object.entries({ ...uiFiles, ...svc }).map(([k, v]) => [prefix + k, v]));
    const out = await prescan(makeRepo({ 'README.md': 'x\n', ...files }), { scope });
    assert.ok(!out.stacks.includes('ts-frontend'), `${label}: the dot-directory adds no frontend stack: ${out.stacks}`);
    const ts = out.extracts['ts-frontend'];
    assert.deepEqual(ts.apiCalls.map(row), [`fetch GET https://mail.example.invalid/v1/ping ${prefix}svc/notify.js:1`], label);
    for (const k of ['routes', 'stores', 'clients', 'envKeys']) assert.deepEqual(ts[k], [], `${label}: ${k}`);
  }
  // called on its own, with no detect before it, the extract decides on the repo's code files the same way
  const bare = { files: ['.claude/ui/App.tsx', 'svc/notify.js'], read: (p) => ({ ...uiFiles, ...svc })[p] ?? null };
  assert.equal(tsPlugin.detect({ files: bare.files.filter((f) => !f.startsWith('.claude/')), read: () => null }), false);
  const alone = tsPlugin.extract(bare.files, bare.read);
  assert.deepEqual(alone.routes, []);
  assert.equal(alone.apiCalls.length, 1);
});

test('ph5 extract takes the fetch-calls-only decision as an argument: a detect on one file set then an extract on another uses the decision it is given', () => {
  const ui = '.claude/ui/App.tsx';
  const uiSrc = [
    "import { Route, Routes } from 'react-router-dom';",
    'export const App = () => <Routes><Route path="/panel" element={<div />} /></Routes>;',
    '',
  ].join('\n');
  const svc = "export const ping = () => fetch('https://mail.example.invalid/v1/ping');\n";
  const src = { [ui]: uiSrc, 'svc/notify.js': svc };
  const read = (p) => src[p] ?? null;
  const files = Object.keys(src);
  // a detect on a file set that holds a frontend, then an extract on another set with the same read: the detect leaves no state behind
  assert.equal(tsPlugin.detect({ files: ['src/App.tsx', 'package.json'], read: () => 'react-router-dom' }), true);
  assert.equal(tsPlugin.extract(files, read, { detected: false }).routes.length, 0, 'detected false: calls only');
  assert.equal(tsPlugin.extract(files, read, { detected: false }).apiCalls.length, 1);
  assert.ok(tsPlugin.extract(files, read, { detected: true }).routes.length > 0, 'detected true: the frontend extract, whatever the files say');
  // the other order: a detect that said false, an extract that is told true
  assert.equal(tsPlugin.detect({ files: ['svc/notify.js'], read }), false);
  assert.ok(tsPlugin.extract(files, read, { detected: true }).routes.length > 0);
});
