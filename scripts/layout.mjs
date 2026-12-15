#!/usr/bin/env node
// layout.mjs - lay out an archmap model with the vendored elkjs and persist the positions.
//
//   node scripts/layout.mjs <model.json> [--layout <layout.json>] [--out <file>]
//
// Reads architecture.model.json (validated first; an invalid model is refused) and, optionally, a
// previous architecture.layout.json used as seeds, and writes architecture.layout.json:
//
//   { schemaVersion: 1,
//     graph: { nodes: {id: {x,y,w,h,pinned?}}, zones: {id: {x,y,w,h}}, edges: {id: {sections}} },
//     er:    { entities: {id: {x,y,w,h,pinned?,ports:{field:{x,y,side}}}}, relations: {key: {sections}} },
//     views: { viewId: { nodes: {id: {x,y,w,h}}, zones: {id: {x,y,w,h}}, edges: {id: {sections}} } } }
//
// views (optional; written when the model declares views) lays out each model view on its own: only the
// nodes, zones and edges that view draws (the viewer's projection rule, viewProjection below), in a frame of
// its own that starts at the origin, so a small view is sized to its few nodes instead of inheriting the
// whole-system canvas. Views are laid out fresh by ELK on every run (deterministic, like the fresh graph);
// seeds and pins shape the global graph only. A viewer given a layout without views (or without an entry
// for a view) draws that view from the global graph, as before.
//
// A view entry may also carry `groups` (BUG-61): a view with more than GROUP_NODES_MIN nodes and more than
// GROUP_EDGES_MIN edges is grouped by the common folder of its nodes' paths (else by zone) and the entry holds the
// collapsed state and one state per open group, all laid out here (see "grouped views" below). A viewer without
// that key, or a layout without it, draws the view ungrouped.
//
// All graph coordinates are absolute (zones, nodes, edge points share one frame). Entity ports are
// relative to their entity. A relation key is "<from.entity>.<from.field>-><to.entity>.<to.field>".
//
// Fresh layout: ELK "layered", compound zones (zone.parent nesting), fixed random seed and inputs
// sorted by id, so the same model always yields byte-identical output. Seeded layout: nodes that have
// a previous position and an unchanged size keep it; pinned nodes keep it unconditionally; new or
// resized nodes are "parked" in free space next to their zone (design 14.3), and only edges touching
// a moved node are re-routed. Output is the layout file unchanged when nothing changed.
//
// --out defaults to the --layout file (in-place update), else architecture.layout.json beside the model.
// Exit 0 ok, 1 the model is invalid (nothing is written), 2 usage, unreadable input or layout failure.
// Node >= 18, ESM, zero npm dependencies (elkjs is vendored: assets/viewer/ELK-NOTICE.md).

import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './validate.mjs';

export const LAYOUT_SCHEMA_VERSION = 1;

const require = createRequire(import.meta.url);
const ELK = require('../assets/viewer/elk.bundled.js');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const r2 = (v) => Math.round(v * 100) / 100;
const up10 = (v) => Math.ceil(v / 10) * 10;
const EPS = 0.01;

// ---------------------------------------------------------------------------
// sizes (deterministic text metrics; no DOM)

const ZONE_PAD = { top: 36, left: 18, right: 18, bottom: 18 };
const NODE_GAP = 14; // clear space kept around a parked node
const GRID = 20;
const ENTITY_HEAD = 30;
const ENTITY_ROW = 22;

function nodeSize(n) {
  const sub = Array.isArray(n.sub) ? n.sub : [];
  const widest = Math.max(String(n.title ?? '').length * 8.2 + 36, ...sub.map((s) => String(s).length * 6.4 + 28));
  return { w: Math.min(300, Math.max(160, up10(widest))), h: Math.max(56, 36 + 16 * sub.length) };
}

function entitySize(e) {
  const fields = Array.isArray(e.fields) ? e.fields : [];
  const widest = Math.max(
    String(e.name ?? e.id).length * 8.2 + 40,
    ...fields.map((f) => (String(f.name).length + String(f.type ?? '').length) * 7.2 + 56),
  );
  return { w: Math.max(190, up10(widest)), h: ENTITY_HEAD + ENTITY_ROW * fields.length + 6 };
}

const portY = (i) => ENTITY_HEAD + ENTITY_ROW * i + ENTITY_ROW / 2;

// ---------------------------------------------------------------------------
// rectangles

const rect = (p) => ({ x: p.x, y: p.y, w: p.w, h: p.h });
const overlaps = (a, b) => a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS;
const contains = (outer, inner) =>
  inner.x >= outer.x - EPS && inner.y >= outer.y - EPS &&
  inner.x + inner.w <= outer.x + outer.w + EPS && inner.y + inner.h <= outer.y + outer.h + EPS;
