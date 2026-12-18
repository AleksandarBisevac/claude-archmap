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
//     views: { viewId: { nodes: {id: {x,y,w,h,pinned?}}, zones: {id: {x,y,w,h}}, edges: {id: {sections}} } } }
//
// views (optional; written when the model declares views) lays out each model view on its own: only the
// nodes, zones and edges that view draws (the viewer's projection rule, viewProjection below), in a frame of
// its own that starts at the origin, so a small view is sized to its few nodes instead of inheriting the
// whole-system canvas. A view with no previous entry is laid out fresh by ELK (deterministic, like the fresh
// graph); a view with one is seeded from it with the graph's rules (BF8-R1): an unchanged-size node keeps its
// position, a node pinned in the view entry keeps it unconditionally and the flag is written back, new or
// resized nodes are parked. A view has a frame of its own, so only a `pinned` flag in the view's entry pins
// there; a pin in `graph` shapes the global graph. A viewer given a layout without views (or without an entry
// for a view) draws that view from the global graph, as before.
//
// A view entry may also carry `groups` (BUG-61-v3w): a view with more than GROUP_NODES_MIN nodes and more than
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
// BUG-90-7q7: a container (zone or open-group frame) is never narrower than its uppercase label plus padding, in every view
const labelW = (text, pad) => up10(String(text).length * LABEL_CHAR + pad.left + 24);
const zoneLabelW = (z) => labelW(z.label ?? z.id, ZONE_PAD);
const NODE_GAP = 14; // clear space kept around a parked node
const GRID = 20;
// BUG-78: a seeded layout keeps a seed box that still holds its nodes, so a zone never shrinks; a zone whose box is more than
// SPARSE_RATIO times the area of the same zone in a fresh layout of the view is mostly empty, and the view is laid out compactly
// again (a pinned node keeps its place). The zones of the golden and the self model are 1.0 against their own fresh layout; 2 leaves
// room for the ordinary growth of a parked node and still catches a 436 x 491 box around two nodes a fresh layout fits in 46,000.
const SPARSE_RATIO = 2;
const ENTITY_HEAD = 30;
const ENTITY_ROW = 22;

function nodeSize(n) {
  const sub = Array.isArray(n.sub) ? n.sub : [];
  const widest = Math.max(String(n.title ?? '').length * 8.2 + 36, ...sub.map((s) => String(s).length * 6.4 + 28));
  return { w: Math.min(300, Math.max(160, up10(widest))), h: Math.max(56, 36 + 16 * sub.length) };
}

