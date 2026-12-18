// Pure, deterministic model builders for the layout tests (moved out of tests/layout.test.mjs, P22) and the golden snapshots of the
// grouped layouts under tests/fixtures/layout/. Every builder returns a fresh model; none reads the clock, the environment or a random
// source (the "random" choices are LCGs with a fixed seed).
//
//   node tests/helpers/layout-fixtures.mjs --write    regenerates tests/fixtures/layout/<name>.layout.json
//
// The snapshots are rewritten only by that command, never by a test.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MODEL = fileURLToPath(new URL('../fixtures/golden/architecture.model.json', import.meta.url));
const model = JSON.parse(readFileSync(MODEL, 'utf8'));
const clone = (x) => JSON.parse(JSON.stringify(x));

export const HUB_SEED = 5; // the first LCG seed of the hub fixture
export const HUB_SEED_2 = 11; // the second: the same hub shape with other imports, so invariants run over more than one hub

export const FEATURES = ['account-settings', 'administration', 'analytics-dashboard', 'billing-invoices', 'product-catalog', 'checkout-flow',
  'notifications-inbox', 'order-management', 'reports-dashboard', 'search-results', 'user-onboarding'];
export const hubModel = (lcgSeed = HUB_SEED) => {
  const m = clone(model);
  m.zones = m.zones.filter((z) => ['zb-web', 'zs-backend', 'zs-api', 'zd-stores', 'zx-partners'].includes(z.id));
  const node = (id, zone, kind, paths) => ({ id, zone, kind, level: 3, title: id, sub: [], role: `the ${id} module`, facts: [],
    evidence: [{ path: paths[0] ? paths[0].replace('**', 'index.ts') : `vendor/${id}.ts`, lines: '1' }], paths });
  const folder = (f, n) => Array.from({ length: n }, (_, j) => node(`${f}-m${j}`, 'zb-web', 'module', [`src/${f}/m${j}/**`]));
  const feats = Object.fromEntries(FEATURES.map((f) => [f, folder(f, 4)]));
  const shared = folder('shared', 11), core = folder('core', 11);
  const api = ['orders', 'billing', 'reports', 'admin', 'auth', 'files'].map((x) => node(`api-${x}`, 'zs-api', 'service', [`server/api/${x}/**`]));
  const db = ['orders-db', 'cache'].map((x) => node(x, 'zd-stores', 'store', [`db/stores/${x}/**`]));
  const ext = ['pay-provider', 'mail-provider'].map((x) => node(x, 'zx-partners', 'external', []));
  const web = [...Object.values(feats).flat(), ...shared, ...core];
  m.nodes = [...web, ...api, ...db, ...ext];
  let seed = lcgSeed;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const edges = [], seen = new Set();
  const add = (from, to, type, confidence = 'verified') => {
    const k = `${from}>${to}:${type}`;
    if (from === to || seen.has(k)) return;
    seen.add(k);
    edges.push({ id: `h${edges.length + 1}`, from, to, type, desc: type === 'call' ? 'static import' : type,
      evidence: [{ path: `src/x/${edges.length + 1}.ts`, lines: '1' }], confidence, foundBy: 'static' });
  };
  for (const f of FEATURES) {
    const p = feats[f];
    for (let i = 0; i < 3; i++) add(p[rnd(4)].id, p[rnd(4)].id, 'call');
    for (let i = 0; i < 4; i++) add(p[i].id, shared[rnd(11)].id, 'call', i === 3 ? 'inferred' : 'verified');
    for (let i = 0; i < 3; i++) add(p[i + 1].id, core[rnd(11)].id, 'call');
  }
  for (let i = 0; i < 8; i++) { add(shared[rnd(11)].id, shared[rnd(11)].id, 'call'); add(core[rnd(11)].id, core[rnd(11)].id, 'call'); }
  for (let i = 0; i < 3; i++) add(shared[i].id, core[rnd(11)].id, 'call');
  for (const a of FEATURES) for (const b of FEATURES) if (a !== b && rnd(10) < 2) add(feats[a][rnd(4)].id, feats[b][rnd(4)].id, 'call', rnd(4) ? 'verified' : 'inferred');
  for (let i = 0; i < 14; i++) add(web[rnd(web.length)].id, api[rnd(6)].id, 'api', i % 3 ? 'verified' : 'inferred');
  for (const a of api) add(a.id, rnd(2) ? 'orders-db' : 'cache', 'sql');
  add('api-billing', 'pay-provider', 'api'); add('api-files', 'mail-provider', 'api', 'inferred');
  m.edges = edges;
  m.entities = []; m.relations = []; m.access = []; m.sequences = [];
  m.views = [{ id: 'system', title: 'System', zones: ['zb-web', 'zs-backend', 'zd-stores', 'zx-partners'] }];
  return m;
};

