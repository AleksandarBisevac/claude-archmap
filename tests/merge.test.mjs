import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Case ids (m1, m2, ...) lead every title so the suite prints them first.
const CLI = fileURLToPath(new URL('../scripts/merge.mjs', import.meta.url));
const FIX = fileURLToPath(new URL('./fixtures/merge/', import.meta.url));
const { merge } = await import('../scripts/merge.mjs');
const { validate } = await import('../scripts/validate.mjs');

const clone = (x) => JSON.parse(JSON.stringify(x));
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const loadDir = (dir) =>
  readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => readJson(join(dir, f)));
const META = { project: 'shop', commit: 'abc123', profile: 'balanced', generatedAt: '2026-01-01T00:00:00Z' };
const tmp = () => mkdtempSync(join(tmpdir(), 'archmap-merge-'));
const ids = (arr) => arr.map((x) => x.id);
const ev = (path, lines = '1-2') => [{ path, lines }];
const node = (id, extra = {}) => ({
  id, zone: 'svc-zone', kind: 'service', title: id, paths: ['x/**'], level: 2, evidence: ev(`x/${id}.js`), ...extra,
});
const frag = (area, extra = {}) => ({
  area, nodes: [], edges: [], entities: [], access: [], coverage: [`${area}/**`], skipped: { count: 0, reasons: [] }, ...extra,
});
const cli = (args, opts = {}) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', ...opts });

const buildFrags = () => loadDir(join(FIX, 'build'));
const built = () => merge({ fragments: buildFrags(), synth: readJson(join(FIX, 'synth.json')), meta: META });

test('m1 fragments merge into a model that validate() accepts, with meta filled and identical nodes deduped', () => {
  const { model, conflicts } = merge({ fragments: buildFrags(), meta: META });
  const v = validate(model);
  assert.deepEqual(v.findings, []);
  assert.equal(v.ok, true);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(ids(model.nodes), ['shared-lib', 'store', 'svc', 'ui']); // sorted, shared-lib once
  assert.deepEqual(ids(model.edges), ['svc-reads-store', 'ui-calls-api']);
  assert.deepEqual(ids(model.entities), ['orders', 'users']);
  assert.equal(model.access.length, 1);
  assert.equal(model.meta.project, 'shop');
  assert.equal(model.meta.commit, 'abc123');
  assert.equal(model.meta.profile, 'balanced');
  assert.equal(model.meta.generatedAt, '2026-01-01T00:00:00Z');
  assert.equal(typeof model.meta.schemaVersion, 'string');
  assert.deepEqual(model.meta.coverage, {
    api: ['api/**'], introspection: ['db/**'], web: ['web/**', 'lib/**'],
  });
  const web = model.meta.sources.find((s) => s.area === 'web' && s.type === 'explorer');
  assert.deepEqual(web.skipped, { count: 1, reasons: ['generated client'] });
  const intro = model.meta.sources.filter((s) => s.area === 'introspection');
  assert.ok(intro.some((s) => s.tool === 'sqlite3'), 'fragment-declared sources are kept');
  assert.ok(intro.some((s) => s.skipped && s.skipped.count === 2), 'skipped tally recorded');
  // every referenced zone exists
  assert.deepEqual(ids(model.zones), ['api', 'browser', 'data']);
});

test('m1b generatedAt is not invented: absent when not given', () => {
  const { model } = merge({ fragments: buildFrags(), meta: { project: 'shop', commit: 'abc123' } });
  assert.equal('generatedAt' in model.meta, false);
  assert.equal(validate(model).ok, false);
});

test('m2 colliding ids are renamed deterministically and every reference is rewritten', () => {
  const a = frag('alpha', {
    nodes: [node('core', { zone: 'z' }), node('other', { zone: 'z' })],
    edges: [{ id: 'e1', from: 'core', to: 'other', type: 'call', desc: 'a', evidence: ev('x/a.js'), confidence: 'verified' }],
  });
  const b = frag('beta', {
    nodes: [node('core', { zone: 'z', title: 'Different core', paths: ['y/**'] }), node('store', { zone: 'z', kind: 'store', paths: ['db/**'] })],
    edges: [{ id: 'e1', from: 'core', to: 'store', type: 'sql', desc: 'b', evidence: ev('x/b.js'), confidence: 'verified' }],
    entities: [{
      id: 'items', store: 'store', name: 'items', kind: 'table',
      fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared' }],
    }],
    access: [{ node: 'core', entity: 'items', ops: 'RU', evidence: ev('x/b.js') }],
  });
  const r1 = merge({ fragments: [a, b], meta: META });
  const r2 = merge({ fragments: [b, a], meta: META }); // order of input does not matter
  assert.deepEqual(r1.model, r2.model);
  const { model, renames } = r1;
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.equal(model.nodes.length, 4);
  const renamedNode = model.nodes.find((n) => n.title === 'Different core');
  assert.notEqual(renamedNode.id, 'core');
  assert.ok(model.nodes.some((n) => n.id === 'core' && n.title === 'core'), 'first fragment (by area) keeps the id');
  const betaEdge = model.edges.find((e) => e.desc === 'b');
  assert.notEqual(betaEdge.id, 'e1');
  assert.equal(betaEdge.from, renamedNode.id, 'edge.from rewritten');
  assert.equal(betaEdge.to, 'store');
  assert.equal(model.edges.find((e) => e.desc === 'a').from, 'core', 'other fragment untouched');
  assert.equal(model.access[0].node, renamedNode.id, 'access.node rewritten');
  assert.ok(renames.length >= 2 && renames.some((x) => x.from === 'core' && x.to === renamedNode.id));
});

test('m2b entity id collisions rewrite access.entity, fk targets and relations', () => {
  const ent = (id, extra = {}) => ({
    id, store: 'db', name: id, kind: 'table',
    fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared' }], ...extra,
  });
  const a = frag('alpha', { nodes: [node('db', { zone: 'z', kind: 'store' })], entities: [ent('users')] });
  const b = frag('beta', {
    nodes: [node('app', { zone: 'z', paths: ['app/**'] })],
    entities: [
      ent('users', { name: 'accounts' }),
      ent('orders', { fields: [
        { name: 'id', type: 'int', pk: true, provenance: 'declared' },
        { name: 'u', type: 'int', provenance: 'declared', fk: { entity: 'users', field: 'id' } },
      ] }),
    ],
    relations: [{ from: { entity: 'orders', field: 'u' }, to: { entity: 'users', field: 'id' }, cardinality: '1-n', kind: 'fk', provenance: 'declared' }],
    access: [{ node: 'app', entity: 'users', ops: 'R' }],
  });
  b.nodes.push(node('db', { zone: 'z', kind: 'store', title: 'other db', paths: ['other-db/**'] }));
  const { model } = merge({ fragments: [a, b], meta: META });
  const accounts = model.entities.find((e) => e.name === 'accounts');
  assert.notEqual(accounts.id, 'users');
  assert.equal(model.access[0].entity, accounts.id);
  const orders = model.entities.find((e) => e.id === 'orders');
  assert.equal(orders.fields[1].fk.entity, accounts.id);
  assert.equal(model.relations[0].to.entity, accounts.id);
  assert.equal(accounts.store === 'db', false, 'store rewritten to the renamed node');
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
});

test('m3 update mode replaces only the affected area and keeps other elements and ids', () => {
  const first = built().model;
  const updated = merge({
    fragments: loadDir(join(FIX, 'update', 'frags')), previous: first, areas: ['api'],
    meta: { commit: 'def456', generatedAt: '2026-02-02T00:00:00Z' },
  });
  const { model } = updated;
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  // untouched areas: byte-identical elements
  for (const id of ['ui', 'store', 'shared-lib']) {
    assert.deepEqual(model.nodes.find((n) => n.id === id), first.nodes.find((n) => n.id === id));
  }
  assert.deepEqual(model.entities, first.entities);
  assert.deepEqual(model.edges.find((e) => e.id === 'ui-calls-api'), first.edges.find((e) => e.id === 'ui-calls-api'));
  // affected area replaced, id stable
  assert.equal(model.nodes.find((n) => n.id === 'svc').title, 'Orders service v2');
  assert.ok(model.nodes.some((n) => n.id === 'worker'));
  assert.ok(model.edges.some((e) => e.id === 'worker-reads-store'));
  assert.equal(model.edges.some((e) => e.id === 'svc-reads-store'), false, 'stale edge of the affected area is gone');
  assert.deepEqual(model.access.map((a) => `${a.node}>${a.entity}`), ['worker>orders']);
  // meta
  assert.equal(model.meta.commit, 'def456');
  assert.equal(model.meta.generatedAt, '2026-02-02T00:00:00Z');
  assert.equal(model.meta.project, 'shop');
  assert.deepEqual(model.meta.coverage.web, first.meta.coverage.web);
  assert.deepEqual(model.meta.coverage.api, ['api/**', 'api/worker.py']);
  assert.equal(model.meta.sources.filter((s) => s.area === 'api').length, 1, 'no duplicate source rows');
  assert.ok(model.meta.sources.some((s) => s.area === 'web'));
  // sequences / views from the previous synth run survive
  assert.deepEqual(model.zones, first.zones);
});

test('m3b fragments of unaffected areas are ignored in update mode', () => {
  const first = built().model;
  const noise = frag('web', { nodes: [node('intruder', { zone: 'browser', evidence: ev('web/x.js') })] });
  const { model } = merge({
    fragments: [...loadDir(join(FIX, 'update', 'frags')), noise], previous: first, areas: ['api'], meta: {},
  });
  assert.equal(model.nodes.some((n) => n.id === 'intruder'), false);
});

test('m4 locked and notes survive; a disagreeing locked node keeps its content and yields a conflict', () => {
  const first = built().model;
  const prev = clone(first);
  const svc = prev.nodes.find((n) => n.id === 'svc');
  svc.locked = true;
  svc.notes = 'Do not touch: owned by team Orders.';
  svc.title = 'Orders (authored)';
  prev.nodes.find((n) => n.id === 'ui').notes = 'UI is being rewritten.'; // notes on an unlocked node
  const r = merge({
    fragments: loadDir(join(FIX, 'update', 'frags')), previous: prev, areas: ['api', 'web'], meta: {},
  });
  const out = r.model.nodes.find((n) => n.id === 'svc');
  assert.equal(out.title, 'Orders (authored)', 'locked content kept');
  assert.equal(out.locked, true);
  assert.equal(out.notes, 'Do not touch: owned by team Orders.');
  assert.equal(r.conflicts.length >= 1, true);
  const c = r.conflicts.find((x) => x.ids.includes('svc'));
  assert.ok(c, 'conflict names the locked node');
  assert.match(c.reason, /locked/i);
  // unlocked node with notes: the web area was re-run with no web fragment => node vanishes from fragments,
  // but user-authored notes are never dropped
  const ui = r.model.nodes.find((n) => n.id === 'ui');
  assert.ok(ui, 'node carrying notes is kept');
  assert.equal(ui.notes, 'UI is being rewritten.');
  assert.ok(r.conflicts.some((x) => x.ids.includes('ui')), 'its disappearance is reported');
  assert.equal(validate(r.model).ok, true, JSON.stringify(validate(r.model).findings));
});

test('m4b an unlocked node re-emitted by its explorer takes new content but keeps notes', () => {
  const prev = built().model;
  prev.nodes.find((n) => n.id === 'svc').notes = 'Keep this note.';
  const { model, conflicts } = merge({
    fragments: loadDir(join(FIX, 'update', 'frags')), previous: prev, areas: ['api'], meta: {},
  });
  const svc = model.nodes.find((n) => n.id === 'svc');
  assert.equal(svc.title, 'Orders service v2');
  assert.equal(svc.notes, 'Keep this note.');
  assert.deepEqual(conflicts, []);
});

test('m4c a locked node that the new fragment agrees with is kept without a conflict', () => {
  const prev = built().model;
  const same = frag('api', { nodes: [clone(prev.nodes.find((n) => n.id === 'svc'))], coverage: ['api/**'] });
  prev.nodes.find((n) => n.id === 'svc').locked = true;
  const { model, conflicts } = merge({ fragments: [same], previous: prev, areas: ['api'], meta: {} });
  assert.equal(model.nodes.find((n) => n.id === 'svc').locked, true);
  assert.deepEqual(conflicts, []);
});

test('m5 synthesizer sequences and views merge by id, notes and conflicts are returned; edges, access and relations stay the script\'s', () => {
  const { model, notes, conflicts } = built();
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  // the explorer's edge is untouched: the synthesizer no longer supplies edges
  const e = model.edges.find((x) => x.id === 'ui-calls-api');
  assert.equal(e.desc, 'UI fetches orders');
  assert.equal(model.edges.filter((x) => x.id === 'ui-calls-api').length, 1);
  assert.deepEqual(ids(model.sequences), ['place-order']);
  assert.deepEqual(ids(model.views), ['system']);
  // the one relation is computed from the declared foreign key orders.user_id -> users.id, with its provenance
  assert.deepEqual(model.relations, [
    { from: { entity: 'orders', field: 'user_id' }, to: { entity: 'users', field: 'id' }, cardinality: '1-n', kind: 'fk', provenance: 'observed' },
  ]);
  const acc = model.access.filter((a) => a.node === 'svc' && a.entity === 'orders');
  assert.deepEqual(acc.map((a) => a.ops), ['R'], 'the explorer row, not a synthesizer one');
  assert.deepEqual(notes, ['Only one flow is distinct.']);
  assert.deepEqual(conflicts, []);
});

test('m5b synthesizer conflicts are returned, never resolved; a synth node, even for a locked node, is refused', () => {
  const prev = built().model;
  prev.nodes.find((n) => n.id === 'svc').locked = true;
  const synth = {
    conflicts: [{ ids: ['svc', 'worker'], reason: 'fragments disagree on ownership' }],
    nodes: [{ ...node('svc', { zone: 'api' }), title: 'Synth rename' }],
  };
  const r = merge({ fragments: [], previous: prev, areas: [], synth, meta: {} });
  assert.equal(r.model.nodes.find((n) => n.id === 'svc').title, 'Orders service');
  assert.ok(r.conflicts.some((c) => c.reason === 'fragments disagree on ownership'));
  assert.ok(r.conflicts.some((c) => c.ids.includes('svc') && /synthesizer may not add nodes/i.test(c.reason)));
});

