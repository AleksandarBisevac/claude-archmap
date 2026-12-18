import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Case ids (l1, l2, ...) lead every title so the suite prints them first.
// The golden fixture is the layout input; layout.mjs vendors elkjs (assets/viewer/elk.bundled.js).
const CLI = fileURLToPath(new URL('../scripts/layout.mjs', import.meta.url));
const MODEL = fileURLToPath(new URL('./fixtures/golden/architecture.model.json', import.meta.url));
const model = JSON.parse(readFileSync(MODEL, 'utf8'));
const lazy = () => import('../scripts/layout.mjs');
// the layout's sources: the entry and every module under scripts/layout/, [path from scripts/, text]
const LAYOUT_DIR = fileURLToPath(new URL('../scripts/layout/', import.meta.url));
const moduleFiles = () => readdirSync(LAYOUT_DIR).filter((f) => f.endsWith('.mjs')).sort();
const layoutSources = () => [['layout.mjs', readFileSync(CLI, 'utf8')], ...moduleFiles().map((f) => [`layout/${f}`, readFileSync(join(LAYOUT_DIR, f), 'utf8')])];
// the model builders live in tests/helpers/layout-fixtures.mjs (shared with the golden snapshots of tests/layout-golden.test.mjs)
import { hubModel, spokeModel, prefixModel, singlesModel, corridorModel, erClusters, erHub, erChain, sparseModel, twoZoneModel,
  SRC_FEATURES, SRC_SHARED, GROUPED_FIXTURES } from './helpers/layout-fixtures.mjs';
// BUG-94-ng0: the crowding helpers are the layout's own: the layout chooses drawings by the same measure the tests assert
// (BUG-138-ng0: and so are the constants: a constant of the layout is imported, not copied)
const { routePts, segInside, sharedLength, crowdingOf, viewProjection, folderGroups, layoutGroupState, PACK_W, LABEL_CHAR, FRAME_PAD,
  BADGE_H, BADGE_GAP, BADGE_SHIFT, PEER_GAP, badgeWidth, WIDEN_PASSES, WIDEN_EXTRA, WIDEN_GROWTH } = await lazy();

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

// BUG-69-v3w: the grouped overview of a real 81-node frontend (15 groups) packed its folder boxes in the order of their lines, so the two
// hub groups (shared and core, eleven nodes each, the ends of most relations) landed in the bottom row: their lines took long
// detours around the zone and the count badges near the hubs piled on each other. The hub fixture is shaped like that case: eleven
// feature folders that each lean on shared and core, a thin web of imports between features, an API folder and a stores folder.
const distToPoly = (pt, pts) => Math.min(...pts.slice(1).map((q, i) => {
  const p = pts[i], dx = q.x - p.x, dy = q.y - p.y, L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, ((pt.x - p.x) * dx + (pt.y - p.y) * dy) / L2)) : 0;
  return Math.hypot(pt.x - (p.x + t * dx), pt.y - (p.y + t * dy));
}));
// BUG-138-ng0: the grouped-view tests assert properties that hold of any grouped input, over every state (the overview and each open
// group) of every fixture of GROUPED_FIXTURES; the exact bytes are pinned once, by the snapshots of tests/layout-golden.test.mjs. A test
// that needs a state on a given path (a pruned drawing kept, extra widening passes) searches these states by the layout's own stats, and
// fails for want of one only when no fixture has any. The states are laid out once and shared: a test must not change what it is given.
const GROUPED = Object.keys(GROUPED_FIXTURES);
const REGULAR_PASSES = 1 + WIDEN_PASSES;
const once = (make) => {
  const kept = new Map();
  return (...args) => {
    const key = JSON.stringify(args);
    if (!kept.has(key)) kept.set(key, make(...args));
    return kept.get(key);
  };
};
const fixtureOf = once((fixture) => {
  const m = GROUPED_FIXTURES[fixture]();
  const sub = viewProjection(m, m.views[0]);
  const g = folderGroups(sub.nodes);
  return { m, sub, g, ids: [null, ...g.list.map((x) => x.id)] };
});
const statesOf = (fixture) => fixtureOf(fixture).ids.map((id) => ({ ...fixtureOf(fixture), fixture, id, name: `${fixture} ${id ? `open ${id}` : 'overview'}` }));
const ALL_STATES = GROUPED.flatMap(statesOf);
// a state as shipped, with its stats record; and with every drawing finished (`exhaustive`), at the shipped growth cap or another
const shippedOf = once(async (fixture, id) => {
  const { sub, g } = fixtureOf(fixture), stats = {};
  return { st: await layoutGroupState(sub, g, id, { stats }), stats };
});
const exhaustiveAt = once(async (fixture, id, growth) => {
  const { sub, g } = fixtureOf(fixture), stats = { exhaustive: true };
  return { st: await layoutGroupState(sub, g, id, { growth, stats }), stats };
});
const exhaustiveOf = (fixture, id, growth = WIDEN_GROWTH) => exhaustiveAt(fixture, id, growth); // (one key for the shipped cap, given or not)
// a state laid out afresh at another growth cap: a call that asks for its stats neither reads nor keeps a run (BUG-93-ng0)
const freshAt = once(async (fixture, id, growth) => {
  const { sub, g } = fixtureOf(fixture), stats = {};
  return { st: await layoutGroupState(sub, g, id, { growth, stats }), stats };
});
// the fixture as the public entry draws it; and a state drawn without a stats record on groups of its own, which is layoutModel's state
// where it groups the view
const drawnOf = once(async (fixture) => (await lazy()).layoutModel(GROUPED_FIXTURES[fixture]()));
const plainOf = once(async (fixture, id) => {
  const { m, sub } = fixtureOf(fixture), { groups } = (await drawnOf(fixture)).views[m.views[0].id];
  if (groups) return id ? groups.open[id] : groups.collapsed;
  return layoutGroupState(sub, folderGroups(sub.nodes), id);
});
// P22-R1..R4: a test of one path runs on the states that reach it (`found`), and on the overview of a fixture where none does, so that
// every fixture keeps a state (`states`). Its guard is that some state reaches the path, never that one shows a particular result.
const statesReaching = async (reaches) => {
  const found = [], states = [];
  for (const fixture of GROUPED) {
    const hits = [];
    for (const s of statesOf(fixture)) if (await reaches(s)) hits.push(s);
    found.push(...hits);
    states.push(...(hits.length ? hits : statesOf(fixture).slice(0, 1)));
  }
  return { found, states };
};
const heightOf = (st) => Math.max(...Object.values(st.zones).map((z) => z.y + z.h));
// the lines the viewer draws in a state: one per ordered pair of drawn ends, counting its relations per type
const linesOf = (m, g, open) => {
  const drawn = (id) => (g.of[id] && g.of[id] !== open ? g.of[id] : id);
  const lines = new Map();
  for (const e of m.edges) {
    const a = drawn(e.from), b = drawn(e.to);
    if (a === b) continue;
    const k = `${a}>${b}`;
    if (!lines.has(k)) lines.set(k, new Map());
    lines.get(k).set(e.type, (lines.get(k).get(e.type) ?? 0) + 1);
  }
  return lines;
};
const isGroupOf = (g) => (id) => g.list.some((x) => x.id === id);
// the count badges of a state: a line of two or more relations, or one with a group at an end, has one per relation type
const pillsOf = (m, g, st, open) => [...linesOf(m, g, open)].flatMap(([k, types]) => [...types]
  .filter(([, count]) => count > 1 || k.split('>').some(isGroupOf(g)))
  .map(([type, count]) => {
    const p = st.edges[k]?.badges?.[type], w = badgeWidth(count);
    assert.ok(p && Number.isFinite(p.x) && Number.isFinite(p.y), `open ${open}: ${k} ${type} has no badge point`);
    return { k, label: `${k} ${type}`, types: types.size, p, x: p.x - w / 2, y: p.y - BADGE_H / 2, w, h: BADGE_H };
  }));