const SINGLES = 32; // single-node src/<x> folders of the singles fixture
export const singlesModel = () => {
  const m = clone(model);
  m.zones = m.zones.filter((z) => ['zb-web', 'zr-release'].includes(z.id));
  const node = (id, zone, paths) => ({ id, zone, kind: 'module', level: 3, title: id, sub: [], role: `the ${id} module`, facts: [],
    evidence: [{ path: paths[0].replace('**', 'index.ts'), lines: '1' }], paths });
  const singles = Array.from({ length: SINGLES }, (_, i) => node(`one-${String(i).padStart(2, '0')}`, 'zb-web', [`src/one${String(i).padStart(2, '0')}/**`]));
  // three folders of several nodes make the zone split deeper than src, which leaves every single-node src/<x> folder as a box
  const multi = ['hooks', 'lib', 'ui'].flatMap((f) => Array.from({ length: 3 }, (_, j) => node(`m-${f}-${j}`, 'zb-web', [`src/${f}/part${j}/**`])));
  const rel = ['ci', 'release', 'deploy'].map((x) => node(`wf-${x}`, 'zr-release', [`.github/workflows/${x}.yml`]));
  m.nodes = [...singles, ...multi, ...rel];
  const web = [...singles, ...multi];
  const edges = [];
  const edge = (from, to) => edges.push({ id: `s${edges.length + 1}`, from, to, type: 'call', desc: 'static import',
    evidence: [{ path: `src/x/${edges.length + 1}.ts`, lines: '1' }], confidence: 'verified', foundBy: 'static' });
  web.forEach((n, i) => { for (const k of [1, 3, 5]) edge(n.id, web[(i + k) % web.length].id); });
  for (const r of rel) edge(r.id, web[0].id);
  m.edges = edges;
  m.entities = []; m.relations = []; m.access = []; m.sequences = [];
  m.views = [{ id: 'system', title: 'System', zones: ['zb-web', 'zr-release'] }];
  return m;
};

