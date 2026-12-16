import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Case ids (l1, l2, ...) lead every title so the suite prints them first.
// The golden fixture is the layout input; layout.mjs vendors elkjs (assets/viewer/elk.bundled.js).
const CLI = fileURLToPath(new URL('../scripts/layout.mjs', import.meta.url));
const MODEL = fileURLToPath(new URL('./fixtures/golden/architecture.model.json', import.meta.url));
const model = JSON.parse(readFileSync(MODEL, 'utf8'));
const lazy = () => import('../scripts/layout.mjs');

const clone = (x) => JSON.parse(JSON.stringify(x));
const TOL = 2; // px: "a small tolerance" for unaffected nodes after a seeded re-layout
const inside = (inner, outer, eps = 0.01) =>
  inner.x >= outer.x - eps && inner.y >= outer.y - eps &&
  inner.x + inner.w <= outer.x + outer.w + eps && inner.y + inner.h <= outer.y + outer.h + eps;
const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const tmp = mkdtempSync(join(tmpdir(), 'archmap-layout-'));
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));

const withNewNode = () => {
  const m = clone(model);
  const base = m.nodes.find((n) => n.id === 'rating-service');
  m.nodes.push({ ...clone(base), id: 'fuel-surcharge-service', title: 'Fuel surcharge service', zone: base.zone });
  return m;
};

test('l1 the layout of the golden model is deterministic: two runs are byte-identical (module and CLI)', async () => {
  const { layoutModel } = await lazy();
  const a = JSON.stringify(await layoutModel(model));
  const b = JSON.stringify(await layoutModel(clone(model)));
  assert.equal(a, b, 'two in-process runs differ');
  const out1 = join(tmp, 'one.layout.json');
  const out2 = join(tmp, 'two.layout.json');
  for (const out of [out1, out2]) {
    const r = spawnSync(process.execPath, [CLI, MODEL, '--out', out], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr + r.stdout);
  }
  assert.equal(readFileSync(out1, 'utf8'), readFileSync(out2, 'utf8'), 'two CLI runs differ');
  assert.equal(JSON.parse(readFileSync(out1, 'utf8')).schemaVersion, 1);
});

test('l2 every node gets x,y,w,h inside its zone bounds, and nodes do not overlap', async () => {
  const { layoutModel } = await lazy();
  const { graph } = await layoutModel(model);
  assert.deepEqual(Object.keys(graph.nodes).sort(), model.nodes.map((n) => n.id).sort());
  for (const n of model.nodes) {
    const p = graph.nodes[n.id];
    for (const k of ['x', 'y', 'w', 'h']) assert.ok(Number.isFinite(p[k]), `${n.id}.${k} = ${p[k]}`);
    assert.ok(p.w > 0 && p.h > 0, `${n.id} has no size`);
    assert.ok(inside(p, graph.zones[n.zone]), `${n.id} lies outside zone ${n.zone}`);
  }
  const ids = Object.keys(graph.nodes).sort();
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      assert.ok(!overlap(graph.nodes[ids[i]], graph.nodes[ids[j]]), `${ids[i]} overlaps ${ids[j]}`);
    }
  }
});

test('l3 zones nest per parent: a child zone box lies inside its parent zone box', async () => {
  const { layoutModel } = await lazy();
  const { graph } = await layoutModel(model);
  assert.deepEqual(Object.keys(graph.zones).sort(), model.zones.map((z) => z.id).sort());
  const nested = model.zones.filter((z) => z.parent);
  assert.ok(nested.length >= 2, 'the fixture should nest zones');
  for (const z of nested) {
    assert.ok(inside(graph.zones[z.id], graph.zones[z.parent]), `zone ${z.id} outside parent ${z.parent}`);
  }
});

test('l4 every edge is routed: sections with finite start and end points', async () => {
  const { layoutModel } = await lazy();
  const { graph } = await layoutModel(model);
  assert.deepEqual(Object.keys(graph.edges).sort(), model.edges.map((e) => e.id).sort());
  for (const e of model.edges) {
    const { sections } = graph.edges[e.id];
    assert.ok(Array.isArray(sections) && sections.length >= 1, `edge ${e.id} has no sections`);
    for (const s of sections) {
      for (const pt of [s.startPoint, s.endPoint, ...(s.bendPoints ?? [])]) {
        assert.ok(Number.isFinite(pt.x) && Number.isFinite(pt.y), `edge ${e.id} has a non-finite point`);
      }
    }
  }
});

test('l5 a seeded re-layout after adding one node moves no unaffected node, and parks the new one in its zone area', async () => {
  const { layoutModel } = await lazy();
  const first = await layoutModel(model);
  const again = await layoutModel(model, { layout: first });
  assert.equal(JSON.stringify(again), JSON.stringify(first), 'seeding with its own output must be a fixed point');

  const grown = withNewNode();
  const next = await layoutModel(grown, { layout: first });
  for (const n of model.nodes) {
    const a = first.graph.nodes[n.id];
    const b = next.graph.nodes[n.id];
    assert.ok(
      Math.abs(a.x - b.x) <= TOL && Math.abs(a.y - b.y) <= TOL && a.w === b.w && a.h === b.h,
      `${n.id} moved from (${a.x},${a.y}) to (${b.x},${b.y})`,
    );
  }
  const added = next.graph.nodes['fuel-surcharge-service'];
  assert.ok(added && Number.isFinite(added.x) && Number.isFinite(added.y), 'the new node has no position');
  assert.ok(inside(added, next.graph.zones['zs-api']), 'the new node is not inside its zone');
  for (const n of model.nodes) assert.ok(!overlap(added, next.graph.nodes[n.id]), `new node overlaps ${n.id}`);
  for (const n of grown.nodes) assert.ok(inside(next.graph.nodes[n.id], next.graph.zones[n.zone]), `${n.id} left its zone`);
  assert.deepEqual(Object.keys(next.graph.edges).sort(), grown.edges.map((e) => e.id).sort());
});

test('l6 pinned nodes keep their exact positions, even when the rest of the model changes', async () => {
  const { layoutModel } = await lazy();
  const first = await layoutModel(model);
  const seed = clone(first);
  seed.graph.nodes['token-guard'] = { ...seed.graph.nodes['token-guard'], x: 777, y: 555, pinned: true };
  const next = await layoutModel(withNewNode(), { layout: seed });
  const p = next.graph.nodes['token-guard'];
  assert.equal(p.x, 777);
  assert.equal(p.y, 555);
  assert.equal(p.pinned, true, 'the pinned flag must survive the re-layout');
  assert.ok(inside(p, next.graph.zones['zs-api']), 'the zone grows to hold the pinned node');
  assert.equal(next.graph.nodes['ingress-gw'].pinned, undefined);
});

