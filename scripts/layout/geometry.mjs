// layout/geometry.mjs - shared helpers, the sizes of nodes and entities, rectangles, the seed record, and the geometry of direct lines
// (the sides and ports they join, what they enter, the tracks they share, the bow that keeps one clear).
// Part of scripts/layout.mjs (the entry: layoutModel and the CLI; the group states are in group-state.mjs); it never imports the entry.

export const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const num = (v) => typeof v === 'number' && Number.isFinite(v);
export const r2 = (v) => Math.round(v * 100) / 100;
export const up10 = (v) => Math.ceil(v / 10) * 10;
export const EPS = 0.01;

// ---------------------------------------------------------------------------
// sizes (deterministic text metrics; no DOM)

export const ZONE_PAD = { top: 36, left: 18, right: 18, bottom: 18 };

export const NODE_GAP = 14; // clear space kept around a parked node
export const GRID = 20;

const ENTITY_HEAD = 30;
const ENTITY_ROW = 22;

export function nodeSize(n) {
  const sub = Array.isArray(n.sub) ? n.sub : [];
  const widest = Math.max(String(n.title ?? '').length * 8.2 + 36, ...sub.map((s) => String(s).length * 6.4 + 28));
  return { w: Math.min(300, Math.max(160, up10(widest))), h: Math.max(56, 36 + 16 * sub.length) };
}