function entitySize(e) {
  const fields = Array.isArray(e.fields) ? e.fields : [];
  // BUG-79: the field name is drawn in 11.5px mono and its type in 11px mono (about 6.9 and 6.6 px a character), the entity kind in
  // 11px mono capitals; a nullable type carries a "?". The estimates leave a gap of 10px or more between the name and the type.
  const widest = Math.max(
    String(e.name ?? e.id).length * 8.2 + 40,
    String(e.name ?? e.id).length * 7.8 + String(e.kind ?? '').length * 7.4 + 40,
    ...fields.map((f) => (String(f.name).length + String(f.type ?? '').length + (f.nullable ? 1 : 0)) * 7.6 + 60),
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
    views: pick(isObj(layout) ? layout.views : null),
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
      layoutOptions: {
        'elk.padding': `[top=${ZONE_PAD.top},left=${ZONE_PAD.left},bottom=${ZONE_PAD.bottom},right=${ZONE_PAD.right}]`,
        'elk.nodeSize.constraints': 'MINIMUM_SIZE',
        'elk.nodeSize.minimum': `(${zoneLabelW(z)}, 0)`,
      },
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

// unconnected entity clusters are packed side by side toward a 16:9 drawing instead of stacked in one tall column (BUG-74)
const ER_PACK = { 'elk.separateConnectedComponents': 'true', 'elk.aspectRatio': '1.78', 'elk.spacing.componentComponent': '48' };

// A connected component cannot be packed: one hub related to many entities lays out as two layers, the spokes in one tall
// column (BUG-87-7q7). The drawing must stay within ER_ASPECT; when the first layout is outside it, the layout is retried with a
// bound on the nodes per layer (a tall one) or with the layers wrapped (a wide one), and the nearest to 16:9 is kept.
const ER_ASPECT = { min: 1.0, max: 2.6, target: 1.78 };
// ELK's MULTI_EDGE wrapping with its default correction factor leaves a long chain in one row (3072 x 1092 for 12 entities);
// how early it wraps depends on the chain length, so a spread of factors is searched (in ascending order, which ER_NEAR cuts short) and the nearest to 16:9 is kept (BUG-93-7q7).
export const ER_WRAP_FACTORS = [null, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32];

function erExtent(abs, routes, ids) {
  const xs = [], ys = [];
  for (const id of ids) { const r = abs.get(`en:${id}`); xs.push(r.x, r.x + r.w); ys.push(r.y, r.y + r.h); }
  for (const secs of routes.values()) for (const s of secs) for (const p of [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]) { xs.push(p.x); ys.push(p.y); }
  return (Math.max(...xs) - Math.min(...xs)) / Math.max(1, Math.max(...ys) - Math.min(...ys));
}

// A retry that lands inside ER_ASPECT and within this ratio of the 16:9 target ends the retry (BF9-R4): each pass is a full ELK
// layout, so the sweep is cut short instead of running every try. The tries are in a fixed order, so the pass that stops it is the
// same on every run; a try inside ER_ASPECT but farther off does not stop it, and the nearest to 16:9 of the tries run is kept.
const ER_NEAR = 1.3;

async function elkErLayout(model, sizes, sides, stats) {
  const ids = (model.entities ?? []).map((e) => e.id);
  const pass = async (extra) => {
    if (stats) stats.erPasses = (stats.erPasses ?? 0) + 1;
    const got = await elkErOnce(model, sizes, sides, extra);
    return { got, a: erExtent(got.abs, got.routes, ids) };
  };
  const { got: first, a: aspect } = await pass({});
  if (ids.length < 2) return first;
  if (aspect >= ER_ASPECT.min && aspect <= ER_ASPECT.max) return first;
  let best = first;
  let bestDist = Math.abs(Math.log(aspect / ER_ASPECT.target));
  // true when the try ends the retry; keeps the nearest to 16:9 otherwise
  const take = ({ got, a }) => {
    const dist = Math.abs(Math.log(a / ER_ASPECT.target));
    if (dist < bestDist) { best = got; bestDist = dist; }
    return a >= ER_ASPECT.min && a <= ER_ASPECT.max && dist <= Math.log(ER_NEAR);
  };
  if (aspect < ER_ASPECT.min) {
    // a bound on the nodes per layer: the tries are few, run in order up to the first near 16:9
    for (const b of [2, 3, 4, 5, 6]) {
      if (take(await pass({ 'elk.layered.layering.strategy': 'COFFMAN_GRAHAM', 'elk.layered.layering.coffmanGraham.layerBound': String(b) }))) break;
    }
  } else {
    // wrapped layers: see searchErWrap; the result of each try is kept by factor so the chosen one can be returned
    const tried = new Map();
    const { factor, index } = await searchErWrap(ER_WRAP_FACTORS, async (c) => {
      const t = await pass({ 'elk.layered.wrapping.strategy': 'MULTI_EDGE', ...(c === null ? {} : { 'elk.layered.wrapping.correctionFactor': String(c) }) });
      tried.set(c, t.got);
      return t.a;
    }, aspect);
    if (index >= 0) best = tried.get(factor);
  }
  return best;
}

// The wide-ER search over the wrap correction factors, pure so a stubbed aspect-of-factor function tests it (BUG-99-7q7). The aspect
// grows with the factor (a plateau between factors), so the factors are first searched by bisection: at most ceil(log2(11)) = 4
// passes however long the chain. That assumes the aspect is monotone in the factor; when the bisection ends without a try inside
// ER_ASPECT, the factors it did not visit are swept in order, with the same stop-near-16:9 and keep-nearest rules. `baseAspect` is
// the first pass's aspect: a factor is chosen only when it is nearer to 16:9 than that. Returns { index, factor, passes }; index
// is -1 and factor undefined when no try beat the first pass.
export async function searchErWrap(factors, aspectOf, baseAspect) {
  const dist = (a) => Math.abs(Math.log(a / ER_ASPECT.target));
  const inBounds = (a) => a >= ER_ASPECT.min && a <= ER_ASPECT.max;
  let bestIndex = -1, bestDist = dist(baseAspect), passes = 0, found = false;
  const visited = new Set();
  // true when the try ends the search; keeps the nearest to 16:9 otherwise
  const run = async (i) => {
    visited.add(i);
    passes++;
    const a = await aspectOf(factors[i]);
    const d = dist(a);
    if (d < bestDist) { bestIndex = i; bestDist = d; }
    if (inBounds(a)) found = true;
    return { a, stop: inBounds(a) && d <= Math.log(ER_NEAR) };
  };
  let lo = 0, hi = factors.length - 1, stopped = false;
  while (lo <= hi && !stopped) {
    const mid = (lo + hi) >> 1;
    const t = await run(mid);
    if (t.stop) stopped = true;
    else if (t.a < ER_ASPECT.target) lo = mid + 1; else hi = mid - 1;
  }
  if (!stopped && !found) {
    for (let i = 0; i < factors.length && !stopped; i++) {
      if (!visited.has(i)) stopped = (await run(i)).stop;
    }
  }
  return { index: bestIndex, factor: bestIndex >= 0 ? factors[bestIndex] : undefined, passes };
}

async function elkErOnce(model, sizes, sides, extra) {
  const root = { id: 'root', layoutOptions: { ...ELK_ROOT, 'elk.hierarchyHandling': 'SEPARATE_CHILDREN', 'elk.spacing.nodeNode': '40', ...ER_PACK, ...extra }, children: [], edges: [] };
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
    this.minW = new Map((model.zones ?? []).map((z) => [z.id, zoneLabelW(z)]));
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
  // zone boxes: required box = members' union + padding; a seed box that still holds it is kept. A box narrower than its label is
  // widened to the label (BF9.20); BUG-95-7q7: the widening grows to the right unless that runs into another zone's box, then to the
  // left, so it never reaches into a neighbour (when both sides are taken, separate() moves the neighbour's members).
  boxes(placed, nodeZone, seedZones, labelFit = true) {
    const order = [...this.ids].sort((a, b) => this.chain(b).length - this.chain(a).length || (a < b ? -1 : 1));
    const build = (labelFit, base) => {
      const out = new Map();
      const free = (id, r) => {
        for (const [zid, b] of base) if (!this.related(zid, id) && !(out.has(zid) && zid !== id) && overlaps(r, b)) return false;
        for (const [zid, b] of out) if (zid !== id && !this.related(zid, id) && overlaps(r, b)) return false;
        return true;
      };
      for (const id of order) {
        const parts = [];
        for (const [nid, r] of placed) if (nodeZone.get(nid) === id) parts.push(r);
        for (const [cid, r] of out) if (this.parent.get(cid) === id) parts.push(r);
        const seed = seedRect(seedZones[id]);
        if (parts.length === 0) {
          if (seed) out.set(id, seed);
          continue;
        }
        const grown = growZone(union(parts));
        const minW = labelFit ? this.minW.get(id) ?? 0 : 0;
        let need = grown;
        if (minW > grown.w) {
          const right = { ...grown, w: minW };
          const left = { ...grown, x: grown.x + grown.w - minW, w: minW };
          need = free(id, right) || !free(id, left) ? right : left;
        }
        out.set(id, seed && contains(seed, need) ? seed : need);
      }
      return out;
    };
    return build(labelFit, build(false, new Map()));
  }
  // the first pair of unrelated zone boxes that overlap in `boxes` but not in `ref`, or null
  clash(boxes, ref) {
    const ids = [...boxes.keys()].sort();
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        if (this.related(ids[i], ids[j]) || !overlaps(boxes.get(ids[i]), boxes.get(ids[j]))) continue;
        if (!(ref.has(ids[i]) && ref.has(ids[j]) && overlaps(ref.get(ids[i]), ref.get(ids[j])))) return [ids[i], ids[j]];
      }
    }
    return null;
  }
  // BUG-95-7q7: zone boxes widened to a label can still meet a neighbour on both sides; move the members of the zone on the right
  // (or of the left one when the right one holds a pin) clear of it, then rebuild the boxes. Only an overlap the label widening
  // caused is resolved (boxes that overlap without it are the user's doing and stay as they are). Bounded; pins never move.
  separate(placed, nodeZone, seedZones, pinned) {
    let seeds = seedZones;
    let boxes = this.boxes(placed, nodeZone, seeds);
    for (let guard = 0; guard < 4 * this.ids.length + 4; guard++) {
      const pair = this.clash(boxes, this.boxes(placed, nodeZone, seeds, false));
      if (!pair) break;
      const [a, b] = boxes.get(pair[0]).x <= boxes.get(pair[1]).x ? pair : [pair[1], pair[0]]; // a is the left one
      const holds = (z) => [...placed.keys()].filter((nid) => this.chain(nodeZone.get(nid)).includes(z));
      const pins = (z) => holds(z).some((nid) => pinned.has(nid));
      const [mover, dir] = !pins(b) ? [b, 1] : !pins(a) ? [a, -1] : [null, 0];
      if (!mover) break;
      const ra = boxes.get(a), rb = boxes.get(b);
      const dx = dir > 0 ? ra.x + ra.w + GRID - rb.x : rb.x - GRID - (ra.x + ra.w);
      seeds = { ...seeds }; // the seed boxes of the zones that moved no longer fit; the others stay
      for (const nid of holds(mover)) {
        const r = placed.get(nid);
        placed.set(nid, { ...r, x: r.x + dir * dx });
        for (const z of this.chain(nodeZone.get(nid))) delete seeds[z];
      }
      boxes = this.boxes(placed, nodeZone, seeds);
    }
    return boxes;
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

// BF9-R1: a cheap estimate of the area a zone's box takes in a compact layout, so the fresh ELK run behind the BUG-78 check is made
// only when a seeded zone box is clearly bigger than it. Every member node (its own and its descendant zones') is inflated by the
// node spacing ELK keeps around it, and every zone in the subtree adds its padding ring (corners plus the strips along the content's
// side); a zone is never smaller than its label wide and one padding high. Measured on the self map and on the golden fixture
// (graph and every view), a seeded zone box is at most 2.6 times this estimate when nothing is wrong, so the check fires from
// SPARSE_ESTIMATE_SLACK x SPARSE_RATIO (3) times it: a box 16 times a compact one (BUG-78) is far above that, and a box between 2 and 3
// times a fresh layout is left as it is - the one place a seeded layout no longer matches an always-fresh comparison.
const SPARSE_ESTIMATE_SLACK = 1.5;
const NODE_SPACING = 32; // elk.spacing.nodeNode in ELK_ROOT
function zoneAreaEstimate(sizes, zones, nodeZone) {
  const px = ZONE_PAD.left + ZONE_PAD.right;
  const py = ZONE_PAD.top + ZONE_PAD.bottom;
  const acc = new Map(zones.ids.map((id) => [id, { s: 0 }]));
  for (const [nid, size] of sizes.nodes) {
    for (const id of zones.chain(nodeZone.get(nid))) {
      const a = acc.get(id);
      if (a) a.s += (size.w + NODE_SPACING) * (size.h + NODE_SPACING);
    }
  }
  const subtree = new Map(zones.ids.map((id) => [id, 0]));
  for (const id of zones.ids) for (const up of zones.chain(id)) if (subtree.has(up)) subtree.set(up, subtree.get(up) + 1);
  const est = new Map();
  for (const [id, a] of acc) {
    const ring = subtree.get(id) * (px * py + (px + py) * Math.sqrt(a.s));
    est.set(id, Math.max(a.s + ring, (zones.minW.get(id) ?? 0) * py));
  }
  return est;
}

async function layoutGraph(model, seed, stats) {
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
    // one seeded pass: kept nodes stay, pinned nodes stay exactly, new or resized nodes are parked (near `preferOf`, when given)
    const seededPass = (sn, sz, se, preferOf) => {
      const placed = new Map();
      const pending = [];
      for (const n of nodes) {
        const s = seedRect(sn[n.id]);
        const size = sizes.nodes.get(n.id);
        if (s && pinned.has(n.id)) placed.set(n.id, { x: s.x, y: s.y, w: size.w, h: size.h });
        else if (s && s.w === size.w && s.h === size.h) placed.set(n.id, s);
        else pending.push({ n, size, prefer: s ? centre(s) : preferOf?.(n.id) ?? null });
      }
      const ctx = { zones, placed, nodeZone, seedZones: sz };
      for (const { n, size, prefer } of pending) placed.set(n.id, parkNode(n.id, size, prefer, ctx));
      const zr = zones.separate(placed, nodeZone, sz, pinned);
      // zones without members and without a seed box: a small box below the drawing
      for (const id of zones.ids) {
        if (zr.has(id)) continue;
        const all = union([...placed.values(), ...zr.values()].concat([{ x: 0, y: 0, w: 1, h: 1 }]));
        zr.set(id, { x: all.x, y: all.y + all.h + 2 * GRID, w: Math.max(200, zones.minW.get(id) ?? 0), h: 80 });
      }
      const rt = new Map();
      for (const e of model.edges ?? []) {
        const a = placed.get(e.from);
        const b = placed.get(e.to);
        const prev = se[e.id]?.sections;
        const keep = Array.isArray(prev) && prev.length > 0 && isObj(prev[0]?.startPoint) && isObj(prev.at(-1)?.endPoint) &&
          onBorder(prev[0].startPoint, a) && onBorder(prev.at(-1).endPoint, b);
        rt.set(e.id, keep ? prev : routeBetween(a, b));
      }
      return { nodeRects: placed, zoneRects: zr, routes: rt };
    };
    ({ nodeRects, zoneRects, routes } = seededPass(seed.nodes, seed.zones, seed.edges, null));

    // BUG-78: a zone far larger than a fresh layout of the view needs is mostly empty; lay the view out compactly again. A zone that
    // holds a pinned node (or contains one) is the user's doing and is left out of the comparison.
    // BF9-R1: the fresh ELK run is the costly part, so it only runs when some zone box is clearly bigger than a compact layout of
    // its members needs (zoneAreaEstimate); a compact seeded layout skips it.
    const pinnedZones = new Set([...pinned].flatMap((id) => zones.chain(nodeZone.get(id))));
    const estimate = zoneAreaEstimate(sizes, zones, nodeZone);
    const maybeSparse = zones.ids.some((id) => {
      const r = zoneRects.get(id);
      return r && !pinnedZones.has(id) && r.w * r.h > SPARSE_RATIO * SPARSE_ESTIMATE_SLACK * estimate.get(id);
    });
    let fresh = null;
    if (maybeSparse) {
      fresh = await elkGraphLayout(model, sizes);
      if (stats) stats.freshElkRuns = (stats.freshElkRuns ?? 0) + 1;
    }
    const sparse = fresh !== null && zones.ids.some((id) => {
      const f = fresh.abs.get(`z:${id}`);
      const r = zoneRects.get(id);
      return f && r && !pinnedZones.has(id) && r.w * r.h > SPARSE_RATIO * f.w * f.h;
    });
    if (sparse) {
      if (pinned.size === 0) {
        nodeRects = new Map(nodes.map((n) => [n.id, fresh.abs.get(`n:${n.id}`)]));
        zoneRects = new Map((model.zones ?? []).map((z) => [z.id, fresh.abs.get(`z:${z.id}`)]));
        routes = new Map((model.edges ?? []).map((e) => [e.id, fresh.routes.get(`e:${e.id}`) ?? []]));
      } else {
        // only the pins are seeded; every other node is parked at the place a fresh layout gave it
        const onlyPins = Object.fromEntries([...pinned].map((id) => [id, seed.nodes[id]]));
        ({ nodeRects, zoneRects, routes } = seededPass(onlyPins, {}, {}, (id) => centre(fresh.abs.get(`n:${id}`))));
      }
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

// a view is laid out like the graph, over the view's projection, seeded from its previous entry (BF8-R1)
const layoutView = (sub, prev, stats) => layoutGraph(sub, {
  nodes: isObj(prev?.nodes) ? prev.nodes : {}, zones: isObj(prev?.zones) ? prev.zones : {}, edges: isObj(prev?.edges) ? prev.edges : {},
}, stats);

async function layoutViews(drawn, seeds = {}, stats) {
  const views = (Array.isArray(drawn.views) ? drawn.views : []).filter((v) => isObj(v) && typeof v.id === 'string');
  const out = {};
  // views that project to the same zones, nodes and edges (a system, a deployment and a trust view over the same zones) have the
  // same group states: they are laid out once (the routing of BUG-67-v3w is the costly part) and copied
  const groupsOf = new Map();
  for (const v of [...views].sort(byId)) {
    const sub = viewProjection(drawn, v);
    out[v.id] = await layoutView(sub, seeds[v.id], stats);
    const key = JSON.stringify([sub.zones.map((z) => [z.id, z.label, z.parent]), sub.nodes.map((n) => [n.id, n.zone, n.title, n.sub, n.paths]), sub.edges.map((e) => [e.from, e.to, e.type])]);
    if (!groupsOf.has(key)) groupsOf.set(key, await layoutGroups(sub));
    const groups = groupsOf.get(key);
    if (groups) out[v.id].groups = structuredClone(groups);
  }
  return out;
}

// ---------------------------------------------------------------------------
// grouped views (BUG-61-v3w)
//
// A view with many nodes and many edges (more than GROUP_NODES_MIN nodes and more than GROUP_EDGES_MIN edges - the
// viewer's EDGE_DENSE_MIN) is drawn grouped: one box per group, inside its zone, the edges between two groups drawn as
// one line per relation type with a count. The group key is the common folder of a node's paths at one depth for the
// whole view, refined per zone to the shortest prefix that separates its components (folderGroups below), falling back to the node's zone, then to no grouping. A view with fewer nodes keeps
// BUG-52's zone aggregation only: 30-40 boxes still read; the trouble is a canvas of 70+.
//
// The per-view entry then carries `groups`:
//   { rule: "folder"|"zone", depth?, list: [{id, label, zone, nodes}], of: {nodeId: groupId},
//     collapsed: {nodes, zones, edges}, open: {groupId: {nodes, zones, edges}} }
// collapsed places every group box (keyed by group id) and every ungrouped node; open[g] is the same view with group g
// open - its frame (keyed by g) holding its members - and every other group still a box. One group is open at a time,
// so the viewer reads every state it can show from the file and never runs ELK. Edge routes in a group state are keyed
// "<from>><to>" by the drawn ends (a group id, or a node id for a node that is shown), one route per ordered pair; a route whose
// lines carry a count badge also holds badges: {relationType: {x, y}}, the badge centre of the line of that type (BUG-69-v3w).
//
// BUG-66-v3w: a group state is not laid out by ELK layered. On a real frontend (15 groups, 74 lines) layered placement spread the
// boxes over a 2832px canvas and its orthogonal routes ran as long parallel buses across the figure. A group state is packed
// instead (packGroupState below): every container (the root, a zone, the open group's frame) puts its children in balanced
// rows no wider than PACK_W, the sources of the container's lines first (net out-degree, then id; since BUG-69-v3w a container of
// boxes is placed by relation weight instead, below), so the grouped overview
// fits a ~1568px panel at or above the legibility floor. Its lines are direct: one curve per ordered pair from the side of one
// box to the side of the other, written as a section whose single bend point is the curve's midpoint; the bow (to the left of
// the line's direction, so the two directions of a pair never overlap) is the smallest that keeps the line off every other box.
//
// BUG-67-v3w: on the real map, lines into the hub groups (shared, core) still bunched, and a line no side or bow kept clear took the
// route crossing the fewest boxes - over unrelated ones. The choice made: placement stays (rows in flow order) and the routing
// guarantees the clearance. A direct curve is taken only when the drawn curve itself keeps off every other box and zone label and
// never runs through its own two boxes; any other line is routed around (routeDetour): out of its box square to a side, through
// the channels between the rows and columns of boxes, into the other box square to a side, its stretches set apart in lanes
// where detours share a channel (laneDetours). Every line meets its box at a port of its own along the side (fan-in), a pair
// with several relation types reserving room for the viewer to set its lines apart. A detour is a section with two or more bend
// points; the viewer draws it as a rounded polyline.
//
// BUG-69-v3w: with the boxes in flow order the hub groups (the sinks of most lines) landed in the bottom row of their zone, so their
// lines took long detours around it and the count badges near them overlapped. A container of boxes (a zone holding no zone, the
// open group's frame) now places its boxes by relation weight (weightedRows): the rows keep the balanced packing's count per row,
// the heaviest box takes the middle of the grid, each next one (by weight) the free place nearest the boxes it is joined to, then
// pairwise swaps shorten the weighted distances; the rows are drawn centred. The root and a zone holding zones keep flow order,
// so the zones still read top down along their lines. The routing above is unchanged, so no line crosses a box. Each count badge
// gets its point from the layout (route.badges, placeBadges) clear of every other badge of the state.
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

// BUG-73-ng0: a folder group never holds more than this many nodes when its folder splits one level deeper into two real groups
export const GROUP_SIZE_MAX = 16;

// BUG-73-ng0: the group key of each pathed node, refined per zone from the view-wide depth `level` (in segments) to the shortest
// prefix that separates the zone's components:
// - a key holding every pathed node of its zone (it says no more than the zone does), or more than GROUP_SIZE_MAX nodes, is
//   split at the first deeper level where its members' folders differ (so a prefix they all share is skipped); the split
//   is taken when it gives two or more keys of two or more nodes, and its parts are refined in turn;
// - a node whose folder is the split key itself keeps that key, and a key that is the ancestor of another key in the same
//   zone is no group: its nodes are drawn as themselves, so no box is labelled by a prefix its neighbours share.
// Returns Map(nodeId -> key, or null for a node drawn as itself). Deterministic: the members are visited in id order.
function refineKeys(pathed, segs, level) {
  const keyOf = (n, l) => segs.get(n.id).slice(0, l).join('/');
  const out = new Map();
  const bucket = (members, l) => {
    const by = new Map();
    for (const n of members) { const k = keyOf(n, l); if (!by.has(k)) by.set(k, []); by.get(k).push(n); }
    return by;
  };
  const refine = (members, l, zoneSize) => {
    const deepest = Math.max(...members.map((n) => segs.get(n.id).length));
    if (members.length >= 2 && (members.length === zoneSize || members.length > GROUP_SIZE_MAX)) {
      for (let d = l + 1; d <= deepest; d++) {
        const parts = bucket(members, d);
        if (parts.size < 2) continue;
        if ([...parts.values()].filter((p) => p.length >= 2).length < 2) break;
        for (const p of parts.values()) refine(p, d, zoneSize);
        return;
      }
    }
    for (const n of members) out.set(n.id, keyOf(n, l));
  };
  const zones = new Map();
  for (const n of pathed) { if (!zones.has(n.zone)) zones.set(n.zone, []); zones.get(n.zone).push(n); }
  for (const members of zones.values()) {
    for (const part of bucket(members, level).values()) refine(part, level, members.length);
    const keys = new Set(members.map((n) => out.get(n.id)));
    for (const n of members) {
      const k = out.get(n.id);
      if ([...keys].some((o) => o !== k && o.startsWith(`${k}/`))) out.set(n.id, null);
    }
    gatherSingles(members, out);
  }
  return out;
}

// P20-R3: a key holding one node would be drawn as a box of its own, so a zone of many single-node folders (src/<x> for
// twenty values of x) stayed a field of boxes. The single-node keys that share a parent folder are gathered into one group keyed
// by that parent path (the label), when the parent holds two or more of them; a parent holding more than GROUP_SIZE_MAX of them
// is cut into balanced chunks in id order, labelled "<parent> (i of n)". A top-level key has no parent folder and stays as it is.
// The parent key is free to take: a key that is the ancestor of another key was set to null above, so no group carries it.
function gatherSingles(members, out) {
  const count = new Map();
  for (const n of members) { const k = out.get(n.id); if (k) count.set(k, (count.get(k) || 0) + 1); }
  const byParent = new Map();
  for (const n of members) { // members are in id order: the chunks below are deterministic
    const k = out.get(n.id);
    if (!k || count.get(k) !== 1 || !k.includes('/')) continue;
    const parent = k.slice(0, k.lastIndexOf('/'));
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(n);
  }
  for (const [parent, singles] of byParent) {
    if (singles.length < 2) continue;
    const chunks = Math.ceil(singles.length / GROUP_SIZE_MAX);
    const per = Math.ceil(singles.length / chunks);
    singles.forEach((n, i) => {
      const c = Math.floor(i / per);
      out.set(n.id, chunks === 1 ? parent : `${parent} (${c + 1} of ${chunks})`);
    });
  }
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
 * Group a view's nodes ({id, zone, paths}) by folder (BUG-61-v3w). The rule, documented:
 * - a node's folder is the common directory of its paths (globs and a file name dropped); the root is the folder every
 *   pathed node shares (e.g. `src`);
 * - depth d keys each node by the first d folders below the root (a node whose folder is shallower keeps its own
 *   folder); a group never spans two zones, so the key is (zone, folder);
 * - the depth taken is the shallowest one that gives GROUP_TARGET[0] or more keys, one level less when that gives
 *   more than GROUP_TARGET[1] (and the level above still splits the view); when no depth reaches the minimum, the one
 *   with the most keys;
 * - BUG-73-ng0: each zone's keys are then refined to the shortest prefix that separates its components (refineKeys): a key
 *   holding the whole zone or more than GROUP_SIZE_MAX nodes is split where its members' folders first differ, and a key
 *   that is the ancestor of another key in its zone is no group, so labels are unique and none is a prefix all share;
 * - P20-R3: the single-node keys that share a parent folder are gathered into one group labelled with that parent path (chunks
 *   of at most GROUP_SIZE_MAX, labelled "<parent> (i of n)"); a key holding one node with no sibling to join is no group: that
 *   node is drawn as itself, and so is a node without paths;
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
      const key = refineKeys(pathed, segs, root.length + pick);
      const g = groupsBy(all, (n) => key.get(n.id) ?? null, 'folder', pick);
      if (g.list.length >= 2) return g;
    }
  }
  const byZone = groupsBy(all, (n) => (typeof n.zone === 'string' ? n.zone : null), 'zone');
  if (byZone.list.length >= 2) return byZone;
  return { rule: 'node', list: [], of: {} };
}

export const FRAME_PAD = { top: 40, left: 14, right: 14, bottom: 14 };
const groupBoxSize = (g) => nodeSize({ title: g.label, sub: [`${g.nodes.length} nodes`] });

// BUG-66-v3w: the packing of a group state (see the note above GROUP_NODES_MIN).
// PACK_W is the widest a row may be: the 1568px panel less the drawing's margins (16px a side) and the trust enclosures
// (14px a side) and some slack for the bows of the lines. The gaps leave room for the lines between rows, and between zones
// for the trust enclosures too.
export const PACK_W = 1460;
const PACK_GAP = { x: 28, y: 60 };
const PACK_ZONE_GAP = { x: 44, y: 56 };
export const LABEL_CHAR = 8.2; // a zone or frame label's width per character (11px capitals with letter spacing draw at 7.0-8.1), so a container is never narrower than its label
const BOWS = [0, 24, 48, 80, 120]; // the bows a direct line tries, smallest first
const PORT_STEP = 14; // the lines on one side of a box meet it this far apart where the side allows (BUG-67-v3w) ...
const PORT_MIN = 5; // ... and never closer than this
const PAIR_GAP = 18; // BUG-74-ng0: how far apart the two directions of a pair run when both are direct lines (a count badge is 17px tall)

// Balanced rows, in the items' order: as many rows as greedy filling to maxW needs, then as even a count per row as the width
// allows (12 boxes that fill 5 + 5 + 2 become 4 + 4 + 4). `most` (BUG-77-ng0) caps the boxes a row holds.
function rowsOf(items, maxW, gap, most = Infinity) {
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
  const rows = fill(most);
  const even = rows.length > 1 ? fill(Math.min(most, Math.ceil(items.length / rows.length))) : rows;
  return even.length === rows.length ? even : rows;
}
const rowWidth = (row, gap) => row.reduce((s, it) => s + it.w, 0) + gap.x * (row.length - 1);
// BUG-77-ng0: the keys of the gaps `wide` widens - the room to the right of a box in its row, the room under a row (named by its first
// box) and a side of the padding of a zone or of the open frame - and of the cap on the boxes a row of a container holds
const gapKey = {
  x: (a) => `x:${a.id}`,
  y: (row) => `y:${row[0].id}`,
  pad: (c, side) => `p:${c.id}:${side}`,
  most: (c) => `n:${c.id}`,
};
// Sets each item's x and y (top-aligned in its row; each row centred in the widest when `centre`); returns the size, and the most
// px a row's gaps were held back by its width (`held`). `wide` (BUG-77-ng0, optional) is the extra width of single gaps, by gapKey: a gap
// sized to the lines its channel carries. The gaps of a row grow only as far as `maxW` leaves room (shared out in proportion), so
// the drawing keeps the width the viewer fits; the rows grow apart up to WIDEN_MAX each.
function setRows(rows, gap, centre = false, wide = null, maxW = Infinity) {
  let held = 0;
  const ex = rows.map((row) => {
    const want = row.map((it, j) => (wide && j < row.length - 1 ? wide.get(gapKey.x(it)) ?? 0 : 0)), E = want.reduce((s, x) => s + x, 0);
    const fit = E > 0 ? Math.min(1, Math.max(0, maxW - rowWidth(row, gap)) / E) : 1;
    held = Math.max(held, E * (1 - fit));
    return want.map((x) => x * fit);
  });
  const ey = (r) => (wide && r < rows.length - 1 ? wide.get(gapKey.y(rows[r])) ?? 0 : 0);
  const width = (r) => rowWidth(rows[r], gap) + ex[r].reduce((s, x) => s + x, 0);
  const W = Math.max(0, ...rows.map((_, r) => width(r)));
  let y = 0;
  rows.forEach((row, r) => {
    let x = centre ? (W - width(r)) / 2 : 0;
    row.forEach((it, j) => { it.x = x; it.y = y; x += it.w + gap.x + ex[r][j]; });
    y += Math.max(...row.map((it) => it.h)) + gap.y + ey(r);
  });
  return { w: W, h: rows.length ? y - gap.y : 0, held };
}
// BUG-77-ng0: how many times a group state is packed and routed again with its gaps widened to their channels' lanes, and the most a
// single gap grows (ten lanes and their margin)
export const WIDEN_PASSES = 3;
// BUG-112-ng0: the most passes beyond WIDEN_PASSES a state takes while its chosen drawing still holds a crowding (a badge over another
// line, a pair of lines on one track) and its last pass still lacks lanes; a state with none takes none
export const WIDEN_EXTRA = 2;
const WIDEN_MAX = 132;
// P20-R7: the most the gaps between rows (and the top and bottom padding) of a state grow in all, as a share of the height of its
// first packing, so the widening cannot make an open group a multiple of its overview in height (a real map's open states grew to
// about 1.9x, past what the viewer fits on a screen). The gaps beside boxes in a row are held by the width instead (`maxW`).
export const WIDEN_GROWTH = 0.35;
// BUG-82-ng0: the caps a cap tighter than WIDEN_GROWTH also tries (the rungs between it and WIDEN_GROWTH), so a tighter cap is never taller
const GROWTH_STEPS = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35];
// BUG-131-ng0: the rungs a cap runs, by construction: the cap is snapped down onto the ladder [0, ...GROWTH_STEPS] (a cap above
// WIDEN_GROWTH is the shipped cap, the loosest there is) and runs that rung and every rung above it. A tighter cap snaps to a rung at or
// below the looser one's, so its rungs always include every rung the looser cap runs, for any cap value, and the lowest of a superset is
// never the taller.
export function growthRungs(growth) {
  const ladder = [0, ...GROWTH_STEPS];
  const cap = Number.isFinite(growth) ? growth : WIDEN_GROWTH;
  let from = 0;
  ladder.forEach((r, i) => { if (r <= cap + 1e-9) from = i; });
  return ladder.slice(from);
}
const isRowGap = (key) => key.startsWith('y:') || key.endsWith(':top') || key.endsWith(':bottom');

// BUG-69-v3w: the placement of the boxes of a container that holds no zone (a zone's group boxes and nodes, the open group's frame and
// members). The rows keep the count per row of the balanced packing; which box takes which place is decided by relation weight, so
// a hub's lines are short:
//   1. weight: a child's relations (the view's edges with one end inside it and the other outside it); between two children,
//      the edges joining them, either direction.
//   2. the places, centre out: by distance from the middle of the grid in grid units (rows and places in a row count alike,
//      the rows centred), nearer the middle row first, then top to bottom, left to right.
//   3. the children by weight, heaviest first (then id), each on the free place with the least pull - the sum over the children
//      already placed of the edges joining them times the distance between the two places - ties to the place nearer the middle.
//      The heaviest child takes the middle; a child joined to nothing placed yet takes the next place out.
//   4. swaps: two children trade places while that shortens the weighted sum of distances between joined children (each pair
//      in order, a bounded number of passes).
// A row the new order makes wider than the container allows is re-split greedily. The rows are drawn centred. Deterministic: every
// tie falls to the order of the places or of the ids.
const SWAP_PASSES = 4;
function weightedRows(children, base, maxW, gap, joins, weight, most = Infinity) {
  const rows = rowsOf(base, maxW, gap, most);
  if (children.length < 3) return { rows, centre: false };
  const slots = [], R = rows.length;
  rows.forEach((row, r) => row.forEach((it, j) => slots.push({ r, gx: j - (row.length - 1) / 2, gy: r - (R - 1) / 2 })));
  const ring = (s) => Math.hypot(s.gx, s.gy);
  const out = slots.map((s, i) => i).sort((a, b) => ring(slots[a]) - ring(slots[b]) || Math.abs(slots[a].gy) - Math.abs(slots[b].gy) || slots[a].r - slots[b].r || slots[a].gx - slots[b].gx);
  const dist = (a, b) => Math.hypot(slots[a].gx - slots[b].gx, slots[a].gy - slots[b].gy);
  const kids = [...children].sort((a, b) => weight(b) - weight(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const at = new Map(), taken = new Set();
  for (const k of kids) {
    let best = -1, bestCost = Infinity;
    for (const s of out) {
      if (taken.has(s)) continue;
      let cost = 0;
      for (const [o, s2] of at) cost += joins(k, o) * dist(s, s2);
      if (cost < bestCost - 1e-9) { best = s; bestCost = cost; }
    }
    at.set(k, best); taken.add(best);
  }
  const pull = (k, s) => { let c = 0; for (const [o, s2] of at) if (o !== k) c += joins(k, o) * dist(s, s2); return c; };
  for (let pass = 0; pass < SWAP_PASSES; pass++) {
    let moved = false;
    for (let i = 0; i < kids.length; i++) for (let j = i + 1; j < kids.length; j++) {
      const a = kids[i], b = kids[j], sa = at.get(a), sb = at.get(b);
      const before = pull(a, sa) + pull(b, sb);
      at.set(a, sb); at.set(b, sa);
      const after = pull(a, sb) + pull(b, sa);
      if (after < before - 1e-6) moved = true; else { at.set(a, sa); at.set(b, sb); }
    }
    if (!moved) break;
  }
  const bySlot = new Map([...at].map(([k, s]) => [s, k]));
  let i = 0;
  const placed = rows.map((row) => row.map(() => bySlot.get(i++)));
  return { rows: placed.every((row) => rowWidth(row, gap) <= maxW + EPS) ? placed : rowsOf(placed.flat(), maxW, gap, most), centre: true };
}

// the ends of a direct line on the sides of its boxes: by default the facing sides, or both on the top or both on the bottom
// sides. Two boxes apart on both axes face each other across the wider of the two gaps (BUG-74-ng0: a box in the next zone down and
// a little to the side was joined from its left or right side, so every line to the zone below left the box on one short side,
// their ports a few pixels apart and the lines on top of each other); apart on one axis only, across that one.
const sidesOf = (a, b, how) => {
  if (how === 'top') return ['t', 't'];
  if (how === 'bottom') return ['b', 'b'];
  const gx = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w)), gy = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h));
  if (gx >= 0 && !(gy > gx)) return a.x + a.w <= b.x ? ['r', 'l'] : ['l', 'r'];
  return b.y + b.h / 2 > a.y + a.h / 2 ? ['b', 't'] : ['t', 'b'];
};
// a point on a side of box r, `t` (-0.5..0.5) along it from its middle
const sidePoint = (r, side, t = 0) => (side === 'l' ? { x: r.x, y: r.y + r.h * (0.5 + t) } : side === 'r' ? { x: r.x + r.w, y: r.y + r.h * (0.5 + t) }
  : side === 't' ? { x: r.x + r.w * (0.5 + t), y: r.y } : { x: r.x + r.w * (0.5 + t), y: r.y + r.h });