test('l7 the ER layout gives each entity one port per field row, and relations attach to those rows', async () => {
  const { layoutModel } = await lazy();
  const { er } = await layoutModel(model);
  assert.deepEqual(Object.keys(er.entities).sort(), model.entities.map((e) => e.id).sort());
  for (const e of model.entities) {
    const p = er.entities[e.id];
    for (const k of ['x', 'y', 'w', 'h']) assert.ok(Number.isFinite(p[k]), `${e.id}.${k}`);
    assert.deepEqual(Object.keys(p.ports).sort(), e.fields.map((f) => f.name).sort(), `${e.id} ports != fields`);
    const ys = e.fields.map((f) => p.ports[f.name].y);
    assert.equal(new Set(ys).size, ys.length, `${e.id}: two fields share a row`);
    assert.deepEqual([...ys].sort((a, b) => a - b), ys, `${e.id}: ports are not in field order`);
    for (const f of e.fields) {
      const port = p.ports[f.name];
      assert.ok(port.y > 0 && port.y < p.h, `${e.id}.${f.name} port is outside the entity`);
      assert.ok(port.x === 0 || port.x === p.w, `${e.id}.${f.name} port is not on a side`);
    }
  }
  assert.equal(Object.keys(er.relations).length, model.relations.length);
  const at = (side) => {
    const ent = er.entities[side.entity];
    const port = ent.ports[side.field];
    return { x: ent.x + port.x, y: ent.y + port.y };
  };
  for (const r of model.relations) {
    const key = `${r.from.entity}.${r.from.field}->${r.to.entity}.${r.to.field}`;
    const [s] = er.relations[key].sections;
    const from = at(r.from);
    const to = at(r.to);
    assert.ok(Math.abs(s.startPoint.y - from.y) <= 1 && Math.abs(s.startPoint.x - from.x) <= 1, `${key}: start is not at the from-field port`);
    assert.ok(Math.abs(s.endPoint.y - to.y) <= 1 && Math.abs(s.endPoint.x - to.x) <= 1, `${key}: end is not at the to-field port`);
  }
});

test('l8 CLI: refuses an invalid model (exit 1, nothing written), usage errors exit 2, a seed file is honoured', () => {
  const bad = clone(model);
  bad.edges[0].to = 'no-such-node';
  const badPath = join(tmp, 'bad.model.json');
  writeFileSync(badPath, JSON.stringify(bad));
  const badOut = join(tmp, 'bad.layout.json');
  const r1 = spawnSync(process.execPath, [CLI, badPath, '--out', badOut], { encoding: 'utf8' });
  assert.equal(r1.status, 1, r1.stderr);
  assert.equal(existsSync(badOut), false, 'an invalid model must not produce a layout');
  assert.match(r1.stdout + r1.stderr, /dangling-ref/);

  assert.equal(spawnSync(process.execPath, [CLI], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync(process.execPath, [CLI, join(tmp, 'nope.json')], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync(process.execPath, [CLI, MODEL, '--bogus'], { encoding: 'utf8' }).status, 2);

  const out = join(tmp, 'a.layout.json');
  assert.equal(spawnSync(process.execPath, [CLI, MODEL, '--out', out], { encoding: 'utf8' }).status, 0);
  const seeded = JSON.parse(readFileSync(out, 'utf8'));
  seeded.graph.nodes['ingress-gw'] = { ...seeded.graph.nodes['ingress-gw'], x: 901, y: 33, pinned: true };
  writeFileSync(out, JSON.stringify(seeded));
  const out2 = join(tmp, 'b.layout.json');
  const r2 = spawnSync(process.execPath, [CLI, MODEL, '--layout', out, '--out', out2], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  const pinned = JSON.parse(readFileSync(out2, 'utf8')).graph.nodes['ingress-gw'];
  assert.equal(pinned.x, 901);
  assert.equal(pinned.y, 33);
});

test('l9 a section node (parent set) left out of the layout is not reported as unplaced, and render prints no warning for it', async () => {
  const { layoutModel } = await lazy();
  const { unplacedNodes } = await import('../scripts/render.mjs');
  const m = clone(model);
  const base = m.nodes.find((n) => n.id === 'rating-service');
  m.nodes.push({ ...clone(base), id: 'rating-service-section', title: 'Rating service section', parent: 'rating-service' });
  const layout = await layoutModel(m);
  assert.equal('rating-service-section' in layout.graph.nodes, false, 'a section node must stay out of the layout');
  assert.deepEqual(unplacedNodes(m, layout), []);
  // a node that is not a section and has no position is still reported
  const grown = withNewNode();
  assert.deepEqual(unplacedNodes(grown, await layoutModel(model)), ['fuel-surcharge-service']);
  // the CLI prints no "no position" line for the sectioned model
  const mp = join(tmp, 'sectioned.model.json');
  const lp = join(tmp, 'sectioned.layout.json');
  writeFileSync(mp, JSON.stringify(m));
  writeFileSync(lp, JSON.stringify(layout));
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/render.mjs', import.meta.url)), mp, '--layout', lp, '--out', join(tmp, 'sectioned.html')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /no position/);
});

// The node set a model view projects (the viewer's buildViews rule): its listed nodes, else every node in or under its
// zones, else every node; section nodes (parent set) are never drawn as boxes.
const zoneChainOf = (m, id) => {
  const byId = new Map(m.zones.map((z) => [z.id, z]));
  const out = [];
  for (let z = byId.get(id); z && !out.includes(z.id); z = byId.get(z.parent)) out.push(z.id);
  return out;
};
const viewNodeIds = (m, v) => {
  let nodes = m.nodes.filter((n) => !n.parent);
  if (v.nodes) nodes = nodes.filter((n) => v.nodes.includes(n.id));
  else if (v.zones) nodes = nodes.filter((n) => zoneChainOf(m, n.zone).some((z) => v.zones.includes(z)));
  return nodes.map((n) => n.id).sort();
};
const boxOf = (rects) => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of rects) { x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
};
// the drawing box the viewer grows for a laid-out graph: zones, nodes and every edge point
const viewBoxOf = (lay) => boxOf([
  ...Object.values(lay.zones), ...Object.values(lay.nodes),
  ...Object.values(lay.edges).flatMap((e) => e.sections.flatMap((s) => [s.startPoint, ...(s.bendPoints || []), s.endPoint]))
    .map((p) => ({ x: p.x, y: p.y, w: 0, h: 0 })),
]);

test('l10 a sub-view gets its own positions and a bounding box sized to its nodes, not the whole-system canvas', async () => {
  const { layoutModel } = await lazy();
  const layout = await layoutModel(model);
  assert.ok(layout.views && typeof layout.views === 'object', 'the layout carries a per-view section');
  assert.deepEqual(Object.keys(layout.views).sort(), model.views.map((v) => v.id).sort(), 'one entry per model view');
  const canvas = viewBoxOf(layout.graph);
  for (const v of model.views) {
    const vl = layout.views[v.id];
    const ids = viewNodeIds(model, v);
    assert.deepEqual(Object.keys(vl.nodes).sort(), ids, `${v.id}: positions for exactly the view's nodes`);
    // every zone a view node sits in (and its parents) is laid out, and holds the node
    for (const id of ids) {
      const n = model.nodes.find((x) => x.id === id);
      for (const z of zoneChainOf(model, n.zone)) {
        assert.ok(vl.zones[z], `${v.id}: zone ${z} of ${id} has no box`);
        assert.ok(inside(vl.nodes[id], vl.zones[z]), `${v.id}: ${id} lies outside zone ${z}`);
      }
    }
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        assert.ok(!overlap(vl.nodes[ids[i]], vl.nodes[ids[j]]), `${v.id}: ${ids[i]} overlaps ${ids[j]}`);
      }
    }
    // the view's own edges only, each routed in the view's frame: it leaves its source box and enters its target box
    const set = new Set(ids);
    const own = model.edges.filter((e) => set.has(e.from) && set.has(e.to) && e.from !== e.to);
    assert.deepEqual(Object.keys(vl.edges).sort(), own.map((e) => e.id).sort(), `${v.id}: routes for exactly the view's edges`);
    for (const e of own) {
      const secs = vl.edges[e.id].sections;
      assert.ok(secs.length > 0, `${v.id}: edge ${e.id} is not routed`);
      assert.ok(inside({ ...secs[0].startPoint, w: 0, h: 0 }, vl.nodes[e.from], 1.5), `${v.id}: edge ${e.id} does not start at ${e.from}`);
      assert.ok(inside({ ...secs.at(-1).endPoint, w: 0, h: 0 }, vl.nodes[e.to], 1.5), `${v.id}: edge ${e.id} does not end at ${e.to}`);
    }
    const box = viewBoxOf(vl);
    assert.ok(box.x >= -0.01 && box.y >= -0.01, `${v.id}: the view's drawing starts at its own origin`);
    assert.ok(box.w * box.h <= canvas.w * canvas.h + 1, `${v.id}: its box is larger than the whole-system canvas`);
  }
  // a small sub-view is sized to its few nodes: well under half the whole-system canvas
  const small = viewBoxOf(layout.views['web-components']);
  assert.ok(small.w * small.h < 0.5 * canvas.w * canvas.h,
    `web-components box ${Math.round(small.w)}x${Math.round(small.h)} against canvas ${Math.round(canvas.w)}x${Math.round(canvas.h)}`);
  // and smaller than the box the same view gets when it is cut out of the global graph (the BUG-51 drawing): release-topology's
  // seven nodes sit far apart on the whole-system canvas, so their global zones and routes span most of it
  const rt = model.views.find((v) => v.id === 'release-topology');
  const rtIds = viewNodeIds(model, rt);
  const rtSet = new Set(rtIds);
  const rtZones = new Set([...rt.zones, ...rtIds.map((id) => model.nodes.find((n) => n.id === id).zone)].flatMap((z) => zoneChainOf(model, z)));
  const cut = viewBoxOf({
    zones: Object.fromEntries([...rtZones].map((z) => [z, layout.graph.zones[z]])),
    nodes: Object.fromEntries(rtIds.map((id) => [id, layout.graph.nodes[id]])),
    edges: Object.fromEntries(model.edges.filter((e) => rtSet.has(e.from) && rtSet.has(e.to) && e.from !== e.to).map((e) => [e.id, layout.graph.edges[e.id]])),
  });
  const own = viewBoxOf(layout.views['release-topology']);
  assert.ok(own.w * own.h < 0.5 * cut.w * cut.h,
    `release-topology box ${Math.round(own.w)}x${Math.round(own.h)} against its cut of the global graph ${Math.round(cut.w)}x${Math.round(cut.h)}`);
  // the per-view section is part of the deterministic output
  assert.equal(JSON.stringify(await layoutModel(clone(model))), JSON.stringify(layout));
});

