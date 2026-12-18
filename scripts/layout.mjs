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
// nodes, zones and edges that view draws (the viewer's projection rule, viewProjection in layout/seeded.mjs), in a frame of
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
// collapsed state and one state per open group, all laid out here (see "grouped views" in layout/grouping.mjs). A viewer without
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
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './validate.mjs';
import {
  isObj, byId, r2, ZONE_PAD, nodeSize, seedOf, PORT_STEP, PORT_MIN, PAIR_GAP, sidePoint, bowSense, polyEnters, curvePoints,
  LINE_CLEAR, PEER_GAP, hitsOf, lineSides, TRACK_GAP, TRACK_SHARE, bboxOf, bboxNear, runAlong, tracksOf, boxOfPts, bowLine,
} from './layout/geometry.mjs';
import { layoutEr } from './layout/er.mjs';
import { layoutGraph, layoutViews } from './layout/seeded.mjs';
import { GROUP_NODES_MIN, GROUP_EDGES_MIN, folderGroups } from './layout/grouping.mjs';
import {
  labelW, FRAME_PAD, groupBoxSize, PACK_W, PACK_GAP, PACK_ZONE_GAP, rowsOf, gapKey, setRows, WIDEN_PASSES, WIDEN_EXTRA, WIDEN_MAX,
  WIDEN_GROWTH, growthRungs, isRowGap, weightedRows,
} from './layout/packing.mjs';
import {
  routeDetour, DETOUR_LANE, LATE_ROUNDS, NUDGE_SHARE, NUDGE_STEPS, NUDGE_ROUNDS, REPAIR_ROUNDS, RESIDUE_ROUNDS, RESIDUE_SLACK,
  RESIDUE_EVALS, BOW_STEP, BOW_REACH, RESIDUE_REACH, BADGE_NUDGES,
} from './layout/routing.mjs';
import { cornersOf, moveStretch, lanesBeside, laneDetours } from './layout/lanes.mjs';
import {
  BADGE_H, BADGE_GAP, BADGE_STEP, routeDrawn, stretchLens, alongPoly, pillOverlap, placeBadges,
} from './layout/badges.mjs';
import { crowdingOf } from './layout/crowding.mjs';

// the public names that live in the modules under layout/
export { PEER_GAP } from './layout/geometry.mjs';
export { ER_WRAP_FACTORS, searchErWrap } from './layout/er.mjs';
export { viewProjection } from './layout/seeded.mjs';
export { GROUP_NODES_MIN, GROUP_EDGES_MIN, GROUP_TARGET, GROUP_SIZE_MAX, folderGroups } from './layout/grouping.mjs';
export { FRAME_PAD, PACK_W, LABEL_CHAR, WIDEN_PASSES, WIDEN_EXTRA, WIDEN_GROWTH, growthRungs } from './layout/packing.mjs';
export { BADGE_H, BADGE_GAP, BADGE_SHIFT, badgeWidth } from './layout/badges.mjs';
export { routePts, segInside, sharedLength, CROWD_SHARE, crowdingOf } from './layout/crowding.mjs';

export const LAYOUT_SCHEMA_VERSION = 1;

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
  if (Array.isArray(model.views) && model.views.length) out.views = await layoutViews(drawn, seed.views, stats, layoutGroups);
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