// BUG-77-ng0: after BUG-74-ng0 gave every aggregated line its own lane, the channels next to a hub group were still packed at a fixed width,
// narrower than the lanes they carried, so on a real map about 30 pairs of lines still ran on one track beside the hub and badges sat
// on other lines. The spoke fixture is shaped like that case: one hub group in the web zone linked both ways, by more than one type,
// to six groups over three zones (two in each), a few loose components in each zone, and a thin web between the spokes.
export const spokeModel = () => {
  const m = clone(model);
  m.zones = m.zones.filter((z) => ['zx-partners', 'zd-stores', 'zb-web'].includes(z.id));
  const node = (id, zone, path) => ({ id, zone, kind: 'module', level: 3, title: id, sub: [], role: `the ${id} module`, facts: [],
    evidence: [{ path: path.replace('**', 'index.ts'), lines: '1' }], paths: [path] });
  const folder = (f, zone, n) => Array.from({ length: n }, (_, j) => node(`${f}-${j}`, zone, `${f}/p${j}/**`));
  const hub = folder('hub', 'zb-web', 8);
  const spokes = [['alpha', 'zb-web'], ['bravo', 'zb-web'], ['carbon', 'zd-stores'], ['delta', 'zd-stores'], ['ember', 'zx-partners'], ['flint', 'zx-partners']]
    .map(([f, zone]) => folder(f, zone, 4));
  const loose = [node('vendor-a', 'zx-partners', 'vendor/**'), node('vendor-b', 'zx-partners', 'partner/**'),
    ...['cache', 'queue', 'blob'].map((s) => node(`st-${s}`, 'zd-stores', `${s}/**`)),
    ...['boot', 'config', 'health'].map((s) => node(`web-${s}`, 'zb-web', `${s}/**`))];
  m.nodes = [...hub, ...spokes.flat(), ...loose];
  const edges = [];
  const add = (from, to, type) => edges.push({ id: `s${edges.length + 1}`, from, to, type, desc: type,
    evidence: [{ path: `src/x/${edges.length + 1}.ts`, lines: '1' }], confidence: 'verified', foundBy: 'static' });
  const many = (as, bs, type, n) => { for (let i = 0; i < n; i++) add(as[i % as.length].id, bs[(i * 3 + 1) % bs.length].id, type); };
  // every spoke leans on the hub by two types, and the hub calls back into it
  spokes.forEach((s, i) => { many(s, hub, 'call', 3 + (i % 3)); many(s, hub, 'sql', 2); many(hub, s, 'call', 2 + (i % 2)); });
  // a thin web between spokes, across zones
  many(spokes[0], spokes[2], 'sql', 2); many(spokes[1], spokes[4], 'call', 2); many(spokes[3], spokes[5], 'call', 2);
  // the loose components' lines
  add('web-boot', 'hub-0', 'call'); add('web-config', 'hub-1', 'call'); add('hub-2', 'st-cache', 'sql'); add('hub-3', 'st-queue', 'sql');
  add('vendor-a', 'hub-4', 'call'); add('vendor-b', 'alpha-0', 'call'); add('carbon-1', 'st-blob', 'sql'); add('web-health', 'ember-2', 'call');
  m.edges = edges;
  m.entities = []; m.relations = []; m.access = []; m.sequences = [];
  m.views = [{ id: 'trust', title: 'Trust', zones: ['zx-partners', 'zd-stores', 'zb-web'] }];
  return m;
};

export const SRC_FEATURES = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'];
export const SRC_SHARED = ['hooks', 'ui', 'utils'];
export const prefixModel = () => {
  const m = clone(model);
  m.zones = m.zones.filter((z) => ['zb-web', 'zr-release'].includes(z.id));
  const node = (id, zone, paths) => ({ id, zone, kind: 'module', level: 3, title: id, sub: [], role: `the ${id} module`, facts: [],
    evidence: [{ path: paths[0].replace('**', 'index.ts'), lines: '1' }], paths });
  const feats = SRC_FEATURES.flatMap((f) => Array.from({ length: 6 }, (_, j) => node(`f-${f}-${j}`, 'zb-web', [`src/features/${f}/part${j}/**`])));
  const shared = SRC_SHARED.flatMap((s) => Array.from({ length: 7 }, (_, j) => node(`s-${s}-${j}`, 'zb-web', [`src/shared/${s}/part${j}/**`])));
  const top = [node('app-shell', 'zb-web', ['src/App.tsx', 'src/main.tsx']), node('i18n', 'zb-web', ['src/i18n/**', 'src/test/**'])];
  const rel = [...['ci', 'release', 'deploy'].map((x) => node(`wf-${x}`, 'zr-release', [`.github/workflows/${x}.yml`])),
    ...['fixtures', 'specs'].map((x) => node(`e2e-${x}`, 'zr-release', [`e2e/${x}/**`]))];
  m.nodes = [...feats, ...shared, ...top, ...rel];
  const web = [...feats, ...shared, ...top];
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const edges = [], seen = new Set();
  const add = (from, to) => {
    const k = `${from}>${to}`;
    if (from === to || seen.has(k)) return;
    seen.add(k);
    edges.push({ id: `p${edges.length + 1}`, from, to, type: 'call', desc: 'static import',
      evidence: [{ path: `src/x/${edges.length + 1}.ts`, lines: '1' }], confidence: 'verified', foundBy: 'static' });
  };
  for (const f of feats) { add(f.id, shared[rnd(shared.length)].id); add(f.id, feats[rnd(feats.length)].id); add(f.id, shared[rnd(shared.length)].id); }
  for (let i = 0; i < 20; i++) add(shared[rnd(shared.length)].id, shared[rnd(shared.length)].id);
  for (const t of top) for (let i = 0; i < 4; i++) add(t.id, web[rnd(web.length)].id);
  for (const r of rel) add(r.id, top[0].id);
  m.edges = edges;
  m.entities = []; m.relations = []; m.access = []; m.sequences = [];
  m.views = [{ id: 'system', title: 'System', zones: ['zb-web', 'zr-release'] }];
  return m;
};