// BUG-69: the grouped overview of a real 81-node frontend (15 groups) packed its folder boxes in the order of their lines, so the two
// hub groups (shared and core, eleven nodes each, the ends of most relations) landed in the bottom row: their lines took long
// detours around the zone and the count badges near the hubs piled on each other. The hub fixture is shaped like that case: eleven
// feature folders that each lean on shared and core, a thin web of imports between features, an API folder and a stores folder.
const FEATURES = ['account-settings', 'administration', 'analytics-dashboard', 'billing-invoices', 'product-catalog', 'checkout-flow',
  'notifications-inbox', 'order-management', 'reports-dashboard', 'search-results', 'user-onboarding'];
const hubModel = () => {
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
  let seed = 5;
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
// the points a group-state route is drawn through: one bend point is the quadratic through that midpoint, sampled finely; any other
// section is the polyline through its points
const routePts = (route) => route.sections.flatMap((s) => {
  const b = s.bendPoints ?? [], p = s.startPoint, q = s.endPoint;
  if (b.length !== 1) return [p, ...b, q];
  const c = { x: 2 * b[0].x - (p.x + q.x) / 2, y: 2 * b[0].y - (p.y + q.y) / 2 };
  return Array.from({ length: 65 }, (_, i) => { const t = i / 64, u = 1 - t; return { x: u * u * p.x + 2 * u * t * c.x + t * t * q.x, y: u * u * p.y + 2 * u * t * c.y + t * t * q.y }; });
});
// whether segment p-q runs inside rectangle r shrunk by 1px (touching or running along a side is not)
const segInside = (p, q, r) => {
  const x0 = r.x + 1, y0 = r.y + 1, x1 = r.x + r.w - 1, y1 = r.y + r.h - 1, dx = q.x - p.x, dy = q.y - p.y;
  let t0 = 0, t1 = 1;
  for (const [pp, qq] of [[-dx, p.x - x0], [dx, x1 - p.x], [-dy, p.y - y0], [dy, y1 - p.y]]) {
    if (pp === 0) { if (qq < 0) return false; continue; }
    const t = qq / pp;
    if (pp < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return t1 - t0 > 1e-9;
};
const distToPoly = (pt, pts) => Math.min(...pts.slice(1).map((q, i) => {
  const p = pts[i], dx = q.x - p.x, dy = q.y - p.y, L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, ((pt.x - p.x) * dx + (pt.y - p.y) * dy) / L2)) : 0;
  return Math.hypot(pt.x - (p.x + t * dx), pt.y - (p.y + t * dy));
}));
const BADGE_H = 17, badgeW = (count) => 10 + 6.4 * String(count).length; // the viewer's count pill (drawAgg)
const PEER_GAP = 9; // the viewer's PEER_GAP: the lines of a pair's relation types are set this far apart

test('l11 the grouped overview of the hub fixture puts the groups with the most relations in its central rows and columns, its lines are shorter than with the boxes packed by name, no line crosses a box and no two count badges overlap', async () => {
  const { layoutModel } = await lazy();
  const m = hubModel();
  const lay = await layoutModel(m);
  assert.equal(JSON.stringify(await layoutModel(hubModel())), JSON.stringify(lay), 'the placement is deterministic');
  const g = lay.views.system.groups;
  assert.ok(g && g.list.length >= 12, `the hub fixture is grouped like the real case (${g ? g.list.length : 0} groups)`);
  const c = g.collapsed;
  // the groups with the most relations: the most edges with one end in the group and the other outside it
  const grpOf = (id) => g.of[id] ?? id;
  const rel = new Map(g.list.map((x) => [x.id, 0]));
  for (const e of m.edges) {
    const a = grpOf(e.from), b = grpOf(e.to);
    if (a === b) continue;
    for (const x of [a, b]) if (rel.has(x)) rel.set(x, rel.get(x) + 1);
  }
  const hubs = [...rel.entries()].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).slice(0, 2).map(([id]) => id);
  assert.deepEqual(hubs.map((id) => g.list.find((x) => x.id === id).label).sort(), ['src/core', 'src/shared'], 'the fixture\'s hubs are shared and core');
  // the rows and columns of the web zone's boxes (a row's boxes share their top)
  const web = g.list.filter((x) => x.zone === 'zb-web').map((x) => ({ id: x.id, ...c.nodes[x.id] }));
  const tops = [...new Set(web.map((r) => r.y))].sort((u, v) => u - v);
  assert.ok(tops.length >= 3, `the web zone's ${web.length} boxes sit in ${tops.length} rows`);
  for (const id of hubs) {
    const r = web.find((x) => x.id === id), row = tops.indexOf(r.y), mates = web.filter((x) => x.y === r.y).sort((u, v) => u.x - v.x), col = mates.indexOf(r);
    assert.ok(row > 0 && row < tops.length - 1, `${id} sits in row ${row + 1} of ${tops.length}, not a central one`);
    if (mates.length >= 3) assert.ok(col > 0 && col < mates.length - 1, `${id} sits in column ${col + 1} of ${mates.length}, not a central one`);
  }
  // shorter lines than the same boxes packed in rows by name (BF8.27: computed here, from the layout's own slots, not by a layout
  // option): the web zone's boxes put into its row-major slots in id order, every line counted from centre to centre
  const centre = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
  const slots = web.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h })).sort((u, v) => u.y - v.y || u.x - v.x);
  const spot = new Map(Object.entries(c.nodes).map(([id, r]) => [id, centre(r)]));
  const reach = (spots) => {
    let sum = 0;
    for (const e of m.edges) {
      const a = grpOf(e.from), b = grpOf(e.to);
      if (a !== b && spots.has(a) && spots.has(b)) sum += Math.hypot(spots.get(a).x - spots.get(b).x, spots.get(a).y - spots.get(b).y);
    }
    return sum;
  };
  const packedByName = new Map(spot);
  web.map((r) => r.id).sort().forEach((id, i) => packedByName.set(id, centre(slots[i])));
  const near = reach(spot), far = reach(packedByName);
  assert.ok(near < far, `the lines run ${Math.round(near)}px in all, against ${Math.round(far)}px with the boxes packed by name`);
  // BF8.16's guarantee holds: no route runs over a box but its own two, nor through its own
  for (const [key, route] of Object.entries(c.edges)) {
    const pts = routePts(route);
    for (const [id, r] of Object.entries(c.nodes)) {
      const hit = pts.slice(1).some((q, i) => segInside(pts[i], q, r));
      assert.ok(!hit, `${key} ${key.split('>').includes(id) ? 'runs through its own box' : 'crosses'} ${id}`);
    }
  }
  // every count badge the viewer draws (a line of two or more relations, or one with a group at an end) has its point from the
  // layout, on its own line, and no two of them overlap - in the overview and in every one-group-open state
  for (const [name, state, open] of [['collapsed', c, null], ...Object.entries(g.open).map(([id, st]) => [`open ${id}`, st, id])]) {
    const drawn = (id) => (g.of[id] && g.of[id] !== open ? g.of[id] : id);
    const lines = new Map();
    for (const e of m.edges) {
      const a = drawn(e.from), b = drawn(e.to);
      if (a === b) continue;
      const k = `${a}>${b}`;
      if (!lines.has(k)) lines.set(k, new Map());
      lines.get(k).set(e.type, (lines.get(k).get(e.type) ?? 0) + 1);
    }
    const isGroup = (id) => g.list.some((x) => x.id === id);
    const pills = [];
    for (const [k, types] of lines) {
      const [a, b] = k.split('>');
      const route = state.edges[k];
      assert.ok(route, `${name}: ${k} is not routed`);
      for (const [type, count] of types) {
        if (count === 1 && !isGroup(a) && !isGroup(b)) continue; // one relation between two nodes is drawn as itself, with no badge
        const p = route.badges && route.badges[type];
        assert.ok(p && Number.isFinite(p.x) && Number.isFinite(p.y), `${name}: ${k} ${type} has no badge point`);
        const d = distToPoly(p, routePts(route)), most = (PEER_GAP * (types.size - 1)) / 2 + 1.5 + 6; // BUG-81: up to 6px across its line, which still runs under the pill (8.5px half height)
        assert.ok(d <= most, `${name}: the ${k} ${type} badge sits ${d.toFixed(1)}px off its line`);
        const w = badgeW(count);
        pills.push({ k: `${k} ${type}`, x: p.x - w / 2, y: p.y - BADGE_H / 2, w, h: BADGE_H });
      }
    }
    const clash = [];
    for (let i = 0; i < pills.length; i++) for (let j = i + 1; j < pills.length; j++) if (overlap(pills[i], pills[j])) clash.push(`${pills[i].k} / ${pills[j].k}`);
    assert.deepEqual(clash, [], `${name}: ${clash.length} pairs of count badges overlap`);
  }
});

