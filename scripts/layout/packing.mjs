// layout/packing.mjs - how the boxes of a group state are packed: rows, gaps and their growth, the placement by relation weight, the
// width a container needs for its label, and the packing stage (packState) with the widening of its gaps (widen).
// Part of scripts/layout.mjs (the entry: layoutModel and the CLI); it never imports the entry.

import { up10, r2, EPS, ZONE_PAD, nodeSize } from './geometry.mjs';
import { DETOUR_LANE } from './routing.mjs';

// BUG-90-7q7: a container (zone or open-group frame) is never narrower than its uppercase label plus padding, in every view
export const labelW = (text, pad) => up10(String(text).length * LABEL_CHAR + pad.left + 24);
export const zoneLabelW = (z) => labelW(z.label ?? z.id, ZONE_PAD);

export const FRAME_PAD = { top: 40, left: 14, right: 14, bottom: 14 };
export const groupBoxSize = (g) => nodeSize({ title: g.label, sub: [`${g.nodes.length} nodes`] });

// BUG-66-v3w: the packing of a group state (see the note above GROUP_NODES_MIN in grouping.mjs).
// PACK_W is the widest a row may be: the 1568px panel less the drawing's margins (16px a side) and the trust enclosures
// (14px a side) and some slack for the bows of the lines. The gaps leave room for the lines between rows, and between zones
// for the trust enclosures too.
export const PACK_W = 1460;
export const PACK_GAP = { x: 28, y: 60 };
export const PACK_ZONE_GAP = { x: 44, y: 56 };
export const LABEL_CHAR = 8.2; // a zone or frame label's width per character (11px capitals with letter spacing draw at 7.0-8.1), so a container is never narrower than its label

