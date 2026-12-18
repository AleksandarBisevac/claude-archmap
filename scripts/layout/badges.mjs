// layout/badges.mjs - the count badges of a group state and the points they take on their lines.
// Part of scripts/layout.mjs (the entry: the group states, layoutModel and the CLI); it never imports the entry.

import { r2, polyEnters, curvePoints, PEER_GAP, bboxOf } from './geometry.mjs';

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
export const BADGE_STEP = 0.02;
export const BADGE_SHIFT = 3; // px: a badge may sit this far (or twice) across its line, never off it (BADGE_H / 2 keeps the line under the pill)
const BADGE_SHIFTS = [0, BADGE_SHIFT, -BADGE_SHIFT, 2 * BADGE_SHIFT, -2 * BADGE_SHIFT];
export const badgeWidth = (count) => 10 + BADGE_CHAR * String(count).length; // the viewer's drawAgg pill
export function routeDrawn(route) {
  const s = route.sections[0], b = s.bendPoints ?? [];
  return b.length === 1 ? curvePoints(s.startPoint, s.endPoint, b[0]) : [s.startPoint, ...b, s.endPoint];
}
// the point at share f of the length of polyline pts, and the left normal of its stretch there
// (BUG-81-ng0: `lens`, the lengths of its stretches, when the caller asks for many points along one line)
export const stretchLens = (pts) => pts.slice(1).map((q, i) => Math.hypot(q.x - pts[i].x, q.y - pts[i].y));
export function alongPoly(pts, f, lens = stretchLens(pts)) {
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
export const pillOverlap = (a, b, g) => Math.max(0, Math.min(a.x + a.w + g, b.x + b.w) - Math.max(a.x - g, b.x)) * Math.max(0, Math.min(a.y + a.h + g, b.y + b.h) - Math.max(a.y - g, b.y));
// BUG-93-ng0: a point a badge may take, what it costs (the lines it sits on, their middle lines, the boxes) worked out when first read
class Point {
  constructor(x, y, r, key, tests) { this.x = x; this.y = y; this.r = r; this.key = key; this.tests = tests; this.l = -1; this.m = -1; this.b = -1; }
  get lines() { return this.l < 0 ? (this.l = this.tests.onLines(this.r, this.key)) : this.l; }
  get middles() { return this.m < 0 ? (this.m = this.lines ? this.tests.onMiddles(this.r, this.key) : 0) : this.m; }
  get boxes() { return this.b < 0 ? (this.b = this.tests.onBox(this.r) ? 1 : 0) : this.b; }
}
export function placeBadges(edges, typeN, groupIds, obstacles) {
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