// BF8-R1: each view is laid out on its own, but a re-layout seeds it from the previous layout.views entry the same way the global
// graph is seeded (D6): unchanged nodes keep their place, and a pinned node keeps it exactly, with its `pinned` flag written back.
test('l12 a re-layout seeds every view from its previous entry: a pinned node keeps its exact place in the graph and in its views, unchanged nodes stay, and the flag survives', async () => {
  const { layoutModel } = await lazy();
  const first = await layoutModel(model);
  const withNode = (id) => model.views.filter((v) => viewNodeIds(model, v).includes(id)).map((v) => v.id);
  const homes = withNode('token-guard');
  assert.ok(homes.length >= 2, `the fixture should show token-guard in several views, got ${homes.join(',')}`);
  const seed = clone(first);
  seed.graph.nodes['token-guard'] = { ...seed.graph.nodes['token-guard'], x: 777, y: 555, pinned: true };
  homes.forEach((v, i) => {
    seed.views[v].nodes['token-guard'] = { ...seed.views[v].nodes['token-guard'], x: 640 + i * 10, y: 480 + i * 10, pinned: true };
  });
  const grown = withNewNode();
  const next = await layoutModel(grown, { layout: seed });

  // the global graph keeps its pin (BF8.3 did not touch this)
  assert.deepEqual([next.graph.nodes['token-guard'].x, next.graph.nodes['token-guard'].y], [777, 555]);
  // every view holding the pinned node keeps it at its pinned place, flagged, and still inside its zones
  homes.forEach((v, i) => {
    const p = next.views[v].nodes['token-guard'];
    assert.deepEqual([p.x, p.y], [640 + i * 10, 480 + i * 10], `${v}: the pinned node moved`);
    assert.equal(p.pinned, true, `${v}: the pinned flag was dropped`);
    for (const z of zoneChainOf(grown, grown.nodes.find((n) => n.id === 'token-guard').zone)) {
      assert.ok(inside(p, next.views[v].zones[z]), `${v}: the pinned node lies outside zone ${z}`);
    }
    // a node nobody pinned carries no flag
    for (const [id, q] of Object.entries(next.views[v].nodes)) if (id !== 'token-guard') assert.equal(q.pinned, undefined, `${v}: ${id} gained a pin`);
  });
  // a view that does not show the node is not disturbed by the pin elsewhere, and an unpinned view keeps its seeded boxes
  // after one node is added to the model: the nodes of a view the new node joins do not move
  const joined = model.views.filter((v) => viewNodeIds(grown, v).includes('fuel-surcharge-service')).map((v) => v.id);
  assert.ok(joined.length > 0, 'the added node should appear in some view');
  for (const v of model.views) {
    const before = clone(first).views[v.id];
    const after = next.views[v.id];
    for (const id of viewNodeIds(model, v)) {
      if (id === 'token-guard') continue;
      const a = before.nodes[id];
      const b = after.nodes[id];
      assert.ok(Math.abs(a.x - b.x) <= TOL && Math.abs(a.y - b.y) <= TOL && a.w === b.w && a.h === b.h,
        `${v.id}: ${id} moved from (${a.x},${a.y}) to (${b.x},${b.y})`);
    }
  }
  // seeding a view with its own output is a fixed point
  const again = await layoutModel(model, { layout: first });
  assert.equal(JSON.stringify(again), JSON.stringify(first), 'seeding with its own output must be a fixed point');
});

// BF8.26: a line no direct curve keeps clear and no detour reaches (routeDetour returns null) keeps its direct curve, and the state
// records it (`unrouted`, the keys of such lines) instead of drawing a line over a box with no signal. A real layout leaves no line
// boxed in (the packing keeps the channels open), so the boxed-in pair is simulated by a router that finds no route, handed to the
// group-state routine as its `route` option (BF8.29: a parameter of that one call, not a mutable export of the module).
const crossesBox = (state, key) => {
  const pts = routePts(state.edges[key]);
  return Object.values(state.nodes).some((r) => pts.slice(1).some((q, i) => segInside(pts[i], q, r)));
};
// the overview state of the hub model's system view, laid out by `layoutGroupState` with the given options
const overviewState = async (options) => {
  const { viewProjection, folderGroups, layoutGroupState } = await lazy();
  const m = hubModel();
  const sub = viewProjection(m, m.views[0]);
  return layoutGroupState(sub, folderGroups(sub.nodes), null, options);
};
const layoutWithoutRoutes = async () => {
  const collapsed = await overviewState({ route: () => null });
  return { views: { system: { groups: { collapsed, open: {} } } } };
};