const grow = (r, t, rt, b, l) => ({ x: r.x - l, y: r.y - t, w: r.w + l + rt, h: r.h + t + b });
const growAll = (r, d) => grow(r, d, d, d, d);
const growZone = (r) => grow(r, ZONE_PAD.top, ZONE_PAD.right, ZONE_PAD.bottom, ZONE_PAD.left);
function union(rs) {
  const x0 = Math.min(...rs.map((r) => r.x));
  const y0 = Math.min(...rs.map((r) => r.y));
  const x1 = Math.max(...rs.map((r) => r.x + r.w));
  const y1 = Math.max(...rs.map((r) => r.y + r.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
const centre = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
const near = (a, b, eps = 1) => Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;
const onBorder = (pt, r, eps = 1.5) => {
  const inX = pt.x >= r.x - eps && pt.x <= r.x + r.w + eps;
  const inY = pt.y >= r.y - eps && pt.y <= r.y + r.h + eps;
  const edgeX = Math.abs(pt.x - r.x) <= eps || Math.abs(pt.x - (r.x + r.w)) <= eps;
  const edgeY = Math.abs(pt.y - r.y) <= eps || Math.abs(pt.y - (r.y + r.h)) <= eps;
  return inX && inY && (edgeX || edgeY);
};

const section = (start, bends, end) => {
  const s = { startPoint: { x: r2(start.x), y: r2(start.y) }, endPoint: { x: r2(end.x), y: r2(end.y) } };
  if (bends.length) s.bendPoints = bends.map((b) => ({ x: r2(b.x), y: r2(b.y) }));
  return s;
};

// ---------------------------------------------------------------------------
// seeds

function seedOf(layout) {
  const g = isObj(layout) && isObj(layout.graph) ? layout.graph : {};
  const e = isObj(layout) && isObj(layout.er) ? layout.er : {};
  const pick = (m) => (isObj(m) ? m : {});
  return {
    nodes: pick(g.nodes), zones: pick(g.zones), edges: pick(g.edges),
    entities: pick(e.entities), relations: pick(e.relations),
  };
}
const seedRect = (s) => (isObj(s) && num(s.x) && num(s.y) && num(s.w) && num(s.h) ? rect(s) : null);

// ---------------------------------------------------------------------------
// elk

const ELK_ROOT = {
  'elk.algorithm': 'layered',
  'elk.direction': 'RIGHT',
  'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
  'elk.edgeRouting': 'ORTHOGONAL',
  'elk.randomSeed': '1',
  'elk.separateConnectedComponents': 'false',
  'elk.spacing.nodeNode': '32',
  'elk.spacing.edgeNode': '20',
  'elk.layered.spacing.nodeNodeBetweenLayers': '72',
  'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
  'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
  'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
};

// absolute rectangles of every laid-out ELK element, by ELK id; edge points made absolute too
function collect(root) {
  const abs = new Map([[root.id, { x: 0, y: 0, w: root.width ?? 0, h: root.height ?? 0 }]]);
  const edges = [];
  const walk = (node, ox, oy) => {
    for (const c of node.children ?? []) {
      const r = { x: ox + (c.x ?? 0), y: oy + (c.y ?? 0), w: c.width, h: c.height };
      abs.set(c.id, r);
      walk(c, r.x, r.y);
    }
    for (const e of node.edges ?? []) edges.push({ edge: e, ox, oy });
  };
  walk(root, 0, 0);
  const routes = new Map();
  for (const { edge, ox, oy } of edges) {
    const base = edge.container && abs.has(edge.container) ? abs.get(edge.container) : { x: ox, y: oy };
    const pt = (p) => ({ x: p.x + base.x, y: p.y + base.y });
    routes.set(edge.id, (edge.sections ?? []).map((s) => section(pt(s.startPoint), (s.bendPoints ?? []).map(pt), pt(s.endPoint))));
  }
  return { abs, routes };
}

async function elkGraphLayout(model, sizes) {
  const zones = [...(model.zones ?? [])].sort(byId);
  const known = new Set(zones.map((z) => z.id));
  const zoneNode = new Map(
    zones.map((z) => [z.id, {
      id: `z:${z.id}`, children: [],
      layoutOptions: { 'elk.padding': `[top=${ZONE_PAD.top},left=${ZONE_PAD.left},bottom=${ZONE_PAD.bottom},right=${ZONE_PAD.right}]` },
    }]),
  );
  const root = { id: 'root', layoutOptions: ELK_ROOT, children: [], edges: [] };
  for (const z of zones) {
    const parent = z.parent !== undefined && known.has(z.parent) && z.parent !== z.id ? zoneNode.get(z.parent) : root;
    parent.children.push(zoneNode.get(z.id));
  }
  for (const n of [...(model.nodes ?? [])].sort(byId)) {
    const parent = zoneNode.get(n.zone) ?? root;
    parent.children.push({ id: `n:${n.id}`, width: sizes.nodes.get(n.id).w, height: sizes.nodes.get(n.id).h });
  }
  for (const e of [...(model.edges ?? [])].sort(byId)) {
    root.edges.push({ id: `e:${e.id}`, sources: [`n:${e.from}`], targets: [`n:${e.to}`] });
  }
  return collect(await new ELK().layout(root));
}

const relationKey = (r) => `${r.from.entity}.${r.from.field}->${r.to.entity}.${r.to.field}`;
function relationKeys(model) {
  const used = new Map();
  return (model.relations ?? []).map((r) => {
    const base = relationKey(r);
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return { key: n === 1 ? base : `${base}#${n}`, rel: r };
  });
}

// one port per field row; a field that is only ever a relation target sits on the west side
function portSides(model) {
  const sides = new Map();
  const targets = new Set((model.relations ?? []).map((r) => `${r.to.entity}\0${r.to.field}`));
  const sources = new Set((model.relations ?? []).map((r) => `${r.from.entity}\0${r.from.field}`));
  for (const e of model.entities ?? []) {
    for (const f of e.fields ?? []) {
      const k = `${e.id}\0${f.name}`;
      sides.set(k, targets.has(k) && !sources.has(k) ? 'WEST' : 'EAST');
    }
  }
  return sides;
}

async function elkErLayout(model, sizes, sides) {
  const root = { id: 'root', layoutOptions: { ...ELK_ROOT, 'elk.hierarchyHandling': 'SEPARATE_CHILDREN', 'elk.spacing.nodeNode': '40' }, children: [], edges: [] };
  const port = (e, f) => `p:${e}.${f}`;
  for (const e of [...(model.entities ?? [])].sort(byId)) {
    const { w, h } = sizes.entities.get(e.id);
    root.children.push({
      id: `en:${e.id}`, width: w, height: h,
      layoutOptions: { 'elk.portConstraints': 'FIXED_POS' },
      ports: (e.fields ?? []).map((f, i) => {
        const side = sides.get(`${e.id}\0${f.name}`);
        return {
          id: port(e.id, f.name), x: side === 'WEST' ? 0 : w, y: portY(i), width: 0, height: 0,
          layoutOptions: { 'elk.port.side': side },
        };
      }),
    });
  }
  relationKeys(model).forEach(({ rel }, i) => {
    root.edges.push({ id: `r:${i}`, sources: [port(rel.from.entity, rel.from.field)], targets: [port(rel.to.entity, rel.to.field)] });
  });
  return collect(await new ELK().layout(root));
}

// ---------------------------------------------------------------------------
// parking (seeded mode): free space next to the zone, found by a deterministic ring search

function ringOffsets(maxRing) {
  const out = [{ dx: 0, dy: 0 }];
  for (let r = 1; r <= maxRing; r++) {
    const ring = [];
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) if (Math.max(Math.abs(dx), Math.abs(dy)) === r) ring.push({ dx, dy });
    }
    ring.sort((a, b) => a.dx * a.dx + a.dy * a.dy - (b.dx * b.dx + b.dy * b.dy) || a.dy - b.dy || a.dx - b.dx);
    out.push(...ring);
  }
  return out;
}
const OFFSETS = ringOffsets(70);

function park(size, prefer, ok, fallback) {
  const cx = Math.round(prefer.x / GRID) * GRID;
  const cy = Math.round(prefer.y / GRID) * GRID;
  for (const { dx, dy } of OFFSETS) {
    const r = { x: cx + dx * GRID - Math.round(size.w / 2 / GRID) * GRID, y: cy + dy * GRID - Math.round(size.h / 2 / GRID) * GRID, w: size.w, h: size.h };
    if (ok(r)) return r;
  }
  return { x: fallback.x, y: fallback.y, w: size.w, h: size.h };
}

class Zones {
  constructor(model) {
    this.ids = (model.zones ?? []).map((z) => z.id).sort();
    this.parent = new Map();
    const known = new Set(this.ids);
    for (const z of model.zones ?? []) this.parent.set(z.id, z.parent !== undefined && known.has(z.parent) && z.parent !== z.id ? z.parent : null);
    this.chainCache = new Map();
  }
  chain(id) { // self, parent, ... root (cycle safe)
    if (this.chainCache.has(id)) return this.chainCache.get(id);
    const out = [];
    for (let z = id; z != null && this.parent.has(z) && !out.includes(z); z = this.parent.get(z)) out.push(z);
    this.chainCache.set(id, out);
    return out;
  }
  related(a, b) { return this.chain(a).includes(b) || this.chain(b).includes(a); }
  // zone boxes: required box = members' union + padding; a seed box that still holds it is kept
  boxes(placed, nodeZone, seedZones) {
    const out = new Map();
    const order = [...this.ids].sort((a, b) => this.chain(b).length - this.chain(a).length || (a < b ? -1 : 1));
    for (const id of order) {
      const parts = [];
      for (const [nid, r] of placed) if (nodeZone.get(nid) === id) parts.push(r);
      for (const [cid, r] of out) if (this.parent.get(cid) === id) parts.push(r);
      const seed = seedRect(seedZones[id]);
      if (parts.length === 0) {
        if (seed) out.set(id, seed);
        continue;
      }
      const need = growZone(union(parts));
      out.set(id, seed && contains(seed, need) ? seed : need);
    }
    return out;
  }
}

function parkNode(id, size, prefer, ctx) {
  const { zones, placed, nodeZone, seedZones } = ctx;
  const zoneId = nodeZone.get(id);
  const boxes = zones.boxes(placed, nodeZone, seedZones);
  const chain = zones.chain(zoneId);
  const inChain = new Set(chain);
  const inSubtree = (nid, a) => zones.chain(nodeZone.get(nid)).includes(a);
  let anchor = null;
  for (const a of chain) if (boxes.has(a)) { anchor = boxes.get(a); break; }
  const all = placed.size ? union([...placed.values()]) : { x: 0, y: 0, w: 0, h: 0 };
  const at = prefer ?? (anchor ? centre(anchor) : { x: all.x + size.w / 2, y: all.y + all.h + size.h });
  const ok = (r) => {
    const clear = growAll(r, NODE_GAP);
    for (const m of placed.values()) if (overlaps(clear, m)) return false;
    for (const [zid, b] of boxes) if (!inChain.has(zid) && overlaps(clear, b)) return false;
    let cur = growZone(r);
    for (const a of chain) {
      const nb = boxes.has(a) ? union([boxes.get(a), cur]) : cur;
      for (const [nid, m] of placed) if (!inSubtree(nid, a) && overlaps(nb, m)) return false;
      for (const [zid, b] of boxes) if (!zones.related(zid, a) && overlaps(nb, b)) return false;
      cur = growZone(nb);
    }
    return true;
  };
  return park(size, at, ok, { x: all.x, y: all.y + all.h + 2 * GRID });
}

// ---------------------------------------------------------------------------
// simple orthogonal routing (seeded mode)

function routeBetween(a, b) {
  const ca = centre(a);
  const cb = centre(b);
  if (a.x + a.w <= b.x) { // a left of b
    const s = { x: a.x + a.w, y: ca.y };
    const t = { x: b.x, y: cb.y };
    const mx = (s.x + t.x) / 2;
    return [section(s, s.y === t.y ? [] : [{ x: mx, y: s.y }, { x: mx, y: t.y }], t)];
  }
  if (b.x + b.w <= a.x) { // a right of b
    const s = { x: a.x, y: ca.y };
    const t = { x: b.x + b.w, y: cb.y };
    const mx = (s.x + t.x) / 2;
    return [section(s, s.y === t.y ? [] : [{ x: mx, y: s.y }, { x: mx, y: t.y }], t)];
  }
  const down = ca.y <= cb.y;
  const s = { x: ca.x, y: down ? a.y + a.h : a.y };
  const t = { x: cb.x, y: down ? b.y : b.y + b.h };
  const my = (s.y + t.y) / 2;
  return [section(s, s.x === t.x ? [] : [{ x: s.x, y: my }, { x: t.x, y: my }], t)];
}

const STUB = 18;
function routePorts(s, sd, t, td) { // s,t points; sd,td = outward direction (-1 west, +1 east)
  const s1 = { x: s.x + sd * STUB, y: s.y };
  const t1 = { x: t.x + td * STUB, y: t.y };
  const mx = sd === td ? (sd > 0 ? Math.max(s1.x, t1.x) : Math.min(s1.x, t1.x)) : (s1.x + t1.x) / 2;
  return [section(s, [s1, { x: mx, y: s1.y }, { x: mx, y: t1.y }, t1], t)];
}

// ---------------------------------------------------------------------------
// graph view

async function layoutGraph(model, seed) {
  const nodes = [...(model.nodes ?? [])].sort(byId);
  const nodeZone = new Map(nodes.map((n) => [n.id, n.zone]));
  const sizes = { nodes: new Map(nodes.map((n) => [n.id, nodeSize(n)])) };
  const zones = new Zones(model);

  const seeded = nodes.some((n) => seedRect(seed.nodes[n.id]));
  let nodeRects; // id -> {x,y,w,h}
  let zoneRects;
  let routes; // edge id -> sections
  const pinned = new Set(nodes.filter((n) => seed.nodes[n.id]?.pinned === true && seedRect(seed.nodes[n.id])).map((n) => n.id));

  if (!seeded) {
    const { abs, routes: elkRoutes } = await elkGraphLayout(model, sizes);
    nodeRects = new Map(nodes.map((n) => [n.id, abs.get(`n:${n.id}`)]));
    zoneRects = new Map((model.zones ?? []).map((z) => [z.id, abs.get(`z:${z.id}`)]));
    routes = new Map((model.edges ?? []).map((e) => [e.id, elkRoutes.get(`e:${e.id}`) ?? []]));
  } else {
    const placed = new Map();
    const pending = [];
    for (const n of nodes) {
      const s = seedRect(seed.nodes[n.id]);
      const size = sizes.nodes.get(n.id);
      if (s && pinned.has(n.id)) placed.set(n.id, { x: s.x, y: s.y, w: size.w, h: size.h });
      else if (s && s.w === size.w && s.h === size.h) placed.set(n.id, s);
      else pending.push({ n, size, prefer: s ? centre(s) : null });
    }
    const ctx = { zones, placed, nodeZone, seedZones: seed.zones };
    for (const { n, size, prefer } of pending) placed.set(n.id, parkNode(n.id, size, prefer, ctx));
    nodeRects = placed;
    zoneRects = zones.boxes(placed, nodeZone, seed.zones);
    // zones without members and without a seed box: a small box below the drawing
    for (const id of zones.ids) {
      if (zoneRects.has(id)) continue;
      const all = union([...nodeRects.values(), ...zoneRects.values()].concat([{ x: 0, y: 0, w: 1, h: 1 }]));
      zoneRects.set(id, { x: all.x, y: all.y + all.h + 2 * GRID, w: 200, h: 80 });
    }
    routes = new Map();
    for (const e of model.edges ?? []) {
      const a = nodeRects.get(e.from);
      const b = nodeRects.get(e.to);
      const prev = seed.edges[e.id]?.sections;
      const keep = Array.isArray(prev) && prev.length > 0 && isObj(prev[0]?.startPoint) && isObj(prev.at(-1)?.endPoint) &&
        onBorder(prev[0].startPoint, a) && onBorder(prev.at(-1).endPoint, b);
      routes.set(e.id, keep ? prev : routeBetween(a, b));
    }
  }

  const outNodes = {};
  for (const n of nodes) {
    const r = nodeRects.get(n.id);
    outNodes[n.id] = { x: r2(r.x), y: r2(r.y), w: r2(r.w), h: r2(r.h) };
    if (pinned.has(n.id)) outNodes[n.id].pinned = true;
  }
  const outZones = {};
  for (const id of zones.ids) {
    const r = zoneRects.get(id);
    outZones[id] = { x: r2(r.x), y: r2(r.y), w: r2(r.w), h: r2(r.h) };
  }
  const outEdges = {};
  for (const e of [...(model.edges ?? [])].sort(byId)) outEdges[e.id] = { sections: routes.get(e.id) };
  return { nodes: outNodes, zones: outZones, edges: outEdges };
}

// ---------------------------------------------------------------------------
// per-view layouts

// What a model view draws, by the viewer's buildViews rule: its listed nodes, else every node in or under its
// zones, else every node; the zones of those nodes with their ancestors, plus the view's own zones with theirs
// (every zone for a view that names neither); the edges between two of its nodes, self-loops left out.
// `model` is the drawn model (section nodes already removed).
export function viewProjection(model, view) {
  const zones = new Zones(model);
  const all = model.nodes ?? [];
  let nodes;
  if (view.nodes) { const s = new Set(view.nodes); nodes = all.filter((n) => s.has(n.id)); }
  else if (view.zones) { const s = new Set(view.zones); nodes = all.filter((n) => zones.chain(n.zone).some((z) => s.has(z))); }
  else nodes = all.slice();
  const zs = new Set();
  if (!view.zones && !view.nodes) zones.ids.forEach((z) => zs.add(z));
  for (const z of view.zones ?? []) zones.chain(z).forEach((a) => zs.add(a));
  for (const n of nodes) zones.chain(n.zone).forEach((a) => zs.add(a));
  const ids = new Set(nodes.map((n) => n.id));
  return {
    zones: (model.zones ?? []).filter((z) => zs.has(z.id)),
    nodes,
    edges: (model.edges ?? []).filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to),
  };
}