// BUG-74-ng0: in the grouped trust view of a real backend map, the aggregated lines between four groups over three zones all took one
// shared corridor under the zones: the lines ran on top of each other, crossed boxes that were not their ends, and their count badges
// stacked so a reader could not tell which badge belonged to which line. The corridor fixture is shaped like that case: a tools
// group in the partner zone, an orders and a catalog group in the stores zone, an api group in the web zone, a few loose components
// in each zone, and eight group-to-group lines of two or more relations each, some of them in both directions.
export const corridorModel = () => {
  const m = clone(model);
  m.zones = m.zones.filter((z) => ['zx-partners', 'zd-stores', 'zb-web'].includes(z.id));
  const node = (id, zone, path) => ({ id, zone, kind: 'module', level: 3, title: id, sub: [], role: `the ${id} module`, facts: [],
    evidence: [{ path: path.replace('**', 'index.ts'), lines: '1' }], paths: [path] });
  const tools = [0, 1, 2].map((j) => node(`tool-${j}`, 'zx-partners', `tools/t${j}/**`));
  const orders = [0, 1, 2, 3].map((j) => node(`ord-${j}`, 'zd-stores', `orders/o${j}/**`));
  const catalog = [0, 1, 2, 3].map((j) => node(`cat-${j}`, 'zd-stores', `catalog/c${j}/**`));
  const api = [0, 1, 2, 3, 4].map((j) => node(`api-${j}`, 'zb-web', `api/a${j}/**`));
  const loose = [node('vendor-a', 'zx-partners', 'vendor/a/**'),
    ...['cache', 'queue', 'blob', 'audit'].map((s) => node(`st-${s}`, 'zd-stores', `${s}/**`)),
    ...['boot', 'config', 'health', 'metrics'].map((s) => node(`web-${s}`, 'zb-web', `${s}/**`))];
  m.nodes = [...tools, ...orders, ...catalog, ...api, ...loose];
  const edges = [];
  const add = (from, to, type) => edges.push({ id: `c${edges.length + 1}`, from, to, type, desc: type,
    evidence: [{ path: `src/x/${edges.length + 1}.ts`, lines: '1' }], confidence: 'verified', foundBy: 'static' });
  const many = (as, bs, type, n) => { for (let i = 0; i < n; i++) add(as[i % as.length].id, bs[(i * 3 + 1) % bs.length].id, type); };
  // the eight aggregated group-to-group lines
  many(tools, orders, 'sql', 2); many(tools, catalog, 'sql', 3); many(tools, api, 'call', 4); many(api, tools, 'call', 2);
  many(api, orders, 'sql', 5); many(api, catalog, 'sql', 4); many(orders, api, 'call', 3); many(catalog, api, 'call', 2);
  // the loose components' lines: obstacles and lines of their own
  add('web-boot', 'api-0', 'call'); add('web-boot', 'api-1', 'call'); add('web-config', 'api-2', 'call');
  add('api-3', 'st-cache', 'sql'); add('api-4', 'st-cache', 'sql'); add('api-1', 'st-queue', 'sql');
  add('tool-0', 'st-blob', 'sql'); add('vendor-a', 'web-health', 'call'); add('web-metrics', 'st-audit', 'sql');
  m.edges = edges;
  m.entities = []; m.relations = []; m.access = []; m.sequences = [];
  m.views = [{ id: 'trust', title: 'Trust', zones: ['zx-partners', 'zd-stores', 'zb-web'] }];
  return m;
};