test('l13 a layout whose lines all find a route records nothing: no state carries `unrouted`, and there is nothing to report', async () => {
  const { layoutModel, unroutedNotes } = await lazy();
  const lay = await layoutModel(hubModel());
  const g = lay.views.system.groups;
  for (const [name, st] of [['collapsed', g.collapsed], ...Object.entries(g.open)]) assert.ok(!('unrouted' in st), `${name} carries unrouted`);
  assert.deepEqual(unroutedNotes(lay), []);
  assert.deepEqual(unroutedNotes(await layoutModel(model)), []);
  // the default router is the shipped one: the routine called with no option draws what layoutModel wrote for the same state
  assert.deepEqual(await overviewState(), g.collapsed, 'no option: the shipped router');
});

test('l14 a line with no route is kept as its direct curve and recorded: `unrouted` lists, in key order, every line of the state that crosses a box', async () => {
  const lay = await layoutWithoutRoutes();
  const c = lay.views.system.groups.collapsed;
  assert.ok(Array.isArray(c.unrouted) && c.unrouted.length > 0, 'a state whose router finds no route records the lines it could not route');
  assert.deepEqual(c.unrouted, [...c.unrouted].sort(), 'the keys are in order');
  // the record also holds a line that only runs closer to a box than the layout's clearance, so it may list more than the crossings
  const crossing = Object.keys(c.edges).filter((k) => crossesBox(c, k));
  assert.ok(crossing.length > 0, 'the stand-in router leaves lines over boxes');
  assert.deepEqual(crossing.filter((k) => !c.unrouted.includes(k)), [], 'every line that crosses a box is recorded');
  assert.ok(c.unrouted.length < Object.keys(c.edges).length, 'a line whose direct curve is clear is not recorded');
  for (const k of c.unrouted) assert.equal(c.edges[k].sections.length, 1, `${k} is still drawn`);
});

test('l15 unroutedNotes names each state with unrouted lines, and design.md no longer promises that no line crosses a box', async () => {
  const { unroutedNotes } = await lazy();
  const lay = await layoutWithoutRoutes();
  const notes = unroutedNotes(lay);
  const c = lay.views.system.groups.collapsed;
  assert.ok(notes.length >= 1 && notes.every((s) => typeof s === 'string' && s.startsWith('layout: ')), notes.join('\n'));
  assert.ok(notes.some((s) => s.includes('system') && s.includes(String(c.unrouted.length))), `the overview's note names the view and the count: ${notes[0]}`);
  const design = readFileSync(fileURLToPath(new URL('../docs/design.md', import.meta.url)), 'utf8');
  assert.ok(design.includes('routed clear of the boxes where a route exists'), 'design.md says where the guarantee holds');
  assert.ok(!design.includes('so they do not cross a node they do not touch'), 'design.md no longer claims every line avoids every box');
});

test('l17 the module exports no mutable router: the stand-in router is a parameter of one group-state call, and a call without it is untouched by a call with it', async () => {
  const mod = await lazy();
  assert.ok(!('ROUTING' in mod), 'no exported ROUTING object');
  assert.ok(!/export const ROUTING|ROUTING\./.test(readFileSync(CLI, 'utf8')), 'layout.mjs keeps no mutable router seam');
  const before = JSON.stringify(await overviewState());
  assert.ok((await overviewState({ route: () => null })).unrouted?.length > 0, 'the stand-in router records lines');
  assert.equal(JSON.stringify(await overviewState()), before, 'the stand-in leaves no trace on the next call');
});

test('l16 layoutModel takes no groupOrder option: the placement by relation weight is the only path, and the source carries no test-only packing branch', async () => {
  const { layoutModel } = await lazy();
  const m = hubModel();
  const plain = JSON.stringify(await layoutModel(m));
  for (const groupOrder of ['name', 'flow']) {
    assert.equal(JSON.stringify(await layoutModel(m, { groupOrder })), plain, `groupOrder: '${groupOrder}' changes nothing`);
  }
  const src = readFileSync(CLI, 'utf8');
  assert.ok(!src.includes('groupOrder'), 'layout.mjs no longer mentions groupOrder');
  assert.ok(!/order === 'weight'|order === 'name'/.test(src), 'layout.mjs keeps no order branch');
});

// A generic ER model: 19 entities in six unconnected clusters (a parent with children, one foreign key each)
const erClusters = () => {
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

test('l18 an ER model of 19 entities in unconnected clusters is packed to a drawing near 16:9, entities do not overlap, and two runs are byte-identical', async () => {
  const { layoutModel } = await lazy();
  const m = erClusters();
  assert.equal(m.entities.length, 19);
  const a = await layoutModel(m);
  const b = await layoutModel(clone(m));
  assert.equal(JSON.stringify(a.er), JSON.stringify(b.er), 'two runs differ');
  const rs = Object.values(a.er.entities);
  assert.equal(rs.length, 19);
  const pts = Object.values(a.er.relations).flatMap((r) => r.sections.flatMap((s) => [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]));
  const xs = [...rs.flatMap((r) => [r.x, r.x + r.w]), ...pts.map((p) => p.x)];
  const ys = [...rs.flatMap((r) => [r.y, r.y + r.h]), ...pts.map((p) => p.y)];
  const w = Math.max(...xs) - Math.min(...xs);
  const h = Math.max(...ys) - Math.min(...ys);
  const aspect = w / h;
  assert.ok(aspect >= 1.2 && aspect <= 2.6, `the ER drawing is ${Math.round(w)} x ${Math.round(h)} (aspect ${aspect.toFixed(2)}), not near 16:9`);
  for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) assert.ok(!overlap(rs[i], rs[j]), `entities ${i} and ${j} overlap`);
  for (const r of Object.values(a.er.relations)) for (const s of r.sections) for (const p of [s.startPoint, s.endPoint]) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
});

// BUG-87: one hub entity related to many others is one connected component, so ER_PACK could not separate it and the
// component laid out very wide or very tall. A generic ER: one hub with 13 related entities plus 5 singletons.
const erHub = () => {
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

test('l21 an ER with one hub related to 13 entities plus 5 singletons lays out with an aspect between 1.0 and 2.6, no overlap, and byte-identical runs', async () => {
  const { layoutModel } = await lazy();
  const m = erHub();
  assert.equal(m.entities.length, 19);
  const a = await layoutModel(m);
  const b = await layoutModel(clone(m));
  assert.equal(JSON.stringify(a.er), JSON.stringify(b.er), 'two runs differ');
  const rs = Object.values(a.er.entities);
  assert.equal(rs.length, 19);
  const pts = Object.values(a.er.relations).flatMap((r) => r.sections.flatMap((s) => [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]));
  const xs = [...rs.flatMap((r) => [r.x, r.x + r.w]), ...pts.map((p) => p.x)];
  const ys = [...rs.flatMap((r) => [r.y, r.y + r.h]), ...pts.map((p) => p.y)];
  const w = Math.max(...xs) - Math.min(...xs);
  const h = Math.max(...ys) - Math.min(...ys);
  const aspect = w / h;
  assert.ok(aspect >= 1.0 && aspect <= 2.6, `the ER drawing is ${Math.round(w)} x ${Math.round(h)} (aspect ${aspect.toFixed(2)}), outside 1.0..2.6`);
  for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) assert.ok(!overlap(rs[i], rs[j]), `entities ${i} and ${j} overlap`);
});