const bowSense = (how) => (how === 'top' ? -1 : how === 'bottom' ? 1 : 0);
// whether segment p-q enters rectangle r grown by g on every side (g < 0 shrinks it): Liang-Barsky clipping, touching a side is
// not entering it
function segEnters(p, q, r, g) {
  const x0 = r.x - g, y0 = r.y - g, x1 = r.x + r.w + g, y1 = r.y + r.h + g;
  if (x1 <= x0 || y1 <= y0) return false;
  const dx = q.x - p.x, dy = q.y - p.y;
  let t0 = 0, t1 = 1;
  for (const [pp, qq] of [[-dx, p.x - x0], [dx, x1 - p.x], [-dy, p.y - y0], [dy, y1 - p.y]]) {
    if (pp === 0) { if (qq <= 0) return false; continue; }
    const t = qq / pp;
    if (pp < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return t1 - t0 > 1e-9;
}
// (P20-R6: `bb`, the bounding box of pts when the caller has it, turns away a rectangle the whole polyline lies to one side of,
// which the test of each segment would turn away too)
function polyEnters(pts, r, g, bb = null) {
  const x0 = r.x - g, y0 = r.y - g, x1 = r.x + r.w + g, y1 = r.y + r.h + g;
  if (bb && (bb.x1 <= x0 || bb.x0 >= x1 || bb.y1 <= y0 || bb.y0 >= y1)) return false;
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i - 1], q = pts[i];
    if ((p.x <= x0 && q.x <= x0) || (p.x >= x1 && q.x >= x1) || (p.y <= y0 && q.y <= y0) || (p.y >= y1 && q.y >= y1)) continue;
    if (segEnters(p, q, r, g)) return true;
  }
  return false;
}
// polyEnters([p, q], r, 0) without the list (BUG-81-ng0: routeDetour asks it of every step against every zone label)
const segCrosses = (p, q, r) => !((p.x <= r.x && q.x <= r.x) || (p.x >= r.x + r.w && q.x >= r.x + r.w) || (p.y <= r.y && q.y <= r.y) ||
  (p.y >= r.y + r.h && q.y >= r.y + r.h)) && segEnters(p, q, r, 0);
// the drawn points of a direct line from p to q: straight, or the quadratic whose midpoint is m (the viewer's curveGeom), in
// CURVE_STEPS chords - close enough to the curve that a margin of LINE_CLEAR keeps the curve itself off a box
const CURVE_STEPS = 40;
function curvePoints(p, q, m) {
  if (!m) return [p, q];
  const c = { x: 2 * m.x - (p.x + q.x) / 2, y: 2 * m.y - (p.y + q.y) / 2 };
  const pts = [];
  for (let i = 0; i <= CURVE_STEPS; i++) {
    const t = i / CURVE_STEPS, u = 1 - t;
    pts.push({ x: u * u * p.x + 2 * u * t * c.x + t * t * q.x, y: u * u * p.y + 2 * u * t * c.y + t * t * q.y });
  }
  return pts;
}
// How many of the boxes a line's points must keep off it enters: every other box and zone label (grown by LINE_CLEAR), and its own
// two boxes (shrunk by OWN_INSET: it leaves and enters them on a side, never runs through them). P20-R8: OWN_INSET is 0.5, not 1.5:
// a line that arrives at a shallow angle cut 0.7px into the corner of its own box under the old inset, more than the 1px clearance
// the checks hold lines to leaves room for. The CURVE_STEPS chords lie at most 0.08px off the drawn curve (bow 120 at most), and the
// drawn points are rounded to 0.01, so the exact curve goes no deeper than OWN_INSET + 0.1 into either box.
const LINE_CLEAR = 3;
const OWN_INSET = 0.5;
// keep.grow is LINE_CLEAR, plus room for the viewer to set the lines of a pair's several relation types PEER_GAP apart
export const PEER_GAP = 9; // the viewer's PEER_GAP
const hitsOf = (pts, keep) => {
  const bb = bboxOf(pts);
  return keep.others.filter((r) => polyEnters(pts, r, keep.grow, bb)).length + keep.own.filter((r) => polyEnters(pts, r, -OWN_INSET, bb)).length;
};
// Which sides a direct line from box a to box b joins: the facing sides when the line (straight, or bowed by one of BOWS) clears
// every box there, else the two top sides or the two bottom sides (two boxes in one row, a third between them); `hits` is the
// fewest boxes any of them enters (0: a direct line is clear, else the line takes a detour, routeDetour).
function lineSides(a, b, keep) {
  let best = null;
  for (const how of ['facing', 'top', 'bottom']) {
    const s = sidesOf(a, b, how);
    const c = bowLine(sidePoint(a, s[0]), sidePoint(b, s[1]), keep, bowSense(how));
    if (!best || c.hits < best.hits) best = { how, s, hits: c.hits };
    if (!best.hits) break;
  }
  return best;
}
// BUG-74-ng0: two lines on one track. TRACK_GAP is the least distance two lines running the same way (or the opposite way, within
// about 15 degrees) keep, and TRACK_SHARE the longest stretch two lines may run closer than that before they count as sharing
// one track (a crossing, however shallow, is not a shared stretch). runAlong(a, b) is the length of polyline a that runs along
// polyline b: for each pair of near-parallel stretches closer than TRACK_GAP, the length over which their projections overlap.
const TRACK_GAP = 4;
const TRACK_SHARE = 10;
const TRACK_COS = 0.966;
function bboxOf(pts) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  return { x0, y0, x1, y1 };
}
const bboxNear = (a, b, g) => a.x0 <= b.x1 + g && b.x0 <= a.x1 + g && a.y0 <= b.y1 + g && b.y0 <= a.y1 + g;
// (P20-R6: `ba` and `bb`, the bounding boxes of a and b when the caller has them)
function runAlong(a, b, ba = bboxOf(a), bb = bboxOf(b)) {
  if (!bboxNear(ba, bb, TRACK_GAP)) return 0;
  // (BUG-93-ng0: of a long list b (a curve), the stretches that come within TRACK_GAP of the box of a: no other can be near a stretch of a)
  let near = null;
  if (b.length > 4) {
    const gx0 = ba.x0 - TRACK_GAP, gx1 = ba.x1 + TRACK_GAP, gy0 = ba.y0 - TRACK_GAP, gy1 = ba.y1 + TRACK_GAP;
    near = [];
    for (let j = 1; j < b.length; j++) {
      const r = b[j - 1], s = b[j];
      if (Math.max(r.x, s.x) < gx0 || Math.min(r.x, s.x) > gx1 || Math.max(r.y, s.y) < gy0 || Math.min(r.y, s.y) > gy1) continue;
      near.push(j);
    }
    if (!near.length) return 0;
  }
  let len = 0;
  for (let i = 1; i < a.length; i++) {
    const p = a[i - 1], q = a[i], dx = q.x - p.x, dy = q.y - p.y, L = Math.hypot(dx, dy);
    if (L < 1e-9) continue;
    const ux = dx / L, uy = dy / L;
    const sx0 = Math.min(p.x, q.x) - TRACK_GAP, sx1 = Math.max(p.x, q.x) + TRACK_GAP, sy0 = Math.min(p.y, q.y) - TRACK_GAP, sy1 = Math.max(p.y, q.y) + TRACK_GAP;
    // (BUG-81-ng0: a stretch of a clear of the whole of b's box is clear of each of its stretches, as the test below would find one by one)
    if (bb.x1 < sx0 || bb.x0 > sx1 || bb.y1 < sy0 || bb.y0 > sy1) continue;
    let best = 0;
    for (let n = 0, J = near ? near.length : b.length - 1; n < J; n++) {
      const j = near ? near[n] : n + 1;
      const r = b[j - 1], s = b[j];
      if (Math.max(r.x, s.x) < sx0 || Math.min(r.x, s.x) > sx1 || Math.max(r.y, s.y) < sy0 || Math.min(r.y, s.y) > sy1) continue;
      const ex = s.x - r.x, ey = s.y - r.y, M = Math.hypot(ex, ey);
      if (M < 1e-9 || Math.abs(ux * ex + uy * ey) / M < TRACK_COS) continue;
      // the stretch of b in a's frame: along a (t) and across it (d, signed), linear from r to s; the part of it closer than
      // TRACK_GAP to a's line, and the overlap of that part with a along a
      let t0 = (r.x - p.x) * ux + (r.y - p.y) * uy, t1 = (s.x - p.x) * ux + (s.y - p.y) * uy;
      const d0 = (r.x - p.x) * uy - (r.y - p.y) * ux, d1 = (s.x - p.x) * uy - (s.y - p.y) * ux;
      if (Math.abs(d1 - d0) > 1e-9) {
        // clip [0, 1] along b to |d| < TRACK_GAP
        const ua = (-TRACK_GAP - d0) / (d1 - d0), ub = (TRACK_GAP - d0) / (d1 - d0);
        const lo = Math.max(0, Math.min(ua, ub)), hi = Math.min(1, Math.max(ua, ub));
        if (hi <= lo) continue;
        [t0, t1] = [t0 + (t1 - t0) * lo, t0 + (t1 - t0) * hi];
      } else if (Math.abs(d0) >= TRACK_GAP) continue;
      best = Math.max(best, Math.min(L, Math.max(t0, t1)) - Math.max(0, Math.min(t0, t1)));
    }
    len += best;
  }
  return len;
}
// how many of the lines `along` (point lists) polyline pts shares a track with (BUG-84-ng0: `share`, the longest stretch that is not
// a shared track, when a caller holds lines to less than TRACK_SHARE)
const tracksOf = (pts, along, share = TRACK_SHARE) => {
  if (!along) return 0;
  const bp = boxOfPts(pts);
  let n = 0;
  for (const o of along) {
    const bo = boxOfPts(o);
    if (bboxNear(bp, bo, TRACK_GAP) && (runAlong(pts, o, bp, bo) > share || runAlong(o, pts, bo, bp) > share)) n++;
  }
  return n;
};
// BUG-81-ng0: the bounding box of a drawn line's points, kept with the line: tracksOf and routeDetour's `avoid` test every line against
// every other, so a line's box was worked out again for each line it was set against. (A list of points is never changed once a
// line is drawn with it; the box is worked out again should its length differ)
const ptsBox = new WeakMap();
function boxOfPts(pts) {
  const known = ptsBox.get(pts);
  if (known && known.n === pts.length) return known.bb;
  const bb = bboxOf(pts);
  ptsBox.set(pts, { n: pts.length, bb });
  return bb;
}
// the bow of a line from p to q: to the left of its direction, or (up = -1 / down = 1) away from the top or bottom sides it joins;
// the smallest of BOWS that keeps the drawn curve clear of the boxes and off the track of every line in `along` (BUG-74-ng0), else
// the smallest clear of the boxes, else the one entering the fewest boxes. `hits` counts boxes only.
function bowLine(p, q, keep, up, along = null) {
  const dx = q.x - p.x, dy = q.y - p.y, L = Math.hypot(dx, dy) || 1;
  const flip = up && Math.sign(dx / L) !== Math.sign(up) && dx !== 0 ? -1 : 1;
  const n = { x: (-dy / L) * flip, y: (dx / L) * flip };
  const midOf = (bow) => (bow ? { x: (p.x + q.x) / 2 + n.x * bow, y: (p.y + q.y) / 2 + n.y * bow } : null);
  let best = 0, bestHits = Infinity, bestTracks = Infinity;
  for (const bow of BOWS) {
    if (bow * 2.5 > L) break; // a short line is not bowed further than its length allows
    const pts = curvePoints(p, q, midOf(bow)), k = hitsOf(pts, keep), t = k ? Infinity : tracksOf(pts, along);
    if (k < bestHits || (k === bestHits && t < bestTracks)) { best = bow; bestHits = k; bestTracks = t; }
    if (!k && !t) break;
  }
  return { p, q, hits: bestHits, tracks: bestTracks, mid: midOf(best) };
}