// Balanced rows, in the items' order: as many rows as greedy filling to maxW needs, then as even a count per row as the width
// allows (12 boxes that fill 5 + 5 + 2 become 4 + 4 + 4). `most` (BUG-77-ng0) caps the boxes a row holds.
export function rowsOf(items, maxW, gap, most = Infinity) {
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
export const gapKey = {
  x: (a) => `x:${a.id}`,
  y: (row) => `y:${row[0].id}`,
  pad: (c, side) => `p:${c.id}:${side}`,
  most: (c) => `n:${c.id}`,
};
// Sets each item's x and y (top-aligned in its row; each row centred in the widest when `centre`); returns the size, and the most
// px a row's gaps were held back by its width (`held`). `wide` (BUG-77-ng0, optional) is the extra width of single gaps, by gapKey: a gap
// sized to the lines its channel carries. The gaps of a row grow only as far as `maxW` leaves room (shared out in proportion), so
// the drawing keeps the width the viewer fits; the rows grow apart up to WIDEN_MAX each.
export function setRows(rows, gap, centre = false, wide = null, maxW = Infinity) {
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
export const WIDEN_MAX = 132;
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
export const isRowGap = (key) => key.startsWith('y:') || key.endsWith(':top') || key.endsWith(':bottom');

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
export function weightedRows(children, base, maxW, gap, joins, weight, most = Infinity) {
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

// ---------------------------------------------------------------------------
// the packing stage, over the state of group-state.mjs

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

// (a child's count against each other child, both ways, kept by the children themselves rather than by a key built a call)
function joins(state, x, y) {
  const { joined, holder, edgeEnds } = state;
  const known = joined.get(x)?.get(y);
  if (known !== undefined) return known;
  let n = 0;
  const hx = holder.get(x), hy = holder.get(y);
  for (const [a, b, c] of edgeEnds) if ((hx.has(a) && hy.has(b)) || (hy.has(a) && hx.has(b))) n += c;
  for (const [u, v] of [[x, y], [y, x]]) { if (!joined.has(u)) joined.set(u, new Map()); joined.get(u).set(v, n); }
  return n;
}

function weight(state, x) {
  const { weighed, holder, edgeEnds } = state;
  if (weighed.has(x)) return weighed.get(x);
  let n = 0;
  const hx = holder.get(x);
  for (const [a, b, c] of edgeEnds) if (hx.has(a) !== hx.has(b)) n += c;
  weighed.set(x, n);
  return n;
}

// sizes the container c and everything in it for the width maxW, its gaps and padding widened by `wide` (gap key -> px)
function measure(state, c, maxW, wide) {
  const { root, frame, inside, holder, ends } = state;
  if (!c.children) return;
  const innerW = maxW - c.pad.left - c.pad.right;
  for (const k of c.children) measure(state, k, innerW, wide);
  const flow = flowOrder(c.children, ends, (k, id) => inside.get(k).has(id));
  const gap = c.children.some((k) => k.children && k !== frame) ? PACK_ZONE_GAP : PACK_GAP;
  // a container of boxes (no zone inside it) is placed by relation weight (BUG-69-v3w)
  const boxesOnly = c !== root && c.children.every((k) => !k.children || k === frame);
  // BUG-77-ng0: a container whose rows could not widen their gaps as far as their channels asked holds fewer boxes a row
  const most = wide.get(gapKey.most(c)) ?? Infinity;
  let rows, centre = false;
  if (boxesOnly) {
    for (const k of c.children) holder.set(k, inside.get(k));
    ({ rows, centre } = weightedRows(c.children, flow, innerW, gap, (x, y) => joins(state, x, y), (x) => weight(state, x), most));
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
}
function place(c, x, y) {
  c.ax = x; c.ay = y;
  for (const k of c.children ?? []) place(k, x + c.eff.left + k.x, y + c.eff.top + k.y);
}

const box = (c) => ({ x: r2(c.ax), y: r2(c.ay), w: r2(c.w), h: r2(c.h) });

/**
 * Stage 1, pack: the state's containers measured and placed with the gap widths `wide`, and the drawing they begin: the boxes of
 * the nodes and zones (`out`) and what the lines keep off (`boxes`, `labels`, both as `obstacles`). It writes the sizes and places
 * into the state's containers, so heldOf, bandsOf and widen read the packing made last.
 */
export function packState(state, wide) {
  const { g, open, root, frame, leaves, zones, zoneNode } = state;
  measure(state, root, PACK_W, wide);
  place(root, 0, 0);
  const out = { nodes: {}, zones: {}, edges: {} };
  for (const l of leaves) out.nodes[l.id] = box(l);
  if (frame) out.nodes[frame.id] = box(frame);
  for (const z of zones) out.zones[z.id] = box(zoneNode.get(z.id));
  const boxes = leaves.map((l) => ({ id: l.id, ...box(l) }));
  const labels = zones.map((z) => { const r = out.zones[z.id]; return { id: `z:${z.id}`, x: r.x, y: r.y, w: Math.min(r.w, labelW(z.label ?? z.id, ZONE_PAD) - 12), h: ZONE_PAD.top - 8 }; });
  // BUG-81: the open group's frame title (its label and node count, at the frame's top left) is kept clear like a zone label
  if (frame) {
    const r = out.nodes[frame.id], text = g.list.find((x) => x.id === open).label;
    labels.push({ id: `f:${frame.id}`, x: r.x, y: r.y, w: Math.min(r.w, labelW(text, FRAME_PAD) - 12), h: FRAME_PAD.top - 2 });
  }
  const obstacles = [...boxes, ...labels];
  return { out, boxes, labels, obstacles };
}

// BUG-77-ng0: the gaps of the packing as bands in absolute coordinates, which tile the free space of the state: between two rows of
// a container (`hor`: the lines in it run across, along x), between two neighbours in a row (the lines run up and down), and
// each side of the padding of a zone or of the open frame; and the containers whose width held their gaps back
export function heldOf(root) {
  const held = [];
  const walk = (c) => { if (!c.children) return; if (c.held && Math.max(...c.rows.map((r) => r.length)) > 1) held.push(c); c.children.forEach(walk); };
  walk(root);
  return held;
}
export function bandsOf(root) {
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
}
// BUG-77-ng0: a gap carries the lanes of the channels that run in it. A channel narrower than its lanes need (laneDetours' demands)
// widens each gap whose band holds its middle line along the stretch it runs: by what the free width between the nearest boxes
// either side of it there lacks; a container whose width held its gaps back holds one box fewer a row. The state is then packed
// and routed again: at most WIDEN_PASSES times, a gap growing only, never past WIDEN_MAX. Deterministic: the demands come in key
// order and the widths are whole pixels.
// `drawing` is the one packed last; null when no gap grew.
export function widen(state, wide, drawing, rowRoom) {
  const { root, capFlag } = state, { demands } = drawing;
  const bands = bandsOf(root), held = heldOf(root);
  // (the open frame's title, which the lines keep clear of, is no box a channel's free width is measured to: counted as one, it
  // widened the gaps under a tighter growth cap into a taller state than a looser cap drew, against l27b)
  const boxes = drawing.obstacles.filter((r) => !r.id.startsWith('f:'));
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
}