// BUG-93: the ER retry for a drawing outside ER_ASPECT had a tall branch (Coffman-Graham) but no fixture reached the wide one.
// A generic ER: one long chain of 12 related entities, each with a few fields, is one connected component laid out as one wide row.
const erChain = (n = 12) => {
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

test('l23 an ER whose first pass is wider than aspect 2.6 is laid out within 1.0..2.6, no overlap, and byte-identical runs', async () => {
  const { layoutModel } = await lazy();
  const m = erChain(12);
  const a = await layoutModel(m);
  const b = await layoutModel(clone(m));
  assert.equal(JSON.stringify(a.er), JSON.stringify(b.er), 'two runs differ');
  const rs = Object.values(a.er.entities);
  assert.equal(rs.length, 12);
  const pts = Object.values(a.er.relations).flatMap((r) => r.sections.flatMap((s) => [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]));
  const xs = [...rs.flatMap((r) => [r.x, r.x + r.w]), ...pts.map((p) => p.x)];
  const ys = [...rs.flatMap((r) => [r.y, r.y + r.h]), ...pts.map((p) => p.y)];
  const w = Math.max(...xs) - Math.min(...xs);
  const h = Math.max(...ys) - Math.min(...ys);
  const aspect = w / h;
  assert.ok(aspect >= 1.0 && aspect <= 2.6, `the ER drawing is ${Math.round(w)} x ${Math.round(h)} (aspect ${aspect.toFixed(2)}), outside 1.0..2.6`);
  for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) assert.ok(!overlap(rs[i], rs[j]), `entities ${i} and ${j} overlap`);
  for (const r of Object.values(a.er.relations)) for (const s of r.sections) for (const p of [s.startPoint, s.endPoint]) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
});

// BF9-R4: the wide-ER retry ran every ER_WRAP_FACTORS pass whenever the first pass was wider than 2.6, with no early exit. The retry
// stops at the first try inside 1.0..2.6 and near 16:9, so the number of ER passes (stats.erPasses) stays well under a full sweep.
test('l27 the wide-ER retry stops once a try is near 16:9: a 12-, 40- and 100-entity chain take at most 5 ER passes, not a full sweep of 12, and stay in aspect', async () => {
  const { layoutModel } = await lazy();
  const FULL_SWEEP = 12; // the first pass plus the 11 ER_WRAP_FACTORS tries
  for (const n of [12, 40, 100]) {
    const stats = {};
    const m = erChain(n);
    const a = await layoutModel(m, { stats });
    assert.ok(Number.isInteger(stats.erPasses) && stats.erPasses >= 2, `${n} entities: erPasses is ${stats.erPasses}; a wide first pass owes at least one retry`);
    // the first pass plus a bisection of the 11 factors: at most 1 + 4 passes, however long the chain
    assert.ok(stats.erPasses <= 5, `${n} entities: ${stats.erPasses} ER passes; the retry did not stop near 16:9 (a full sweep is ${FULL_SWEEP})`);
    const rs = Object.values(a.er.entities);
    const pts = Object.values(a.er.relations).flatMap((r) => r.sections.flatMap((s) => [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]));
    const xs = [...rs.flatMap((r) => [r.x, r.x + r.w]), ...pts.map((p) => p.x)];
    const ys = [...rs.flatMap((r) => [r.y, r.y + r.h]), ...pts.map((p) => p.y)];
    const aspect = (Math.max(...xs) - Math.min(...xs)) / (Math.max(...ys) - Math.min(...ys));
    assert.ok(aspect >= 1.0 && aspect <= 2.6, `${n} entities: aspect ${aspect.toFixed(2)} outside 1.0..2.6`);
    assertRelationsRouted(a.er, m);
  }
  const hubStats = {};
  await layoutModel(erHub(), { stats: hubStats });
  assert.ok(hubStats.erPasses >= 1 && hubStats.erPasses <= 12, `the hub ER took ${hubStats.erPasses} ER passes`);
});

// BF9-R2: BUG-87 expects relations to stay routed, but the aspect cases above would pass if every relation lost its sections
// (the aspect would then come from the entities alone). Every relation of the model has a layout entry, every entry has at least one
// section with finite points, and the line's two ends touch the two entities it relates.
const assertRelationsRouted = (er, m) => {
  assert.equal(Object.keys(er.relations).length, m.relations.length, 'every relation has a layout entry');
  const touches = (p, e) => p.x >= e.x - 1 && p.x <= e.x + e.w + 1 && p.y >= e.y - 1 && p.y <= e.y + e.h + 1;
  for (const r of m.relations) {
    const key = `${r.from.entity}.${r.from.field}->${r.to.entity}.${r.to.field}`;
    const rel = er.relations[key];
    assert.ok(rel && rel.sections.length >= 1, `${key}: no routed section`);
    for (const s of rel.sections) for (const p of [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), `${key}: a point is not finite`);
    const first = rel.sections[0].startPoint;
    const last = rel.sections[rel.sections.length - 1].endPoint;
    assert.ok(touches(first, er.entities[r.from.entity]), `${key}: the start does not touch ${r.from.entity}`);
    assert.ok(touches(last, er.entities[r.to.entity]), `${key}: the end does not touch ${r.to.entity}`);
  }
};

test('l26 the hub ER (13 relations) and the wide-chain ER keep every relation routed: a layout entry each, finite section points, both ends touching their entities', async () => {
  const { layoutModel } = await lazy();
  const hub = erHub();
  const a = await layoutModel(hub);
  assert.equal(hub.relations.length, 13);
  assert.equal(Object.keys(a.er.relations).length, 13);
  assertRelationsRouted(a.er, hub);
  const chain = erChain(12);
  const c = await layoutModel(chain);
  assert.equal(Object.keys(c.er.relations).length, 11);
  assertRelationsRouted(c.er, chain);
});