// BUG-67-v3w: the detour of a line no direct curve keeps clear. It leaves its box square to its side for DETOUR_STUB, runs through the
// channels between the boxes (the grid of the midlines between neighbouring box edges, which the packing leaves free: PACK_GAP and
// PACK_ZONE_GAP are wider than twice DETOUR_CLEAR) and enters the other box square to its side: the cheapest such orthogonal path,
// length plus DETOUR_BEND a bend, plus DETOUR_REUSE a stretch of channel an earlier detour of the state already runs along (so the
// detours spread over the channels instead of stacking in one), plus DETOUR_LABEL a zone label crossed. Deterministic: the grid is
// sorted, ties go to the lower state index. Written as one section with the two stub ends among its bend points, so a detour always
// has two or more (one bend point is a direct line's bow).
const DETOUR_CLEAR = 8;
const DETOUR_STUB = 12;
const DETOUR_BEND = 40;
const DETOUR_REUSE = 30;
// BUG-74-ng0: what a step costs more for each detour over the lanes its channel holds (laneRoom): a channel narrower than its lines
// need squeezed them together until they ran on one track
const DETOUR_FULL = 150;
const DETOUR_LABEL = 400;
const OUT = { l: { x: -1, y: 0 }, r: { x: 1, y: 0 }, t: { x: 0, y: -1 }, b: { x: 0, y: 1 } };
const DIRS = [{ x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: 1 }, { x: 0, y: -1 }];
const dirIndex = (v) => DIRS.findIndex((d) => d.x === v.x && d.y === v.y);
const stubOf = (p, side) => ({ x: p.x + OUT[side].x * DETOUR_STUB, y: p.y + OUT[side].y * DETOUR_STUB });
// starts: [{p, side}] on box a; goals: [{p, side}] on box b; boxes: every box (the two ends' own included); labels: zone labels;
// used: Map of channel stretches already taken; avoid (BUG-74-ng0, optional): the drawn points of lines a step costs DETOUR_TRACK a px
// more to run along (runAlong: a shared stretch costs as much as a path twenty times its length), so a late detour keeps off the
// tracks of the direct lines wherever another channel exists; work (BUG-81-ng0, optional): an object whose `searched` the states the
// search settled are added to. Returns {start, goal, pts} (pts from the start point to the goal point), or null.
const DETOUR_TRACK = 20;
// BUG-81-ng0: the grid lines the boxes give (the midlines between neighbouring box edges, and a line DETOUR_CLEAR * 3 past the outermost
// edges), worked out once for a list of boxes rather than once a routing: every line of a packing is routed among the same boxes.
// A routing adds the lines through its own stub ends (`withExtra`). Sorted, each value rounded to 0.01 and held once
const gridKept = new WeakMap();
function gridOf(boxes) {
  const known = gridKept.get(boxes);
  if (known && known.n === boxes.length) return known;
  const axis = (lo, hi) => {
    const edges = [...new Set(boxes.flatMap((r) => [lo(r), hi(r)]))].sort((u, v) => u - v);
    const vals = [edges[0] - DETOUR_CLEAR * 3, edges[edges.length - 1] + DETOUR_CLEAR * 3];
    for (let i = 1; i < edges.length; i++) vals.push((edges[i - 1] + edges[i]) / 2);
    return [...new Set(vals.map(r2))].sort((u, v) => u - v);
  };
  const grid = { n: boxes.length, xs: axis((r) => r.x, (r) => r.x + r.w), ys: axis((r) => r.y, (r) => r.y + r.h) };
  gridKept.set(boxes, grid);
  return grid;
}
// a search's step costs (-1: not worked out yet), costs so far (Infinity) and the states they came from (-1), for N states: one
// set of lists kept and reset for each search rather than three allocated a routing (routeDetour runs to its end before the next)
const kept = { n: 0, stepCost: null, dist: null, prev: null };
function searchBuffers(N) {
  if (kept.n < N) Object.assign(kept, { n: N, stepCost: new Float64Array(N), dist: new Float64Array(N), prev: new Int32Array(N) });
  kept.stepCost.fill(-1, 0, N); kept.dist.fill(Infinity, 0, N); kept.prev.fill(-1, 0, N);
  return kept;
}
// the index of the first value of the sorted list `a` above v (firstAbove) or at least v (firstAtLeast); a.length when none is
const firstAbove = (a, v) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] > v) hi = m; else lo = m + 1; } return lo; };
const firstAtLeast = (a, v) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] >= v) hi = m; else lo = m + 1; } return lo; };
// the sorted list `base` with the values of `extra` it does not hold yet (the list itself when it holds them all)
function withExtra(base, extra) {
  const add = [...new Set(extra)].filter((v) => { const i = firstAtLeast(base, v); return i === base.length || base[i] !== v; });
  return add.length ? [...base, ...add].sort((u, v) => u - v) : base;
}
// BUG-84-ng0: lanes (optional), {xs, ys}: grid lines a routing adds to the channels' midlines, so a line re-routed off the track of
// another can run beside it, a lane apart, where the midline of its channel is taken
function routeDetour(starts, goals, boxes, labels, used, avoid = null, work = null, lanes = null) {
  const ends = [...starts, ...goals].map((e) => ({ ...e, s: stubOf(e.p, e.side) }));
  const grid0 = gridOf(boxes);
  // BUG-81: an open frame's title is no box, so the grid has no column beside it: its two sides get one, DETOUR_CLEAR out
  const beside = labels.filter((r) => r.id.startsWith('f:')).flatMap((r) => [r2(r.x - DETOUR_CLEAR), r2(r.x + r.w + DETOUR_CLEAR)]);
  let xs = withExtra(grid0.xs, [...ends.map((e) => r2(e.s.x)), ...beside]), ys = withExtra(grid0.ys, ends.map((e) => r2(e.s.y)));
  if (lanes) { xs = withExtra(xs, lanes.xs); ys = withExtra(ys, lanes.ys); }
  // the rects a step's label cost tests: a zone label as it is, a frame title grown by LINE_CLEAR (BUG-81: kept off as keepOff has it)
  const labelRects = labels.map((r) => (r.id.startsWith('f:') ? { x: r.x - LINE_CLEAR, y: r.y - LINE_CLEAR, w: r.w + 2 * LINE_CLEAR, h: r.h + 2 * LINE_CLEAR } : r));
  const nx = xs.length, ny = ys.length, at = (i, j) => ({ x: xs[i], y: ys[j] });
  const node = (pt) => xs.indexOf(r2(pt.x)) * ny + ys.indexOf(r2(pt.y));
  const startNodes = new Map(), goalNodes = new Map();
  for (const e of ends.slice(0, starts.length)) startNodes.set(node(e.s), e);
  for (const e of ends.slice(starts.length)) goalNodes.set(node(e.s), e);
  // clear: the grid point keeps DETOUR_CLEAR off every box; free: it may be walked through (clear, or a stub end, which can sit
  // nearer another box than that)
  const clear = new Uint8Array(nx * ny).fill(1), free = new Uint8Array(nx * ny);
  for (const r of boxes) {
    // (BUG-81-ng0: the grid lines within DETOUR_CLEAR of the box found by bisection, not by a walk of every line)
    const i0 = firstAbove(xs, r.x - DETOUR_CLEAR), i1 = firstAtLeast(xs, r.x + r.w + DETOUR_CLEAR);
    const j0 = firstAbove(ys, r.y - DETOUR_CLEAR), j1 = firstAtLeast(ys, r.y + r.h + DETOUR_CLEAR);
    for (let i = i0; i < i1; i++) clear.fill(0, i * ny + j0, i * ny + Math.max(j0, j1));
  }
  for (let k = 0; k < nx * ny; k++) free[k] = clear[k] || startNodes.has(k) || goalNodes.has(k) ? 1 : 0;
  // a step between neighbouring grid points, by direction d: its cost, or Infinity when it enters a box. Every box holds a grid
  // coordinate inside it on each axis (the midline of two of its edges) and blocks the grid points within DETOUR_CLEAR of it, so
  // a step between two clear grid points never enters a box; only a step from or to a stub end is tested
  const N = nx * ny * 4, { stepCost, dist, prev } = searchBuffers(N);
  const avoidBox = avoid ? avoid.map(boxOfPts) : null;
  // (P20-R6: the channel stretches earlier detours took, read once into the steps of this grid they are - a stretch between two
  // neighbouring grid points, either way - instead of a key built for every step)
  const usedAt = used.size ? new Float64Array(nx * ny * 4) : null;
  if (usedAt) {
    const xi = new Map(xs.map((v, i) => [v, i])), yi = new Map(ys.map((v, j) => [v, j]));
    for (const [key, x1, y1, x2, y2] of usedSegs(used)) {
      const n = used.get(key);
      const i1 = xi.get(x1), j1 = yi.get(y1), i2 = xi.get(x2), j2 = yi.get(y2);
      if (i1 === undefined || j1 === undefined || i2 === undefined || j2 === undefined || Math.abs(i2 - i1) + Math.abs(j2 - j1) !== 1) continue;
      const d = dirIndex({ x: i2 - i1, y: j2 - j1 });
      usedAt[(i1 * ny + j1) * 4 + d] = n;
      usedAt[(i2 * ny + j2) * 4 + (d ^ 1)] = n;
    }
  }
  const step = (k, d) => {
    const key = k * 4 + d;
    if (stepCost[key] >= 0) return stepCost[key];
    const i = Math.floor(k / ny), j = k % ny, i2 = i + DIRS[d].x, j2 = j + DIRS[d].y, k2 = i2 * ny + j2;
    let c = Infinity;
    if (i2 >= 0 && i2 < nx && j2 >= 0 && j2 < ny && free[k2]) {
      const p = at(i, j), q = at(i2, j2);
      if ((clear[k] && clear[k2]) || !boxes.some((r) => segEnters(p, q, r, DETOUR_CLEAR - 0.5))) {
        c = Math.abs(q.x - p.x) + Math.abs(q.y - p.y);
        const n = usedAt ? usedAt[key] : 0;
        if (n) {
          c += DETOUR_REUSE * n;
          const cap = laneRoom(p, q);
          if (n >= cap) c += DETOUR_FULL * (n - cap + 1);
        }
        if (labelRects.some((r) => segCrosses(p, q, r))) c += DETOUR_LABEL;
        if (avoid) {
          // (runAlong's own first test, on the bounding boxes, made once per line instead of once per step and line)
          const sb = { x0: Math.min(p.x, q.x), y0: Math.min(p.y, q.y), x1: Math.max(p.x, q.x), y1: Math.max(p.y, q.y) };
          for (let j = 0; j < avoid.length; j++) if (bboxNear(sb, avoidBox[j], TRACK_GAP)) c += DETOUR_TRACK * runAlong([p, q], avoid[j], sb, avoidBox[j]);
        }
      }
    }
    stepCost[key] = c;
    return c;
  };
  // BUG-74-ng0: how many lanes DETOUR_LANE apart the channel of a step holds: the free width between the nearest boxes either side of
  // it that overlap it lengthwise, less the clearance a line keeps off a box (no box on a side: room for any number)
  const laneRoom = (p, q) => {
    const hor = p.y === q.y, c = hor ? p.y : p.x, lo = Math.min(hor ? p.x : p.y, hor ? q.x : q.y), hi = Math.max(hor ? p.x : p.y, hor ? q.x : q.y);
    let below = -Infinity, above = Infinity;
    for (const r of boxes) {
      const a0 = hor ? r.x : r.y, a1 = hor ? r.x + r.w : r.y + r.h, c0 = hor ? r.y : r.x, c1 = hor ? r.y + r.h : r.x + r.w;
      if (a1 <= lo || a0 >= hi) continue;
      if (c1 <= c) below = Math.max(below, c1); else if (c0 >= c) above = Math.min(above, c0);
    }
    if (!Number.isFinite(below) || !Number.isFinite(above)) return Infinity;
    return Math.max(1, Math.floor((above - below - 2 * (LINE_CLEAR + 1)) / DETOUR_LANE) + 1);
  };
  // A* over (grid point, direction of travel) on a binary heap ordered by cost so far plus the least cost left, then state index.
  // BUG-81-ng0: the search was Dijkstra's, which settles every state cheaper than the route found: a detour round a row of boxes, its
  // bends at DETOUR_BEND each, settled most of the grid. The least cost left is the Manhattan distance to the nearest goal: no
  // step costs less than its length, so the estimate never exceeds the cost left and never falls by more than a step costs, and the
  // route found is a cheapest one, as before. (On the hub fixture it settles a quarter of the states Dijkstra's did, and every
  // route of the layout tests and fixtures came out the same)
  // (P20-R6: the heap's costs and states in two arrays side by side, not a pair allocated for every push)
  const hc = [], hs = [];
  const less = (i, j) => hc[i] < hc[j] || (hc[i] === hc[j] && hs[i] < hs[j]);
  const swap = (i, j) => { const c = hc[i], s = hs[i]; hc[i] = hc[j]; hs[i] = hs[j]; hc[j] = c; hs[j] = s; };
  const push = (c, s) => {
    hc.push(c); hs.push(s);
    let i = hc.length - 1;
    while (i > 0) { const pi = (i - 1) >> 1; if (!less(i, pi)) break; swap(i, pi); i = pi; }
  };
  let topC = 0, topS = 0;
  const pop = () => {
    topC = hc[0]; topS = hs[0];
    const lc = hc.pop(), ls = hs.pop();
    if (hc.length) {
      hc[0] = lc; hs[0] = ls;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < hc.length && less(l, m)) m = l;
        if (r < hc.length && less(r, m)) m = r;
        if (m === i) break;
        swap(i, m); i = m;
      }
    }
  };
  const gxy = [...goalNodes.keys()].map((k) => [xs[Math.floor(k / ny)], ys[k % ny]]);
  const hAt = new Float64Array(nx * ny).fill(-1);
  const h = (k) => {
    if (hAt[k] >= 0) return hAt[k];
    const x = xs[Math.floor(k / ny)], y = ys[k % ny];
    let m = Infinity;
    for (const [gx, gy] of gxy) m = Math.min(m, Math.abs(x - gx) + Math.abs(y - gy));
    return (hAt[k] = m);
  };
  for (const [k, e] of [...startNodes.entries()].sort((u, v) => u[0] - v[0])) {
    const s = k * 4 + dirIndex(OUT[e.side]);
    if (dist[s] > 0) { dist[s] = 0; push(h(k), s); }
  }
  let best = null, searched = 0;
  while (hc.length) {
    pop();
    const f = topC, s = topS;
    const k = s >> 2, d = s & 3, c = dist[s];
    if (f > c + h(k)) continue; // (a state pushed again since at a lower cost)
    if (best && f >= best.cost) break;
    searched++;
    const g = goalNodes.get(k);
    if (g) {
      const inward = dirIndex({ x: -OUT[g.side].x, y: -OUT[g.side].y });
      const total = c + (d === inward ? 0 : DETOUR_BEND);
      if (!best || total < best.cost) best = { cost: total, s, goal: g };
    }
    for (let d2 = 0; d2 < 4; d2++) {
      if (d2 === (d ^ 1)) continue; // no U-turn
      const sc = step(k, d2);
      if (sc === Infinity) continue;
      const k2 = k + DIRS[d2].x * ny + DIRS[d2].y, s2 = k2 * 4 + d2, c2 = c + sc + (d2 === d ? 0 : DETOUR_BEND);
      if (c2 < dist[s2]) { dist[s2] = c2; prev[s2] = s; push(c2 + h(k2), s2); }
    }
  }
  if (work) work.searched = (work.searched ?? 0) + searched;
  if (!best) return null;
  const grid = [];
  for (let s = best.s; s >= 0; s = prev[s]) { const k = s >> 2; grid.push(at(Math.floor(k / ny), k % ny)); }
  grid.reverse();
  const start = startNodes.get(node(grid[0]));
  // the corners only (a run of collinear grid points is one stretch), the stub ends always kept
  const corners = grid.filter((pt, i) => i === 0 || i === grid.length - 1 || (grid[i - 1].x === pt.x) !== (pt.x === grid[i + 1].x));
  for (let i = 1; i < grid.length; i++) used.set(segKey(grid[i - 1], grid[i]), (used.get(segKey(grid[i - 1], grid[i])) ?? 0) + 1);
  return { start, goal: best.goal, pts: [start.p, ...corners, best.goal.p] };
}
const segKey = (p, q) => (p.x < q.x || (p.x === q.x && p.y < q.y) ? `${p.x},${p.y},${q.x},${q.y}` : `${q.x},${q.y},${p.x},${p.y}`);
// (P20-R6) the stretches of a `used` map, [key, x1, y1, x2, y2] in insertion order, each key read into numbers once: a key is
// never removed, so the stretches added since the last read are the keys past the ones already read
const usedRead = new WeakMap();
function usedSegs(used) {
  let list = usedRead.get(used);
  if (!list) usedRead.set(used, (list = []));
  if (list.length < used.size) {
    let i = 0;
    for (const key of used.keys()) if (i++ >= list.length) list.push([key, ...key.split(',').map(Number)]);
  }
  return list;
}
// BUG-67-v3w: detours that share a channel would draw one on top of the other (the band the hubs drew). The stretches of the detours of
// a state that run on one channel line and overlap are set apart in lanes DETOUR_LANE apart, centred on the line and squeezed into
// the free width the boxes beside them leave (keeping keep.grow + 1 off them), in the order of their keys; a detour's first and
// last stretch (from and to its ports) stay where they are, so its ends keep their ports. A detour the lanes would bring onto a
// box keeps its channel. routes: [{key, pts, keep}] in key order; their pts are replaced. `boxes` is every rectangle a line keeps
// off: the boxes and, since BUG-74-ng0, the zone labels (a lane squeezed onto a label made its detour fall back onto the channel line,
// on top of the lane left there).
// BUG-74-ng0: 12, up from 6 - a count badge (17px tall, 16px or more wide) on a lane six pixels from the next covered both lanes, so
// a reader could not tell which line it counted; twelve keeps a badge on its own lane where the channel has the room
const DETOUR_LANE = 12;
// BUG-77-ng0: the room a channel keeps besides its lanes (a count badge on the outer lane is 17px tall), and what laneDetours returns:
// the channels narrower than their lanes need, [{hor, c, lo, hi, need, m}] - the direction of the stretches, the middle of their
// lines across, their extent along, the width their lanes need and the clearance (keep.grow + 1) the lines keep off a box. The
// packing widens the gaps they run in until the boxes either side leave that width.
const CHANNEL_MARGIN = 12;
const DETOUR_JOG = 8; // px from its port: where a first or last stretch turns onto its lane (below TRACK_SHARE and the stub)
const SHIFT_MAX = 120; // px: the furthest a set of lanes moves off a neighbouring set's lanes
const LANE_ROUNDS = 4; // BUG-80-ng0: the most rounds of moving sets off the lanes their grown extents run on
const LATE_ROUNDS = 3; // BUG-80-ng0: the most times a group state's drawing turns direct lines left on a track into detours
// BUG-84-ng0: what the final drawing does about the crowding the lanes leave (see finish). NUDGE_SHARE: the longest stretch two lines
// run within TRACK_GAP of each other before the nudge moves one (a shared stretch is held to TRACK_SHARE elsewhere, but the
// corners either side of it add to what a reader sees, about TRACK_GAP); NUDGE_STEPS: how far across itself a stretch is moved,
// a lane first; NUDGE_ROUNDS and REPAIR_ROUNDS: the most passes of the nudge and of the track repair; BADGE_NUDGES: how far a
// stretch under a count badge (or carrying one) is moved to clear the badge, the nearest first
const NUDGE_SHARE = TRACK_SHARE - TRACK_GAP;
const NUDGE_STEPS = [DETOUR_LANE, 8, 6, 4];
const NUDGE_ROUNDS = 2;
const REPAIR_ROUNDS = 2;
const RESIDUE_ROUNDS = 3; // BUG-87-ng0: the most rounds of the residue pass
const RESIDUE_SLACK = 6; // BUG-87-ng0: how many crowdings over the best drawing so far a drawing may hold and still be taken through the residue pass (counted by crowdingOf, as the choice is; BUG-99-ng0). The residue pass's own moves are scored by its internal count (badge lines with the viewer's spread, tracks at 10px), a stricter heuristic that only steers a move: the drawings are chosen by crowdingOf alone
const RESIDUE_EVALS = 30; // BUG-87-ng0: the most times it places the badges again in one drawing
const BOW_STEP = 6; // BUG-87-ng0: how far (px) the residue pass bows a direct line by each try, out to BOW_REACH
const BOW_REACH = 90;
const RESIDUE_REACH = 60; // BUG-87-ng0: the furthest (px) the residue pass moves a stretch
const BADGE_NUDGES = Array.from({ length: 47 }, (_, i) => i + 2); // every whole px from 2 to 48 (4, 6, 8, 12, ... left some tracks of the crowded channels out)
// a detour's points without repeats (a jog's two points) and without the points inside a straight run: its corners, or null when
// it is not orthogonal throughout
function cornersOf(pts) {
  const o = [];
  for (const p of pts) if (!o.length || o[o.length - 1].x !== p.x || o[o.length - 1].y !== p.y) o.push(p);
  const c = o.filter((p, i) => i === 0 || i === o.length - 1 || !((o[i - 1].x === p.x && p.x === o[i + 1].x) || (o[i - 1].y === p.y && p.y === o[i + 1].y)));
  return c.every((p, i) => !i || p.x === c[i - 1].x || p.y === c[i - 1].y) ? c : null;
}
// corners c with stretch i (c[i] to c[i + 1], never the first or the last) moved d px across itself: its neighbours lengthen or
// shorten, the ports stay. Null when a stretch from a port would turn back or fall under 4px (its stub keeps its direction)
function moveStretch(c, i, d) {
  const hor = c[i].y === c[i + 1].y;
  const t = c.map((p, j) => (j === i || j === i + 1 ? (hor ? { x: p.x, y: r2(p.y + d) } : { x: r2(p.x + d), y: p.y }) : p));
  const stub = (port, next, was) => Math.sign(next.x - port.x) === Math.sign(was.x - port.x) && Math.sign(next.y - port.y) === Math.sign(was.y - port.y) &&
    Math.hypot(next.x - port.x, next.y - port.y) >= 4;
  if (i === 1 && !stub(t[0], t[1], c[1])) return null;
  if (i + 2 === c.length - 1 && !stub(t[t.length - 1], t[t.length - 2], c[c.length - 2])) return null;
  return t;
}
// the grid lines a lane either side of each straight stretch (longer than TRACK_SHARE) of the lines `along` lie on: routeDetour's
// `lanes` for a line re-routed off their tracks
function lanesBeside(along) {
  const xs = new Set(), ys = new Set();
  for (const o of along) {
    for (let i = 1; i < o.length; i++) {
      const a = o[i - 1], b = o[i];
      if (a.x === b.x && Math.abs(a.y - b.y) > TRACK_SHARE) { xs.add(r2(a.x - DETOUR_LANE)); xs.add(r2(a.x + DETOUR_LANE)); }
      if (a.y === b.y && Math.abs(a.x - b.x) > TRACK_SHARE) { ys.add(r2(a.y - DETOUR_LANE)); ys.add(r2(a.y + DETOUR_LANE)); }
    }
  }
  return { xs: [...xs], ys: [...ys] };
}
function laneDetours(routes, boxes, settle = false) {
  const demands = [];
  const byLine = new Map();
  for (const r of routes) {
    const M = r.keep.grow + 1;
    const pts = r.pts.filter((p, i, a) => i === 0 || i === a.length - 1 || !((a[i - 1].x === p.x && p.x === a[i + 1].x) || (a[i - 1].y === p.y && p.y === a[i + 1].y)));
    // BUG-77-ng0: the lines on a crowded side of a hub meet it at ports a pixel or two apart, and a first or last stretch running
    // along from such a port ran on its neighbour's track. Past DETOUR_JOG from the port (when the stretch is longer than the
    // stub) the stretch may take a lane too: a stretch of no length across it there is the jog from the port's track to the lane
    if (pts.length > 2) {
      const jog = (port, next) => {
        const L = Math.hypot(next.x - port.x, next.y - port.y);
        return L > DETOUR_STUB + 1 ? { x: port.x + ((next.x - port.x) / L) * DETOUR_JOG, y: port.y + ((next.y - port.y) / L) * DETOUR_JOG } : null;
      };
      const a = jog(pts[0], pts[1]), b = jog(pts[pts.length - 1], pts[pts.length - 2]);
      if (b) pts.splice(pts.length - 1, 0, b, b);
      if (a) pts.splice(1, 0, a, a);
    }
    r.core = pts;
    r.segs = [];
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i - 1], q = pts[i], hor = p === q ? !r.segs[i - 2].hor : p.y === q.y; // (p === q: a jog)
      const s = { r, hor, c: hor ? p.y : p.x, lo: Math.min(hor ? p.x : p.y, hor ? q.x : q.y), hi: Math.max(hor ? p.x : p.y, hor ? q.x : q.y), off: 0, at: r.segs.length };
      r.segs.push(s);
      if (i === 1 || i === pts.length - 1 || p === q) continue; // a jog stays at its port's stub
      // the free width beside the stretch: the nearest box on either side that overlaps it lengthwise
      s.min = -Infinity; s.max = Infinity; s.minR = -Infinity; s.maxR = Infinity;
      const MR = M - LINE_CLEAR; // BUG-87-ng0: the least clearance, the spread of the pair's types and a pixel
      for (const b of boxes) {
        const a0 = hor ? b.x : b.y, a1 = hor ? b.x + b.w : b.y + b.h, c0 = hor ? b.y : b.x, c1 = hor ? b.y + b.h : b.x + b.w;
        if (a1 <= s.lo - M || a0 >= s.hi + M) continue;
        if (c1 <= s.c) { s.min = Math.max(s.min, c1 + M - s.c); s.minR = Math.max(s.minR, c1 + MR - s.c); }
        else if (c0 >= s.c) { s.max = Math.min(s.max, c0 - M - s.c); s.maxR = Math.min(s.maxR, c0 - MR - s.c); }
      }
      const k = hor ? 'h' : 'v';
      if (!byLine.has(k)) byLine.set(k, []);
      byLine.get(k).push(s);
    }
  }
  // BUG-74-ng0: stretches on channel lines closer than DETOUR_LANE (a channel's midline and the stub column of a port beside it) that
  // overlap lengthwise draw on one track as much as stretches on the same line do, so the stretches set out together are the
  // connected sets of stretches of one direction within DETOUR_LANE of each other across and overlapping along. In a set, each
  // stretch takes the first lane no stretch overlapping it lengthwise has taken (in the order of their lines, then keys: two
  // stretches that never run side by side share a lane), the lanes DETOUR_LANE apart and as near centred on the middle of the
  // set's lines as keeps each stretch within its own free width. Where no placement of the lanes does, the spacing shrinks (to
  // three quarters, then a half, a third, a quarter of DETOUR_LANE); failing that, the set falls back to the free width all its
  // stretches share, its stretches spread evenly over it.
  // BUG-80-ng0: two stretches run side by side when their extents along overlap: the extent [a0, a1] starts as the stretch's own
  // [lo, hi], and grows to where the lanes of the stretches either side of it move its corners (see the rounds below)
  const side = (u, v) => u.a0 < v.a1 - 0.5 && v.a0 < u.a1 - 0.5;
  const lanesOf = (comp) => {
    const lane = [];
    comp.forEach((s, i) => {
      const taken = new Set();
      for (let j = 0; j < i; j++) if (side(s, comp[j])) taken.add(lane[j]);
      let x = 0;
      while (taken.has(x)) x++;
      lane.push(x);
    });
    return lane;
  };
  const laneSet = (comp, lane) => {
    const n = comp.length;
    const L = Math.max(...lane) + 1, mid = (comp[0].c + comp[n - 1].c) / 2;
    for (const [f, relax] of [[1, false], [0.75, false], [0.75, true], [0.5, false], [1 / 3, false], [0.25, false]]) {
      // lane x lies at base + x * g; the bases that keep every stretch within its own free width, the one nearest centring the
      // lanes on the middle of the set's lines. BUG-87-ng0: a lane under PEER_GAP apart crowds the badge of one onto the other, so
      // before the lanes shrink past it they take the free width left with the least clearance off the boxes (`relax`)
      const g = DETOUR_LANE * f;
      const lo = Math.max(...comp.map((s, i) => s.c + (relax ? s.minR : s.min) - lane[i] * g)), hi = Math.min(...comp.map((s, i) => s.c + (relax ? s.maxR : s.max) - lane[i] * g));
      if (hi < lo) continue;
      const base = Math.min(Math.max(mid - ((L - 1) / 2) * g, lo), hi);
      return comp.map((s, i) => base + lane[i] * g);
    }
    return null;
  };
  for (const list of byLine.values()) for (const s of list) { s.a0 = s.lo; s.a1 = s.hi; }
  // moves a set as a whole by the fewest whole px (up before down) that keep each of its stretches in its own free width and
  // DETOUR_LANE off every stretch of another set beside it (in `list`, the stretches of its direction); false when no such move
  // exists
  const shift = (comp, list) => {
    const mine = new Set(comp), near = list.filter((t) => !mine.has(t) && comp.some((s) => side(s, t)));
    const dlo = Math.max(...comp.map((s) => s.min - s.off)), dhi = Math.min(...comp.map((s) => s.max - s.off));
    const clear = (d) => comp.every((s) => near.every((t) => !side(s, t) || Math.abs(s.c + s.off + d - (t.c + t.off)) >= DETOUR_LANE - 1e-6));
    for (let k = 0; k <= Math.min(SHIFT_MAX, Math.max(Math.abs(dlo), Math.abs(dhi))); k++) {
      for (const d of k ? [-k, k] : [0]) {
        if (d < dlo - 1e-9 || d > dhi + 1e-9 || !clear(d)) continue;
        for (const s of comp) s.off += d;
        return true;
      }
    }
    return false;
  };
  for (const k of [...byLine.keys()].sort()) {
    const list = byLine.get(k).sort((u, v) => u.c - v.c || u.lo - v.lo || u.hi - v.hi || (u.r.key < v.r.key ? -1 : 1));
    const root = list.map((_, i) => i);
    const find = (i) => (root[i] === i ? i : (root[i] = find(root[i])));
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length && list[j].c - list[i].c < DETOUR_LANE - 1e-9; j++) if (side(list[i], list[j])) root[find(j)] = find(i);
    }
    // the free width every stretch of a set shares, in absolute coordinates across the lines
    const shared = (comp) => [Math.max(...comp.map((s) => s.c + s.min)), Math.min(...comp.map((s) => s.c + s.max))];
    // BUG-77-ng0: the width a set's lanes need, against the width its channel has: a demand when it falls short (the packing widens
    // the gap by the difference)
    const ask = (comp) => {
      const [lo, hi] = shared(comp), n = comp.length, need = (Math.max(...lanesOf(comp)) + 1) * DETOUR_LANE + CHANNEL_MARGIN;
      if (!Number.isFinite(hi - lo) || hi - lo >= need - 0.5) return;
      const cs = comp.map((s) => s.c);
      demands.push({ hor: comp[0].hor, c: (Math.min(...cs) + Math.max(...cs)) / 2, lo: Math.min(...comp.map((s) => s.lo)), hi: Math.max(...comp.map((s) => s.hi)),
        need, m: Math.max(...comp.map((s) => s.r.keep.grow + 1)) });
    };
    const setOut = (comp) => {
      comp.sort((u, v) => u.c - v.c || (u.r.key < v.r.key ? -1 : u.r.key > v.r.key ? 1 : u.lo - v.lo));
      const pos = laneSet(comp, lanesOf(comp));
      if (pos) { comp.forEach((s, j) => { s.off = pos[j] - s.c; }); return; }
      let [lo, hi] = shared(comp);
      const n = comp.length;
      // BUG-87-ng0: the lanes' spacing stays PEER_GAP at the least where the free width less its margins holds it
      const [loR, hiR] = [Math.max(...comp.map((s) => s.c + s.minR)), Math.min(...comp.map((s) => s.c + s.maxR))];
      if (!(hi > lo) || Math.min(DETOUR_LANE, (hi - lo) / (n - 1)) < PEER_GAP) { if (hiR - loR >= (n - 1) * PEER_GAP) { lo = loR; hi = hiR; } }
      if (!(hi > lo)) return;
      const gap = Math.min(DETOUR_LANE, (hi - lo) / (n - 1));
      if (gap < 1.5) return;
      const mid = (comp[0].c + comp[n - 1].c) / 2;
      const first = Math.min(Math.max(mid - ((n - 1) / 2) * gap, lo), hi - (n - 1) * gap);
      comp.forEach((s, j) => { s.off = first + j * gap - s.c; });
    };
    // BUG-77-ng0: two neighbouring sets spread out on their own could put a lane of one onto a lane of the other (a set of two on
    // lines 596 and 604 spread to 594 and 606, the next set from 622 out to 606): two sets whose lanes come closer than
    // DETOUR_LANE where their stretches overlap lengthwise become one set, set out again, where the lanes of the two together
    // fit the free width they share (else they keep their own lanes and the packing widens their channel). Each round merges two
    // sets or refuses a pair for good, so the rounds end.
    list.forEach((s, i) => { s.i = i; });
    const groups = new Map();
    list.forEach((s, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(s); });
    const comps = [...groups.values()];
    let ids = 0;
    for (const comp of comps) { comp.id = ids++; for (const s of comp) s.comp = comp; if (comp.length > 1) setOut(comp); }
    const refused = new Set();
    for (;;) {
      const at = [...list].sort((u, v) => u.c + u.off - (v.c + v.off) || u.i - v.i);
      let pair = null;
      for (let a = 0; a < at.length && !pair; a++) {
        for (let b = a + 1; b < at.length && at[b].c + at[b].off - (at[a].c + at[a].off) < DETOUR_LANE - 1e-6; b++) {
          const u = at[a].comp, v = at[b].comp, key = `${Math.min(u.id, v.id)}:${Math.max(u.id, v.id)}`;
          if (u !== v && !refused.has(key) && side(at[a], at[b])) { pair = { u, v, key }; break; }
        }
      }
      if (!pair) break;
      const both = [...pair.u, ...pair.v].sort((u, v) => u.c - v.c || (u.r.key < v.r.key ? -1 : u.r.key > v.r.key ? 1 : u.lo - v.lo));
      const pos = laneSet(both, lanesOf(both));
      if (!pos) {
        // the two do not fit side by side as one set: one of them (the later, else the earlier) moves off the other's lanes
        // where its free width allows, and the packing is asked to widen their channel
        refused.add(pair.key);
        if (!shift(pair.v, list)) shift(pair.u, list);
        ask(both);
        continue;
      }
      both.id = ids++;
      both.forEach((s, j) => { s.off = pos[j] - s.c; s.comp = both; });
      comps.splice(comps.indexOf(pair.u), 1);
      comps.splice(comps.indexOf(pair.v), 1, both);
    }
    for (const comp of comps) if (comp.length > 1) ask(comp);
  }
  // BUG-80-ng0: the lanes are set out on the stretches as routed, but a lane moves the corners of the stretches either side of it
  // along them: two stretches on one channel line that met end to end (in one lane, as they never ran side by side) came to
  // overlap by a lane width once their corners moved apart, and drew on one track. So each stretch's extent grows to cover where
  // its corners now are, and where that brings two stretches of one direction to overlap along closer than DETOUR_LANE across,
  // the later one's set (else the earlier one's) moves off the other's lane as `shift` does. A move moves corners in turn, so
  // this goes again, up to LANE_ROUNDS times (the extents only grow). The lane demands stay those of the stretches as routed, and
  // only the drawing of the packing the widening settles on (`settle`, from finish) does this: run in every widening pass, the
  // moved lanes changed which direct lines turned into late detours there, and with them the demands and the passes (l22)
  const cornerAt = (t) => t.c + t.off; // a corner on the lane of a neighbouring stretch (a laned stretch is never a first or last)
  for (let round = 0; settle && round < LANE_ROUNDS; round++) {
    for (const list of byLine.values()) {
      for (const s of list) {
        const e0 = cornerAt(s.r.segs[s.at - 1]), e1 = cornerAt(s.r.segs[s.at + 1]);
        s.a0 = Math.min(s.a0, e0, e1); s.a1 = Math.max(s.a1, e0, e1);
      }
    }
    let moved = false;
    for (const k of [...byLine.keys()].sort()) {
      const list = byLine.get(k);
      const at = [...list].sort((u, v) => u.c + u.off - (v.c + v.off) || u.i - v.i);
      for (let a = 0; a < at.length; a++) {
        for (let b = a + 1; b < at.length && at[b].c + at[b].off - (at[a].c + at[a].off) < DETOUR_LANE - 1e-6; b++) {
          const u = at[a], v = at[b];
          if (!side(u, v) || Math.abs(u.c + u.off - (v.c + v.off)) >= DETOUR_LANE - 1e-6) continue;
          if (u.comp !== v.comp) { if (shift(v.comp, list) || shift(u.comp, list)) moved = true; continue; }
          // two of one set that shared a lane: the set takes its lanes again on the grown extents
          const pos = laneSet(u.comp, lanesOf(u.comp));
          if (pos && u.comp.some((s, j) => Math.abs(pos[j] - s.c - s.off) > 1e-6)) { u.comp.forEach((s, j) => { s.off = pos[j] - s.c; }); moved = true; }
        }
      }
    }
    if (!moved) break;
  }
  for (const r of routes) {
    const pts = r.core.map((p, i) => {
      if (i === 0 || i === r.core.length - 1) return p;
      const a = r.segs[i - 1], b = r.segs[i];
      const h = a.hor ? a : b, v = a.hor ? b : a;
      return { x: v.c + v.off, y: h.c + h.off };
    });
    const slim = { ...r.keep, grow: r.keep.grow - LINE_CLEAR + 1 };
    r.pts = hitsOf(pts, r.keep) <= hitsOf(r.core, r.keep) || hitsOf(pts, slim) <= hitsOf(r.core, slim) ? pts : r.core;
  }
  return demands;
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
// Internal: exported for tests only (layoutModel is the public entry). `route` (BF8.29) is the detour router of this one call, the
// shipped routeDetour unless a test hands in a stand-in that finds no route (a real layout keeps its channels open, so no line is
// boxed in there); nothing is shared between calls but the runs kept for the same groups (BUG-93-ng0, at layoutGroupState) (BUG-81-ng0: the router's working lists are kept from one search to the next and
// reset for each, and the grid a list of boxes gives is kept with that list, which a call makes for itself).
// `stats` (P20-R6), when given, is an object of the caller's that the call fills with the work it did, and draws nothing
// differently for:
// - `passes`, `demand` (the lane demand each pass left) and `baseHeight` (P20-R7: the height of the first packing, before any
//   gap was widened) describe the run of the cap the state keeps, not one drawing: `passes` and `demand` cover all the widening
//   passes of that run (the drawing kept from them may be an earlier pass), and `baseHeight` is that run's first packing;
//   only `repairs` (and `crowding`) belong to the one drawing the state keeps;
// - `routes` (the detour routings) and `searched` (BUG-81-ng0: the states those routings' searches settled) count the work over
//   all drawings finished, kept or not, and every cap tried;
// - `repairsTried` (BUG-96-ng0) is the lines the track repair re-routed over all those drawings too, while `repairs` is the lines
//   it re-routed in the drawing the state keeps.
// BUG-82-ng0: `growth` (the cap on the row gaps' growth, WIDEN_GROWTH unless a test gives another) is a cap that never makes a state
// taller by being tighter. The height of a packing is not monotone in the cap: a row gap held back leaves demand that the gaps
// beside the boxes absorb, a container comes out a few px wider and no longer fits beside its neighbour, which goes into a row of
// its own (the hub fixture's core state: 848px at a cap of 0.3, 1136 at 0.29). A cap tighter than WIDEN_GROWTH is therefore also
// tried at each GROWTH_STEPS rung between it and WIDEN_GROWTH, and the lowest state is the one drawn (the cap given first on a tie).
// BUG-131-ng0: that holds for any cap value, not only the 0.05 grid: growthRungs snaps the cap down onto the ladder, so the rungs of a
// tighter cap are a superset of a looser cap's by construction (a cap above WIDEN_GROWTH, 0.42 or 0.5, is the shipped cap).
// The shipped cap is the top of the rungs, so the shipped layout lays each state out once, as before; the extra runs are the cost
// of a tighter cap, and they are in the stats record (`routes`, `searched`, `runs`).
// BUG-93-ng0: a run of one state at one cap is kept with the folder groups it was laid out for (the shipped router, no stats record: a
// call that asks for the work counted, or brings its own router, is laid out afresh), so a later call that tries the same cap -
// each tighter cap tries the rungs above it, and the shipped cap is the top rung of every one - takes the run from there, as a copy.
// A run the cap never held back (`capped` false) is the run of every cap that leaves the row gaps the room they grew to (`used`
// px of the first packing's `baseH`): a run is kept as that too.
const runsKept = new WeakMap();
const runsOf = (sub, g) => {
  let k = runsKept.get(g);
  if (!k || k.sub !== sub) runsKept.set(g, (k = { sub, runs: new Map() }));
  return k.runs;
};
export async function layoutGroupState(sub, g, open, { route = routeDetour, stats = null, growth = WIDEN_GROWTH } = {}) {
  const caps = growthRungs(growth);
  const kept = !stats && route === routeDetour ? runsOf(sub, g) : null;
  // `capped`: whether the cap held a row gap back in the run
  const runAt = async (cap, own) => {
    const mine = kept?.get(open ?? '') ?? [];
    const hit = mine.find((e) => (e.cap === cap && e.capped) || (!e.capped && Math.floor(cap * e.baseH) >= e.used));
    if (hit) return { st: structuredClone(hit.st), capped: hit.capped && hit.cap === cap };
    const flag = { capped: false, used: 0, baseH: 0 };
    const st = await layoutGroupStateAt(sub, g, open, { route, stats: own, growth: cap, capFlag: flag });
    if (kept) kept.set(open ?? '', [...mine, { cap, st: structuredClone(st), ...flag }]);
    return { st, capped: flag.capped };
  };
  if (caps.length === 1) return (await runAt(caps[0], stats)).st;
  let best = null, runs = 0;
  const work = { routes: 0, searched: 0, repairsTried: 0 };
  for (const cap of caps) {
    const own = stats ? { ...(stats.exhaustive ? { exhaustive: true } : {}), ...(stats.slack !== undefined ? { slack: stats.slack } : {}) } : null; // (BUG-99-ng0: a check's knobs go to each rung)
    const { st, capped } = await runAt(cap, own);
    runs++;
    if (own) {
      work.routes += own.routes;
      work.searched += own.searched;
      work.repairsTried += own.repairsTried;
    }
    const h = Math.max(0, ...Object.values(st.zones).map((z) => z.y + z.h));
    if (!best || h < best.h) best = { st, h, own };
    // a run the cap never held back would be drawn just the same under any looser cap (the cap enters the widening nowhere else,
    // and the first packing does not know it): the rungs left cannot beat it, and a tie is the first one's
    if (!capped) break;
  }
  if (stats) Object.assign(stats, best.own, work, { runs });
  return best.st;
}