// A generic ER model: 19 entities in six unconnected clusters (a parent with children, one foreign key each)
export const erClusters = () => {
  const sizes = [4, 4, 3, 3, 3, 2];
  const entities = [];
  const relations = [];
  sizes.forEach((n, c) => {
    for (let i = 0; i < n; i++) {
      const fields = [{ name: 'id', type: 'INTEGER', pk: true, provenance: 'declared' }];
      for (let f = 0; f < 3 + ((c + i) % 3); f++) fields.push({ name: `col_${f}`, type: 'TEXT', provenance: 'declared' });
      if (i > 0) fields.push({ name: 'parent_id', type: 'INTEGER', provenance: 'declared' });
      entities.push({ id: `c${c}_e${i}`, store: 'main-db', name: `c${c}_e${i}`, kind: 'table', fields, indexes: [], evidence: [{ path: 'db/schema.sql', lines: '1-2' }] });
      if (i > 0) relations.push({ from: { entity: `c${c}_e${i}`, field: 'parent_id' }, to: { entity: `c${c}_e0`, field: 'id' }, cardinality: 'n-1', kind: 'fk', provenance: 'declared' });
    }
  });
  const m = clone(model);
  m.entities = entities;
  m.relations = relations;
  return m;
};

// BUG-87-7q7: one hub entity related to many others is one connected component, so ER_PACK could not separate it and the
// component laid out very wide or very tall. A generic ER: one hub with 13 related entities plus 5 singletons.
export const erHub = () => {
  const entities = [];
  const relations = [];
  const mk = (id, extra) => {
    const fields = [{ name: 'id', type: 'INTEGER', pk: true, provenance: 'declared' }];
    for (let f = 0; f < 3; f++) fields.push({ name: `col_${f}`, type: 'TEXT', provenance: 'declared' });
    for (const x of extra) fields.push({ name: x, type: 'INTEGER', provenance: 'declared' });
    entities.push({ id, store: 'main-db', name: id, kind: 'table', fields, indexes: [], evidence: [{ path: 'db/schema.sql', lines: '1-2' }] });
  };
  const spokes = Array.from({ length: 13 }, (_, i) => `spoke_${i}`);
  mk('hub', []);
  spokes.forEach((s) => {
    mk(s, ['hub_id']);
    relations.push({ from: { entity: s, field: 'hub_id' }, to: { entity: 'hub', field: 'id' }, cardinality: 'n-1', kind: 'fk', provenance: 'declared' });
  });
  for (let i = 0; i < 5; i++) mk(`single_${i}`, []);
  const m = clone(model);
  m.entities = entities;
  m.relations = relations;
  return m;
};

// BUG-93-7q7: the ER retry for a drawing outside ER_ASPECT had a tall branch (Coffman-Graham) but no fixture reached the wide one.
// A generic ER: one long chain of 12 related entities, each with a few fields, is one connected component laid out as one wide row.
export const erChain = (n = 12) => {
  const entities = [];
  const relations = [];
  for (let i = 0; i < n; i++) {
    const fields = [{ name: 'id', type: 'INTEGER', pk: true, provenance: 'declared' }];
    for (let f = 0; f < 3; f++) fields.push({ name: `col_${f}`, type: 'TEXT', provenance: 'declared' });
    if (i > 0) fields.push({ name: 'prev_id', type: 'INTEGER', provenance: 'declared' });
    entities.push({ id: `link_${i}`, store: 'main-db', name: `link_${i}`, kind: 'table', fields, indexes: [], evidence: [{ path: 'db/schema.sql', lines: '1-2' }] });
    if (i > 0) relations.push({ from: { entity: `link_${i}`, field: 'prev_id' }, to: { entity: `link_${i - 1}`, field: 'id' }, cardinality: 'n-1', kind: 'fk', provenance: 'declared' });
  }
  const m = clone(model);
  m.entities = entities;
  m.relations = relations;
  return m;
};

