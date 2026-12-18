// layout/routing.mjs - the detour of a line no direct curve keeps clear (the search over the channels between the boxes), the
// constants of the lanes, the nudge, the repair and the residue passes, and the routing stages of a group state (routeState, settleRoutes
// and residuePass). It, lanes.mjs and badges.mjs import one another: each reads the others' names only inside its functions, never while
// it loads, so any of them may be loaded first.
// Part of scripts/layout.mjs (the entry: layoutModel and the CLI); it never imports the entry.

import {
  r2, PORT_STEP, PORT_MIN, PAIR_GAP, sidePoint, bowSense, segEnters, segCrosses, polyEnters, curvePoints, LINE_CLEAR, PEER_GAP, hitsOf, lineSides,
  TRACK_GAP, TRACK_SHARE, bboxOf, bboxNear, runAlong, tracksOf, boxOfPts, bowLine,
} from './geometry.mjs';
import { cornersOf, moveStretch, lanesBeside, laneDetours } from './lanes.mjs';
import { BADGE_H, BADGE_STEP, routeDrawn, stretchLens, alongPoly, placeBadges } from './badges.mjs';

// BUG-67-v3w: the detour of a line no direct curve keeps clear. It leaves its box square to its side for DETOUR_STUB, runs through the
// channels between the boxes (the grid of the midlines between neighbouring box edges, which the packing leaves free: PACK_GAP and
// PACK_ZONE_GAP are wider than twice DETOUR_CLEAR) and enters the other box square to its side: the cheapest such orthogonal path,
// length plus DETOUR_BEND a bend, plus DETOUR_REUSE a stretch of channel an earlier detour of the state already runs along (so the
// detours spread over the channels instead of stacking in one), plus DETOUR_LABEL a zone label crossed. Deterministic: the grid is
// sorted, ties go to the lower state index. Written as one section with the two stub ends among its bend points, so a detour always
// has two or more (one bend point is a direct line's bow).
const DETOUR_CLEAR = 8;
export const DETOUR_STUB = 12;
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
export function routeDetour(starts, goals, boxes, labels, used, avoid = null, work = null, lanes = null) {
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
export const DETOUR_LANE = 12;
// BUG-77-ng0: the room a channel keeps besides its lanes (a count badge on the outer lane is 17px tall), and what laneDetours returns:
// the channels narrower than their lanes need, [{hor, c, lo, hi, need, m}] - the direction of the stretches, the middle of their
// lines across, their extent along, the width their lanes need and the clearance (keep.grow + 1) the lines keep off a box. The
// packing widens the gaps they run in until the boxes either side leave that width.
export const CHANNEL_MARGIN = 12;
export const DETOUR_JOG = 8; // px from its port: where a first or last stretch turns onto its lane (below TRACK_SHARE and the stub)
export const SHIFT_MAX = 120; // px: the furthest a set of lanes moves off a neighbouring set's lanes
export const LANE_ROUNDS = 4; // BUG-80-ng0: the most rounds of moving sets off the lanes their grown extents run on
export const LATE_ROUNDS = 3; // BUG-80-ng0: the most times a group state's drawing turns direct lines left on a track into detours
// BUG-84-ng0: what the final drawing does about the crowding the lanes leave (see settleRoutes). NUDGE_SHARE: the longest stretch two lines
// run within TRACK_GAP of each other before the nudge moves one (a shared stretch is held to TRACK_SHARE elsewhere, but the
// corners either side of it add to what a reader sees, about TRACK_GAP); NUDGE_STEPS: how far across itself a stretch is moved,
// a lane first; NUDGE_ROUNDS and REPAIR_ROUNDS: the most passes of the nudge and of the track repair
export const NUDGE_SHARE = TRACK_SHARE - TRACK_GAP;
export const NUDGE_STEPS = [DETOUR_LANE, 8, 6, 4];
export const NUDGE_ROUNDS = 2;
export const REPAIR_ROUNDS = 2;
export const RESIDUE_ROUNDS = 3; // BUG-87-ng0: the most rounds of the residue pass
export const RESIDUE_SLACK = 6; // BUG-87-ng0: how many crowdings over the best drawing so far a drawing may hold and still be taken through the residue pass (counted by crowdingOf, as the choice is; BUG-99-ng0). The residue pass's own moves are scored by its internal count (badge lines with the viewer's spread, tracks at 10px), a stricter heuristic that only steers a move: the drawings are chosen by crowdingOf alone
export const RESIDUE_EVALS = 30; // BUG-87-ng0: the most times it places the badges again in one drawing
export const BOW_STEP = 6; // BUG-87-ng0: how far (px) the residue pass bows a direct line by each try, out to BOW_REACH
export const BOW_REACH = 90;
export const RESIDUE_REACH = 60; // BUG-87-ng0: the furthest (px) the residue pass moves a stretch

// ---------------------------------------------------------------------------
// the routing stages, over the state of group-state.mjs and the drawing packState began

export const pt = (v) => ({ x: r2(v.x), y: r2(v.y) });
const SIDES = ['l', 'r', 't', 'b'];
// what the line l (its ends a and b) keeps off: every box and label but its own two, by LINE_CLEAR and its spread
export const keepOff = ({ pairs }, { obstacles, boxes }, { a, b }) => ({
  others: obstacles.filter((r) => r.id !== a && r.id !== b),
  own: boxes.filter((r) => r.id === a || r.id === b),
  grow: LINE_CLEAR + (PEER_GAP * (pairs.get(`${a}>${b}`).size - 1)) / 2,
});
// a detour has two or more bend points (one is a direct line's bow): an L-shaped one gets the middle of its last stretch, a
// straight one (two ports facing each other across a channel the widening opened) its thirds
export function detourBends(p, q, bends) {
  if (!bends.length) bends.push(pt({ x: (2 * p.x + q.x) / 3, y: (2 * p.y + q.y) / 3 }), pt({ x: (p.x + 2 * q.x) / 3, y: (p.y + 2 * q.y) / 3 }));
  if (bends.length < 2) bends.push(pt({ x: (bends[0].x + q.x) / 2, y: (bends[0].y + q.y) / 2 }));
  return bends;
}

// the lines: the boxes and the zone labels are what a line keeps off; first the sides each line joins, then the lines on one
// side of one box spread along it in the order of their other ends (so they fan out instead of meeting in one point), then
// each line's bow from its own two ends, or its detour.
// BUG-67-v3w: a line keeps off every box but its own two and never runs through those; one no direct curve keeps clear takes a
// detour (routeDetour) on the sides its cheapest detour leaves and enters by
function lineEnds(state, drawing) {
  const { route, ends, keys, sideMemo } = state, { out, boxes, labels } = drawing;
  return ends.map(([a, b], i) => {
    const l = { key: keys[i], a, b, ...lineSides(out.nodes[a], out.nodes[b], keepOff(state, drawing, { a, b })), t: [0, 0], detour: false };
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
}
// the lines on one side of one box meet it at distinct ports (fan-in): spread along the side in the order of their other ends,
// PORT_STEP apart where the side is long enough, else three quarters of the side shared out (PORT_MIN at the least, unless
// that would run past a twentieth of the side from its corners)
function spreadPorts(state, drawing) {
  const { pairs } = state, { out, lines } = drawing;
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
}
// draws the line l as a direct one from p to q, bowed through m when given
function drawDirect(drawing, l, p, q, m) {
  const { out, drawnAt, tracks, directs } = drawing;
  out.edges[l.key] = { sections: [{ startPoint: p, endPoint: q, ...(m ? { bendPoints: [pt(m)] } : {}) }] };
  const pts = curvePoints(p, q, m && pt(m));
  drawnAt.set(l.key, directs.length);
  tracks.push(pts); directs.push(pts);
}
const detourOf = (state, drawing, l, d) => { const pts = d.pts.map(pt); return { key: l.key, pts, orig: pts, keep: keepOff(state, drawing, l) }; };

/**
 * Stage 2, route: every line of the drawing joined to its boxes and drawn as a direct line or a detour. It adds to the drawing its
 * `lines`, `detours`, `directs` (`drawnAt`: line key -> its place in them), `pending` (the lines a bow keeps clear of the boxes), `unrouted`
 * and `demands` (the channels short of their lanes, which the widening reads).
 */
export function routeState(state, drawing) {
  const { route } = state, { boxes, labels, obstacles } = drawing;
  const used = new Map();
  const lines = drawing.lines = lineEnds(state, drawing);
  spreadPorts(state, drawing);
  // BUG-74-ng0: the drawn points of the lines decided so far, whose tracks a direct line keeps off, and of the direct lines among
  // them, whose tracks a late detour keeps off
  const { out, detours, unrouted, pending, tracks, directs } = Object.assign(drawing, { detours: [], unrouted: [], pending: [], tracks: [], directs: [], drawnAt: new Map() });
  // first the detours of the lines no direct curve keeps clear of the boxes, set out in lanes ...
  for (const l of lines) {
    const p = pt(sidePoint(out.nodes[l.a], l.s[0], l.t[0])), q = pt(sidePoint(out.nodes[l.b], l.s[1], l.t[1]));
    const c = l.detour ? null : bowLine(p, q, keepOff(state, drawing, l), bowSense(l.how));
    if (c && !c.hits) { pending.push({ l, p, q }); continue; }
    const d = route([{ p, side: l.s[0] }], [{ p: q, side: l.s[1] }], boxes, labels, used);
    if (d) detours.push(detourOf(state, drawing, l, d));
    else {
      // BF8.26: no route where the direct curve still hits a box: the curve is kept, and the line is recorded (`unrouted`)
      const fall = c ?? bowLine(p, q, keepOff(state, drawing, l), 0);
      if (fall.hits) unrouted.push(l.key);
      drawDirect(drawing, l, p, q, fall.mid);
    }
  }
  drawing.demands = laneDetours(detours, obstacles);
  tracks.push(...detours.map((d) => d.pts));
  // ... then the direct lines, in key order, each bowed off the tracks of the lines before it; one no bow keeps off them takes a
  // detour where one exists (BUG-74-ng0), and the detours are set out in lanes again with it
  let late = 0;
  for (const { l, p, q } of pending) {
    const c = bowLine(p, q, keepOff(state, drawing, l), bowSense(l.how), tracks);
    // (a late detour does not shun the channels the detours before it run along: the lanes set it apart from them)
    const d = c.tracks ? route([{ p, side: l.s[0] }], [{ p: q, side: l.s[1] }], boxes, labels, new Map(), directs) : null;
    if (d) { const r = detourOf(state, drawing, l, d); detours.push(r); tracks.push(r.pts); late++; } else drawDirect(drawing, l, p, q, c.mid);
  }
  if (late) {
    detours.sort((u, v) => (u.key < v.key ? -1 : 1));
    for (const d of detours) d.pts = d.orig;
    drawing.demands = laneDetours(detours, obstacles);
  }
  return drawing;
}

// BUG-77-ng0: the lanes set out again moved detours under direct lines bowed off where they ran before: a direct line on the
// track of a final detour or of another direct line takes the bow that shares the fewest, in key order
const othersOf = ({ detours, directs }, i) => [...detours.map((d) => d.pts), ...directs.filter((_, j) => j !== i)];
function rebow(state, drawing) {
  const { out, pending, drawnAt, directs } = drawing;
  pending.forEach(({ l, p, q }) => {
    const i = drawnAt.get(l.key);
    if (i === undefined) return;
    const others = othersOf(drawing, i), now = tracksOf(directs[i], others);
    if (!now) return;
    const c = bowLine(p, q, keepOff(state, drawing, l), bowSense(l.how), others);
    if (c.hits || c.tracks >= now) return;
    out.edges[l.key] = { sections: [{ startPoint: p, endPoint: q, ...(c.mid ? { bendPoints: [pt(c.mid)] } : {}) }] };
    directs[i] = curvePoints(p, q, c.mid && pt(c.mid));
  });
}
// BUG-80-ng0: a direct line no bow keeps off a track the lanes moved under it takes a detour, as a late one does before the
// lanes, and the lanes are set out again with it; the bows are set again after them (up to LATE_ROUNDS times)
function lateDetours(state, drawing) {
  const { route } = state, { boxes, labels, obstacles, detours, directs, drawnAt, pending } = drawing;
  for (let round = 0; round < LATE_ROUNDS; round++) {
    rebow(state, drawing);
    let added = 0;
    for (const { l, p, q } of pending) {
      const i = drawnAt.get(l.key);
      if (i === undefined || !tracksOf(directs[i], othersOf(drawing, i))) continue;
      const d = route([{ p, side: l.s[0] }], [{ p: q, side: l.s[1] }], boxes, labels, new Map(), directs.filter((_, j) => j !== i));
      if (!d) continue;
      detours.push(detourOf(state, drawing, l, d)); drawnAt.delete(l.key); directs[i] = []; added++;
    }
    if (!added) break;
    detours.sort((u, v) => (u.key < v.key ? -1 : 1));
    for (const d of detours) d.pts = d.orig;
    laneDetours(detours, obstacles, true);
  }
}
const othersNow = ({ drawnNow }, k) => { const others = []; for (const [o, v] of drawnNow) if (o !== k) others.push(v.pts); return others; };
// BUG-84-ng0: the nudge. A detour still running within TRACK_GAP of another line for more than NUDGE_SHARE has each stretch that
// does moved across itself by the first of NUDGE_STEPS (either way, up or left first) that keeps it off every box and on
// fewer tracks; in key order, at most NUDGE_ROUNDS times. It moves no port and routes nothing: on the hub fixture it clears
// most of what the track repair below re-routed (the repair's lines fall from 94 to 19)
function nudge(state, drawing) {
  const { drawnNow, lineOf } = drawing;
  for (let round = 0; round < NUDGE_ROUNDS; round++) {
    let nudged = 0;
    for (const k of [...drawnNow.keys()].sort()) {
      const me = drawnNow.get(k);
      if (me.direct) continue;
      const others = othersNow(drawing, k);
      let now = tracksOf(me.pts, others, NUDGE_SHARE), c = now ? cornersOf(me.pts) : null;
      if (!c) continue;
      const l = lineOf.get(k), keep = keepOff(state, drawing, l);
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
function repairTracks(state, drawing) {
  const { route, stats } = state, { boxes, labels, detours, drawnNow, lineOf } = drawing;
  let repairs = 0;
  for (let round = 0; round < REPAIR_ROUNDS; round++) {
    const was = repairs;
    for (const k of [...drawnNow.keys()].sort()) {
      const me = drawnNow.get(k), others = othersNow(drawing, k);
      const now = tracksOf(me.pts, others);
      if (!now) continue;
      const l = lineOf.get(k), p = me.pts[0], q = me.pts[me.pts.length - 1];
      const along = others.filter((o) => runAlong(me.pts, o) > TRACK_SHARE || runAlong(o, me.pts) > TRACK_SHARE);
      const d = route([{ p, side: l.s[0] }], [{ p: q, side: l.s[1] }], boxes, labels, new Map(), others, null, lanesBeside(along));
      if (!d) continue;
      const pts = d.pts.map(pt);
      if (hitsOf(pts, keepOff(state, drawing, l)) || tracksOf(pts, others) >= now) continue;
      repairs++;
      if (me.direct) { const r = { key: k, pts }; detours.push(r); drawnNow.set(k, r); } else me.pts = pts;
    }
    if (repairs === was) break;
  }
  drawing.repairs = repairs; // (BUG-96-ng0: kept with this drawing; the state's stats.repairs is the chosen drawing's, set after the choice)
  if (stats) stats.repairsTried += repairs;
}

/**
 * Stage 3, settle: the routes of a drawing the choice looks at made final, in this order: the lanes settled, the rebow and the late
 * detours, the nudge, the track repair, and the detours written into `out.edges`. It adds `lineOf` (line key -> line), `drawnNow` (line
 * key -> its drawn points) and `repairs` to the drawing. (P20-R6: none of it feeds the lane demand a widening pass reads, so a
 * packing the widening goes on from does none of it until the choice asks for it.)
 */
export function settleRoutes(state, drawing) {
  const { out, obstacles, lines, detours, directs, drawnAt } = drawing;
  // BUG-80-ng0: the lanes of the final drawing, set out again with their corners settled (laneDetours' `settle`)
  for (const d of detours) d.pts = d.orig;
  laneDetours(detours, obstacles, true);
  lateDetours(state, drawing);
  rebow(state, drawing);
  drawing.lineOf = new Map(lines.map((l) => [l.key, l]));
  const drawnNow = drawing.drawnNow = new Map();
  for (const d of detours) drawnNow.set(d.key, d);
  for (const [k, i] of drawnAt) drawnNow.set(k, { key: k, pts: directs[i], direct: true });
  nudge(state, drawing);
  repairTracks(state, drawing);
  for (const d of detours) {
    const p = d.pts[0], q = d.pts[d.pts.length - 1];
    out.edges[d.key] = { sections: [{ startPoint: p, endPoint: q, bendPoints: detourBends(p, q, d.pts.slice(1, -1).map(pt)) }] };
  }
}

// BUG-87-ng0: the residue pass. What the passes before it leave (a badge over another line, a pair of aggregated lines on one track)
// is taken line by line: each line involved (in key order) has each stretch moved across itself a pixel at a time, the
// nearest first, and the first move that keeps it off every box and lowers the crowding of the drawing (the badges placed
// again for it) is drawn; a move that lowers nothing is undone. At most RESIDUE_ROUNDS rounds.
function isAgg({ aggOf, groupIds }, k) { // (BUG-93-ng0: kept per key: the pair loops below ask for each key again and again)
  let v = aggOf.get(k);
  if (v === undefined) { const [a, b] = k.split('>'); v = groupIds.has(a) || groupIds.has(b); aggOf.set(k, v); }
  return v;
}
// (BUG-93-ng0: `most`, when a caller only compares the count with a number, stops the search at one over it)
function sharedWith(state, k, pts, keys, all, bbs = null, most = Infinity) {
  if (!isAgg(state, k)) return [];
  const bb = boxOfPts(pts), out2 = [];
  for (let j = 0; j < keys.length && out2.length <= most; j++) {
    const o = keys[j];
    if (o !== k && isAgg(state, o) && bboxNear(bb, bbs ? bbs[j] : boxOfPts(all[j]), TRACK_GAP) && tracksOf(pts, [all[j]])) out2.push(o);
  }
  return out2;
}
// (BUG-93-ng0: the pairs on one track of the whole drawing, worked out again only when a line was drawn another way since the last
// sweep: the crowding check, each round's movers and the count at the end all ask for it of the same drawing)
export function sweepOf(state, drawing) {
  const { out, sweep } = drawing;
  const ks = Object.keys(out.edges).sort(), secs = ks.map((o) => out.edges[o].sections[0]);
  if (sweep && sweep.ks.length === ks.length && ks.every((o, i) => o === sweep.ks[i] && secs[i] === sweep.secs[i])) return sweep;
  const al = ks.map((o) => routeDrawn(out.edges[o])), bbs = al.map(boxOfPts);
  return (drawing.sweep = { ks, secs, al, bbs, shared: ks.map((k, i) => sharedWith(state, k, al[i], ks, al, bbs).length) });
}
const total = (pills) => pills.reduce((n, b) => n + b.lines, 0); // the lines that run under the badges
// the lines the residue pass tries: those with a crowded badge, those that run under one, and those that share a track
function residueMovers(state, drawing) {
  const { typeN } = state, { pills } = drawing;
  const { ks: keys, al: all, shared } = sweepOf(state, drawing);
  const movers = new Set();
  for (const b of pills) {
    if (!b.lines) continue;
    movers.add(b.key);
    keys.forEach((o, j) => { if (o !== b.key && polyEnters(all[j], b.r, (PEER_GAP * (typeN.get(o).size - 1)) / 2)) movers.add(o); });
  }
  keys.forEach((k, i) => { if (shared[i]) movers.add(k); });
  return movers;
}
// one line of the residue pass: how many of its moves were drawn. `work.evals` counts the badge placements of the pass
function residueLine(state, drawing, k, work) {
  const { typeN, groupIds } = state, { out, obstacles, lineOf } = drawing;
  let better = 0;
  const sec = out.edges[k].sections[0], l = lineOf.get(k);
  const bent = (sec.bendPoints ?? []).length;
  let c = bent > 1 ? cornersOf(routeDrawn(out.edges[k])) : null;
  if (bent > 1 && (!c || c.length < 4)) return better;
  const kp = keepOff(state, drawing, l), keep = { ...kp, grow: kp.grow - LINE_CLEAR + 1 }; // (the least clearance off the boxes: the spread and a pixel)
  const live = () => {
    const ks = Object.keys(out.edges).sort(), al = ks.map((o) => routeDrawn(out.edges[o]));
    const bbs = al.map(boxOfPts), sp = ks.map((o) => (PEER_GAP * (typeN.get(o).size - 1)) / 2);
    return { ks, al, bbs, sp, mine: sharedWith(state, k, routeDrawn(out.edges[k]), ks, al, bbs).length };
  };
  let cur = live(), score = total(drawing.pills) + cur.mine, old = routeDrawn(out.edges[k]), bb0 = bboxOf(old);
  let hits = hitsOf(old, keep), was = out.edges[k], badges = Object.fromEntries(Object.entries(out.edges).map(([o, r]) => [o, r.badges]));
  // draws the line k as `next` (a section) when that keeps it off the boxes and lowers the crowding of the drawing
  const attempt = (next) => {
    out.edges[k] = { sections: [next] };
    const np = routeDrawn(out.edges[k]), nb = bboxOf(np), nl = stretchLens(np), sp = (PEER_GAP * (typeN.get(k).size - 1)) / 2;
    let ok = false, fresh = null;
    if (hitsOf(np, keep) <= hits) {
      const near = sharedWith(state, k, np, cur.ks, cur.al, cur.bbs, cur.mine).length; // (held to cur.mine + 1: it is only set against cur.mine)
      // cheap first: the move has to clear a crowded badge (of its own line: a point along it clear of the others) or
      // lower the pairs on one track, before the badges are placed again
      const clears = near < cur.mine || drawing.pills.some((b) => {
        if (!b.lines) return false;
        if (b.key !== k) return polyEnters(old, b.r, sp, bb0) && !polyEnters(np, b.r, sp, nb);
        for (let f = 1; f * BADGE_STEP < 1 - 1e-9; f++) {
          const a = alongPoly(np, f * BADGE_STEP, nl), x = a.x + a.nx * b.off, y = a.y + a.ny * b.off;
          const r = { x: x - b.w / 2, y: y - BADGE_H / 2, w: b.w, h: BADGE_H };
          if (!cur.ks.some((o, j) => o !== k && polyEnters(cur.al[j], r, cur.sp[j], cur.bbs[j]))) return true;
        }
        return false;
      });
      if (clears && near <= cur.mine && work.evals < RESIDUE_EVALS) {
        work.evals++;
        for (const r of Object.values(out.edges)) delete r.badges;
        fresh = placeBadges(out.edges, typeN, groupIds, obstacles);
        ok = total(fresh) + near < score;
      }
    }
    if (ok) {
      drawing.pills = fresh; cur = live(); old = routeDrawn(out.edges[k]); bb0 = bboxOf(old); hits = hitsOf(old, keep); was = out.edges[k];
      badges = Object.fromEntries(Object.entries(out.edges).map(([o, r]) => [o, r.badges])); score = total(drawing.pills) + cur.mine; better++;
      return true;
    }
    out.edges[k] = was;
    for (const [o, bd] of Object.entries(badges)) { if (bd) out.edges[o].badges = bd; else delete out.edges[o].badges; }
    return false;
  };
  if (bent <= 1) {
    // a direct line (straight or bowed): bowed, further each time, to either side, the nearest bow that helps
    const p = sec.startPoint, q = sec.endPoint, L = Math.hypot(q.x - p.x, q.y - p.y);
    if (L < 1) return better;
    const mid = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }, nx = (q.y - p.y) / L, ny = -(q.x - p.x) / L;
    const base = bent ? (sec.bendPoints[0].x - mid.x) * nx + (sec.bendPoints[0].y - mid.y) * ny : 0;
    find: for (let step = BOW_STEP; step <= BOW_REACH; step += BOW_STEP) {
      for (const d of [-step, step]) {
        const dev = base + d;
        if (attempt({ startPoint: p, endPoint: q, bendPoints: [pt({ x: mid.x + nx * dev, y: mid.y + ny * dev })] })) break find;
      }
    }
    return better;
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
  return better;
}
/** Stage 5, residue: moves the lines that still crowd, one at a time, while each move lowers the crowding. */
export function residuePass(state, drawing) {
  const work = { evals: 0 }; // the badge placements the residue pass makes, at most RESIDUE_EVALS
  for (let round = 0; round < RESIDUE_ROUNDS; round++) {
    const movers = residueMovers(state, drawing);
    if (!movers.size) break;
    let better = 0;
    for (const k of [...movers].sort()) better += residueLine(state, drawing, k, work);
    if (!better) break;
  }
}
