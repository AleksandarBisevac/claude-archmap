// layout/packing.mjs - how the boxes of a group state are packed: rows, gaps and their growth, the placement by relation weight, and the
// width a container needs for its label.
// Part of scripts/layout.mjs (the entry: the group states, layoutModel and the CLI); it never imports the entry.

import { up10, EPS, ZONE_PAD, nodeSize } from './geometry.mjs';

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
