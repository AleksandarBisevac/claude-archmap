// layout/lanes.mjs - detours that share a channel, set apart in lanes.
// Part of scripts/layout.mjs (the entry: layoutModel and the CLI; the group states are in group-state.mjs); it never imports the entry.

import { r2, LINE_CLEAR, PEER_GAP, hitsOf, TRACK_SHARE } from './geometry.mjs';
import { DETOUR_STUB, DETOUR_LANE, CHANNEL_MARGIN, DETOUR_JOG, SHIFT_MAX, LANE_ROUNDS } from './routing.mjs';

// a detour's points without repeats (a jog's two points) and without the points inside a straight run: its corners, or null when
// it is not orthogonal throughout
export function cornersOf(pts) {
  const o = [];
  for (const p of pts) if (!o.length || o[o.length - 1].x !== p.x || o[o.length - 1].y !== p.y) o.push(p);
  const c = o.filter((p, i) => i === 0 || i === o.length - 1 || !((o[i - 1].x === p.x && p.x === o[i + 1].x) || (o[i - 1].y === p.y && p.y === o[i + 1].y)));
  return c.every((p, i) => !i || p.x === c[i - 1].x || p.y === c[i - 1].y) ? c : null;
}
// corners c with stretch i (c[i] to c[i + 1], never the first or the last) moved d px across itself: its neighbours lengthen or
// shorten, the ports stay. Null when a stretch from a port would turn back or fall under 4px (its stub keeps its direction)
export function moveStretch(c, i, d) {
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
export function lanesBeside(along) {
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
export function laneDetours(routes, boxes, settle = false) {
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
      const [lo, hi] = shared(comp), need = (Math.max(...lanesOf(comp)) + 1) * DETOUR_LANE + CHANNEL_MARGIN;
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
