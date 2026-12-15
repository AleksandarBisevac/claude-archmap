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
