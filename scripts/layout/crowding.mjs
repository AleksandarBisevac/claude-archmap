// layout/crowding.mjs - the one definition of a crowding: aggregated lines that share a track, and lines that run under a box.
// Part of scripts/layout.mjs (the entry: layoutModel and the CLI; the group states are in group-state.mjs); it never imports the entry.

import { bboxOf, bboxNear } from './geometry.mjs';
import { BADGE_H, badgeWidth } from './badges.mjs';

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