test('m5c a synth object carrying nodes, edges, entities, access or relations has each refused and reported, the rest merged', () => {
  const synth = {
    nodes: [node('extra', { zone: 'api' })],
    edges: [{ id: 'svc-persists', from: 'svc', to: 'store', type: 'persist', desc: 'x', evidence: ev('api/main.py'), confidence: 'verified' }],
    entities: [{ id: 'ghost', store: 'store', name: 'ghost', kind: 'table', fields: [] }],
    access: [{ node: 'svc', entity: 'orders', ops: 'CRU' }],
    relations: [{ from: { entity: 'orders', field: 'id' }, to: { entity: 'users', field: 'id' }, cardinality: '1-1', kind: 'join', provenance: 'inferred' }],
    views: [{ id: 'system', title: 'System', nodes: ['ui', 'svc'] }],
  };
  const { model, conflicts } = merge({ fragments: buildFrags(), synth, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.equal(model.nodes.some((n) => n.id === 'extra'), false);
  assert.equal(model.edges.some((e) => e.id === 'svc-persists'), false);
  assert.equal(model.entities.some((e) => e.id === 'ghost'), false);
  assert.deepEqual(model.access.map((a) => a.ops), ['R']);
  assert.equal(model.relations.some((r) => r.kind === 'join'), false);
  assert.deepEqual(ids(model.views), ['system']);
  for (const key of ['nodes', 'edges', 'entities', 'access', 'relations']) {
    assert.ok(conflicts.some((c) => new RegExp(`synthesizer may not add ${key}`).test(c.reason)), `${key}: ${JSON.stringify(conflicts)}`);
  }
});

test('m6 two runs are byte-identical, whatever order the fragments arrive in', () => {
  const dir = tmp();
  const out1 = join(dir, 'm1.json');
  const out2 = join(dir, 'm2.json');
  const args = ['--synth', join(FIX, 'synth.json'), '--commit', 'abc123', '--project', 'shop', '--profile', 'balanced',
    '--generated-at', '2026-01-01T00:00:00Z'];
  const r1 = cli([join(FIX, 'build'), '--out', out1, ...args]);
  assert.equal(r1.status, 0, r1.stderr);
  const r2 = cli([join(FIX, 'build'), '--out', out2, ...args]);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(readFileSync(out1, 'utf8'), readFileSync(out2, 'utf8'));
  assert.equal(validate(readJson(out1)).ok, true);
  // the library gives the same object for a reversed fragment list
  const fwd = merge({ fragments: buildFrags(), meta: META });
  const rev = merge({ fragments: buildFrags().reverse(), meta: META });
  assert.equal(JSON.stringify(fwd.model), JSON.stringify(rev.model));
  rmSync(dir, { recursive: true, force: true });
});

test('m6b update through the CLI, previous in and the same file out, keeps user fields and is stable', () => {
  const dir = tmp();
  const out = join(dir, 'model.json');
  const base = ['--commit', 'abc123', '--project', 'shop', '--profile', 'balanced', '--generated-at', '2026-01-01T00:00:00Z'];
  assert.equal(cli([join(FIX, 'build'), '--out', out, '--synth', join(FIX, 'synth.json'), ...base]).status, 0);
  const m = readJson(out);
  m.nodes.find((n) => n.id === 'ui').notes = 'hand written';
  writeFileSync(out, JSON.stringify(m, null, 2) + '\n');
  const up = [join(FIX, 'update', 'frags'), '--out', out, '--previous', out, '--areas', 'api', '--commit', 'def456'];
  const r = cli(up);
  assert.equal(r.status, 0, r.stderr);
  const after = readJson(out);
  assert.equal(after.nodes.find((n) => n.id === 'ui').notes, 'hand written');
  assert.equal(after.meta.commit, 'def456');
  assert.equal(after.meta.generatedAt, '2026-01-01T00:00:00Z', 'kept from previous when not given');
  const bytes = readFileSync(out, 'utf8');
  assert.equal(cli(up).status, 0);
  assert.equal(readFileSync(out, 'utf8'), bytes, 'idempotent');
  rmSync(dir, { recursive: true, force: true });
});

test('m7 an invalid result is refused with exit 1 and nothing is written', () => {
  const dir = tmp();
  const fragDir = join(dir, 'frags');
  mkdirSync(fragDir);
  // a node the schema cannot accept (no title): a dangling reference is dropped and noted (m19b), this is not repairable
  const bad = frag('only', { nodes: [node('ghost', { zone: 'z', title: undefined })] });
  writeFileSync(join(fragDir, 'only.json'), JSON.stringify(bad));
  const out = join(dir, 'model.json');
  const r = cli([fragDir, '--out', out, '--commit', 'c', '--project', 'p', '--generated-at', '2026-01-01T00:00:00Z']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /title/);
  assert.equal(existsSync(out), false);
  // an existing out file is left untouched too
  writeFileSync(out, 'KEEP');
  assert.equal(cli([fragDir, '--out', out, '--commit', 'c', '--project', 'p', '--generated-at', 'x']).status, 1);
  assert.equal(readFileSync(out, 'utf8'), 'KEEP');
  rmSync(dir, { recursive: true, force: true });
});

test('m8 usage errors exit 2; --strict turns conflicts into exit 1 and writes nothing', () => {
  assert.equal(cli([]).status, 2);
  assert.equal(cli([join(FIX, 'build')]).status, 2, '--out is required');
  assert.equal(cli([join(FIX, 'no-such-dir'), '--out', join(tmp(), 'x.json')]).status, 2);
  assert.equal(cli([join(FIX, 'build'), '--out', join(tmp(), 'x.json'), '--bogus']).status, 2);
  const dir = tmp();
  const prev = built().model;
  prev.nodes.find((n) => n.id === 'svc').locked = true;
  const prevPath = join(dir, 'prev.json');
  writeFileSync(prevPath, JSON.stringify(prev));
  const out = join(dir, 'out.json');
  const args = [join(FIX, 'update', 'frags'), '--out', out, '--previous', prevPath, '--areas', 'api'];
  const loose = cli(args);
  assert.equal(loose.status, 0, loose.stderr);
  assert.match(loose.stderr, /conflict/i);
  rmSync(out);
  const strict = cli([...args, '--strict']);
  assert.equal(strict.status, 1);
  assert.equal(existsSync(out), false);
  rmSync(dir, { recursive: true, force: true });
});

test('m9 update mode reports an --areas entry with no fragment and a fragment whose area is not in --areas', () => {
  const first = built().model;
  const apiFrags = loadDir(join(FIX, 'update', 'frags'));
  const text = (cs) => JSON.stringify(cs);
  // clean: every listed area has a fragment and every fragment is listed
  const clean = merge({ fragments: apiFrags, previous: first, areas: ['api'], meta: {} });
  assert.equal(/\bapi\b/.test(text(clean.conflicts)), false, 'no area conflict when areas and fragments agree');
  // an area named in --areas with no fragment: its elements would vanish silently
  const missing = merge({ fragments: apiFrags, previous: first, areas: ['api', 'ghost'], meta: {} });
  assert.ok(missing.conflicts.some((c) => /ghost/.test(JSON.stringify(c))), text(missing.conflicts));
  // a fragment in the directory whose area is not in --areas: it would be dropped silently
  const noise = frag('web', { nodes: [node('intruder', { zone: 'browser', evidence: ev('web/x.js') })] });
  const extra = merge({ fragments: [...apiFrags, noise], previous: first, areas: ['api'], meta: {} });
  assert.ok(extra.conflicts.some((c) => /web/.test(JSON.stringify(c))), text(extra.conflicts));
  assert.equal(extra.model.nodes.some((n) => n.id === 'intruder'), false, 'still not merged');
});

test('m9b through the CLI an unmatched area is a conflict on stderr; --strict exits 1 and writes nothing', () => {
  const dir = tmp();
  const prevPath = join(dir, 'prev.json');
  writeFileSync(prevPath, JSON.stringify(built().model));
  const out = join(dir, 'out.json');
  const args = [join(FIX, 'update', 'frags'), '--out', out, '--previous', prevPath, '--areas', 'api,ghost'];
  const loose = cli(args);
  assert.equal(loose.status, 0, loose.stderr);
  assert.match(loose.stderr, /ghost/);
  rmSync(out);
  const strict = cli([...args, '--strict']);
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /ghost/);
  assert.equal(existsSync(out), false);
  rmSync(dir, { recursive: true, force: true });
});

test('m10 merge shares lib/glob.mjs ownership: a bare directory coverage glob does not own its subtree, as in diffmap', async () => {
  const { matchAny } = await import('../scripts/lib/glob.mjs');
  const prev = built().model;
  const old = node('old-api', { evidence: ev('api/old.js') });
  prev.nodes.push(old);
  prev.meta.coverage.api = ['api'];
  assert.equal(matchAny(['api'], 'api/old.js'), false, 'the shared matcher reads a bare directory literally');
  const fresh = frag('api', { nodes: [clone(prev.nodes.find((n) => n.id === 'svc'))], coverage: ['api'] });
  const r = merge({ fragments: [fresh], previous: prev, areas: ['api'], meta: {} });
  assert.ok(ids(r.model.nodes).includes('old-api'), 'not owned by the area, so not replaced or dropped');
  assert.equal(r.conflicts.some((c) => c.ids?.includes('old-api')), false, JSON.stringify(r.conflicts));
  // the explicit subtree form still owns it
  prev.meta.coverage.api = ['api/**'];
  const owned = merge({ fragments: [fresh], previous: prev, areas: ['api'], meta: {} });
  assert.equal(ids(owned.model.nodes).includes('old-api'), false, 'api/** owns the subtree');
});

test('m10b merge.mjs imports its matcher from lib/glob.mjs and keeps no glob translator of its own', () => {
  const src = readFileSync(CLI, 'utf8');
  assert.match(src, /from '\.\/lib\/glob\.mjs'/);
  assert.doesNotMatch(src, /function globToRegExp/);
});

test('m11 unknown top-level keys and unknown meta keys in --previous are carried through, appended after the known ones in sorted order', () => {
  const prev = built().model;
  prev.zeta = [{ id: 'z1' }];
  prev.alpha = { note: 'from a newer schema' };
  prev.meta.zzMeta = { keep: true };
  prev.meta.aaMeta = 'x';
  const r = merge({ fragments: buildFrags(), previous: prev, areas: ['api'], meta: {} });
  assert.deepEqual(r.model.alpha, { note: 'from a newer schema' });
  assert.deepEqual(r.model.zeta, [{ id: 'z1' }]);
  assert.deepEqual(r.model.meta.zzMeta, { keep: true });
  assert.equal(r.model.meta.aaMeta, 'x');
  const top = Object.keys(r.model);
  assert.deepEqual(top.slice(-2), ['alpha', 'zeta'], `unknown top-level keys last, sorted: ${top}`);
  const meta = Object.keys(r.model.meta);
  assert.deepEqual(meta.slice(-2), ['aaMeta', 'zzMeta'], `unknown meta keys last, sorted: ${meta}`);
  // known keys keep their position ahead of the unknown ones
  assert.ok(top.indexOf('nodes') < top.indexOf('alpha'));
  // a second run over its own output is byte-identical
  const again = merge({ fragments: buildFrags(), previous: r.model, areas: ['api'], meta: {} });
  assert.equal(JSON.stringify(again.model), JSON.stringify(r.model));
  // a fresh build (no previous) has nothing to carry
  assert.equal('alpha' in built().model, false);
});

// ---------------------------------------------------------------------------------------------
// P10.2: fragments are read from <work>/fragments/ and normalised or truncated, never re-asked.

const runDir = (frags, extra = []) => {
  const work = tmp();
  const dir = join(work, 'fragments');
  mkdirSync(dir);
  for (const [name, body] of Object.entries(frags)) writeFileSync(join(dir, `${name}.json`), JSON.stringify(body));
  const out = join(work, 'model.json');
  const r = cli([dir, '--out', out, '--commit', 'c1', '--project', 'p', '--generated-at', '2026-01-01T00:00:00Z', ...extra]);
  return { r, out, model: existsSync(out) ? readJson(out) : null };
};
const pad = (n, w = 2) => String(n).padStart(w, '0');

test('m12 an over-cap fragment is truncated to the caps with a meta.sources note naming the area and the count dropped; exit stays 0', () => {
  const nodes = Array.from({ length: 45 }, (_, i) => node(`n${pad(i)}`, { zone: 'z' }));
  const edge = (id, to) => ({ id, from: 'n00', to, type: 'call', desc: 'd', evidence: ev('x/a.js'), confidence: 'verified' });
  const edges = [...Array.from({ length: 90 }, (_, i) => edge(`e${pad(i)}`, 'n01')), ...['n44', 'n43', 'n42'].map((t, i) => edge(`z${i}`, t))];
  const entities = Array.from({ length: 65 }, (_, i) => ({
    id: `t${pad(i)}`, store: 'n00', name: `t${pad(i)}`, kind: 'table', fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared' }],
  }));
  const access = [
    ...Array.from({ length: 85 }, (_, i) => ({ node: `n${pad(i % 40)}`, entity: `t${pad(Math.floor(i / 40))}`, ops: 'R', evidence: ev('x/a.js') })),
    { node: 'n00', entity: 't64', ops: 'R', evidence: ev('x/a.js') },
    { node: 'n01', entity: 't64', ops: 'R', evidence: ev('x/a.js') },
  ];
  const { r, model } = runDir({ big: frag('big', { nodes, edges, entities, access }) }, ['--strict']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(model.nodes.length, 40, 'nodes cut to 40');
  assert.deepEqual(ids(model.nodes), nodes.slice(0, 40).map((n) => n.id), 'the first nodes in the explorer order are the ones kept');
  assert.equal(model.edges.length, 80);
  assert.equal(model.entities.length, 60);
  assert.equal(model.access.length, 80);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const note = model.meta.sources.find((s) => s.area === 'big' && s.type === 'truncation');
  assert.ok(note, JSON.stringify(model.meta.sources));
  // edges: 3 hang on dropped nodes, then 90 are cut to 80; access: 2 hang on a dropped entity, then 85 cut to 80
  assert.deepEqual(note.dropped, { access: 7, edges: 13, entities: 5, nodes: 5 });
  assert.match(note.note, /big/);
  assert.match(note.note, /5 nodes/);
  assert.match(note.note, /13 edges/);
  assert.equal(model.meta.sources.filter((s) => s.area === 'big' && s.type === 'explorer').length, 1, 'the usual explorer row is still there');
});

test('m12b a fragment missing every optional field (coverage, skipped, edges, entities, access, area, node level and paths) still merges', () => {
  const bare = { id: 'solo', zone: 'z', kind: 'service', title: 'solo', evidence: ev('x/solo.js') };
  const lean = { nodes: [bare] };
  const { r, model } = runDir({ lean });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(ids(model.nodes), ['solo']);
  assert.deepEqual([model.nodes[0].level, model.nodes[0].paths], [2, ['x/solo.js']], 'level and paths get defaults');
  assert.deepEqual(model.meta.coverage, { lean: [] });
  const row = model.meta.sources.find((s) => s.area === 'lean' && s.type === 'explorer');
  assert.deepEqual(row.skipped, { count: 0, reasons: [] });
  assert.ok(!model.meta.sources.some((s) => s.type === 'truncation'), 'nothing was cut, so no truncation note');
  assert.equal(merge({ fragments: [{ area: 'a' }], meta: META }).model.nodes.length, 0, 'an empty fragment is not an error');
});

test('m12c the usual explorer slips (numeric lines, string level, no paths, no confidence, lowercase ops) are normalised and counted', () => {
  const messy = {
    area: 'messy',
    nodes: [
      { id: 'a', zone: 'z', kind: 'service', title: 'A', level: '2', evidence: [{ path: 'x/a.js', lines: 7 }] },
      { id: 'b', zone: 'z', kind: 'service', title: 'B', level: 2, paths: ['x/b.js'], evidence: [{ path: 'x/b.js', lines: '1-2' }] },
    ],
    edges: [{ id: 'e1', from: 'a', to: 'b', type: 'call', desc: 'other', evidence: [{ path: 'x/a.js', lines: 'L3-L5' }] }],
    entities: [{ id: 't', store: 'a', name: 't', kind: 'table', fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared' }] }],
    access: [{ node: 'a', entity: 't', ops: 'ur', evidence: { path: 'x/a.js', lines: '9' } }],
    coverage: ['x/**'],
  };
  const { r, model } = runDir({ messy });
  assert.equal(r.status, 0, r.stderr);
  const n = model.nodes[0];
  assert.deepEqual([n.level, n.paths, n.evidence], [2, ['x/a.js'], [{ path: 'x/a.js', lines: '7' }]]);
  assert.deepEqual([model.edges[0].confidence, model.edges[0].evidence], ['inferred', [{ path: 'x/a.js', lines: '3-5' }]]);
  assert.deepEqual([model.access[0].ops, model.access[0].evidence], ['RU', [{ path: 'x/a.js', lines: '9' }]]);
  const note = model.meta.sources.find((s) => s.area === 'messy' && s.type === 'normalisation');
  assert.ok(note && note.fixed >= 5, JSON.stringify(model.meta.sources));
});

test('m12d a fragment file that is not valid JSON is recorded as a skipped area, not a reason to stop or to ask again', () => {
  const work = tmp();
  const dir = join(work, 'fragments');
  mkdirSync(dir);
  writeFileSync(join(dir, 'good.json'), JSON.stringify(frag('good', { nodes: [node('g', { zone: 'z' })], coverage: ['good/**'] })));
  writeFileSync(join(dir, 'broken.json'), '{"area": "broken", "nodes": [');
  const out = join(work, 'model.json');
  const r = cli([dir, '--out', out, '--commit', 'c1', '--project', 'p', '--generated-at', '2026-01-01T00:00:00Z']);
  assert.equal(r.status, 0, r.stderr);
  const model = readJson(out);
  assert.deepEqual(ids(model.nodes), ['g']);
  const row = model.meta.sources.find((s) => s.area === 'broken');
  assert.equal(row.skipped.count, 1);
  assert.match(row.skipped.reasons[0], /broken\.json unreadable/);
});

// ---------------------------------------------------------------------------------------------
// P10.3: merge computes the cross-area layer the synthesizer used to loop for: edges from the prescan
// links, dedup by path, zones, access rows from SQL evidence, relations from declared foreign keys, and a digest.

const CROSS = join(FIX, 'cross');
const crossFrags = () => loadDir(join(CROSS, 'fragments'));
const crossExtracts = () => loadDir(join(CROSS, 'extracts'));
const crossed = (extra = {}) =>
  merge({ fragments: crossFrags(), extracts: crossExtracts(), repo: join(CROSS, 'repo'), meta: META, ...extra });
const edgeOf = (model, from, to, type) => model.edges.filter((e) => e.from === from && e.to === to && e.type === type);
const crossCli = (out, digest, extra = []) =>
  cli([join(CROSS, 'fragments'), '--out', out, '--extracts', join(CROSS, 'extracts'), '--repo', join(CROSS, 'repo'),
    '--digest', digest, '--commit', 'abc123', '--project', 'shop', '--profile', 'balanced', '--generated-at', '2026-01-01T00:00:00Z', ...extra]);

test('m13 cross-area edges come from the prescan http, queue and import links, each with evidence, with no synth file', () => {
  const { model } = crossed();
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const http = edgeOf(model, 'web-app', 'orders-api', 'api');
  assert.equal(http.length, 1, JSON.stringify(model.edges));
  // the caller's line first, so an update of the caller's area owns (and recomputes) the edge
  assert.deepEqual(http[0].evidence, [{ path: 'web/src/api.ts', lines: '12' }, { path: 'api/main.py', lines: '20' }]);
  assert.match(http[0].desc, /POST \/orders/);
  assert.equal(http[0].confidence, 'verified');
  assert.equal(http[0].foundBy, 'static');
  // P10.10: the queue is a node of its own; the producer and the consumer each get an async edge to it
  assert.equal(edgeOf(model, 'orders-api', 'mailer-worker', 'queue').length, 0, 'no edge skips the queue node');
  const put = edgeOf(model, 'orders-api', 'send-receipt-queue', 'queue');
  const take = edgeOf(model, 'mailer-worker', 'send-receipt-queue', 'queue');
  assert.equal(put.length, 1, JSON.stringify(model.edges));
  assert.equal(take.length, 1, JSON.stringify(model.edges));
  assert.deepEqual([put[0].async, take[0].async], [true, true]);
  assert.deepEqual(put[0].evidence, [{ path: 'api/main.py', lines: '31' }]);
  assert.deepEqual(take[0].evidence, [{ path: 'worker/tasks.py', lines: '8' }]);
  assert.match(put[0].desc, /send_receipt/);
  // an import link carries no line: the merge finds the import statement in the file (read as text, never run)
  const imp = edgeOf(model, 'mailer-worker', 'orders-api', 'call');
  assert.equal(imp.length, 1, JSON.stringify(model.edges));
  assert.deepEqual(imp[0].evidence, [{ path: 'worker/tasks.py', lines: '2' }]);
  // a link whose far end no node owns is not invented: it is counted in a derivation row
  assert.equal(model.edges.some((e) => e.evidence.some((x) => x.path === 'web/src/legacy.ts')), false);
  const row = model.meta.sources.find((s) => s.type === 'derivation');
  assert.ok(row, JSON.stringify(model.meta.sources));
  assert.equal(row.skipped.count >= 1, true);
  assert.ok(row.skipped.reasons.some((r) => /ext\/server\.js/.test(r)), JSON.stringify(row));
  // each computed edge is listed once, though the link appears in the slices of both its areas
  assert.equal(new Set(ids(model.edges)).size, model.edges.length);
});

test('m13b with no repo an import link cannot be cited and is skipped, never given a guessed line; without extracts nothing is derived', () => {
  const { model } = crossed({ repo: undefined });
  assert.equal(edgeOf(model, 'mailer-worker', 'orders-api', 'call').length, 0);
  assert.equal(edgeOf(model, 'web-app', 'orders-api', 'api').length, 1, 'line-carrying links still derive');
  const row = model.meta.sources.find((s) => s.type === 'derivation');
  assert.ok(row.skipped.reasons.some((r) => /worker\/tasks\.py/.test(r)), JSON.stringify(row));
  const bare = merge({ fragments: crossFrags(), meta: META }).model;
  assert.deepEqual(ids(bare.edges), ['mailer-uses-shared'], 'no extracts, no derived edges');
  assert.deepEqual(bare.access ?? [], [], 'no extracts, no derived access rows');
});

test('m13c in update mode a derived edge belongs to its caller area: re-running that area with fresh extracts recomputes it', () => {
  const first = crossed().model;
  const fresh = crossExtracts().map((s) => ({ ...s, links: (s.links ?? []).filter((l) => l.kind !== 'http') }));
  const webFrag = crossFrags().filter((f) => f.area === 'web');
  const { model } = merge({ fragments: webFrag, extracts: fresh, repo: join(CROSS, 'repo'), previous: first, areas: ['web'], meta: {} });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.equal(edgeOf(model, 'web-app', 'orders-api', 'api').length, 0, 'the call is gone, so is its edge');
  assert.equal(edgeOf(model, 'orders-api', 'send-receipt-queue', 'queue').length, 1, 'edges of other areas are kept, once');
  assert.equal(edgeOf(model, 'mailer-worker', 'send-receipt-queue', 'queue').length, 1);
  assert.equal(edgeOf(model, 'mailer-worker', 'orders-api', 'call').length, 1);
  assert.equal(model.meta.sources.filter((s) => s.type === 'derivation').length, 1, 'one derivation row, the fresh one');
});

test('m14 nodes of different areas with the same paths collapse to one, every reference rewritten', () => {
  const { model, renames } = crossed();
  assert.deepEqual(ids(model.nodes), ['mailer-worker', 'orders-api', 'orders-db', 'send-receipt-queue', 'shared-utils', 'web-app']);
  const e = model.edges.find((x) => x.id === 'mailer-uses-shared');
  assert.equal(e.to, 'shared-utils', 'edge.to rewritten to the kept node');
  assert.ok(renames.some((r) => r.from === 'shared' && r.to === 'shared-utils' && r.area === 'worker'), JSON.stringify(renames));
  // the same node twice inside one area is the explorer's own business and is kept apart
  const one = frag('solo', { nodes: [node('a', { zone: 'z' }), node('b', { zone: 'z' })] });
  assert.equal(merge({ fragments: [one], meta: META }).model.nodes.length, 2);
});

test('m15 zones are derived once each: no duplicate ids, every node zone exists, kinds follow the nodes in them', () => {
  const { model } = crossed();
  const zoneIds = ids(model.zones);
  assert.equal(new Set(zoneIds).size, zoneIds.length, `duplicate zone ids: ${zoneIds}`);
  for (const n of model.nodes) assert.ok(zoneIds.includes(n.zone), `zone ${n.zone} of ${n.id} exists`);
  assert.deepEqual(zoneIds, ['browser', 'data', 'service']);
  assert.deepEqual(model.zones.map((z) => z.kind), ['browser', 'data', 'service']);
  // a zone id spelled the same in two areas and one already in the previous model are still one zone
  const prev = clone(model);
  const again = merge({ fragments: crossFrags(), extracts: crossExtracts(), previous: prev, areas: ['api'], meta: {} }).model;
  assert.deepEqual(ids(again.zones), zoneIds);
  // spellings of one zone across areas ('Service', 'service', 'service ') are one zone; a node with no zone gets one
  // from its kind and its area's stack (a ts-frontend app runs in the browser, a store sits in data)
  const spelled = [
    frag('a1', { nodes: [node('svc-a', { zone: 'Service', paths: ['a1/**'] })], zones: [{ id: 'Service', kind: 'service', label: 'Backend' }] }),
    frag('a2', { nodes: [node('svc-b', { zone: 'service ', paths: ['a2/**'] })] }),
    frag('a3', { nodes: [node('db', { zone: undefined, kind: 'store', paths: ['a3/db/**'] }), node('spa', { zone: undefined, kind: 'app', paths: ['a3/web/**'] })] }),
  ];
  const slices = [{ area: 'a3', stacks: ['ts-frontend'], links: [] }];
  const z = merge({ fragments: spelled, extracts: slices, meta: META }).model;
  assert.equal(validate(z).ok, true, JSON.stringify(validate(z).findings));
  assert.deepEqual(ids(z.zones), ['browser', 'data', 'service']);
  assert.equal(z.zones.find((x) => x.id === 'service').label, 'Backend', 'the declared zone keeps its label');
  assert.deepEqual(z.nodes.map((n) => `${n.id}:${n.zone}`), ['db:data', 'spa:browser', 'svc-a:service', 'svc-b:service']);
});

test('m16 access rows come from the SQL evidence (and the ORM models, P10.17) and relations from the declared foreign keys', () => {
  const { model } = crossed();
  const rows = model.access.map((a) => `${a.node} ${a.entity} ${a.ops} ${a.evidence.map((x) => `${x.path}:${x.lines}`).join(',')}`);
  assert.deepEqual(rows, [
    'mailer-worker orders R worker/tasks.py:12',
    'orders-api customers R api/main.py:22,api/models.py:14',
    'orders-api orders CR api/main.py:25,api/models.py:5',
    'orders-api orders-archive R api/main.py:27',
  ]);
  // P10.13: a SQL table no entity models is an inferred entity (no fields), cited at its statement
  const archive = model.entities.find((e) => e.name === 'orders_archive');
  assert.equal(archive.provenance, 'inferred');
  assert.deepEqual(archive.evidence, ev('api/main.py', '27'));
  // one fk declared on a model field, one declared in the ORM table of the prescan extract
  assert.deepEqual(model.relations, [
    { from: { entity: 'orders', field: 'customer_id' }, to: { entity: 'customers', field: 'id' }, cardinality: '1-n', kind: 'fk', provenance: 'declared' },
    { from: { entity: 'receipts', field: 'order_id' }, to: { entity: 'orders', field: 'id' }, cardinality: '1-n', kind: 'fk', provenance: 'declared' },
  ]);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
});

test('m17 digest.json is written beside the model: ids, kinds, roles, edges, entities and a pre-drafted sequence, under 30 K characters', () => {
  const dir = tmp();
  const out = join(dir, 'model.json');
  const dg = join(dir, 'digest.json');
  const r = crossCli(out, dg);
  assert.equal(r.status, 0, r.stderr);
  const text = readFileSync(dg, 'utf8');
  assert.ok(text.length < 30000, `${text.length} characters`);
  const d = JSON.parse(text);
  const model = readJson(out);
  assert.deepEqual(d.nodes.map((n) => n.id), ids(model.nodes));
  assert.equal(d.nodes.find((n) => n.id === 'orders-api').kind, 'service');
  assert.equal(d.nodes.find((n) => n.id === 'orders-api').role, 'Takes and stores orders.');
  assert.ok(d.edges.some((e) => e.from === 'web-app' && e.to === 'orders-api' && e.type === 'api'), JSON.stringify(d.edges));
  assert.deepEqual(d.entities.map((e) => e.name).sort(), ['customers', 'orders', 'orders_archive', 'receipts']);
  // the flow from the web entry point: route, handler, access rows and the queue hop, drafted in the step grammar
  assert.ok(Array.isArray(d.drafts) && d.drafts.length >= 1, JSON.stringify(d.drafts));
  const draft = d.drafts.find((s) => /POST \/orders/.test(s.title));
  assert.ok(draft, JSON.stringify(d.drafts));
  const lanes = draft.participants.map((p) => p.node);
  for (const n of ['web-app', 'orders-api', 'orders-db', 'mailer-worker']) assert.ok(lanes.includes(n), `${n} in ${lanes}`);
  const kinds = draft.steps.filter((s) => Array.isArray(s.m)).map((s) => s.k);
  for (const k of ['api', 'sql', 'queue']) assert.ok(kinds.includes(k), `${k} step in ${kinds}`);
  for (const s of draft.steps.filter((x) => Array.isArray(x.m))) assert.ok(s.r.length >= 1, `step ${s.t} cites its lines`);
  // a draft is a valid sequence of this model as it stands
  const withDraft = { ...model, sequences: d.drafts };
  assert.equal(validate(withDraft).ok, true, JSON.stringify(validate(withDraft).findings));
  rmSync(dir, { recursive: true, force: true });
});

test('m17b the digest keeps under its cap on a large model and counts what it left out', async () => {
  const { buildDigest, digestText, DIGEST_CAP } = await import('../scripts/merge.mjs');
  assert.equal(DIGEST_CAP <= 30000, true);
  const long = 'x'.repeat(60);
  const nodes = Array.from({ length: 400 }, (_, i) => node(`node-${pad(i, 3)}`, { zone: 'z', title: `${long} ${i}`, role: `${long} role` }));
  const edges = Array.from({ length: 900 }, (_, i) => ({
    id: `edge-${pad(i, 3)}`, from: nodes[i % 400].id, to: nodes[(i + 1) % 400].id, type: 'call', desc: long, evidence: ev('x/a.js'), confidence: 'verified',
  }));
  const model = { meta: META, zones: [{ id: 'z', kind: 'service', label: 'z' }], nodes, edges, entities: [], access: [] };
  const d = buildDigest(model, { drafts: [] });
  const text = digestText(d);
  assert.ok(text.length <= DIGEST_CAP, `${text.length} > ${DIGEST_CAP}`);
  assert.deepEqual(JSON.parse(text), d, 'the text is the digest');
  assert.ok(d.truncated && (d.truncated.edges > 0 || d.truncated.nodes > 0), JSON.stringify(d.truncated));
});

test('m18 with extracts, repo and digest the merge output and the digest are byte-identical across two runs', () => {
  const dir = tmp();
  const outs = [1, 2].map((i) => [join(dir, `model${i}.json`), join(dir, `digest${i}.json`)]);
  for (const [out, dg] of outs) {
    const r = crossCli(out, dg);
    assert.equal(r.status, 0, r.stderr);
  }
  assert.equal(readFileSync(outs[0][0], 'utf8'), readFileSync(outs[1][0], 'utf8'));
  assert.equal(readFileSync(outs[0][1], 'utf8'), readFileSync(outs[1][1], 'utf8'));
  // and the library result does not depend on the order fragments or extracts arrive in
  const fwd = crossed();
  const rev = merge({ fragments: crossFrags().reverse(), extracts: crossExtracts().reverse(), repo: join(CROSS, 'repo'), meta: META });
  assert.equal(JSON.stringify(fwd.model), JSON.stringify(rev.model));
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// P10.6: a reference to something that is not there never costs the build. An area id (or area:<id>) in
// `to` or `from` resolves to that area's level-2 node; what still resolves to nothing is dropped and noted.

const refFrags = () => ({
  web: frag('web', {
    nodes: [node('web-app', { zone: 'z', kind: 'app' }), node('web-db', { zone: 'z', kind: 'store', paths: ['web/db/**'] })],
    edges: [
      { id: 'w-to-api', from: 'web-app', to: 'api', type: 'api', desc: 'by area id', evidence: ev('x/web.js', '3-4'), confidence: 'verified' },
      { id: 'w-to-api2', from: 'web-app', to: 'area:api', type: 'api', desc: 'by area:id', evidence: ev('x/web.js', '5-6'), confidence: 'inferred' },
      { id: 'w-to-data', from: 'web-app', to: 'area:data', type: 'call', desc: 'area with no app or service', evidence: ev('x/web.js', '7-8'), confidence: 'inferred' },
      { id: 'api-to-w', from: 'api', to: 'web-app', type: 'call', desc: 'from side', evidence: ev('x/web.js', '9-10'), confidence: 'inferred' },
      { id: 'w-ghost', from: 'web-app', to: 'area:ghost', type: 'call', desc: 'nothing there', evidence: ev('x/web.js', '11-12'), confidence: 'inferred' },
      { id: 'w-ghost2', from: 'web-app', to: 'no-such-node', type: 'call', desc: 'nothing there', evidence: ev('x/web.js', '13-14'), confidence: 'inferred' },
    ],
    entities: [
      { id: 'e-ok', store: 'web-db', name: 'ok', kind: 'table', fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared' }] },
      { id: 'e-lost', store: 'gone-db', name: 'lost', kind: 'table', fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared' }] },
    ],
    access: [
      { node: 'web-app', entity: 'e-ok', ops: 'R', evidence: ev('x/web.js', '15-16') },
      { node: 'gone-node', entity: 'e-ok', ops: 'R', evidence: ev('x/web.js', '17-18') },
    ],
  }),
  api: frag('api', {
    nodes: [
      node('api-db', { zone: 'z', kind: 'store', paths: ['api/db/**'] }),
      node('api-handler', { zone: 'z', kind: 'service', level: 3, paths: ['api/h/**'] }),
      node('api-svc', { zone: 'z', kind: 'service', paths: ['api/**'] }),
    ],
  }),
  data: frag('data', { nodes: [node('data-first', { zone: 'z', kind: 'store', paths: ['data/a/**'] }), node('data-second', { zone: 'z', kind: 'store', paths: ['data/b/**'] })] }),
});

test('m19 an edge to or from an area id (or area:<id>) lands on that area\'s level-2 app or service node, else its first node, and keeps its evidence', () => {
  const { r, model } = runDir(refFrags(), ['--strict']);
  assert.equal(r.status, 0, r.stderr);
  const e = (id) => model.edges.find((x) => x.id === id);
  assert.equal(e('w-to-api').to, 'api-svc');
  assert.deepEqual(e('w-to-api').evidence, ev('x/web.js', '3-4'), 'the evidence stays');
  assert.equal(e('w-to-api2').to, 'api-svc');
  assert.equal(e('w-to-data').to, 'data-first');
  assert.equal(e('api-to-w').from, 'api-svc');
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
});

/** A repo whose hooks/hooks.json runs scripts/staleness.mjs on lines 5-12 and names two scripts on lines 13-16. */
function hookRepo() {
  const dir = tmp();
  mkdirSync(join(dir, 'hooks'), { recursive: true });
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  const lines = [
    '{', '  "hooks": {', '    "SessionStart": [', '      {',
    '        "matcher": "startup",', '        "hooks": [', '          {', '            "type": "command",',
    '            "command": "node scripts/staleness.mjs",', '            "timeout": 10', '          }', '        ]',
    '        "also": "node scripts/pipeline.mjs && node scripts/staleness.mjs",', '      }', '    ]', '  }',
  ];
  writeFileSync(join(dir, 'hooks', 'hooks.json'), lines.join('\n') + '\n');
  writeFileSync(join(dir, 'scripts', 'pipeline.mjs'), numbered(4));
  writeFileSync(join(dir, 'scripts', 'staleness.mjs'), numbered(4));
  assert.equal(git(dir, 'init', '-q').status, 0);
  assert.equal(git(dir, 'add', '-A').status, 0);
  assert.equal(git(dir, 'commit', '-q', '-m', 'init').status, 0);
  return { dir, sha: git(dir, 'rev-parse', 'HEAD').stdout.trim() };
}
const hookFrags = () => [
  frag('hooks', {
    nodes: [node('hooks-config', { zone: 'z', kind: 'config', paths: ['hooks/**'], evidence: ev('hooks/hooks.json', '1-4') })],
    edges: [
      { id: 'hook-runs-staleness', from: 'hooks-config', to: 'area:scripts', type: 'call', desc: 'SessionStart runs the check', evidence: ev('hooks/hooks.json', '5-12'), confidence: 'verified' },
      { id: 'hook-runs-both', from: 'hooks-config', to: 'area:scripts', type: 'call', desc: 'names two scripts', evidence: ev('hooks/hooks.json', '13-14'), confidence: 'verified' },
    ],
  }),
  frag('scripts', {
    nodes: [
      node('scripts-pipeline', { zone: 'z', paths: ['scripts/pipeline.mjs'], evidence: ev('scripts/pipeline.mjs', '1-2') }),
      node('scripts-staleness', { zone: 'z', paths: ['scripts/staleness.mjs'], evidence: ev('scripts/staleness.mjs', '1-2') }),
    ],
  }),
];

test('m31 an edge to area:<id> whose evidence lines, read at meta.commit, name a file exactly one node of that area owns targets that node; no repo, or two owners, keep the area hub', () => {
  const { dir, sha } = hookRepo();
  const edge = (model, id) => model.edges.find((x) => x.id === id);
  const withRepo = merge({ fragments: hookFrags(), repo: dir, meta: { ...META, commit: sha } }).model;
  assert.equal(edge(withRepo, 'hook-runs-staleness').to, 'scripts-staleness', 'the node whose paths include scripts/staleness.mjs');
  assert.deepEqual(edge(withRepo, 'hook-runs-staleness').evidence, ev('hooks/hooks.json', '5-12'), 'the evidence stays');
  assert.equal(edge(withRepo, 'hook-runs-both').to, 'scripts-pipeline', 'two nodes of the area own the named files: the hub');
  assert.equal(validate(withRepo, { repo: dir }).ok, true, JSON.stringify(validate(withRepo, { repo: dir }).findings));
  const noRepo = merge({ fragments: hookFrags(), meta: { ...META, commit: sha } }).model;
  assert.equal(edge(noRepo, 'hook-runs-staleness').to, 'scripts-pipeline', 'without --repo nothing changes: the hub');
  const flipped = merge({ fragments: hookFrags().reverse(), repo: dir, meta: { ...META, commit: sha } }).model;
  assert.deepEqual(flipped.edges, withRepo.edges, 'fragment order does not change the edges');
});

test('m31b an area:root edge citing docker-compose.yml line 21 starts at the service citing 19-34, not at the one citing 3-17', () => {
  const compose = (id, lines) => node(id, { zone: 'z', kind: 'service', paths: ['docker-compose.yml'], evidence: ev('docker-compose.yml', lines) });
  const frags = () => [
    frag('root', {
      nodes: [compose('api', '3-17'), compose('worker', '19-34'), compose('postgres', '36-50')],
      coverage: ['docker-compose.yml'],
    }),
    frag('src', {
      nodes: [node('worker-app', { zone: 'z', paths: ['src/worker/**'], evidence: ev('src/worker/main.js', '1-5') })],
      edges: [
        { id: 'root-starts-worker', from: 'area:root', to: 'worker-app', type: 'call', desc: 'compose runs the worker', evidence: ev('docker-compose.yml', '21'), confidence: 'verified' },
        { id: 'root-mounts', from: 'area:root', to: 'worker-app', type: 'call', desc: 'a mount of the postgres block', evidence: ev('docker-compose.yml', '44-45'), confidence: 'inferred' },
      ],
    }),
  ];
  const edge = (model, id) => model.edges.find((x) => x.id === id);
  const model = merge({ fragments: frags(), meta: META }).model;
  assert.equal(edge(model, 'root-starts-worker').from, 'worker', 'line 21 lies in the 19-34 range');
  assert.equal(edge(model, 'root-mounts').from, 'postgres', 'lines 44-45 lie in the 36-50 range');
  assert.deepEqual(merge({ fragments: frags().reverse(), meta: META }).model.edges, model.edges, 'fragment order does not change the edges');
});

test('m19b a reference that resolves to nothing is dropped with one dropped-ref row each, and the merge still exits 0 and writes a valid model', () => {
  const { r, model } = runDir(refFrags());
  assert.equal(r.status, 0, r.stderr);
  assert.ok(model, 'the model was written');
  assert.equal(model.edges.some((x) => x.id === 'w-ghost' || x.id === 'w-ghost2'), false);
  assert.equal(model.entities.some((x) => x.id === 'e-lost'), false, 'an entity whose store is missing is dropped');
  assert.equal(model.access.some((x) => x.node === 'gone-node'), false, 'an access row on a missing node is dropped');
  assert.equal(model.access.length, 1);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const rows = model.meta.sources.filter((s) => s.type === 'dropped-ref');
  const key = (s) => `${s.area}:${s.id}:${s.target}`;
  assert.deepEqual(rows.map(key).sort(), [
    'web:access:gone-node/e-ok:gone-node', 'web:e-lost:gone-db', 'web:w-ghost2:no-such-node', 'web:w-ghost:area:ghost',
  ].sort());
});

// ---------------------------------------------------------------------------------------------
// P10.9: with --repo the merge checks evidence against the repository at meta.commit, the way validate --repo
// does, and normalises what it can instead of handing validate a slip: a range past the end of the file is
// clamped, an entry whose path is not a file is dropped, a node or edge left without evidence goes with its
// references. What it cannot normalise stays a finding, listed, exit 1.

const git = (cwd, ...args) =>
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
const numbered = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

/** A throwaway git repo: a 16-line and a 7-line file, a directory, committed once. Returns {dir, sha}. */
function evidenceRepo() {
  const dir = tmp();
  mkdirSync(join(dir, 'infra'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'long.js'), numbered(16));
  writeFileSync(join(dir, 'src', 'short.js'), numbered(7));
  writeFileSync(join(dir, 'infra', 'main.tf'), numbered(3));
  assert.equal(git(dir, 'init', '-q').status, 0);
  assert.equal(git(dir, 'add', '-A').status, 0);
  assert.equal(git(dir, 'commit', '-q', '-m', 'init').status, 0);
  return { dir, sha: git(dir, 'rev-parse', 'HEAD').stdout.trim() };
}

const slipFrags = () => [
  frag('web', {
    nodes: [
      node('ok-node', { evidence: ev('src/long.js', '1-4') }),
      node('past-end', { evidence: ev('src/short.js', '1-8') }),
      node('start-past-end', { evidence: ev('src/short.js', '9-12') }),
      node('dir-node', { evidence: ev('infra', '1-3') }),
      node('half-ghost', { evidence: [{ path: 'src/gone.js', lines: '1-2' }, { path: 'src/long.js', lines: '2-3' }] }),
      node('ghost-node', { evidence: ev('src/nothing.js', '1-2') }),
    ],
    edges: [
      { id: 'e-clamp', from: 'ok-node', to: 'past-end', type: 'call', desc: 'x', evidence: ev('src/long.js', '1-20'), confidence: 'verified' },
      { id: 'e-ghost', from: 'ok-node', to: 'ghost-node', type: 'call', desc: 'to a dropped node', evidence: ev('src/long.js', '5-6'), confidence: 'verified' },
      { id: 'e-nopath', from: 'ok-node', to: 'dir-node', type: 'call', desc: 'x', evidence: ev('src/missing.js', '1'), confidence: 'verified' },
    ],
    entities: [{
      id: 'ent', store: 'ok-node', name: 'ent', kind: 'table',
      fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared', evidence: ev('src/short.js', '7-9') }],
      evidence: [{ path: 'src/long.js', lines: '16' }, { path: 'src/gone.js', lines: '1' }],
    }],
    access: [{ node: 'ok-node', entity: 'ent', ops: 'R', evidence: ev('src/long.js', '17') }],
  }),
];
const slipMeta = (sha) => ({ ...META, commit: sha });
const rowsOf = (model, type) => model.meta.sources.filter((s) => s.type === type);

test('m20 with --repo an evidence range past the end of the file is clamped to its last line and each change is one clamped-evidence row', () => {
  const { dir, sha } = evidenceRepo();
  const { model } = merge({ fragments: slipFrags(), repo: dir, meta: slipMeta(sha) });
  const n = (id) => model.nodes.find((x) => x.id === id);
  assert.deepEqual(n('ok-node').evidence, ev('src/long.js', '1-4'), 'a range inside the file is untouched');
  assert.deepEqual(n('past-end').evidence, ev('src/short.js', '1-7'), 'the end moves to the last line');
  assert.deepEqual(n('start-past-end').evidence, ev('src/short.js', '7'), 'a start past the end becomes the last line too');
  assert.deepEqual(model.edges.find((e) => e.id === 'e-clamp').evidence, ev('src/long.js', '1-16'));
  assert.deepEqual(model.access[0].evidence, ev('src/long.js', '16'), 'a single line past the end');
  const rows = rowsOf(model, 'clamped-evidence');
  const key = (s) => `${s.area}|${s.id}|${s.path}`;
  assert.deepEqual(rows.map(key).sort(), [
    'web|e-clamp|src/long.js', 'web|ent.id|src/short.js', 'web|past-end|src/short.js',
    'web|start-past-end|src/short.js', 'web|access:ok-node/ent|src/long.js',
  ].sort());
  for (const r of rows) assert.deepEqual(Object.keys(r).filter((k) => !['area', 'type', 'id', 'path', 'note'].includes(k)), []);
});

test('m20b an evidence entry whose path is not a file at the commit (missing, or a directory) is dropped; a node or edge left with none is dropped, with a dropped-evidence row and its references', () => {
  const { dir, sha } = evidenceRepo();
  const { model } = merge({ fragments: slipFrags(), repo: dir, meta: slipMeta(sha) });
  const nodeIds = model.nodes.map((x) => x.id);
  assert.equal(nodeIds.includes('ghost-node'), false, 'no evidence left: the node goes');
  assert.equal(nodeIds.includes('dir-node'), false, 'a directory is not a file');
  assert.deepEqual(model.nodes.find((x) => x.id === 'half-ghost').evidence, ev('src/long.js', '2-3'), 'the valid entry stays');
  assert.deepEqual(model.edges.map((e) => e.id), ['e-clamp'], 'e-nopath has no evidence left, e-ghost points at a dropped node');
  assert.deepEqual(model.entities[0].evidence, ev('src/long.js', '16'), 'an entity keeps itself, loses the entry');
  const dropped = rowsOf(model, 'dropped-evidence').map((s) => `${s.area}|${s.id}|${s.path}`).sort();
  assert.deepEqual(dropped, [
    'web|dir-node|infra', 'web|e-nopath|src/missing.js', 'web|ent|src/gone.js', 'web|ghost-node|src/nothing.js', 'web|half-ghost|src/gone.js',
  ].sort());
  assert.ok(rowsOf(model, 'dropped-ref').some((s) => s.id === 'e-ghost'), 'the edge to a dropped node is dropped by the reference pass');
  const v = validate(model, { repo: dir });
  assert.deepEqual(v.findings, []);
});

test('m20c through the CLI the fixture that validate --repo refused now merges with exit 0, and validate --repo accepts what was written', () => {
  const { dir, sha } = evidenceRepo();
  const fr = join(tmp(), 'fragments');
  mkdirSync(fr);
  writeFileSync(join(fr, 'web.json'), JSON.stringify(slipFrags()[0]));
  const out = join(tmp(), 'model.json');
  const args = [fr, '--out', out, '--commit', sha, '--project', 'p', '--profile', 'balanced', '--generated-at', '2026-01-01T00:00:00Z'];
  const before = merge({ fragments: slipFrags(), meta: slipMeta(sha) }); // no --repo: nothing normalised
  const refused = validate(before.model, { repo: dir }).findings.map((f) => f.code);
  assert.ok(refused.includes('evidence-lines-out-of-range') && refused.includes('evidence-path-missing'), refused.join());
  const r = cli([...args, '--repo', dir]);
  assert.equal(r.status, 0, r.stderr);
  const model = readJson(out);
  assert.deepEqual(validate(model, { repo: dir }).findings, []);
  const vcli = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/validate.mjs', import.meta.url)), out, '--repo', dir], { encoding: 'utf8' });
  assert.equal(vcli.status, 0, vcli.stdout + vcli.stderr);
});

test('m20d lines are checked at meta.commit, not in the working tree: a file shortened later still clamps to its length at the commit', () => {
  const { dir, sha } = evidenceRepo();
  writeFileSync(join(dir, 'src', 'long.js'), numbered(3));
  assert.equal(git(dir, 'commit', '-q', '-am', 'shrink').status, 0);
  const f = [frag('web', { nodes: [node('n', { evidence: ev('src/long.js', '1-30') })] })];
  const { model } = merge({ fragments: f, repo: dir, meta: slipMeta(sha) });
  assert.deepEqual(model.nodes[0].evidence, ev('src/long.js', '1-16'));
  assert.deepEqual(validate(model, { repo: dir }).findings, []);
});

test('m20e merge exits 1 only over findings it did not normalise (a kept element of --previous), lists them on stderr and writes nothing', () => {
  const { dir, sha } = evidenceRepo();
  const old = node('old-node', { zone: 'svc-zone', paths: ['old/**'], evidence: ev('src/gone.js', '1-2') });
  const previous = {
    meta: { schemaVersion: '1.0', project: 'p', commit: sha, generatedAt: '2025-01-01T00:00:00Z', profile: 'balanced', sources: [], coverage: { old: ['src/gone.js'], web: ['web/**'] } },
    zones: [{ id: 'svc-zone', kind: 'service', label: 'svc-zone' }], nodes: [old], edges: [],
  };
  const tmpDir = tmp();
  const prev = join(tmpDir, 'previous.json');
  writeFileSync(prev, JSON.stringify(previous));
  const fr = join(tmpDir, 'fragments');
  mkdirSync(fr);
  writeFileSync(join(fr, 'web.json'), JSON.stringify(slipFrags()[0]));
  const out = join(tmpDir, 'model.json');
  const r = cli([fr, '--out', out, '--previous', prev, '--areas', 'web', '--commit', sha, '--generated-at', '2026-01-01T00:00:00Z', '--repo', dir]);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(existsSync(out), false, 'nothing written');
  const invalid = r.stderr.split('\n').filter((l) => l.startsWith('invalid:'));
  assert.equal(invalid.length, 1, r.stderr);
  assert.match(invalid[0], /evidence-path-missing .*src\/gone\.js/, 'what merge normalised (the web fragment) is not listed; what it left alone is');
  assert.match(r.stderr, /1 finding\(s\)/);
});

test('m20f two runs with --repo are byte-identical, whatever order the fragments arrive in; without --repo or a resolvable commit evidence is left alone', () => {
  const { dir, sha } = evidenceRepo();
  const run = (frags, extra) => {
    const fr = join(tmp(), 'fragments');
    mkdirSync(fr);
    frags.forEach((f, i) => writeFileSync(join(fr, `${f.area}-${i}.json`), JSON.stringify(f)));
    const out = join(tmp(), 'model.json');
    const r = cli([fr, '--out', out, '--project', 'p', '--profile', 'balanced', '--generated-at', '2026-01-01T00:00:00Z', ...extra]);
    return { r, text: existsSync(out) ? readFileSync(out, 'utf8') : null };
  };
  const second = frag('api', { nodes: [node('api-n', { paths: ['api/**'], evidence: ev('src/short.js', '2-99') })] });
  const a = run([...slipFrags(), second], ['--commit', sha, '--repo', dir]);
  const b = run([second, ...slipFrags()], ['--commit', sha, '--repo', dir]);
  assert.equal(a.r.status, 0, a.r.stderr);
  assert.equal(a.text, b.text);
  // a commit the repo does not have: nothing to normalise against, the evidence stays as the explorer wrote it
  const c = run(slipFrags(), ['--commit', 'deadbeef', '--repo', dir]);
  assert.equal(c.r.status, 0, c.r.stderr);
  assert.match(c.r.stderr, /not checked/);
  const model = JSON.parse(c.text);
  assert.deepEqual(model.nodes.find((x) => x.id === 'past-end').evidence, ev('src/short.js', '1-8'));
  assert.equal(rowsOf(model, 'clamped-evidence').length + rowsOf(model, 'dropped-evidence').length, 0);
});

// ---------------------------------------------------------------------------------------------
// P10.10: entities, relations and queues are made by the script from the full extracts, deterministically and
// with evidence at the declaring file and lines; an explorer's entity of the same table name merges into them.

const genExtracts = () => [
  {
    area: 'db', stacks: ['node-backend'], links: [], queues: [],
    tables: [
      { name: 'users', table: 'users', orm: 'drizzle', fields: ['id serial pk', 'email text'], file: 'db/schema.ts', line: 3, lines: '3-6' },
      { name: 'posts', table: 'posts', orm: 'drizzle', fields: ['id serial pk', 'authorId integer fk=users.id', 'title text'], file: 'db/schema.ts', line: 8, lines: '8-12' },
      { name: 'Comment', table: 'comments', orm: 'typeorm', fields: ['id number pk', 'postId number fk=posts'], file: 'db/comment.entity.ts', line: 4, lines: '4-12' },
    ],
  },
  {
    area: 'api', stacks: ['node-backend'], links: [], tables: [],
    queues: [{ name: 'mail', file: 'api/queue.ts', line: 2, producers: [{ job: 'welcome', file: 'api/signup.ts', line: 9 }], consumers: [] }],
  },
  {
    area: 'jobs', stacks: ['ts-frontend'], links: [], tables: [],
    queues: [{ name: 'mail', producers: [], consumers: [{ handler: 'deliver', file: 'jobs/mail.worker.ts', line: 5 }] }],
  },
];
const genFrags = () => [
  frag('api', { nodes: [node('api-svc', { zone: 'svc', kind: 'service', paths: ['api/**'] })] }),
  frag('jobs', { nodes: [node('mail-worker', { zone: 'svc', kind: 'job', paths: ['jobs/**'] })] }),
  frag('db', {
    nodes: [node('main-db', { zone: 'data', kind: 'store', paths: ['db/**'] })],
    entities: [{
      id: 'user', store: 'main-db', name: 'users', kind: 'table', desc: 'People who sign up.',
      fields: [
        { name: 'id', type: 'serial', pk: true, provenance: 'declared' },
        { name: 'lastSeen', type: 'timestamp', provenance: 'observed' },
      ],
      evidence: ev('db/schema.ts', '3-6'),
    }],
  }),
];
const generated = (extra = {}) => merge({ fragments: genFrags(), extracts: genExtracts(), meta: META, ...extra });

test('m21 merge makes one entity per declared table of the extracts, with declared fields and evidence at the schema file and lines, and one relation per declared foreign key', () => {
  const { model } = generated();
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual(model.entities.map((e) => e.name).sort(), ['comments', 'posts', 'users'], 'one entity per table, none twice');
  const byName = Object.fromEntries(model.entities.map((e) => [e.name, e]));
  const posts = byName.posts;
  assert.equal(posts.store, 'main-db', 'the store whose paths cover the schema file');
  assert.deepEqual(posts.evidence, ev('db/schema.ts', '8-12'));
  assert.deepEqual(posts.fields.map((f) => [f.name, f.type, Boolean(f.pk), f.provenance]), [
    ['id', 'serial', true, 'declared'], ['authorId', 'integer', false, 'declared'], ['title', 'text', false, 'declared'],
  ]);
  assert.deepEqual(byName.comments.evidence, ev('db/comment.entity.ts', '4-12'));
  // the explorer's entity of the same table is merged into the generated one: its id, desc and observed field stay
  const users = byName.users;
  assert.equal(users.id, 'user');
  assert.equal(users.desc, 'People who sign up.');
  assert.deepEqual(users.fields.map((f) => `${f.name}:${f.provenance}`), ['id:declared', 'email:declared', 'lastSeen:observed']);
  const rel = (r) => `${r.from.entity}.${r.from.field} > ${r.to.entity}.${r.to.field} ${r.kind} ${r.provenance}`;
  assert.deepEqual(model.relations.map(rel).sort(), [
    `${byName.comments.id}.postId > ${posts.id}.id fk declared`,
    `${posts.id}.authorId > user.id fk declared`,
  ]);
});

test('m21b merge makes one queue node per queue name and a queue edge with async true from each producer and each consumer, at their lines', () => {
  const { model } = generated();
  const queues = model.nodes.filter((n) => n.kind === 'queue');
  assert.deepEqual(ids(queues), ['mail-queue'], 'one node for the name, though two areas list it');
  assert.deepEqual(queues[0].evidence, ev('api/queue.ts', '2'), 'the node cites the declaration');
  const qe = model.edges.filter((e) => e.type === 'queue').map((e) => `${e.from} > ${e.to} ${e.async} ${e.evidence.map((x) => `${x.path}:${x.lines}`).join(',')}`);
  assert.deepEqual(qe.sort(), [
    'api-svc > mail-queue true api/signup.ts:9',
    'mail-worker > mail-queue true jobs/mail.worker.ts:5',
  ]);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  // an explorer node of kind queue for the same name is the node, not a second one
  const withNode = genFrags();
  withNode[0].nodes.push(node('mail-queue', { zone: 'data', kind: 'queue', title: 'Mail queue', paths: ['api/queue.ts'], evidence: ev('api/queue.ts', '1-3') }));
  const m2 = merge({ fragments: withNode, extracts: genExtracts(), meta: META }).model;
  assert.deepEqual(ids(m2.nodes.filter((n) => n.kind === 'queue')), ['mail-queue']);
  assert.equal(m2.nodes.find((n) => n.id === 'mail-queue').title, 'Mail queue', "the explorer's content is kept");
});

test('m21c generation is deterministic whatever order fragments and extracts arrive in, and a table no store node covers gets a generated store', () => {
  const fwd = JSON.stringify(generated().model);
  const rev = JSON.stringify(merge({ fragments: genFrags().reverse(), extracts: genExtracts().reverse(), meta: META }).model);
  assert.equal(fwd, rev);
  assert.equal(JSON.stringify(generated().model), fwd, 'two runs are identical');
  const lone = [{ area: 'pkg', stacks: [], links: [], queues: [], tables: [{ name: 'events', table: 'events', orm: 'drizzle', fields: ['id serial pk'], file: 'pkg/db.ts', line: 1, lines: '1-3' }] }];
  const { model } = merge({ fragments: [frag('pkg', { nodes: [node('pkg-svc', { zone: 'svc', paths: ['pkg/**'] })] })], extracts: lone, meta: META });
  const events = model.entities.find((e) => e.name === 'events');
  assert.ok(events, JSON.stringify(model.entities));
  const store = model.nodes.find((n) => n.id === events.store);
  assert.equal(store && store.kind, 'store', `entity store ${events.store} is a store node`);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  // through the CLI the explorer summaries beside the extracts are not read as extracts
  const dir = tmp();
  for (const [sub, items] of [['fragments', genFrags()], ['extracts', genExtracts()]]) {
    mkdirSync(join(dir, sub));
    for (const x of items) writeFileSync(join(dir, sub, `${x.area}.json`), JSON.stringify(x));
  }
  writeFileSync(join(dir, 'extracts', 'db.summary.json'), JSON.stringify({ area: 'db', tables: [{ name: 'ghost', table: 'ghost', fields: ['id serial pk'], file: 'db/schema.ts', line: 1 }] }));
  const r = cli([join(dir, 'fragments'), '--out', join(dir, 'model.json'), '--extracts', join(dir, 'extracts'), '--commit', 'abc123', '--project', 'shop', '--generated-at', '2026-01-01T00:00:00Z']);
  assert.equal(r.status, 0, r.stderr);
  const viaCli = readJson(join(dir, 'model.json'));
  assert.deepEqual(viaCli.entities.map((e) => e.name).sort(), ['comments', 'posts', 'users'], 'no table from a summary file');
  rmSync(dir, { recursive: true, force: true });
});

test('m21d 150 generated entities are not held to the fragment caps, and the digest stays under its cap and counts what it left out', async () => {
  const { buildDigest, digestText, DIGEST_CAP } = await import('../scripts/merge.mjs');
  const tables = Array.from({ length: 150 }, (_, i) => ({
    name: `table_${pad(i, 3)}`, table: `table_${pad(i, 3)}`, orm: 'drizzle', file: 'db/schema.ts', line: i * 10 + 1, lines: `${i * 10 + 1}-${i * 10 + 8}`,
    fields: ['id serial pk', 'name text', 'created_at timestamp', 'updated_at timestamp', ...(i ? [`parent_id integer fk=table_${pad(i - 1, 3)}.id`] : [])],
  }));
  const { model } = merge({
    fragments: [frag('db', { nodes: [node('main-db', { zone: 'data', kind: 'store', paths: ['db/**'] })] })],
    extracts: [{ area: 'db', stacks: [], links: [], queues: [], tables }], meta: META,
  });
  assert.equal(model.entities.length, 150);
  assert.equal(model.relations.length, 149);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings).slice(0, 500));
  const d = buildDigest(model, { drafts: [] });
  const text = digestText(d);
  assert.ok(text.length <= DIGEST_CAP, `${text.length} > ${DIGEST_CAP}`);
  assert.equal((d.entities ?? []).length + ((d.truncated && d.truncated.entities) || 0), 150, 'every entity is in the digest or counted out');
});

// P10.12: a synthesizer slip is normalised, not refused. Real build: one sequence step matched no step shape and the
// model was refused, so the orchestrator re-asked the agent. merge drops the step and says so in meta.sources.
const goodStep = (t) => ({ m: ['ui', 'svc'], k: 'api', t, d: 'a call', r: ['web/app.js:3'] });
const synthWith = (sequences) => ({ sequences, views: [{ id: 'system', title: 'System', nodes: ['ui', 'svc', 'store'] }], notes: [], conflicts: [] });
const seqOf = (id, steps) => ({
  id, title: id, summary: id,
  participants: [{ id: 'ui', label: 'UI', node: 'ui' }, { id: 'svc', label: 'Service', node: 'svc' }],
  steps,
});

test('m22 a synth step that matches no step shape is dropped with a dropped-step row naming the sequence, the index and the reason; the rest of the sequence is kept and the model validates', () => {
  const synth = synthWith([seqOf('place-order', [goodStep('A'), goodStep('B'), { t: 'no shape here', d: 7 }, goodStep('C')])]);
  const { model } = merge({ fragments: buildFrags(), synth, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual(model.sequences.find((s) => s.id === 'place-order').steps.map((s) => s.t), ['A', 'B', 'C']);
  const rows = model.meta.sources.filter((r) => r.type === 'dropped-step');
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].sequence, 'place-order');
  assert.equal(rows[0].index, 2, 'the index in the synth sequence');
  assert.equal(typeof rows[0].reason, 'string');
  assert.ok(rows[0].reason.length > 0);
  // the other step shapes are untouched
  const mixed = synthWith([seqOf('s2', [goodStep('A'), { frag: 'alt', t: 'cond' }, goodStep('B'), { frag: 'end', t: '' }, { note: ['n'], t: 'x', tone: 'info' }])]);
  const r2 = merge({ fragments: buildFrags(), synth: mixed, meta: META });
  assert.equal(r2.model.sequences.find((s) => s.id === 's2').steps.length, 5);
  assert.deepEqual(r2.model.meta.sources.filter((r) => r.type === 'dropped-step'), []);
});

test('m22b a sequence left with fewer than 2 steps by a drop is dropped the same way, and a clean one-step sequence is not touched', () => {
  const synth = synthWith([
    seqOf('left-one', [goodStep('A'), { bogus: true }]),
    seqOf('left-none', [{ bogus: 1 }, 'text']),
    seqOf('plain-one', [goodStep('A')]),
  ]);
  const { model } = merge({ fragments: buildFrags(), synth, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual(ids(model.sequences), ['plain-one']);
  const rows = model.meta.sources.filter((r) => r.type === 'dropped-step');
  assert.deepEqual(rows.filter((r) => r.index !== undefined).map((r) => [r.sequence, r.index]), [['left-none', 0], ['left-none', 1], ['left-one', 1]]);
  for (const seq of ['left-one', 'left-none']) {
    assert.ok(rows.some((r) => r.sequence === seq && r.index === undefined && /fewer than 2|under 2/i.test(r.reason)), `${seq}: a row for the dropped sequence ${JSON.stringify(rows)}`);
  }
});

test('m22c through the CLI a synth with an unplaceable step exits 0 and writes a valid model; the same dropped-step rows come out byte-identically on a second run', () => {
  const dir = tmp();
  const synthPath = join(dir, 'synth.json');
  writeFileSync(synthPath, JSON.stringify(synthWith([seqOf('place-order', [goodStep('A'), goodStep('B'), { nonsense: true }])])));
  const args = [join(FIX, 'build'), '--synth', synthPath, '--commit', 'abc123', '--project', 'shop', '--profile', 'balanced', '--generated-at', '2026-01-01T00:00:00Z'];
  const out1 = join(dir, 'a.json');
  const out2 = join(dir, 'b.json');
  const r = cli([...args, '--out', out1]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(cli([...args, '--out', out2]).status, 0);
  assert.equal(readFileSync(out1, 'utf8'), readFileSync(out2, 'utf8'));
  const model = readJson(out1);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.equal(model.meta.sources.filter((x) => x.type === 'dropped-step').length, 1);
  assert.deepEqual(model.sequences.find((s) => s.id === 'place-order').steps.map((s) => s.t), ['A', 'B']);
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// P10.13: a repository whose only schema is the SQL its code runs (the database file is made at runtime) still gets
// entities: the CREATE TABLE statements are declared tables, and a table that queries name and nothing declares is an
// inferred entity with no fields, cited at its first statement, with access rows from the node that runs the queries.

const sqlExtracts = () => [
  {
    area: 'app', stacks: ['python'], links: [], queues: [],
    tables: [{ name: 'shelves', table: 'shelves', orm: 'sql', fields: ['id INTEGER pk', 'label TEXT'], file: 'app/stock.py', line: 4, lines: '4-8' }],
    sqlTables: [
      'shelves ddl app/stock.py:4',
      'shelves select app/stock.py:30',
      'shelves update app/stock.py:41',
      'returns_desk select app/stock.py:50',
      'returns_desk insert app/stock.py:51',
      'returns_desk delete app/stock.py:52',
      'price_checks select app/stock.py:53',
      'main.shelves select app/stock.py:60',
    ],
  },
];
const sqlFrags = () => [frag('app', { nodes: [node('stock-svc', { zone: 'svc', paths: ['app/**'] })] })];
const sqlMerged = (extra = {}) => merge({ fragments: sqlFrags(), extracts: sqlExtracts(), meta: META, ...extra });

test('m23 a table named by SQL and declared nowhere becomes an entity with provenance inferred, no fields and evidence at its first statement, with one access row from the node that owns the file carrying the CRUD letters of its ops; a declared table keeps its fields and gains access rows', () => {
  const { model } = sqlMerged();
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual(model.entities.map((e) => e.name).sort(), ['price_checks', 'returns_desk', 'shelves'], 'one entity per table, a schema-qualified name is the same table');
  const byName = Object.fromEntries(model.entities.map((e) => [e.name, e]));
  assert.equal(byName.returns_desk.provenance, 'inferred');
  assert.deepEqual(byName.returns_desk.fields, []);
  assert.deepEqual(byName.returns_desk.evidence, ev('app/stock.py', '50'), 'the first citing statement');
  assert.equal(byName.price_checks.provenance, 'inferred');
  assert.deepEqual(byName.price_checks.evidence, ev('app/stock.py', '53'));
  assert.equal(byName.shelves.provenance, undefined, 'a declared table is not marked');
  assert.deepEqual(byName.shelves.fields.map((f) => `${f.name}:${f.provenance}`), ['id:declared', 'label:declared']);
  const store = model.nodes.find((n) => n.id === byName.returns_desk.store);
  assert.equal(store && store.kind, 'store', 'an entity has a store, made for the area when no node is one');
  assert.equal(byName.shelves.store, byName.returns_desk.store);
  const rows = Object.fromEntries(model.access.map((a) => [model.entities.find((e) => e.id === a.entity).name, a]));
  assert.equal(rows.returns_desk.node, 'stock-svc');
  assert.equal(rows.returns_desk.ops, 'CRD');
  assert.deepEqual(rows.returns_desk.evidence.map((e) => e.lines), ['50', '51', '52']);
  assert.equal(rows.price_checks.ops, 'R');
  assert.equal(rows.shelves.ops, 'RU', 'ddl is not an access; both spellings of the table are one entity');
  assert.equal(model.access.length, 3);
  const row = model.meta.sources.find((s) => s.type === 'derivation');
  assert.equal(row.derived.entitiesInferred, 2);
  assert.match(row.note, /2 inferred/);
});

// BUG-154-n05: a query of the database's own catalogue names no table of the project.
test('m23c a query of a database catalogue makes no entity and no access row, also when a project table has the bare name of a catalogue view; a project table that only looks like one is kept', () => {
  const extracts = sqlExtracts();
  extracts[0].tables.push({ name: 'tables', table: 'tables', orm: 'sql', fields: ['id INTEGER pk'], file: 'app/stock.py', line: 9, lines: '9-11' });
  extracts[0].sqlTables = [
    'sqlite_master select app/stock.py:30', 'main.SQLITE_SCHEMA select app/stock.py:31', 'information_schema.tables select app/stock.py:32',
    'shop.INFORMATION_SCHEMA.columns select app/stock.py:33', 'pg_catalog.pg_class select app/stock.py:34', 'pg_namespace select app/stock.py:35',
    'pg_stat_activity select app/stock.py:36', 'sys.objects select app/stock.py:37',
    'sqlite_sync select app/stock.py:40', 'pg_orders select app/stock.py:41',
  ];
  const { model } = sqlMerged({ extracts });
  assert.deepEqual(model.entities.map((e) => e.name).sort(), ['pg_orders', 'shelves', 'sqlite_sync', 'tables']);
  assert.deepEqual(model.access.map((a) => a.entity).sort(), ['pg-orders', 'sqlite-sync'], 'information_schema.tables is no read of the project table named tables');
  const row = model.meta.sources.find((s) => s.type === 'derivation');
  assert.equal(row.derived.entitiesInferred, 2);
  assert.doesNotMatch(JSON.stringify(model), /sqlite_master|information_schema|pg_class/i, 'nothing of the catalogue is left, a skipped reason included');
});

test('m23b an explorer entity named like a queried table is the table\'s entity (not a second, inferred one); the digest lists inferred entities and marks them; two runs and either input order are byte-identical', async () => {
  const mine = sqlFrags();
  mine[0].nodes.push(node('app-db', { zone: 'data', kind: 'store', paths: ['db/**'] }));
  mine[0].entities.push({ id: 'desk', store: 'app-db', name: 'Returns_Desk', kind: 'table', fields: [], evidence: ev('app/stock.py', '50') });
  const { model } = merge({ fragments: mine, extracts: sqlExtracts(), meta: META });
  assert.deepEqual(model.entities.map((e) => e.name).sort(), ['Returns_Desk', 'price_checks', 'shelves']);
  assert.equal(model.entities.find((e) => e.id === 'desk').provenance, undefined);
  assert.ok(model.access.some((a) => a.entity === 'desk' && a.ops === 'CRD'), JSON.stringify(model.access));

  const { buildDigest, digestText } = await import('../scripts/merge.mjs');
  const m = sqlMerged().model;
  const d = buildDigest(m, { drafts: [] });
  assert.deepEqual(d.entities.map((e) => `${e.name}${e.provenance ? ` ${e.provenance}` : ''}`).sort(), ['price_checks inferred', 'returns_desk inferred', 'shelves']);
  assert.ok(digestText(d).includes('"provenance":"inferred"'));

  const fwd = JSON.stringify(sqlMerged().model);
  const rev = JSON.stringify(merge({ fragments: sqlFrags(), extracts: [{ ...sqlExtracts()[0], sqlTables: sqlExtracts()[0].sqlTables.slice().reverse() }], meta: META }).model);
  assert.equal(fwd, rev, 'the order of the statements does not change the model');
  assert.equal(JSON.stringify(sqlMerged().model), fwd, 'two runs are identical');
});

// ---------------------------------------------------------------------------------------------
// P10.14: a level-2 app node per workspace app the explorers did not produce, and relations resolved by table name.

const appSlice = (area, apps, extra = {}) => ({ area, stacks: ['node-backend'], links: [], queues: [], tables: [], workspaceApps: apps, ...extra });
const HUB = { name: '@fict/hub', dir: 'apps/hub', manifest: 'apps/hub/package.json' };
const ATLAS = { name: '@fict/atlas', dir: 'apps/atlas', manifest: 'apps/atlas/package.json' };
const appFrags = () => [
  frag('misc', {
    nodes: [
      node('hub-svc', { zone: 'svc', kind: 'service', title: 'Hub service', paths: ['apps/hub/**'], level: 2, evidence: ev('apps/hub/src/main.ts', '1-5') }),
      node('hub-routes', { zone: 'svc', kind: 'route-group', title: 'Hub routes', paths: ['apps/hub/src/routes/**'], level: 3, evidence: ev('apps/hub/src/routes/index.ts') }),
      node('hub-jobs', { zone: 'svc', kind: 'job', title: 'Hub jobs', paths: ['apps/hub/src/jobs/**'], level: 2, evidence: ev('apps/hub/src/jobs/run.ts') }),
      node('hub-db', { zone: 'data', kind: 'store', title: 'Hub store', paths: ['apps/hub/db/**'], level: 2, evidence: ev('apps/hub/db/schema.ts') }),
      node('atlas-app', { zone: 'svc', kind: 'app', title: 'Atlas', paths: ['apps/atlas/**'], level: 2, evidence: ev('apps/atlas/src/main.ts') }),
      node('atlas-api', { zone: 'svc', kind: 'module', title: 'Atlas API', paths: ['apps/atlas/src/api/**'], level: 3, evidence: ev('apps/atlas/src/api/a.ts') }),
      node('shared-kit', { zone: 'svc', kind: 'module', title: 'Shared kit', paths: ['packages/kit/**'], level: 2, evidence: ev('packages/kit/index.ts') }),
    ],
    edges: [{ id: 'hub-to-atlas', from: 'hub-svc', to: 'area:misc', type: 'call', desc: 'x', evidence: ev('apps/hub/src/main.ts'), confidence: 'inferred' }],
  }),
];
const appMerged = (frags = appFrags(), apps = [HUB, ATLAS]) =>
  merge({ fragments: frags, extracts: [appSlice('misc', apps)], meta: META });

test('m24 merge generates a level-2 app node for each workspace app the explorers made none for (kind app, paths dir/**, evidence at its package.json) and reparents that area\'s nodes of the app under it; an app the explorers did make is left as it is', () => {
  const { model } = appMerged();
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const hub = model.nodes.find((n) => n.kind === 'app' && n.paths.includes('apps/hub/**'));
  assert.ok(hub, ids(model.nodes).join());
  assert.equal(hub.level, 2);
  assert.equal(hub.title, 'hub');
  assert.deepEqual(hub.paths, ['apps/hub/**']);
  assert.deepEqual(hub.evidence, ev('apps/hub/package.json', '1'));
  const byId = Object.fromEntries(model.nodes.map((n) => [n.id, n]));
  assert.equal(byId['hub-svc'].level, 3, 'the explorer service of the app sits under the app now');
  assert.equal(byId['hub-jobs'].level, 3);
  assert.equal(byId['hub-routes'].level, 3);
  assert.deepEqual(hub.sub, ['Hub jobs', 'Hub routes', 'Hub service'], 'the app lists its parts');
  assert.equal(byId['hub-db'].level, 2, 'a store stays a container');
  assert.equal(byId['shared-kit'].level, 2, 'a node outside the app stays where it is');
  assert.equal(byId['atlas-app'].level, 2);
  assert.equal(model.nodes.filter((n) => n.kind === 'app').length, 2, 'no second node for the app the explorer made');
  assert.equal(byId['atlas-api'].level, 3);
  assert.equal(byId['atlas-app'].sub, undefined, 'the explorer\'s own node is not rewritten');
  // an area name in an edge resolves to the area's main node, which is now the app node when the area has one first
  const e = model.edges.find((x) => x.id === 'hub-to-atlas');
  assert.equal(byId[e.to].kind, 'app');
  // deterministic: two runs, and either order of apps
  const a = JSON.stringify(appMerged().model);
  assert.equal(JSON.stringify(appMerged().model), a);
  assert.equal(JSON.stringify(appMerged(appFrags(), [ATLAS, HUB]).model), a);
  // a second app-less run adds nothing when the slice lists no app
  assert.equal(merge({ fragments: appFrags(), extracts: [appSlice('misc', [])], meta: META }).model.nodes.filter((n) => n.kind === 'app').length, 1);
});

const relExtracts = () => [
  {
    area: 'db', stacks: ['node-backend'], links: [], queues: [],
    tables: [
      { name: 'users', table: 'users', orm: 'drizzle', fields: ['id serial pk', 'email text'], file: 'db/schema.ts', line: 3, lines: '3-6' },
      { name: 'posts', table: 'posts', orm: 'drizzle', fields: ['id serial pk', 'authorId integer fk=users.id'], file: 'db/schema.ts', line: 8, lines: '8-11' },
    ],
  },
];
const relFrags = () => [
  frag('db', {
    nodes: [node('main-db', { zone: 'data', kind: 'store', paths: ['db/**'] })],
    entities: [{
      id: 'user-account', store: 'main-db', name: 'users', kind: 'table',
      fields: [{ name: 'id', type: 'serial', pk: true, provenance: 'declared' }, { name: 'orgId', type: 'integer', provenance: 'observed', fk: { entity: 'orgs', field: 'id' } }],
    }, {
      id: 'org-record', store: 'main-db', name: 'orgs', kind: 'table',
      fields: [{ name: 'id', type: 'serial', pk: true, provenance: 'declared' }],
    }],
    relations: [
      { from: { entity: 'posts', field: 'authorId' }, to: { entity: 'users', field: 'id' }, cardinality: '1-n', kind: 'fk', provenance: 'declared' },
      { from: { entity: 'posts', field: 'authorId' }, to: { entity: 'user-account', field: 'id' }, cardinality: '1-n', kind: 'fk', provenance: 'declared' },
    ],
  }),
];

test('m24b a relation or foreign key that names its target by table name resolves to the entity id the merge ended with (generated or the explorer\'s), is not dropped as dangling while the entity exists, and a relation repeated by name and by id is emitted once', () => {
  const { model } = merge({ fragments: relFrags(), extracts: relExtracts(), meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const dropped = model.meta.sources.filter((s) => s.type === 'dropped-ref');
  assert.deepEqual(dropped, [], JSON.stringify(dropped));
  const posts = model.entities.find((e) => e.name === 'posts');
  const rel = (r) => `${r.from.entity}.${r.from.field} > ${r.to.entity}.${r.to.field}`;
  assert.deepEqual(model.relations.map(rel).sort(), [
    `${posts.id}.authorId > user-account.id`,
    'user-account.orgId > org-record.id',
  ].sort(), 'the declared key, the explorer\'s by name and by id are one relation; the explorer\'s field fk is a relation too');
  assert.equal(model.entities.find((e) => e.id === 'user-account').fields.find((f) => f.name === 'orgId').fk.entity, 'org-record', 'the field\'s own fk now names the id');
  // an entity that does not exist still drops, with the row naming what is missing
  const missing = relFrags();
  missing[0].relations.push({ from: { entity: 'posts', field: 'authorId' }, to: { entity: 'ghosts', field: 'id' }, cardinality: '1-n', kind: 'fk', provenance: 'declared' });
  const m2 = merge({ fragments: missing, extracts: relExtracts(), meta: META }).model;
  const rows = m2.meta.sources.filter((s) => s.type === 'dropped-ref');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].target, 'ghosts');
  assert.equal(m2.relations.length, 2);
  assert.equal(JSON.stringify(merge({ fragments: relFrags(), extracts: relExtracts(), meta: META }).model), JSON.stringify(model));
});

// ---------------------------------------------------------------------------------------------
// P10.17: merge correctness. Zones from the slice containers, access rows from the ORM rows of the
// slices, wildcard http matches inferred, and an update that neither erases an area whose fragment is unreadable
// nor loses the edges a re-explored area draws to an untouched one.

const rowOf = (model) => (a) => {
  const name = model.entities.find((e) => e.id === a.entity)?.name ?? `?${a.entity}`;
  return `${a.node} ${name} ${a.ops} ${(a.evidence ?? []).map((x) => `${x.path}:${x.lines}`).join(',')}`;
};

test('m25 a node in a slice container directory gets that container\'s zone, a node outside any falls back to kind and stack, and no zone id repeats', () => {
  const bare = (id, kind, dir, extra = {}) => node(id, { zone: undefined, kind, paths: [`${dir}/**`], evidence: ev(`${dir}/main.py`), ...extra });
  const fragments = [
    frag('a', { nodes: [
      bare('billing-api', 'service', 'a/billing'),
      bare('billing-jobs', 'job', 'a/billing/jobs', { level: 3 }),
      bare('mailer', 'service', 'a/mail'),
      bare('cache', 'store', 'a/cache'),
      bare('tools', 'service', 'a/tools'),
    ] }),
    frag('b', { nodes: [
      bare('pay', 'service', 'b/billing'),
      node('gate', { zone: 'gateway', kind: 'service', paths: ['b/billing/gate/**'], evidence: ev('b/billing/gate/main.py') }),
    ], zones: [{ id: 'gateway', kind: 'edge', label: 'Gateway' }] }),
  ];
  const slices = [
    // a Dockerfile at the root says nothing about which node it builds, so it makes no zone
    { area: 'a', stacks: ['python'], containers: ['Dockerfile', 'a/billing/Dockerfile', 'a/mail/docker-compose.yml'], links: [] },
    { area: 'b', stacks: ['python'], containers: ['b/billing/Dockerfile'], links: [] },
  ];
  const run = (f, s) => merge({ fragments: f, extracts: s, meta: META }).model;
  const model = run(fragments, slices);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual(model.nodes.map((n) => `${n.id}:${n.zone}`), [
    'billing-api:a-billing', 'billing-jobs:a-billing', 'cache:data', 'gate:gateway', 'mailer:mail', 'pay:b-billing', 'tools:service',
  ]);
  const zoneIds = ids(model.zones);
  assert.equal(new Set(zoneIds).size, zoneIds.length, `duplicate zone ids: ${zoneIds}`);
  assert.deepEqual(zoneIds, ['a-billing', 'b-billing', 'data', 'gateway', 'mail', 'service']);
  const z = (id) => model.zones.find((x) => x.id === id);
  assert.deepEqual([z('a-billing').kind, z('a-billing').label], ['service', 'a/billing']);
  assert.deepEqual([z('mail').kind, z('mail').label], ['service', 'a/mail']);
  assert.deepEqual([z('gateway').kind, z('gateway').label], ['edge', 'Gateway'], 'the declared zone is the explorer\'s');
  assert.equal(JSON.stringify(run([...fragments].reverse(), [...slices].reverse())), JSON.stringify(model), 'input order does not matter');
  // without containers in the slice, the kind and stack fallback is all there is
  const plain = run(fragments, slices.map((s) => ({ ...s, containers: [] })));
  assert.deepEqual(ids(plain.zones), ['data', 'gateway', 'service']);
});

test('m26 the ORM table rows of a slice become access rows with evidence at their lines; its queue rows become queue edges and no access row, also when a table has the name of the queue', () => {
  const fragments = [
    frag('api', { nodes: [node('api-svc', { zone: 'svc', kind: 'service', paths: ['api/**'], evidence: ev('api/main.py') })] }),
    frag('db', {
      nodes: [node('db', { zone: 'data', kind: 'store', paths: ['db/**'], evidence: ev('db/schema.sql') })],
      entities: [{ id: 'job-rows', store: 'db', name: 'mail_jobs', kind: 'table', fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared' }] }],
    }),
    frag('jobs', { nodes: [node('worker', { zone: 'svc', kind: 'job', paths: ['jobs/**'], evidence: ev('jobs/run.py') })] }),
  ];
  const slices = [
    {
      area: 'api', stacks: ['python'], links: [],
      tables: [{ name: 'Order', table: 'orders', orm: 'sqlalchemy', fields: ['id int pk'], file: 'api/models.py', line: 5 }],
      queues: [{ name: 'mail_jobs', producers: [{ file: 'api/main.py', line: 31 }], consumers: [] }],
    },
    { area: 'db', stacks: ['python'], links: [], queues: [] },
    { area: 'jobs', stacks: ['python'], links: [], queues: [{ name: 'mail_jobs', producers: [], consumers: [{ handler: 'send', file: 'jobs/run.py', line: 8 }] }] },
  ];
  const run = (f, s) => merge({ fragments: f, extracts: s, meta: META }).model;
  const model = run(fragments, slices);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual((model.access ?? []).map(rowOf(model)), [
    'api-svc orders R api/models.py:5',
  ]);
  assert.deepEqual(model.edges.filter((e) => e.type === 'queue').map((e) => `${e.from} > ${e.to}`), ['api-svc > mail-jobs-queue', 'worker > mail-jobs-queue']);
  assert.equal(JSON.stringify(run([...fragments].reverse(), [...slices].reverse())), JSON.stringify(model), 'input order does not matter');
});

test('m27 an http edge matched through a wildcard segment is inferred and says so, an all-wildcard call path makes no edge, a literal match stays verified', () => {
  const fragments = [
    frag('web', { nodes: [node('web-app', { zone: 'browser', kind: 'app', paths: ['web/**'], evidence: ev('web/main.ts') })] }),
    frag('api', { nodes: [
      node('api-orders', { zone: 'svc', kind: 'service', paths: ['api/orders/**'], evidence: ev('api/orders/r.py') }),
      node('api-items', { zone: 'svc', kind: 'service', paths: ['api/items/**'], evidence: ev('api/items/r.py') }),
      node('api-health', { zone: 'svc', kind: 'service', paths: ['api/health/**'], evidence: ev('api/health/r.py') }),
    ] }),
  ];
  const links = [
    { kind: 'http', from: 'web/a.ts:3', to: 'api/orders/r.py:10', via: 'GET /orders', match: 'exact', call: 'GET /orders' },
    { kind: 'http', from: 'web/b.ts:4', to: 'api/items/r.py:20', via: 'GET /items/{id}', match: 'wildcard', call: 'GET /items/*' },
    { kind: 'http', from: 'web/c.ts:5', to: 'api/health/r.py:30', via: 'GET /health', match: 'wildcard', call: 'GET /*' },
  ];
  const slices = [
    { area: 'web', stacks: ['ts-frontend'], links: links.map((l) => ({ ...l, dir: 'out', other: 'api' })) },
    { area: 'api', stacks: ['python'], links: links.map((l) => ({ ...l, dir: 'in', other: 'web' })) },
  ];
  const { model } = merge({ fragments, extracts: slices, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const literal = edgeOf(model, 'web-app', 'api-orders', 'api');
  assert.equal(literal.length, 1, JSON.stringify(model.edges));
  assert.equal(literal[0].confidence, 'verified');
  assert.doesNotMatch(literal[0].desc, /wildcard/i);
  const wild = edgeOf(model, 'web-app', 'api-items', 'api');
  assert.equal(wild.length, 1, JSON.stringify(model.edges));
  assert.equal(wild[0].confidence, 'inferred');
  assert.match(wild[0].desc, /wildcard/i);
  assert.deepEqual(wild[0].evidence, [{ path: 'web/b.ts', lines: '4' }, { path: 'api/items/r.py', lines: '20' }]);
  assert.equal(edgeOf(model, 'web-app', 'api-health', 'api').length, 0, 'a call path of wildcards only links nothing');
  const row = model.meta.sources.find((s) => s.type === 'derivation');
  assert.ok(row && row.skipped.reasons.some((r) => /web\/c\.ts/.test(r)), JSON.stringify(row));
});

test('m28 in update mode an area whose fragment is unreadable keeps its previous nodes, edges, entities and access rows, is marked skipped and gets a conflict', () => {
  const frags = {
    web: frag('web', { nodes: [node('web-app', { zone: 'z', kind: 'app', paths: ['web/**'] })] }),
    api: frag('api', {
      nodes: [node('api-svc', { zone: 'z', kind: 'service', paths: ['api/**'] }), node('api-db', { zone: 'z', kind: 'store', paths: ['api/db/**'] })],
      edges: [{ id: 'api-reads-db', from: 'api-svc', to: 'api-db', type: 'sql', desc: 'reads', evidence: ev('x/api.js', '3-4'), confidence: 'verified' }],
      entities: [{ id: 'orders', store: 'api-db', name: 'orders', kind: 'table', fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared' }] }],
      access: [{ node: 'api-svc', entity: 'orders', ops: 'R', evidence: ev('x/api.js', '5-6') }],
    }),
  };
  const { r, out, model: before } = runDir(frags);
  assert.equal(r.status, 0, r.stderr);
  const dir = join(tmp(), 'fragments');
  mkdirSync(dir);
  writeFileSync(join(dir, 'api.json'), '{"area": "api", "nodes": [');
  const up = cli([dir, '--out', out, '--previous', out, '--areas', 'api', '--commit', 'c2']);
  assert.equal(up.status, 0, up.stderr);
  const after = readJson(out);
  assert.equal(validate(after).ok, true, JSON.stringify(validate(after).findings));
  assert.deepEqual(ids(after.nodes), ids(before.nodes));
  assert.deepEqual(after.nodes, before.nodes, 'the area\'s previous nodes survive unchanged');
  assert.deepEqual(after.edges, before.edges);
  assert.deepEqual(after.entities, before.entities);
  assert.deepEqual(after.access, before.access);
  assert.deepEqual(after.meta.coverage.api, before.meta.coverage.api);
  const row = after.meta.sources.find((s) => s.area === 'api' && s.skipped && s.skipped.count >= 1);
  assert.ok(row, JSON.stringify(after.meta.sources));
  assert.match(row.skipped.reasons.join(' '), /api\.json unreadable/);
  assert.match(up.stderr, /api/);
  assert.match(up.stderr, /kept/i);
  // the same through merge(): the stub fragment of an unreadable file is a conflict, not an empty area
  const stub = { area: 'api', unreadable: true, skipped: { count: 1, reasons: ['api.json unreadable: x'] } };
  const res = merge({ fragments: [stub], previous: before, areas: ['api'], meta: {} });
  assert.deepEqual(res.model.nodes, before.nodes);
  assert.ok(res.conflicts.some((c) => /api/.test(JSON.stringify(c)) && /kept/i.test(JSON.stringify(c))), JSON.stringify(res.conflicts));
});

test('m29 in update mode an edge from a re-explored area to area:<id> of an unaffected area lands on that area\'s level-2 node of the previous model, with no dropped-ref row', () => {
  const first = merge({
    fragments: [
      frag('web', { nodes: [node('web-app', { zone: 'z', kind: 'app', paths: ['web/**'] })] }),
      frag('api', { nodes: [
        node('api-db', { zone: 'z', kind: 'store', paths: ['api/db/**'] }),
        node('api-handler', { zone: 'z', kind: 'service', level: 3, paths: ['api/h/**'] }),
        node('api-svc', { zone: 'z', kind: 'service', paths: ['api/**'] }),
      ] }),
    ],
    meta: META,
  }).model;
  const web = frag('web', {
    nodes: [node('web-app', { zone: 'z', kind: 'app', paths: ['web/**'] })],
    edges: [
      { id: 'w-to-api', from: 'web-app', to: 'area:api', type: 'api', desc: 'calls the api', evidence: ev('x/web.js', '3-4'), confidence: 'inferred' },
      { id: 'api-to-w', from: 'api', to: 'web-app', type: 'call', desc: 'pushes', evidence: ev('x/web.js', '5-6'), confidence: 'inferred' },
    ],
  });
  const { model } = merge({ fragments: [web], previous: first, areas: ['web'], meta: {} });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const e = (id) => model.edges.find((x) => x.id === id);
  assert.ok(e('w-to-api'), JSON.stringify(model.edges));
  assert.equal(e('w-to-api').to, 'api-svc');
  assert.equal(e('api-to-w').from, 'api-svc');
  assert.deepEqual(model.meta.sources.filter((s) => s.type === 'dropped-ref'), []);
});

test('m27b an import edge whose line names the module only by its file name is inferred; a relative specifier or dotted path that resolves to the file stays verified', () => {
  const repo = tmp();
  mkdirSync(join(repo, 'worker'), { recursive: true });
  writeFileSync(join(repo, 'worker', 'a.js'), "// worker a\nimport { Order } from '../api/models.js';\n");
  writeFileSync(join(repo, 'worker', 'b.js'), "const models = require('models');\n");
  writeFileSync(join(repo, 'worker', 'c.py'), 'import os\nfrom models import Thing\nfrom lib.util.models import Other\n');
  const fragments = [
    frag('worker', { nodes: [node('worker-svc', { zone: 'svc', paths: ['worker/**'], evidence: ev('worker/a.js') })] }),
    frag('api', { nodes: [node('api-svc', { zone: 'svc', paths: ['api/**'], evidence: ev('api/models.js') })] }),
    frag('lib', { nodes: [node('lib-mod', { zone: 'svc', kind: 'module', paths: ['lib/**'], evidence: ev('lib/models.js') })] }),
    frag('util', { nodes: [node('util-mod', { zone: 'svc', kind: 'module', paths: ['util/**'], evidence: ev('util/models.py') })] }),
  ];
  const imp = (from, to, other) => ({ kind: 'import', dir: 'out', from, to, other });
  const slices = [{
    area: 'worker', stacks: [], links: [
      imp('worker/a.js', 'api/models.js', 'api'), imp('worker/b.js', 'lib/models.js', 'lib'), imp('worker/c.py', 'util/models.py', 'util'),
    ],
  }];
  const { model } = merge({ fragments, extracts: slices, repo, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const one = (to) => {
    const es = edgeOf(model, 'worker-svc', to, 'call');
    assert.equal(es.length, 1, JSON.stringify(model.edges));
    return es[0];
  };
  assert.equal(one('api-svc').confidence, 'verified');
  assert.deepEqual(one('api-svc').evidence, [{ path: 'worker/a.js', lines: '2' }]);
  assert.equal(one('lib-mod').confidence, 'inferred');
  assert.match(one('lib-mod').desc, /file name only/);
  // `from models import` names a different module of that file name; `lib.util.models` is not util/models.py either
  assert.equal(one('util-mod').confidence, 'inferred');
  assert.deepEqual(one('util-mod').evidence, [{ path: 'worker/c.py', lines: '2' }]);
  rmSync(repo, { recursive: true, force: true });
});

// P8.7: update mode with the files the commit changed. Inside an affected area an element whose evidence files are all
// unchanged is the previous model's, byte for byte; only what the change touched takes the fragment's version.
const carryPrev = () => merge({
  fragments: [
    frag('web', { nodes: [node('web-app', { zone: 'z', kind: 'app', paths: ['web/**'], evidence: ev('web/app.js') })] }),
    frag('api', {
      nodes: [
        node('api-svc', { zone: 'z', paths: ['api/**'], role: 'serves orders', desc: 'the orders api', evidence: ev('api/svc.js', '1-20') }),
        node('api-db', { zone: 'z', kind: 'store', paths: ['api/db/**'], evidence: ev('api/db/schema.sql', '1-9') }),
        node('api-fixture-store', { zone: 'z', kind: 'store', level: 3, paths: ['api/fixtures/**'], evidence: ev('api/fixtures/seed.sql', '1-4') }),
        node('api-handler', { zone: 'z', level: 3, paths: ['api/h/**'], title: 'Handler', evidence: ev('api/h/handler.js', '1-5') }),
        node('api-old', { zone: 'z', level: 3, paths: ['api/old/**'], evidence: ev('api/old/legacy.js', '1-3') }),
      ],
      edges: [
        { id: 'svc-reads-db', from: 'api-svc', to: 'api-db', type: 'sql', desc: 'reads orders', evidence: ev('api/svc.js', '4-6'), confidence: 'verified' },
        { id: 'handler-calls-svc', from: 'api-handler', to: 'api-svc', type: 'call', desc: 'calls', evidence: ev('api/h/handler.js', '2-3'), confidence: 'verified' },
      ],
      entities: [
        { id: 'orders', store: 'api-db', name: 'orders', kind: 'table', fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared' }], evidence: ev('api/db/schema.sql', '2-5') },
        { id: 'seed-rows', store: 'api-fixture-store', name: 'seed_rows', kind: 'table', fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared' }], evidence: ev('api/fixtures/seed.sql', '1-4') },
      ],
    }),
  ],
  meta: META,
}).model;
// the re-explored api area: api-svc spelled differently, the two stores and both entities left out, the changed handler
// re-described, a new node in a new file, and api-old (whose file changed) not emitted again
const carryFrag = () => frag('api', {
  nodes: [
    node('api-svc', { zone: 'z', paths: ['api/**'], role: 'handles orders and more', desc: 'reworded', evidence: ev('api/svc.js', '1-31') }),
    node('api-handler', { zone: 'z', level: 3, paths: ['api/h/**'], title: 'Handler v2', evidence: ev('api/h/handler.js', '1-8') }),
    node('api-extra', { zone: 'z', level: 3, paths: ['api/h/extra/**'], evidence: ev('api/h/extra.js', '1-2') }),
  ],
  edges: [
    { id: 'svc-reads-db', from: 'api-svc', to: 'api-db', type: 'sql', desc: 'reads the orders table', evidence: ev('api/svc.js', '4-9'), confidence: 'verified' },
    { id: 'handler-calls-svc', from: 'api-handler', to: 'api-svc', type: 'call', desc: 'calls the service', evidence: ev('api/h/handler.js', '2-7'), confidence: 'verified' },
  ],
});
const CHANGED = ['api/h/handler.js', 'api/h/extra.js', 'api/old/legacy.js'];
const json = (x) => JSON.stringify(x);

test('m30 update with --changed: an element of the affected area whose evidence files are all unchanged is carried over byte-identical, spelt differently or left out; a changed one takes the fragment; a new id is added; a dropped changed one is removed with a row', () => {
  const first = carryPrev();
  const { model } = merge({ fragments: [carryFrag()], previous: first, areas: ['api'], changed: CHANGED, meta: { commit: 'c2' } });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const n = (m, id) => m.nodes.find((x) => x.id === id);
  const e = (m, id) => m.edges.find((x) => x.id === id);
  const en = (m, id) => m.entities.find((x) => x.id === id);
  // carried: spelt differently by the fragment (evidence lines, role, desc) and left out by it
  for (const id of ['api-svc', 'api-db', 'api-fixture-store']) assert.equal(json(n(model, id)), json(n(first, id)), `node ${id} carried byte-identical`);
  assert.equal(json(e(model, 'svc-reads-db')), json(e(first, 'svc-reads-db')), 'edge carried byte-identical');
  for (const id of ['orders', 'seed-rows']) assert.equal(json(en(model, id)), json(en(first, id)), `entity ${id} carried byte-identical`);
  // entities homed on a carried store keep its id, and no sibling store is invented
  assert.equal(en(model, 'seed-rows').store, 'api-fixture-store');
  assert.equal(en(model, 'orders').store, 'api-db');
  assert.equal(model.nodes.some((x) => /-2$/.test(x.id)), false, JSON.stringify(ids(model.nodes)));
  // evidence in a changed file: the fragment's version
  assert.equal(n(model, 'api-handler').title, 'Handler v2');
  assert.deepEqual(n(model, 'api-handler').evidence, ev('api/h/handler.js', '1-8'));
  assert.equal(e(model, 'handler-calls-svc').desc, 'calls the service');
  // a new id is added
  assert.ok(n(model, 'api-extra'), JSON.stringify(ids(model.nodes)));
  // dropped by the fragment, its file changed: removed, with a row naming it
  assert.equal(n(model, 'api-old'), undefined);
  assert.ok(model.meta.sources.some((s) => s.id === 'api-old' && /dropped/.test(s.type)), JSON.stringify(model.meta.sources));
  // the unaffected area is untouched, as before
  assert.equal(json(n(model, 'web-app')), json(n(first, 'web-app')));
  // the derivation row counts the carried elements: 3 nodes, 1 edge, 2 entities
  const row = model.meta.sources.find((s) => s.type === 'derivation');
  assert.ok(row, JSON.stringify(model.meta.sources));
  assert.equal(row.derived.carried, 6, JSON.stringify(row));
  assert.match(row.note, /6 carried/);
  // deterministic
  assert.equal(json(merge({ fragments: [carryFrag()], previous: first, areas: ['api'], changed: [...CHANGED].reverse(), meta: { commit: 'c2' } }).model), json(model));
});

test('m30b without --changed update mode stays as it was: the affected area is the fragment\'s, wholesale', () => {
  const first = carryPrev();
  const { model } = merge({ fragments: [carryFrag()], previous: first, areas: ['api'], meta: { commit: 'c2' } });
  const svc = model.nodes.find((x) => x.id === 'api-svc');
  assert.deepEqual(svc.evidence, ev('api/svc.js', '1-31'), 'the fragment\'s spelling');
  assert.equal(model.nodes.some((x) => x.id === 'api-fixture-store'), false, 'left out by the fragment, gone');
  const row = model.meta.sources.find((s) => s.type === 'derivation');
  assert.equal(row ? row.derived.carried ?? 0 : 0, 0);
});

test('m30c stores the re-explored fragment leaves out are carried when their files did not change: the extract-made entities keep their store ids and no store is made in their place', () => {
  const tables = [{ area: 'pkg', stacks: [], links: [], queues: [], tables: [
    { name: 'events', table: 'events', orm: 'sql', fields: ['id serial pk'], file: 'pkg/fixtures/a.sql', line: 1, lines: '1-3' },
    { name: 'audits', table: 'audits', orm: 'sql', fields: ['id serial pk'], file: 'pkg/fixtures/b.sql', line: 1, lines: '1-3' },
    { name: 'jobs', table: 'jobs', orm: 'drizzle', fields: ['id serial pk'], file: 'pkg/db.ts', line: 1, lines: '1-3' },
  ] }];
  const store = (id, file) => node(id, { zone: 'data', kind: 'store', level: 3, paths: [file], evidence: ev(file, '1-3') });
  const svc = (title) => node('pkg-svc', { zone: 'svc', paths: ['pkg/**'], title, evidence: ev('pkg/svc.ts') });
  const first = merge({ fragments: [frag('pkg', { nodes: [svc('Pkg'), store('fixture-a', 'pkg/fixtures/a.sql'), store('fixture-b', 'pkg/fixtures/b.sql')] })], extracts: tables, meta: META }).model;
  const storeOf = (m, name) => m.entities.find((x) => x.name === name).store;
  assert.deepEqual([storeOf(first, 'events'), storeOf(first, 'audits')], ['fixture-a', 'fixture-b']);
  // the re-explored fragment describes the changed service only and leaves both fixture stores out
  const { model } = merge({ fragments: [frag('pkg', { nodes: [svc('Pkg v2')] })], extracts: tables, previous: first, areas: ['pkg'], changed: ['pkg/svc.ts'], meta: { commit: 'c2' } });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  for (const id of ['fixture-a', 'fixture-b']) {
    assert.equal(json(model.nodes.find((x) => x.id === id)), json(first.nodes.find((x) => x.id === id)), `store ${id} carried byte-identical`);
  }
  assert.deepEqual([storeOf(model, 'events'), storeOf(model, 'audits')], ['fixture-a', 'fixture-b'], 'the entities keep their store ids');
  assert.equal(json(model.entities), json(first.entities));
  assert.deepEqual(ids(model.nodes), ids(first.nodes), 'no store made in place of a carried one');
  assert.equal(model.nodes.find((x) => x.id === 'pkg-svc').title, 'Pkg v2');
});

test('m30d through the CLI --changed takes the diffmap report: its files list is the changed set', () => {
  const dir = tmp();
  const prevPath = join(dir, 'prev.json');
  writeFileSync(prevPath, JSON.stringify(carryPrev()));
  mkdirSync(join(dir, 'fragments'));
  writeFileSync(join(dir, 'fragments', 'api.json'), JSON.stringify(carryFrag()));
  const report = join(dir, 'diffmap.json');
  writeFileSync(report, JSON.stringify({ base: 'a', head: 'b', behind: 1, files: CHANGED, areas: ['api'], nodes: [], dependents: [], entities: [], sequences: [], uncovered: [] }));
  const out = join(dir, 'model.json');
  const r = cli([join(dir, 'fragments'), '--out', out, '--previous', prevPath, '--areas', 'api', '--changed', report, '--commit', 'c2']);
  assert.equal(r.status, 0, r.stderr);
  const m = readJson(out);
  const first = readJson(prevPath);
  assert.equal(json(m.nodes.find((x) => x.id === 'api-svc')), json(first.nodes.find((x) => x.id === 'api-svc')));
  assert.equal(m.meta.sources.find((s) => s.type === 'derivation').derived.carried, 6);
  assert.equal(cli([join(dir, 'fragments'), '--out', out, '--previous', prevPath, '--areas', 'api', '--changed', join(dir, 'nope.json')]).status, 2, 'an unreadable report is a usage error');
  rmSync(dir, { recursive: true, force: true });
});

test('m30e update with --changed: an entity with no evidence is never carried, so the re-explored fragment\'s version wins and one the fragment leaves out is gone; an element with evidence in unchanged files is still carried', () => {
  const field = (name, type = 'int') => ({ name, type, provenance: 'declared' });
  const svc = (title, lines) => node('api-svc', { zone: 'z', paths: ['api/**'], title, evidence: ev('api/svc.js', lines) });
  const db = node('api-db', { zone: 'z', kind: 'store', paths: ['api/db/**'], evidence: ev('api/db/schema.sql') });
  const bare = (id, fields) => ({ id, store: 'api-db', name: id, kind: 'table', fields });
  const first = merge({
    fragments: [frag('api', { nodes: [svc('Svc', '1-2'), db], entities: [bare('orders', [field('id')]), bare('notes', [field('id')])] })],
    meta: META,
  }).model;
  const en = (m, id) => m.entities.find((x) => x.id === id);
  assert.ok(en(first, 'orders') && en(first, 'orders').evidence === undefined, `the previous model holds an entity with no evidence: ${json(first.entities)}`);
  // the re-explored fragment re-describes orders with a new field, leaves notes and the store out; only svc.js changed
  const again = frag('api', { nodes: [svc('Svc v2', '1-9')], entities: [bare('orders', [field('id'), field('total', 'numeric')])] });
  const run = (changed) => merge({ fragments: [again], previous: first, areas: ['api'], changed, meta: { commit: 'c2' } }).model;
  const model = run(['api/svc.js']);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual(en(model, 'orders').fields.map((f) => f.name), ['id', 'total'], `no evidence, so the fragment's version: ${json(en(model, 'orders'))}`);
  assert.equal(en(model, 'notes'), undefined, 'no evidence and left out by the fragment: not carried forever');
  // with evidence, all of it unchanged: carried byte-identical, as before
  assert.equal(json(model.nodes.find((x) => x.id === 'api-db')), json(first.nodes.find((x) => x.id === 'api-db')));
  assert.equal(model.nodes.find((x) => x.id === 'api-svc').title, 'Svc v2');
  const row = model.meta.sources.find((s) => s.type === 'derivation');
  assert.equal(row && row.derived.carried, 1, `only the store is carried: ${json(model.meta.sources)}`);
  // an empty changed set does not make an evidence-less entity untouched either
  assert.deepEqual(en(run([]), 'orders').fields.map((f) => f.name), ['id', 'total']);
  assert.equal(json(run(['api/svc.js'])), json(model), 'deterministic');
});

// BUG-6: update mode carries views and sequences from --previous unchanged. A node the update removes (its evidence
// changed and the re-explored fragment no longer reports it) must not stay named in a view's nodes[] or as a sequence
// participant's node, or validate refuses the dangling ref and merge writes nothing.
const prunePrev = () => merge({
  fragments: [
    frag('web', { nodes: [node('web-app', { zone: 'z', kind: 'app', paths: ['web/**'], evidence: ev('web/app.js') })] }),
    frag('api', {
      nodes: [
        node('api-svc', { zone: 'z', paths: ['api/**'], evidence: ev('api/svc.js', '1-20') }),
        node('api-cache', { zone: 'z', kind: 'store', level: 3, paths: ['api/cache/**'], evidence: ev('api/cache/store.js', '1-4') }),
      ],
      edges: [
        { id: 'svc-uses-cache', from: 'api-svc', to: 'api-cache', type: 'call', desc: 'reads the cache', evidence: ev('api/cache/store.js', '2-3'), confidence: 'inferred' },
      ],
    }),
  ],
  synth: {
    views: [{ id: 'system', title: 'System', nodes: ['web-app', 'api-svc', 'api-cache'] }],
    sequences: [{
      id: 'read-flow', title: 'Read flow', summary: 'a read',
      participants: [{ id: 'web', label: 'Web', node: 'web-app' }, { id: 'svc', label: 'Service', node: 'api-svc' }, { id: 'cache', label: 'Cache', node: 'api-cache' }],
      steps: [
        { m: ['web', 'svc'], k: 'api', t: 'GET /items', d: 'a read', r: ['web/app.js:1'] },
        { m: ['svc', 'cache'], k: 'api', t: 'lookup', d: 'a lookup', r: ['api/svc.js:2'] },
      ],
    }],
    notes: [], conflicts: [],
  },
  meta: META,
}).model;
const pruneFrag = () => frag('api', { nodes: [node('api-svc', { zone: 'z', paths: ['api/**'], evidence: ev('api/svc.js', '1-20') })] });
const PRUNE_CHANGED = ['api/cache/store.js'];

test('m37 update with --changed: a node the update removes is pruned from a carried view\'s nodes and unlinked from a sequence participant, one dropped-ref row each, and the model validates', () => {
  const first = prunePrev();
  assert.equal(validate(first).ok, true, JSON.stringify(validate(first).findings));
  assert.deepEqual(first.views.find((v) => v.id === 'system').nodes, ['web-app', 'api-svc', 'api-cache'], 'the previous view names the store');
  const { model } = merge({ fragments: [pruneFrag()], previous: first, areas: ['api'], changed: PRUNE_CHANGED, meta: { commit: 'c2' } });
  assert.equal(model.nodes.some((x) => x.id === 'api-cache'), false, 'the store is removed by the update');
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual(model.views.find((v) => v.id === 'system').nodes, ['web-app', 'api-svc'], 'the stale id is pruned from the view');
  const seq = model.sequences.find((s) => s.id === 'read-flow');
  assert.ok(seq, 'the sequence is kept');
  const cache = seq.participants.find((p) => p.id === 'cache');
  assert.ok(cache, 'the participant is kept: steps reference it by id');
  assert.equal('node' in cache, false, `the participant loses its node link: ${json(cache)}`);
  assert.equal(cache.label, 'Cache');
  assert.equal(seq.participants.find((p) => p.id === 'svc').node, 'api-svc', 'a live link is untouched');
  assert.equal(seq.steps.length, 2, 'no step is dropped');
  const rows = model.meta.sources.filter((s) => s.type === 'dropped-ref' && s.target === 'api-cache');
  assert.deepEqual(rows.map((s) => s.id).sort(), ['read-flow', 'system'], `one dropped-ref row each: ${json(model.meta.sources)}`);
  assert.equal(json(merge({ fragments: [pruneFrag()], previous: first, areas: ['api'], changed: PRUNE_CHANGED, meta: { commit: 'c2' } }).model), json(model), 'deterministic');
});

test('m37b through the CLI the same update exits 0 and writes the pruned model instead of a dangling-ref refusal', () => {
  const dir = tmp();
  const prevPath = join(dir, 'prev.json');
  writeFileSync(prevPath, JSON.stringify(prunePrev()));
  mkdirSync(join(dir, 'fragments'));
  writeFileSync(join(dir, 'fragments', 'api.json'), JSON.stringify(pruneFrag()));
  const report = join(dir, 'diffmap.json');
  writeFileSync(report, JSON.stringify({ base: 'a', head: 'b', behind: 1, files: PRUNE_CHANGED, areas: ['api'], nodes: ['api-cache'], dependents: [], entities: [], sequences: ['read-flow'], uncovered: [] }));
  const out = join(dir, 'model.json');
  const r = cli([join(dir, 'fragments'), '--out', out, '--previous', prevPath, '--areas', 'api', '--changed', report, '--commit', 'c2']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(out), 'the model was written');
  const m = readJson(out);
  assert.equal(validate(m).ok, true, JSON.stringify(validate(m).findings));
  assert.deepEqual(m.views.find((v) => v.id === 'system').nodes, ['web-app', 'api-svc']);
  assert.equal('node' in m.sequences.find((s) => s.id === 'read-flow').participants.find((p) => p.id === 'cache'), false);
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// P13.6: when the database file is not in the checkout introspection is recorded as skipped, and the static sources
// are all the entity has: its declared fields are kept (the explorer's and the extract's, unioned), and no field of
// it is marked observed, because nothing observed it. A field an explorer marked observed that no static source names
// and no run of introspection backs is relabelled inferred, and the relabelling is one normalisation row.

const introFrag = (status) => frag('introspection', {
  sources: [status === 'ok'
    ? { kind: 'sqlite', path: 'data/shop.db', status: 'ok', store: 'main-db', entities: 0, alreadyDeclared: 1 }
    : { type: 'introspection-skipped', kind: 'sqlite', path: 'data/shop.db', status: 'skipped', reason: 'data/shop.db does not exist in the repository' }],
});
const staticFrags = (status) => [
  frag('db', {
    nodes: [node('main-db', { zone: 'data', kind: 'store', paths: ['db/**'] })],
    entities: [
      {
        id: 'user', store: 'main-db', name: 'users', kind: 'table', evidence: ev('db/models.py', '3-6'),
        fields: [{ name: 'id', type: 'serial', pk: true, provenance: 'declared' }, { name: 'lastSeen', type: 'timestamp', provenance: 'observed' }],
      },
      { id: 'bare', store: 'main-db', name: 'ledger', kind: 'table', fields: [], evidence: ev('db/ddl.py', '2-5') },
    ],
  }),
  introFrag(status),
];
const staticExtracts = () => [
  {
    area: 'db', stacks: ['python'], links: [], queues: [],
    tables: [
      { name: 'User', table: 'users', orm: 'sqlalchemy', fields: ['id Integer pk', 'email String(80)'], file: 'db/models.py', line: 3, lines: '3-6' },
      { name: 'ledger', table: 'ledger', orm: 'sql', fields: ['id INTEGER pk', 'amount INTEGER'], file: 'db/ddl.py', line: 2, lines: '2-5' },
      { name: 'invoices', table: 'invoices', orm: 'alembic', fields: ['id Integer pk', 'paid_at DateTime'], file: 'migrations/0100.py', line: 9, lines: '9-13' },
    ],
  },
];
const fieldsOf = (model) => Object.fromEntries(model.entities.map((e) => [e.name, e.fields.map((f) => `${f.name}:${f.provenance}`)]));

test('m32 an entity whose introspection is recorded as skipped in meta.sources keeps its declared fields, takes those the static sources declare that it lacks, and gains none marked observed', () => {
  const { model } = merge({ fragments: staticFrags('skipped'), extracts: staticExtracts(), meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.ok(model.meta.sources.some((s) => s.status === 'skipped' && s.area === 'introspection'), 'the skip stays recorded');
  assert.deepEqual(fieldsOf(model), {
    users: ['id:declared', 'email:declared', 'lastSeen:inferred'],
    ledger: ['id:declared', 'amount:declared'],
    invoices: ['id:declared', 'paid_at:declared'],
  }, 'the explorer\'s field stays, the extract\'s missing ones are added as declared, the unbacked observed one is inferred');
  for (const e of model.entities) assert.ok(e.fields.every((f) => f.provenance !== 'observed'), `${e.name} has no observed field`);
  const row = model.meta.sources.find((s) => s.type === 'normalisation' && /observed/.test(s.note ?? ''));
  assert.ok(row, 'the relabelling is recorded as a normalisation row');
  assert.match(row.note, /1 field/);
});

test('m32b the same fragments with introspection recorded as run keep the observed field observed, and without any introspection row nothing is relabelled', () => {
  const ran = merge({ fragments: staticFrags('ok'), extracts: staticExtracts(), meta: META }).model;
  assert.deepEqual(fieldsOf(ran).users, ['id:declared', 'email:declared', 'lastSeen:observed']);
  assert.ok(!ran.meta.sources.some((s) => s.type === 'normalisation' && /observed/.test(s.note ?? '')));
  const none = merge({ fragments: staticFrags('skipped').slice(0, 1), extracts: staticExtracts(), meta: META }).model;
  assert.deepEqual(fieldsOf(none).users, ['id:declared', 'email:declared', 'lastSeen:observed'], 'no record of a skip, so no claim about it');
});

// ---------------------------------------------------------------------------------------------
// P13.10: richer relations from the script side. ORM query calls (the prescan `ormCalls` rows) become access rows and one
// sql edge from the node to the store, import edges are typed by the node they reach and never `link`, and a queue
// with only one side in the code is named in a meta.sources row.

const ormFrags = () => [
  frag('api', {
    nodes: [node('orders-api', { zone: 'svc', paths: ['api/**'], evidence: ev('api/orders.ts') })],
    // the explorer drew the orders-api > orders-db sql edge itself
    edges: [{ id: 'api-reads-db', from: 'orders-api', to: 'orders-db', type: 'sql', desc: 'The explorer drew this.', evidence: ev('api/orders.ts', '5'), confidence: 'verified' }],
  }),
  frag('db', { nodes: [node('orders-db', { zone: 'data', kind: 'store', paths: ['db/**'], evidence: ev('db/schema.prisma') })] }),
  frag('audit', { nodes: [node('audit-svc', { zone: 'svc', paths: ['audit/**'], evidence: ev('audit/log.ts') })] }),
  frag('lone', { nodes: [node('lone-svc', { zone: 'svc', paths: ['lone/**'], evidence: ev('lone/main.ts') })] }),
];
const ormCall = (orm, target, ops, file, line) => ({ orm, target, ops, file, line, lines: String(line) });
const ormExtracts = () => [
  {
    area: 'api', stacks: ['node-backend'], links: [], queues: [],
    tables: [
      { name: 'Order', table: 'orders', orm: 'prisma', fields: ['id Int pk'], file: 'db/schema.prisma', line: 1, lines: '1-4' },
      { name: 'Customer', table: 'customers', orm: 'prisma', fields: ['id Int pk'], file: 'db/schema.prisma', line: 6, lines: '6-9' },
    ],
    ormCalls: [
      ormCall('prisma', 'Order', 'R', 'api/orders.ts', 5),
      ormCall('prisma', 'Order', 'C', 'api/orders.ts', 9),
      ormCall('prisma', 'Customer', 'U', 'api/orders.ts', 14),
      ormCall('prisma', 'Ghost', 'R', 'api/orders.ts', 20),
      ormCall('prisma', 'Order', 'R', 'misc/loose.ts', 1),
    ],
  },
  {
    area: 'audit', stacks: ['node-backend'], links: [], queues: [],
    tables: [{ name: 'auditLog', table: 'audit_log', orm: 'drizzle', fields: ['id serial pk'], file: 'db/audit.ts', line: 1, lines: '1-3' }],
    ormCalls: [ormCall('drizzle', 'audit_log', 'C', 'audit/log.ts', 3)],
  },
];
const ormMerged = (frags = ormFrags(), extracts = ormExtracts()) => merge({ fragments: frags, extracts, meta: META });

test('m33 ormCalls become access rows (node of the file, entity by table or model name, ops unioned) and one sql edge to the entity\'s store, deduplicated with the explorer\'s edge; a target no entity models and a file no node owns are skipped with a reason', () => {
  const { model } = ormMerged();
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual((model.access ?? []).map(rowOf(model)), [
    'audit-svc audit_log C audit/log.ts:3',
    'orders-api customers U api/orders.ts:14',
    'orders-api orders CR api/orders.ts:5,api/orders.ts:9',
  ]);
  const sql = model.edges.filter((e) => e.type === 'sql');
  assert.deepEqual(sql.map((e) => `${e.from}>${e.to}`).sort(), ['audit-svc>orders-db', 'orders-api>orders-db'], 'one sql edge per node and store');
  const mine = sql.find((e) => e.id === 'api-reads-db');
  assert.equal(mine.desc, 'The explorer drew this.', 'the explorer\'s edge is kept as it is, not repeated');
  assert.deepEqual(mine.evidence, ev('api/orders.ts', '5'));
  const made = sql.find((e) => e.from === 'audit-svc');
  assert.deepEqual(made.evidence, [{ path: 'audit/log.ts', lines: '3' }], 'the call line is the evidence');
  assert.equal(made.foundBy, 'static');
  assert.equal(made.confidence, 'verified');
  const row = model.meta.sources.find((s) => s.type === 'derivation');
  const why = row.skipped.reasons.join('\n');
  assert.match(why, /Ghost.*api\/orders\.ts:20.*no entity/, why);
  assert.match(why, /misc\/loose\.ts:1.*no node owns/, why);
  // a second sql edge is drawn when the explorer drew none
  const bare = ormFrags();
  bare[0].edges = [];
  const m2 = ormMerged(bare).model;
  const two = m2.edges.filter((e) => e.type === 'sql' && e.from === 'orders-api');
  assert.equal(two.length, 1);
  assert.deepEqual(two[0].evidence, [{ path: 'api/orders.ts', lines: '5' }, { path: 'api/orders.ts', lines: '9' }, { path: 'api/orders.ts', lines: '14' }]);
  assert.equal(validate(m2).ok, true, JSON.stringify(validate(m2).findings));
});

test('m33b an import edge is typed by the node it reaches: sql to a store, queue to a queue, call to anything else, never link; an explorer-written link edge stays a link', () => {
  const repo = tmp();
  mkdirSync(join(repo, 'api'), { recursive: true });
  writeFileSync(
    join(repo, 'api', 'orders.ts'),
    "import { db } from '../db/client';\nimport { mailQueue } from '../queues/mail';\nimport { slug } from '../lib/util';\nexport const x = 1;\n",
  );
  const frags = [
    frag('api', {
      nodes: [node('orders-api', { zone: 'svc', paths: ['api/**'], evidence: ev('api/orders.ts') })],
      edges: [{ id: 'lib-see-api', from: 'lib-svc', to: 'orders-api', type: 'link', desc: 'Navigational.', evidence: ev('lib/util.ts', '1'), confidence: 'verified' }],
    }),
    frag('db', { nodes: [node('orders-db', { zone: 'data', kind: 'store', paths: ['db/**'], evidence: ev('db/client.ts') })] }),
    frag('queues', { nodes: [node('mail-queue', { zone: 'data', kind: 'queue', title: 'Mail queue', paths: ['queues/**'], evidence: ev('queues/mail.ts') })] }),
    frag('lib', { nodes: [node('lib-svc', { zone: 'svc', paths: ['lib/**'], evidence: ev('lib/util.ts') })] }),
  ];
  const imp = (to, other) => ({ kind: 'import', dir: 'out', from: 'api/orders.ts', to, other });
  const extracts = [{ area: 'api', stacks: ['node-backend'], queues: [], links: [imp('db/client.ts', 'db'), imp('queues/mail.ts', 'queues'), imp('lib/util.ts', 'lib')] }];
  const { model } = merge({ fragments: frags, extracts, repo, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const from = model.edges.filter((e) => e.from === 'orders-api').map((e) => `${e.type}>${e.to} ${e.evidence.map(locText).join(',')}`).sort();
  assert.deepEqual(from, ['call>lib-svc api/orders.ts:3', 'queue>mail-queue api/orders.ts:2', 'sql>orders-db api/orders.ts:1']);
  assert.equal(model.edges.find((e) => e.id === 'lib-see-api').type, 'link', 'the explorer\'s navigational link is not retyped');
  assert.deepEqual(model.edges.filter((e) => e.type === 'link').map((e) => e.id), ['lib-see-api'], 'no derived edge is a link');
  rmSync(repo, { recursive: true, force: true });
});
const locText = (e) => `${e.path}:${e.lines}`;

const queueFrags = (extra = {}) => [
  frag('prod', { nodes: [node('producer-svc', { zone: 'svc', paths: ['prod/**'], evidence: ev('prod/send.ts') })], ...extra.prod }),
  frag('work', { nodes: [node('worker-svc', { zone: 'svc', paths: ['work/**'], evidence: ev('work/mail.ts') })], ...extra.work }),
];
const queueExtracts = () => [
  {
    area: 'prod', stacks: ['node-backend'], links: [], tables: [],
    queues: [
      { name: 'mail', file: 'prod/q.ts', line: 1, producers: [{ file: 'prod/send.ts', line: 3 }], consumers: [] },
      { name: 'audit', file: 'prod/q.ts', line: 2, producers: [{ file: 'prod/send.ts', line: 4 }], consumers: [] },
    ],
  },
  {
    area: 'work', stacks: ['node-backend'], links: [], tables: [],
    queues: [
      { name: 'mail', producers: [], consumers: [{ handler: 'h', file: 'work/mail.ts', line: 2 }] },
      { name: 'reports', file: 'work/r.ts', line: 1, producers: [], consumers: [{ handler: 'r', file: 'work/r.ts', line: 5 }] },
    ],
  },
];
const unpaired = (model) => model.meta.sources.filter((s) => s.type === 'queue-unpaired').map((s) => `${s.queue} ${s.node} missing ${s.missing}`).sort();

test('m33c a queue node with a producer and no consumer, or the reverse, gets one queue-unpaired meta.sources row naming it; a paired queue and one the explorer drew the other side of get none; nothing is added to the model for it', () => {
  const { model } = merge({ fragments: queueFrags(), extracts: queueExtracts(), meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual(unpaired(model), ['audit audit-queue missing consumer', 'reports reports-queue missing producer']);
  for (const s of model.meta.sources.filter((x) => x.type === 'queue-unpaired')) assert.match(s.note, new RegExp(s.queue), s.note);
  assert.deepEqual(ids(model.nodes.filter((n) => n.kind === 'queue')), ['audit-queue', 'mail-queue', 'reports-queue'], 'no queue or edge is invented for the gap');
  assert.equal(model.edges.filter((e) => e.type === 'queue').length, 4, 'one edge per side seen in the code');
  // the explorer drew the consumer of audit (an edge from the queue node to the worker): that side is known
  const drawn = queueFrags({
    work: {
      nodes: [
        node('worker-svc', { zone: 'svc', paths: ['work/**'], evidence: ev('work/mail.ts') }),
        node('audit-queue', { zone: 'data', kind: 'queue', title: 'audit', paths: ['work/audit-queue.ts'], evidence: ev('work/audit-queue.ts', '1') }),
      ],
      edges: [{ id: 'audit-to-worker', from: 'audit-queue', to: 'worker-svc', type: 'queue', desc: 'Takes jobs.', evidence: ev('work/mail.ts', '9'), confidence: 'verified', async: true }],
    },
  });
  assert.deepEqual(unpaired(merge({ fragments: drawn, extracts: queueExtracts(), meta: META }).model), ['reports reports-queue missing producer']);
  // without extracts nothing is checked
  assert.deepEqual(unpaired(merge({ fragments: queueFrags(), meta: META }).model), []);
});

test('m33d the digest counts the nodes with no edge; two runs, and either input order, are byte-identical', () => {
  const a = ormMerged();
  assert.equal(a.digest.counts.nodesWithoutEdges, 1, 'lone-svc has no edge, the others have one');
  assert.equal(a.digest.counts.nodes, 4);
  const noEdges = (m) => m.nodes.filter((n) => !m.edges.some((e) => e.from === n.id || e.to === n.id)).length;
  assert.equal(a.digest.counts.nodesWithoutEdges, noEdges(a.model));
  const fwd = JSON.stringify([a.model, a.digest]);
  assert.equal(JSON.stringify([ormMerged().model, ormMerged().digest]), fwd, 'two runs are identical');
  const rev = ormMerged(ormFrags().reverse(), ormExtracts().map((x) => ({ ...x, ormCalls: x.ormCalls.slice().reverse() })).reverse());
  assert.equal(JSON.stringify([rev.model, rev.digest]), fwd, 'neither the fragment order nor the order of the call rows matters');
  const q1 = merge({ fragments: queueFrags(), extracts: queueExtracts(), meta: META });
  const q2 = merge({ fragments: queueFrags().reverse(), extracts: queueExtracts().reverse(), meta: META });
  assert.equal(JSON.stringify(q2.model), JSON.stringify(q1.model), 'the unpaired rows do not depend on the order either');
});

// ---------------------------------------------------------------------------------------------
// P13.11: flows by script. Beside the HTTP drafts: one draft per queue whose producer and consumer are known and no HTTP
// draft covers, one per scheduled entry (a cron or hook link), and a return step on each HTTP draft. The cap holds.

const flowExtracts = () => {
  const xs = crossExtracts();
  const api = xs.find((x) => x.area === 'api');
  const worker = xs.find((x) => x.area === 'worker');
  // a second queue, produced in a file the POST /orders handler does not own, so no HTTP draft covers it
  api.queues.push({ name: 'send_sms', producers: [{ file: 'api/jobs.py', line: 5 }], consumers: [] });
  worker.queues.push({ name: 'send_sms', producers: [], consumers: [{ handler: 'send_sms', file: 'worker/tasks.py', line: 20 }] });
  const sms = { kind: 'queue', from: 'api/jobs.py:5', to: 'worker/tasks.py:20', via: 'send_sms' };
  api.links.push({ ...sms, dir: 'out', other: 'worker' });
  worker.links.push({ ...sms, dir: 'in', other: 'api' });
  // a nightly schedule inside the worker, and a hook the API fires into the worker's handler
  worker.links.push({ kind: 'cron', dir: 'out', from: 'worker/beat.py:3', to: 'worker/tasks.py:8', other: 'worker', via: 'nightly receipts' });
  api.links.push({ kind: 'hook', dir: 'out', from: 'api/hooks.py:4', to: 'worker/tasks.py:8', other: 'worker', via: 'orders webhook' });
  return xs;
};
const flowed = (extra = {}) => merge({ fragments: crossFrags(), extracts: flowExtracts(), meta: META, ...extra });
const steps = (d) => d.steps.filter((s) => Array.isArray(s.m));

test('m34 a queue with a known producer and consumer that no HTTP draft covers gets its own flow: enqueue, handle, then the consumer\'s access rows; a queue an HTTP draft covers gets none', () => {
  const { digest, model } = flowed();
  const sms = digest.drafts.find((d) => /send_sms/.test(d.title));
  assert.ok(sms, JSON.stringify(digest.drafts.map((d) => d.title)));
  assert.deepEqual(sms.participants.map((p) => p.node), ['orders-api', 'mailer-worker', 'orders-db']);
  const s = steps(sms);
  assert.equal(s[0].k, 'queue');
  assert.deepEqual(s[0].m, ['orders-api', 'mailer-worker']);
  assert.deepEqual(s[0].r, ['api/jobs.py:5', 'worker/tasks.py:20']);
  assert.deepEqual(s[1].m, ['mailer-worker', 'mailer-worker'], 'the consumer handles the message');
  assert.deepEqual(s[1].r, ['worker/tasks.py:20']);
  assert.ok(s.slice(2).some((x) => x.k === 'sql' && x.m[0] === 'mailer-worker' && x.m[1] === 'orders-db'), 'the consumer\'s access rows follow');
  for (const x of s) assert.ok(x.r.length >= 1 && x.t && x.d, `step ${x.t} is complete`);
  // send_receipt is the hop of the POST /orders draft already: no flow of its own
  assert.equal(digest.drafts.filter((d) => /send_receipt/.test(d.title)).length, 0, JSON.stringify(digest.drafts.map((d) => d.title)));
  assert.ok(digest.drafts.find((d) => /POST \/orders/.test(d.title)).steps.some((x) => x.k === 'queue' && x.t === 'send_receipt'));
  const withDrafts = { ...model, sequences: digest.drafts };
  assert.equal(validate(withDrafts).ok, true, JSON.stringify(validate(withDrafts).findings));
});

test('m34b a cron or hook link becomes a pull flow from the schedule to its first data step; a lone call with no data step is no flow', () => {
  const { digest, model } = flowed();
  const cron = digest.drafts.find((d) => /nightly receipts/.test(d.title));
  assert.ok(cron, JSON.stringify(digest.drafts.map((d) => d.title)));
  assert.deepEqual(cron.participants.map((p) => p.node), ['mailer-worker', 'orders-db']);
  const c = steps(cron);
  assert.equal(c.length, 2, 'the schedule fires, then the first data step only');
  assert.deepEqual(c[0].m, ['mailer-worker', 'mailer-worker']);
  assert.equal(c[0].k, 'pull');
  assert.deepEqual(c[0].r, ['worker/beat.py:3', 'worker/tasks.py:8']);
  assert.equal(c[1].k, 'sql');
  assert.deepEqual(c[1].m, ['mailer-worker', 'orders-db']);
  const hook = digest.drafts.find((d) => /orders webhook/.test(d.title));
  assert.ok(hook, 'a hook link into another node is a flow too');
  assert.deepEqual(hook.participants.map((p) => p.node), ['orders-api', 'mailer-worker', 'orders-db']);
  assert.deepEqual(steps(hook)[0].m, ['orders-api', 'mailer-worker']);
  const withDrafts = { ...model, sequences: digest.drafts };
  assert.equal(validate(withDrafts).ok, true, JSON.stringify(validate(withDrafts).findings));
  // a schedule whose handler has no access row in its file has no data step: not a flow
  const bare = flowExtracts();
  for (const x of bare) x.links = x.links.map((l) => (l.kind === 'cron' ? { ...l, to: 'worker/other.py:2' } : l));
  const { digest: d2 } = merge({ fragments: crossFrags(), extracts: bare, meta: META });
  assert.equal(d2.drafts.filter((d) => /nightly receipts/.test(d.title)).length, 0);
  // and no unknown-link-kind row for either kind
  assert.ok(!(model.meta.sources ?? []).some((s) => /unknown link kind/.test(JSON.stringify(s))), 'cron and hook are known link kinds');
});

test('m34c every HTTP draft ends with a return step from the route\'s handler back to the caller, citing the handler line and carrying ret', () => {
  const { digest } = flowed();
  const http = digest.drafts.find((d) => /POST \/orders/.test(d.title));
  const last = steps(http).at(-1);
  assert.deepEqual(last.m, ['orders-api', 'web-app']);
  assert.equal(last.k, 'api');
  assert.ok(typeof last.ret === 'string' && last.ret !== '');
  assert.deepEqual(last.r, ['api/main.py:20']);
  assert.equal(steps(http).filter((s) => s.ret !== undefined).length, 1, 'one return step');
  // queue and pull flows are not HTTP drafts: they carry no return step
  for (const d of digest.drafts.filter((x) => !/POST|GET|PUT|DELETE|PATCH/.test(x.title))) assert.equal(steps(d).filter((s) => s.ret !== undefined).length, 0, d.title);
});

test('m34d the drafts stay at the cap of 12, the digest stays under its cap, and two runs and either input order are byte-identical', async () => {
  const { draftSequences, buildDigest, digestText, DIGEST_CAP } = await import('../scripts/merge.mjs');
  const nodes = [node('client', { zone: 'z' }), node('server', { zone: 'z', kind: 'service' }), node('store', { zone: 'z', kind: 'store' })];
  const flows = Array.from({ length: 15 }, (_, i) => ({
    kind: 'http', from: 'client', to: 'server', a: { path: 'x/c.js', lines: String(i + 1) }, b: { path: 'x/s.js', lines: String(i + 1) }, via: `GET /r${pad(i, 2)}`,
  }));
  for (const q of ['alpha', 'beta', 'gamma']) flows.push({ kind: 'queue', from: 'server', to: 'store', a: { path: 'x/other.js', lines: '3' }, b: { path: 'x/q.js', lines: '4' }, via: q });
  const entities = [{ id: 'e1', store: 'store', name: 'things', kind: 'table', fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared' }] }];
  const access = [{ node: 'server', entity: 'e1', ops: 'R', evidence: ev('x/s.js', '9') }, { node: 'store', entity: 'e1', ops: 'R', evidence: ev('x/q.js', '4') }];
  const model = { meta: META, zones: [{ id: 'z', kind: 'service', label: 'z' }], nodes, edges: [], entities, access };
  const drafts = draftSequences({ flows, model });
  assert.equal(flowed().digest.drafts.length, 4, 'POST /orders, the sms queue, the cron and the hook: the drafts the extracts earn');
  assert.equal(drafts.length, 12, 'capped at MAX_DRAFTS, never more than the 12 of before');
  assert.deepEqual(drafts.map((d) => d.id), drafts.map((d) => d.id).slice().sort(), 'the order stays by id');
  const d = buildDigest(model, { drafts });
  assert.ok(digestText(d).length <= DIGEST_CAP, `${digestText(d).length} > ${DIGEST_CAP}`);
  assert.deepEqual(draftSequences({ flows: flows.slice().reverse(), model }), drafts, 'the input order does not matter');
  assert.equal(JSON.stringify(flowed().digest), JSON.stringify(flowed().digest), 'two runs are identical');
  const rev = merge({ fragments: crossFrags().reverse(), extracts: flowExtracts().reverse(), meta: META });
  assert.equal(JSON.stringify(rev.digest), JSON.stringify(flowed().digest), 'either input order gives the same digest');
});

// ---- nodes and edges made from the container, pipeline, IaC and data platform extracts (no agent judgement needed)
// The slices are the real prescan output of the fixture repositories under tests/fixtures/repos.
const REPOS = fileURLToPath(new URL('./fixtures/repos/', import.meta.url));
const platformSlices = async (repo) => {
  const { prescan, areaExtracts } = await import('../scripts/prescan.mjs');
  return areaExtracts(await prescan(join(REPOS, repo))).map((x) => x.slice);
};
const platformModel = async (repo, extra = {}) => {
  const out = merge({ fragments: [], extracts: await platformSlices(repo), meta: META, ...extra });
  assert.equal(validate(out.model).ok, true, JSON.stringify(validate(out.model).findings));
  return out;
};
const edgeBetween = (model, from, to, type) => model.edges.find((e) => e.from === from && e.to === to && e.type === type);
const cited = (el) => el.evidence.every((e) => typeof e.path === 'string' && /^\d+(-\d+)?$/.test(e.lines)) && el.evidence.length > 0;

test('m35 compose services become nodes with paths and evidence, and depends_on becomes a depends edge; a database image is a store in the data zone', async () => {
  const { model } = await platformModel('containers');
  const by = Object.fromEntries(model.nodes.map((n) => [n.id, n]));
  assert.deepEqual(Object.keys(by).sort(), ['api', 'db', 'web']);
  assert.equal(by.web.kind, 'service');
  assert.deepEqual(by.web.paths, ['web/**']);
  assert.deepEqual(by.api.paths, ['api/**']);
  assert.deepEqual(by.api.evidence.map((e) => e.path).sort(), ['api/Dockerfile', 'docker-compose.yml'], 'the compose block and the Dockerfile it builds');
  assert.equal(by.db.kind, 'store');
  assert.equal(model.zones.find((z) => z.id === by.db.zone).kind, 'data');
  for (const n of model.nodes) assert.ok(cited(n), `${n.id} cites evidence`);
  const toApi = edgeBetween(model, 'web', 'api', 'depends');
  const toDb = edgeBetween(model, 'api', 'db', 'depends');
  assert.ok(toApi && toDb, JSON.stringify(model.edges.map((e) => `${e.from}>${e.to}:${e.type}`)));
  assert.equal(model.edges.length, 2);
  for (const e of [toApi, toDb]) {
    assert.equal(e.confidence, 'verified');
    assert.equal(e.foundBy, 'static');
    assert.equal(e.label, 'depends_on');
    assert.ok(cited(e) && e.evidence[0].path === 'docker-compose.yml');
    assert.match(e.desc, /start order|depends_on/i);
  }
});

// BUG-168-n05: a compose service is matched to the app node it runs, not made again beside it
const runsSlices = (compose = ['api']) => [{
  area: 'root',
  images: [{ base: 'node:22-alpine', stages: 1, ports: [], command: 'node src/api/server.ts', entrypoint: 'src/api/server.ts', file: 'Dockerfile', line: 2, lines: '2-10' }],
  services: compose.map((name, i) => ({
    name, build: { context: '.', dockerfile: 'Dockerfile' }, ports: [], volumes: [], dependsOn: [], envKeys: [], file: 'docker-compose.yml', line: 3 + i * 5, lines: `${3 + i * 5}-${6 + i * 5}`,
  })),
}];
const runsFrag = (extra = {}) => frag('root', { coverage: ['*'], nodes: [node('api-server', { kind: 'app', paths: ['src/api/**'], evidence: ev('src/api/server.ts', '1-20'), ...extra })] });

test('m35d a compose service built from a Dockerfile that runs an explorer\'s app entry point makes no second node', () => {
  const { model } = merge({ fragments: [runsFrag()], extracts: runsSlices(), meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual(model.nodes.map((n) => n.id), ['api-server'], `one node for the API: ${JSON.stringify(model.nodes.map((n) => n.id))}`);
  // the entry point may be cited rather than covered by the paths
  const cites = merge({ fragments: [runsFrag({ paths: ['src/api/handlers/**'] })], extracts: runsSlices(), meta: META }).model;
  assert.deepEqual(cites.nodes.map((n) => n.id), ['api-server'], 'cited entry point');
  // a Dockerfile two services build may be run with either command: no match is guessed from it
  const two = merge({ fragments: [runsFrag()], extracts: runsSlices(['api', 'worker']), meta: META }).model;
  assert.deepEqual(two.nodes.map((n) => n.id).sort(), ['api', 'api-server', 'worker']);
  // an app node that does not run the entry point is left alone, and the service is made
  const other = merge({ fragments: [runsFrag({ paths: ['src/web/**'], evidence: ev('src/web/main.ts', '1') })], extracts: runsSlices(), meta: META }).model;
  assert.deepEqual(other.nodes.map((n) => n.id).sort(), ['api', 'api-server']);
});

// BUG-170-n05: the extract's job is matched to the explorer's job node whose evidence range covers it
const jobSlices = (id = 'check', lines = '13-34') => [{
  area: 'root',
  pipelines: [{ kind: 'github-actions', name: 'ci', triggers: ['push'], file: '.github/workflows/ci.yml', line: 1, lines: '1-40' }],
  jobs: [{ id, pipeline: '.github/workflows/ci.yml', needs: [], file: '.github/workflows/ci.yml', line: Number(lines.split('-')[0]), lines }],
}];
const jobFrag = (...ids) => frag('root', {
  coverage: ['*'],
  nodes: ids.map(([id, lines]) => node(id, { kind: 'job', level: 3, paths: [], evidence: ev('.github/workflows/ci.yml', lines) })),
});

test('m35e an explorer job node citing a range that covers the extract\'s job takes it and no second job node is made', () => {
  const jobIds = (model) => model.nodes.filter((n) => n.kind === 'job').map((n) => n.id);
  const { model } = merge({ fragments: [jobFrag(['ci-check', '4-34'])], extracts: jobSlices(), meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual(jobIds(model), ['ci-check'], `one job node: ${JSON.stringify(jobIds(model))}`);
  // a range that stops short of the job's block does not cover it: the job is made
  const short = merge({ fragments: [jobFrag(['ci-check', '4-20'])], extracts: jobSlices(), meta: META }).model;
  assert.equal(jobIds(short).length, 2, `a short range is not a match: ${JSON.stringify(jobIds(short))}`);
  // two job nodes hold the block: the range does not say which, so none is chosen
  const two = merge({ fragments: [jobFrag(['ci-check', '4-34'], ['ci-lint', '1-40'])], extracts: jobSlices(), meta: META }).model;
  assert.equal(jobIds(two).length, 3, `ambiguous holders are left alone: ${JSON.stringify(jobIds(two))}`);
});

// BUG-173-n05: a pipeline node that would hold nothing is not made
test('m35g a workflow whose jobs all match explorer job nodes leaves no pipeline node without an edge', () => {
  const file = '.github/workflows/ci.yml';
  const slices = [{
    area: 'root',
    pipelines: [{ kind: 'github-actions', name: 'bookshop', triggers: ['push'], file, line: 1, lines: '1-41' }],
    jobs: [
      { id: 'check', pipeline: file, needs: [], file, line: 13, lines: '13-34' },
      { id: 'image', pipeline: file, needs: ['check'], file, line: 36, lines: '36-41' },
    ],
  }];
  const { model } = merge({ fragments: [jobFrag(['ci-check', '4-34'], ['ci-image', '36-41'])], extracts: slices, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual(model.nodes.filter((n) => n.kind === 'pipeline').map((n) => n.id), [], 'no pipeline node holding nothing');
  assert.deepEqual(model.nodes.filter((n) => n.kind === 'job').map((n) => n.id).sort(), ['ci-check', 'ci-image']);
  const linked = new Set(model.edges.flatMap((e) => [e.from, e.to]));
  assert.deepEqual(model.nodes.filter((n) => n.kind === 'pipeline' && !linked.has(n.id)), [], 'no pipeline node without an edge');
  // one job the explorer did not draw: the pipeline node is made and holds it
  const part = merge({ fragments: [jobFrag(['ci-check', '4-34'])], extracts: slices, meta: META }).model;
  const pipe = part.nodes.find((n) => n.kind === 'pipeline');
  assert.ok(pipe, 'pipeline node made when a job is made under it');
  assert.equal(part.nodes.filter((n) => n.kind === 'job').length, 2);
});

test('m35f one wide explorer job range holding two extract jobs is no match for either: both jobs are made and linked', () => {
  const file = '.github/workflows/ci.yml';
  const slices = [{
    area: 'root',
    pipelines: [{ kind: 'github-actions', name: 'ci', triggers: ['push'], file, line: 1, lines: '1-70' }],
    jobs: [
      { id: 'build', pipeline: file, needs: [], file, line: 13, lines: '13-34' },
      { id: 'test', pipeline: file, needs: ['build'], file, line: 36, lines: '36-60' },
    ],
  }];
  const { model } = merge({ fragments: [jobFrag(['ci-all', '4-60'])], extracts: slices, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const ids = model.nodes.filter((n) => n.kind === 'job').map((n) => n.id);
  assert.equal(ids.length, 3, `ci-all and one node per job: ${JSON.stringify(ids)}`);
  const [build, test2] = ['build', 'test'].map((t) => model.nodes.find((n) => n.kind === 'job' && n.id !== 'ci-all' && n.title === t));
  assert.ok(build && test2, 'a node for each job');
  assert.ok(model.edges.some((e) => e.from === test2.id && e.to === build.id && e.type === 'depends'), 'the needs link between the two jobs is kept');
});

test('m35b dbt models and sources become nodes and ref() and source() lineage becomes lineage edges from the upstream to the model, cited at the call', async () => {
  const { model } = await platformModel('data-platform');
  const slices = await platformSlices('data-platform');
  const models = slices.flatMap((s) => s.dbtModels ?? []);
  const sources = slices.flatMap((s) => s.dbtSources ?? []);
  const lineage = slices.flatMap((s) => s.lineage ?? []);
  assert.equal(models.length, 4);
  const idOf = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  for (const m of models) {
    const n = model.nodes.find((x) => x.id === idOf(m.name));
    assert.ok(n, `node for model ${m.name}`);
    assert.equal(n.kind, 'model');
    assert.deepEqual(n.paths, [m.file]);
    assert.ok(n.evidence.some((e) => e.path === m.file), 'cites the model file');
    assert.match(n.role, new RegExp(m.materialization));
  }
  for (const s of sources) assert.ok(model.nodes.find((x) => x.id === idOf(s.address) && x.kind === 'source'), `node for source ${s.address}`);
  const lineageEdges = model.edges.filter((e) => e.type === 'lineage');
  assert.equal(lineageEdges.length, lineage.length, 'one edge per upstream and model pair');
  for (const l of lineage) {
    const e = edgeBetween(model, idOf(l.from), idOf(l.to), 'lineage');
    assert.ok(e, `${l.from} > ${l.to}`);
    assert.equal(e.confidence, 'verified');
    assert.equal(e.label, l.via);
    assert.ok(e.evidence.some((x) => x.path === l.file && x.lines === String(l.line)), 'cites the line of the call');
  }
  assert.ok(edgeBetween(model, 'orders-enriched', 'customer-summary', 'lineage'));
});

test('m35c pipeline jobs, artefact pass-on and IaC references become nodes and edges: needs is depends, a pass is artifact from the producer, a reference is depends from the referrer', async () => {
  const pipes = (await platformModel('pipelines')).model;
  const job = (id) => pipes.nodes.find((n) => n.id === `release-fleet-web-${id}`);
  assert.ok(pipes.nodes.find((n) => n.kind === 'pipeline' && n.paths.includes('.github/workflows/release.yml')));
  for (const id of ['build', 'test', 'deploy']) assert.equal(job(id)?.kind, 'job', id);
  assert.equal(pipes.zones.find((z) => z.id === job('build').zone).kind, 'delivery');
  assert.ok(edgeBetween(pipes, 'release-fleet-web-test', 'release-fleet-web-build', 'depends'), 'needs: build');
  assert.ok(edgeBetween(pipes, 'release-fleet-web-deploy', 'release-fleet-web-test', 'depends'));
  const pass = edgeBetween(pipes, 'release-fleet-web-build', 'release-fleet-web-test', 'artifact');
  assert.ok(pass && pass.label === 'dist' && pass.evidence.length >= 2 && cited(pass), 'the artefact the build uploads and the test downloads');
  for (const n of pipes.nodes) assert.ok(cited(n), n.id);
  for (const e of pipes.edges) assert.ok(cited(e) && e.confidence === 'verified' && e.foundBy === 'static', e.id);

  const iac = (await platformModel('iac')).model;
  assert.ok(iac.nodes.find((n) => n.id === 'aws-instance-web' && n.kind === 'resource'));
  assert.ok(iac.nodes.find((n) => n.id === 'module-database' && n.kind === 'module' && n.paths.includes('terraform/modules/database/**')));
  assert.equal(iac.zones.find((z) => z.id === iac.nodes.find((n) => n.id === 'aws-vpc-main').zone).kind, 'platform');
  const ref = edgeBetween(iac, 'aws-instance-web', 'aws-subnet-app', 'depends');
  assert.ok(ref && ref.evidence[0].path === 'terraform/main.tf' && ref.evidence[0].lines === '31', JSON.stringify(ref));
  const module = edgeBetween(iac, 'aws-instance-web', 'module-database', 'depends');
  assert.ok(module && module.evidence.length === 2, 'an attribute reference and a depends_on, both cited');
  assert.ok(edgeBetween(iac, 'module-cache', 'module-database', 'depends'));
  for (const e of iac.edges) assert.ok(cited(e), e.id);
});

test('m35d the derived nodes and edges are deterministic in any slice order, an explorer node of the same service is reused, not repeated, and a model with no platform extract gains none', async () => {
  for (const repo of ['containers', 'pipelines', 'iac', 'data-platform']) {
    const slices = await platformSlices(repo);
    const one = merge({ fragments: [], extracts: slices, meta: META }).model;
    const two = merge({ fragments: [], extracts: slices.slice().reverse(), meta: META }).model;
    assert.equal(JSON.stringify(one), JSON.stringify(two), `${repo}: slice order does not matter`);
    assert.equal(JSON.stringify(one), JSON.stringify(merge({ fragments: [], extracts: slices, meta: META }).model), `${repo}: two runs`);
    assert.ok(one.nodes.length > 0 && one.edges.length > 0, repo);
  }
  const mine = node('api', { zone: 'svc', kind: 'service', title: 'API', paths: ['api/**'], evidence: ev('docker-compose.yml', '14-26') });
  const { model } = merge({ fragments: [frag('misc', { nodes: [mine] })], extracts: await platformSlices('containers'), meta: META });
  assert.deepEqual(model.nodes.map((n) => n.id).sort(), ['api', 'db', 'web'], 'no api-2 beside the explorer\'s node');
  assert.equal(model.nodes.find((n) => n.id === 'api').title, 'API', 'the explorer\'s node is untouched');
  assert.ok(edgeBetween(model, 'web', 'api', 'depends') && edgeBetween(model, 'api', 'db', 'depends'));
  // no platform extract: nothing derived
  const plain = merge({ fragments: [frag('misc', { nodes: [mine] })], extracts: [{ area: 'misc', title: 'misc', globs: ['*'], stacks: [], files: 1, routes: [], tables: [] }], meta: META }).model;
  assert.deepEqual(plain.nodes.map((n) => n.id), ['api']);
  assert.deepEqual(plain.edges, []);
});

test('m36 the contract reference names every meta.sources row type merge.mjs writes and the three kinds of draft it derives', () => {
  const code = readFileSync(CLI, 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  const written = [...new Set([...code.matchAll(/\btype: '([a-z]+(?:-[a-z]+)*)'/g)].map((m) => m[1]))].sort();
  assert.ok(written.length >= 8 && written.includes('derivation') && written.includes('queue-unpaired'), `row types read from merge.mjs: ${written}`);
  const ref = readFileSync(new URL('../skills/architecture-map/references/model-schema.md', import.meta.url), 'utf8');
  const sourcesRow = ref.split('\n').find((l) => l.startsWith('| `sources`')) ?? '';
  assert.ok(sourcesRow, 'the sources entry of the meta table');
  const token = (t) => new RegExp(`(?<![A-Za-z0-9_-])${t}(?![A-Za-z0-9_-])`);
  assert.deepEqual(written.filter((t) => !token(t).test(sourcesRow)), [], 'row types merge writes that the sources entry does not name');
  // the drafts description names all three kinds: an HTTP entry point, a queue and a pull (cron or hook) entry
  const drafts = ref.split(/\n\s*\n/).find((p) => /`drafts`/.test(p)) ?? '';
  assert.ok(drafts, 'the paragraph describing drafts');
  for (const word of ['HTTP', 'draft-queue-', 'draft-pull-']) assert.ok(drafts.includes(word), `drafts paragraph names ${word}`);
});

// BF3.2: an access row names its entity by id or by table name (schema prefix and case dropped), the way relations and
// foreign keys do, and is checked once the entities are final, those declared by extracts included.

const tableFrag = (access) => ({
  web: frag('web', {
    nodes: [node('web-app', { zone: 'z', kind: 'app' }), node('web-db', { zone: 'z', kind: 'store', paths: ['web/db/**'] })],
    entities: [{ id: 'e-ord', store: 'web-db', name: 'orders', kind: 'table', fields: [{ name: 'id', type: 'int', pk: true, provenance: 'declared' }] }],
    access,
  }),
});

test('m38 an access row naming its entity by table name resolves to that entity, is rewritten to its id and kept; one that resolves to nothing is still dropped', () => {
  const row = (entity, ops, lines) => ({ node: 'web-app', entity, ops, evidence: ev('x/web.js', lines) });
  const { model } = merge({
    fragments: Object.values(tableFrag([row('orders', 'R', '3-4'), row('public.Orders', 'U', '5-6'), row('e-ord', 'C', '7-8'), row('nowhere', 'R', '9-10')])),
    meta: META,
  });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  assert.deepEqual(model.access.map((a) => `${a.node}>${a.entity}:${a.ops}`), ['web-app>e-ord:CRU'], 'one row on the entity id, ops and evidence merged');
  assert.deepEqual(model.access[0].evidence.map((x) => x.lines).sort(), ['3-4', '5-6', '7-8']);
  const rows = model.meta.sources.filter((s) => s.type === 'dropped-ref').map((s) => `${s.area}:${s.id}:${s.target}`);
  assert.deepEqual(rows, ['web:access:web-app/nowhere:nowhere'], 'only the row that resolves to nothing is dropped');
});

test('m38b an access row naming an entity that only an extract declares is kept once the entities are final', () => {
  const frags = crossFrags().map((f) => (f.area === 'api'
    ? { ...f, access: [{ node: 'orders-api', entity: 'widgets', ops: 'R', evidence: ev('api/main.py', '40') }] }
    : f));
  const extracts = crossExtracts().map((s) => (s.area === 'api'
    ? { ...s, tables: [...s.tables, { name: 'Widget', table: 'widgets', orm: 'sqlalchemy', fields: ['id int pk'], file: 'api/models.py', line: 30 }] }
    : s));
  const { model } = merge({ fragments: frags, extracts, repo: join(CROSS, 'repo'), meta: META });
  const widget = model.entities.find((e) => e.name === 'widgets' || e.name === 'Widget');
  assert.ok(widget, `the extract's entity: ${ids(model.entities)}`);
  const kept = model.access.filter((a) => a.node === 'orders-api' && a.entity === widget.id);
  assert.equal(kept.length, 1, JSON.stringify(model.access));
  assert.equal(model.meta.sources.some((s) => s.type === 'dropped-ref' && /widgets/.test(String(s.id))), false);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
});

// BF3.3 (BUG-8): an edge written to or from an area resolves to the node of that area that owns the file its evidence
// cites, not only to the node a path inside the cited lines names. Follow-up to BUG-5-6o1 (m31).

/** A repo with tools/a.py (hub's file), tools/b.py (line 3 writes data/x.json, line 5 names tools/a.py) and web/app.js. */
function toolsRepo() {
  const dir = tmp();
  mkdirSync(join(dir, 'tools'), { recursive: true });
  mkdirSync(join(dir, 'web'), { recursive: true });
  writeFileSync(join(dir, 'tools', 'a.py'), numbered(6));
  writeFileSync(join(dir, 'tools', 'b.py'), ['import os', '', 'write("data/x.json")', '', 'import tools.a  # tools/a.py', ''].join('\n'));
  writeFileSync(join(dir, 'web', 'app.js'), numbered(6));
  assert.equal(git(dir, 'init', '-q').status, 0);
  assert.equal(git(dir, 'add', '-A').status, 0);
  assert.equal(git(dir, 'commit', '-q', '-m', 'init').status, 0);
  return { dir, sha: git(dir, 'rev-parse', 'HEAD').stdout.trim() };
}
const toolsFrags = (edges) => [
  frag('web', { nodes: [node('web-app', { zone: 'z', kind: 'app', paths: ['web/**'], evidence: ev('web/app.js', '1-2') })], edges }),
  frag('tools', {
    nodes: [
      node('tools-a', { zone: 'z', paths: ['tools/a.py'], evidence: ev('tools/a.py', '1-2') }),
      node('tools-b', { zone: 'z', paths: ['tools/b.py'], evidence: ev('tools/b.py', '1-2') }),
    ],
  }),
];

test('m39 an edge from area:<id> whose evidence is a file of that area names only a file outside it: edge.from is the node that owns the cited file, not the hub', () => {
  const { dir, sha } = toolsRepo();
  const edges = [
    { id: 'tools-writes', from: 'area:tools', to: 'web-app', type: 'call', desc: 'writes data/x.json', evidence: ev('tools/b.py', '3'), confidence: 'verified' },
    { id: 'tools-elsewhere', from: 'area:tools', to: 'web-app', type: 'call', desc: 'cites a file no node of tools owns', evidence: ev('web/app.js', '1-2'), confidence: 'verified' },
  ];
  const { model } = merge({ fragments: toolsFrags(edges), repo: dir, meta: { ...META, commit: sha } });
  const edge = (id) => model.edges.find((x) => x.id === id);
  assert.equal(edge('tools-writes').from, 'tools-b', 'the owner of the cited tools/b.py');
  assert.deepEqual(edge('tools-writes').evidence, ev('tools/b.py', '3'), 'the evidence stays');
  assert.equal(edge('tools-elsewhere').from, 'tools-a', 'a cited file no node of the area owns adds no candidate: the hub');
  assert.equal(validate(model, { repo: dir }).ok, true, JSON.stringify(validate(model, { repo: dir }).findings));
  const flipped = merge({ fragments: toolsFrags(edges).reverse(), repo: dir, meta: { ...META, commit: sha } }).model;
  assert.deepEqual(flipped.edges, model.edges, 'fragment order does not change the edges');
});

test('m39b the cited file wins over a path the cited line names; the line paths still decide when the cited file belongs to no node of the area', () => {
  const { dir, sha } = toolsRepo();
  const edges = [
    { id: 'b-names-a', from: 'area:tools', to: 'web-app', type: 'call', desc: 'x', evidence: ev('tools/b.py', '5'), confidence: 'verified' },
    { id: 'web-names-b', from: 'area:tools', to: 'web-app', type: 'call', desc: 'x', evidence: ev('web/app.js', '1-2'), confidence: 'verified' },
  ];
  const frags = toolsFrags(edges);
  const { model } = merge({ fragments: frags, repo: dir, meta: { ...META, commit: sha } });
  assert.equal(model.edges.find((x) => x.id === 'b-names-a').from, 'tools-b', 'line 5 names tools/a.py but the edge is cited from tools/b.py');
  writeFileSync(join(dir, 'web', 'app.js'), 'call("tools/b.py")\n');
  assert.equal(git(dir, 'commit', '-qam', 'web names b').status, 0);
  const sha2 = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  const again = merge({ fragments: toolsFrags(edges), repo: dir, meta: { ...META, commit: sha2 } }).model;
  assert.equal(again.edges.find((x) => x.id === 'web-names-b').from, 'tools-b', 'the line token still decides when the cited file is outside the area');
});

test('m39c the caller\'s own area adds no candidate to the to end: an edge to area:<id> whose evidence is in the caller\'s area keeps the hub unless the lines name a file (a cite inside the target area: m42)', () => {
  const { dir, sha } = toolsRepo();
  const edges = [{ id: 'web-to-tools', from: 'web-app', to: 'area:tools', type: 'call', desc: 'x', evidence: ev('web/app.js', '1-2'), confidence: 'verified' }];
  const { model } = merge({ fragments: toolsFrags(edges), repo: dir, meta: { ...META, commit: sha } });
  assert.equal(model.edges.find((x) => x.id === 'web-to-tools').to, 'tools-a', 'the evidence is the caller\'s code, not the target\'s: the hub');
});

// BF3.4 (BUG-9): a synth step missing a trivially-fillable field is completed, not dropped.
test('m40 an end fragment without t, a message without d or r and a note without tone are kept with the field filled, in one normalisation row per sequence; a step that matches no shape is still dropped', () => {
  const synth = synthWith([seqOf('fill-gaps', [
    goodStep('A'), { frag: 'opt', t: 'c' }, goodStep('B'), { frag: 'end' }, goodStep('C'),
  ])]);
  const { model } = merge({ fragments: buildFrags(), synth, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const steps = model.sequences.find((s) => s.id === 'fill-gaps').steps;
  assert.equal(steps.length, 5, 'all five steps kept');
  assert.deepEqual(steps[3], { frag: 'end', t: '' });
  assert.deepEqual(model.meta.sources.filter((r) => r.type === 'dropped-step'), []);
  const norm = model.meta.sources.filter((r) => r.area === 'synthesizer' && r.type === 'normalisation');
  assert.equal(norm.length, 1, JSON.stringify(norm));
  assert.equal(norm[0].sequence, 'fill-gaps');
  assert.equal(norm[0].fixed, 1);

  // message without d / r, note without tone: filled; one row for the sequence, counting each step
  const more = synthWith([seqOf('fill-more', [
    { m: ['ui', 'svc'], k: 'api', t: 'A' }, { m: ['svc', 'ui'], k: 'api', t: 'B', d: 'x' },
    { note: ['ui'], t: 'n' }, { frag: 'alt', t: 'c' }, { frag: 'end' }, { frag: 'end', t: 'kept' },
  ])]);
  const r2 = merge({ fragments: buildFrags(), synth: more, meta: META });
  assert.equal(validate(r2.model).ok, true, JSON.stringify(validate(r2.model).findings));
  const s2 = r2.model.sequences.find((s) => s.id === 'fill-more').steps;
  assert.equal(s2.length, 6);
  assert.deepEqual([s2[0].d, s2[0].r], ['', []]);
  assert.deepEqual([s2[1].d, s2[1].r], ['x', []]);
  assert.equal(s2[2].tone, 'info');
  assert.equal(s2[5].t, 'kept', 'an end that has t keeps it');
  const n2 = r2.model.meta.sources.filter((r) => r.area === 'synthesizer' && r.type === 'normalisation');
  assert.equal(n2.length, 1);
  assert.equal(n2[0].fixed, 5);

  // a clean synth gets no row; a step that is still ambiguous is dropped
  const clean = merge({ fragments: buildFrags(), synth: synthWith([seqOf('clean', [goodStep('A'), goodStep('B')])]), meta: META });
  assert.deepEqual(clean.model.meta.sources.filter((r) => r.area === 'synthesizer'), []);
  const bad = merge({ fragments: buildFrags(), synth: synthWith([seqOf('bad', [goodStep('A'), goodStep('B'), { t: 'x' }, { frag: 'end', t: 3 }])]), meta: META });
  assert.deepEqual(bad.model.meta.sources.filter((r) => r.type === 'dropped-step').map((r) => r.index), [2, 3]);
});

// ---------------------------------------------------------------------------------------------
// BUG-12: update with --changed carried a node of an affected area only on its evidence. A node whose evidence file
// changed, or one its explorer did not re-report because it never reads those files one by one (an images folder), was
// removed even when nothing under its paths changed. A node whose paths globs no changed file matches is now carried
// unchanged when the fragment leaves it out, with one carried-unconfirmed row saying no explorer re-confirmed it. A node
// the fragment re-emits takes the fragment's version when its evidence changed; edges and entities keep the evidence rule.
const imgPrev = () => merge({
  fragments: [
    frag('web', { nodes: [node('web-app', { zone: 'z', kind: 'app', paths: ['web/**'], evidence: ev('web/app.js') })] }),
    frag('site', {
      nodes: [
        node('site-app', { zone: 'z', kind: 'app', paths: ['site/src/**'], title: 'Site', evidence: ev('site/src/app.js', '1-20') }),
        node('site-images', { zone: 'z', kind: 'store', level: 3, paths: ['site/images/**'], title: 'Images', evidence: ev('site/src/gallery.js', '3-4') }),
        node('site-legacy', { zone: 'z', level: 3, paths: ['site/legacy/**'], evidence: ev('site/legacy/old.js', '1-3') }),
        node('site-cfg', { zone: 'z', level: 3, paths: ['site/cfg/**'], evidence: ev('site/cfg/app.json', '1-2') }),
      ],
      edges: [
        { id: 'app-reads-images', from: 'site-app', to: 'site-images', type: 'call', desc: 'lists images', evidence: ev('site/src/gallery.js', '3-4'), confidence: 'verified' },
      ],
    }),
  ],
  synth: {
    views: [{ id: 'site-view', title: 'Site', nodes: ['site-app', 'site-images'] }],
    sequences: [{
      id: 'show-gallery', title: 'Show gallery', summary: 'a gallery read',
      participants: [{ id: 'app', label: 'App', node: 'site-app' }, { id: 'img', label: 'Images', node: 'site-images' }],
      steps: [
        { m: ['app', 'img'], k: 'api', t: 'list', d: 'lists images', r: ['site/src/gallery.js:3'] },
        { m: ['img', 'app'], k: 'api', t: 'files', d: 'the files', r: ['site/src/gallery.js:4'] },
      ],
    }],
    notes: [], conflicts: [],
  },
  meta: META,
}).model;
// the re-explored site area: the app re-described; images, legacy and cfg left out
const imgFrag = (extra = []) => frag('site', {
  nodes: [node('site-app', { zone: 'z', kind: 'app', paths: ['site/src/**'], title: 'Site v2', evidence: ev('site/src/app.js', '1-22') }), ...extra],
});
// gallery.js (the images node's only evidence) and app.js changed, and a file under the legacy node's paths
const IMG_CHANGED = ['site/src/app.js', 'site/src/gallery.js', 'site/legacy/old.js'];
const unconfirmed = (m) => m.meta.sources.filter((s) => s.type === 'carried-unconfirmed');

test('m41 update with --changed: a node whose paths no changed file matches is carried unchanged when the fragment leaves it out, even though its evidence file changed, with one carried-unconfirmed row and no dropped row', () => {
  const first = imgPrev();
  assert.equal(validate(first).ok, true, JSON.stringify(validate(first).findings));
  const { model } = merge({ fragments: [imgFrag()], previous: first, areas: ['site'], changed: IMG_CHANGED, meta: { commit: 'c2' } });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const n = (m, id) => m.nodes.find((x) => x.id === id);
  assert.ok(n(model, 'site-images'), `the images node is carried: ${json(ids(model.nodes))}`);
  assert.equal(json(n(model, 'site-images')), json(n(first, 'site-images')), 'carried byte-identical');
  assert.deepEqual(unconfirmed(model).map((s) => [s.area, s.id]), [['site', 'site-images']], `one carried-unconfirmed row: ${json(model.meta.sources)}`);
  assert.equal(typeof unconfirmed(model)[0].note, 'string');
  assert.match(unconfirmed(model)[0].note, /re-confirm/);
  assert.equal(model.meta.sources.some((s) => s.id === 'site-images' && /dropped/.test(s.type)), false, `no dropped row for it: ${json(model.meta.sources)}`);
  // a node whose paths a changed file matches is still removed when the fragment leaves it out
  assert.equal(n(model, 'site-legacy'), undefined);
  assert.ok(model.meta.sources.some((s) => s.id === 'site-legacy' && /dropped/.test(s.type)), json(model.meta.sources));
  // the re-emitted app takes the fragment's version
  assert.equal(n(model, 'site-app').title, 'Site v2');
  assert.equal(json(merge({ fragments: [imgFrag()], previous: first, areas: ['site'], changed: [...IMG_CHANGED].reverse(), meta: { commit: 'c2' } }).model), json(model), 'deterministic');
});

test('m41b the carried node is not pruned: the view still names it and the sequence participant keeps its node link, with no dropped-ref row for it', () => {
  const first = imgPrev();
  const { model } = merge({ fragments: [imgFrag()], previous: first, areas: ['site'], changed: IMG_CHANGED, meta: { commit: 'c2' } });
  assert.deepEqual(model.views.find((v) => v.id === 'site-view').nodes, ['site-app', 'site-images']);
  const img = model.sequences.find((s) => s.id === 'show-gallery').participants.find((p) => p.id === 'img');
  assert.equal(img.node, 'site-images', json(img));
  assert.deepEqual(model.meta.sources.filter((s) => s.type === 'dropped-ref' && s.target === 'site-images'), []);
});

test('m41c a node the fragment re-emits takes the fragment\'s version when its evidence changed, with no carried-unconfirmed row; one whose evidence is unchanged is carried by evidence, unmarked; the edge keeps the evidence rule', () => {
  const first = imgPrev();
  const again = node('site-images', { zone: 'z', kind: 'store', level: 3, paths: ['site/images/**'], title: 'Images v2', evidence: ev('site/src/gallery.js', '5-6') });
  const { model } = merge({ fragments: [imgFrag([again])], previous: first, areas: ['site'], changed: IMG_CHANGED, meta: { commit: 'c2' } });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const n = (id) => model.nodes.find((x) => x.id === id);
  assert.equal(n('site-images').title, 'Images v2', 'evidence changed and re-reported: the fragment decides');
  assert.deepEqual(n('site-images').evidence, ev('site/src/gallery.js', '5-6'));
  assert.deepEqual(unconfirmed(model), [], json(model.meta.sources));
  // site-cfg: evidence and paths unchanged, left out: carried by evidence as before, with no carried-unconfirmed row
  assert.equal(json(n('site-cfg')), json(first.nodes.find((x) => x.id === 'site-cfg')));
  // the edge's evidence changed and the fragment left it out: removed, as edges are carried only on evidence
  assert.equal(model.edges.some((e) => e.id === 'app-reads-images'), false, json(model.edges));
});

test('m41d through the CLI the same update exits 0, writes the carried node with its carried-unconfirmed row, and validate accepts what was written', () => {
  const dir = tmp();
  const prevPath = join(dir, 'prev.json');
  writeFileSync(prevPath, JSON.stringify(imgPrev()));
  mkdirSync(join(dir, 'fragments'));
  writeFileSync(join(dir, 'fragments', 'site.json'), JSON.stringify(imgFrag()));
  const report = join(dir, 'diffmap.json');
  writeFileSync(report, JSON.stringify({ base: 'a', head: 'b', behind: 1, files: IMG_CHANGED, areas: ['site'], nodes: ['site-app', 'site-images', 'site-legacy'], dependents: [], entities: [], sequences: ['show-gallery'], uncovered: [] }));
  const out = join(dir, 'model.json');
  const r = cli([join(dir, 'fragments'), '--out', out, '--previous', prevPath, '--areas', 'site', '--changed', report, '--commit', 'c2']);
  assert.equal(r.status, 0, r.stderr);
  const m = readJson(out);
  assert.equal(validate(m).ok, true, JSON.stringify(validate(m).findings));
  assert.ok(m.nodes.some((x) => x.id === 'site-images'));
  assert.deepEqual(unconfirmed(m).map((s) => s.id), ['site-images']);
  rmSync(dir, { recursive: true, force: true });
});

test('m41e with --repo a node carried by its paths has its evidence held to the commit: a shortened file is clamped with a row and the node kept; a deleted file leaves it no evidence, so it is removed with a dropped-changed row', () => {
  const dir = tmp();
  for (const d of ['web', 'site/src', 'site/cfg']) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, 'web', 'app.js'), numbered(4));
  writeFileSync(join(dir, 'site', 'src', 'app.js'), numbered(30));
  writeFileSync(join(dir, 'site', 'src', 'gallery.js'), numbered(2)); // was cited at 3-4: now past the end
  writeFileSync(join(dir, 'site', 'cfg', 'app.json'), numbered(4));
  assert.equal(git(dir, 'init', '-q').status, 0);
  assert.equal(git(dir, 'add', '-A').status, 0);
  assert.equal(git(dir, 'commit', '-q', '-m', 'init').status, 0);
  const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  const first = imgPrev();
  const { model } = merge({ fragments: [imgFrag()], previous: first, areas: ['site'], changed: IMG_CHANGED, repo: dir, meta: { commit: sha } });
  const img = model.nodes.find((x) => x.id === 'site-images');
  assert.ok(img, json(ids(model.nodes)));
  assert.deepEqual(img.evidence, ev('site/src/gallery.js', '2'));
  assert.equal(json({ ...img, evidence: undefined }), json({ ...first.nodes.find((x) => x.id === 'site-images'), evidence: undefined }), 'otherwise unchanged');
  assert.ok(model.meta.sources.some((s) => s.type === 'clamped-evidence' && s.id === 'site-images'), json(model.meta.sources));
  assert.deepEqual(unconfirmed(model).map((s) => s.id), ['site-images']);
  assert.deepEqual(validate(model, { repo: dir }).findings, []);
  // the derivation row counts it among the carried and says it was not re-confirmed: site-cfg by evidence, site-images by paths
  const row = model.meta.sources.find((s) => s.type === 'derivation');
  assert.equal(row.derived.carried, 2, json(row));
  assert.match(row.note, /1 node\(s\) by their paths/);
  // the cited file deleted: no evidence is left, so the node cannot be carried
  rmSync(join(dir, 'site', 'src', 'gallery.js'));
  assert.equal(git(dir, 'commit', '-q', '-am', 'drop gallery').status, 0);
  const sha2 = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  const gone = merge({ fragments: [imgFrag()], previous: first, areas: ['site'], changed: IMG_CHANGED, repo: dir, meta: { commit: sha2 } }).model;
  assert.equal(gone.nodes.some((x) => x.id === 'site-images'), false);
  assert.ok(gone.meta.sources.some((s) => s.type === 'dropped-changed' && s.id === 'site-images'), json(gone.meta.sources));
  assert.deepEqual(unconfirmed(gone), []);
  assert.equal(gone.meta.sources.some((s) => s.type === 'dropped-evidence' && s.id === 'site-images'), false, 'no row for evidence of a node that was not kept');
  assert.equal(validate(gone).ok, true, JSON.stringify(validate(gone).findings));
  rmSync(dir, { recursive: true, force: true });
});

// BF4.5 (BUG-15): an area-addressed to endpoint whose evidence file lies inside the target area lands on the owner of that file.
test('m42 an edge to area:<id> whose evidence file is owned by a node of that area lands on that node; a cite in the caller\'s own area keeps the hub', () => {
  const { dir, sha } = toolsRepo();
  const edges = [
    { id: 'web-to-b', from: 'web-app', to: 'area:tools', type: 'call', desc: 'calls the tools', evidence: ev('tools/b.py', '1-2'), confidence: 'verified' },
    { id: 'web-to-hub', from: 'web-app', to: 'area:tools', type: 'call', desc: 'caller code, in the caller\'s area', evidence: ev('web/app.js', '1-2'), confidence: 'verified' },
  ];
  const { model } = merge({ fragments: toolsFrags(edges), repo: dir, meta: { ...META, commit: sha } });
  const edge = (id) => model.edges.find((x) => x.id === id);
  assert.equal(edge('web-to-b').to, 'tools-b', 'the cited file is inside the target area: its owner, not the hub');
  assert.deepEqual(edge('web-to-b').evidence, ev('tools/b.py', '1-2'), 'the evidence stays');
  assert.equal(edge('web-to-hub').to, 'tools-a', 'a cite in the caller\'s own area keeps the hub');
  assert.equal(validate(model, { repo: dir }).ok, true, JSON.stringify(validate(model, { repo: dir }).findings));
  const flipped = merge({ fragments: toolsFrags(edges).reverse(), repo: dir, meta: { ...META, commit: sha } }).model;
  assert.deepEqual(flipped.edges, model.edges, 'fragment order does not change the edges');
});

// BF4.7 (BUG-17): a node that stands for one large file is marked as an unmapped monolith in meta.sources.
function monolithRepo(bigLines = 2400) {
  const dir = tmp();
  mkdirSync(join(dir, 'site'), { recursive: true });
  writeFileSync(join(dir, 'site', 'index.html'), numbered(bigLines));
  writeFileSync(join(dir, 'site', 'small.js'), numbered(40));
  writeFileSync(join(dir, 'site', 'other.js'), numbered(3000));
  assert.equal(git(dir, 'init', '-q').status, 0);
  assert.equal(git(dir, 'add', '-A').status, 0);
  assert.equal(git(dir, 'commit', '-q', '-m', 'init').status, 0);
  return { dir, sha: git(dir, 'rev-parse', 'HEAD').stdout.trim() };
}
const monoFrag = (extra = {}) =>
  frag('site', {
    coverage: ['site/**'],
    nodes: [
      node('site-page', { zone: 'web', paths: ['site/index.html'], evidence: ev('site/index.html', '1-40') }),
      node('site-small', { zone: 'web', paths: ['site/small.js'], evidence: ev('site/small.js', '1-10') }),
      node('site-glob', { zone: 'web', paths: ['site/**'], evidence: ev('site/other.js', '1-10') }),
      node('site-pair', { zone: 'web', paths: ['site/other.js', 'site/small.js'], evidence: ev('site/other.js', '1-10') }),
    ],
    ...extra,
  });
const monoRows = (model) => model.meta.sources.filter((s) => s.type === 'monolith');

test('m43 with --repo a node whose only path is one file of 1500 lines or more gets a monolith row (file and line count); a small file, a glob and a multi-path node do not', () => {
  const { dir, sha } = monolithRepo();
  const { model } = merge({ fragments: [monoFrag()], repo: dir, meta: { ...META, commit: sha } });
  const rows = monoRows(model);
  assert.deepEqual(rows.map((r) => r.id), ['site-page'], json(rows));
  assert.equal(rows[0].area, 'site');
  assert.equal(rows[0].path, 'site/index.html');
  assert.equal(rows[0].lines, 2400);
  assert.match(rows[0].note, /inner structure not mapped/);
  assert.ok(rows[0].note.endsWith('inner structure not mapped: re-run with --profile balanced or --profile max, or refactor'), rows[0].note);
  assert.ok(!/deep/i.test(rows[0].note), `no profile that does not exist: ${rows[0].note}`);
  assert.equal(validate(model, { repo: dir }).ok, true, JSON.stringify(validate(model, { repo: dir }).findings));
  // the same input gives the same rows
  assert.deepEqual(monoRows(merge({ fragments: [monoFrag()], repo: dir, meta: { ...META, commit: sha } }).model), rows);
  // just under the threshold: not marked
  const small = monolithRepo(1499);
  assert.deepEqual(monoRows(merge({ fragments: [monoFrag()], repo: small.dir, meta: { ...META, commit: small.sha } }).model), []);
  rmSync(dir, { recursive: true, force: true });
  rmSync(small.dir, { recursive: true, force: true });
});

test('m43b the explorer naming the node\'s single file as not read in full in skipped.reasons marks it, with no --repo; a reason that names another file, or the file read in full, does not', () => {
  const named = merge({ fragments: [monoFrag({ skipped: { count: 1, reasons: ['site/index.html: not read in full (about 5000 lines)'] } })], meta: META }).model;
  assert.deepEqual(monoRows(named).map((r) => r.id), ['site-page'], json(monoRows(named)));
  assert.equal(monoRows(named)[0].path, 'site/index.html');
  assert.equal('lines' in monoRows(named)[0], false, 'no repository, no line count');
  const other = merge({ fragments: [monoFrag({ skipped: { count: 1, reasons: ['site/gen.js: not read in full', 'site/index.html read in full'] } })], meta: META }).model;
  assert.deepEqual(monoRows(other), []);
  assert.equal(validate(named).ok, true, JSON.stringify(validate(named).findings));
});

test('m43c update: another area\'s monolith row is kept as it was; a replaced area\'s is recomputed, and goes when the file no longer qualifies', () => {
  const { dir, sha } = monolithRepo();
  const withRow = merge({ fragments: [monoFrag({ skipped: { count: 1, reasons: ['site/index.html: not read in full'] } })], repo: dir, meta: { ...META, commit: sha } }).model;
  assert.equal(monoRows(withRow).length, 1);
  const prev = clone(withRow);
  // updating an area that is not site keeps site's row
  prev.meta.coverage.api = ['api/**'];
  const kept = merge({ fragments: [frag('api', { coverage: ['api/**'], nodes: [node('api-svc', { paths: ['api/**'], evidence: ev('api/x.js') })] })], previous: prev, areas: ['api'], meta: META }).model;
  assert.deepEqual(monoRows(kept), monoRows(prev));
  // updating site against a repository where the file is short: the row is recomputed away
  const shrunk = monolithRepo(30);
  const gone = merge({ fragments: [monoFrag()], previous: prev, areas: ['site'], repo: shrunk.dir, meta: { ...META, commit: shrunk.sha } }).model;
  assert.deepEqual(monoRows(gone), []);
  rmSync(dir, { recursive: true, force: true });
  rmSync(shrunk.dir, { recursive: true, force: true });
});

// BF4.20 (BUG-22-p5e): under balanced and max the explorer maps a monolith file's logical sections as section nodes
// (kind "section", level 3, `parent` = the monolith node, evidence = the section's line range in that one file).
const NOT_READ = { count: 1, reasons: ['site/index.html: not read in full (about 5000 lines)'] };
const sec = (id, lines, extra = {}) =>
  node(id, { zone: 'web', kind: 'section', level: 3, paths: ['site/index.html'], parent: 'site-page', evidence: ev('site/index.html', lines), ...extra });
const secFrag = (sections, extra = {}) =>
  frag('site', {
    coverage: ['site/**'],
    skipped: NOT_READ,
    nodes: [
      node('site-page', { zone: 'web', paths: ['site/index.html'], evidence: ev('site/index.html', '1-40') }),
      node('site-small', { zone: 'web', paths: ['site/small.js'], evidence: ev('site/small.js', '1-10') }),
      ...sections,
    ],
    ...extra,
  });
const goodSecs = () => [sec('site-page-alpha', '300-420'), sec('site-page-zeta', '10-80'), sec('site-page-beta', '300-310')];
const sectionIds = (model, parent) => model.nodes.filter((n) => n.parent === parent).map((n) => n.id);

test('m44 section nodes keep their parent through merge, sorted by evidence start line then id; one whose parent is missing, is a section, or whose evidence is outside the parent\'s paths is dropped with a dropped-ref row naming the parent; none is added to a view; the monolith row counts the sections', () => {
  const bad = [
    sec('site-orphan', '5-9', { parent: 'site-nope' }),
    sec('site-nested', '12-20', { parent: 'site-page-zeta' }),
    sec('site-outside', '1-9', { paths: ['site/index.html'], evidence: ev('site/small.js', '1-9') }),
  ];
  const synth = { views: [{ id: 'system', title: 'System', nodes: ['site-page', 'site-small'] }], sequences: [], notes: [], conflicts: [] };
  const { model, digest } = merge({ fragments: [secFrag([...goodSecs(), ...bad])], synth, meta: META });
  assert.equal(digest.counts.nodesWithoutEdges, 2, 'a section carries no edge by design, so it is not counted as an edgeless node');
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  // start line first (10 before 300), then id on a tie (alpha before beta at 300)
  assert.deepEqual(sectionIds(model, 'site-page'), ['site-page-zeta', 'site-page-alpha', 'site-page-beta'], json(model.nodes.map((n) => n.id)));
  const zeta = model.nodes.find((n) => n.id === 'site-page-zeta');
  assert.equal(zeta.parent, 'site-page');
  assert.equal(zeta.kind, 'section');
  assert.deepEqual(zeta.evidence, ev('site/index.html', '10-80'));
  for (const [id, target] of [['site-orphan', 'site-nope'], ['site-nested', 'site-page-zeta'], ['site-outside', 'site-page']]) {
    assert.equal(model.nodes.some((n) => n.id === id), false, `${id} is dropped`);
    assert.ok(model.meta.sources.some((s) => s.type === 'dropped-ref' && s.id === id && s.target === target), `${id}: a dropped-ref row with target ${target}: ${json(model.meta.sources)}`);
  }
  // sections are not auto-added to any view
  const sectionSet = new Set(model.nodes.filter((n) => n.parent).map((n) => n.id));
  for (const v of model.views) assert.ok(!(v.nodes ?? []).some((id) => sectionSet.has(id)), `view ${v.id} names no section: ${json(v.nodes)}`);
  const noSynth = merge({ fragments: [secFrag(goodSecs())], meta: META }).model;
  for (const v of noSynth.views ?? []) assert.ok(!(v.nodes ?? []).some((id) => sectionSet.has(id)), `the default view ${v.id} names no section: ${json(v.nodes)}`);
  // the monolith row gains the section count
  const mono = monoRows(model);
  assert.deepEqual(mono.map((r) => r.id), ['site-page'], json(mono));
  assert.equal(mono[0].sections, 3, json(mono[0]));
  const plain = merge({ fragments: [secFrag([])], meta: META }).model;
  assert.equal('sections' in monoRows(plain)[0], false, 'no sections, no count');
  // deterministic: fragment order of the nodes does not change the model
  const shuffled = secFrag([...goodSecs(), ...bad].reverse());
  shuffled.nodes.reverse();
  assert.equal(json(merge({ fragments: [shuffled], synth, meta: META }).model), json(model));
});

test('m44b update: sections follow their parent - carried byte-identical with it when the file did not change, dropped with it when the file changed and the parent is gone, kept in another area\'s update as they were', () => {
  const first = merge({
    fragments: [secFrag(goodSecs()), frag('api', { coverage: ['api/**'], nodes: [node('api-svc', { zone: 'z', paths: ['api/**'], evidence: ev('api/svc.js', '1-5') })] })],
    meta: META,
  }).model;
  assert.equal(sectionIds(first, 'site-page').length, 3);
  const n = (m, id) => m.nodes.find((x) => x.id === id);
  // the site area re-explored, only small.js changed; the fragment leaves out the page and its sections: all carried
  const carried = merge({
    fragments: [frag('site', { coverage: ['site/**'], nodes: [node('site-small', { zone: 'web', paths: ['site/small.js'], title: 'Small v2', evidence: ev('site/small.js', '1-12') })] })],
    previous: first, areas: ['site'], changed: ['site/small.js'], meta: { commit: 'c2' },
  }).model;
  assert.equal(validate(carried).ok, true, JSON.stringify(validate(carried).findings));
  for (const id of ['site-page', ...sectionIds(first, 'site-page')]) assert.equal(json(n(carried, id)), json(n(first, id)), `${id} carried byte-identical`);
  assert.deepEqual(sectionIds(carried, 'site-page'), sectionIds(first, 'site-page'), 'the carried sections keep their order');
  // the monolith file changed and the fragment re-emits a section but not the page: the page is gone, the section goes with it
  const gone = merge({
    fragments: [frag('site', { coverage: ['site/**'], nodes: [node('site-small', { zone: 'web', paths: ['site/small.js'], evidence: ev('site/small.js', '1-10') }), sec('site-page-zeta', '10-90')] })],
    previous: first, areas: ['site'], changed: ['site/index.html'], meta: { commit: 'c2' },
  }).model;
  assert.equal(validate(gone).ok, true, JSON.stringify(validate(gone).findings));
  assert.equal(n(gone, 'site-page'), undefined, 'the page is dropped');
  assert.deepEqual(gone.nodes.filter((x) => x.kind === 'section').map((x) => x.id), [], `no section outlives its parent: ${json(ids(gone.nodes))}`);
  assert.ok(gone.meta.sources.some((s) => s.type === 'dropped-ref' && s.id === 'site-page-zeta' && s.target === 'site-page'), json(gone.meta.sources));
  // the file changed and the fragment re-emits the page with one section: the fragment's version, the old sections gone
  const redone = merge({
    fragments: [secFrag([sec('site-page-new', '50-60')])],
    previous: first, areas: ['site'], changed: ['site/index.html'], meta: { commit: 'c2' },
  }).model;
  assert.deepEqual(sectionIds(redone, 'site-page'), ['site-page-new'], json(ids(redone.nodes)));
  assert.equal(monoRows(redone)[0].sections, 1);
  // updating the api area keeps site's sections, with their parent key, as they were
  const other = merge({
    fragments: [frag('api', { coverage: ['api/**'], nodes: [node('api-svc', { zone: 'z', paths: ['api/**'], title: 'Svc v2', evidence: ev('api/svc.js', '1-6') })] })],
    previous: first, areas: ['api'], meta: { commit: 'c2' },
  }).model;
  for (const id of sectionIds(first, 'site-page')) assert.equal(json(n(other, id)), json(n(first, id)), `${id} kept`);
  assert.equal(monoRows(other)[0].sections, 3, 'the kept monolith row still counts them');
});

// BF4.22 (BUG-32-p5e): the viewer and layout never draw a section node, so a view that names one showed nothing for it.
// merge replaces a section id in views[].nodes with its parent id, keeps the first place of each id, and records one
// normalisation row per changed view (area "synthesizer" for the synthesizer's view, "previous" for a carried one).
const viewSecRows = (model) => model.meta.sources.filter((s) => s.type === 'normalisation' && typeof s.view === 'string').sort((a, b) => (a.view < b.view ? -1 : 1));

test('m45 a view naming a section node gets its parent node in that place, deduped with order kept; one meta.sources row per changed view names the area, view and counts; a view naming no section gets no row', () => {
  const synth = {
    views: [
      { id: 'only-section', title: 'Only a section', nodes: ['site-small', 'site-page-zeta'] },
      { id: 'both', title: 'Parent and sections', nodes: ['site-page-alpha', 'site-small', 'site-page', 'site-page-beta', 'site-page-zeta'] },
      { id: 'clean', title: 'No section', nodes: ['site-small', 'site-page'] },
    ],
    sequences: [], notes: [], conflicts: [],
  };
  const { model } = merge({ fragments: [secFrag(goodSecs())], synth, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const view = (id) => model.views.find((v) => v.id === id).nodes;
  assert.deepEqual(view('only-section'), ['site-small', 'site-page'], json(model.views));
  // the section takes the place of its first occurrence, and the later parent and sections fold into it
  assert.deepEqual(view('both'), ['site-page', 'site-small'], json(model.views));
  assert.deepEqual(view('clean'), ['site-small', 'site-page']);
  const sectionSet = new Set(model.nodes.filter((n) => n.parent).map((n) => n.id));
  for (const v of model.views) assert.ok(!v.nodes.some((id) => sectionSet.has(id)), `view ${v.id} names no section`);
  const rows = viewSecRows(model);
  assert.deepEqual(rows.map((r) => r.view), ['both', 'only-section'], json(rows));
  for (const r of rows) assert.equal(r.area, 'synthesizer', json(r));
  const both = rows.find((r) => r.view === 'both');
  const only = rows.find((r) => r.view === 'only-section');
  assert.equal(both.replaced, 3, json(both));
  assert.equal(both.deduped, 3, json(both)); // five ids become [page, small, page, page, page]: three repeats go
  assert.equal(only.replaced, 1, json(only));
  assert.equal(only.deduped, 0, json(only));
  // deterministic
  assert.equal(json(merge({ fragments: [secFrag(goodSecs())], synth, meta: META }).model), json(model));
  // no synth, no rows
  assert.deepEqual(viewSecRows(merge({ fragments: [secFrag(goodSecs())], meta: META }).model), []);
});

test('m45b update: a carried view that names a section is normalised too, with a row of area "previous"', () => {
  const synth = { views: [{ id: 'v', title: 'V', nodes: ['site-small'] }], sequences: [], notes: [], conflicts: [] };
  const first = merge({ fragments: [secFrag(goodSecs())], synth, meta: META }).model;
  first.views[0].nodes = ['site-page-alpha', 'site-small', 'site-page-zeta']; // a model written before the normalisation
  const again = merge({ fragments: [frag('site', { coverage: ['site/**'], nodes: [node('site-small', { zone: 'web', paths: ['site/small.js'], title: 'S2', evidence: ev('site/small.js', '1-12') })] })], previous: first, areas: ['site'], changed: ['site/small.js'], meta: { commit: 'c2' } }).model;
  assert.deepEqual(again.views[0].nodes, ['site-page', 'site-small']);
  const rows = viewSecRows(again);
  assert.equal(rows.length, 1, json(rows));
  assert.deepEqual([rows[0].area, rows[0].view, rows[0].replaced, rows[0].deduped], ['previous', 'v', 2, 1], json(rows));
  assert.equal(validate(again).ok, true, JSON.stringify(validate(again).findings));
});

// BF6.8-446: a Mongoose model reaches the model as a collection entity, and a `ref` (a model name) is a relation.
test('m46 a prescan tables row of kind collection yields an entity of kind collection, and an fk naming a model makes a declared relation with the schema statement as evidence', () => {
  const extracts = [{
    area: 'db', stacks: ['node-backend'], links: [], queues: [],
    tables: [
      { name: 'Org', table: 'orgs', orm: 'mongoose', kind: 'collection', fields: ['name String'], file: 'db/org.model.ts', line: 2, lines: '2-4' },
      { name: 'User', table: 'users', orm: 'mongoose', kind: 'collection', fields: ['email String', 'org ObjectId fk=Org'], file: 'db/user.model.ts', line: 3, lines: '3-7' },
      { name: 'plain', table: 'plain', orm: 'drizzle', fields: ['id serial pk'], file: 'db/schema.ts', line: 1, lines: '1-3' },
    ],
  }];
  const frags = [frag('db', { nodes: [node('main-db', { zone: 'data', kind: 'store', paths: ['db/**'] })] })];
  const { model } = merge({ fragments: frags, extracts, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const byName = Object.fromEntries(model.entities.map((e) => [e.name, e]));
  assert.equal(byName.users.kind, 'collection');
  assert.equal(byName.orgs.kind, 'collection');
  assert.equal(byName.plain.kind, 'table', 'a row without a kind stays a table');
  const rels = model.relations.filter((r) => r.from.entity === byName.users.id && r.from.field === 'org');
  assert.equal(rels.length, 1, JSON.stringify(model.relations));
  assert.equal(rels[0].to.entity, byName.orgs.id, 'the model name resolves to the entity');
  assert.equal(rels[0].provenance, 'declared');
  assert.equal(rels[0].to.field, '_id', 'the implicit key of a collection is the target');
  assert.deepEqual(byName.users.evidence, ev('db/user.model.ts', '3-7'));
});

// BF6.10-446: a prescan field row with no type (the bare field name) parses to a field typed unknown, never the string null.
test('m47 a prescan field row that is a bare name yields a field of type unknown, and a typed row keeps its type', () => {
  const extracts = [{
    area: 'db', stacks: ['node-backend'], links: [], queues: [],
    tables: [{ name: 'User', table: 'users', orm: 'mongoose', kind: 'collection', fields: ['email String', 'note'], file: 'db/user.model.ts', line: 3, lines: '3-7' }],
  }];
  const frags = [frag('db', { nodes: [node('main-db', { zone: 'data', kind: 'store', paths: ['db/**'] })] })];
  const { model } = merge({ fragments: frags, extracts, meta: META });
  const users = model.entities.find((e) => e.name === 'users');
  assert.deepEqual(users.fields.filter((f) => f.provenance === 'declared').map((f) => [f.name, f.type]), [['email', 'String'], ['note', 'unknown']], JSON.stringify(users.fields));
});

// BF6.11-446: a declared row merged into an explorer's entity takes the row's kind and, for a collection, the implicit key.
test('m48 a mongoose row merged into an explorer entity of kind table makes it a collection with an _id key, and the ref relation to it is kept', () => {
  const extracts = [{
    area: 'db', stacks: ['node-backend'], links: [], queues: [],
    tables: [
      { name: 'Org', table: 'orgs', orm: 'mongoose', kind: 'collection', fields: ['name String'], file: 'db/org.model.ts', line: 2, lines: '2-4' },
      { name: 'User', table: 'users', orm: 'mongoose', kind: 'collection', fields: ['email String', 'org ObjectId fk=Org'], file: 'db/user.model.ts', line: 3, lines: '3-7' },
    ],
  }];
  const explorerOrg = { id: 'orgs', store: 'main-db', name: 'Org', kind: 'table', fields: [{ name: 'title', type: 'string', provenance: 'inferred' }] };
  const frags = [frag('db', { nodes: [node('main-db', { zone: 'data', kind: 'store', paths: ['db/**'] })], entities: [explorerOrg] })];
  const { model } = merge({ fragments: frags, extracts, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const org = model.entities.find((e) => e.id === 'orgs');
  assert.equal(org.kind, 'collection', JSON.stringify(org));
  assert.deepEqual(org.fields.filter((f) => f.pk).map((f) => f.name), ['_id'], JSON.stringify(org.fields));
  assert.ok(org.fields.some((f) => f.name === 'title'), 'the explorer field is kept');
  const users = model.entities.find((e) => e.name === 'users');
  const rels = model.relations.filter((r) => r.from.entity === users.id && r.from.field === 'org');
  assert.equal(rels.length, 1, JSON.stringify(model.relations));
  assert.equal(rels[0].to.entity, 'orgs');
  assert.equal(rels[0].to.field, '_id');
});

test('m48b a declared row with no kind leaves an explorer entity kind alone, and a pk the explorer gave a collection is not doubled', () => {
  const extracts = [{
    area: 'db', stacks: ['node-backend'], links: [], queues: [],
    tables: [
      { name: 'Plain', table: 'plains', orm: 'drizzle', fields: ['id serial pk'], file: 'db/schema.ts', line: 1, lines: '1-3' },
      { name: 'Doc', table: 'docs', orm: 'mongoose', kind: 'collection', fields: ['body String'], file: 'db/doc.model.ts', line: 1, lines: '1-3' },
    ],
  }];
  const frags = [frag('db', { nodes: [node('main-db', { zone: 'data', kind: 'store', paths: ['db/**'] })], entities: [
    { id: 'plains', store: 'main-db', name: 'Plain', kind: 'view', fields: [] },
    { id: 'docs', store: 'main-db', name: 'Doc', kind: 'table', fields: [{ name: 'key', type: 'string', pk: true, provenance: 'inferred' }] },
  ] })];
  const { model } = merge({ fragments: frags, extracts, meta: META });
  assert.equal(model.entities.find((e) => e.id === 'plains').kind, 'view');
  const docs = model.entities.find((e) => e.id === 'docs');
  assert.equal(docs.kind, 'collection');
  assert.deepEqual(docs.fields.filter((f) => f.pk).map((f) => f.name), ['key'], JSON.stringify(docs.fields));
});

test('m49 an import into a store node in zone browser is typed call, one into a store in zone data stays sql', () => {
  const repo = tmp();
  mkdirSync(join(repo, 'web'), { recursive: true });
  writeFileSync(
    join(repo, 'web', 'app.ts'),
    "import { cache } from './local-store';\nimport { db } from '../db/client';\nexport const x = 1;\n",
  );
  const frags = [
    frag('web', {
      nodes: [
        node('web-app', { zone: 'browser', kind: 'app', paths: ['web/app.ts'], evidence: ev('web/app.ts') }),
        node('local-store', { zone: 'browser', kind: 'store', paths: ['web/local-store.ts'], evidence: ev('web/local-store.ts') }),
      ],
    }),
    frag('db', { nodes: [node('orders-db', { zone: 'data', kind: 'store', paths: ['db/**'], evidence: ev('db/client.ts') })] }),
  ];
  const imp = (to, other) => ({ kind: 'import', dir: 'out', from: 'web/app.ts', to, other });
  const extracts = [{ area: 'web', stacks: ['react'], queues: [], links: [imp('web/local-store.ts', 'web'), imp('db/client.ts', 'db')] }];
  const { model } = merge({ fragments: frags, extracts, repo, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const from = model.edges.filter((e) => e.from === 'web-app').map((e) => `${e.type}>${e.to}`).sort();
  assert.deepEqual(from, ['call>local-store', 'sql>orders-db']);
  rmSync(repo, { recursive: true, force: true });
});

test('m49b the import typing reads the target zone\'s kind, not its id: a data-kind zone with a custom id stays sql, a browser-kind zone with a custom id gives call', () => {
  const repo = tmp();
  mkdirSync(join(repo, 'web'), { recursive: true });
  writeFileSync(
    join(repo, 'web', 'app.ts'),
    "import { cache } from './local-store';\nimport { db } from '../db/client';\nimport { svc } from '../svc/store';\nexport const x = 1;\n",
  );
  const frags = [
    frag('web', {
      nodes: [
        node('web-app', { zone: 'zd-ui', kind: 'app', paths: ['web/app.ts'], evidence: ev('web/app.ts') }),
        node('local-store', { zone: 'zd-ui', kind: 'store', paths: ['web/local-store.ts'], evidence: ev('web/local-store.ts') }),
      ],
      zones: [{ id: 'zd-ui', kind: 'browser', label: 'UI' }],
    }),
    frag('db', {
      nodes: [node('orders-db', { zone: 'zd-stores', kind: 'store', paths: ['db/**'], evidence: ev('db/client.ts') })],
      zones: [{ id: 'zd-stores', kind: 'data', label: 'Stores' }],
    }),
    frag('svc', {
      nodes: [node('svc-store', { zone: 'service', kind: 'store', paths: ['svc/**'], evidence: ev('svc/store.ts') })],
      zones: [{ id: 'service', kind: 'service', label: 'Service' }],
    }),
  ];
  const imp = (to, other) => ({ kind: 'import', dir: 'out', from: 'web/app.ts', to, other });
  const extracts = [{ area: 'web', stacks: ['react'], queues: [], links: [imp('web/local-store.ts', 'web'), imp('db/client.ts', 'db'), imp('svc/store.ts', 'svc')] }];
  const { model } = merge({ fragments: frags, extracts, repo, meta: META });
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const from = model.edges.filter((e) => e.from === 'web-app').map((e) => `${e.type}>${e.to}`).sort();
  assert.deepEqual(from, ['call>local-store', 'sql>orders-db', 'sql>svc-store']);
  rmSync(repo, { recursive: true, force: true });
});

test('m50 an edge whose ends resolve to the same node is dropped after resolution and counted in its area\'s skipped with a self-loop reason; edges between two nodes stay', () => {
  const frags = [
    frag('web', {
      nodes: [node('web-app', { zone: 'z', kind: 'app', paths: ['web/**'] }), node('web-lib', { zone: 'z', kind: 'service', level: 3, paths: ['web/lib/**'] })],
      edges: [
        { id: 'w-self-area', from: 'web-app', to: 'area:web', type: 'call', desc: 'third party named in desc', evidence: ev('x/web.js', '1-2'), confidence: 'inferred' },
        { id: 'w-self-id', from: 'web-app', to: 'web-app', type: 'call', desc: 'same id', evidence: ev('x/web.js', '3-4'), confidence: 'inferred' },
        { id: 'w-ok', from: 'web-app', to: 'web-lib', type: 'call', desc: 'two nodes', evidence: ev('web/app.js', '5-6'), confidence: 'verified' },
      ],
      skipped: { count: 1, reasons: ['generated client'] },
    }),
  ];
  const { model } = merge({ fragments: frags, meta: META });
  assert.deepEqual(ids(model.edges), ['w-ok'], 'no self-loop edge is kept');
  assert.equal(model.edges.some((e) => e.from === e.to), false);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const row = model.meta.sources.find((s) => s.area === 'web' && s.skipped);
  // the explorer's own item and the two self-loops are counted; the note that the comment-only check did not run (no --repo; w-ok was eligible) is a reason only
  assert.equal(row.skipped.count, 3, JSON.stringify(row.skipped));
  assert.ok(row.skipped.reasons.some((r) => /comment-only evidence check skipped/.test(r)), JSON.stringify(row.skipped));
  assert.ok(row.skipped.reasons.includes('generated client'), 'the explorer\'s own reasons stay');
  assert.ok(row.skipped.reasons.some((r) => /self-loop after resolution/.test(r)), JSON.stringify(row.skipped));
  assert.ok(row.skipped.reasons.some((r) => /w-self-area/.test(r)) && row.skipped.reasons.some((r) => /w-self-id/.test(r)), JSON.stringify(row.skipped));
});

test('m51 the file-to-owner resolver is exported from scripts/lib/owner.mjs, resolves the most specific owning node, and merge.mjs uses it instead of a private copy', async () => {
  const mod = await import('../scripts/lib/owner.mjs');
  assert.equal(typeof mod.nodeResolver, 'function', 'owner.mjs exports nodeResolver');
  const nodes = new Map([
    ['api', node('api', { paths: ['src/api/**'] })],
    ['api-auth', node('api-auth', { paths: ['src/api/auth/**'] })],
    ['web', node('web', { paths: ['src/web/**'] })],
  ]);
  const owner = mod.nodeResolver(nodes);
  assert.equal(owner('src/api/auth/login.js'), 'api-auth', 'the narrower glob wins');
  assert.equal(owner('src/api/users.js'), 'api');
  assert.equal(owner('src/web/app.js'), 'web');
  assert.equal(owner('docs/readme.md'), null, 'an unowned file resolves to null');
  const src = readFileSync(fileURLToPath(new URL('../scripts/merge.mjs', import.meta.url)), 'utf8');
  assert.match(src, /from ['"]\.\/lib\/owner\.mjs['"]/, 'merge.mjs imports the shared resolver');
  assert.doesNotMatch(src, /^function nodeResolver\(/m, 'merge.mjs keeps no private copy');
});

// BUG-54: an explorer edge is verified only where its evidence sits at the caller's use site.
const useSiteFrag = (edges) =>
  frag('web', {
    coverage: ['web/**'],
    nodes: [
      node('form', { zone: 'z', paths: ['web/form/**'], evidence: ev('web/form/form.js', '1-5') }),
      node('api-slice', { zone: 'z', paths: ['web/api/**'], evidence: ev('web/api/slice.js', '1-5') }),
    ],
    edges,
  });
const useSiteEdge = (id, evidence, extra = {}) => ({ id, from: 'form', to: 'api-slice', type: 'call', desc: id, evidence, confidence: 'verified', ...extra });
const webRow = (model) => model.meta.sources.find((s) => s.area === 'web' && s.type === 'explorer');

test('m52 a verified edge whose evidence lies only in the to-node files, or only on a comment, is downgraded to inferred and counted; evidence of the caller keeps it verified', () => {
  // ownership: only the to-node's file is cited
  const { model } = merge({
    fragments: [useSiteFrag([
      useSiteEdge('e-to-only', ev('web/api/slice.js', '2-3')),
      useSiteEdge('e-from', ev('web/form/form.js', '2-3')),
      useSiteEdge('e-mixed', [...ev('web/api/slice.js', '2-3'), ...ev('web/form/form.js', '4-5')]),
      useSiteEdge('e-static', ev('web/api/slice.js', '2-3'), { foundBy: 'static' }),
      useSiteEdge('e-inferred', ev('web/api/slice.js', '4-5'), { confidence: 'inferred' }),
    ])],
    meta: META,
  });
  const by = Object.fromEntries(model.edges.map((e) => [e.id, e]));
  assert.equal(by['e-to-only'].confidence, 'inferred', 'evidence only in the to-node: downgraded');
  assert.deepEqual(by['e-to-only'].evidence, ev('web/api/slice.js', '2-3'), 'the evidence is kept');
  assert.equal(by['e-to-only'].from, 'form');
  assert.equal(by['e-to-only'].to, 'api-slice');
  assert.equal(by['e-from'].confidence, 'verified', 'caller evidence stays verified');
  assert.equal(by['e-mixed'].confidence, 'verified', 'one evidence location at the caller keeps it verified');
  assert.equal(by['e-static'].confidence, 'verified', 'a static edge is already at the use site and does not change');
  assert.equal(by['e-inferred'].confidence, 'inferred');
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  const row = webRow(model);
  // the downgrade counts; the note that the comment check could not run without a reader (see m52c) is a reason only
  assert.equal(row.skipped.count, 1, JSON.stringify(row.skipped));
  assert.equal(row.skipped.reasons.length, 2);
  assert.match(row.skipped.reasons[0], /downgraded to inferred/);
  assert.match(row.skipped.reasons[1], /comment-only evidence check skipped/);
  assert.match(row.skipped.reasons[0], /e-to-only/);
  // deterministic
  assert.deepEqual(merge({
    fragments: [useSiteFrag([useSiteEdge('e-to-only', ev('web/api/slice.js', '2-3'))])], meta: META,
  }).model.edges, merge({
    fragments: [useSiteFrag([useSiteEdge('e-to-only', ev('web/api/slice.js', '2-3'))])], meta: META,
  }).model.edges);

  // comment-only evidence in the caller's own file, read with --repo
  const dir = tmp();
  mkdirSync(join(dir, 'web', 'form'), { recursive: true });
  mkdirSync(join(dir, 'web', 'api'), { recursive: true });
  writeFileSync(join(dir, 'web', 'form', 'form.js'), [
    '/**', ' * Calls the api slice endpoints.', ' */', '// see api-slice', 'export const x = fetch("/api/orders");', 'const y = 1; // trailing note',
  ].join('\n') + '\n');
  writeFileSync(join(dir, 'web', 'api', 'slice.js'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n');
  assert.equal(git(dir, 'init', '-q').status, 0);
  assert.equal(git(dir, 'add', '-A').status, 0);
  assert.equal(git(dir, 'commit', '-q', '-m', 'init').status, 0);
  const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  const withRepo = merge({
    fragments: [useSiteFrag([
      useSiteEdge('c-block', ev('web/form/form.js', '1-3')),
      useSiteEdge('c-line', ev('web/form/form.js', '4')),
      useSiteEdge('c-code', ev('web/form/form.js', '5')),
      useSiteEdge('c-trailing', ev('web/form/form.js', '6')),
      useSiteEdge('c-both', [...ev('web/form/form.js', '1-3'), ...ev('web/form/form.js', '5')]),
    ])],
    repo: dir, meta: { ...META, commit: sha },
  });
  const cby = Object.fromEntries(withRepo.model.edges.map((e) => [e.id, e.confidence]));
  assert.deepEqual(cby, { 'c-block': 'inferred', 'c-both': 'verified', 'c-code': 'verified', 'c-line': 'inferred', 'c-trailing': 'verified' });
  assert.equal(webRow(withRepo.model).skipped.count, 2, JSON.stringify(webRow(withRepo.model).skipped));
  rmSync(dir, { recursive: true, force: true });
});

test('m52c without --repo and meta.commit the comment-only half of the downgrade cannot run: one skipped reason on the explorer row says so, and only when an edge was eligible for it', () => {
  const SKIP = /comment-only evidence check skipped: no --repo\/commit/;
  const skippedReasons = (model) => (webRow(model)?.skipped?.reasons ?? []).filter((r) => SKIP.test(r));
  // eligible edges (verified, caller evidence) and no reader: exactly one reason on the row, naming the count
  const { model } = merge({
    fragments: [useSiteFrag([
      useSiteEdge('e-from', ev('web/form/form.js', '2-3')),
      useSiteEdge('e-mixed', [...ev('web/api/slice.js', '2-3'), ...ev('web/form/form.js', '4-5')]),
      useSiteEdge('e-to-only', ev('web/api/slice.js', '2-3')),
      useSiteEdge('e-static', ev('web/form/form.js', '2-3'), { foundBy: 'static' }),
      useSiteEdge('e-inferred', ev('web/form/form.js', '4-5'), { confidence: 'inferred' }),
    ])],
    meta: META,
  });
  assert.equal(skippedReasons(model).length, 1, JSON.stringify(webRow(model).skipped));
  assert.match(skippedReasons(model)[0], /2 verified edges/);
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
  // deterministic
  assert.deepEqual(webRow(merge({
    fragments: [useSiteFrag([useSiteEdge('e-from', ev('web/form/form.js', '2-3'))])], meta: META,
  }).model), webRow(merge({
    fragments: [useSiteFrag([useSiteEdge('e-from', ev('web/form/form.js', '2-3'))])], meta: META,
  }).model));
  // nothing eligible (static, inferred, callee-only downgraded): the check had nothing to run on, so no reason
  const none = merge({
    fragments: [useSiteFrag([
      useSiteEdge('e-to-only', ev('web/api/slice.js', '2-3')),
      useSiteEdge('e-static', ev('web/form/form.js', '2-3'), { foundBy: 'static' }),
      useSiteEdge('e-inferred', ev('web/form/form.js', '4-5'), { confidence: 'inferred' }),
    ])],
    meta: META,
  }).model;
  assert.equal(skippedReasons(none).length, 0, JSON.stringify(webRow(none).skipped));
  // with a reader the check runs and there is no skip reason
  const dir = tmp();
  mkdirSync(join(dir, 'web', 'form'), { recursive: true });
  mkdirSync(join(dir, 'web', 'api'), { recursive: true });
  writeFileSync(join(dir, 'web', 'form', 'form.js'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n');
  writeFileSync(join(dir, 'web', 'api', 'slice.js'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n');
  assert.equal(git(dir, 'init', '-q').status, 0);
  assert.equal(git(dir, 'add', '-A').status, 0);
  assert.equal(git(dir, 'commit', '-q', '-m', 'init').status, 0);
  const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  const withRepo = merge({
    fragments: [useSiteFrag([useSiteEdge('e-from', ev('web/form/form.js', '2-3'))])],
    repo: dir, meta: { ...META, commit: sha },
  }).model;
  assert.equal(skippedReasons(withRepo).length, 0, JSON.stringify(webRow(withRepo)?.skipped));
  rmSync(dir, { recursive: true, force: true });
});

test('m52e the not-run comment-only check is a note in the explorer row\'s reasons, not an item: skipped.count stays the number of files or edges left out', () => {
  const NOTE = /comment-only evidence check skipped: no --repo\/commit/;
  // a run without --repo whose only eligible edge is fine: nothing was left out, so the count is 0 and the note is still readable
  const clean = webRow(merge({ fragments: [useSiteFrag([useSiteEdge('e-from', ev('web/form/form.js', '2-3'))])], meta: META }).model);
  assert.equal(clean.skipped.count, 0, JSON.stringify(clean.skipped));
  assert.equal(clean.skipped.reasons.filter((r) => NOTE.test(r)).length, 1, JSON.stringify(clean.skipped));
  // the explorer's own tally is kept as it was: one skipped item, its reason, and the note beside it
  const own = webRow(merge({
    fragments: [{ ...useSiteFrag([useSiteEdge('e-from', ev('web/form/form.js', '2-3'))]), skipped: { count: 1, reasons: ['generated client'] } }],
    meta: META,
  }).model);
  assert.equal(own.skipped.count, 1, JSON.stringify(own.skipped));
  assert.ok(own.skipped.reasons.includes('generated client'), JSON.stringify(own.skipped));
  assert.equal(own.skipped.reasons.filter((r) => NOTE.test(r)).length, 1, JSON.stringify(own.skipped));
  // a real downgrade still counts: one item left out, two reasons (the downgrade and the note)
  const down = webRow(merge({
    fragments: [useSiteFrag([useSiteEdge('e-from', ev('web/form/form.js', '2-3')), useSiteEdge('e-to-only', ev('web/api/slice.js', '2-3'))])],
    meta: META,
  }).model);
  assert.equal(down.skipped.count, 1, JSON.stringify(down.skipped));
  assert.equal(down.skipped.reasons.length, 2, JSON.stringify(down.skipped));
  assert.ok(down.skipped.reasons.some((r) => /downgraded to inferred/.test(r)) && down.skipped.reasons.some((r) => NOTE.test(r)), JSON.stringify(down.skipped));
});

test('m52b a level-2 node whose glob covers a file a level-3 child narrows still has its own use site there; a file of the to-node does not', () => {
  const { model } = merge({
    fragments: [frag('web', {
      coverage: ['web/**'],
      nodes: [
        node('ui', { zone: 'z', level: 2, paths: ['web/ui/**'], evidence: ev('web/ui/index.js', '1-5') }),
        node('ui-form', { zone: 'z', level: 3, paths: ['web/ui/form/**'], evidence: ev('web/ui/form/form.js', '1-5') }),
        node('api-slice', { zone: 'z', level: 2, paths: ['web/api/**'], evidence: ev('web/api/slice.js', '1-5') }),
      ],
      edges: [
        { id: 'l2-child-file', from: 'ui', to: 'api-slice', type: 'call', desc: 'a', evidence: ev('web/ui/form/form.js', '2-3'), confidence: 'verified' },
        { id: 'l2-own-file', from: 'ui', to: 'api-slice', type: 'call', desc: 'b', evidence: ev('web/ui/index.js', '2-3'), confidence: 'verified' },
        { id: 'l2-to-file', from: 'ui', to: 'api-slice', type: 'call', desc: 'c', evidence: ev('web/api/slice.js', '2-3'), confidence: 'verified' },
      ],
    })],
    meta: META,
  });
  const by = Object.fromEntries(model.edges.map((e) => [e.id, e.confidence]));
  assert.deepEqual(by, { 'l2-child-file': 'verified', 'l2-own-file': 'verified', 'l2-to-file': 'inferred' });
  assert.equal(webRow(model).skipped.count, 1, JSON.stringify(webRow(model).skipped)); // the downgrade counts, the unrun comment check is a note
  assert.match(webRow(model).skipped.reasons[0], /l2-to-file/);
});

test('m52d a broad level-2 caller does not keep a verified edge on a file owned by a level-3 child of the callee or of an unrelated peer; a real child of the caller does', () => {
  const { model } = merge({
    fragments: [frag('web', {
      coverage: ['web/**'],
      nodes: [
        node('app', { zone: 'z', level: 2, paths: ['web/**'], evidence: ev('web/app/main.js', '1-5') }),
        node('app-form', { zone: 'z', level: 3, paths: ['web/app/form/**'], evidence: ev('web/app/form/form.js', '1-5') }),
        node('api', { zone: 'z', level: 2, paths: ['web/api/**'], evidence: ev('web/api/index.js', '1-5') }),
        node('api-slice', { zone: 'z', level: 3, paths: ['web/api/slice/**'], evidence: ev('web/api/slice/x.js', '1-5') }),
        node('other', { zone: 'z', level: 2, paths: ['web/other/**'], evidence: ev('web/other/index.js', '1-5') }),
        node('other-deep', { zone: 'z', level: 3, paths: ['web/other/deep/**'], evidence: ev('web/other/deep/y.js', '1-5') }),
      ],
      edges: [
        { id: 'd-callee-child', from: 'app', to: 'api', type: 'call', desc: 'a', evidence: ev('web/api/slice/x.js', '2-3'), confidence: 'verified' },
        { id: 'd-peer-child', from: 'app', to: 'api', type: 'call', desc: 'b', evidence: ev('web/other/deep/y.js', '2-3'), confidence: 'verified' },
        { id: 'd-own-child', from: 'app', to: 'api', type: 'call', desc: 'c', evidence: ev('web/app/form/form.js', '2-3'), confidence: 'verified' },
        { id: 'd-own-file', from: 'app', to: 'api', type: 'call', desc: 'd', evidence: ev('web/app/main.js', '2-3'), confidence: 'verified' },
        { id: 'd-callee-file', from: 'app', to: 'api', type: 'call', desc: 'e', evidence: ev('web/api/index.js', '2-3'), confidence: 'verified' },
      ],
    })],
    meta: META,
  });
  const by = Object.fromEntries(model.edges.map((e) => [e.id, e.confidence]));
  assert.deepEqual(by, {
    'd-callee-child': 'inferred', 'd-peer-child': 'inferred', 'd-own-child': 'verified', 'd-own-file': 'verified', 'd-callee-file': 'inferred',
  });
});

test('m53 a comma list of lines in fragment evidence merges into one evidence entry per line or range, spaces trimmed, and the model validates', () => {
  const { model } = merge({
    fragments: [frag('web', {
      coverage: ['web/**'],
      nodes: [
        node('app', { zone: 'z', level: 2, paths: ['web/**'], evidence: [{ path: 'web/app.js', lines: '3-5, 9' }] }),
        node('api', { zone: 'z', level: 2, paths: ['web/api/**'], evidence: ev('web/api/index.js', '1-5') }),
      ],
      edges: [{ id: 'e1', from: 'app', to: 'api', type: 'call', desc: 'x', confidence: 'inferred', evidence: [{ path: 'web/app.js', lines: '17,81' }] }],
    })],
    meta: META,
  });
  assert.deepEqual(model.edges[0].evidence, [{ path: 'web/app.js', lines: '17' }, { path: 'web/app.js', lines: '81' }]);
  const app = model.nodes.find((n) => n.id === 'app');
  assert.deepEqual(app.evidence, [{ path: 'web/app.js', lines: '3-5' }, { path: 'web/app.js', lines: '9' }]);
  const v = validate(model);
  assert.deepEqual(v.findings, []);
  assert.equal(v.ok, true);
});

test('m53b an unparseable lines value drops only that evidence, with a recorded skip reason, and the build completes', () => {
  const { model } = merge({
    fragments: [frag('web', {
      coverage: ['web/**'],
      nodes: [
        node('app', { zone: 'z', level: 2, paths: ['web/**'], evidence: ev('web/app.js', '1-5') }),
        node('api', { zone: 'z', level: 2, paths: ['web/api/**'], evidence: ev('web/api/index.js', '1-5') }),
      ],
      edges: [{
        id: 'e1', from: 'app', to: 'api', type: 'call', desc: 'x', confidence: 'inferred',
        evidence: [{ path: 'web/app.js', lines: '2-3' }, { path: 'web/app.js', lines: 'the handler' }, { path: 'web/app.js', lines: '7, nope, 9' }],
      }],
    })],
    meta: META,
  });
  assert.deepEqual(model.edges[0].evidence, [
    { path: 'web/app.js', lines: '2-3' }, { path: 'web/app.js', lines: '7' }, { path: 'web/app.js', lines: '9' },
  ]);
  const row = model.meta.sources.find((s) => s.area === 'web' && s.skipped);
  assert.ok(row && row.skipped.count >= 2, JSON.stringify(model.meta.sources));
  assert.ok(row.skipped.reasons.some((r) => /the handler/.test(r)), JSON.stringify(row.skipped));
  assert.equal(validate(model).ok, true);
});

test('m53c an edge whose only evidence is unparseable is dropped with a reason, not left evidence-less: the merge still completes', () => {
  const { model } = merge({
    fragments: [frag('web', {
      coverage: ['web/**'],
      nodes: [
        node('app', { zone: 'z', level: 2, paths: ['web/**'], evidence: ev('web/app.js', '1-5') }),
        node('api', { zone: 'z', level: 2, paths: ['web/api/**'], evidence: ev('web/api/index.js', '1-5') }),
      ],
      edges: [{ id: 'e1', from: 'app', to: 'api', type: 'call', desc: 'x', confidence: 'inferred', evidence: [{ path: 'web/app.js', lines: 'somewhere' }] }],
    })],
    meta: META,
  });
  assert.deepEqual(model.edges, []);
  assert.deepEqual(ids(model.nodes), ['api', 'app']);
  const row = model.meta.sources.find((s) => s.area === 'web' && s.skipped);
  assert.ok(row.skipped.reasons.some((r) => /edge e1/.test(r)), JSON.stringify(row.skipped));
  assert.equal(validate(model).ok, true, JSON.stringify(validate(model).findings));
});

// A build over a previous model must not silently carry synthesizer content it did not produce (BUG-71).
const withUserSequences = () => {
  const prev = clone(built().model);
  const seq = (id, extra = {}) => ({
    id, title: id, participants: [{ id: 'ui', label: 'UI', node: 'ui' }, { id: 'svc', label: 'Service', node: 'svc' }],
    steps: [{ m: ['ui', 'svc'], k: 'api', t: 'POST /x', d: 'Creates it', r: ['web/app.js:3'] }], ...extra,
  });
  prev.sequences.push(seq('stale-flow'), seq('locked-flow', { locked: true }), seq('noted-flow', { notes: 'Walked through with the team.' }));
  prev.views.push(
    { id: 'stale-view', title: 'Stale', nodes: ['ui'] },
    { id: 'locked-view', title: 'Locked', nodes: ['ui', 'svc'], locked: true },
    { id: 'pinned-view', title: 'Pinned', nodes: ['svc'], pinned: true },
  );
  return prev;
};

test('m54 a build over a previous model keeps only locked and user-authored sequences and views the new synthesis did not write, drops the rest and reports both counts', () => {
  const prev = withUserSequences();
  const r = merge({ fragments: buildFrags(), previous: prev, synth: readJson(join(FIX, 'synth.json')), meta: META });
  assert.deepEqual(ids(r.model.sequences), ['locked-flow', 'noted-flow', 'place-order']);
  assert.deepEqual(ids(r.model.views), ['locked-view', 'pinned-view', 'system']);
  assert.equal(r.model.sequences.find((s) => s.id === 'noted-flow').notes, 'Walked through with the team.');
  assert.equal(r.model.views.find((v) => v.id === 'pinned-view').pinned, true);
  assert.deepEqual(r.carried, { sequences: 2, views: 2 });
  assert.deepEqual(r.dropped, { sequences: 1, views: 1 });
  assert.equal(validate(r.model).ok, true, JSON.stringify(validate(r.model).findings));
});

test('m54b a build with no synthesizer object drops the unlocked sequences and views too; an update (--areas) keeps what it did not touch and drops nothing', () => {
  const prev = withUserSequences();
  const build = merge({ fragments: buildFrags(), previous: prev, meta: META });
  assert.deepEqual(ids(build.model.sequences), ['locked-flow', 'noted-flow']);
  assert.deepEqual(ids(build.model.views), ['locked-view', 'pinned-view']);
  assert.deepEqual(build.dropped, { sequences: 2, views: 2 });
  const upd = merge({ fragments: loadDir(join(FIX, 'update', 'frags')), previous: prev, areas: ['api', 'web'], meta: {} });
  assert.ok(ids(upd.model.sequences).includes('stale-flow'), 'an update keeps the sequences it did not touch');
  assert.ok(ids(upd.model.views).includes('stale-view'));
  assert.deepEqual(upd.dropped, { sequences: 0, views: 0 });
});

test('m54d keepSynthContent makes a run with --previous and no --areas keep every sequence and view the synthesis did not write, as an update does, and the CLI flag --keep-synth-content does the same', () => {
  const prev = withUserSequences();
  const synth = readJson(join(FIX, 'synth.json'));
  const r = merge({ fragments: buildFrags(), previous: prev, synth, meta: META, keepSynthContent: true });
  assert.ok(ids(r.model.sequences).includes('stale-flow'), 'the unlocked sequence is kept');
  assert.ok(ids(r.model.views).includes('stale-view'), 'the unlocked view is kept');
  assert.deepEqual(r.dropped, { sequences: 0, views: 0 });
  assert.deepEqual(r.carried, { sequences: 3, views: 3 });
  const off = merge({ fragments: buildFrags(), previous: prev, synth, meta: META, keepSynthContent: false });
  assert.deepEqual(off.dropped, { sequences: 1, views: 1 }, 'without the flag a build still drops them');
  assert.match(spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' }).stdout, /--keep-synth-content/);
});

test('m54c a locked sequence or view the synthesizer rewrites keeps its content and yields a conflict', () => {
  const prev = withUserSequences();
  const synth = { sequences: [{ id: 'locked-flow', title: 'Rewritten', participants: [], steps: [] }], views: [{ id: 'locked-view', title: 'Rewritten', nodes: ['ui'] }] };
  const r = merge({ fragments: buildFrags(), previous: prev, synth, meta: META });
  assert.equal(r.model.sequences.find((s) => s.id === 'locked-flow').title, 'locked-flow');
  assert.equal(r.model.views.find((v) => v.id === 'locked-view').title, 'Locked');
  const c = r.conflicts.find((x) => x.ids.includes('locked-flow') && x.ids.includes('locked-view'));
  assert.ok(c && /locked/i.test(c.reason), JSON.stringify(r.conflicts));
});

test('m55 a fragment under the tool-call minimum, or with a node no edge touches, gets one thin-fragment row; no count flags the isolated nodes only, a section is not isolated, and --tool-calls reaches the CLI', () => {
  const e = (id, from, to) => ({ id, from, to, type: 'call', desc: id, evidence: ev(`x/${from}.js`), confidence: 'inferred' });
  const fragments = [
    frag('good', { nodes: [node('g1', { paths: ['g/1/**'] }), node('g2', { paths: ['g/2/**'] })], edges: [e('g1-g2', 'g1', 'g2')] }),
    frag('few', { nodes: [node('f1', { paths: ['f/1/**'] }), node('f2', { paths: ['f/2/**'] })], edges: [e('f1-f2', 'f1', 'f2')] }),
    frag('lone', {
      nodes: [node('l1', { paths: ['l/1/**'] }), node('l2', { paths: ['l/2/**'] }), node('l3', { paths: ['l/3/**'] }),
        node('l3-part', { paths: ['l/3/**'], kind: 'section', level: 3, parent: 'l3', evidence: ev('x/l3.js', '1-2') })],
      edges: [e('l1-l2', 'l1', 'l2')],
    }),
  ];
  const rows = (model) => model.meta.sources.filter((s) => s.type === 'thin-fragment');
  const r = merge({ fragments, meta: META, toolCalls: { good: 6, few: 5, lone: 9 } });
  assert.deepEqual(validate(r.model).findings, []);
  assert.deepEqual(rows(r.model).map((s) => [s.area, s.toolCalls, s.minimum, s.isolated]), [['few', 5, 6, undefined], ['lone', 9, 6, ['l3']]]);
  assert.deepEqual(r.thin.map((s) => s.area), ['few', 'lone'], 'the result lists them');
  assert.match(rows(r.model)[0].note, /5 tool calls, the minimum is 6/);
  // no count: only the isolated nodes flag, and the note says the count is unknown
  const none = merge({ fragments, meta: META });
  assert.deepEqual(rows(none.model).map((s) => [s.area, s.toolCalls, s.isolated]), [['lone', undefined, ['l3']]]);
  assert.match(rows(none.model)[0].note, /tool call count unknown; no edge at l3/);
  // the CLI takes the counts
  const d = tmp();
  mkdirSync(join(d, 'frags'));
  for (const f of fragments) writeFileSync(join(d, 'frags', `${f.area}.json`), JSON.stringify(f));
  const run = cli([join(d, 'frags'), '--out', join(d, 'm.json'), '--commit', 'abc123', '--project', 'shop', '--generated-at', '2026-01-01T00:00:00Z', '--tool-calls', 'few=5,good=7', '--json']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).thin.map((s) => s.area), ['few', 'lone']);
  assert.deepEqual(rows(readJson(join(d, 'm.json'))).map((s) => s.area), ['few', 'lone']);
  assert.equal(cli([join(d, 'frags'), '--out', join(d, 'x.json'), '--tool-calls', 'few=x']).status, 2, 'a count that is not a number is a usage error');
  rmSync(d, { recursive: true, force: true });
});

// BUG-161-n05: a queue `orders` beside a table `orders`, the lines those of tests/fixtures/repos/bookshop
test('m56 a queue named like a table makes queue edges only: no access row comes from its publish and consume lines, and the access rows of the SQL stay', () => {
  const fragments = [
    frag('db', {
      nodes: [node('shop-db', { zone: 'data', kind: 'store', paths: ['db/**'], evidence: ev('db/migrations/002_orders.sql') })],
      entities: [{ id: 'orders', store: 'shop-db', name: 'orders', kind: 'table', fields: [{ name: 'id', type: 'integer', pk: true, provenance: 'declared' }] }],
    }),
    frag('src', { nodes: [
      node('publisher', { paths: ['src/queues/**'], evidence: ev('src/queues/queues.ts', '19-21') }),
      node('repositories', { paths: ['src/repositories/**'], evidence: ev('src/repositories/orders.repository.ts') }),
      node('worker', { kind: 'job', paths: ['src/worker/**'], evidence: ev('src/worker/index.ts') }),
    ] }),
  ];
  const repo = 'src/repositories/orders.repository.ts';
  const slices = (queues) => [
    { area: 'db', stacks: ['sql'], links: [], tables: [], queues: [], sqlTables: ['orders ddl db/migrations/002_orders.sql:9'] },
    { area: 'src', stacks: ['node-backend'], links: [], tables: [], queues, sqlTables: [`orders insert ${repo}:30`, `orders select ${repo}:48`, `orders update ${repo}:71`] },
  ];
  const queues = [{
    name: 'orders', file: 'src/queues/queues.ts', line: 16,
    producers: [{ job: 'order-placed', file: 'src/queues/queues.ts', line: 20 }],
    consumers: [{ handler: 'handleOrderPlaced', file: 'src/worker/index.ts', line: 8 }],
  }];
  const run = (q) => merge({ fragments, extracts: slices(q), meta: META }).model;
  const model = run(queues);
  assert.deepEqual(validate(model).findings, []);
  assert.deepEqual(model.access, [
    { node: 'repositories', entity: 'orders', ops: 'CRU', evidence: ['30', '48', '71'].map((lines) => ({ path: repo, lines })) },
  ]);
  assert.deepEqual(model.access, run([]).access, 'the queue changes no access row');
  assert.deepEqual(
    model.edges.filter((e) => e.type === 'queue').map((e) => `${e.from} > ${e.to} ${e.evidence.map((x) => `${x.path}:${x.lines}`)}`),
    ['publisher > orders-queue src/queues/queues.ts:20', 'worker > orders-queue src/worker/index.ts:8'],
  );
});

// BUG-161-n05, on the fixture itself: the prescan of tests/fixtures/repos/bookshop reads its own src/queues/queues.ts (a queue
// `orders` beside the table `orders`) and src/worker/index.ts, and the merge of that slice makes no access row from them.
test('m56c (BUG-161-n05) the bookshop fixture\'s own queue `orders` and table `orders`: its prescan slice gives queue edges only, and no access row cites the queue or the worker files', async () => {
  const repo = await shopRepo();
  try {
    const queues = repo.slices.flatMap((x) => x.queues ?? []);
    assert.ok(queues.some((q) => q.name === 'orders' && q.file === 'src/queues/queues.ts'), 'the prescan found the queue `orders` in the fixture');
    assert.ok(queues.some((q) => q.name === 'orders' && q.consumers.some((c) => c.file === 'src/worker/index.ts')), 'and the worker that consumes it');
    const fragments = [...shopFrags(), frag('async', { nodes: [
      node('publisher', { paths: ['src/queues/**'], evidence: ev('src/queues/queues.ts', '15-16') }),
      node('worker', { kind: 'job', paths: ['src/worker/**'], evidence: ev('src/worker/index.ts', '1-8') }),
    ] })];
    const { model } = shopMerge(repo, { fragments });
    const rows = model.access.filter((a) => a.entity === 'orders');
    assert.ok(rows.length > 0, 'the SQL still gives the orders table its access rows');
    assert.deepEqual(model.access.filter((a) => a.node === 'publisher' || a.node === 'worker'), [], 'no access row for the publisher or the worker');
    for (const a of model.access) for (const e of a.evidence) assert.ok(!/^src\/(queues|worker)\//.test(e.path), `an access row cites ${e.path}`);
    const queueEdges = model.edges.filter((e) => e.type === 'queue');
    assert.ok(queueEdges.some((e) => e.evidence.some((x) => x.path === 'src/queues/queues.ts')), 'the publish line is a queue edge');
    assert.ok(queueEdges.some((e) => e.evidence.some((x) => x.path === 'src/worker/index.ts')), 'the consume line is a queue edge');
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

// BUG-164-n05: publishOrderPlaced of tests/fixtures/repos/bookshop, called from orders.service.ts
test('m56b a call to a publish helper derives an edge from the caller to the queue at the call line', () => {
  const repo = fileURLToPath(new URL('./fixtures/repos/bookshop/', import.meta.url));
  const fragments = [
    frag('src', { nodes: [
      node('publisher', { paths: ['src/queues/**'], evidence: ev('src/queues/queues.ts', '19-21') }),
      node('orders-service', { paths: ['src/services/orders.service.ts'], evidence: ev('src/services/orders.service.ts', '20-44') }),
      node('catalog-service', { paths: ['src/services/catalog.service.ts'], evidence: ev('src/services/catalog.service.ts') }),
    ] }),
  ];
  const queues = [{
    name: 'orders', file: 'src/queues/queues.ts', line: 16,
    producers: [{ job: 'order-placed', file: 'src/queues/queues.ts', line: 20 }], consumers: [],
  }];
  const extracts = (imports) => [{ area: 'src', stacks: ['node-backend'], links: [], tables: [], queues, imports }];
  const run = (imports, r = repo) => merge({ fragments, extracts: extracts(imports), repo: r, meta: META }).model;
  const imports = ['src/services/orders.service.ts > src/queues/queues.ts'];
  const model = run(imports);
  assert.deepEqual(validate(model).findings, []);
  assert.deepEqual(
    model.edges.filter((e) => e.type === 'queue').map((e) => `${e.from} > ${e.to} ${e.evidence.map((x) => `${x.path}:${x.lines}`)}`),
    ['orders-service > orders-queue src/services/orders.service.ts:42', 'publisher > orders-queue src/queues/queues.ts:20'],
  );
  assert.ok(edgeOf(model, 'orders-service', 'orders-queue', 'queue')[0].async, 'the sender does not wait');
  // no import of the helper's file, or no repository to read the call from: no edge for the caller
  for (const m of [run([]), run(imports, null)]) assert.deepEqual(edgeOf(m, 'orders-service', 'orders-queue', 'queue'), []);
});

// BUG-162: two queue declarations in one file with overlapping evidence ranges
test('m21e two queue nodes with overlapping evidence in one file produce no edge between them; a publish is the edge of the calling component', () => {
  const frags = [
    frag('api', { nodes: [node('api-svc', { zone: 'svc', kind: 'service', paths: ['api/**'] })] }),
    frag('queues', {
      nodes: [
        node('orders-queue', { zone: 'data', kind: 'queue', title: 'orders', paths: ['queues/queues.ts'], evidence: ev('queues/queues.ts', '10-22') }),
        node('emails-queue', { zone: 'data', kind: 'queue', title: 'emails', paths: ['queues/queues.ts'], evidence: ev('queues/queues.ts', '12-26') }),
      ],
    }),
  ];
  const extracts = [
    {
      area: 'queues', stacks: ['node-backend'], links: [], tables: [],
      queues: [
        { name: 'orders', file: 'queues/queues.ts', line: 12, producers: [{ job: 'order-placed', file: 'queues/queues.ts', line: 20 }], consumers: [] },
        { name: 'emails', file: 'queues/queues.ts', line: 13, producers: [{ job: 'send-email', file: 'queues/queues.ts', line: 24 }], consumers: [] },
      ],
    },
    {
      area: 'api', stacks: ['node-backend'], links: [], tables: [],
      queues: [{ name: 'orders', producers: [{ job: 'order-placed', file: 'api/orders.ts', line: 7 }], consumers: [] }],
    },
  ];
  const { model } = merge({ fragments: frags, extracts, meta: META });
  const queueIds = new Set(model.nodes.filter((n) => n.kind === 'queue').map((n) => n.id));
  const between = model.edges.filter((e) => queueIds.has(e.from) && queueIds.has(e.to));
  assert.deepEqual(between.map((e) => `${e.from} > ${e.to}`), [], 'no edge from one queue node to another');
  assert.ok(edgeOf(model, 'api-svc', 'orders-queue', 'queue').length === 1, 'the calling component publishes to the queue');
});

test('m21f a publish line in a file owned only by queue nodes is a skipped reason, and a queue link in a file two queue nodes share starts at the component', () => {
  const queueNodes = [
    node('orders-queue', { zone: 'data', kind: 'queue', title: 'orders', paths: ['queues/queues.ts'], evidence: ev('queues/queues.ts', '10-22') }),
    node('emails-queue', { zone: 'data', kind: 'queue', title: 'emails', paths: ['queues/queues.ts'], evidence: ev('queues/queues.ts', '12-26') }),
  ];
  const queues = [{ name: 'orders', file: 'queues/queues.ts', line: 12, producers: [{ job: 'order-placed', file: 'queues/queues.ts', line: 20 }], consumers: [] }];
  const run = (componentPaths, links) => merge({
    fragments: [
      frag('api', { nodes: [
        node('api-svc', { zone: 'svc', kind: 'service', paths: componentPaths }),
        node('worker-svc', { zone: 'svc', kind: 'service', paths: ['worker/**'] }),
      ] }),
      frag('queues', { nodes: queueNodes }),
    ],
    extracts: [{ area: 'queues', stacks: ['node-backend'], tables: [], queues, links }],
    meta: META,
  }).model;
  const queueIds = new Set(queueNodes.map((n) => n.id));
  const reasons = (model) => model.meta.sources.flatMap((r) => r.skipped?.reasons ?? []);

  // no component covers the file: the publish line is dropped, with a reason, and no edge starts at a queue node
  const bare = run(['api/**'], []);
  assert.deepEqual(bare.edges.filter((e) => queueIds.has(e.from)).map((e) => `${e.from} > ${e.to}`), []);
  assert.ok(reasons(bare).some((r) => /^queue orders producer .*queues\/queues\.ts.*only queue nodes/.test(r)), `a skipped reason names the line: ${JSON.stringify(reasons(bare))}`);

  // a component covers the file too: a queue-kind link in it starts at the component, not at a queue node
  const link = { kind: 'queue', dir: 'out', from: 'queues/queues.ts:20', to: 'worker/jobs.ts:5', via: 'orders', other: 'api' };
  const shared = run(['api/**', 'queues/**'], [link]);
  assert.deepEqual(shared.edges.filter((e) => queueIds.has(e.from)).map((e) => `${e.from} > ${e.to}`), [], 'no edge starts at a queue node');
  assert.equal(edgeOf(shared, 'api-svc', 'orders-queue', 'queue').length, 1, 'the component is the sender');
  assert.equal(edgeOf(shared, 'worker-svc', 'orders-queue', 'queue').length, 1, 'the worker is the receiver');
});

test('m33e an import to a queue file that a broader component glob also covers still resolves to the queue node and is a queue edge', () => {
  const repo = tmp();
  mkdirSync(join(repo, 'api'), { recursive: true });
  writeFileSync(join(repo, 'api', 'orders.ts'), "import { mailQueue } from '../src/queues/mail';\nexport const x = 1;\n");
  const frags = [
    frag('api', { nodes: [node('orders-api', { zone: 'svc', paths: ['api/**'], evidence: ev('api/orders.ts') })] }),
    frag('core', { nodes: [node('core-svc', { zone: 'svc', level: 1, paths: ['src/**'], evidence: ev('src/core.ts') })] }),
    frag('queues', { nodes: [node('mail-queue', { zone: 'data', kind: 'queue', title: 'Mail queue', paths: ['src/queues/mail.ts'], evidence: ev('src/queues/mail.ts') })] }),
  ];
  const extracts = [{ area: 'api', stacks: ['node-backend'], queues: [], links: [{ kind: 'import', dir: 'out', from: 'api/orders.ts', to: 'src/queues/mail.ts', other: 'queues' }] }];
  const { model } = merge({ fragments: frags, extracts, repo, meta: META });
  assert.deepEqual(model.edges.filter((e) => e.from === 'orders-api').map((e) => `${e.type}>${e.to}`), ['queue>mail-queue']);
  rmSync(repo, { recursive: true, force: true });
});

// BUG-163-n05: the compose service, the code's connection and the owner of the migration tables are one database
/** A committed copy of the bookshop fixture, `edit`ed first: {dir, sha, slices}. */
async function shopRepo(edit = () => {}) {
  const { prescan, areaExtracts } = await import('../scripts/prescan.mjs');
  const dir = tmp();
  cpSync(join(REPOS, 'bookshop'), dir, { recursive: true });
  const change = (path, from, to) => {
    const text = readFileSync(join(dir, path), 'utf8');
    assert.ok(text.includes(from), `${path} holds the text the test replaces`);
    writeFileSync(join(dir, path), text.replaceAll(from, to));
  };
  edit({ dir, change });
  for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'init']]) assert.equal(git(dir, ...args).status, 0);
  return { dir, sha: git(dir, 'rev-parse', 'HEAD').stdout.trim(), slices: areaExtracts(await prescan(dir)).map((x) => x.slice) };
}
const shopStore = (id, title, paths, evidence, extra = {}) => node(id, { zone: 'data', kind: 'store', title, paths, evidence, ...extra });
const sqlTo = (id, from, to, path, lines) => ({ id, from, to, type: 'sql', desc: `${from} queries ${to}`, confidence: 'verified', evidence: ev(path, lines) });
const COMPOSE_PG = { path: 'docker-compose.yml', lines: '36-49' };
const POOL = { path: 'src/db/pool.ts', lines: '4' };
const MIGRATION = { path: 'db/migrations/001_catalog.sql', lines: '2-5' };
const TABLES = ['authors', 'books', 'customers', 'inventory', 'order_items', 'orders', 'payments'];
const shopFrags = ({ owner = {}, pool = {} } = {}) => [
  frag('root', { coverage: ['*'], nodes: [
    node('api', { paths: ['src/api/**'], evidence: ev('docker-compose.yml', '3-17') }),
    shopStore('postgres', 'PostgreSQL', [], [COMPOSE_PG]),
  ], edges: [{ id: 'api-starts-after', from: 'api', to: 'postgres', type: 'link', desc: 'waits for it', confidence: 'verified', evidence: ev('docker-compose.yml', '13-15') }] }),
  frag('src', { nodes: [
    node('services', { paths: ['src/services/**'], evidence: ev('src/services/orders.service.ts', '1-4') }),
    node('repositories', { paths: ['src/repositories/**'], evidence: ev('src/repositories/orders.repository.ts', '1') }),
    shopStore('postgres', 'PostgreSQL pool', ['src/db/**'], [POOL], pool),
  ], edges: [sqlTo('services-pool', 'services', 'postgres', 'src/services/orders.service.ts', '1')] }),
  frag('db', { nodes: [shopStore('bookshop-db', 'Bookshop database', ['db/**'], [MIGRATION], owner)] }),
];
const shopMerge = (repo, extra = {}) => {
  const out = merge({ fragments: shopFrags(), extracts: repo.slices, repo: repo.dir, meta: { ...META, commit: repo.sha }, ...extra });
  assert.deepEqual(validate(out.model).findings, []);
  return out;
};
/** The stores of a model that hold a database with tables (the queue's redis is not one). */
const databases = (model) => model.nodes.filter((n) => n.kind === 'store' && n.id !== 'queue').map((n) => n.id).sort();
const tablesOf = (model, id) => model.entities.filter((e) => e.store === id).map((e) => e.name).sort();

test('m57 a compose postgres, the pg pool and the owner of the migrations are one store node: it owns every table and all three evidences, and every edge is re-pointed', async () => {
  const repo = await shopRepo();
  const synth = {
    sequences: [{ id: 'buy', title: 'Buy', participants: [{ id: 's', label: 'Services', node: 'services' }, { id: 'p', label: 'Pool', node: 'postgres-src' }], steps: [{ m: ['s', 'p'], k: 'sql', t: 'insert', d: 'x', r: [] }, { m: ['p', 's'], k: 'sql', t: 'ok', d: 'x', r: [] }] }],
    views: [{ id: 'data', title: 'Data', nodes: ['postgres', 'services', 'postgres-src', 'bookshop-db'] }],
  };
  const { model, renames, conflicts } = shopMerge(repo, { synth });
  assert.deepEqual(databases(model), ['bookshop-db']);
  const db = model.nodes.find((n) => n.id === 'bookshop-db');
  for (const e of [MIGRATION, COMPOSE_PG, POOL]) assert.ok(db.evidence.some((x) => x.path === e.path && x.lines === e.lines), `keeps ${e.path}:${e.lines}`);
  assert.deepEqual(db.paths, ['db/**', 'src/db/**']);
  assert.equal(db.title, 'Bookshop database');
  assert.deepEqual(tablesOf(model, 'bookshop-db'), TABLES);
  assert.equal(model.edges.find((e) => e.id === 'services-pool').to, 'bookshop-db');
  assert.equal(model.edges.find((e) => e.id === 'api-starts-after').to, 'bookshop-db');
  assert.ok(edgeBetween(model, 'api', 'bookshop-db', 'depends'), 'the derived depends_on edge too');
  assert.ok(model.edges.every((e) => e.from !== e.to));
  assert.deepEqual(model.views[0].nodes, ['bookshop-db', 'services']);
  assert.equal(model.sequences[0].participants[1].node, 'bookshop-db');
  assert.deepEqual(renames.filter((r) => r.to === 'bookshop-db').map((r) => r.from).sort(), ['postgres', 'postgres-src']);
  assert.deepEqual(conflicts, []);
  const rows = model.meta.sources.filter((s) => s.area === 'merge' && s.node === 'bookshop-db');
  assert.deepEqual(rows.map((r) => r.joined), [['postgres', 'postgres-src']]);
  assert.ok(!JSON.stringify(model).includes('placeholder'), 'no credential of the compose file reaches the model');
  const again = merge({ fragments: shopFrags().reverse(), extracts: repo.slices.slice().reverse(), repo: repo.dir, synth, meta: { ...META, commit: repo.sha } });
  assert.equal(JSON.stringify(again.model), JSON.stringify(model), 'the same bytes in any input order');
  rmSync(repo.dir, { recursive: true, force: true });
});

test('m57b two databases of different engines stay two nodes, and so does a second database of the same engine', async () => {
  const mysql = '  legacy:\n    image: mysql:8\n    environment:\n      MYSQL_DATABASE: bookshop\n';
  const second = '  reports:\n    image: postgres:17\n    environment:\n      POSTGRES_DB: reports\n';
  const repo = await shopRepo(({ dir, change }) => {
    change('docker-compose.yml', '\nvolumes:\n', `\n${mysql}\n${second}\nvolumes:\n`);
    writeFileSync(join(dir, 'src', 'legacy.ts'), "import mysql from 'mysql2';\nexport const old = mysql.createPool('mysql://root@legacy:3306/bookshop');\n");
    writeFileSync(join(dir, 'src', 'elsewhere.ts'), "import pg from 'pg';\nexport const other = new pg.Pool({ connectionString: 'postgres://u@db.partner.example/bookshop' });\n");
  });
  const fragments = [...shopFrags(), frag('more', { nodes: [
    shopStore('old-pool', 'Legacy pool', ['src/legacy.ts'], ev('src/legacy.ts', '2')),
    shopStore('partner-db', 'Partner database', ['src/elsewhere.ts'], ev('src/elsewhere.ts', '2')),
  ] })];
  const { model } = shopMerge(repo, { fragments });
  assert.deepEqual(databases(model), ['bookshop-db', 'old-pool', 'partner-db', 'reports'], 'mysql joins its own pool only; the partner host is nobody here');
  assert.deepEqual(tablesOf(model, 'bookshop-db'), TABLES);
  assert.ok(model.nodes.find((n) => n.id === 'old-pool').evidence.some((e) => e.path === 'docker-compose.yml'));
  rmSync(repo.dir, { recursive: true, force: true });
});

test('m57c a connection that could be either of two databases joins neither; one whose env names another database of the same server stays apart', async () => {
  const twin = '  standby:\n    image: postgres:17\n    environment:\n      POSTGRES_DB: bookshop\n';
  const either = await shopRepo(({ change }) => {
    change('docker-compose.yml', '\nvolumes:\n', `\n${twin}\nvolumes:\n`);
    change('docker-compose.yml', 'command: node src/worker/index.ts\n    environment:\n      DATABASE_URL: postgres://bookshop:placeholder@postgres:', 'command: node src/worker/index.ts\n    environment:\n      DATABASE_URL: postgres://bookshop:placeholder@standby:');
    change('docker-compose.yml', '      - ./db/migrations:/docker-entrypoint-initdb.d:ro\n', '');
  });
  // R36: not only the ids: the join itself. The connection (the pool, the migrations) is one node that owns the tables, and the
  // compose services that it could not be told from stay nodes of their own, with their own lines, no table and no join row.
  const apart = (m, services) => {
    const { model, renames } = m;
    const node = (id) => model.nodes.find((n) => n.id === id);
    const holds = (id, e) => node(id).evidence.some((x) => x.path === e.path && x.lines === e.lines);
    for (const e of [MIGRATION, POOL]) assert.ok(holds('bookshop-db', e), `bookshop-db keeps ${e.path}:${e.lines}`);
    assert.ok(!holds('bookshop-db', COMPOSE_PG), 'the compose service is not folded into the database of the code');
    assert.deepEqual(tablesOf(model, 'bookshop-db'), TABLES);
    for (const id of services) {
      assert.equal(tablesOf(model, id).length, 0, `${id} owns no table`);
      assert.ok(node(id).evidence.every((e) => e.path === 'docker-compose.yml'), `${id} keeps only its compose lines`);
      assert.ok(!renames.some((r) => r.area === 'merge' && (r.from === id || r.to === id)), `${id} is not joined into another store`);
      assert.ok(!model.meta.sources.some((x) => x.area === 'merge' && x.type === 'normalisation' && (x.node === id || (x.joined ?? []).includes(id))), `no join row names ${id}`);
    }
    assert.ok(holds('postgres', COMPOSE_PG), 'the compose service keeps its own lines');
  };
  const eitherMerge = shopMerge(either);
  assert.ok(databases(eitherMerge.model).includes('postgres'));
  assert.ok(databases(eitherMerge.model).includes('standby'));
  apart(eitherMerge, ['postgres', 'standby']);
  const other = await shopRepo(({ change }) => {
    change('docker-compose.yml', '@postgres:5432/bookshop', '@postgres:5432/billing');
    change('docker-compose.yml', '      - ./db/migrations:/docker-entrypoint-initdb.d:ro\n', '');
  });
  const otherMerge = shopMerge(other);
  assert.ok(databases(otherMerge.model).includes('postgres'));
  apart(otherMerge, ['postgres']);
  for (const r of [either, other]) rmSync(r.dir, { recursive: true, force: true });
});

test('m57d migrations no compose file mounts are joined through the code: the files that query the tables import the pool', async () => {
  const repo = await shopRepo(({ change }) => change('docker-compose.yml', '      - ./db/migrations:/docker-entrypoint-initdb.d:ro\n', ''));
  const fragments = shopFrags();
  fragments[0].nodes[1].evidence = ev('docker-compose.yml', '36-48');
  const { model } = shopMerge(repo, { fragments });
  assert.deepEqual(databases(model), ['bookshop-db']);
  assert.deepEqual(tablesOf(model, 'bookshop-db'), TABLES);
  rmSync(repo.dir, { recursive: true, force: true });
});

test('m57h the stand-in store made for an area with tables and no store gives way to the compose service it is', async () => {
  const repo = await shopRepo();
  const { model } = shopMerge(repo, { fragments: [] });
  assert.deepEqual(databases(model), ['postgres']);
  assert.deepEqual(tablesOf(model, 'postgres'), TABLES);
  rmSync(repo.dir, { recursive: true, force: true });
});

test('m57e a locked or noted store is never dropped: the others join it, and two of them stay apart with a conflict', async () => {
  const repo = await shopRepo();
  const first = shopMerge(repo, { fragments: shopFrags().map((f) => (f.area === 'db' ? { ...f, nodes: [] } : f)), extracts: undefined }).model;
  const authored = (marks) => {
    const previous = clone(first);
    for (const n of previous.nodes) if (marks[n.id]) Object.assign(n, marks[n.id]);
    return previous;
  };
  assert.deepEqual(databases(first), ['postgres', 'postgres-src'], 'without the extracts nothing shows they are one');
  const noted = shopMerge(repo, { previous: authored({ 'postgres-src': { notes: 'ask the data team' } }) });
  assert.deepEqual(databases(noted.model), ['postgres-src'], 'the noted node stays, though another owns the tables');
  assert.equal(noted.model.nodes.find((n) => n.id === 'postgres-src').notes, 'ask the data team');
  assert.deepEqual(tablesOf(noted.model, 'postgres-src'), TABLES);
  const both = shopMerge(repo, { previous: authored({ 'postgres-src': { notes: 'ask the data team' }, postgres: { locked: true } }) });
  assert.deepEqual(databases(both.model), ['postgres', 'postgres-src']);
  assert.equal(both.model.nodes.find((n) => n.id === 'postgres').locked, true);
  assert.equal(both.conflicts.filter((c) => c.ids.join() === 'postgres,postgres-src').length, 1, JSON.stringify(both.conflicts));
  rmSync(repo.dir, { recursive: true, force: true });
});

test('m57f an update of one area leaves the joined node whole, and a second build over a locked joined node is no disagreement', async () => {
  const repo = await shopRepo();
  const { model } = shopMerge(repo);
  const entries = (m) => m.nodes.find((n) => n.id === 'bookshop-db').evidence.map((e) => `${e.path}:${e.lines}`).sort();
  for (const area of ['root', 'src', 'db']) {
    const updated = shopMerge(repo, { previous: model, areas: [area], fragments: shopFrags().filter((f) => f.area === area) }).model;
    assert.deepEqual(databases(updated), ['bookshop-db'], area);
    assert.deepEqual(entries(updated), entries(model), area);
    assert.deepEqual(tablesOf(updated, 'bookshop-db'), TABLES, area);
  }
  // the pool moved to another line: the old cite goes with the old content, the other areas' stay
  const moved = shopFrags().filter((f) => f.area === 'src');
  moved[0].nodes[2].evidence = ev('src/db/pool.ts', '4-5');
  const after = entries(shopMerge(repo, { previous: model, areas: ['src'], changed: ['src/db/pool.ts'], fragments: moved }).model);
  assert.ok(after.includes('src/db/pool.ts:4-5') && !after.includes('src/db/pool.ts:4') && after.includes('docker-compose.yml:36-49'), after.join());
  const locked = clone(model);
  locked.nodes.find((n) => n.id === 'bookshop-db').locked = true;
  const rebuilt = shopMerge(repo, { previous: locked });
  assert.deepEqual(rebuilt.conflicts, []);
  assert.deepEqual(rebuilt.model.nodes.find((n) => n.id === 'bookshop-db'), locked.nodes.find((n) => n.id === 'bookshop-db'));
  rmSync(repo.dir, { recursive: true, force: true });
});

test('m57g without a repository to read, a join needs the extracts alone to show it, and the connections left unread are said', async () => {
  const repo = await shopRepo();
  const { model } = merge({ fragments: shopFrags(), extracts: repo.slices, meta: META });
  assert.deepEqual(databases(model), ['bookshop-db', 'postgres-src'], 'the mounted migrations are shown by the extract, the pool is not');
  assert.equal(model.meta.sources.filter((s) => s.area === 'merge' && /connections not read: no --repo\/commit/.test(s.note)).length, 1);
  rmSync(repo.dir, { recursive: true, force: true });
});

// BUG-166-n05: the joined database is titled and described as the database, not as one table group
const groupFrags = (withCompose) => [
  frag('root', { coverage: ['*'], nodes: [
    node('api', { paths: ['src/api/**'], evidence: ev('docker-compose.yml', '3-17') }),
    ...(withCompose ? [shopStore('postgres', 'PostgreSQL', [], [COMPOSE_PG], { role: 'The PostgreSQL service of the compose file.' })] : []),
  ] }),
  frag('db', { nodes: [
    shopStore('catalog-schema', 'Catalog schema', ['db/migrations/001_catalog.sql'], ev('db/migrations/001_catalog.sql', '2-5'), { role: 'The catalog tables.' }),
    shopStore('orders-schema', 'Orders schema', ['db/migrations/002_orders.sql'], ev('db/migrations/002_orders.sql', '2-5'), { role: 'The orders tables.' }),
    shopStore('payments-schema', 'Payments schema', ['db/migrations/003_payments.sql'], ev('db/migrations/003_payments.sql', '2-5'), { role: 'The payments tables.' }),
  ] }),
];

test('m57i three migration-table store nodes and a compose PostgreSQL store join into one node titled and described as the database, not as one table group', async () => {
  const repo = await shopRepo();
  const { model } = shopMerge(repo, { fragments: groupFrags(true) });
  const [id] = databases(model);
  assert.equal(databases(model).length, 1);
  assert.deepEqual(tablesOf(model, id), TABLES);
  const db = model.nodes.find((n) => n.id === id);
  assert.equal(db.title, 'PostgreSQL', 'the compose service\'s node names the database');
  assert.equal(db.role, 'The PostgreSQL service of the compose file.');
  assert.ok(!/catalog|orders|payments/i.test(`${db.title} ${db.role}`), 'neither title nor role is one table group');
  // no compose service at all: the connection's node joins the table owners and the role names every table group
  const code = await shopRepo(({ dir }) => rmSync(join(dir, 'docker-compose.yml')));
  const frags = groupFrags(false);
  frags.push(frag('src', { nodes: [shopStore('pg-pool', 'PostgreSQL pool', ['src/db/**'], [POOL])] }));
  const bare = shopMerge(code, { fragments: frags }).model;
  assert.equal(databases(bare).length, 1, databases(bare).join());
  const one = bare.nodes.find((n) => n.id === databases(bare)[0]);
  assert.notEqual(one.title, 'Catalog schema');
  for (const g of ['Catalog schema', 'Orders schema', 'Payments schema']) assert.ok(one.role.includes(g), `the role names ${g}: ${one.role}`);
  rmSync(code.dir, { recursive: true, force: true });
  rmSync(repo.dir, { recursive: true, force: true });
});

// BUG-167-n05: edges that share from, to and type after a store join are one edge
test('m57j deploy edges to three joined stores collapse to one edge carrying their evidence, with a normalisation row', async () => {
  const repo = await shopRepo();
  const frags = groupFrags(true);
  const deploy = (id, to, lines) => ({ id, from: 'api', to, type: 'deploy', desc: `api deploys ${to}`, confidence: 'verified', evidence: ev('docker-compose.yml', lines) });
  frags[0].edges = [
    deploy('api-deploy-catalog', 'catalog-schema', '3-5'),
    deploy('api-deploy-orders', 'orders-schema', '6-8'),
    deploy('api-deploy-payments', 'payments-schema', '9-11'),
  ];
  // R41: the sql edges of the repositories, each of which reads two of the stores that are joined, collapse the same way
  const repos = [['catalog', 'catalog-schema', 'payments-schema'], ['orders', 'orders-schema', 'catalog-schema'], ['payments', 'payments-schema', 'orders-schema']];
  const REPO_LINES = ['5-6', '8-9'];
  frags[0].nodes.push(...repos.map(([r]) => node(`${r}-repository`, { paths: [`src/repositories/${r}.repository.ts`], evidence: ev(`src/repositories/${r}.repository.ts`, '1-2') })));
  frags[0].edges.push(...repos.flatMap(([r, ...stores]) => stores.map((to, i) => sqlTo(`${r}-repository-sql-${to}`, `${r}-repository`, to, `src/repositories/${r}.repository.ts`, REPO_LINES[i]))));
  const { model } = shopMerge(repo, { fragments: frags });
  const [db] = databases(model);
  assert.equal(databases(model).length, 1);
  for (const [r] of repos) {
    const path = `src/repositories/${r}.repository.ts`;
    const sql = model.edges.filter((e) => e.from === `${r}-repository` && e.to === db && e.type === 'sql');
    assert.equal(sql.length, 1, `${r}-repository: ${sql.map((e) => e.id).join()}`);
    assert.equal(model.edges.filter((e) => e.from === `${r}-repository` && e.type === 'sql').length, 1, `${r}-repository has one sql edge, to the database`);
    for (const lines of REPO_LINES) assert.ok(sql[0].evidence.some((x) => x.path === path && x.lines === lines), `keeps ${path}:${lines}`);
    const sqlRow = model.meta.sources.find((x) => x.area === 'merge' && x.type === 'normalisation' && x.edge === sql[0].id);
    assert.ok(sqlRow, `a normalisation row names the surviving sql edge of ${r}-repository`);
    assert.equal(sqlRow.merged.length, 1);
  }
  const deploys = model.edges.filter((e) => e.from === 'api' && e.to === db && e.type === 'deploy');
  assert.equal(deploys.length, 1, deploys.map((e) => e.id).join());
  assert.equal(model.edges.filter((e) => e.type === 'deploy').length, 1);
  for (const lines of ['3-5', '6-8', '9-11']) assert.ok(deploys[0].evidence.some((x) => x.path === 'docker-compose.yml' && x.lines === lines), `keeps docker-compose.yml:${lines}`);
  const row = model.meta.sources.find((s) => s.area === 'merge' && s.type === 'normalisation' && s.edge === deploys[0].id);
  assert.ok(row, 'a normalisation row names the surviving edge');
  assert.equal(row.merged.length, 2);
  const keys = model.edges.map((e) => `${e.from}\u0000${e.type}\u0000${e.to}`);
  assert.equal(new Set(keys).size, keys.length, 'one edge per from, to and type');
  rmSync(repo.dir, { recursive: true, force: true });
});

// BUG-171-n05: one edge per from, to and type across areas; an area's own edges stay as it wrote them
test('m57k two areas\' deploy edges between the same nodes collapse to one carrying both evidences, and two edges of one area stay', () => {
  const a = node('a', { paths: ['a/**'], evidence: ev('a/a.js') });
  const b = node('b', { paths: ['b/**'], evidence: ev('b/b.js') });
  const c = node('c', { paths: ['c/**'], evidence: ev('c/c.js') });
  const edge = (id, from, to, type, lines) => ({ id, from, to, type, desc: `${from} ${type} ${to}`, confidence: 'verified', evidence: ev(`${from}/${from}.js`, lines) });
  const frags = [
    frag('one', { nodes: [a, b], edges: [edge('a-deploy-b', 'a', 'b', 'deploy', '1-2'), edge('a-deploy-b-again', 'a', 'b', 'deploy', '3-4'), edge('a-calls-b', 'a', 'b', 'calls', '5-6')] }),
    frag('two', { nodes: [c], edges: [{ ...edge('b-deployed-by-a', 'a', 'b', 'deploy', '7-8'), async: true }] }),
  ];
  const { model } = merge({ fragments: frags, meta: META });
  const deploys = model.edges.filter((e) => e.from === 'a' && e.to === 'b' && e.type === 'deploy');
  assert.equal(deploys.length, 2, deploys.map((e) => e.id).join());
  assert.ok(!model.edges.some((e) => e.id === 'b-deployed-by-a'), 'the second area\'s edge is folded away');
  const kept = deploys.find((e) => e.id === 'a-deploy-b');
  assert.ok(kept, 'the first id survives');
  for (const lines of ['1-2', '7-8']) assert.ok(kept.evidence.some((x) => x.lines === lines), `keeps lines ${lines}`);
  assert.equal(kept.async, true);
  assert.ok(deploys.some((e) => e.id === 'a-deploy-b-again' && e.evidence.length === 1 && e.evidence[0].lines === '3-4'), 'the same area\'s own second edge is untouched');
  const row = model.meta.sources.find((s) => s.area === 'merge' && s.type === 'normalisation' && s.edge === 'a-deploy-b');
  assert.ok(row, 'a normalisation row names the surviving edge');
  assert.deepEqual(row.merged, ['b-deployed-by-a']);
  assert.ok(model.edges.some((e) => e.id === 'a-calls-b'), 'an edge of another type stays');
});

// BUG-172-n05: a queue is linked to the broker service its connection names
const brokerEdges = (model) => model.edges.filter((e) => e.from.endsWith('-queue') && e.to === 'queue').sort((a, b) => a.from.localeCompare(b.from));

test('m57l a queue file opening its queues on the host QUEUE_HOST names gets an edge from each queue node to the compose broker service node', async () => {
  const repo = await shopRepo();
  const { model } = shopMerge(repo);
  const broker = model.nodes.find((n) => n.id === 'queue');
  assert.ok(broker && broker.kind === 'store', 'the compose redis service is a node');
  const edges = brokerEdges(model);
  assert.deepEqual(edges.map((e) => `${e.from} > ${e.to} ${e.type}`), ['emails-queue > queue depends', 'orders-queue > queue depends']);
  for (const e of edges) {
    assert.equal(e.confidence, 'verified');
    assert.ok(e.evidence.some((x) => x.path === 'src/queues/queues.ts' && /^1[67]$/.test(x.lines)), `cited at the connection: ${JSON.stringify(e.evidence)}`);
  }
  const again = merge({ fragments: shopFrags().reverse(), extracts: repo.slices.slice().reverse(), repo: repo.dir, meta: { ...META, commit: repo.sha } });
  assert.equal(JSON.stringify(again.model), JSON.stringify(model), 'the same bytes in any input order');
  // without a repository to read the connection is not read, and nothing is guessed
  assert.deepEqual(brokerEdges(merge({ fragments: shopFrags(), extracts: repo.slices, meta: META }).model), []);
  rmSync(repo.dir, { recursive: true, force: true });
});

test('m57m a queue connection naming a host that is no compose broker, or two brokers, gets no broker edge', async () => {
  const elsewhere = await shopRepo(({ change }) => change('docker-compose.yml', 'QUEUE_HOST: queue', 'QUEUE_HOST: cache.internal'));
  assert.deepEqual(brokerEdges(shopMerge(elsewhere).model), [], 'a host that names no service');
  // the api names the broker and the worker names a host elsewhere: the connection is not shown to be the broker's
  const split = await shopRepo(({ change }) => change('docker-compose.yml', 'QUEUE_HOST: queue\n      MAIL', 'QUEUE_HOST: cache.internal\n      MAIL'));
  assert.deepEqual(brokerEdges(shopMerge(split).model), [], 'one value names the broker and another does not');
  rmSync(elsewhere.dir, { recursive: true, force: true });
  rmSync(split.dir, { recursive: true, force: true });
});

// --- merge edge cases from the P23 phase review (R39, R40, R43, R54)

// R39: only a node whose cited range holds the compose database's whole block stands for the compose service
test('m57n a join\'s compose service node is the one whose evidence holds the compose block, not a node that touches it by a line', async () => {
  const repo = await shopRepo();
  const frags = groupFrags(true);
  // the catalog tables' node also cites the first lines of the postgres block: it overlaps the block, it does not hold it
  const catalog = frags[1].nodes.find((n) => n.id === 'catalog-schema');
  catalog.evidence = [...catalog.evidence, { path: COMPOSE_PG.path, lines: '36-37' }];
  const { model } = shopMerge(repo, { fragments: frags });
  const [id] = databases(model);
  assert.equal(databases(model).length, 1);
  const db = model.nodes.find((n) => n.id === id);
  assert.equal(db.title, 'PostgreSQL', 'titled after the node that holds the block');
  assert.equal(db.role, 'The PostgreSQL service of the compose file.');
  rmSync(repo.dir, { recursive: true, force: true });
});

// R40: a folded edge is verified when any edge folded into it is
test('m57o folding an inferred edge and a verified edge keeps verified, in the fold after a store join and in the fold across areas', async () => {
  const kind = (e) => ({ ...e, confidence: 'inferred' });
  // across areas: the lowest id is the inferred one
  const a = node('a', { paths: ['a/**'], evidence: ev('a/a.js') });
  const b = node('b', { paths: ['b/**'], evidence: ev('b/b.js') });
  const edge = (id, lines) => ({ id, from: 'a', to: 'b', type: 'deploy', desc: 'a deploys b', confidence: 'verified', evidence: ev('a/a.js', lines) });
  const across = merge({ fragments: [frag('one', { nodes: [a, b], edges: [kind(edge('a-deploy-b', '1-2'))] }), frag('two', { edges: [edge('b-deployed-by-a', '7-8')] })], meta: META }).model;
  const folded = across.edges.filter((e) => e.type === 'deploy');
  assert.equal(folded.length, 1);
  assert.equal(folded[0].id, 'a-deploy-b');
  assert.equal(folded[0].confidence, 'verified', 'the inferred keeper took the verified edge\'s confidence');
  const both = merge({ fragments: [frag('one', { nodes: [a, b], edges: [kind(edge('a-deploy-b', '1-2'))] }), frag('two', { edges: [kind(edge('b-deployed-by-a', '7-8'))] })], meta: META }).model;
  assert.equal(both.edges.find((e) => e.type === 'deploy').confidence, 'inferred', 'two inferred edges stay inferred');
  // after a store join: the lowest id (api-deploy-catalog) is inferred
  const repo = await shopRepo();
  const frags = groupFrags(true);
  const deploy = (id, to, lines, confidence) => ({ id, from: 'api', to, type: 'deploy', desc: `api deploys ${to}`, confidence, evidence: ev('docker-compose.yml', lines) });
  frags[0].edges = [
    deploy('api-deploy-catalog', 'catalog-schema', '3-5', 'inferred'),
    deploy('api-deploy-orders', 'orders-schema', '6-8', 'verified'),
    deploy('api-deploy-payments', 'payments-schema', '9-11', 'inferred'),
  ];
  const { model } = shopMerge(repo, { fragments: frags });
  const deploys = model.edges.filter((e) => e.type === 'deploy');
  assert.equal(deploys.length, 1, deploys.map((e) => e.id).join());
  assert.equal(deploys[0].id, 'api-deploy-catalog');
  assert.equal(deploys[0].confidence, 'verified');
  rmSync(repo.dir, { recursive: true, force: true });
});

// R43: the entry point is a path in the image, resolved to the repo before it is compared
test('m57p a Dockerfile entry point under its WORKDIR or its build context matches the app node that runs it', () => {
  const slices = (image, build = { context: '.', dockerfile: 'Dockerfile' }, file = 'Dockerfile') => [{
    area: 'root',
    images: [{ base: 'node:22-alpine', stages: 1, ports: [], command: `node ${image.entrypoint}`, file, line: 2, lines: '2-10', ...image }],
    services: [{ name: 'api', build, ports: [], volumes: [], dependsOn: [], envKeys: [], file: 'docker-compose.yml', line: 3, lines: '3-6' }],
  }];
  const ids = (extracts, fragments = [runsFrag()]) => merge({ fragments, extracts, meta: META }).model.nodes.map((n) => n.id);
  // an absolute entry point under the WORKDIR, and a relative one that the WORKDIR puts in the app's directory
  assert.deepEqual(ids(slices({ entrypoint: '/app/src/api/server.ts', workdir: '/app' })), ['api-server'], 'absolute, under WORKDIR /app');
  assert.deepEqual(ids(slices({ entrypoint: 'server.ts', workdir: '/app/src/api' })), ['api-server'], 'relative to a WORKDIR deeper in the image');
  // a build context below the repo root: the image's src/api/server.ts is the repo's services/api/src/api/server.ts
  const ctx = [runsFrag({ paths: ['services/api/src/**'], evidence: ev('services/api/src/api/server.ts', '1-20') })];
  assert.deepEqual(ids(slices({ entrypoint: 'src/api/server.ts', file: 'services/api/Dockerfile' }, { context: 'services/api', dockerfile: 'services/api/Dockerfile' }, 'services/api/Dockerfile'), ctx), ['api-server'], 'under the build context');
  // an entry point elsewhere in the image is no match for the app node, and the service is made
  assert.deepEqual(ids(slices({ entrypoint: '/opt/other/server.ts', workdir: '/opt/other' })).sort(), ['api', 'api-server']);
});

test('m57p2 a Dockerfile entry point whose bare file name matches an unrelated root node binds no service to it', () => {
  const extracts = [{
    area: 'root',
    images: [{ base: 'node:22-alpine', stages: 1, ports: [], command: 'node /app/server.ts', entrypoint: '/app/server.ts', workdir: '/app', file: 'Dockerfile', line: 2, lines: '2-10' }],
    services: [{ name: 'api', build: { context: '.', dockerfile: 'Dockerfile' }, ports: [], volumes: [], dependsOn: [], envKeys: [], file: 'docker-compose.yml', line: 3, lines: '3-6' }],
  }];
  // an app node at the repo root that happens to be named server.ts: the tail `server.ts` of /app/server.ts is no evidence of it
  const unrelated = frag('root', { coverage: ['*'], nodes: [node('root-server', { kind: 'app', paths: ['server.ts'], evidence: ev('server.ts', '1-20') })] });
  const { model } = merge({ fragments: [unrelated], extracts, meta: META });
  assert.deepEqual(model.nodes.map((n) => n.id).sort(), ['api', 'root-server'], 'the service is made, not bound to the root node');
  // the tail with two segments still binds: /app/src/server.ts is src/server.ts in the repo
  const related = frag('root', { coverage: ['*'], nodes: [node('src-server', { kind: 'app', paths: ['src/**'], evidence: ev('src/server.ts', '1-20') })] });
  const bound = merge({ fragments: [related], extracts: [{ ...extracts[0], images: [{ ...extracts[0].images[0], entrypoint: '/app/src/server.ts' }] }], meta: META }).model;
  assert.deepEqual(bound.nodes.map((n) => n.id), ['src-server']);
});

test('m57q the WORKDIR of the Dockerfile read at the commit resolves the entry point', async () => {
  const dir = tmp();
  mkdirSync(join(dir, 'src', 'api'), { recursive: true });
  writeFileSync(join(dir, 'Dockerfile'), 'FROM node:22-alpine\nWORKDIR /app/src/api\nCMD ["node", "server.ts"]\n');
  writeFileSync(join(dir, 'src', 'api', 'server.ts'), Array.from({ length: 20 }, (_, i) => `// line ${i + 1}`).join('\n') + '\n');
  for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'init']]) assert.equal(git(dir, ...args).status, 0);
  const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  const extracts = [{
    area: 'root',
    images: [{ base: 'node:22-alpine', stages: 1, ports: [], command: 'node server.ts', entrypoint: 'server.ts', file: 'Dockerfile', line: 1, lines: '1-3' }],
    services: [{ name: 'api', build: { context: '.', dockerfile: 'Dockerfile' }, ports: [], volumes: [], dependsOn: [], envKeys: [], file: 'docker-compose.yml', line: 3, lines: '3-6' }],
  }];
  const { model } = merge({ fragments: [runsFrag()], extracts, repo: dir, meta: { ...META, commit: sha } });
  assert.deepEqual(model.nodes.map((n) => n.id), ['api-server']);
  rmSync(dir, { recursive: true, force: true });
});

// R69: prescan compacts null away from its rows, so a Dockerfile with no WORKDIR (or a $ one) must still carry `workdir: null`:
// merge.mjs takes it as the answer, and does not read the Dockerfile a second time at the commit to look for one
test('m57q2 a compacted prescan row of a Dockerfile with no WORKDIR, or a $ WORKDIR, resolves its entry point without a second read of the Dockerfile', async () => {
  const { prescan, areaExtracts } = await import('../scripts/prescan.mjs');
  for (const scanned of ['FROM node:22-alpine\nCMD ["node", "server.ts"]\n', 'FROM node:22-alpine\nWORKDIR ${APP_HOME}\nCMD ["node", "server.ts"]\n']) {
    const dir = tmp();
    mkdirSync(join(dir, 'src', 'api'), { recursive: true });
    writeFileSync(join(dir, 'docker-compose.yml'), 'services:\n  api:\n    build:\n      context: .\n      dockerfile: Dockerfile\n');
    writeFileSync(join(dir, 'Dockerfile'), scanned);
    writeFileSync(join(dir, 'src', 'api', 'server.ts'), Array.from({ length: 20 }, (_, i) => `// line ${i + 1}`).join('\n') + '\n');
    assert.equal(git(dir, 'init', '-q').status, 0);
    const slices = areaExtracts(await prescan(dir)).map((x) => x.slice);
    const image = slices.flatMap((x) => x.images ?? [])[0];
    assert.equal(image.entrypoint, 'server.ts');
    assert.ok('workdir' in image && image.workdir === null, `the compacted row keeps its null workdir: ${JSON.stringify(image)}`);
    // the Dockerfile at the commit differs from the one scanned: a second read of it would find a WORKDIR the scan did not
    writeFileSync(join(dir, 'Dockerfile'), 'FROM node:22-alpine\nWORKDIR /app/src/api\nCMD ["node", "server.ts"]\n');
    for (const args of [['add', '-A'], ['commit', '-q', '-m', 'init']]) assert.equal(git(dir, ...args).status, 0);
    const meta = { ...META, commit: git(dir, 'rev-parse', 'HEAD').stdout.trim() };
    const ids = (extracts) => merge({ fragments: [runsFrag()], extracts, repo: dir, meta }).model.nodes.map((n) => n.id).sort();
    assert.deepEqual(ids(slices), ['api', 'api-server'], 'the scan found no WORKDIR: the entry point is /server.ts and binds no app node');
    // the control: a row without the key (an older extract) is resolved from the Dockerfile at the commit
    const older = slices.map((x) => ({ ...x, images: (x.images ?? []).map(({ workdir, ...rest }) => rest) }));
    assert.deepEqual(ids(older), ['api-server'], 'a row with no workdir key reads the Dockerfile at the commit');
    rmSync(dir, { recursive: true, force: true });
  }
});

// R78: an image row with no workdir key (an older extract) is resolved from the Dockerfile at the commit, and workdirOf
// skips a WORKDIR holding $ (the variable is not known) and joins a relative one onto the absolute one before it
test('m57q3 an older image row with no workdir key resolves a $ WORKDIR from the image root, and an absolute then a relative WORKDIR under it', () => {
  const run = (dockerfile, entrypoint, appFile) => {
    const dir = tmp();
    writeFileSync(join(dir, 'Dockerfile'), dockerfile);
    mkdirSync(dirname(join(dir, appFile)), { recursive: true });
    writeFileSync(join(dir, appFile), Array.from({ length: 20 }, (_, i) => `// line ${i + 1}`).join('\n') + '\n');
    for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'init']]) assert.equal(git(dir, ...args).status, 0);
    const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
    const extracts = [{
      area: 'root',
      images: [{ base: 'node:22-alpine', stages: 1, ports: [], command: `node ${entrypoint}`, entrypoint, file: 'Dockerfile', line: 1, lines: `1-${dockerfile.trimEnd().split('\n').length}` }],
      services: [{ name: 'web', build: { context: '.', dockerfile: 'Dockerfile' }, ports: [], volumes: [], dependsOn: [], envKeys: [], file: 'docker-compose.yml', line: 3, lines: '3-6' }],
    }];
    assert.ok(!('workdir' in extracts[0].images[0]), 'the row has no workdir key');
    const fragments = [frag('root', { coverage: ['*'], nodes: [node('the-app', { kind: 'app', paths: [appFile], evidence: ev(appFile, '1-20') })] })];
    const ids = merge({ fragments, extracts, repo: dir, meta: { ...META, commit: sha } }).model.nodes.map((n) => n.id).sort();
    rmSync(dir, { recursive: true, force: true });
    return ids;
  };
  // WORKDIR $APP_HOME is skipped: ./server.ts is the image root's /server.ts, which is the app node's server.ts. Were the
  // $ one taken as a directory, the path would be /$APP_HOME/server.ts and bind no node
  assert.deepEqual(run('FROM node:22-alpine\nWORKDIR $APP_HOME\nCMD ["node", "./server.ts"]\n', './server.ts', 'server.ts'), ['the-app'], 'a $ WORKDIR is not a directory: the entry point resolves from the image root');
  assert.deepEqual(run('FROM node:22-alpine\nWORKDIR ${APP_HOME}\nCMD ["node", "./server.ts"]\n', './server.ts', 'server.ts'), ['the-app'], 'the braced form is skipped too');
  // WORKDIR /srv then a relative WORKDIR app is /srv/app (not /app), so server.ts is srv/app/server.ts in the image
  assert.deepEqual(run('FROM node:22-alpine\nWORKDIR /srv\nWORKDIR app\nCMD ["node", "server.ts"]\n', 'server.ts', 'srv/app/server.ts'), ['the-app'], 'a relative WORKDIR is joined onto the absolute one before it');
  // the control: the same Dockerfile does not bind a node that lives at the repo's server.ts
  assert.deepEqual(run('FROM node:22-alpine\nWORKDIR /srv\nWORKDIR app\nCMD ["node", "server.ts"]\n', 'server.ts', 'other/server.ts'), ['the-app', 'web'], 'an unrelated node is not bound');
});

// R54: sys and performance_schema are a catalogue only on the engines that make them one
test('m57r a table in a project schema named sys on PostgreSQL is an entity, and on MySQL or SQL Server it is the catalogue', () => {
  const run = (image) => {
    const extracts = sqlExtracts();
    extracts[0].services = [{ name: 'db', image, ports: [], volumes: [], dependsOn: [], envKeys: [], file: 'docker-compose.yml', line: 3, lines: '3-6' }];
    extracts[0].sqlTables = ['sys.accounts select app/stock.py:30', 'performance_schema.events select app/stock.py:31', 'information_schema.tables select app/stock.py:32', 'pg_class select app/stock.py:33'];
    const { model } = sqlMerged({ extracts });
    assert.deepEqual(validate(model).findings, []);
    return model.entities.map((e) => e.name).filter((n) => n !== 'shelves').sort(); // shelves: the extract's declared table
  };
  assert.deepEqual(run('postgres:17'), ['performance_schema.events', 'sys.accounts'], 'a project schema named sys is a schema of tables; information_schema and pg_class stay the catalogue');
  assert.deepEqual(run('mysql:8'), [], 'MySQL keeps sys and performance_schema as its catalogue');
  assert.deepEqual(run('mcr.microsoft.com/mssql/server:2022'), ['performance_schema.events'], 'SQL Server\'s catalogue is sys, not performance_schema');
});
