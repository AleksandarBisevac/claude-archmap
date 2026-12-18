// layout/seeded.mjs - the graph layout, fresh or seeded from a previous one: parking in free space, the zones' growth, the
// orthogonal routes of moved edges, and the per-view layouts over a view's projection.
// Part of scripts/layout.mjs (the entry: layoutModel and the CLI; the group states are in group-state.mjs); it never imports the entry.

import {
  isObj, byId, r2, ZONE_PAD, NODE_GAP, GRID, nodeSize, overlaps, contains, growAll, growZone, union, centre, onBorder, section,
  seedRect,
} from './geometry.mjs';
import { elkGraphLayout } from './elk.mjs';
import { zoneLabelW } from './packing.mjs';

// BUG-78: a seeded layout keeps a seed box that still holds its nodes, so a zone never shrinks; a zone whose box is more than
// SPARSE_RATIO times the area of the same zone in a fresh layout of the view is mostly empty, and the view is laid out compactly
// again (a pinned node keeps its place). The zones of the golden and the self model are 1.0 against their own fresh layout; 2 leaves
// room for the ordinary growth of a parked node and still catches a 436 x 491 box around two nodes a fresh layout fits in 46,000.
const SPARSE_RATIO = 2;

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

export function park(size, prefer, ok, fallback) {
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
export function routePorts(s, sd, t, td) { // s,t points; sd,td = outward direction (-1 west, +1 east)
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

export async function layoutGraph(model, seed, stats) {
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

// layoutGroups: the layout of a projection's group states (null when it is not grouped), passed in by the entry, which owns the group state
export async function layoutViews(drawn, seeds = {}, stats, layoutGroups) {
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