// BUG-78: a seed box that still holds its nodes is kept, so a view seeded from a large previous layout stayed as sparse as it was
// (two unconnected nodes 250 units apart in a zone of 436 x 491). A view whose zone box is mostly empty is laid out compactly again;
// a pinned node keeps its place, and the output stays deterministic.
export const sparseModel = () => {
  const m = clone(model);
  m.zones = m.zones.filter((z) => z.id === 'zb-web');
  m.nodes = m.nodes.filter((n) => n.id === 'web-app' || n.id === 'local-prefs').map((n) => ({ ...n, parent: undefined }));
  m.edges = [];
  m.entities = [];
  m.relations = [];
  m.access = [];
  m.sequences = [];
  m.views = [{ id: 'pair', title: 'Pair', nodes: ['web-app', 'local-prefs'] }];
  return m;
};

// BUG-95-7q7: Zones.boxes widens a seeded zone box to its label width but never checked the neighbouring zones, so a narrow zone with a
// long label, seeded right beside another zone, grew into it. A seeded re-layout keeps every zone box clear of every other and wide
// enough for its label, in the whole-system graph and in each view.
export const twoZoneModel = () => {
  const m = clone(model);
  m.zones = m.zones.filter((z) => z.id === 'zb-web' || z.id === 'zg-ingress');
  m.nodes = m.nodes.filter((n) => n.id === 'web-app' || n.id === 'ingress-gw').map((n) => ({ ...n, parent: undefined }));
  m.edges = [];
  m.entities = [];
  m.relations = [];
  m.access = [];
  m.sequences = [];
  m.views = [{ id: 'pair', title: 'Pair', nodes: ['web-app', 'ingress-gw'] }];
  return m;
};

// The fixtures of the grouped views, in snapshot order. The snapshot of a fixture is tests/fixtures/layout/<name>.layout.json, the
// layoutModel output. hub, hub-seed2, prefix and singles are at or above GROUP_NODES_MIN nodes, so layoutModel draws their views as
// groups; spoke and corridor are below it (layoutModel gives them no `groups`), so they also have a states snapshot (STATE_FIXTURES).
export const GROUPED_FIXTURES = {
  hub: () => hubModel(),
  'hub-seed2': () => hubModel(HUB_SEED_2),
  spoke: spokeModel,
  prefix: prefixModel,
  singles: singlesModel,
  corridor: corridorModel,
};

// The fixtures layoutModel draws no groups for; the tests lay out their grouped states through layoutGroupState: their states snapshot,
// tests/fixtures/layout/<name>.states.json, holds the collapsed overview and one state per open group of the first view.
export const STATE_FIXTURES = { spoke: spokeModel, corridor: corridorModel };

export async function groupStates(m) {
  const { viewProjection, folderGroups, layoutGroupState } = await import('../../scripts/layout.mjs');
  const sub = viewProjection(m, m.views[0]);
  const g = folderGroups(sub.nodes);
  const states = { overview: await layoutGroupState(sub, g, null) };
  for (const x of g.list) states[`open ${x.id}`] = await layoutGroupState(sub, g, x.id);
  return states;
}

export const SNAPSHOT_DIR = fileURLToPath(new URL('../fixtures/layout/', import.meta.url));
export const snapshotPath = (name) => `${SNAPSHOT_DIR}${name}.layout.json`;
export const statesPath = (name) => `${SNAPSHOT_DIR}${name}.states.json`;

// Stable key order (object keys sorted at every level, arrays kept in order) and a newline at the end.
const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v;
export const snapshotText = (layout) => JSON.stringify(sortKeys(layout), null, 1) + '\n';

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.slice(2).join(' ') !== '--write') {
    console.error('usage: node tests/helpers/layout-fixtures.mjs --write');
    process.exit(2);
  }
  const { layoutModel } = await import('../../scripts/layout.mjs');
  mkdirSync(SNAPSHOT_DIR, { recursive: true });
  for (const [name, build] of Object.entries(GROUPED_FIXTURES)) {
    writeFileSync(snapshotPath(name), snapshotText(await layoutModel(build())));
    console.log(`wrote ${snapshotPath(name)}`);
  }
  for (const [name, build] of Object.entries(STATE_FIXTURES)) {
    writeFileSync(statesPath(name), snapshotText(await groupStates(build())));
    console.log(`wrote ${statesPath(name)}`);
  }
}
