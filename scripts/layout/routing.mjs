// layout/routing.mjs - the detour of a line no direct curve keeps clear (the search over the channels between the boxes), and the
// constants of the lanes, the nudge, the repair and the residue passes.
// Part of scripts/layout.mjs (the entry: the group states, layoutModel and the CLI); it never imports the entry.

import { r2, segEnters, segCrosses, LINE_CLEAR, TRACK_GAP, TRACK_SHARE, bboxNear, runAlong, boxOfPts } from './geometry.mjs';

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
// BUG-84-ng0: what the final drawing does about the crowding the lanes leave (see finish). NUDGE_SHARE: the longest stretch two lines
// run within TRACK_GAP of each other before the nudge moves one (a shared stretch is held to TRACK_SHARE elsewhere, but the
// corners either side of it add to what a reader sees, about TRACK_GAP); NUDGE_STEPS: how far across itself a stretch is moved,
// a lane first; NUDGE_ROUNDS and REPAIR_ROUNDS: the most passes of the nudge and of the track repair; BADGE_NUDGES: how far a
// stretch under a count badge (or carrying one) is moved to clear the badge, the nearest first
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
export const BADGE_NUDGES = Array.from({ length: 47 }, (_, i) => i + 2); // every whole px from 2 to 48 (4, 6, 8, 12, ... left some tracks of the crowded channels out)