async function layoutView(sub) {
  const nodes = [...sub.nodes].sort(byId);
  const sizes = { nodes: new Map(nodes.map((n) => [n.id, nodeSize(n)])) };
  const { abs, routes } = await elkGraphLayout(sub, sizes);
  const box = (r) => ({ x: r2(r.x), y: r2(r.y), w: r2(r.w), h: r2(r.h) });
  const out = { nodes: {}, zones: {}, edges: {} };
  for (const n of nodes) out.nodes[n.id] = box(abs.get(`n:${n.id}`));
  for (const z of [...sub.zones].sort(byId)) out.zones[z.id] = box(abs.get(`z:${z.id}`));
  for (const e of [...sub.edges].sort(byId)) out.edges[e.id] = { sections: routes.get(`e:${e.id}`) ?? [] };
  return out;
}

async function layoutViews(drawn) {
  const views = (Array.isArray(drawn.views) ? drawn.views : []).filter((v) => isObj(v) && typeof v.id === 'string');
  const out = {};
  for (const v of [...views].sort(byId)) {
    const sub = viewProjection(drawn, v);
    out[v.id] = await layoutView(sub);
    const groups = await layoutGroups(sub);
    if (groups) out[v.id].groups = groups;
  }
  return out;
}

// ---------------------------------------------------------------------------
// grouped views (BUG-61)
//
// A view with many nodes and many edges (more than GROUP_NODES_MIN nodes and more than GROUP_EDGES_MIN edges - the
// viewer's EDGE_DENSE_MIN) is drawn grouped: one box per group, inside its zone, the edges between two groups drawn as
// one line per relation type with a count. The group key is the common folder of a node's paths at one depth for the
// whole view (folderGroups below), falling back to the node's zone, then to no grouping. A view with fewer nodes keeps
// BUG-52's zone aggregation only: 30-40 boxes still read; the trouble is a canvas of 70+.
//
// The per-view entry then carries `groups`:
//   { rule: "folder"|"zone", depth?, list: [{id, label, zone, nodes}], of: {nodeId: groupId},
//     collapsed: {nodes, zones, edges}, open: {groupId: {nodes, zones, edges}} }
// collapsed places every group box (keyed by group id) and every ungrouped node; open[g] is the same view with group g
// open - its frame (keyed by g) holding its members - and every other group still a box. One group is open at a time,
// so the viewer reads every state it can show from the file and never runs ELK. Edge routes in a group state are keyed
// "<from>><to>" by the drawn ends (a group id, or a node id for a node that is shown), one route per ordered pair.
//
// BUG-66: a group state is not laid out by ELK layered. On a real frontend (15 groups, 74 lines) layered placement spread the
// boxes over a 2832px canvas and its orthogonal routes ran as long parallel buses across the figure. A group state is packed
// instead (packGroupState below): every container (the root, a zone, the open group's frame) puts its children in balanced
// rows no wider than PACK_W, the sources of the container's lines first (net out-degree, then id), so the grouped overview
// fits a ~1568px panel at or above the legibility floor. Its lines are direct: one curve per ordered pair from the side of one
// box to the side of the other, written as a section whose single bend point is the curve's midpoint; the bow (to the left of
// the line's direction, so the two directions of a pair never overlap) is the smallest that keeps the line off every other box.
export const GROUP_NODES_MIN = 40;
export const GROUP_EDGES_MIN = 80;
export const GROUP_TARGET = [4, 15];
const GLOB = /[*?[\]{}]/;