async function layoutGroupStateAt(sub, g, open, { route, stats, growth, capFlag = null }) {
  // (`stats.routes` counts the routings; BUG-81-ng0: `stats.searched`, the states their searches settled)
  if (stats) {
    const r = route;
    Object.assign(stats, { routes: 0, searched: 0, repairs: 0, repairsTried: 0 });
    route = (starts, goals, boxes, labels, used, avoid = null, work = null, lanes = null) => { stats.routes++; return r(starts, goals, boxes, labels, used, avoid, stats, lanes); };
  }
  const of = g.of;
  const shownAs = (id) => (of[id] && of[id] !== open ? of[id] : id);
  const members = new Set(open ? g.list.find((x) => x.id === open).nodes : []);
  const zones = [...sub.zones].sort(byId);
  const known = new Set(zones.map((z) => z.id));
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
  const pairs = new Map(); // "<from>><to>" -> the relation types between them (the viewer draws one line per type)
  const typeN = new Map(); // "<from>><to>" -> {type: how many relations} (the count on the line's badge)
  const edgeN = new Map(); // "<from>><to>" -> how many relations
  for (const e of sub.edges) {
    const a = shownAs(e.from), b = shownAs(e.to);
    if (a === b) continue;
    const k = `${a}>${b}`;
    if (!pairs.has(k)) { pairs.set(k, new Set()); typeN.set(k, new Map()); }
    pairs.get(k).add(e.type);
    typeN.get(k).set(e.type, (typeN.get(k).get(e.type) ?? 0) + 1);
    edgeN.set(k, (edgeN.get(k) ?? 0) + 1);
  }
  const keys = [...pairs.keys()].sort();
  const ends = keys.map((k) => k.split('>'));
  // the drawn ends inside each container, so its children can be put in the order of its lines: the sources first
  const inside = new Map();
  const collectIds = (c) => {
    const ids = c.children ? c.children.flatMap(collectIds) : [c.id];
    inside.set(c, new Set(ids));
    return ids;
  };
  collectIds(root);
  // the edges between two children of a container, and a child's relations (its edges to anything outside it), for BUG-69-v3w's
  // placement by weight
  const holder = new Map(); // container child -> the drawn ends inside it
  const joined = new Map();
  // (P20-R6: the ends of each pair split once, not once a pair for every two children weighed)
  const edgeEnds = [...edgeN].map(([k, c]) => [...k.split('>'), c]);
  // (a child's count against each other child, both ways, kept by the children themselves rather than by a key built a call)
  const joins = (x, y) => {
    const known = joined.get(x)?.get(y);
    if (known !== undefined) return known;
    let n = 0;
    const hx = holder.get(x), hy = holder.get(y);
    for (const [a, b, c] of edgeEnds) if ((hx.has(a) && hy.has(b)) || (hy.has(a) && hx.has(b))) n += c;
    for (const [u, v] of [[x, y], [y, x]]) { if (!joined.has(u)) joined.set(u, new Map()); joined.get(u).set(v, n); }
    return n;
  };
  const weighed = new Map(); // (a child's drawn ends do not change between the packings of one state, nor its weight)
  const weight = (x) => {
    if (weighed.has(x)) return weighed.get(x);
    let n = 0;
    const hx = holder.get(x);
    for (const [a, b, c] of edgeEnds) if (hx.has(a) !== hx.has(b)) n += c;
    weighed.set(x, n);
    return n;
  };
  const measure = (c, maxW, wide) => {
    if (!c.children) return;
    const innerW = maxW - c.pad.left - c.pad.right;
    for (const k of c.children) measure(k, innerW, wide);
    const flow = flowOrder(c.children, ends, (k, id) => inside.get(k).has(id));
    const gap = c.children.some((k) => k.children && k !== frame) ? PACK_ZONE_GAP : PACK_GAP;
    // a container of boxes (no zone inside it) is placed by relation weight (BUG-69-v3w)
    const boxesOnly = c !== root && c.children.every((k) => !k.children || k === frame);
    // BUG-77-ng0: a container whose rows could not widen their gaps as far as their channels asked holds fewer boxes a row
    const most = wide.get(gapKey.most(c)) ?? Infinity;
    let rows, centre = false;
    if (boxesOnly) {
      for (const k of c.children) holder.set(k, inside.get(k));
      ({ rows, centre } = weightedRows(c.children, flow, innerW, gap, joins, weight, most));
    } else rows = rowsOf(flow, innerW, gap, most);
    const size = setRows(rows, gap, centre, wide, innerW);
    c.rows = rows;
    // the padding, each side widened by its channels (BUG-77-ng0: a zone's or the open frame's padding is a gap too), the left and
    // right sides as far as the width allows
    const extra = (side) => (c === root ? 0 : wide.get(gapKey.pad(c, side)) ?? 0);
    const sides = extra('left') + extra('right'), fit = sides > 0 ? Math.min(1, Math.max(0, maxW - size.w - c.pad.left - c.pad.right) / sides) : 1;
    c.eff = { top: c.pad.top + extra('top'), bottom: c.pad.bottom + extra('bottom'), left: c.pad.left + extra('left') * fit, right: c.pad.right + extra('right') * fit };
    // held back by more than a lane: the next pass gives the container one box fewer a row
    c.held = Math.max(size.held, sides * (1 - fit)) > DETOUR_LANE;
    c.w = Math.max(size.w + c.eff.left + c.eff.right, c.minW);
    c.h = size.h + c.eff.top + c.eff.bottom;
  };
  const place = (c, x, y) => {
    c.ax = x; c.ay = y;
    for (const k of c.children ?? []) place(k, x + c.eff.left + k.x, y + c.eff.top + k.y);
  };
  // BUG-77-ng0: the gaps of the packing as bands in absolute coordinates, which tile the free space of the state: between two rows of
  // a container (`hor`: the lines in it run across, along x), between two neighbours in a row (the lines run up and down), and
  // each side of the padding of a zone or of the open frame; and the containers whose width held their gaps back
  const heldOf = () => {
    const held = [];
    const walk = (c) => { if (!c.children) return; if (c.held && Math.max(...c.rows.map((r) => r.length)) > 1) held.push(c); c.children.forEach(walk); };
    walk(root);
    return held;
  };
  const bandsOf = () => {
    const bands = [];
    const walk = (c) => {
      if (!c.children) return;
      const rows = c.rows, x0 = c.ax + c.eff.left, x1 = c.ax + c.w - c.eff.right, X = c.ax + c.w, Y = c.ay + c.h;
      if (c !== root) {
        bands.push({ key: gapKey.pad(c, 'top'), hor: true, c0: c.ay, c1: c.ay + c.eff.top, a0: c.ax, a1: X },
          { key: gapKey.pad(c, 'bottom'), hor: true, c0: Y - c.eff.bottom, c1: Y, a0: c.ax, a1: X },
          { key: gapKey.pad(c, 'left'), hor: false, c0: c.ax, c1: c.ax + c.eff.left, a0: c.ay, a1: Y },
          { key: gapKey.pad(c, 'right'), hor: false, c0: X - c.eff.right, c1: X, a0: c.ay, a1: Y });
      }
      rows.forEach((row, r) => {
        const top = Math.min(...row.map((k) => k.ay)), bottom = Math.max(...row.map((k) => k.ay + k.h));
        if (r < rows.length - 1) {
          bands.push({ key: gapKey.y(row), hor: true, c0: Math.min(...row.map((k) => k.ay + k.h)),
            c1: Math.max(...rows[r + 1].map((k) => k.ay)), a0: x0, a1: x1 });
        }
        for (let j = 0; j < row.length - 1; j++) {
          const a = row[j], b = row[j + 1];
          bands.push({ key: gapKey.x(a), hor: false, c0: a.ax + a.w, c1: b.ax, a0: top, a1: bottom });
        }
      });
      for (const k of c.children) walk(k);
    };
    walk(root);
    return bands;
  };
  // BUG-77-ng0: a gap carries the lanes of the channels that run in it. A channel narrower than its lanes need (laneDetours' demands)
  // widens each gap whose band holds its middle line along the stretch it runs: by what the free width between the nearest boxes
  // either side of it there lacks; a container whose width held its gaps back holds one box fewer a row. The state is then packed
  // and routed again: at most WIDEN_PASSES times, a gap growing only, never past WIDEN_MAX. Deterministic: the demands come in key
  // order and the widths are whole pixels.
  const widen = (wide, demands, bands, boxes, held, rowRoom) => {
    const next = new Map(wide);
    let grew = false;
    // P20-R7: the row gaps' growth so far, against the room `rowRoom` leaves them
    let rows = 0;
    for (const [k, v] of next) if (isRowGap(k)) rows += v;
    for (const c of held) {
      const most = Math.max(...c.rows.map((r) => r.length)) - 1;
      if (most < (next.get(gapKey.most(c)) ?? Infinity)) { next.set(gapKey.most(c), most); grew = true; }
    }
    for (const d of demands) {
      for (const b of bands) {
        if (b.hor !== d.hor || d.c < b.c0 - 0.5 || d.c > b.c1 + 0.5 || d.hi <= b.a0 || d.lo >= b.a1) continue;
        const lo = Math.max(d.lo, b.a0) - d.m, hi = Math.min(d.hi, b.a1) + d.m;
        let below = -Infinity, above = Infinity;
        for (const r of boxes) {
          const a0 = d.hor ? r.x : r.y, a1 = d.hor ? r.x + r.w : r.y + r.h, c0 = d.hor ? r.y : r.x, c1 = d.hor ? r.y + r.h : r.x + r.w;
          if (a1 <= lo || a0 >= hi) continue;
          if (c1 <= d.c) below = Math.max(below, c1); else if (c0 >= d.c) above = Math.min(above, c0);
        }
        const short = d.need + 2 * d.m - (above - below);
        if (!(short > 0.5)) continue;
        const was = next.get(b.key) ?? 0;
        let to = Math.min(WIDEN_MAX, Math.max(was, (wide.get(b.key) ?? 0) + Math.ceil(short)));
        if (isRowGap(b.key)) {
          const room = was + Math.max(0, rowRoom - rows);
          if (room < to) { to = room; if (capFlag) capFlag.capped = true; } // (BUG-93-ng0: the cap held this gap back)
        }
        if (to > was) { next.set(b.key, to); grew = true; if (isRowGap(b.key)) rows += to - was; }
      }
    }
    if (capFlag) capFlag.used = Math.max(capFlag.used, rows);
    return grew ? next : null;
  };
  const sorted = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
  const box = (c) => ({ x: r2(c.ax), y: r2(c.ay), w: r2(c.w), h: r2(c.h) });
  const pt = (v) => ({ x: r2(v.x), y: r2(v.y) });
  const SIDES = ['l', 'r', 't', 'b'];
  const sideMemo = new Map();
  const draw = (wide) => {
    measure(root, PACK_W, wide);
    place(root, 0, 0);
    const out = { nodes: {}, zones: {}, edges: {} };
    for (const l of leaves) out.nodes[l.id] = box(l);
    if (frame) out.nodes[frame.id] = box(frame);
    for (const z of zones) out.zones[z.id] = box(zoneNode.get(z.id));
    // the lines: the boxes and the zone labels are what a line keeps off; first the sides each line joins, then the lines on one
    // side of one box spread along it in the order of their other ends (so they fan out instead of meeting in one point), then
    // each line's bow from its own two ends, or its detour.
    // BUG-67-v3w: a line keeps off every box but its own two and never runs through those; one no direct curve keeps clear takes a
    // detour (routeDetour) on the sides its cheapest detour leaves and enters by
    const boxes = leaves.map((l) => ({ id: l.id, ...box(l) }));
    const labels = zones.map((z) => { const r = out.zones[z.id]; return { id: `z:${z.id}`, x: r.x, y: r.y, w: Math.min(r.w, labelW(z.label ?? z.id, ZONE_PAD) - 12), h: ZONE_PAD.top - 8 }; });
    // BUG-81: the open group's frame title (its label and node count, at the frame's top left) is kept clear like a zone label
    if (frame) {
      const r = out.nodes[frame.id], text = g.list.find((x) => x.id === open).label;
      labels.push({ id: `f:${frame.id}`, x: r.x, y: r.y, w: Math.min(r.w, labelW(text, FRAME_PAD) - 12), h: FRAME_PAD.top - 2 });
    }
    const obstacles = [...boxes, ...labels];
    const keepOff = (a, b) => ({ others: obstacles.filter((r) => r.id !== a && r.id !== b), own: boxes.filter((r) => r.id === a || r.id === b),
      grow: LINE_CLEAR + (PEER_GAP * (pairs.get(`${a}>${b}`).size - 1)) / 2 });
    const used = new Map();
    const lines = ends.map(([a, b], i) => {
      const l = { key: keys[i], a, b, ...lineSides(out.nodes[a], out.nodes[b], keepOff(a, b)), t: [0, 0], detour: false };
      if (l.hits) {
        // BUG-113-ng0: a line an earlier packing found its sides for keeps them (the widening moves the boxes and rarely the cheapest
        // sides), so the search over all sixteen pairs of sides is not run again for it in each pass
        const was = sideMemo.get(l.key);
        if (was) { l.s = [...was]; l.how = 'detour'; l.detour = true; }
        else {
          const d = route(SIDES.map((side) => ({ p: sidePoint(out.nodes[a], side), side })), SIDES.map((side) => ({ p: sidePoint(out.nodes[b], side), side })), boxes, labels, new Map());
          if (d) { l.s = [d.start.side, d.goal.side]; l.how = 'detour'; l.detour = true; sideMemo.set(l.key, [...l.s]); }
        }
      }
      return l;
    });
    // the lines on one side of one box meet it at distinct ports (fan-in): spread along the side in the order of their other ends,
    // PORT_STEP apart where the side is long enough, else three quarters of the side shared out (PORT_MIN at the least, unless
    // that would run past a twentieth of the side from its corners)
    const bySide = new Map();
    for (const l of lines) for (const end of [0, 1]) {
      const k = `${end ? l.b : l.a}\0${l.s[end]}`;
      if (!bySide.has(k)) bySide.set(k, []);
      bySide.get(k).push({ l, end });
    }
    for (const [k, list] of [...bySide.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
      if (list.length < 2) continue;
      const [id, side] = k.split('\0'), r = out.nodes[id], vertical = side === 'l' || side === 'r', len = vertical ? r.h : r.w;
      const other = ({ l, end }) => { const o = out.nodes[end ? l.a : l.b]; return vertical ? o.y + o.h / 2 : o.x + o.w / 2; };
      list.sort((x, y) => other(x) - other(y) || (x.l.key < y.l.key ? -1 : 1) || x.end - y.end);
      // a pair drawn as several lines (one per relation type) takes PEER_GAP per extra line, the viewer setting them apart along
      // the side; the gaps between the ports share out what is left of three quarters of the side
      const w = list.map(({ l }) => PEER_GAP * (pairs.get(l.key).size - 1)), W = w.reduce((s, x) => s + x, 0), n = list.length;
      const gap = Math.min(Math.max(Math.min(PORT_STEP, (len * 0.75 - W) / n), PORT_MIN), Math.max(1, (len * 0.9 - W) / (n - 1)));
      // BUG-74-ng0: two direct lines to the same other box (the two directions of a pair) leave neighbouring ports and run side by
      // side across the gap; ports a gap apart along a side the lines meet at a shallow angle put them only gap * sin(angle)
      // apart, too close for a count badge on one to keep off the other. Such neighbours are set PAIR_GAP / sin(angle) apart (the
      // angle of the line between the middles of the two sides it joins), as far as the side has the room (nine tenths of it, the
      // extra shared out in proportion)
      const otherBox = ({ l, end }) => (end ? l.a : l.b);
      const extra = list.map((e, j) => {
        if (!j || otherBox(e) !== otherBox(list[j - 1]) || e.l.detour || list[j - 1].l.detour) return 0;
        const p = sidePoint(r, side), q = sidePoint(out.nodes[otherBox(e)], e.l.s[1 - e.end]), dx = q.x - p.x, dy = q.y - p.y;
        const sin = Math.abs(vertical ? dx : dy) / (Math.hypot(dx, dy) || 1);
        return Math.max(0, PAIR_GAP / Math.max(sin, 0.25) - gap);
      });
      const E = extra.reduce((s, x) => s + x, 0), room = Math.max(0, len * 0.9 - W - gap * (n - 1)), fit = E > room ? room / E : 1;
      let x = -(W + gap * (n - 1) + E * fit) / 2;
      list.forEach(({ l, end }, j) => { x += extra[j] * fit; l.t[end] = (x + w[j] / 2) / len; x += w[j] + gap; });
    }
    const detours = [], unrouted = [], pending = [];
    // BUG-74-ng0: the drawn points of the lines decided so far, whose tracks a direct line keeps off, and of the direct lines among
    // them, whose tracks a late detour keeps off
    const tracks = [], directs = [], drawnAt = new Map();
    const drawDirect = (l, p, q, m) => {
      out.edges[l.key] = { sections: [{ startPoint: p, endPoint: q, ...(m ? { bendPoints: [pt(m)] } : {}) }] };
      const pts = curvePoints(p, q, m && pt(m));
      drawnAt.set(l.key, directs.length);
      tracks.push(pts); directs.push(pts);
    };
    const detourOf = (l, d) => { const pts = d.pts.map(pt); return { key: l.key, pts, orig: pts, keep: keepOff(l.a, l.b) }; };
    // first the detours of the lines no direct curve keeps clear of the boxes, set out in lanes ...
    for (const l of lines) {
      const p = pt(sidePoint(out.nodes[l.a], l.s[0], l.t[0])), q = pt(sidePoint(out.nodes[l.b], l.s[1], l.t[1]));
      const c = l.detour ? null : bowLine(p, q, keepOff(l.a, l.b), bowSense(l.how));
      if (c && !c.hits) { pending.push({ l, p, q }); continue; }
      const d = route([{ p, side: l.s[0] }], [{ p: q, side: l.s[1] }], boxes, labels, used);
      if (d) detours.push(detourOf(l, d));
      else {
        // BF8.26: no route where the direct curve still hits a box: the curve is kept, and the line is recorded (`unrouted`)
        const fall = c ?? bowLine(p, q, keepOff(l.a, l.b), 0);
        if (fall.hits) unrouted.push(l.key);
        drawDirect(l, p, q, fall.mid);
      }
    }
    let demands = laneDetours(detours, obstacles);
    tracks.push(...detours.map((d) => d.pts));
    // ... then the direct lines, in key order, each bowed off the tracks of the lines before it; one no bow keeps off them takes a
    // detour where one exists (BUG-74-ng0), and the detours are set out in lanes again with it
    let late = 0;
    for (const { l, p, q } of pending) {
      const c = bowLine(p, q, keepOff(l.a, l.b), bowSense(l.how), tracks);
      // (a late detour does not shun the channels the detours before it run along: the lanes set it apart from them)
      const d = c.tracks ? route([{ p, side: l.s[0] }], [{ p: q, side: l.s[1] }], boxes, labels, new Map(), directs) : null;
      if (d) { const r = detourOf(l, d); detours.push(r); tracks.push(r.pts); late++; } else drawDirect(l, p, q, c.mid);
    }
    if (late) {
      detours.sort((u, v) => (u.key < v.key ? -1 : 1));
      for (const d of detours) d.pts = d.orig;
      demands = laneDetours(detours, obstacles);
    }
    // the drawing of the packing the widening settles on (run once, on the last packing): the bows set again, the track repair,
    // the detours written out, the count badges. (P20-R6: none of it feeds the lane demand a widening pass reads, so a packing the
    // widening goes on from does none of it)
    // BUG-87-ng0: `beat`, when given, is the crowding of a drawing this one is compared with: one that holds more than RESIDUE_SLACK
    // over it after the passes before the residue pass is not taken further (the crowding it returns is then not final)
    const made = { repairs: 0 };
    const finish = (beat = Infinity) => {
      // BUG-80-ng0: the lanes of the final drawing, set out again with their corners settled (laneDetours' `settle`)
      for (const d of detours) d.pts = d.orig;
      laneDetours(detours, obstacles, true);
      // BUG-77-ng0: the lanes set out again moved detours under direct lines bowed off where they ran before: a direct line on the
      // track of a final detour or of another direct line takes the bow that shares the fewest, in key order
      const othersOf = (i) => [...detours.map((d) => d.pts), ...directs.filter((_, j) => j !== i)];
      const rebow = () => pending.forEach(({ l, p, q }) => {
        const i = drawnAt.get(l.key);
        if (i === undefined) return;
        const others = othersOf(i), now = tracksOf(directs[i], others);
        if (!now) return;
        const c = bowLine(p, q, keepOff(l.a, l.b), bowSense(l.how), others);
        if (c.hits || c.tracks >= now) return;
        out.edges[l.key] = { sections: [{ startPoint: p, endPoint: q, ...(c.mid ? { bendPoints: [pt(c.mid)] } : {}) }] };
        directs[i] = curvePoints(p, q, c.mid && pt(c.mid));
      });
      // BUG-80-ng0: a direct line no bow keeps off a track the lanes moved under it takes a detour, as a late one does before the
      // lanes, and the lanes are set out again with it; the bows are set again after them (up to LATE_ROUNDS times)
      for (let round = 0; round < LATE_ROUNDS; round++) {
        rebow();
        let added = 0;
        for (const { l, p, q } of pending) {
          const i = drawnAt.get(l.key);
          if (i === undefined || !tracksOf(directs[i], othersOf(i))) continue;
          const d = route([{ p, side: l.s[0] }], [{ p: q, side: l.s[1] }], boxes, labels, new Map(), directs.filter((_, j) => j !== i));
          if (!d) continue;
          detours.push(detourOf(l, d)); drawnAt.delete(l.key); directs[i] = []; added++;
        }
        if (!added) break;
        detours.sort((u, v) => (u.key < v.key ? -1 : 1));
        for (const d of detours) d.pts = d.orig;
        laneDetours(detours, obstacles, true);
      }
      rebow();
      const lineOf = new Map(lines.map((l) => [l.key, l]));
      const drawnNow = new Map();
      for (const d of detours) drawnNow.set(d.key, d);
      for (const [k, i] of drawnAt) drawnNow.set(k, { key: k, pts: directs[i], direct: true });
      const othersNow = (k) => { const others = []; for (const [o, v] of drawnNow) if (o !== k) others.push(v.pts); return others; };
      // BUG-84-ng0: the nudge. A detour still running within TRACK_GAP of another line for more than NUDGE_SHARE has each stretch that
      // does moved across itself by the first of NUDGE_STEPS (either way, up or left first) that keeps it off every box and on
      // fewer tracks; in key order, at most NUDGE_ROUNDS times. It moves no port and routes nothing: on the hub fixture it clears
      // most of what the track repair below re-routed (the repair's lines fall from 94 to 19)
      for (let round = 0; round < NUDGE_ROUNDS; round++) {
        let nudged = 0;
        for (const k of [...drawnNow.keys()].sort()) {
          const me = drawnNow.get(k);
          if (me.direct) continue;
          const others = othersNow(k);
          let now = tracksOf(me.pts, others, NUDGE_SHARE), c = now ? cornersOf(me.pts) : null;
          if (!c) continue;
          const l = lineOf.get(k), keep = keepOff(l.a, l.b);
          let moved = false;
          for (let i = 1; i + 2 < c.length && now; i++) {
            const seg = [c[i], c[i + 1]];
            if (!others.some((o) => runAlong(seg, o) > 1 || runAlong(o, seg) > 1)) continue;
            next: for (const step of NUDGE_STEPS) {
              for (const d of [-step, step]) {
                const t = moveStretch(c, i, d);
                if (!t || hitsOf(t, keep)) continue;
                const n = tracksOf(t, others, NUDGE_SHARE);
                if (n >= now) continue;
                c = t; now = n; moved = true; nudged++;
                break next;
              }
            }
          }
          if (moved) me.pts = c;
        }
        if (!nudged) break;
      }
      // BUG-77-ng0 (P20-R5): the lanes keep the detours of one set apart, but a stretch whose corner a neighbouring set's lanes moved
      // can still end on another set's lane, and a direct line no bow keeps off a lane stays on it. Each line still sharing a
      // track with another (in key order) is routed again from its own two ports around the tracks of every other line as drawn
      // (routeDetour's `avoid`), and drawn so when that clears it of every box and shares fewer tracks. BUG-84-ng0: the routing has a
      // lane either side of the tracks it shares (lanesBeside), where the midline of the channel is the shared track, and the
      // repair goes again while it re-routes a line, at most REPAIR_ROUNDS times
      // (BUG-80-ng0: `stats.repairsTried` counts the lines this re-routes, a safety net now: with the settled lanes and the late detours
      // above it re-routes 2 lines over the spoke fixture's 8 states, down from 5 (l25), and 94 over the hub fixture's 16, from 103;
      // BUG-84-ng0: 19 over the hub fixture's, the nudge before it clearing the rest)
      let repairs = 0;
      for (let round = 0; round < REPAIR_ROUNDS; round++) {
        const was = repairs;
        for (const k of [...drawnNow.keys()].sort()) {
          const me = drawnNow.get(k), others = othersNow(k);
          const now = tracksOf(me.pts, others);
          if (!now) continue;
          const l = lineOf.get(k), p = me.pts[0], q = me.pts[me.pts.length - 1];
          const along = others.filter((o) => runAlong(me.pts, o) > TRACK_SHARE || runAlong(o, me.pts) > TRACK_SHARE);
          const d = route([{ p, side: l.s[0] }], [{ p: q, side: l.s[1] }], boxes, labels, new Map(), others, null, lanesBeside(along));
          if (!d) continue;
          const pts = d.pts.map(pt);
          if (hitsOf(pts, keepOff(l.a, l.b)) || tracksOf(pts, others) >= now) continue;
          repairs++;
          if (me.direct) { const r = { key: k, pts }; detours.push(r); drawnNow.set(k, r); } else me.pts = pts;
        }
        if (repairs === was) break;
      }
      made.repairs = repairs; // (BUG-96-ng0: kept with this drawing; the state's stats.repairs is the chosen drawing's, set after the choice)
      if (stats) stats.repairsTried += repairs;
      for (const d of detours) {
        const p = d.pts[0], q = d.pts[d.pts.length - 1], bends = d.pts.slice(1, -1).map(pt);
        // a detour has two or more bend points (one is a direct line's bow): an L-shaped one gets the middle of its last stretch, a
        // straight one (two ports facing each other across a channel the widening opened) its thirds
        if (!bends.length) bends.push(pt({ x: (2 * p.x + q.x) / 3, y: (2 * p.y + q.y) / 3 }), pt({ x: (p.x + 2 * q.x) / 3, y: (p.y + 2 * q.y) / 3 }));
        if (bends.length < 2) bends.push(pt({ x: (bends[0].x + q.x) / 2, y: (bends[0].y + q.y) / 2 }));
        out.edges[d.key] = { sections: [{ startPoint: p, endPoint: q, bendPoints: bends }] };
      }
      const groupIds = new Set(g.list.map((x) => x.id));
      let pills = placeBadges(out.edges, typeN, groupIds, obstacles);
      // BUG-84-ng0: the badge pass. A count badge placeBadges could only put over another line (every point along its own line is on
      // one) is cleared by moving a line: its own, or one that runs under it. Each such line (in key order) tries a stretch moved
      // across itself by BADGE_NUDGES (a detour's stretches that run under a crowded badge), then a route of its own around the
      // others; the first that keeps it off every box, on no more tracks (held to NUDGE_SHARE), under no other line's badge and
      // with a point clear of the other lines and badges for each of its own badges is drawn. The badges are then placed again.
      const crowded = pills.filter((b) => b.lines);
      if (crowded.length) {
        const spreadOf = (k) => (PEER_GAP * (typeN.get(k).size - 1)) / 2;
        const movers = new Set(crowded.map((b) => b.key));
        for (const k of Object.keys(out.edges)) if (crowded.some((b) => b.key !== k && polyEnters(routeDrawn(out.edges[k]), b.r, spreadOf(k)))) movers.add(k);
        let moved = 0;
        for (const k of [...movers].sort()) {
          const l = lineOf.get(k), sec = out.edges[k].sections[0], p = sec.startPoint, q = sec.endPoint, mySpread = spreadOf(k);
          const keys = Object.keys(out.edges).filter((o) => o !== k).sort(), others = keys.map((o) => routeDrawn(out.edges[o]));
          const theirs = pills.filter((b) => b.key !== k), mine = pills.filter((b) => b.key === k);
          const cur = routeDrawn(out.edges[k]), curTracks = tracksOf(cur, others, NUDGE_SHARE);
          // a free point for the badge b along pts: clear of the other badges and of the other lines (counted with their spread)
          const freeAlong = (pts, lens, b) => {
            for (let i = 1; i * BADGE_STEP < 1 - 1e-9; i++) {
              const a = alongPoly(pts, i * BADGE_STEP, lens), x = a.x + a.nx * b.off, y = a.y + a.ny * b.off;
              const r = { x: x - b.w / 2, y: y - BADGE_H / 2, w: b.w, h: BADGE_H };
              if (!theirs.some((o) => pillOverlap(r, o.r, BADGE_GAP) > 0) && !keys.some((o, j) => polyEnters(others[j], r, spreadOf(o)))) return true;
            }
            return false;
          };
          const fits = (pts) => {
            if (hitsOf(pts, keepOff(l.a, l.b)) || tracksOf(pts, others, NUDGE_SHARE) > curTracks) return false;
            const bb = bboxOf(pts), lens = stretchLens(pts);
            return !theirs.some((b) => polyEnters(pts, b.r, mySpread, bb)) && mine.every((b) => freeAlong(pts, lens, b));
          };
          let pick = null;
          const c = (sec.bendPoints ?? []).length > 1 ? cornersOf(cur) : null;
          if (c && c.length >= 4) {
            const under = [];
            for (let i = 1; i + 2 < c.length; i++) if (crowded.some((b) => polyEnters([c[i], c[i + 1]], b.r, mySpread))) under.push(i);
            find: for (const step of BADGE_NUDGES) {
              for (const i of under) {
                for (const d of [-step, step]) {
                  const t = moveStretch(c, i, d);
                  if (t && fits(t)) { pick = { startPoint: p, endPoint: q, bendPoints: t.slice(1, -1) }; break find; }
                }
              }
            }
          }
          if (!pick) {
            const d = route([{ p, side: l.s[0] }], [{ p: q, side: l.s[1] }], boxes, labels, new Map(), others);
            if (d) {
              const bends = d.pts.map(pt).slice(1, -1);
              if (!bends.length) bends.push(pt({ x: (2 * p.x + q.x) / 3, y: (2 * p.y + q.y) / 3 }), pt({ x: (p.x + 2 * q.x) / 3, y: (p.y + 2 * q.y) / 3 }));
              if (bends.length < 2) bends.push(pt({ x: (bends[0].x + q.x) / 2, y: (bends[0].y + q.y) / 2 }));
              const s = { startPoint: p, endPoint: q, bendPoints: bends };
              if (fits(routeDrawn({ sections: [s] }))) pick = s;
            }
          }
          if (!pick) continue;
          out.edges[k] = { sections: [pick] };
          moved++;
        }
        if (moved) {
          for (const r of Object.values(out.edges)) delete r.badges;
          pills = placeBadges(out.edges, typeN, groupIds, obstacles);
        }
      }
      // BUG-87-ng0: the residue pass. What the passes above leave (a badge over another line, a pair of aggregated lines on one track)
      // is taken line by line: each line involved (in key order) has each stretch moved across itself a pixel at a time, the
      // nearest first, and the first move that keeps it off every box and lowers the crowding of the drawing (the badges placed
      // again for it) is drawn; a move that lowers nothing is undone. At most RESIDUE_ROUNDS rounds.
      const aggOf = new Map(); // (BUG-93-ng0: kept per key: the pair loops below ask for each key again and again)
      const isAgg = (k) => {
        let v = aggOf.get(k);
        if (v === undefined) { const [a, b] = k.split('>'); v = groupIds.has(a) || groupIds.has(b); aggOf.set(k, v); }
        return v;
      };
      // (BUG-93-ng0: `most`, when a caller only compares the count with a number, stops the search at one over it)
      const sharedWith = (k, pts, keys, all, bbs = null, most = Infinity) => {
        if (!isAgg(k)) return [];
        const bb = boxOfPts(pts), out2 = [];
        for (let j = 0; j < keys.length && out2.length <= most; j++) {
          const o = keys[j];
          if (o !== k && isAgg(o) && bboxNear(bb, bbs ? bbs[j] : boxOfPts(all[j]), TRACK_GAP) && tracksOf(pts, [all[j]])) out2.push(o);
        }
        return out2;
      };
      // (BUG-93-ng0: the pairs on one track of the whole drawing, worked out again only when a line was drawn another way since the last
      // sweep: the crowding check, each round's movers and the count at the end all ask for it of the same drawing)
      let sweep = null;
      const sweepNow = () => {
        const ks = Object.keys(out.edges).sort(), secs = ks.map((o) => out.edges[o].sections[0]);
        if (sweep && sweep.ks.length === ks.length && ks.every((o, i) => o === sweep.ks[i] && secs[i] === sweep.secs[i])) return sweep;
        const al = ks.map((o) => routeDrawn(out.edges[o])), bbs = al.map(boxOfPts);
        sweep = { ks, secs, al, bbs, shared: ks.map((k, i) => sharedWith(k, al[i], ks, al, bbs).length) };
        return sweep;
      };
      // BUG-99-ng0: the prune compares like with like: the drawing is counted by crowdingOf, the measure `beat` is in and the drawings
      // are chosen by (its badges are placed, so it reads as it stands), not by the residue pass's own count (the badges' lines
      // counted with the viewer's spread, the sweep's tracks at 10px), which reads higher than the final measure at the margins
      if (beat < Infinity) {
        const crowd0 = crowdingOf(out.edges, typeN, (id) => groupIds.has(id));
        const c0 = crowd0.shared.length + crowd0.under.length;
        const slack = stats && stats.slack !== undefined ? stats.slack : RESIDUE_SLACK; // (`stats.slack`: a check's own slack)
        // (`stats.prunes`: each prune decided, with the residue pass's own count of the drawing, the one the prune was made on before)
        if (stats) (stats.prunes ??= []).push({ crowd: c0, legacy: pills.reduce((n, b) => n + b.lines, 0) + sweepNow().shared.reduce((n, c) => n + c, 0) / 2, beat, slack });
        if (c0 > beat + slack) return c0;
      }
      let evals = 0; // the badge placements the residue pass makes, at most RESIDUE_EVALS
      for (let round = 0; round < RESIDUE_ROUNDS; round++) {
        const { ks: keys, al: all, shared } = sweepNow();
        const movers = new Set();
        for (const b of pills) {
          if (!b.lines) continue;
          movers.add(b.key);
          keys.forEach((o, j) => { if (o !== b.key && polyEnters(all[j], b.r, (PEER_GAP * (typeN.get(o).size - 1)) / 2)) movers.add(o); });
        }
        keys.forEach((k, i) => { if (shared[i]) movers.add(k); });
        if (!movers.size) break;
        const total = (ps) => ps.reduce((n, b) => n + b.lines, 0);
        let better = 0;
        for (const k of [...movers].sort()) {
          const sec = out.edges[k].sections[0], l = lineOf.get(k);
          const bent = (sec.bendPoints ?? []).length;
          let c = bent > 1 ? cornersOf(routeDrawn(out.edges[k])) : null;
          if (bent > 1 && (!c || c.length < 4)) continue;
          const kp = keepOff(l.a, l.b), keep = { ...kp, grow: kp.grow - LINE_CLEAR + 1 }; // (the least clearance off the boxes: the spread and a pixel)
          const live = () => {
            const ks = Object.keys(out.edges).sort(), al = ks.map((o) => routeDrawn(out.edges[o]));
            const bbs = al.map(boxOfPts), sp = ks.map((o) => (PEER_GAP * (typeN.get(o).size - 1)) / 2);
            return { ks, al, bbs, sp, mine: sharedWith(k, routeDrawn(out.edges[k]), ks, al, bbs).length };
          };
          let cur = live(), score = total(pills) + cur.mine, old = routeDrawn(out.edges[k]), bb0 = bboxOf(old);
          let hits = hitsOf(old, keep), was = out.edges[k], badges = Object.fromEntries(Object.entries(out.edges).map(([o, r]) => [o, r.badges]));
          // draws the line k as `next` (a section) when that keeps it off the boxes and lowers the crowding of the drawing
          const attempt = (next) => {
            out.edges[k] = { sections: [next] };
            const np = routeDrawn(out.edges[k]), nb = bboxOf(np), nl = stretchLens(np), sp = (PEER_GAP * (typeN.get(k).size - 1)) / 2;
            let ok = false, fresh = null;
            if (hitsOf(np, keep) <= hits) {
              const near = sharedWith(k, np, cur.ks, cur.al, cur.bbs, cur.mine).length; // (held to cur.mine + 1: it is only set against cur.mine)
              // cheap first: the move has to clear a crowded badge (of its own line: a point along it clear of the others) or
              // lower the pairs on one track, before the badges are placed again
              const clears = near < cur.mine || pills.some((b) => {
                if (!b.lines) return false;
                if (b.key !== k) return polyEnters(old, b.r, sp, bb0) && !polyEnters(np, b.r, sp, nb);
                for (let f = 1; f * BADGE_STEP < 1 - 1e-9; f++) {
                  const a = alongPoly(np, f * BADGE_STEP, nl), x = a.x + a.nx * b.off, y = a.y + a.ny * b.off;
                  const r = { x: x - b.w / 2, y: y - BADGE_H / 2, w: b.w, h: BADGE_H };
                  if (!cur.ks.some((o, j) => o !== k && polyEnters(cur.al[j], r, cur.sp[j], cur.bbs[j]))) return true;
                }
                return false;
              });
              if (clears && near <= cur.mine && evals < RESIDUE_EVALS) {
                evals++;
                for (const r of Object.values(out.edges)) delete r.badges;
                fresh = placeBadges(out.edges, typeN, groupIds, obstacles);
                ok = total(fresh) + near < score;
              }
            }
            if (ok) {
              pills = fresh; cur = live(); old = routeDrawn(out.edges[k]); bb0 = bboxOf(old); hits = hitsOf(old, keep); was = out.edges[k];
              badges = Object.fromEntries(Object.entries(out.edges).map(([o, r]) => [o, r.badges])); score = total(pills) + cur.mine; better++;
              return true;
            }
            out.edges[k] = was;
            for (const [o, bd] of Object.entries(badges)) { if (bd) out.edges[o].badges = bd; else delete out.edges[o].badges; }
            return false;
          };
          if (bent <= 1) {
            // a direct line (straight or bowed): bowed, further each time, to either side, the nearest bow that helps
            const p = sec.startPoint, q = sec.endPoint, L = Math.hypot(q.x - p.x, q.y - p.y);
            if (L < 1) continue;
            const mid = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }, nx = (q.y - p.y) / L, ny = -(q.x - p.x) / L;
            const base = bent ? (sec.bendPoints[0].x - mid.x) * nx + (sec.bendPoints[0].y - mid.y) * ny : 0;
            find: for (let step = BOW_STEP; step <= BOW_REACH; step += BOW_STEP) {
              for (const d of [-step, step]) {
                const dev = base + d;
                if (attempt({ startPoint: p, endPoint: q, bendPoints: [pt({ x: mid.x + nx * dev, y: mid.y + ny * dev })] })) break find;
              }
            }
            continue;
          }
          for (let i = 1; i + 2 < c.length && score; i++) {
            let done = false;
            for (let step = 1; step <= RESIDUE_REACH && !done; step++) {
              for (const d of [-step, step]) {
                const t = moveStretch(c, i, d);
                if (!t) continue;
                if (attempt({ startPoint: sec.startPoint, endPoint: sec.endPoint, bendPoints: t.slice(1, -1) })) { c = t; done = true; break; }
              }
            }
          }
        }
        if (!better) break;
      }
      // the crowding left, counted as the tests count it (BUG-94-ng0: crowdingOf, one definition of a crowding for the choice between
      // drawings and for the assertions: a badge pill over the raw line of another, a pair of aggregated lines sharing a track)
      const left = crowdingOf(out.edges, typeN, (id) => groupIds.has(id));
      return left.shared.length + left.under.length;
    };
    return { out, unrouted, demands, obstacles, finish, made };
  };
  // P20-R6: a state packs again only while lane demand remains and the widening grows a gap; `stats`, an object of the caller's,
  // is given the passes made and the lane demand (the channels short of their lanes) each left. A rule that stopped once the
  // demand did not shrink, keeping the last or the least-demand packing, saved 4 of the hub fixture's 61 passes but put 3 or 6
  // crowdings back into l20's spoke fixture: a pass whose count of short channels grows still widens the gaps a later one needs
  let wide = new Map(), drawn = draw(wide);
  const drawnAll = [drawn];
  const demand = [drawn.demands.length];
  const baseH = Math.max(0, ...Object.values(drawn.out.zones).map((z) => z.y + z.h));
  const rowRoom = Math.floor(growth * baseH);
  if (capFlag) capFlag.baseH = baseH;
  for (let pass = 0; pass < WIDEN_PASSES && drawn.demands.length; pass++) {
    // (the open frame's title, which the lines keep clear of, is no box a channel's free width is measured to: counted as one, it
    // widened the gaps under a tighter growth cap into a taller state than a looser cap drew, against l27b)
    const next = widen(wide, drawn.demands, bandsOf(), drawn.obstacles.filter((r) => !r.id.startsWith('f:')), heldOf(), rowRoom);
    if (!next) break;
    wide = next;
    drawn = draw(wide);
    drawnAll.push(drawn);
    demand.push(drawn.demands.length);
  }
  if (stats) Object.assign(stats, { passes: demand.length, demand, baseHeight: baseH });
  // BUG-87-ng0: the demand a pass leaves does not fall from pass to pass (the hub fixture's notifications-inbox state: 12, 4, 2, 9), and
  // the last drawing is not always the least crowded. When it holds a crowding, the passes before it are drawn too (the later
  // first) and the one with the fewest crowdings (crowdingOf, the measure the tests assert) is the state, the later on a tie; a
  // state with none is drawn as it was
  // (BUG-99-ng0: `stats.exhaustive`, set by a caller, takes every drawing through the residue pass whatever it holds, and `stats.passCrowding`
  // is then the crowding each pass finished with, by pass: the check that the prune of finish loses no drawing the measure prefers)
  const all = !!(stats && stats.exhaustive);
  let crowd = drawn.finish();
  const passCrowding = [];
  passCrowding[drawnAll.length - 1] = crowd;
  for (let i = drawnAll.length - 2; (all || crowd) && i >= 0; i--) {
    const c = drawnAll[i].finish(all ? Infinity : crowd);
    passCrowding[i] = c;
    if (c < crowd) { drawn = drawnAll[i]; crowd = c; }
  }
  // BUG-112-ng0: a chosen drawing that still holds a crowding is widened further (WIDEN_EXTRA more passes, from the last pass drawn):
  // the channels the last pass left short of lanes are what the crowding is made of (the hub fixture's shared and user-onboarding
  // states, a channel of five lines within 18px), and a later pass can leave none. Each is finished against the best so far and
  // taken only when it holds fewer crowdings; a state with none does not come here, so its drawing and its work are as before
  let last = drawnAll[drawnAll.length - 1];
  for (let extra = 0; crowd && extra < WIDEN_EXTRA && last.demands.length; extra++) {
    const next = widen(wide, last.demands, bandsOf(), last.obstacles.filter((r) => !r.id.startsWith('f:')), heldOf(), rowRoom);
    if (!next) break;
    wide = next;
    last = draw(wide);
    drawnAll.push(last);
    demand.push(last.demands.length);
    const c = last.finish(all ? Infinity : crowd);
    passCrowding[drawnAll.length - 1] = c;
    if (c < crowd) { drawn = last; crowd = c; }
  }
  if (stats && demand.length > stats.passes) Object.assign(stats, { passes: demand.length, demand });
  if (all) stats.passCrowding = passCrowding;
  // BUG-100-ng0: with `exhaustive`, every drawing is finished, so each pass's drawn output and its repairs are reported by pass: the
  // check that `stats.repairs` is the repairs of the drawing whose output is the layout returned
  if (all) { stats.passRepairs = drawnAll.map((d) => d.made.repairs); stats.passOut = drawnAll.map((d) => d.out); }
  const { out, unrouted } = drawn;
  if (stats) stats.crowding = crowd; // BUG-94-ng0: the crowding of the chosen drawing, counted by crowdingOf
  if (stats) stats.repairs = drawn.made.repairs; // BUG-96-ng0: the chosen drawing's repairs; `repairsTried` counts every drawing finished
  return { nodes: sorted(out.nodes), zones: sorted(out.zones), edges: sorted(out.edges), ...(unrouted.length ? { unrouted: unrouted.sort() } : {}) };
}