test('l11 in every grouped fixture the box with the most relations of a zone sits off the edge of its rows and columns, lines are shorter than with the boxes packed by name, and in every state no line crosses a box that is not its end and no two count badges overlap', async () => {
  let grids = 0, grouped = 0;
  for (const fixture of GROUPED) {
    const { m, sub, g } = fixtureOf(fixture);
    const c = (await shippedOf(fixture, null)).st;
    // the public entry draws the same states, where it groups the view (GROUP_NODES_MIN)
    const drawn = (await drawnOf(fixture)).views[m.views[0].id].groups;
    if (drawn) {
      grouped++;
      assert.deepEqual(Object.keys(drawn.open).sort(), g.list.map((x) => x.id).sort(), `${fixture}: one state per open group`);
      for (const { id, name } of statesOf(fixture)) assert.equal(JSON.stringify(id ? drawn.open[id] : drawn.collapsed), JSON.stringify((await shippedOf(fixture, id)).st), `${name}: layoutModel wrote another state`);
    }
    // a box's weight: the relations with one end in it and the other outside it
    const boxFor = (id) => g.of[id] ?? id;
    const weight = new Map(Object.keys(c.nodes).map((id) => [id, 0]));
    const joins = m.edges.map((e) => [boxFor(e.from), boxFor(e.to)]).filter(([a, b]) => a !== b && weight.has(a) && weight.has(b));
    for (const pair of joins) for (const x of pair) weight.set(x, weight.get(x) + 1);
    const zoneOf = new Map([...sub.nodes, ...g.list].map((x) => [x.id, x.zone]));
    const centre = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
    const reach = (spots) => joins.reduce((sum, [a, b]) => sum + Math.hypot(spots.get(a).x - spots.get(b).x, spots.get(a).y - spots.get(b).y), 0);
    const spot = new Map(Object.entries(c.nodes).map(([id, r]) => [id, centre(r)]));
    const byName = new Map(spot);
    let grid = false;
    for (const zone of new Set(zoneOf.values())) {
      const boxes = Object.entries(c.nodes).filter(([id]) => zoneOf.get(id) === zone).map(([id, r]) => ({ id, ...r }));
      if (!boxes.length) continue;
      const tops = [...new Set(boxes.map((r) => r.y))].sort((u, v) => u - v); // a row's boxes share their top
      const most = Math.max(...boxes.map((r) => weight.get(r.id)));
      const central = (r) => {
        const row = tops.indexOf(r.y), mates = boxes.filter((x) => x.y === r.y).sort((u, v) => u.x - v.x), col = mates.indexOf(r);
        return (tops.length < 3 || (row > 0 && row < tops.length - 1)) && (mates.length < 3 || (col > 0 && col < mates.length - 1));
      };
      assert.ok(boxes.some((r) => weight.get(r.id) === most && central(r)), `${fixture}: the box with the most relations of ${zone} (${most}) sits on the edge of its ${tops.length} rows`);
      // the same boxes packed by name: the zone's slots taken row by row in id order
      const slots = [...boxes].sort((u, v) => u.y - v.y || u.x - v.x);
      boxes.map((r) => r.id).sort().forEach((id, i) => byName.set(id, centre(slots[i])));
      if (tops.length > 1) grid = true;
    }
    if (grid) { // a zone of one row leaves the placement little to shorten
      grids++;
      assert.ok(reach(spot) < reach(byName), `${fixture}: the lines run ${Math.round(reach(spot))}px in all, against ${Math.round(reach(byName))}px with the boxes packed by name`);
    }
  }
  assert.ok(grouped > 0, 'layoutModel groups the view of some fixture');
  assert.ok(grids > 0, 'some fixture packs the boxes of a zone in more than one row');
  for (const { m, g, fixture, id, name } of ALL_STATES) {
    const { st } = await shippedOf(fixture, id);
    const lines = linesOf(m, g, id);
    // no line runs over a box that is not its end, nor through its own (an open group's frame is no box: its members' lines leave it)
    const crossing = [];
    for (const k of lines.keys()) {
      assert.ok(st.edges[k], `${name}: ${k} is not routed`);
      const pts = routePts(st.edges[k]);
      for (const [box, r] of Object.entries(st.nodes)) if (box !== id && pts.slice(1).some((q, i) => segInside(pts[i], q, r))) crossing.push(`${k} ${k.split('>').includes(box) ? 'through its own box' : 'over'} ${box}`);
    }
    assert.deepEqual(crossing, [], `${name}: ${crossing.length} lines cross a box`);
    // every count badge sits on its own line, and no two overlap
    const pills = pillsOf(m, g, st, id);
    for (const b of pills) {
      const d = distToPoly(b.p, routePts(st.edges[b.k])), most = (PEER_GAP * (b.types - 1)) / 2 + 1.5 + 2 * BADGE_SHIFT; // BUG-81: up to two shifts across its line, which still runs under the pill
      assert.ok(d <= most, `${name}: the ${b.label} badge sits ${d.toFixed(1)}px off its line`);
    }
    const clash = pills.flatMap((a, i) => pills.slice(i + 1).filter((b) => overlap(a, b)).map((b) => `${a.label} / ${b.label}`));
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
  const lay = await drawnOf('hub');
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
  for (const [file, src] of layoutSources()) {
    assert.ok(!/export const ROUTING|ROUTING\./.test(src), `${file} keeps no mutable router seam`);
    assert.ok(!/export (let|var)\b/.test(src), `${file} exports no binding that can be reassigned`);
  }
  const before = JSON.stringify(await overviewState());
  assert.ok((await overviewState({ route: () => null })).unrouted?.length > 0, 'the stand-in router records lines');
  assert.equal(JSON.stringify(await overviewState()), before, 'the stand-in leaves no trace on the next call');
});

// BUG-73-ng0: a dense view whose browser components all sit under src/ (features/<x> and shared/<y> subfolders) next to a release zone of
// root-level folders was grouped by the first path segment across the whole view, so the browser zone became one box labelled "src"
// holding every component. The group key is the shortest path prefix that separates the components of a zone: the prefix the zone's
// components all share is stripped, a group over the size cap is split one level deeper, and labels are unique within a zone.

test('l18 a dense view whose components all sit under src/ groups each zone by the shortest distinguishing prefix: no group is labelled by the shared prefix alone, a too-large folder is split one level deeper, labels are unique within a zone and the grouping is deterministic', async () => {
  const { layoutModel, folderGroups, GROUP_SIZE_MAX, GROUP_NODES_MIN, GROUP_EDGES_MIN } = await lazy();
  const m = prefixModel();
  assert.ok(m.nodes.length >= GROUP_NODES_MIN && m.edges.length >= GROUP_EDGES_MIN, `the fixture is dense (${m.nodes.length} nodes, ${m.edges.length} edges)`);
  const check = (g, where) => {
    assert.equal(g.rule, 'folder', `${where}: grouped by folder`);
    const web = g.list.filter((x) => x.zone === 'zb-web');
    const labels = web.map((x) => x.label);
    // no group is labelled by the prefix every browser component shares
    assert.ok(!labels.includes('src'), `${where}: a browser group is labelled "src" alone: ${labels.join(', ')}`);
    assert.ok(labels.every((l) => l.startsWith('src/')), `${where}: every browser label shows the path below the shared prefix: ${labels.join(', ')}`);
    // the distinguishing path: one group per feature folder, and the 21-node shared folder split one level deeper
    for (const f of SRC_FEATURES) {
      const grp = web.find((x) => x.label === `src/features/${f}`);
      assert.ok(grp, `${where}: no group src/features/${f} among ${labels.join(', ')}`);
      assert.deepEqual([...grp.nodes].sort(), Array.from({ length: 6 }, (_, j) => `f-${f}-${j}`).sort(), `${where}: src/features/${f} holds its six components`);
    }
    for (const s of SRC_SHARED) assert.ok(labels.includes(`src/shared/${s}`), `${where}: no group src/shared/${s} among ${labels.join(', ')}`);
    assert.ok(!labels.includes('src/shared') && !labels.includes('src/features'), `${where}: a folder over the cap stays whole: ${labels.join(', ')}`);
    for (const x of g.list) assert.ok(x.nodes.length <= GROUP_SIZE_MAX, `${where}: ${x.label} holds ${x.nodes.length} nodes, over the cap ${GROUP_SIZE_MAX}`);
    // labels are unique within a zone
    for (const z of new Set(g.list.map((x) => x.zone))) {
      const zl = g.list.filter((x) => x.zone === z).map((x) => x.label);
      assert.equal(new Set(zl).size, zl.length, `${where}: duplicate labels in ${z}: ${zl.join(', ')}`);
    }
    for (const x of g.list) for (const id of x.nodes) assert.equal(g.of[id], x.id, `${where}: ${id} maps to its group`);
  };
  const g = folderGroups(m.nodes);
  check(g, 'folderGroups');
  assert.ok(Number.isInteger(GROUP_SIZE_MAX) && GROUP_SIZE_MAX >= 11 && GROUP_SIZE_MAX <= 20, `GROUP_SIZE_MAX is a sensible cap (got ${GROUP_SIZE_MAX})`);
  assert.deepEqual(folderGroups([...m.nodes].reverse()), g, 'the input order does not change the grouping');
  const lay = await layoutModel(m);
  assert.ok(lay.views.system.groups, 'the dense view is grouped');
  check(lay.views.system.groups, 'layoutModel');
  assert.equal(JSON.stringify(await layoutModel(prefixModel())), JSON.stringify(lay), 'the grouped layout is deterministic');
});

// P20-R3: refineKeys left every key that holds one node as its own box, so a view with many single-node src/<x> folders drew far
// more boxes than the 20 the viewer draws comfortably. Single-node sibling folders under one parent are gathered into one group
// labelled with that parent path; labels stay unique within a zone and the grouping is deterministic.
const COMFORT_BOXES = 20;

test('l21 in every grouped fixture the single-node sibling folders of a zone are gathered under their common parent, the collapsed view draws at most COMFORT_BOXES boxes, labels are unique per zone and the grouping is deterministic', async () => {
  const { GROUP_SIZE_MAX } = await lazy();
  const folderOf = (n) => n.paths[0].split('/').slice(0, -1); // the fixtures' paths are <folder>/** or <folder>/<file>
  let chunked = 0;
  for (const fixture of GROUPED) {
    const { sub, g } = fixtureOf(fixture);
    assert.equal(g.rule, 'folder', `${fixture}: grouped by folder`);
    // the boxes of the collapsed view: one per group, one per node that is drawn as itself
    const loose = sub.nodes.filter((n) => !g.of[n.id]);
    assert.ok(g.list.length + loose.length <= COMFORT_BOXES, `${fixture}: ${g.list.length + loose.length} boxes, over the comfort of ${COMFORT_BOXES}: ${g.list.map((x) => x.label).join(', ')}`);
    // no two nodes left as boxes of their own have sibling folders: they would have been gathered under the parent
    const parents = loose.filter((n) => n.paths.length === 1 && folderOf(n).length > 1).map((n) => `${n.zone} ${folderOf(n).slice(0, -1).join('/')}`);
    assert.equal(new Set(parents).size, parents.length, `${fixture}: single-node sibling folders stay boxes of their own, under ${parents.join(', ')}`);
    for (const x of g.list) {
      assert.ok(x.nodes.length > 1 && x.nodes.length <= GROUP_SIZE_MAX, `${fixture}: ${x.label} holds ${x.nodes.length} nodes, outside 2..${GROUP_SIZE_MAX}`);
      // a folder of more singles than a group may hold is cut into chunks labelled with it: every member sits under that folder
      const chunk = /^(.*) \(\d+ of \d+\)$/.exec(x.label);
      if (!chunk) continue;
      chunked++;
      for (const id of x.nodes) assert.equal(folderOf(sub.nodes.find((n) => n.id === id)).slice(0, -1).join('/'), chunk[1], `${fixture}: ${id} is gathered under its parent folder`);
    }
    for (const z of new Set(g.list.map((x) => x.zone))) {
      const labels = g.list.filter((x) => x.zone === z).map((x) => x.label);
      assert.equal(new Set(labels).size, labels.length, `${fixture}: duplicate labels in ${z}: ${labels.join(', ')}`);
    }
    const members = g.list.flatMap((x) => x.nodes);
    assert.equal(new Set(members).size, members.length, `${fixture}: a node sits in two groups`);
    assert.deepEqual(g.of, Object.fromEntries(g.list.flatMap((x) => x.nodes.map((id) => [id, x.id]))), `${fixture}: each node maps to its group`);
    assert.deepEqual(folderGroups([...sub.nodes].reverse()), g, `${fixture}: the input order does not change the grouping`);
  }
  assert.ok(chunked > 0, 'some fixture gathers more single-node folders than one group holds');
});

test('l16 layoutModel takes no groupOrder option: the placement by relation weight is the only path, and the source carries no test-only packing branch', async () => {
  const { layoutModel } = await lazy();
  const m = hubModel();
  const plain = JSON.stringify(await drawnOf('hub'));
  for (const groupOrder of ['name', 'flow']) {
    assert.equal(JSON.stringify(await layoutModel(m, { groupOrder })), plain, `groupOrder: '${groupOrder}' changes nothing`);
  }
  for (const [file, src] of layoutSources()) {
    assert.ok(!src.includes('groupOrder'), `${file} does not mention groupOrder`);
    assert.ok(!/order === 'weight'|order === 'name'/.test(src), `${file} keeps no order branch`);
  }
});

test('l19 in a grouped view with 4 groups over 3 zones and 8 aggregated relations, no two aggregated lines share a segment, no line crosses a box that is not its end, and count badges keep a minimum gap and sit on their own line', async () => {
  const { viewProjection, folderGroups, layoutGroupState } = await lazy();
  const m = corridorModel();
  const sub = viewProjection(m, m.views[0]);
  const g = folderGroups(sub.nodes);
  assert.equal(g.list.length, 4, `the fixture has four groups: ${g.list.map((x) => x.id).join(', ')}`);
  assert.equal(new Set(g.list.map((x) => x.zone)).size, 3, 'over three zones');
  const c = await layoutGroupState(sub, g, null);
  assert.equal(JSON.stringify(await layoutGroupState(sub, folderGroups(sub.nodes), null)), JSON.stringify(c), 'the routing is deterministic');
  const isGroup = (id) => g.list.some((x) => x.id === id);
  // the lines the viewer draws: one per ordered pair of drawn ends, counting its relations per type
  const lines = new Map();
  for (const e of m.edges) {
    const a = g.of[e.from] ?? e.from, b = g.of[e.to] ?? e.to;
    if (a === b) continue;
    const k = `${a}>${b}`;
    if (!lines.has(k)) lines.set(k, new Map());
    lines.get(k).set(e.type, (lines.get(k).get(e.type) ?? 0) + 1);
  }
  const groupPairs = [...lines.keys()].filter((k) => k.split('>').every(isGroup));
  assert.equal(groupPairs.length, 8, `eight group-to-group lines: ${groupPairs.join(', ')}`);
  const agg = [...lines.keys()].filter((k) => k.split('>').some(isGroup)).sort();
  const pts = new Map([...lines.keys()].map((k) => {
    assert.ok(c.edges[k], `${k} is not routed`);
    return [k, routePts(c.edges[k])];
  }));
  // no two aggregated lines run on one track: each has its own port on a shared box side and its own offset where they run side by
  // side, so no stretch longer than a crossing lies within 3px of another aggregated line
  const shared = [];
  for (let i = 0; i < agg.length; i++) {
    for (let j = i + 1; j < agg.length; j++) {
      const s = Math.max(sharedLength(pts.get(agg[i]), pts.get(agg[j])), sharedLength(pts.get(agg[j]), pts.get(agg[i])));
      if (s > 12) shared.push(`${agg[i]} / ${agg[j]} (${s.toFixed(0)}px)`);
    }
  }
  assert.deepEqual(shared, [], `${shared.length} pairs of aggregated lines share a segment`);
  // no line runs through a box that is not one of its two ends, nor through its own
  const crossing = [];
  for (const [k, p] of pts) {
    for (const [id, r] of Object.entries(c.nodes)) {
      if (p.slice(1).some((q, i) => segInside(p[i], q, r))) crossing.push(`${k} ${k.split('>').includes(id) ? 'through its own box' : 'over'} ${id}`);
    }
  }
  assert.deepEqual(crossing, [], `${crossing.length} lines cross a box`);
  // every count badge sits on its own line, no other line runs under it, and two badges keep BADGE_GAP of clear space between them
  const pills = [];
  for (const k of agg) {
    for (const [type, count] of lines.get(k)) {
      const p = c.edges[k].badges && c.edges[k].badges[type];
      assert.ok(p && Number.isFinite(p.x) && Number.isFinite(p.y), `${k} ${type} has no badge point`);
      const d = distToPoly(p, pts.get(k)), most = (PEER_GAP * (lines.get(k).size - 1)) / 2 + 1.5;
      assert.ok(d <= most, `the ${k} ${type} badge sits ${d.toFixed(1)}px off its line`);
      const w = badgeWidth(count);
      pills.push({ k, label: `${k} ${type}`, x: p.x - w / 2, y: p.y - BADGE_H / 2, w, h: BADGE_H });
    }
  }
  const under = [];
  for (const pill of pills) {
    for (const [k, p] of pts) if (k !== pill.k && p.slice(1).some((q, i) => segInside(p[i], q, pill))) under.push(`${pill.label} over ${k}`);
  }
  assert.deepEqual(under, [], `${under.length} count badges sit on a line that is not theirs`);
  const grow = (r) => ({ x: r.x - BADGE_GAP / 2, y: r.y - BADGE_GAP / 2, w: r.w + BADGE_GAP, h: r.h + BADGE_GAP });
  const clash = [];
  for (let i = 0; i < pills.length; i++) for (let j = i + 1; j < pills.length; j++) if (overlap(grow(pills[i]), grow(pills[j]))) clash.push(`${pills[i].label} / ${pills[j].label}`);
  assert.deepEqual(clash, [], `${clash.length} pairs of count badges are closer than ${BADGE_GAP}px`);
});

// the aggregated line pairs that share a segment, and the count badges that sit over a line not their own, in one group state
// (BUG-94-ng0: counted by the layout's own crowdingOf, the measure it chooses its drawings by)
const crowding = (m, g, state, open) => crowdingOf(state.edges, linesOf(m, g, open), isGroupOf(g));
// What crowding a state may hold is not a number of one fixture: l28 holds every state to the least crowded of the drawings tried.
test('l20 every state of every grouped fixture is deterministic, routes every line and badge, and stays within PACK_W wide', async () => {
  for (const { m, g, fixture, id, name } of ALL_STATES) {
    const { st } = await shippedOf(fixture, id);
    // a second run, on a group object of its own: no run kept from another call; and no stats record, which changes nothing in the output
    assert.equal(JSON.stringify(await plainOf(fixture, id)), JSON.stringify(st), `${name}: the layout is deterministic`);
    const box = boxOf(Object.values(st.zones));
    assert.ok(box.x + box.w <= PACK_W + 0.5, `${name}: ${Math.round(box.x + box.w)}px wide, over PACK_W ${PACK_W}`);
    assert.deepEqual(crowding(m, g, st, id).missing, [], `${name}: lines or badges without a route`);
  }
});

// BUG-94-ng0: the layout chose between its widening passes by a measure that only approximated the tests' (a badge counted over a line
// with the viewer's type spread, a shared track at 10px; whole crowdings first, the spread in hundredths), so a drawing it scored
// lower could read higher here. One exported function, crowdingOf, is the definition: the layout scores each drawing with it, and
// these tests assert with it. The crowding the layout reports for the drawing it chose (stats.crowding) is the crowding the tests
// count of the state it returns, in the overview and with each group open (the hub group beside alpha and bravo among them).
test('l30 the layout chooses drawings with the same crowding measure the tests assert (one exported function used by both)', async () => {
  const { crowdingOf: exported } = await lazy();
  assert.equal(typeof exported, 'function', 'layout.mjs exports crowdingOf');
  assert.equal(exported, crowdingOf, 'the tests use the layout\'s own function');
  const { m, g, ids } = fixtureOf('spoke');
  const hub = g.list.find((x) => x.nodes.includes('hub-0')).id;
  assert.ok(ids.includes(hub), 'the hub group is open in one of the states');
  for (const id of ids) {
    const name = id ? `open ${id}` : 'overview';
    const { st, stats } = await shippedOf('spoke', id);
    const { shared, under } = crowding(m, g, st, id);
    assert.ok(Number.isInteger(stats.crowding), `${name}: the layout reports the crowding of the drawing it chose (${stats.crowding})`);
    assert.equal(stats.crowding, shared.length + under.length, `${name}: the layout counts ${stats.crowding} crowdings, the tests ${shared.length + under.length}`);
    // BUG-104-ng0: the choice itself is checked, not the measure against itself: every pass is finished (`exhaustive`) and the drawing
    // returned holds no more crowdings than any pass finished with, by the shared measure; the shipped run chooses the same
    const { st: stAll, stats: all } = await exhaustiveOf('spoke', id);
    assert.ok(Array.isArray(all.passCrowding) && all.passCrowding.length > 0, `${name}: every pass reports its crowding`);
    const counted = crowding(m, g, stAll, id);
    assert.equal(all.crowding, counted.shared.length + counted.under.length, `${name}: the exhaustive run reports the crowding of the state it returns`);
    for (const [i, c] of all.passCrowding.entries()) {
      assert.ok(all.crowding <= c, `${name}: the drawing returned holds ${all.crowding} crowdings, pass ${i} finished with ${c} (${all.passCrowding.join(', ')})`);
      assert.ok(stats.crowding <= c, `${name}: the shipped choice holds ${stats.crowding} crowdings, pass ${i} finished with ${c} (${all.passCrowding.join(', ')})`);
    }
  }
});

// BUG-99-ng0: finish drops a drawing before its residue pass when it holds more than RESIDUE_SLACK crowdings over the best drawing so
// far. That count is crowdingOf's too (it was the residue pass's own, the badges' lines with the viewer's spread and the tracks
// at 10px, which reads above the final measure at the margins and could drop a drawing the final measure prefers). A caller's
// `stats.exhaustive` takes every pass through the residue pass whatever it holds and reports `stats.passCrowding`; `stats.slack`
// sets the slack of the prune and `stats.prunes` lists each prune decided: the drawing's crowding, the residue pass's own count of
// it (`legacy`), the best so far and the slack. The hub fixture at the cap 0.25 holds the states that are pruned on: in billing-invoices
// the second drawing reads 3 by crowdingOf and 4 by the old count with 2 to beat, finishing at 0, the least of all its passes. At a
// slack of 1 the old count would drop it (4 > 2 + 1) and leave the state at 2 crowdings; crowdingOf (3, not over 2 + 1) keeps it.
// BUG-105-ng0: the test asserts what the code guarantees (the choice holds the crowding of the best pass; some drawing the old count would
// have dropped is kept), not that the old count reads above the shared measure at every prune, which no code guarantees. It runs the lightest
// pruned states (BUG-120-ng0: found by a scan of every group at slack 3, then 1); the `shared` state needs every pass finished and cost about 20s of the gate, and adds no prune the others lack.
// (merge of release 1.3.3: its wider labels repacked billing-invoices, which no longer prunes at 0.25; user-onboarding prunes twice and
// holds the drawing the old count would have dropped)
// (BUG-113-ng0: a line keeps the sides an earlier packing found for it, which repacks the states again: user-onboarding no longer prunes
// at 0.25, order-management does, four times, and at a slack of 3 holds the drawing the old count would have dropped)
// BUG-120-ng0: the states are not named: any routing change repacks the fixture and moves the prunes (BUG-113-ng0 and merge of release
// 1.3.3 each did). The test scans the hub fixture's groups at 0.25 for those with a pruned-and-kept drawing (the old count over the slack, crowdingOf not) and asserts one is found.
// BUG-126-ng0: the scan took about 21s of the gate (every group twice, slack 3 then 1, before any check). It now visits the groups
// smallest first and stops at the first with a pruned-and-kept drawing.
// BUG-138-ng0: the property is asserted of every pruned-and-kept state the fixtures show at the shipped cap and slack, and of the one this
// scan finds; a hub fixture without such a state is no failure while another has one.
// P22-R5: the scan loop is the test's own, so nothing is asserted of it; what it finds is read from the layout's stats in l31.
// a pruned-and-kept state: some prune weighed a drawing the old count would have dropped (it reads over the slack) that crowdingOf kept
const keptOverLegacy = (stats) => (stats.prunes ?? []).some((p) => p.legacy > p.beat + p.slack && p.crowd <= p.beat + p.slack);
// (the scan's probe count is a work budget: it is measured by tests/bench/layout.bench.mjs, not asserted here)
const l31Scan = async () => {
  const { sub, g } = fixtureOf('hub');
  for (const { id } of [...g.list].sort((a, b) => a.nodes.length - b.nodes.length)) {
    for (const slack of [3, 1]) {
      const stats = { slack };
      const st = await layoutGroupState(sub, g, id, { growth: 0.25, stats });
      if (keptOverLegacy(stats)) return { id, slack, st, stats };
    }
  }
  return null;
};

test('l31 the prune of a drawing before its residue pass counts it with crowdingOf: every pruned-and-kept state of the fixtures ends with the crowding of its best pass, where the old count would have dropped a drawing', async () => {
  const found = [];
  for (const s of ALL_STATES) {
    const { st, stats } = await shippedOf(s.fixture, s.id);
    if (keptOverLegacy(stats)) found.push({ ...s, st, stats, all: (await exhaustiveOf(s.fixture, s.id)).stats });
  }
  const kept = await l31Scan();
  if (kept) { // the same at the cap the scan runs at: with the slack the state was found at, and with the shipped slack
    const { m, g } = fixtureOf('hub'), { id, slack } = kept, at = `hub open ${id} at 0.25`;
    found.push({ m, g, id, name: `${at}, slack ${slack}`, st: kept.st, stats: kept.stats, all: null });
    found.push({ m, g, id, name: `${at}, slack shipped`, ...(await freshAt('hub', id, 0.25)), all: (await exhaustiveOf('hub', id, 0.25)).stats });
  }
  assert.ok(found.some((s) => keptOverLegacy(s.stats)), 'no fixture has a state with a drawing the old count would have dropped and the shared measure kept');
  for (const { m: model_, g: groups, id, name, st, stats, all } of found) {
    const { shared, under } = crowding(model_, groups, st, id);
    assert.equal(stats.crowding, shared.length + under.length, `${name}: the layout counts what the tests count of the state it returns`);
    for (const p of stats.prunes ?? []) {
      assert.ok([p.crowd, p.legacy, p.beat].every(Number.isFinite), `${name}: each prune records its counts (${JSON.stringify(p)})`);
      assert.ok(stats.crowding <= p.beat, `${name}: the state holds ${stats.crowding} crowdings, more than the best drawing so far at a prune (${p.beat})`);
    }
    if (all) assert.equal(stats.crowding, Math.min(...all.passCrowding), `${name}: the pruned choice holds ${stats.crowding} crowdings, the best of the passes is another (${all.passCrowding.join(', ')})`);
  }
});

// P20-R6: P20.14 widened the channels in a loop of up to 1 + WIDEN_PASSES pack-and-route passes for every group state, so a real
// 72-node map took 12.3s to lay out instead of 2.3s. The cost is counted in work (passes, routings, searches), not in seconds, and the
// bounds on those counts are the benchmark's (tests/bench/layout.bench.mjs, tests/bench/layout-budgets.json), not the gate's: they
// depend on the layout's tuning. What holds of any input is asserted here: a group state packs again only after a pass that left lane
// demand, and the stats record is a parameter of one call that changes nothing in what the call draws.
test('l22 laying out the hub fixture packs a group state again only while lane demand remains, and the stats record changes nothing in the output', async () => {
  const { m, ids } = fixtureOf('hub');
  assert.ok(m.nodes.length >= 70 && ids.length >= 14, `the hub fixture is a real-sized grouped map (${m.nodes.length} nodes, ${ids.length} states)`);
  const { groups } = (await drawnOf('hub')).views.system;
  const bad = [];
  for (const id of ids) {
    const name = id ? `open ${id}` : 'overview';
    const { st, stats } = await shippedOf('hub', id);
    assert.ok(Number.isInteger(stats.passes) && stats.passes >= 1, `${name}: the stats record counts the passes (${JSON.stringify(stats)})`);
    assert.ok(Array.isArray(stats.demand) && stats.demand.length === stats.passes, `${name}: one lane demand per pass (${JSON.stringify(stats)})`);
    assert.ok(Number.isInteger(stats.routes) && stats.routes > 0, `${name}: the stats record counts the routings (${JSON.stringify(stats)})`);
    // a pass follows only one that left lane demand
    for (let i = 0; i + 1 < stats.passes; i++) if (!(stats.demand[i] > 0)) bad.push(`${name}: pass ${i + 2} packs again after pass ${i + 1} left no lane demand`);
    // the record is an observer: the state is the one layoutModel wrote, which hands a group state no stats record
    assert.equal(JSON.stringify(st), JSON.stringify(id ? groups.open[id] : groups.collapsed), `${name}: the stats record changes the output`);
  }
  assert.deepEqual(bad, [], `${bad.length} passes packed again with nothing to gain`);
});

// P20-R7: on a real 72-node map the open-group states grew to about 1.9x their height before P20.14 widened the row gaps, and the viewer
// fits a state to the screen, so the whole drawing shrank. widen() gives the gaps between rows (and the top and bottom padding) at most
// WIDEN_GROWTH of the first packing's height in all. BUG-138-ng0: the bounds are relative, for any input: to the state's own first packing
// (the stats record's baseHeight), and to the overview with the open group's frame under it, which is what opening a group adds.
const GROWTH_MAX = 1 + 2 * WIDEN_GROWTH; // the cap on the gaps, and as much again for the rows a held-back container adds
const OPEN_H_MAX = 2; // an open state over the height of the overview and the open frame, one under the other

test('l23 every open-group state of every grouped fixture stays under a relative height bound: within GROWTH_MAX of its first packing and OPEN_H_MAX times the overview and its open frame', async () => {
  const bad = [];
  for (const { fixture, id, name } of ALL_STATES) {
    const { st, stats } = await shippedOf(fixture, id);
    const h = heightOf(st), overview = heightOf((await shippedOf(fixture, null)).st);
    assert.ok(stats.baseHeight > 0, `${name}: the stats record carries the first packing's height`);
    if (h > stats.baseHeight * GROWTH_MAX) bad.push(`${name}: ${Math.round(h)}px, ${(h / stats.baseHeight).toFixed(2)}x its first packing (${Math.round(stats.baseHeight)}px), over ${GROWTH_MAX}x`);
    if (!id) continue;
    const stacked = overview + st.nodes[id].h;
    if (h > stacked * OPEN_H_MAX) bad.push(`${name}: ${Math.round(h)}px, ${(h / stacked).toFixed(2)}x the overview and the open frame (${Math.round(stacked)}px), over ${OPEN_H_MAX}x`);
  }
  assert.deepEqual(bad, [], `${bad.length} states over the height bound`);
});

// P20-R8: in a real open state one bowed direct line, arriving at its end box at a shallow angle, cut a corner of that box by 0.7px
// (the hub fixture's open API state, api-orders into the stores group): the router let a line into its own boxes shrunk by
// OWN_INSET = 1.5, a tolerance wider than the 1px the checks hold a line to, and measured it on 40 chords of the curve. The own-box
// tolerance is now 0.5px, which the 40 chords (at most 0.08px off the curve) and the 2-decimal rounding of the drawn points leave
// within OWN_DEPTH_MAX of the exact quadratic. This check samples the exact curve densely and holds it to that depth.
const OWN_DEPTH_MAX = 0.6; // px: the deepest a bowed line goes into either of its own end boxes
const OWN_CLEAR = OWN_DEPTH_MAX; // segInside shrinks the box by 1, so the box is grown back by 1 - OWN_DEPTH_MAX
const exactCurve = (route, n = 800) => route.sections.flatMap((s) => {
  const b = s.bendPoints ?? [], p = s.startPoint, q = s.endPoint;
  if (b.length !== 1) return [p, ...b, q];
  const c = { x: 2 * b[0].x - (p.x + q.x) / 2, y: 2 * b[0].y - (p.y + q.y) / 2 };
  return Array.from({ length: n + 1 }, (_, i) => { const t = i / n, u = 1 - t; return { x: u * u * p.x + 2 * u * t * c.x + t * t * q.x, y: u * u * p.y + 2 * u * t * c.y + t * t * q.y }; });
});

test('l24 a bowed direct line arriving at a shallow angle keeps clear of its own end box: in every state of every grouped fixture, the exact curve of every bowed line goes no deeper than OWN_DEPTH_MAX into either of its end boxes', async () => {
  const bad = [];
  let bowed = 0;
  for (const { fixture, id, name } of ALL_STATES) {
    const { st } = await shippedOf(fixture, id);
    for (const [k, route] of Object.entries(st.edges)) {
      if (!route.sections.some((s) => (s.bendPoints ?? []).length === 1)) continue;
      bowed++;
      const pts = exactCurve(route);
      for (const end of k.split('>')) {
        const r = st.nodes[end];
        if (!r) continue;
        if (pts.slice(1).some((q, i) => segInside(pts[i], q, { x: r.x + OWN_CLEAR - 1, y: r.y + OWN_CLEAR - 1, w: r.w - 2 * (OWN_CLEAR - 1), h: r.h - 2 * (OWN_CLEAR - 1) }))) bad.push(`${name}: ${k} enters its own box ${end}`);
      }
    }
  }
  assert.ok(bowed > 0, 'no state of any fixture has a bowed direct line');
  assert.deepEqual(bad, [], `${bad.length} bowed lines graze their own end box`);
});

// BUG-80-ng0: the lane offsets move a line's corners after the lanes are set out, so two stretches on one channel line that met end to end
// (one lane, as they never ran side by side) came to overlap by a lane width and share a track. P20.19 added a track-repair pass in
// finish() that re-routes a line still sharing a track; that mends the drawing, not the cause. The final drawing now settles the lanes
// on the extents their corners moved to, and turns a direct line the lanes moved a track under into a detour the lanes set out with
// the rest. The stats record (a parameter of one call, as in l22) counts the lines the repair still re-routes, kept as a safety net;
// how many it re-routes on the spoke fixture is a budget of the benchmark (tests/bench), not a bound of the gate.
// Measured on the spoke fixture: 5 re-routed lines over 2 states before (alpha 4, hub 1), 2 after, all in the alpha state, and both
// of another cause: the ports on the hub's west side lie 3.5 to 7px apart while their lanes lie DETOUR_LANE (12px) apart, and
// one line's lane falls on another line's port, so the jogs from the ports to the lanes overlap on the one column DETOUR_JOG off the
// side. A staircase of the jogs was tried and dropped: no order clears them, as each one either runs a stub along a lane or runs two stubs
// closer than TRACK_GAP for more than TRACK_SHARE, and it put a crowding into l20. Getting to 0 needs ports placed with their lanes.
test('l25 on the spoke fixture the track repair counts the lines it re-routes in every state, and counting it changes nothing in the output', async () => {
  const { viewProjection, folderGroups, layoutGroupState } = await lazy();
  const m = spokeModel();
  const sub = viewProjection(m, m.views[0]);
  const g = folderGroups(sub.nodes);
  for (const id of [null, ...g.list.map((x) => x.id)]) {
    const name = id ? `open ${id}` : 'overview';
    const stats = {};
    const st = await layoutGroupState(sub, g, id, { stats });
    assert.ok(Number.isInteger(stats.repairs) && stats.repairs >= 0, `${name}: the stats record counts the lines the track repair re-routed (${JSON.stringify(stats)})`);
    assert.equal(JSON.stringify(st), JSON.stringify(await layoutGroupState(sub, folderGroups(sub.nodes), id)), `${name}: the stats record changes the output`);
  }
});

// BUG-81-ng0: the group states of the hub fixture cost about 3x their CPU time before P20.14, most of it the detour router, which is now an
// A* search. The cost (routings, and the states the searches settle) is counted by the stats record and bounded by the benchmark
// (tests/bench/layout.bench.mjs), not by the gate. What the gate holds: every line and badge has a route, and the work bought nothing
// back in crowding: the hub fixture's open-group states draw no more crowdings (shared segments, badges over another line) than before
// (120 before BUG-81-ng0, 1236 before P20.14; BUG-84-ng0 brought them to 11 and BUG-87-ng0 to zero, as l20 holds the spoke fixture, see l28).
const HUB_OPEN_CROWD_MAX = 0; // crowdings over the hub fixture's open-group states (120 measured, before and after BUG-81-ng0; 12 after BUG-84-ng0; 0 after BUG-87-ng0; 2 with release 1.3.3's BUG-81 badges clear of boxes, two badges with no point clear of both a box and another line; 0 after BUG-112-ng0's extra widening passes)
test('l26 the hub fixture draws every line and badge a route, counts the work of its searches, and has no more open-group crowding than before', async () => {
  const { m, g, ids } = fixtureOf('hub');
  const crowded = [];
  for (const id of ids) {
    const name = id ? `open ${id}` : 'overview';
    const { st, stats } = await shippedOf('hub', id);
    assert.ok(Number.isInteger(stats.routes) && stats.routes > 0, `${name}: the stats record counts the routings (${JSON.stringify(stats)})`);
    assert.ok(Number.isInteger(stats.searched) && stats.searched > 0, `${name}: the stats record counts the states the searches settled (${JSON.stringify(stats)})`);
    const { missing, shared, under } = crowding(m, g, st, id);
    assert.deepEqual(missing, [], `${name}: lines or badges without a route`);
    if (id) crowded.push(...shared.map((s) => `${name}: shared ${s}`), ...under.map((u) => `${name}: badge ${u}`));
  }
  assert.ok(crowded.length <= HUB_OPEN_CROWD_MAX, `${crowded.length} crowded lines or badges over the hub fixture's open-group states, over ${HUB_OPEN_CROWD_MAX}: ${crowded.slice(0, 8).join('; ')}`);
});

// BUG-82-ng0: height was not monotonic in the growth cap. WIDEN_GROWTH caps how much the widening may add to the row gaps, but a capped
// row gap leaves demand that the other gaps and the held rows absorb, so a tighter cap could draw a taller state (the hub fixture's
// core state: 876px at a cap of 0.5, 1136px at 0.35). The cap is a parameter of one call here ({ growth }, as the stats record is),
// and a tighter cap must never draw a taller state, nor leave a line or badge without a route.
// BUG-138-ng0: held of the states of every grouped fixture (l27, l27f), not of named states at a measured crowding. The runs are kept with
// each fixture's one group object, so the caps that share a rung lay it out once.
// P22-R3: l27 and l27f run on the states the tightest cap holds back, found once by a fresh run's own count of the rungs it tried: where the
// first rung was not held back, every looser cap is that same run and there is nothing to compare.
const cappedOf = once(async (fixture, id, growth) => {
  const { m, sub, g } = fixtureOf(fixture);
  const st = await layoutGroupState(sub, g, id, { growth });
  return { h: heightOf(st), missing: [...linesOf(m, g, id).keys()].filter((k) => !st.edges[k]) };
});
const TIGHT_CAP = 0.29; // off the ladder: it runs the rungs of 0.25, the tightest cap the checks lay out (l27 holds it to that)
const heldStates = once(() => statesReaching(async ({ fixture, id }) => (await freshAt(fixture, id, TIGHT_CAP)).stats.runs > 1));
// the states a tighter cap draws taller than the looser cap before it (`caps` loosest first)
const tallerUnder = async (caps, states) => {
  const taller = [];
  for (const { fixture, id, name } of states) {
    for (const growth of [...caps].reverse()) await cappedOf(fixture, id, growth); // tightest first: its rungs are the looser caps' runs
    for (let i = 1; i < caps.length; i++) {
      const was = (await cappedOf(fixture, id, caps[i - 1])).h, now = (await cappedOf(fixture, id, caps[i])).h;
      if (now > was + 0.5) taller.push(`${name}: ${Math.round(now)}px at a cap of ${caps[i]}, over ${Math.round(was)}px at ${caps[i - 1]}`);
    }
  }
  return taller;
};
// BUG-86-ng0: the check took about 60s, laying out every open state at five caps (75 layouts, the extra rungs of a tighter cap
// included) and counting the crowding of each, the pair loop most of it. The cap binds in few states, so the check runs on those:
// `core`, whose width-driven row break was BUG-82-ng0 (a container a few px wider no longer fits beside its neighbour: 848px at a cap of
// 0.3, 1136px at 0.29 before the fix), and `administration`, whose height steps down with each tighter cap (947px at 0.35, 886px at
// 0.25). The other states are held by BUG-91-ng0's height-only pass of l27b, l27d and l27e below (no crowding counted, over the four caps of HUB_CAP_ALL_CAPS); the crowding under the shipped cap is
// held for all of them by l26 and l28. The CPU time of the cap checks is the benchmark's (tests/bench/layout.bench.mjs: it depends on the
// machine, so it is not a bound of the gate, BUG-141).
// BUG-91-ng0, BUG-102-ng0, BUG-125-ng0: the four caps the height-only pass lays out over every open state, loosest (0.5) to tightest (0.25),
// with the shipped cap WIDEN_GROWTH (0.35) and a middle one between. The pass is split over l27b (0.5 and 0.35), l27d and l27e (0.35, 0.3
// and 0.25, over half of the states each), so that no one test runs for long.
const HUB_CAP_ALL_CAPS = [0.5, 0.35, 0.3, 0.25];
test('l27 in every state of the grouped fixtures that a growth cap holds back, and at least one state per fixture, a tighter growth cap never makes the state taller nor leaves a line without a route (five caps from 0.5 down to 0.25), and the cap is honoured', async () => {
  // loosest first: each one is tighter than the one before (0.3 and 0.29 are the pair BUG-82-ng0's state flipped between)
  const caps = [0.5, 0.35, 0.3, 0.29, 0.25];
  const { growthRungs } = await lazy();
  assert.deepEqual(growthRungs(TIGHT_CAP), growthRungs(Math.min(...caps)), 'the cap the states are found at runs the rungs of the tightest cap');
  const { found, states } = await heldStates();
  assert.ok(found.length > 0, 'no state of any fixture is held back by the growth cap');
  const taller = await tallerUnder(caps, states);
  assert.deepEqual(taller, [], `${taller.length} states taller under a tighter cap`);
  let binds = 0;
  for (const { fixture, id, name } of states) {
    for (const growth of caps) assert.deepEqual((await cappedOf(fixture, id, growth)).missing, [], `${name} at a cap of ${growth}: lines without a route`);
    if ((await cappedOf(fixture, id, 0.5)).h - (await cappedOf(fixture, id, 0.25)).h > 0.5) binds++;
  }
  // the cap is honoured: a looser cap and a tighter one do not draw every state alike, or the test above would hold of nothing
  assert.ok(binds > 0, 'the growth cap of a call changes no state of any fixture');
});

// BUG-91-ng0, BUG-102-ng0: height monotonicity holds of every open state, not the two the crowding is counted on: a height-only pass (no
// crowding) over every hub open state at every cap of HUB_CAP_ALL_CAPS, a tighter cap never drawing a taller one. It is three tests, so each
// runs for a few seconds: l27b runs two caps (0.5 and 0.35) over every state, l27d and l27e run three caps (0.35, 0.3 and 0.25) each over
// half of the states, even and odd (the tightest cap lays out the rungs 0.3 and 0.35 itself, which the rest of its pass then reuses).
// P22-R3: they read the runs l27 kept (cappedOf), so only the states l27 leaves out are laid out here.
const hubAllStatesTaller = async (caps, half = null) => { // half: 0 or 1, the states of even or odd place only (null: every state)
  const states = statesOf('hub').filter((s) => s.id).filter((_, i) => half === null || i % 2 === half);
  const taller = await tallerUnder(caps, states);
  assert.deepEqual(taller, [], `${taller.length} states taller under a tighter cap (of ${states.length} open states)`);
  return states.length;
};
test('l27b on the hub fixture a tighter growth cap never makes any open-group state taller (every open state from 0.5 down, at caps 0.5 and 0.35)', async () => {
  assert.deepEqual(HUB_CAP_ALL_CAPS.slice(0, 2), [0.5, 0.35]);
  assert.ok((await hubAllStatesTaller(HUB_CAP_ALL_CAPS.slice(0, 2))) > 2, 'the check runs over every open state');
});
for (const half of [0, 1]) {
  test(`l27${'de'[half]} on the hub fixture a tighter growth cap never makes any open-group state taller (the ${['even', 'odd'][half]} half of the open states, at caps 0.35, 0.3 and the tightest 0.25)`, async () => {
    assert.deepEqual(HUB_CAP_ALL_CAPS.slice(1), [0.35, 0.3, 0.25]);
    assert.ok((await hubAllStatesTaller(HUB_CAP_ALL_CAPS.slice(1), half)) > 2, 'the check runs over half of the open states');
  });
}

// BUG-103-ng0: BUG-93-ng0's run cache (runsKept: a run kept per state and cap with the folder groups it was laid out for, reused by a later
// call for the same cap, or by any looser cap when the run was never held back, plus the early break) changes no output: a state laid
// out through one reused group object, at several caps in either order and twice over, equals the state laid out afresh (a group
// object of its own, so no run kept), and a result a caller mutates does not reach the runs kept.
// BUG-138-ng0: held over every grouped fixture. Each state builds its kept runs in one of the orders, taken in turn over the states, then
// reads them back in the others; the states of a fixture share one group object.
// P22-R3: a run kept for one cap and handed to another shows only where the two caps draw the state differently, so the check runs on
// every such state (and the overview of a fixture with none). They are found by fresh runs, not by the kept ones under test, which a leak
// would make alike.
test('l27c in every state of the grouped fixtures that the caps tried draw differently (the only states where a leaking run cache could show), and at least one state per fixture, a layout at several caps through a reused group object equals the same state laid out afresh (JSON equal), whatever the order of the caps and a mutated result', async () => {
  const caps = [WIDEN_GROWTH, 0.3, TIGHT_CAP]; // the shipped cap, a rung of the ladder and an off-grid cap
  const orders = [caps, [...caps].reverse(), [0.3, TIGHT_CAP, WIDEN_GROWTH, 0.3]]; // loosest first, tightest first, and a mixed one that repeats a cap
  const reused = new Map(GROUPED.map((fixture) => [fixture, folderGroups(fixtureOf(fixture).sub.nodes)]));
  for (const fixture of GROUPED) assert.ok(statesOf(fixture).length > 1, `${fixture} has no open-group state, so its overview alone shares the reused groups`);
  const fresh = async ({ fixture, id }, growth) => JSON.stringify((await (growth === WIDEN_GROWTH ? shippedOf(fixture, id) : freshAt(fixture, id, growth))).st);
  const { found, states } = await statesReaching(async (s) => {
    const shipped = await fresh(s, WIDEN_GROWTH);
    if (await fresh(s, TIGHT_CAP) !== shipped) return true;
    // a tightest cap that tried one rung was not held back, and neither is the cap between
    return (await freshAt(s.fixture, s.id, TIGHT_CAP)).stats.runs > 1 && await fresh(s, 0.3) !== shipped;
  });
  assert.ok(found.length > 0, 'the caps draw every state of every fixture alike, so the check holds of nothing');
  for (const [i, s] of states.entries()) {
    const { sub, fixture, id, name } = s;
    const want = new Map();
    for (const growth of caps) want.set(growth, await fresh(s, growth));
    for (let turn = 0; turn < orders.length; turn++) {
      const order = orders[(i + turn) % orders.length];
      for (const growth of order) {
        const st = await layoutGroupState(sub, reused.get(fixture), id, { growth });
        assert.equal(JSON.stringify(st), want.get(growth), `${name} at a cap of ${growth} (caps in the order ${order.join(', ')}): the layout through the reused groups differs from a fresh one`);
        for (const z of Object.values(st.zones)) z.h = -1; // a caller that changes its result, at any depth, changes no kept run
        st.edges = null;
      }
    }
  }
});

// BUG-131-ng0: monotonicity in the growth cap holds by construction, not on the 0.05 grid alone: growthRungs snaps a cap onto the ladder
// and runs that rung and every rung above it, so an off-grid cap (0.29, 0.295, 0.42, 0.5) draws no taller than any looser cap, and the
// rungs a tighter cap runs include every rung a looser cap runs.
test('l27f in every state of the grouped fixtures that a growth cap holds back, and at least one state per fixture, a tighter off-grid growth cap (0.29, 0.295, 0.42, 0.5) is never taller than a looser one, and the rungs of a tighter cap include every rung the looser cap runs', async () => {
  const { growthRungs } = await lazy();
  const caps = [0.5, 0.42, 0.35, 0.3, 0.295, 0.29, 0.25, 0.04, 0]; // loosest first
  for (let i = 1; i < caps.length; i++) {
    const tight = growthRungs(caps[i]), loose = growthRungs(caps[i - 1]);
    assert.deepEqual(loose.filter((r) => !tight.includes(r)), [], `the rungs of cap ${caps[i]} lack a rung of cap ${caps[i - 1]}`);
    assert.ok(tight.length >= loose.length, `cap ${caps[i]} runs fewer rungs than ${caps[i - 1]}`);
  }
  assert.deepEqual(growthRungs(0.42), growthRungs(0.5), 'a cap above the shipped one is the shipped cap');
  assert.deepEqual(growthRungs(0.295), growthRungs(0.25), 'an off-grid cap snaps down onto the ladder');
  const taller = await tallerUnder(caps.slice(0, -2), (await heldStates()).states);
  assert.deepEqual(taller, [], `${taller.length} states taller under a tighter off-grid cap`);
});

// BUG-84-ng0, BUG-87-ng0: the final drawing runs a residue pass (a stretch moved across itself, a direct line bowed, each kept only when it
// lowers the crowding of the drawing with its badges placed again), and when the last widening pass still holds a crowding the passes
// before it are drawn too and the least crowded is the state. BUG-138-ng0: that choice is the property, of any input: whatever crowding a
// state is left with, no drawing tried holds less, by the measure the tests count with (how much the hub fixture draws is l26's).
test('l28 in every state of every grouped fixture the drawing chosen has the least crowding of the passes tried, counted as the tests count it, and finishing every pass changes nothing in the output', async () => {
  let choices = 0;
  for (const { m, g, fixture, id, name } of ALL_STATES) {
    const { st, stats } = await shippedOf(fixture, id);
    const { missing, shared, under } = crowding(m, g, st, id);
    assert.deepEqual(missing, [], `${name}: lines or badges without a route`);
    assert.equal(stats.crowding, shared.length + under.length, `${name}: the layout counts ${stats.crowding} crowdings, the tests ${[...shared, ...under].join('; ')}`);
    const { st: full, stats: all } = await exhaustiveOf(fixture, id);
    assert.equal(all.passCrowding.length, all.passes, `${name}: a crowding is read for every pass`);
    assert.equal(stats.crowding, Math.min(...all.passCrowding), `${name}: the state holds ${stats.crowding} crowdings, its passes ${all.passCrowding.join(', ')}`);
    assert.equal(all.crowding, stats.crowding, `${name}: the exhaustive run chooses as the shipped one`);
    assert.equal(JSON.stringify(full), JSON.stringify(st), `${name}: the exhaustive record changes the output`);
    if (new Set(all.passCrowding).size > 1) choices++;
  }
  assert.ok(choices > 0, 'no state of any fixture has passes that differ in crowding, so no choice is told apart');
});

// BUG-96-ng0: finish runs once for each drawn widening pass (BUG-87-ng0), and the state keeps one of those drawings. `stats.repairs` was set
// inside finish, so it held the repairs of whichever drawing finished last, kept or not, and l25's bound did not measure the shipped
// drawing. It is now set after the choice, from the drawing kept; the lines every finished drawing re-routed (and every cap tried)
// are `stats.repairsTried`. Checked against the drawing kept: a stand-in router that records its repair routings (the ones given
// tracks to avoid) cannot tell the drawings apart, so the kept drawing is found by the stats instead - a state whose kept drawing is
// the only one finished has repairs equal to repairsTried, and every other state has repairs within it.
// P22-R1: the two counters are told apart per state by the exhaustive run, which reports each drawing's repairs: repairsTried is their sum,
// whether or not a drawing that is not kept happens to be a repaired one.
test('l29 in every state of every grouped fixture stats.repairs is the repairs of the drawing the state keeps, and the work of the drawings tried is its own counter, stats.repairsTried', async () => {
  const found = []; // the states with more than one drawing finished, where the kept drawing is a choice
  for (const s of ALL_STATES) {
    const { fixture, id, name } = s;
    const { stats } = await shippedOf(fixture, id);
    assert.ok(Number.isInteger(stats.repairs) && Number.isInteger(stats.repairsTried), `${name}: both counters are counts (${JSON.stringify(stats)})`);
    assert.ok(stats.repairs <= stats.repairsTried, `${name}: the kept drawing's repairs (${stats.repairs}) are within the work of all the drawings tried (${stats.repairsTried})`);
    if (stats.passes === 1 && stats.runs === undefined) assert.equal(stats.repairs, stats.repairsTried, `${name}: one drawing, one set of repairs`);
    const { stats: all } = await exhaustiveOf(fixture, id);
    assert.equal(all.repairsTried, all.passRepairs.reduce((n, r) => n + r, 0), `${name}: repairsTried is the repairs of every drawing finished (${all.passRepairs.join(', ')})`);
    if (all.passRepairs.length > 1) found.push(s);
  }
  assert.ok(found.length > 0, 'no state of any fixture finishes more than one drawing, so no drawing is chosen');
});

// BUG-100-ng0: l29's bounds (repairs within repairsTried) would pass code that took `repairs` from a drawing other than the kept one. With
// `stats.exhaustive` every drawing is finished and reported by pass (`passRepairs`, `passOut`); the drawing kept is the pass whose output is
// the layout the call returned, and `stats.repairs` is that pass's repairs. Where the passes differ in repairs, a repairs taken from
// another pass does not equal it. P22-R1: which states do is the routing's, so it is not asserted that one does.
test('l44 in every state of every grouped fixture stats.repairs equals the repairs of the drawing whose output is the returned layout', async () => {
  const found = []; // the states with more than one drawing to tell the kept one from
  for (const s of ALL_STATES) {
    const { fixture, id, name } = s;
    const { st: layout, stats } = await exhaustiveOf(fixture, id);
    const same = stats.passOut.map((_, i) => i).filter((i) => {
      try { for (const k of ['nodes', 'zones', 'edges']) assert.deepStrictEqual(layout[k], stats.passOut[i][k]); return true; } catch { return false; }
    });
    assert.ok(same.length > 0, `${name}: the returned layout is the output of one of the ${stats.passOut.length} drawings`);
    for (const i of same) assert.equal(stats.repairs, stats.passRepairs[i], `${name}: stats.repairs is the repairs of drawing ${i}, whose output is the layout (${JSON.stringify(stats.passRepairs)})`);
    if (stats.passOut.length > 1) found.push(s);
  }
  assert.ok(found.length > 0, 'no state of any fixture finishes more than one drawing, so the kept drawing is told from no other');
});


test('l32 an ER model of 19 entities in unconnected clusters is packed to a drawing near 16:9, entities do not overlap, and two runs are byte-identical', async () => {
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


test('l33 an ER with one hub related to 13 entities plus 5 singletons lays out with an aspect between 1.0 and 2.6, no overlap, and byte-identical runs', async () => {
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


test('l34 an ER whose first pass is wider than aspect 2.6 is laid out within 1.0..2.6, no overlap, and byte-identical runs', async () => {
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
test('l35 the wide-ER retry stops once a try is near 16:9: a 12-, 40- and 100-entity chain take at most 5 ER passes, not a full sweep of 12, and stay in aspect', async () => {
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

// BF9-R2: BUG-87-7q7 expects relations to stay routed, but the aspect cases above would pass if every relation lost its sections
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

test('l36 the hub ER (13 relations) and the wide-chain ER keep every relation routed: a layout entry each, finite section points, both ends touching their entities', async () => {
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

const areaOf = (r) => r.w * r.h;
test('l37 a two-node view seeded from a large previous layout gets a bounded zone box, keeps a pin and stays deterministic', async () => {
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
test('l38 in every state of every grouped fixture no count badge overlaps a box, and no line or badge crosses an open frame\'s title band', async () => {
  const bad = [];
  for (const { m, g, fixture, id, name } of ALL_STATES) {
    const { st } = await shippedOf(fixture, id);
    const pills = pillsOf(m, g, st, id);
    for (const b of pills) for (const [box, r] of Object.entries(st.nodes)) if (box !== id && overlap(b, r)) bad.push(`${name}: the ${b.label} badge overlaps ${box}`);
    if (!id) continue;
    // the title is the label and "N nodes" under it: a band LABEL_CHAR a character wide, in the frame's top padding
    const f = st.nodes[id], label = g.list.find((x) => x.id === id).label;
    const band = { x: f.x, y: f.y, w: Math.min(f.w, label.length * LABEL_CHAR + FRAME_PAD.left), h: FRAME_PAD.top - 2 };
    for (const b of pills) if (overlap(b, band)) bad.push(`${name}: the ${b.label} badge overlaps the frame title`);
    for (const [k, route] of Object.entries(st.edges)) {
      const pts = routePts(route);
      if (pts.slice(1).some((q, i) => segInside(pts[i], q, band))) bad.push(`${name}: the ${k} line crosses the frame title`);
    }
  }
  assert.deepEqual(bad, []);
});

test('l39 in every view of the golden fixture each zone box is at least its label width at 11px plus padding', async () => {
  const { layoutModel } = await lazy();
  const layout = await layoutModel(model);
  const need = (z) => String(z.label ?? z.id).length * LABEL_CHAR + 24; // 11px capitals with letter spacing, plus the box padding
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

test('l40 a seeded layout with a narrow zone of a long label beside another zone re-lays with no zone box overlap and the label fitting', async () => {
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
test('l41 a narrow long-labelled zone boxed in by a zone on each side re-lays with no zone box overlap, the label fitting and the nodes inside their zones', async () => {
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
test('l42 a dense seeded layout runs no fresh ELK layout, a sparse one still does, and the output is unchanged', async () => {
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
  // sparse: the l37 setup (a zone box far larger than its two nodes) still runs the fresh layout, and compacts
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

// BUG-99-7q7: the wide-ER search bisects ER_WRAP_FACTORS on the assumption that the aspect grows with the factor. When it does not
// (a non-monotone input) the bisection can end having visited only out-of-bounds tries while an unvisited factor is in bounds. The
// search is a pure helper (a factor list and an aspect-of-factor function), so a stubbed sequence tests it deterministically.
test('l43 the wide-ER wrap search sweeps the factors the bisection skipped when it found no in-bounds try, keeps the nearest to 16:9, and stays at 4 passes when the aspect is monotone', async () => {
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

// BUG-132-ng0: the extra widening passes of BUG-112-ng0 (WIDEN_EXTRA) run only while the chosen drawing still holds a crowding after the
// regular passes. BUG-138-ng0: which states take them moves with the routing, so they are searched for by the layout's own stats over every
// state of every grouped fixture, at the shipped growth cap and, only while none is found, at tighter ones (0: no row gap grows at all).
// `exhaustive` finishes every pass, so the regular best is the best of the first REGULAR_PASSES.
// P22-R1: whether an extra pass helps is the routing's; what the choice rule gives is that the state is the least crowded pass, so an extra
// pass that holds less than the regular ones is the one kept. A fixture with no state that takes one is held to the same choice.
test('l45 every state that still crowds after the regular widening passes takes at most WIDEN_EXTRA passes more and ends with the least crowding of its passes, regular and extra', async () => {
  let growth, found, states;
  for (growth of [WIDEN_GROWTH, 0.25, 0]) {
    ({ found, states } = await statesReaching(async (s) => (await exhaustiveOf(s.fixture, s.id, growth)).stats.passes > REGULAR_PASSES));
    if (found.length) break;
  }
  assert.ok(found.length > 0, 'no state of any fixture takes an extra widening pass');
  for (const { m, g, fixture, id, name } of states) {
    const { st, stats } = await exhaustiveOf(fixture, id, growth);
    const at = `${name} at a cap of ${growth}`, read = stats.passCrowding.join(', ');
    assert.ok(stats.passes <= REGULAR_PASSES + WIDEN_EXTRA, `${at}: ${stats.passes} passes, over the regular ${REGULAR_PASSES} and ${WIDEN_EXTRA} extra`);
    assert.equal(stats.passCrowding.length, stats.passes, `${at}: a crowding is read for every pass`);
    const regular = Math.min(...stats.passCrowding.slice(0, REGULAR_PASSES)), extra = stats.passCrowding.slice(REGULAR_PASSES);
    if (extra.length) assert.ok(regular > 0, `${at}: the extra passes are taken with no crowding left (${read})`);
    const { shared, under } = crowding(m, g, st, id);
    assert.equal(stats.crowding, shared.length + under.length, `${at}: the layout counts what the tests count`);
    assert.equal(stats.crowding, Math.min(regular, ...extra), `${at}: the least crowded pass is the state (${read})`);
  }
});

// P22.4: the leaf regions of scripts/layout.mjs are modules of their own under scripts/layout/; the entry keeps the group state, the public
// API and the CLI, and every name it exported when it was one file.
const LAYOUT_MODULES = ['badges', 'crowding', 'elk', 'er', 'geometry', 'grouping', 'lanes', 'packing', 'routing', 'seeded'];
const ENTRY_EXPORTS = ['BADGE_GAP', 'BADGE_H', 'BADGE_SHIFT', 'CROWD_SHARE', 'ER_WRAP_FACTORS', 'FRAME_PAD', 'GROUP_EDGES_MIN', 'GROUP_NODES_MIN',
  'GROUP_SIZE_MAX', 'GROUP_TARGET', 'LABEL_CHAR', 'LAYOUT_SCHEMA_VERSION', 'PACK_W', 'PEER_GAP', 'WIDEN_EXTRA', 'WIDEN_GROWTH', 'WIDEN_PASSES',
  'badgeWidth', 'crowdingOf', 'folderGroups', 'growthRungs', 'layoutGroupState', 'layoutModel', 'routePts', 'searchErWrap', 'segInside',
  'sharedLength', 'unroutedNotes', 'viewProjection'];

test('l46 scripts/layout/ holds the leaf modules of the layout, each importing only node: built-ins, the vendored ELK bundle or a sibling and never the entry, and scripts/layout.mjs exports every name it did as one file', async () => {
  const files = moduleFiles();
  for (const name of LAYOUT_MODULES) assert.ok(files.includes(`${name}.mjs`), `scripts/layout/${name}.mjs exists (found ${files.join(', ')})`);
  const ELK_BUNDLE = fileURLToPath(new URL('../assets/viewer/elk.bundled.js', import.meta.url));
  const siblings = new Set(files.map((f) => join(LAYOUT_DIR, f)));
  let bundled = 0;
  for (const f of files) {
    const path = join(LAYOUT_DIR, f);
    const code = readFileSync(path, 'utf8').replace(/^\s*\/\/.*$/gm, '');
    // static imports and re-exports (from '...'), bare imports, dynamic imports and require calls
    const specs = [...code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)(['"`])([^'"`]+)\1/g)].map((m) => m[2]);
    for (const spec of specs) {
      if (spec.startsWith('node:')) continue;
      assert.ok(spec.startsWith('.'), `${f} imports the package ${spec}`);
      const target = resolve(dirname(path), spec);
      assert.notEqual(target, CLI, `${f} imports the entry`);
      if (target === ELK_BUNDLE) { bundled++; continue; }
      assert.ok(siblings.has(target), `${f} imports ${relative(LAYOUT_DIR, target)}, which is no sibling module`);
    }
    await import(new URL(`../scripts/layout/${f}`, import.meta.url)); // each loads on its own
  }
  assert.equal(bundled, 1, 'one module loads the vendored ELK bundle');
  const mod = await lazy();
  for (const name of ENTRY_EXPORTS) assert.notEqual(mod[name], undefined, `scripts/layout.mjs exports ${name}`);
});

// the lines a top-level declaration of a source spans, by name: its first line, the indented lines after it and the closing line
// (a function nested in it is shorter than it, so the longest declaration bounds every function)
const declSpans = (src) => {
  const lines = src.split('\n'), spans = [];
  lines.forEach((line, i) => {
    const m = /^(?:export )?(?:default )?(?:async )?(?:function\*?|const|let|class) *([\w$]*)/.exec(line);
    if (!m) return;
    let end = i;
    for (let j = i + 1; j < lines.length && /^(\s|$)/.test(lines[j]); j++) if (lines[j].trim()) end = j;
    while (end + 1 < lines.length && !lines[end + 1].trim()) end++;
    if (/^[})\]]/.test(lines[end + 1] ?? '')) end++;
    while (!lines[end].trim()) end--;
    spans.push([m[1], end - i + 1]);
  });
  return spans;
};
const FUNCTION_MAX = 250;

test('l47 a group state is built by exported stage functions over an explicit state object, no function in scripts/layout/ is longer than 250 lines, and docs/design.md names each module and the order of the stages', async () => {
  const load = (f) => import(new URL(`../scripts/layout/${f}.mjs`, import.meta.url));
  const { newGroupState, layoutGroups } = await load('group-state');
  const { packState } = await load('packing');
  const { routeState, settleRoutes, residuePass } = await load('routing');
  const { badgeState } = await load('badges');
  const { chooseDrawing } = await load('choice');
  for (const [fn, args] of [[packState, 2], [routeState, 2], [settleRoutes, 2], [badgeState, 2], [residuePass, 2], [chooseDrawing, 1]]) {
    assert.equal(typeof fn, 'function');
    assert.equal(fn.length, args, `${fn.name} takes the state${args > 1 ? ' and what it works on' : ''}`);
  }
  assert.equal(typeof layoutGroups, 'function');

  // the stages run by hand, every state of the spoke fixture a stage at a time, so anything kept outside the state objects would show
  const m = spokeModel(), sub = viewProjection(m, m.views[0]), g = folderGroups(sub.nodes);
  const runs = [null, ...g.list.map((x) => x.id)].map((open) => ({ open, state: newGroupState(sub, g, open) }));
  for (const r of runs) r.drawing = packState(r.state, new Map());
  for (const stage of [routeState, settleRoutes, badgeState, residuePass]) for (const r of runs) stage(r.state, r.drawing);
  for (const { open, state, drawing } of runs) {
    const stats = { exhaustive: true }; // (passOut: the finished drawing of each pass)
    const st = await layoutGroupState(sub, g, open, { stats });
    assert.equal(JSON.stringify(drawing.out), JSON.stringify(stats.passOut[0]), `${open}: the stages by hand draw the first pass`);
    const { out } = chooseDrawing(state);
    for (const part of ['nodes', 'zones', 'edges']) assert.deepEqual(out[part], st[part], `${open}: chooseDrawing keeps the ${part} of the state`);
  }

  // the length of the functions (and the check itself, on a function one line too long)
  const long = ['export function long() {', ...Array(FUNCTION_MAX - 1).fill('  f();'), '}'].join('\n');
  assert.deepEqual(declSpans(long), [['long', FUNCTION_MAX + 1]], 'the check counts a function from its first line to its last');
  for (const [file, src] of layoutSources()) {
    const spans = declSpans(src);
    assert.ok(spans.length, `${file} declares something`);
    for (const [name, n] of spans) assert.ok(n <= FUNCTION_MAX, `${file}: ${name} is ${n} lines long`);
  }

  // the modules that import one another load whichever comes first (each in a process of its own)
  for (const f of ['routing', 'lanes', 'badges', 'packing']) {
    const url = new URL(`../scripts/layout/${f}.mjs`, import.meta.url).href;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${f}.mjs loads first: ${r.stderr}`);
  }

  const design = readFileSync(fileURLToPath(new URL('../docs/design.md', import.meta.url)), 'utf8');
  const note = design.split('### Layout modules')[1]?.split('\n## ')[0] ?? '';
  for (const f of moduleFiles()) assert.match(note, new RegExp('^- `' + f.replace('.', '\\.') + '`: \\S.{20,}', 'm'), `design.md gives the job of ${f}`);
  const tree = design.split('## 4. Repository layout')[1].split('### Layout modules')[0];
  for (const f of moduleFiles()) assert.ok(tree.includes(f), `section 4 lists ${f}`);
  const order = note.slice(note.indexOf('in this order')), at = ['packState', 'routeState', 'settleRoutes', 'badgeState', 'residuePass'].map((s) => order.indexOf(s));
  assert.ok(at.every((v, i) => v > (i ? at[i - 1] : 0)), `design.md gives the stages in order (${at.join(', ')})`);
});