// the folder a node's paths share, as segments: globs and a trailing file name dropped; [] when it has none
function folderSegs(paths) {
  const lists = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p.trim()).map((p) => {
    const segs = p.trim().replace(/^\.\//, '').split('/').filter((s) => s && s !== '.');
    const cut = segs.findIndex((s) => GLOB.test(s));
    const dir = cut < 0 ? segs : segs.slice(0, cut);
    return cut < 0 && dir.length && dir.at(-1).includes('.') ? dir.slice(0, -1) : dir;
  });
  if (!lists.length) return [];
  let common = lists[0];
  for (const l of lists.slice(1)) {
    let i = 0;
    while (i < common.length && i < l.length && common[i] === l[i]) i++;
    common = common.slice(0, i);
  }
  return common;
}

const groupId = (zone, label) => `grp:${zone}:${label}`;
function groupsBy(nodes, keyOf, rule, depth) {
  const by = new Map();
  for (const n of nodes) {
    const label = keyOf(n);
    if (label === null) continue;
    const id = groupId(n.zone, label);
    if (!by.has(id)) by.set(id, { id, label, zone: n.zone, nodes: [] });
    by.get(id).nodes.push(n.id);
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const list = [...by.values()].filter((g) => g.nodes.length >= 2)
    .map((g) => ({ ...g, nodes: g.nodes.sort(cmp) }))
    .sort((a, b) => cmp(a.label, b.label) || cmp(a.zone, b.zone));
  const of = {};
  for (const g of list) for (const id of g.nodes) of[id] = g.id;
  return { rule, ...(depth === undefined ? {} : { depth }), list, of };
}

/**
 * Group a view's nodes ({id, zone, paths}) by folder (BUG-61). The rule, documented:
 * - a node's folder is the common directory of its paths (globs and a file name dropped); the root is the folder every
 *   pathed node shares (e.g. `src`);
 * - depth d keys each node by the first d folders below the root (a node whose folder is shallower keeps its own
 *   folder); a group never spans two zones, so the key is (zone, folder);
 * - the depth taken is the shallowest one that gives GROUP_TARGET[0] or more keys, one level less when that gives
 *   more than GROUP_TARGET[1] (and the level above still splits the view); when no depth reaches the minimum, the one
 *   with the most keys;
 * - a key holding one node is no group: that node is drawn as itself, and so is a node without paths;
 * - fewer than two groups by folder: group by zone; fewer than two by zone: rule "node", no groups.
 * Deterministic: the input order does not matter.
 * @param {{id: string, zone: string, paths?: string[]}[]} nodes
 * @returns {{rule: 'folder'|'zone'|'node', depth?: number, list: {id: string, label: string, zone: string, nodes: string[]}[], of: Object<string, string>}}
 */
export function folderGroups(nodes) {
  const all = [...nodes].sort(byId);
  const segs = new Map(all.map((n) => [n.id, folderSegs(n.paths)]));
  const pathed = all.filter((n) => segs.get(n.id).length);
  if (pathed.length) {
    let root = segs.get(pathed[0].id);
    for (const n of pathed) {
      const s = segs.get(n.id);
      let i = 0;
      while (i < root.length && i < s.length && root[i] === s[i]) i++;
      root = root.slice(0, i);
    }
    const maxDepth = Math.max(...pathed.map((n) => segs.get(n.id).length - root.length));
    const keyAt = (d) => (n) => (segs.get(n.id).length ? segs.get(n.id).slice(0, root.length + d).join('/') : null);
    const keys = (d) => new Set(pathed.map((n) => `${n.zone}\0${keyAt(d)(n)}`)).size;
    let pick = 0;
    for (let d = 1; d <= maxDepth; d++) {
      const k = keys(d);
      if (k >= GROUP_TARGET[0]) { pick = k > GROUP_TARGET[1] && d > 1 && keys(d - 1) >= 2 ? d - 1 : d; break; }
    }
    if (!pick) {
      let best = -1;
      for (let d = 1; d <= maxDepth; d++) { const k = keys(d); if (k > best) { best = k; pick = d; } }
    }
    if (pick) {
      const g = groupsBy(all, keyAt(pick), 'folder', pick);
      if (g.list.length >= 2) return g;
    }
  }
  const byZone = groupsBy(all, (n) => (typeof n.zone === 'string' ? n.zone : null), 'zone');
  if (byZone.list.length >= 2) return byZone;
  return { rule: 'node', list: [], of: {} };
}

const FRAME_PAD = { top: 40, left: 14, right: 14, bottom: 14 };
const groupBoxSize = (g) => nodeSize({ title: g.label, sub: [`${g.nodes.length} nodes`] });

// BUG-66: the packing of a group state (see the note above GROUP_NODES_MIN).
// PACK_W is the widest a row may be: the 1568px panel less the drawing's margins (16px a side) and the trust enclosures
// (14px a side) and some slack for the bows of the lines. The gaps leave room for the lines between rows, and between zones
// for the trust enclosures too.
export const PACK_W = 1460;
const PACK_GAP = { x: 28, y: 60 };
const PACK_ZONE_GAP = { x: 44, y: 56 };
const LABEL_CHAR = 7.6; // a zone or frame label's width per character, so a container is never narrower than its label
const BOWS = [0, 24, 48, 80, 120]; // the bows a direct line tries, smallest first

// Balanced rows, in the items' order: as many rows as greedy filling to maxW needs, then as even a count per row as the width
// allows (12 boxes that fill 5 + 5 + 2 become 4 + 4 + 4). Sets each item's x and y (top-aligned in its row); returns the size.
function packRows(items, maxW, gap) {
  const fill = (perRow) => {
    const rows = [];
    let row = [], w = 0;
    for (const it of items) {
      if (row.length && (w + gap.x + it.w > maxW || row.length >= perRow)) { rows.push(row); row = []; w = 0; }
      w += (row.length ? gap.x : 0) + it.w;
      row.push(it);
    }
    if (row.length) rows.push(row);
    return rows;
  };
  let rows = fill(Infinity);
  const even = rows.length > 1 ? fill(Math.ceil(items.length / rows.length)) : rows;
  if (even.length === rows.length) rows = even;
  let y = 0, w = 0;
  for (const row of rows) {
    let x = 0;
    for (const it of row) { it.x = x; it.y = y; x += it.w + gap.x; }
    w = Math.max(w, x - gap.x);
    y += Math.max(...row.map((it) => it.h)) + gap.y;
  }
  return { w, h: rows.length ? y - gap.y : 0 };
}

// the ends of a direct line on the sides of its boxes: by default side to side as the viewer's sidesFor / anchor pick them (the
// facing sides), or both on the top or both on the bottom sides
const sidesOf = (a, b, how) => (how === 'top' ? ['t', 't'] : how === 'bottom' ? ['b', 'b']
  : a.x + a.w <= b.x ? ['r', 'l'] : b.x + b.w <= a.x ? ['l', 'r'] : b.y + b.h / 2 > a.y + a.h / 2 ? ['b', 't'] : ['t', 'b']);
// a point on a side of box r, `t` (-0.5..0.5) along it from its middle
const sidePoint = (r, side, t = 0) => (side === 'l' ? { x: r.x, y: r.y + r.h * (0.5 + t) } : side === 'r' ? { x: r.x + r.w, y: r.y + r.h * (0.5 + t) }
  : side === 't' ? { x: r.x + r.w * (0.5 + t), y: r.y } : { x: r.x + r.w * (0.5 + t), y: r.y + r.h });
const bowSense = (how) => (how === 'top' ? -1 : how === 'bottom' ? 1 : 0);
// Which sides a direct line from box a to box b joins: the facing sides when the line (straight, or bowed by one of BOWS) clears
// every other box there, else the two top sides or the two bottom sides (two boxes in one row, a third between them), else
// whichever crosses the fewest boxes.
function lineSides(a, b, obstacles) {
  let best = null;
  for (const how of ['facing', 'top', 'bottom']) {
    const s = sidesOf(a, b, how);
    const c = bowLine(sidePoint(a, s[0]), sidePoint(b, s[1]), obstacles, bowSense(how));
    if (!best || c.hits < best.hits) best = { how, s, hits: c.hits };
    if (!best.hits) break;
  }
  return best;
}
// the bow of a line from p to q: to the left of its direction, or (up = -1 / down = 1) away from the top or bottom sides it joins
function bowLine(p, q, obstacles, up) {
  const dx = q.x - p.x, dy = q.y - p.y, L = Math.hypot(dx, dy) || 1;
  const flip = up && Math.sign(dx / L) !== Math.sign(up) && dx !== 0 ? -1 : 1;
  const n = { x: (-dy / L) * flip, y: (dx / L) * flip };
  const hits = (bow) => {
    const m = { x: (p.x + q.x) / 2 + n.x * bow, y: (p.y + q.y) / 2 + n.y * bow };
    const c = { x: 2 * m.x - (p.x + q.x) / 2, y: 2 * m.y - (p.y + q.y) / 2 };
    let k = 0;
    for (const r of obstacles) {
      for (let i = 1; i < 16; i++) {
        const t = i / 16, u = 1 - t;
        const x = u * u * p.x + 2 * u * t * c.x + t * t * q.x, y = u * u * p.y + 2 * u * t * c.y + t * t * q.y;
        if (x > r.x - 3 && x < r.x + r.w + 3 && y > r.y - 3 && y < r.y + r.h + 3) { k++; break; }
      }
    }
    return k;
  };
  let best = 0, bestHits = Infinity;
  for (const bow of BOWS) {
    if (bow * 2.5 > L) break; // a short line is not bowed further than its length allows
    const k = hits(bow);
    if (k < bestHits) { best = bow; bestHits = k; }
    if (!k) break;
  }
  return { p, q, hits: bestHits, mid: best ? { x: (p.x + q.x) / 2 + n.x * best, y: (p.y + q.y) / 2 + n.y * best } : null };
}

// The order a container's children are packed in: by rank along the lines between them (a child no other child's line reaches
// first, then what those reach, ...), by id within a rank, so the reading order follows the lines (the web zone before the
// API before the stores; feature folders before shared and core). A cycle is broken at the child with the most lines out
// among those left (then the smaller id). `holds(child, id)` says whether a drawn end is inside a child.
function flowOrder(children, ends, holds) {
  const cmp = (x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
  const kids = [...children].sort(cmp);
  const succ = new Map(kids.map((k) => [k, new Set()])), pred = new Map(kids.map((k) => [k, new Set()]));
  for (const [a, b] of ends) {
    const ka = kids.find((k) => holds(k, a)), kb = kids.find((k) => holds(k, b));
    if (ka && kb && ka !== kb) { succ.get(ka).add(kb); pred.get(kb).add(ka); }
  }
  const left = new Set(kids), rank = new Map(), seq = [];
  while (left.size) {
    let ready = kids.filter((k) => left.has(k) && [...pred.get(k)].every((p) => !left.has(p)));
    if (!ready.length) {
      const net = (k) => [...succ.get(k)].filter((x) => left.has(x)).length - [...pred.get(k)].filter((x) => left.has(x)).length;
      ready = [kids.filter((k) => left.has(k)).sort((x, y) => net(y) - net(x) || cmp(x, y))[0]];
    }
    for (const k of ready) {
      rank.set(k, Math.max(0, ...[...pred.get(k)].filter((p) => rank.has(p)).map((p) => rank.get(p) + 1)));
      seq.push(k);
      left.delete(k);
    }
  }
  const at = new Map(seq.map((k, i) => [k, i]));
  return [...seq].sort((x, y) => rank.get(x) - rank.get(y) || at.get(x) - at.get(y));
}

// One group state: the view's zones, its ungrouped nodes, a box per closed group and, for the open group, a frame holding its
// members, packed in balanced rows per container; one direct line per ordered pair of drawn ends.
async function layoutGroupState(sub, g, open) {
  const of = g.of;
  const shownAs = (id) => (of[id] && of[id] !== open ? of[id] : id);
  const members = new Set(open ? g.list.find((x) => x.id === open).nodes : []);
  const zones = [...sub.zones].sort(byId);
  const known = new Set(zones.map((z) => z.id));
  const labelW = (text, pad) => up10(String(text).length * LABEL_CHAR + pad.left + 24);
  const root = { id: 'root', pad: { top: 0, left: 0, right: 0, bottom: 0 }, children: [], minW: 0 };
  const zoneNode = new Map(zones.map((z) => [z.id, { id: `z:${z.id}`, zone: z.id, pad: ZONE_PAD, children: [], minW: labelW(z.label ?? z.id, ZONE_PAD) }]));
  for (const z of zones) (z.parent !== undefined && known.has(z.parent) && z.parent !== z.id ? zoneNode.get(z.parent) : root).children.push(zoneNode.get(z.id));
  const leaves = [];
  const leaf = (id, s) => { const l = { id, w: s.w, h: s.h }; leaves.push(l); return l; };
  let frame = null;
  for (const grp of g.list) {
    const parent = zoneNode.get(grp.zone) ?? root;
    if (grp.id === open) {
      frame = { id: grp.id, pad: FRAME_PAD, children: [], minW: labelW(grp.label, FRAME_PAD) };
      parent.children.push(frame);
    } else parent.children.push(leaf(grp.id, groupBoxSize(grp)));
  }
  const nodes = [...sub.nodes].sort(byId).filter((n) => !of[n.id] || members.has(n.id));
  for (const n of nodes) (members.has(n.id) ? frame : zoneNode.get(n.zone) ?? root).children.push(leaf(n.id, nodeSize(n)));
  const pairs = new Set();
  for (const e of sub.edges) {
    const a = shownAs(e.from), b = shownAs(e.to);
    if (a !== b) pairs.add(`${a}>${b}`);
  }
  const keys = [...pairs].sort();
  const ends = keys.map((k) => k.split('>'));
  // the drawn ends inside each container, so its children can be put in the order of its lines: the sources first
  const inside = new Map();
  const collectIds = (c) => {
    const ids = c.children ? c.children.flatMap(collectIds) : [c.id];
    inside.set(c, new Set(ids));
    return ids;
  };
  collectIds(root);
  const measure = (c, maxW) => {
    if (!c.children) return;
    const innerW = maxW - c.pad.left - c.pad.right;
    for (const k of c.children) measure(k, innerW);
    const order = flowOrder(c.children, ends, (k, id) => inside.get(k).has(id));
    const size = packRows(order, innerW, c.children.some((k) => k.children && k !== frame) ? PACK_ZONE_GAP : PACK_GAP);
    c.w = Math.max(size.w + c.pad.left + c.pad.right, c.minW);
    c.h = size.h + c.pad.top + c.pad.bottom;
  };
  const place = (c, x, y) => {
    c.ax = x; c.ay = y;
    for (const k of c.children ?? []) place(k, x + c.pad.left + k.x, y + c.pad.top + k.y);
  };
  measure(root, PACK_W);
  place(root, 0, 0);
  const box = (c) => ({ x: r2(c.ax), y: r2(c.ay), w: r2(c.w), h: r2(c.h) });
  const out = { nodes: {}, zones: {}, edges: {} };
  for (const l of leaves) out.nodes[l.id] = box(l);
  if (frame) out.nodes[frame.id] = box(frame);
  for (const z of zones) out.zones[z.id] = box(zoneNode.get(z.id));
  const sorted = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
  // the direct lines: the boxes and the zone labels are what a line keeps off; first the sides each line joins, then the lines
  // on one side of one box spread along it in the order of their other ends (so they fan out instead of meeting in one point),
  // then each line's bow from its own two ends
  const obstacles = [...leaves.map((l) => ({ id: l.id, ...box(l) })),
    ...zones.map((z) => { const r = out.zones[z.id]; return { id: `z:${z.id}`, x: r.x, y: r.y, w: Math.min(r.w, labelW(z.label ?? z.id, ZONE_PAD) - 12), h: ZONE_PAD.top - 8 }; })];
  const keepOff = (a, b) => obstacles.filter((r) => r.id !== a && r.id !== b);
  const lines = ends.map(([a, b], i) => ({ key: keys[i], a, b, ...lineSides(out.nodes[a], out.nodes[b], keepOff(a, b)), t: [0, 0] }));
  const bySide = new Map();
  for (const l of lines) for (const end of [0, 1]) {
    const k = `${end ? l.b : l.a}\0${l.s[end]}`;
    if (!bySide.has(k)) bySide.set(k, []);
    bySide.get(k).push({ l, end });
  }
  for (const [k, list] of [...bySide.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    if (list.length < 2) continue;
    const [id, side] = k.split('\0'), r = out.nodes[id], vertical = side === 'l' || side === 'r';
    const other = ({ l, end }) => { const o = out.nodes[end ? l.a : l.b]; return vertical ? o.y + o.h / 2 : o.x + o.w / 2; };
    list.sort((x, y) => other(x) - other(y) || (x.l.key < y.l.key ? -1 : 1) || x.end - y.end);
    const step = Math.min(14 / (vertical ? r.h : r.w), 0.7 / list.length);
    list.forEach(({ l, end }, j) => { l.t[end] = (j - (list.length - 1) / 2) * step; });
  }
  const pt = (v) => ({ x: r2(v.x), y: r2(v.y) });
  for (const l of lines) {
    const p = sidePoint(out.nodes[l.a], l.s[0], l.t[0]), q = sidePoint(out.nodes[l.b], l.s[1], l.t[1]);
    const c = bowLine(p, q, keepOff(l.a, l.b), bowSense(l.how));
    out.edges[l.key] = { sections: [{ startPoint: pt(p), endPoint: pt(q), ...(c.mid ? { bendPoints: [pt(c.mid)] } : {}) }] };
  }
  return { nodes: sorted(out.nodes), zones: sorted(out.zones), edges: out.edges };
}

async function layoutGroups(sub) {
  if (sub.nodes.length <= GROUP_NODES_MIN || sub.edges.length <= GROUP_EDGES_MIN) return null;
  const g = folderGroups(sub.nodes);
  if (g.rule === 'node') return null;
  const collapsed = await layoutGroupState(sub, g, null);
  const open = {};
  for (const grp of g.list) open[grp.id] = await layoutGroupState(sub, g, grp.id);
  return { ...g, collapsed, open };
}

// ---------------------------------------------------------------------------
// ER view

async function layoutEr(model, seed) {
  const entities = [...(model.entities ?? [])].sort(byId);
  const sizes = { entities: new Map(entities.map((e) => [e.id, entitySize(e)])) };
  const sides = portSides(model);
  const keyed = relationKeys(model);
  const seeded = entities.some((e) => seedRect(seed.entities[e.id]));
  const pinned = new Set(entities.filter((e) => seed.entities[e.id]?.pinned === true && seedRect(seed.entities[e.id])).map((e) => e.id));
  let rects;
  let routes;

  if (!seeded) {
    const { abs, routes: elkRoutes } = await elkErLayout(model, sizes, sides);
    rects = new Map(entities.map((e) => [e.id, abs.get(`en:${e.id}`)]));
    routes = new Map(keyed.map(({ key }, i) => [key, elkRoutes.get(`r:${i}`) ?? []]));
  } else {
    rects = new Map();
    const pending = [];
    for (const e of entities) {
      const s = seedRect(seed.entities[e.id]);
      const size = sizes.entities.get(e.id);
      if (s && pinned.has(e.id)) rects.set(e.id, { x: s.x, y: s.y, w: size.w, h: size.h });
      else if (s && s.w === size.w && s.h === size.h) rects.set(e.id, s);
      else pending.push({ e, size, prefer: s ? centre(s) : null });
    }
    for (const { e, size, prefer } of pending) {
      const friend = keyed
        .map(({ rel }) => (rel.from.entity === e.id ? rel.to.entity : rel.to.entity === e.id ? rel.from.entity : null))
        .find((id) => id !== null && id !== e.id && rects.has(id));
      const all = rects.size ? union([...rects.values()]) : { x: 0, y: 0, w: 0, h: 0 };
      const at = prefer ?? (friend ? { x: rects.get(friend).x + rects.get(friend).w * 1.5 + 40, y: centre(rects.get(friend)).y } : { x: all.x + size.w / 2, y: all.y + all.h + size.h });
      const ok = (r) => {
        const clear = growAll(r, NODE_GAP + 10);
        for (const m of rects.values()) if (overlaps(clear, m)) return false;
        return true;
      };
      rects.set(e.id, park(size, at, ok, { x: all.x, y: all.y + all.h + 2 * GRID }));
    }
    routes = new Map();
    for (const { key, rel } of keyed) {
      const a = rects.get(rel.from.entity);
      const b = rects.get(rel.to.entity);
      const pa = portPoint(model, a, rel.from, sides);
      const pb = portPoint(model, b, rel.to, sides);
      const prev = seed.relations[key]?.sections;
      const keep = Array.isArray(prev) && prev.length > 0 && isObj(prev[0]?.startPoint) && isObj(prev.at(-1)?.endPoint) &&
        near(prev[0].startPoint, pa.pt) && near(prev.at(-1).endPoint, pb.pt);
      routes.set(key, keep ? prev : routePorts(pa.pt, pa.dir, pb.pt, pb.dir));
    }
  }

  const outEntities = {};
  for (const e of entities) {
    const r = rects.get(e.id);
    const ports = {};
    (e.fields ?? []).forEach((f, i) => {
      const side = sides.get(`${e.id}\0${f.name}`);
      ports[f.name] = { x: side === 'WEST' ? 0 : r2(r.w), y: portY(i), side };
    });
    outEntities[e.id] = { x: r2(r.x), y: r2(r.y), w: r2(r.w), h: r2(r.h), ports };
    if (pinned.has(e.id)) outEntities[e.id].pinned = true;
  }
  const outRelations = {};
  for (const { key } of [...keyed].sort((a, b) => (a.key < b.key ? -1 : 1))) outRelations[key] = { sections: routes.get(key) };
  return { entities: outEntities, relations: outRelations };
}

function portPoint(model, rectOf, side, sides) {
  const e = (model.entities ?? []).find((x) => x.id === side.entity);
  const i = (e?.fields ?? []).findIndex((f) => f.name === side.field);
  const west = sides.get(`${side.entity}\0${side.field}`) === 'WEST';
  return { pt: { x: west ? rectOf.x : rectOf.x + rectOf.w, y: rectOf.y + portY(Math.max(0, i)) }, dir: west ? -1 : 1 };
}

// ---------------------------------------------------------------------------
// public API

/**
 * Lay out a model. The model is assumed valid (the CLI validates first).
 * @param {object} model parsed architecture.model.json
 * @param {{layout?: object}} [opts] layout = a previous architecture.layout.json, used as seeds
 * @returns {Promise<object>} the architecture.layout.json content
 */
export async function layoutModel(model, { layout } = {}) {
  const seed = seedOf(layout);
  // a section node (BUG-22, `parent` set) is listed in its parent's detail panel and drawn in no view, so it takes no
  // room on the graph: no box of its own, and none in its zone
  const sections = new Set((model.nodes ?? []).filter((n) => typeof n?.parent === 'string').map((n) => n.id));
  const drawn = sections.size
    ? { ...model, nodes: model.nodes.filter((n) => !sections.has(n.id)), edges: (model.edges ?? []).filter((e) => !sections.has(e.from) && !sections.has(e.to)) }
    : model;
  const graph = await layoutGraph(drawn, seed);
  const er = await layoutEr(model, seed);
  const out = { schemaVersion: LAYOUT_SCHEMA_VERSION, graph, er };
  // each model view laid out on its own (BUG-51); a model without views keeps the old three-key file
  if (Array.isArray(model.views) && model.views.length) out.views = await layoutViews(drawn);
  return out;
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = 'usage: node scripts/layout.mjs <model.json> [--layout <layout.json>] [--out <file>]';

class UsageError extends Error {}

function parseArgs(argv) {
  const o = { model: undefined, layout: undefined, out: undefined, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--layout' || a === '--out') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
      o[a.slice(2)] = v;
    } else if (a.startsWith('--')) throw new UsageError(`unknown option ${a}`);
    else if (o.model === undefined) o.model = a;
    else throw new UsageError(`unexpected argument ${a}`);
  }
  if (!o.help && o.model === undefined) throw new UsageError('missing <model.json>');
  return o;
}

function readJson(path, what, { optional = false } = {}) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (optional && e.code === 'ENOENT') return undefined;
    throw new UsageError(`cannot read ${what} ${path}: ${e.code ?? e.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UsageError(`${what} ${path} is not valid JSON: ${e.message}`);
  }
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
    if (opts.help) {
      console.log(USAGE);
      return 0;
    }
    const model = readJson(opts.model, 'model');
    let layout;
    if (opts.layout !== undefined) {
      layout = readJson(opts.layout, 'layout file', { optional: true });
      if (layout === undefined) console.error(`layout: no seed file at ${opts.layout}; laying out from scratch`);
      else if (!isObj(layout) || layout.schemaVersion !== LAYOUT_SCHEMA_VERSION) {
        throw new UsageError(`layout file ${opts.layout} is not a schemaVersion ${LAYOUT_SCHEMA_VERSION} layout`);
      }
    }
    const result = validate(model);
    if (!result.ok) {
      for (const f of result.findings) console.log(`${f.code}  ${f.pointer || '/'}  ${f.message}`);
      console.log(`FAIL: ${result.findings.length} finding(s); the model is invalid, no layout written`);
      return 1;
    }
    let out;
    try {
      out = await layoutModel(model, { layout });
    } catch (e) {
      throw new UsageError(`layout failed: ${e?.message ?? e}`);
    }
    const target = opts.out ?? opts.layout ?? join(dirname(opts.model), 'architecture.layout.json');
    writeFileSync(target, `${JSON.stringify(out, null, 2)}\n`);
    console.log(`OK: layout of ${Object.keys(out.graph.nodes).length} nodes, ${Object.keys(out.graph.zones).length} zones, ${Object.keys(out.er.entities).length} entities written to ${target}`);
    return 0;
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`layout: ${e.message}\n${USAGE}`);
    return 2;
  }
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) process.exitCode = await main(process.argv.slice(2));