// BUG-94-ng0: the one definition of a crowding, used by the layout to choose between its drawings and by the tests to assert on them.
// The points a state's route is drawn through: one bend point is the quadratic through that midpoint, sampled in 64 chords; any
// other section is the polyline through its points.
export const routePts = (route) => route.sections.flatMap((s) => {
  const b = s.bendPoints ?? [], p = s.startPoint, q = s.endPoint;
  if (b.length !== 1) return [p, ...b, q];
  const c = { x: 2 * b[0].x - (p.x + q.x) / 2, y: 2 * b[0].y - (p.y + q.y) / 2 };
  return Array.from({ length: 65 }, (_, i) => { const t = i / 64, u = 1 - t; return { x: u * u * p.x + 2 * u * t * c.x + t * t * q.x, y: u * u * p.y + 2 * u * t * c.y + t * t * q.y }; });
});
// whether segment p-q runs inside rectangle r shrunk by 1px (touching or running along a side is not)
export const segInside = (p, q, r) => {
  const x0 = r.x + 1, y0 = r.y + 1, x1 = r.x + r.w - 1, y1 = r.y + r.h - 1, dx = q.x - p.x, dy = q.y - p.y;
  let t0 = 0, t1 = 1;
  for (const [pp, qq] of [[-dx, p.x - x0], [dx, x1 - p.x], [-dy, p.y - y0], [dy, y1 - p.y]]) {
    if (pp === 0) { if (qq < 0) return false; continue; }
    const t = qq / pp;
    if (pp < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return t1 - t0 > 1e-9;
};
const nearestDir = (pt, segs) => {
  let best = Infinity, dir = null;
  for (const [p, q] of segs) {
    const dx = q.x - p.x, dy = q.y - p.y, L2 = dx * dx + dy * dy;
    if (!L2) continue;
    const t = Math.max(0, Math.min(1, ((pt.x - p.x) * dx + (pt.y - p.y) * dy) / L2));
    const d = Math.hypot(pt.x - (p.x + t * dx), pt.y - (p.y + t * dy));
    if (d < best) { best = d; dir = { x: dx / Math.sqrt(L2), y: dy / Math.sqrt(L2) }; }
  }
  return { d: best, dir };
};
// the length of line `a` that runs along line `b`: within `near` px of it and heading the same way or the opposite way (within
// about 15 degrees), sampled every 1px along `a` - a crossing is not a shared stretch, however shallow its angle
export const sharedLength = (a, b, near = 3) => {
  let len = 0;
  // BUG-86-ng0: a sample is a hit only within `near` of b, so only the segments of b whose box, grown by `near`, meets the box of the
  // segment of a being sampled can be the nearest one that counts: the same length for a fraction of the work
  const bsegs = b.slice(1).map((q, i) => [b[i], q]);
  for (let i = 1; i < a.length; i++) {
    const p = a[i - 1], q = a[i], L = Math.hypot(q.x - p.x, q.y - p.y), n = Math.max(1, Math.ceil(L));
    if (!L) continue;
    const x0 = Math.min(p.x, q.x) - near, x1 = Math.max(p.x, q.x) + near, y0 = Math.min(p.y, q.y) - near, y1 = Math.max(p.y, q.y) + near;
    const segs = bsegs.filter(([r, t]) => Math.max(r.x, t.x) >= x0 && Math.min(r.x, t.x) <= x1 && Math.max(r.y, t.y) >= y0 && Math.min(r.y, t.y) <= y1);
    if (!segs.length) continue;
    const ux = (q.x - p.x) / L, uy = (q.y - p.y) / L;
    for (let s = 0; s < n; s++) {
      const t = (s + 0.5) / n, hit = nearestDir({ x: p.x + t * (q.x - p.x), y: p.y + t * (q.y - p.y) }, segs);
      if (hit.d < near && Math.abs(ux * hit.dir.x + uy * hit.dir.y) > 0.966) len += L / n;
    }
  }
  return len;
};
export const CROWD_SHARE = 12; // px: two aggregated lines running along each other for more than this share a track
// The crowding of a group state: the pairs of aggregated lines (one end a group) that share a track - one runs along the other
// for more than CROWD_SHARE px (sharedLength) - and the count badges over a line that is not theirs - the whole pill (badgeWidth
// by BADGE_H, centred on the badge point) over the raw drawn line (segInside). `edges` is the state's routes (with their
// badges), `typeN` the relations of each line per type (key -> Map(type -> count)), `isGroup` whether an id is a group.
// Returns { missing, shared, under }: the lines and badges with no route or point, and one entry per crowding.
export function crowdingOf(edges, typeN, isGroup) {
  const keys = [...typeN.keys()];
  const pts = new Map(keys.map((k) => [k, edges[k] ? routePts(edges[k]) : null]));
  const missing = keys.filter((k) => !pts.get(k)).sort();
  const agg = keys.filter((k) => k.split('>').some(isGroup)).sort();
  const boxes = new Map(agg.filter((k) => pts.get(k)).map((k) => [k, bboxOf(pts.get(k))]));
  const shared = [];
  for (let i = 0; i < agg.length; i++) {
    const a = pts.get(agg[i]);
    if (!a) continue;
    for (let j = i + 1; j < agg.length; j++) {
      const b = pts.get(agg[j]);
      if (!b || !bboxNear(boxes.get(agg[i]), boxes.get(agg[j]), 3)) continue; // (sharedLength is 0 for lines whose boxes are further than its `near` apart)
      const s = Math.max(sharedLength(a, b), sharedLength(b, a));
      if (s > CROWD_SHARE) shared.push(`${agg[i]} / ${agg[j]} (${s.toFixed(0)}px)`);
    }
  }
  const under = [];
  for (const [k, types] of typeN) {
    const [a, b] = k.split('>');
    if (!pts.get(k)) continue;
    for (const [type, count] of types) {
      if (count === 1 && !isGroup(a) && !isGroup(b)) continue; // one relation between two nodes is drawn as itself, with no badge
      const p = edges[k].badges && edges[k].badges[type];
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) { missing.push(`${k} ${type} badge`); continue; }
      const w = badgeWidth(count), pill = { x: p.x - w / 2, y: p.y - BADGE_H / 2, w, h: BADGE_H };
      for (const [o, q] of pts) if (o !== k && q && q.slice(1).some((r, i) => segInside(q[i], r, pill))) under.push(`${k} ${type} over ${o}`);
    }
  }
  return { missing, shared, under };
}

// BUG-69-v3w: the count badges of a group state. The viewer draws a count in a pill (BADGE_H tall, 10px plus BADGE_CHAR a digit wide)
// on every line that is not one relation between two shown nodes; at the middle of each line the pills near a hub piled on each
// other. Each such line of a route (one per relation type, the viewer setting them PEER_GAP apart across the route in type order)
// gets the point its badge is drawn at, written as route.badges = {type: {x, y}}: the heaviest lines first (then key, type), each
// on a point along its line - the middle, then BADGE_STEP of its length either way, out to BADGE_STEP from its ends (BUG-77-ng0,
// P20-R5: out to a tenth, a line through a crowded channel had no point clear of its neighbours, where its stretches near its
// ports are) - whose pill keeps BADGE_GAP off every pill placed before it: of those, the one over the fewest other lines of the
// state (BUG-74-ng0: a pill sitting on another line reads as that line's count; a line counted with the width the viewer spreads its
// types over), then over the fewest of their middle lines, then off the boxes and zone labels, then the nearest the middle; failing
// any clear of the pills, the one overlapping them least. BUG-81: a point clear of the boxes, zone labels and the open frame's title
// is taken first (moving a pill placed before when that clears one), and a pill on a box costs as much as a pill on another line:
// the points are ranked by the lines and boxes they sit on together, then as above, and a pill's `lines` counts both, so the
// residue pass moves a line to clear a pill off a box as it does to clear it off another line. A point is the route's (a bowed line's drawn curve, a detour's polyline)
// at that share of its length, moved across it by the type's offset, as the viewer moves the line.
export const BADGE_H = 17;
const BADGE_CHAR = 6.4;
export const BADGE_GAP = 4;
const BADGE_STEP = 0.02;
export const BADGE_SHIFT = 3; // px: a badge may sit this far (or twice) across its line, never off it (BADGE_H / 2 keeps the line under the pill)
const BADGE_SHIFTS = [0, BADGE_SHIFT, -BADGE_SHIFT, 2 * BADGE_SHIFT, -2 * BADGE_SHIFT];
export const badgeWidth = (count) => 10 + BADGE_CHAR * String(count).length; // the viewer's drawAgg pill
function routeDrawn(route) {
  const s = route.sections[0], b = s.bendPoints ?? [];
  return b.length === 1 ? curvePoints(s.startPoint, s.endPoint, b[0]) : [s.startPoint, ...b, s.endPoint];
}
// the point at share f of the length of polyline pts, and the left normal of its stretch there
// (BUG-81-ng0: `lens`, the lengths of its stretches, when the caller asks for many points along one line)
const stretchLens = (pts) => pts.slice(1).map((q, i) => Math.hypot(q.x - pts[i].x, q.y - pts[i].y));
function alongPoly(pts, f, lens = stretchLens(pts)) {
  let left = lens.reduce((s, l) => s + l, 0) * f;
  for (let i = 0; i < lens.length; i++) {
    if (left <= lens[i] || i === lens.length - 1) {
      const p = pts[i], q = pts[i + 1], L = lens[i] || 1, t = Math.min(1, left / L);
      return { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t, nx: -(q.y - p.y) / L, ny: (q.x - p.x) / L };
    }
    left -= lens[i];
  }
  return { x: pts[0].x, y: pts[0].y, nx: 0, ny: 0 };
}
const pillOverlap = (a, b, g) => Math.max(0, Math.min(a.x + a.w + g, b.x + b.w) - Math.max(a.x - g, b.x)) * Math.max(0, Math.min(a.y + a.h + g, b.y + b.h) - Math.max(a.y - g, b.y));
// BUG-93-ng0: a point a badge may take, what it costs (the lines it sits on, their middle lines, the boxes) worked out when first read
class Point {
  constructor(x, y, r, key, tests) { this.x = x; this.y = y; this.r = r; this.key = key; this.tests = tests; this.l = -1; this.m = -1; this.b = -1; }
  get lines() { return this.l < 0 ? (this.l = this.tests.onLines(this.r, this.key)) : this.l; }
  get middles() { return this.m < 0 ? (this.m = this.lines ? this.tests.onMiddles(this.r, this.key) : 0) : this.m; }
  get boxes() { return this.b < 0 ? (this.b = this.tests.onBox(this.r) ? 1 : 0) : this.b; }
}
function placeBadges(edges, typeN, groupIds, obstacles) {
  const want = [];
  for (const key of Object.keys(edges).sort()) {
    const [a, b] = key.split('>'), types = [...typeN.get(key).keys()].sort();
    types.forEach((type, j) => {
      const count = typeN.get(key).get(type);
      if (count === 1 && !groupIds.has(a) && !groupIds.has(b)) return; // drawn as the relation itself, with no badge
      want.push({ key, type, count, off: (j - (types.length - 1) / 2) * PEER_GAP });
    });
  }
  want.sort((u, v) => v.count - u.count || (u.key < v.key ? -1 : u.key > v.key ? 1 : 0) || (u.type < v.type ? -1 : 1));
  const shares = [0.5];
  for (let k = 1; 0.5 - k * BADGE_STEP >= BADGE_STEP - 1e-9; k++) shares.push(0.5 - k * BADGE_STEP, 0.5 + k * BADGE_STEP);
  const placed = []; // [{w, c}] in placing order
  const onBox = (r) => obstacles.some((o) => pillOverlap(r, o, 0) > 0);
  const clash = (r, skip) => placed.reduce((s, o) => s + (o === skip ? 0 : pillOverlap(r, o.c.r, BADGE_GAP)), 0);
  // every line of the state as drawn, and how far the viewer spreads its types across it
  const drawn = Object.keys(edges).sort().map((key) => { const pts = routeDrawn(edges[key]); return { key, pts, bb: bboxOf(pts), spread: (PEER_GAP * (typeN.get(key).size - 1)) / 2 }; });
  // how many other lines a pill sits on, counted with their spread, and how many of their middle lines run inside it (a pill on
  // no line's spread is on no middle line)
  // (BUG-81-ng0: counted in a loop, not a filtered list, for each of the points along each line)
  const count = (r, key, g) => {
    let n = 0;
    for (const d of drawn) if (d.key !== key && polyEnters(d.pts, r, g(d), d.bb)) n++;
    return n;
  };
  const onLines = (r, key) => count(r, key, (d) => d.spread);
  const onMiddles = (r, key) => count(r, key, () => -1);
  const tests = { onLines, onMiddles, onBox };
  // the best of the points that pass `ok`, in the order above (the points come from the middle out), or null
  const best = (cands, ok) => {
    let b = null;
    for (const c of cands) {
      if (ok(c) && (!b || (c.lines + c.boxes - b.lines - b.boxes || c.lines - b.lines || c.middles - b.middles || c.boxes - b.boxes) < 0)) b = c;
      if (b && !b.lines && !b.boxes) break; // (BUG-93-ng0: none is cheaper than this one, and an equal one comes later)
    }
    return b;
  };
  for (const w of want) {
    const pts = routeDrawn(edges[w.key]), bw = badgeWidth(w.count), lens = stretchLens(pts), along = shares.map((f) => alongPoly(pts, f, lens));
    // BUG-81: after every point on the line itself, the same points moved across it by BADGE_SHIFT or twice that, either way (a
    // pill still touching its line): two lines between neighbouring boxes are closer than a pill is tall, and the pill of one can
    // clear the boxes only by moving off the other's
    w.cands = BADGE_SHIFTS.flatMap((shift) => along.map((p) => {
      const x = p.x + p.nx * (w.off + shift), y = p.y + p.ny * (w.off + shift);
      const r = { x: x - bw / 2, y: y - BADGE_H / 2, w: bw, h: BADGE_H };
      // (BUG-93-ng0: what a point costs - the lines it sits on, their middle lines, the boxes - is worked out when first read, and `best`
      // stops at a point that costs nothing: no later point can beat it, a tie going to the earlier. The pick is the same)
      return new Point(x, y, r, w.key, tests);
    }));
    // no free point: a point whose only clash is one pill placed before, when that pill has another point clear of the rest and of
    // this one (two short lines between neighbouring boxes cannot both take the middle). BUG-81: a point clear of the boxes comes
    // first, by moving a pill or not; a point on a box only when none is
    const moved = (clear) => {
      for (const c of w.cands) {
        if (clear && c.boxes) continue;
        const hit = placed.filter((o) => pillOverlap(c.r, o.c.r, BADGE_GAP) > 0);
        if (hit.length !== 1) continue;
        const o = hit[0], free = (c2) => !clash(c2.r, o) && !pillOverlap(c2.r, c.r, BADGE_GAP);
        const move = best(o.w.cands, (c2) => free(c2) && !(clear && c2.boxes));
        if (move) { o.c = move; return c; }
      }
      return null;
    };
    let pick = best(w.cands, (c) => !c.boxes && !clash(c.r)) ?? moved(true) ?? best(w.cands, (c) => !clash(c.r)) ?? moved(false)
      ?? w.cands.reduce((m, c) => (clash(c.r) < clash(m.r) ? c : m));
    // BUG-84-ng0: a free point still on another line, where a point on fewer lines is taken by one pill placed before: that pill
    // moves to another of its points clear of the rest and of this one, and on no more lines than where it was (the better
    // points first). (BUG-81: neither pill moves onto more boxes than it sat on)
    if (pick.lines && !clash(pick.r)) {
      const worse = (a, b) => (a.lines - b.lines || a.middles - b.middles || a.boxes - b.boxes) > 0;
      const better = w.cands.filter((c) => worse(pick, c) && c.boxes <= pick.boxes).sort((a, b) => a.lines - b.lines || a.middles - b.middles || a.boxes - b.boxes);
      for (const c of better) {
        const hit = placed.filter((o) => pillOverlap(c.r, o.c.r, BADGE_GAP) > 0);
        if (hit.length !== 1) continue;
        const o = hit[0], move = best(o.w.cands, (c2) => !clash(c2.r, o) && !pillOverlap(c2.r, c.r, BADGE_GAP) && !worse(c2, o.c) && c2.boxes <= o.c.boxes);
        if (move) { o.c = move; pick = c; break; }
      }
    }
    placed.push({ w, c: pick });
  }
  for (const { w, c } of placed) {
    const route = edges[w.key];
    route.badges = { ...(route.badges ?? {}), [w.type]: { x: r2(c.x), y: r2(c.y) } };
  }
  for (const route of Object.values(edges)) {
    if (route.badges) route.badges = Object.fromEntries(Object.keys(route.badges).sort().map((t) => [t, route.badges[t]]));
  }
  // (BUG-84-ng0) the pills as placed, and how many other lines and boxes each sits on (BUG-81), for the badge pass of the drawing
  return placed.map(({ w, c }) => ({ key: w.key, type: w.type, off: w.off, w: badgeWidth(w.count), r: c.r, lines: c.lines + c.boxes }));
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

async function layoutEr(model, seed, stats) {
  const entities = [...(model.entities ?? [])].sort(byId);
  const sizes = { entities: new Map(entities.map((e) => [e.id, entitySize(e)])) };
  const sides = portSides(model);
  const keyed = relationKeys(model);
  const seeded = entities.some((e) => seedRect(seed.entities[e.id]));
  const pinned = new Set(entities.filter((e) => seed.entities[e.id]?.pinned === true && seedRect(seed.entities[e.id])).map((e) => e.id));
  let rects;
  let routes;

  if (!seeded) {
    const { abs, routes: elkRoutes } = await elkErLayout(model, sizes, sides, stats);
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
 * @param {{layout?: object, stats?: {freshElkRuns?: number, erPasses?: number}}} [opts] layout = a previous architecture.layout.json, used as seeds;
 *   stats = an observer object: stats.freshElkRuns is set to the number of fresh ELK runs a seeded layout needed (BUG-78 check),
 *   stats.erPasses to the number of ELK passes the ER layout ran (BF9-R4)
 * @returns {Promise<object>} the architecture.layout.json content
 */
export async function layoutModel(model, { layout, stats } = {}) {
  const seed = seedOf(layout);
  // a section node (BUG-22-p5e, `parent` set) is listed in its parent's detail panel and drawn in no view, so it takes no
  // room on the graph: no box of its own, and none in its zone
  const sections = new Set((model.nodes ?? []).filter((n) => typeof n?.parent === 'string').map((n) => n.id));
  const drawn = sections.size
    ? { ...model, nodes: model.nodes.filter((n) => !sections.has(n.id)), edges: (model.edges ?? []).filter((e) => !sections.has(e.from) && !sections.has(e.to)) }
    : model;
  if (stats) { stats.freshElkRuns = 0; stats.erPasses = 0; }
  const graph = await layoutGraph(drawn, seed, stats);
  const er = await layoutEr(model, seed, stats);
  const out = { schemaVersion: LAYOUT_SCHEMA_VERSION, graph, er };
  // each model view laid out on its own (BUG-51); a model without views keeps the old three-key file
  if (Array.isArray(model.views) && model.views.length) out.views = await layoutViews(drawn, seed.views, stats);
  return out;
}

// BF8.26: one line per group state of a layout that holds lines no route reached (state.unrouted): the lines keep their direct
// curve and cross a box, which the CLI prints on stderr so it is not silent. Empty when every line found its route.
export function unroutedNotes(layout) {
  const notes = [];
  for (const [view, v] of Object.entries(layout?.views ?? {})) {
    const g = v?.groups;
    if (!g) continue;
    for (const [name, st] of [['overview', g.collapsed], ...Object.entries(g.open ?? {}).map(([id, s]) => [`group ${id} open`, s])]) {
      const u = st?.unrouted;
      if (Array.isArray(u) && u.length) notes.push(`layout: view ${view}, ${name}: ${u.length} line(s) found no route clear of the boxes and cross one: ${u.join(', ')}`);
    }
  }
  return notes;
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
    for (const note of unroutedNotes(out)) console.error(note);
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