export function entitySize(e) {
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

export const portY = (i) => ENTITY_HEAD + ENTITY_ROW * i + ENTITY_ROW / 2;

// ---------------------------------------------------------------------------
// rectangles

const rect = (p) => ({ x: p.x, y: p.y, w: p.w, h: p.h });
export const overlaps = (a, b) => a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS;
export const contains = (outer, inner) =>
  inner.x >= outer.x - EPS && inner.y >= outer.y - EPS &&
  inner.x + inner.w <= outer.x + outer.w + EPS && inner.y + inner.h <= outer.y + outer.h + EPS;
const grow = (r, t, rt, b, l) => ({ x: r.x - l, y: r.y - t, w: r.w + l + rt, h: r.h + t + b });
export const growAll = (r, d) => grow(r, d, d, d, d);
export const growZone = (r) => grow(r, ZONE_PAD.top, ZONE_PAD.right, ZONE_PAD.bottom, ZONE_PAD.left);
export function union(rs) {
  const x0 = Math.min(...rs.map((r) => r.x));
  const y0 = Math.min(...rs.map((r) => r.y));
  const x1 = Math.max(...rs.map((r) => r.x + r.w));
  const y1 = Math.max(...rs.map((r) => r.y + r.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
export const centre = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
export const near = (a, b, eps = 1) => Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;
export const onBorder = (pt, r, eps = 1.5) => {
  const inX = pt.x >= r.x - eps && pt.x <= r.x + r.w + eps;
  const inY = pt.y >= r.y - eps && pt.y <= r.y + r.h + eps;
  const edgeX = Math.abs(pt.x - r.x) <= eps || Math.abs(pt.x - (r.x + r.w)) <= eps;
  const edgeY = Math.abs(pt.y - r.y) <= eps || Math.abs(pt.y - (r.y + r.h)) <= eps;
  return inX && inY && (edgeX || edgeY);
};

export const section = (start, bends, end) => {
  const s = { startPoint: { x: r2(start.x), y: r2(start.y) }, endPoint: { x: r2(end.x), y: r2(end.y) } };
  if (bends.length) s.bendPoints = bends.map((b) => ({ x: r2(b.x), y: r2(b.y) }));
  return s;
};

// ---------------------------------------------------------------------------
// seeds

export function seedOf(layout) {
  const g = isObj(layout) && isObj(layout.graph) ? layout.graph : {};
  const e = isObj(layout) && isObj(layout.er) ? layout.er : {};
  const pick = (m) => (isObj(m) ? m : {});
  return {
    nodes: pick(g.nodes), zones: pick(g.zones), edges: pick(g.edges),
    entities: pick(e.entities), relations: pick(e.relations),
    views: pick(isObj(layout) ? layout.views : null),
  };
}
export const seedRect = (s) => (isObj(s) && num(s.x) && num(s.y) && num(s.w) && num(s.h) ? rect(s) : null);

const BOWS = [0, 24, 48, 80, 120]; // the bows a direct line tries, smallest first
export const PORT_STEP = 14; // the lines on one side of a box meet it this far apart where the side allows (BUG-67-v3w) ...
export const PORT_MIN = 5; // ... and never closer than this
export const PAIR_GAP = 18; // BUG-74-ng0: how far apart the two directions of a pair run when both are direct lines (a count badge is 17px tall)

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
export const sidePoint = (r, side, t = 0) => (side === 'l' ? { x: r.x, y: r.y + r.h * (0.5 + t) } : side === 'r' ? { x: r.x + r.w, y: r.y + r.h * (0.5 + t) }
  : side === 't' ? { x: r.x + r.w * (0.5 + t), y: r.y } : { x: r.x + r.w * (0.5 + t), y: r.y + r.h });
export const bowSense = (how) => (how === 'top' ? -1 : how === 'bottom' ? 1 : 0);
// whether segment p-q enters rectangle r grown by g on every side (g < 0 shrinks it): Liang-Barsky clipping, touching a side is
// not entering it
export function segEnters(p, q, r, g) {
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
export function polyEnters(pts, r, g, bb = null) {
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
export const segCrosses = (p, q, r) => !((p.x <= r.x && q.x <= r.x) || (p.x >= r.x + r.w && q.x >= r.x + r.w) || (p.y <= r.y && q.y <= r.y) ||
  (p.y >= r.y + r.h && q.y >= r.y + r.h)) && segEnters(p, q, r, 0);
// the drawn points of a direct line from p to q: straight, or the quadratic whose midpoint is m (the viewer's curveGeom), in
// CURVE_STEPS chords - close enough to the curve that a margin of LINE_CLEAR keeps the curve itself off a box
const CURVE_STEPS = 40;
export function curvePoints(p, q, m) {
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
export const LINE_CLEAR = 3;
const OWN_INSET = 0.5;
// keep.grow is LINE_CLEAR, plus room for the viewer to set the lines of a pair's several relation types PEER_GAP apart
export const PEER_GAP = 9; // the viewer's PEER_GAP
export const hitsOf = (pts, keep) => {
  const bb = bboxOf(pts);
  return keep.others.filter((r) => polyEnters(pts, r, keep.grow, bb)).length + keep.own.filter((r) => polyEnters(pts, r, -OWN_INSET, bb)).length;
};
// Which sides a direct line from box a to box b joins: the facing sides when the line (straight, or bowed by one of BOWS) clears
// every box there, else the two top sides or the two bottom sides (two boxes in one row, a third between them); `hits` is the
// fewest boxes any of them enters (0: a direct line is clear, else the line takes a detour, routeDetour).
export function lineSides(a, b, keep) {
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
export const TRACK_GAP = 4;
export const TRACK_SHARE = 10;
const TRACK_COS = 0.966;
export function bboxOf(pts) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  return { x0, y0, x1, y1 };
}
export const bboxNear = (a, b, g) => a.x0 <= b.x1 + g && b.x0 <= a.x1 + g && a.y0 <= b.y1 + g && b.y0 <= a.y1 + g;
// (P20-R6: `ba` and `bb`, the bounding boxes of a and b when the caller has them)
export function runAlong(a, b, ba = bboxOf(a), bb = bboxOf(b)) {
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
export const tracksOf = (pts, along, share = TRACK_SHARE) => {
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
export function boxOfPts(pts) {
  const known = ptsBox.get(pts);
  if (known && known.n === pts.length) return known.bb;
  const bb = bboxOf(pts);
  ptsBox.set(pts, { n: pts.length, bb });
  return bb;
}
// the bow of a line from p to q: to the left of its direction, or (up = -1 / down = 1) away from the top or bottom sides it joins;
// the smallest of BOWS that keeps the drawn curve clear of the boxes and off the track of every line in `along` (BUG-74-ng0), else
// the smallest clear of the boxes, else the one entering the fewest boxes. `hits` counts boxes only.
export function bowLine(p, q, keep, up, along = null) {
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