// BUG-78: a seed box that still holds its nodes is kept, so a view seeded from a large previous layout stayed as sparse as it was
// (two unconnected nodes 250 units apart in a zone of 436 x 491). A view whose zone box is mostly empty is laid out compactly again;
// a pinned node keeps its place, and the output stays deterministic.
const sparseModel = () => {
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
const areaOf = (r) => r.w * r.h;
test('l19 a two-node view seeded from a large previous layout gets a bounded zone box, keeps a pin and stays deterministic', async () => {
  const { layoutModel } = await lazy();
  const m = sparseModel();
  const fresh = await layoutModel(m);
  const compact = fresh.views.pair;
  const compactArea = areaOf(compact.zones['zb-web']);
  // the previous layout: the second node moved far away, the zone box grown to hold both and then some
  const big = clone(fresh);
  const a = big.views.pair.nodes['web-app'];
  const b = big.views.pair.nodes['local-prefs'];
  b.x = a.x + a.w + 250; b.y = a.y + 300;
  big.views.pair.zones['zb-web'] = { x: a.x - 40, y: a.y - 40, w: 436 + 400, h: 491 + 400 };
  const first = await layoutModel(m, { layout: big });
  const area = areaOf(first.views.pair.zones['zb-web']);
  assert.ok(area <= compactArea * 1.5, `the zone box stayed ${Math.round(area)} units^2 against ${Math.round(compactArea)} compact`);
  const na = first.views.pair.nodes['web-app'];
  const nb = first.views.pair.nodes['local-prefs'];
  assert.ok(inside(na, first.views.pair.zones['zb-web']) && inside(nb, first.views.pair.zones['zb-web']), 'the nodes lie inside the zone');
  assert.ok(!overlap(na, nb), 'the nodes do not overlap');
  assert.ok(Math.abs(nb.y - na.y) < 250, `the nodes still sit ${Math.round(Math.abs(nb.y - na.y))} apart`);
  // deterministic: two runs, and its own output as the seed, are byte-identical
  const second = await layoutModel(clone(m), { layout: clone(big) });
  assert.equal(JSON.stringify(second), JSON.stringify(first), 'two runs differ');
  const again = await layoutModel(m, { layout: first });
  assert.equal(JSON.stringify(again.views), JSON.stringify(first.views), 'seeding with its own output must be a fixed point');
  // a pin survives the compaction, exactly, and carries its flag
  const pinned = clone(big);
  pinned.views.pair.nodes['local-prefs'] = { ...b, x: b.x + 40, y: b.y + 40, pinned: true };
  const withPin = await layoutModel(m, { layout: pinned });
  const p = withPin.views.pair.nodes['local-prefs'];
  assert.deepEqual([p.x, p.y, p.pinned], [b.x + 40, b.y + 40, true], 'the pinned node moved');
  const q = withPin.views.pair.nodes['web-app'];
  assert.ok(!overlap(p, q) && inside(p, withPin.views.pair.zones['zb-web']) && inside(q, withPin.views.pair.zones['zb-web']), 'the pin and its neighbour fit the zone');
  const withPin2 = await layoutModel(m, { layout: clone(pinned) });
  assert.equal(JSON.stringify(withPin2), JSON.stringify(withPin), 'two pinned runs differ');
  assert.equal(JSON.stringify((await layoutModel(m, { layout: withPin })).views), JSON.stringify(withPin.views), 'the pinned output is not a fixed point');
});

// BUG-81: in a grouped view, a count badge sat on the edge of a box, and with a group open a line ran through the open frame's title
// (the group's label and node count, drawn at the frame's top left). In every state - the overview and each one-group-open state - no
// count badge overlaps a box, and in an open state no line crosses the frame's title band (its top left, as wide as the label).
test('l20 in a grouped view with an open group no count badge overlaps a box and no line crosses the open frame\'s title band', async () => {
  const { layoutModel } = await lazy();
  const m = hubModel();
  const lay = await layoutModel(m);
  const g = lay.views.system.groups;
  assert.ok(g && g.list.length >= 12, 'the fixture is grouped');
  const bad = [];
  for (const [name, state, open] of [['collapsed', g.collapsed, null], ...Object.entries(g.open).map(([id, st]) => [`open ${id}`, st, id])]) {
    const boxes = Object.entries(state.nodes).filter(([id]) => id !== open).map(([id, r]) => ({ id, ...r }));
    for (const [k, route] of Object.entries(state.edges)) {
      for (const [type, p] of Object.entries(route.badges ?? {})) {
        const count = m.edges.filter((e) => (g.of[e.from] && g.of[e.from] !== open ? g.of[e.from] : e.from) + '>' + (g.of[e.to] && g.of[e.to] !== open ? g.of[e.to] : e.to) === k && e.type === type).length;
        const w = badgeW(count), pill = { x: p.x - w / 2, y: p.y - BADGE_H / 2, w, h: BADGE_H };
        for (const b of boxes) if (overlap(pill, b)) bad.push(`${name}: the ${k} ${type} badge overlaps ${b.id}`);
      }
    }
    if (open) {
      const f = state.nodes[open], label = g.list.find((x) => x.id === open).label;
      // the title is the label at 10px from the left and 19px down, and "N nodes" at 34px: a band 8.2px a character wide, 38px tall
      const band = { x: f.x, y: f.y, w: Math.min(f.w, label.length * 8.2 + 14), h: 38 };
      for (const [k, route] of Object.entries(state.edges)) {
        for (const [type, p] of Object.entries(route.badges ?? {})) {
          const count = m.edges.filter((e) => (g.of[e.from] && g.of[e.from] !== open ? g.of[e.from] : e.from) + '>' + (g.of[e.to] && g.of[e.to] !== open ? g.of[e.to] : e.to) === k && e.type === type).length;
          const w = badgeW(count);
          if (overlap({ x: p.x - w / 2, y: p.y - BADGE_H / 2, w, h: BADGE_H }, band)) bad.push(`${name}: the ${k} ${type} badge overlaps the frame title`);
        }
      }
      for (const [k, route] of Object.entries(state.edges)) {
        const pts = routePts(route);
        if (pts.slice(1).some((q, i) => segInside(pts[i], q, band))) bad.push(`${name}: the ${k} line crosses the frame title`);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test('l22 in every view of the golden fixture each zone box is at least its label width at 11px plus padding', async () => {
  const { layoutModel } = await lazy();
  const layout = await layoutModel(model);
  const need = (z) => String(z.label ?? z.id).length * 8.2 + 24; // 11px capitals with letter spacing, plus the box padding
  const frames = [['whole system', layout.graph], ...Object.entries(layout.views).map(([id, v]) => [`view ${id}`, v])];
  const bad = [];
  for (const [name, frame] of frames) {
    for (const [id, box] of Object.entries(frame.zones)) {
      const z = model.zones.find((x) => x.id === id);
      if (box.w + 0.01 < need(z)) bad.push(`${name}: zone ${id} is ${box.w}px wide, its label needs ${need(z).toFixed(1)}px`);
    }
  }
  assert.ok(frames.length > 1, 'the golden fixture has views');
  assert.deepEqual(bad, []);
});

// BUG-95-7q7: Zones.boxes widens a seeded zone box to its label width but never checked the neighbouring zones, so a narrow zone with a
// long label, seeded right beside another zone, grew into it. A seeded re-layout keeps every zone box clear of every other and wide
// enough for its label, in the whole-system graph and in each view.
const twoZoneModel = () => {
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
test('l24 a seeded layout with a narrow zone of a long label beside another zone re-lays with no zone box overlap and the label fitting', async () => {
  const { layoutModel } = await lazy();
  const m = twoZoneModel();
  const fresh = await layoutModel(m);
  const need = (id) => String(m.zones.find((z) => z.id === id).label ?? id).length * 8.2 + 24;
  // the seed: each zone box hugs its node (narrower than the label of zb-web) and the two sit side by side, 60px between the nodes, left to right
  const seed = clone(fresh);
  for (const frame of [seed.graph, seed.views.pair]) {
    const a = frame.nodes['web-app'], b = frame.nodes['ingress-gw'];
    a.x = 100; a.y = 100; b.x = a.x + a.w + 60; b.y = 100;
    frame.zones['zb-web'] = { x: a.x - 12, y: a.y - 36, w: a.w + 24, h: a.h + 48 };
    frame.zones['zg-ingress'] = { x: b.x - 12, y: b.y - 36, w: b.w + 24, h: b.h + 48 };
  }
  assert.ok(seed.graph.zones['zb-web'].w < need('zb-web'), 'the seeded zone is narrower than its label');
  const next = await layoutModel(m, { layout: seed });
  const bad = [];
  for (const [name, frame] of [['whole system', next.graph], ['view pair', next.views.pair]]) {
    const ids = Object.keys(frame.zones);
    assert.equal(ids.length, 2, `${name}: both zones have a box`);
    for (const id of ids) {
      if (frame.zones[id].w + 0.01 < need(id)) bad.push(`${name}: zone ${id} is ${frame.zones[id].w}px wide, its label needs ${need(id).toFixed(1)}px`);
    }
    if (overlap(frame.zones[ids[0]], frame.zones[ids[1]])) bad.push(`${name}: zone boxes ${ids[0]} and ${ids[1]} overlap`);
    for (const n of Object.values(m.nodes)) if (frame.nodes[n.id] && !inside(frame.nodes[n.id], frame.zones[n.zone])) bad.push(`${name}: ${n.id} lies outside zone ${n.zone}`);
  }
  assert.deepEqual(bad, []);
  const again = await layoutModel(clone(m), { layout: clone(seed) });
  assert.equal(JSON.stringify(again), JSON.stringify(next), 'two runs differ');
});

// the same, with a zone on each side of the narrow long-labelled one: neither side has room, so the neighbouring members shift
test('l25 a narrow long-labelled zone boxed in by a zone on each side re-lays with no zone box overlap, the label fitting and the nodes inside their zones', async () => {
  const { layoutModel } = await lazy();
  const m = twoZoneModel();
  m.zones = clone(model).zones.filter((z) => ['zx-partners', 'zb-web', 'zg-ingress'].includes(z.id));
  m.nodes = clone(model).nodes.filter((n) => ['carrier-api', 'web-app', 'ingress-gw'].includes(n.id)).map((n) => ({ ...n, parent: undefined }));
  m.views = [{ id: 'trio', title: 'Trio', nodes: ['carrier-api', 'web-app', 'ingress-gw'] }];
  const fresh = await layoutModel(m);
  const need = (id) => String(m.zones.find((z) => z.id === id).label ?? id).length * 8.2 + 24;
  const seed = clone(fresh);
  for (const frame of [seed.graph, seed.views.trio]) {
    let x = 100;
    for (const [id, zone] of [['carrier-api', 'zx-partners'], ['web-app', 'zb-web'], ['ingress-gw', 'zg-ingress']]) {
      const n = frame.nodes[id];
      n.x = x; n.y = 100;
      frame.zones[zone] = { x: n.x - 12, y: n.y - 36, w: n.w + 24, h: n.h + 48 };
      x += n.w + 60;
    }
  }
  assert.ok(seed.graph.zones['zb-web'].w < need('zb-web'), 'the seeded zone is narrower than its label');
  const next = await layoutModel(m, { layout: seed });
  const bad = [];
  for (const [name, frame] of [['whole system', next.graph], ['view trio', next.views.trio]]) {
    const ids = Object.keys(frame.zones);
    assert.equal(ids.length, 3, `${name}: every zone has a box`);
    for (const id of ids) if (frame.zones[id].w + 0.01 < need(id)) bad.push(`${name}: zone ${id} is ${frame.zones[id].w}px wide, its label needs ${need(id).toFixed(1)}px`);
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) if (overlap(frame.zones[ids[i]], frame.zones[ids[j]])) bad.push(`${name}: zone boxes ${ids[i]} and ${ids[j]} overlap`);
    for (const n of m.nodes) if (!inside(frame.nodes[n.id], frame.zones[n.zone])) bad.push(`${name}: ${n.id} lies outside zone ${n.zone}`);
  }
  assert.deepEqual(bad, []);
  const again = await layoutModel(clone(m), { layout: clone(seed) });
  assert.equal(JSON.stringify(again), JSON.stringify(next), 'two runs differ');
  assert.equal(JSON.stringify((await layoutModel(m, { layout: next })).graph), JSON.stringify(next.graph), 'the output is not a fixed point');
});

// BF9-R1: the seeded branch ran a full fresh ELK layout for the global graph and for every view just to compare zone areas, so a
// seeded layout that was already compact paid for ELK it did not need. A cheap precheck (a zone box clearly bigger than its members
// need) now gates that run. `stats` is an observer: layoutModel(model, { layout, stats }) counts the fresh runs in stats.freshElkRuns.
test('l25 a dense seeded layout runs no fresh ELK layout, a sparse one still does, and the output is unchanged', async () => {
  const { layoutModel } = await lazy();
  // dense: the golden layout seeded with itself is a fixed point and needs no fresh run at all
  const first = await layoutModel(model);
  const denseStats = {};
  const dense = await layoutModel(model, { layout: first, stats: denseStats });
  assert.equal(denseStats.freshElkRuns, 0, 'a compact seeded layout still ran a fresh ELK layout');
  assert.equal(JSON.stringify(dense), JSON.stringify(first), 'seeding with its own output must be a fixed point');
  // a new node added to a dense seed: still compact, still no fresh run
  const grown = withNewNode();
  const grownStats = {};
  await layoutModel(grown, { layout: first, stats: grownStats });
  assert.equal(grownStats.freshElkRuns, 0, 'a seeded layout with one parked node ran a fresh ELK layout');
  // sparse: the l19 setup (a zone box far larger than its two nodes) still runs the fresh layout, and compacts
  const m = sparseModel();
  const fresh = await layoutModel(m);
  const big = clone(fresh);
  const a = big.views.pair.nodes['web-app'];
  const b = big.views.pair.nodes['local-prefs'];
  b.x = a.x + a.w + 250; b.y = a.y + 300;
  big.views.pair.zones['zb-web'] = { x: a.x - 40, y: a.y - 40, w: 436 + 400, h: 491 + 400 };
  const sparseStats = {};
  const out = await layoutModel(m, { layout: big, stats: sparseStats });
  assert.ok(sparseStats.freshElkRuns >= 1, 'a sparse seeded view skipped the fresh ELK layout');
  assert.ok(areaOf(out.views.pair.zones['zb-web']) <= areaOf(fresh.views.pair.zones['zb-web']) * 1.5, 'the sparse view was not compacted');
  // the observer changes nothing: the same call without it is byte-identical
  assert.equal(JSON.stringify(await layoutModel(m, { layout: clone(big) })), JSON.stringify(out), 'stats changed the output');
});

// BUG-99: the wide-ER search bisects ER_WRAP_FACTORS on the assumption that the aspect grows with the factor. When it does not
// (a non-monotone input) the bisection can end having visited only out-of-bounds tries while an unvisited factor is in bounds. The
// search is a pure helper (a factor list and an aspect-of-factor function), so a stubbed sequence tests it deterministically.
test('l28 the wide-ER wrap search sweeps the factors the bisection skipped when it found no in-bounds try, keeps the nearest to 16:9, and stays at 4 passes when the aspect is monotone', async () => {
  const { searchErWrap, ER_WRAP_FACTORS: F } = await lazy();
  assert.equal(F.length, 11);
  const run = async (by, base = 5) => {
    const seen = [];
    const out = await searchErWrap(F, async (c) => { seen.push(c); return by(F.indexOf(c)); }, base);
    return { ...out, seen };
  };
  // monotone: the aspect grows with the index; the bisection alone ends on the in-bounds index 10 in 4 passes and sweeps nothing
  const mono = await run((i) => 0.3 + i * 0.1);
  assert.equal(mono.passes, 4, 'monotone: the bisection should use 4 passes');
  assert.equal(mono.seen.length, 4);
  assert.equal(mono.index, 10);
  // non-monotone: the bisection visits indices 5, 2, 0, all wider than the target and out of bounds; index 1 alone is in bounds
  const a = await run((i) => (i === 1 ? 1.9 : 3.5));
  assert.equal(a.index, 1, 'the in-bounds factor the bisection skipped was not found');
  assert.equal(a.factor, F[1]);
  assert.deepEqual(a.seen, [F[5], F[2], F[0], F[1]], 'the sweep did not run in factor order after the bisection');
  assert.equal(a.passes, 4);
  // an in-bounds try farther from 16:9 than ER_NEAR does not end the sweep; the sweep ends at the first near try (index 9)
  const b = await run((i) => (i === 7 ? 2.4 : i === 9 ? 2.0 : 3.5));
  assert.equal(b.index, 9, 'the nearest in-bounds try was not kept');
  assert.equal(b.passes, 10, 'the sweep should stop at the near-16:9 try after the 3 bisection passes and the 7 lower unvisited factors');
  assert.equal(new Set(b.seen).size, b.seen.length, 'a factor was tried twice');
  // nothing in bounds anywhere: every factor is tried once and the nearest to 16:9 is kept
  const c = await run((i) => (i === 4 ? 2.8 : 3 + i * 0.1));
  assert.equal(c.index, 4);
  assert.equal(c.passes, 11);
  // nothing beats the first pass: no factor is chosen
  const d = await run(() => 9, 5);
  assert.equal(d.index, -1);
  assert.equal(d.factor, undefined);
});
