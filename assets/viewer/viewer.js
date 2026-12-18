// archmap viewer - renders the embedded model, layout and (internal/shared builds only) issues.
// Everything drawn comes from three JSON blocks render.mjs inlines: #archmap-model, #archmap-layout and
// the optional #archmap-issues. Positions and edge routes are the build-time layout (ELK; a grouped view's states are packed
// in rows with direct lines by layout.mjs, BUG-66-v3w); nothing is hand-placed.
// No network access of any kind: the page is a single offline file.
//
// Layout of this file: (1) pure functions of the model (path finder, search, lineage, CRUD matrix, ER scene and
// markup, evidence links). They touch no DOM, and when the file is loaded without a `document` (node:test) they are
// handed to `module.exports` and nothing else runs. (2) The DOM: panes, tabs and event wiring.
(function(){
"use strict";

/* ═════════ (1) pure functions ═════════ */
const esc = s => String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const codeify = s => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");
const num = v => Math.round(v * 100) / 100;

/* Figure scale (pure): the smallest scale a figure opens at. Fitting a wide drawing to a narrow panel would shrink
   its text past reading, so below FIG_MIN_SCALE the figure opens at the floor and scrolls sideways; Fit stays one click away.
   naturalW is the drawing's width in px, availW the panel's. fit is the true whole-drawing scale (never above 1). */
// The floor is derived from a minimum drawn font, not a fixed fraction: the smallest svg text (SMALLEST_FIG_FONT user units, the
// .msg .numt badge number in viewer.css) must still draw at MIN_FONT_PX or more, so the floor is MIN_FONT_PX / SMALLEST_FIG_FONT (~0.86).
// BUG-79: every svg text rule is at least 11px, and the floor draws that smallest text at 9.5px (it was 9.5px text drawn at 8.5px).
const MIN_FONT_PX = 9.5;
const SMALLEST_FIG_FONT = 11;
const FIG_MIN_SCALE = MIN_FONT_PX / SMALLEST_FIG_FONT;
// a drawing that misses fitting by less than this (in scale) opens fitted: scrolling a few px sideways for it helps nobody
const FIT_TOLERANCE = 0.02;
function figureScale(naturalW, availW){
  const nat = Math.max(1, naturalW), avail = Math.max(0, availW);
  const fit = Math.min(1, avail / nat);
  const fitted = fit >= FIG_MIN_SCALE - FIT_TOLERANCE;
  return {fit:fit, scale:fitted ? fit : FIG_MIN_SCALE, fitted:fitted, scrolls:!fitted};
}

/* Figure camera (pure). One layout unit is one CSS px at k = 1 (100%), at every screen width. The camera is native scroll: the zoom
   k is the svg's drawn size over its viewBox, the pan is the canvas's scroll offsets. cam is {k, x, y} with x, y the scroll offsets
   in px; nat is the drawing's {w, h} in layout units; avail is the canvas's client {w, h} in px. A drawing smaller than the canvas
   is centred in it (offX, offY) and does not scroll. */
const ZOOM_MAX = 4, ZOOM_FLOOR = 0.25, ZOOM_EPS = 1e-3;
const ZOOM_STOPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 2, 3, 4];
// the whole drawing in view, never enlarged past cap; availH <= 0 fits the width only
function fitScale(natW, natH, availW, availH, cap){
  let k = Math.min(cap === undefined ? 1 : cap, Math.max(0, availW) / Math.max(1, natW));
  if (availH > 0) k = Math.min(k, availH / Math.max(1, natH));
  return k;
}
// the lowest zoom: ZOOM_FLOOR, or Fit when Fit is lower, so Fit is always reachable
const minScale = (natW, natH, availW, availH) => Math.min(ZOOM_FLOOR, fitScale(natW, natH, availW, availH));
const clampScale = (k, min, max) => Math.min(max === undefined ? ZOOM_MAX : max, Math.max(min, k));
// a wheel event's zoom: deltaY in px (a line is 16, a page 400), limited to +-50 per event; a mouse notch is about 1.41x
function wheelZoom(k, deltaY, deltaMode){
  const px = Math.max(-50, Math.min(50, deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? 400 : 1)));
  return k * Math.pow(2, -px * 0.01);
}
// a Safari gesture's zoom: the start zoom times the cumulative scale; a scale that is not a positive finite number leaves k alone
function gestureZoom(k, scale){
  return typeof scale === "number" && isFinite(scale) && scale > 0 ? k * scale : k;
}
// the next stop of the ladder above (dir > 0) or below k; the ends stay
function zoomStep(k, dir){
  if (dir > 0){ const up = ZOOM_STOPS.find(s => s > k + ZOOM_EPS); return up === undefined ? ZOOM_STOPS[ZOOM_STOPS.length - 1] : up; }
  const down = ZOOM_STOPS.filter(s => s < k - ZOOM_EPS).pop();
  return down === undefined ? ZOOM_STOPS[0] : down;
}
// the scroll limits at k, and the offset that centres a drawing smaller than the canvas
function panBounds(k, nat, avail){
  const w = nat.w * k, h = nat.h * k;
  return {maxX:Math.max(0, w - avail.w), maxY:Math.max(0, h - avail.h), offX:Math.max(0, (avail.w - w) / 2), offY:Math.max(0, (avail.h - h) / 2)};
}
function clampPan(cam, nat, avail){
  const b = panBounds(cam.k, nat, avail);
  return {k:cam.k, x:Math.min(b.maxX, Math.max(0, cam.x)), y:Math.min(b.maxY, Math.max(0, cam.y))};
}
// zoom to k2 keeping the drawing point under the canvas point (px, py) where it is (exact once the drawing overflows the canvas)
function zoomAt(cam, k2, px, py, nat, avail){
  const b1 = panBounds(cam.k, nat, avail), b2 = panBounds(k2, nat, avail);
  const ux = (cam.x + px - b1.offX) / cam.k, uy = (cam.y + py - b1.offY) / cam.k;
  return clampPan({k:k2, x:ux * k2 + b2.offX - px, y:uy * k2 + b2.offY - py}, nat, avail);
}
// the drawing point (layout units) at the canvas centre, and back: a camera kept across a resize or a tab switch
function cameraCentre(cam, nat, avail){
  const b = panBounds(cam.k, nat, avail);
  return {k:cam.k, cx:(cam.x + avail.w / 2 - b.offX) / cam.k, cy:(cam.y + avail.h / 2 - b.offY) / cam.k};
}
function cameraFromCentre(c, nat, avail){
  const b = panBounds(c.k, nat, avail);
  return clampPan({k:c.k, x:c.cx * c.k + b.offX - avail.w / 2, y:c.cy * c.k + b.offY - avail.h / 2}, nat, avail);
}
/* rect ({x, y, w, h} in layout units from the drawing's top-left corner) brought into view with pad px around it, by the least
   scroll; k is lowered only when the rect does not fit at k, and never below Fit */
function revealRect(cam, rect, nat, avail, pad){
  const p = pad === undefined ? 24 : pad;
  let k = cam.k;
  const need = Math.min((avail.w - 2 * p) / Math.max(1e-9, rect.w), (avail.h - 2 * p) / Math.max(1e-9, rect.h));
  if (need < k) k = Math.max(fitScale(nat.w, nat.h, avail.w, avail.h), need);
  const b = panBounds(k, nat, avail);
  const axis = (at, lo, hi, size) => hi - lo > size ? (lo + hi - size) / 2 : lo < at ? lo : hi > at + size ? hi - size : at;
  return clampPan({k:k,
    x:axis(cam.x, rect.x * k + b.offX - p, (rect.x + rect.w) * k + b.offX + p, avail.w),
    y:axis(cam.y, rect.y * k + b.offY - p, (rect.y + rect.h) * k + b.offY + p, avail.h)}, nat, avail);
}
const CAMERA_KEYS = {"+":"in", "=":"in", "-":"out", "_":"out", "0":"reset", "1":"fit", "f":"fit", "F":"fit"};
const cameraKey = key => Object.prototype.hasOwnProperty.call(CAMERA_KEYS, key) ? CAMERA_KEYS[key] : null;
/* The canvas height, chosen when the drawing changes and held while zooming: the drawing at its opening scale, at least 240px, at most
   the cap - the viewport height less 140px (at least 320px) so the sticky nav, the control row and the canvas fit on one screen, and
   60% of the viewport height on a phone (under 640px wide) so the page above and below stays reachable for scrolling. */
function canvasHeight(natH, kOpen, viewH, viewW, inset){
  const cap = Math.floor((viewW < 640 ? 0.6 * viewH : Math.max(320, viewH - 140)) + 1e-9);
  // BUG-88-7q7: the band the zoom row floats over (inset px, at the top or the bottom) is part of the canvas, outside the drawing
  return Math.min(cap, Math.max(Math.min(240, cap), Math.ceil(natH * kOpen + (inset || 0) - 1e-9)));
}
// BUG-88-7q7: the canvas reserves a band as high as its zoom row (the row's own height and a gap of FIG_BAR_GAP above and below it), so the
// drawing never starts under the row; the camera works on the rest of the canvas. The band is at the top, in every figure.
const FIG_BAR_GAP = 8;
const barInset = barH => barH > 0 ? Math.ceil(barH) + 2 * FIG_BAR_GAP : 0;
// which of Fit and 100% read as pressed: derived from k, not from the button clicked last (a small drawing: both)
const scaleButtons = (k, fit) => ({fit:Math.abs(k - fit) < ZOOM_EPS, full:Math.abs(k - 1) < ZOOM_EPS});
// the canvas edges with drawing scrolled out of view behind them ("l", "r", "t", "b", in that order): where the edge shadows go
function canvasEdges(sl, st, sw, sh, cw, ch){
  return (sl > 1 ? "l" : "") + (sl < sw - cw - 1 ? "r" : "") + (st > 1 ? "t" : "") + (st < sh - ch - 1 ? "b" : "");
}
// the drag distance (px) a press must move before it pans; a shorter press is a click
const PAN_THRESHOLD = 4;

/* Figure start (pure): the scroll position a figure that opens at the floor starts from. The drawing's left edge can be an empty
   zone corner, so the first screen would show no component: pick the window of availW px (starting just left of a component, within
   the scrollable range) that holds the most component centres; ties go to the leftmost window. items are {x, w} in px from the
   drawing's left edge; a drawing no wider than the window, or with no component, starts at 0. */
function figureStart(items, availW, totalW){
  const max = Math.max(0, Math.round(totalW) - Math.round(availW));
  if (!items || !items.length || max <= 0) return 0;
  const centres = items.map(i => i.x + i.w / 2);
  let best = 0, bestN = -1;
  const inView = s => centres.filter(c => c >= s && c <= s + availW).length;
  [0].concat(items.map(i => i.x - 16)).map(s => Math.min(max, Math.max(0, Math.round(s)))).sort((a, b) => a - b).forEach(s => {
    const n = inView(s);
    if (n > bestN){ bestN = n; best = s; }
  });
  // BUG-66-v3w: the start snaps to a component edge, so the left edge of the first screen never cuts a component (and its label) in
  // two. The boxes of a grouped figure sit in rows, so a start taken from one row's box can fall inside a wider box of another.
  // Two ways out: start just past the cut boxes (they are off the first screen) when that keeps as many components in view,
  // else step left until the start is clear of every box (each step moves left of a cut box, so this ends, at 0 at the latest).
  const cutAt = s => items.filter(i => i.x < s - 0.5 && i.x + i.w > s + 0.5);
  let cut = cutAt(best);
  if (cut.length){
    const right = Math.min(max, Math.round(Math.max.apply(null, cut.map(i => i.x + i.w))));
    if (!cutAt(right).length && inView(right) >= inView(best)) return right;
  }
  while (cut.length && best > 0){
    best = Math.max(0, Math.floor(Math.min.apply(null, cut.map(i => i.x))) - 16);
    cut = cutAt(best);
  }
  return best;
}

/* Figure start on both axes (pure): {x, y}, the scroll offsets a floor-opened figure starts from. A canvas that also overflows
   vertically can open on an empty band at the top, so the window is chosen on both axes: x as figureStart picks it over every
   component, then y over the components that sit in that horizontal window (the same rule on the transposed boxes). items are
   {x, y, w, h} in px from the drawing's top-left; avail and total are {w, h} in px. An axis that does not overflow starts at 0. */
function figureStartXY(items, avail, total){
  if (!items || !items.length) return {x:0, y:0};
  const x = figureStart(items, avail.w, total.w);
  const inX = items.filter(i => i.x + i.w / 2 >= x && i.x + i.w / 2 <= x + avail.w);
  const y = figureStart((inX.length ? inX : items).map(i => ({x:i.y, w:i.h})), avail.h, total.h);
  return {x:x, y:y};
}

// relation types: colour comes from the CSS (--rel-<type>); dash pattern and width make each type readable without colour.
const REL = {
  api:     {label:"HTTP API",               dash:null,      w:2},
  static:  {label:"Page or asset load",     dash:"2 4",     w:1.7},
  auth:    {label:"Identity and token",     dash:"7 4",     w:2},
  pull:    {label:"Data pull",              dash:null,      w:3.2},
  sql:     {label:"SQL",                    dash:null,      w:2},
  cache:   {label:"Cache read, write, clear", dash:null,    w:2},
  persist: {label:"Client storage",         dash:"1.5 3.5", w:2.2},
  call:    {label:"In-process call",        dash:null,      w:1.3},
  link:    {label:"Outbound link",          dash:"8 3 2 3", w:1.6},
  deploy:  {label:"Build and deploy",       dash:"10 5",    w:2},
  event:   {label:"Event",                  dash:"4 2 1 2", w:1.8},
  queue:   {label:"Queue message",          dash:"6 3",     w:2.4},
  depends: {label:"Depends on (order, wiring)", dash:"3 3",  w:1.6},
  lineage: {label:"Data lineage",           dash:"12 4",    w:2.6},
  artifact:{label:"Artifact pass-on",       dash:"9 3 1.5 3", w:2.1}
};
const relOf = k => (REL[k] ? k : "call");
// an inferred edge reads as inferred without losing its type: a solid type turns dashed ("7 4", like .rel.prov-inferred),
// a dashed type keeps its rhythm with longer dashes (so the dash is the weaker cue; the open arrowhead is the uniform one). The sheet fades it as well; it must not set a dasharray of its own.
function edgeDash(ty, inferred){
  if (!inferred) return ty.dash;
  if (!ty.dash) return "7 4";
  return ty.dash.split(" ").map((n, i) => i % 2 ? n : String(Math.round(Number(n) * 16) / 10)).join(" ");
}
// the dash cannot carry "inferred" alone (nine types already have one), so an inferred edge also points with an open
// (hollow) arrowhead, drawn for every type and independent of its dasharray
function edgeMarkerId(pre, k, inferred){ return pre + (inferred ? "-mi-" : "-m-") + k; }

/* Edge aggregation (pure, BUG-52): aggregateEdges(edges, groupOf) is one entry per (group of from, group of to, relation type),
   with the count, the member edge ids (sorted) and the confidence of the lot - "verified", "inferred" or "mixed" (inferred is how
   many of them are). groupOf(nodeId) is pluggable: the node itself, its zone or area, or a folder (the Explorer file tree reuses this
   for folder-level dependencies); an endpoint it gives no group (null, undefined or "") leaves its edge out. Relation types are never
   merged into one entry. The output does not depend on the order of the input: entries sort by from, to, type. Same-group entries
   (from === to) are kept; a caller that draws lines between groups drops them. */
function aggregateEdges(edges, groupOf){
  const by = new Map();
  (edges || []).forEach(e => {
    const a = groupOf(e.from), b = groupOf(e.to);
    if (a === null || a === undefined || a === "" || b === null || b === undefined || b === "") return;
    const from = String(a), to = String(b), type = String(e.type);
    const key = JSON.stringify([from, to, type]);
    let g = by.get(key);
    if (!g){ g = {from:from, to:to, type:type, count:0, ids:[], inferred:0, confidence:"verified"}; by.set(key, g); }
    g.count++; g.ids.push(String(e.id));
    if (e.confidence === "inferred") g.inferred++;
  });
  const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  return Array.from(by.values()).map(g => {
    g.ids.sort(cmp);
    g.confidence = g.inferred === 0 ? "verified" : g.inferred === g.count ? "inferred" : "mixed";
    return g;
  }).sort((p, q) => cmp(p.from, q.from) || cmp(p.to, q.to) || cmp(p.type, q.type));
}
/* A view is dense when it would draw more than EDGE_DENSE_MIN relations. The golden 34-component map (51 relations, the densest
   one every edge of which still reads at Fit) and this repository's own map (41) stay drawn edge by edge; at 80 a view of 30-40
   components carries more than two lines per box and the routes overlap into a mesh, which is what a real 81-component frontend map
   (248 relations) showed. A dense view draws the relations between two zones once per relation type (aggregateEdges by zone). */
const EDGE_DENSE_MIN = 80;
// an aggregate's line: verified and inferred keep the dash a single edge of that confidence has; a mix gets a dot-dash of its own,
// unlike every type's verified and inferred pattern, so a line with inferred members never reads as all-verified (nor all-inferred)
const MIXED_DASH = "1 3 7 3";
function aggDash(ty, confidence){ return confidence === "mixed" ? MIXED_DASH : edgeDash(ty, confidence === "inferred"); }
// thicker with the count, on a log scale and capped, so 2 and 200 relations both stay a line
function aggWidth(ty, count){ return num(ty.w + Math.min(6, 1.5 * Math.log2(Math.max(2, count)))); }
/* The lines a grouped view draws by default (pure, BUG-66-v3w). A real 81-component frontend grouped into 15 folders still drew 74
   lines, most of them a single import, and they read as one band of parallel strokes. The rule, documented:
   - a view with LINE_SHOW_MAX lines or fewer draws every one of them;
   - a crowded view draws every line `keep` asks for (a line that crosses a trust boundary, a line of the open group), however
     many there are, then fills the slots left under LINE_SHOW_MAX with the heaviest of the rest that carry LINE_WEIGHT_MIN
     relations or more (only these optional lines are capped, BF8-R4); a line of one relation is never an optional pick; ties
     go by from, to, type, so the choice does not depend on the input order;
   - every other line is still drawn, hidden, and shows while it is hovered, pinned (search, path finder), lit by the flow player,
     or after "Show all N relations" (the button states how many are hidden).
   Returns the kept lines in their input order. */
const LINE_WEIGHT_MIN = 2;
const LINE_SHOW_MAX = 20;
// how far apart the lines of different types between the same two ends of a grouped view are drawn (layout.mjs PEER_GAP keeps
// that much more room around them, BUG-67-v3w)
const PEER_GAP = 9;
function linesShown(lines, keep){
  const all = (lines || []).slice();
  if (all.length <= LINE_SHOW_MAX) return all;
  const must = l => !!(keep && keep(l));
  const key = l => l.from + "\u0000" + l.to + "\u0000" + l.type;
  const cmp = (p, q) => (q.count - p.count) || (key(p) < key(q) ? -1 : key(p) > key(q) ? 1 : 0);
  // every `keep` line stays whatever their number (BF8-R4); only the optional heavy lines are capped, in the slots that remain
  const pick = new Set(all.filter(must));
  all.filter(l => !pick.has(l) && l.count >= LINE_WEIGHT_MIN).sort(cmp).slice(0, Math.max(0, LINE_SHOW_MAX - pick.size)).forEach(l => pick.add(l));
  return all.filter(l => pick.has(l));
}
/* A direct line of a grouped view (pure, BUG-66-v3w): between two points on the sides of its boxes (ends, [[x, y], [x, y]]), straight,
   or a quadratic curve through `mid` when the layout bowed it to clear the boxes between (layout.mjs directLine). `off` moves the
   line across itself, so the lines of other types and the other direction between the same two boxes stay apart: the side is
   taken from the pair's id order (`sign`), not from the line's direction, so two opposite lines with opposite offsets do not
   meet. `along` (-0.5..0.5) moves the count badge along the line. Returns the path, the badge point and the points it passes. */
function curveGeom(ends, mid, off, sign, along){
  const p = ends[0], q = ends[1];
  const dx = q[0] - p[0], dy = q[1] - p[1], L = Math.max(1, Math.hypot(dx, dy));
  const o = (off || 0) * (sign < 0 ? -1 : 1), nx = -dy / L * o, ny = dx / L * o;
  const a = [p[0] + nx, p[1] + ny], b = [q[0] + nx, q[1] + ny];
  const m = mid ? [mid[0] + nx, mid[1] + ny] : [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const c = [2 * m[0] - (a[0] + b[0]) / 2, 2 * m[1] - (a[1] + b[1]) / 2];
  const t = 0.5 + (along || 0), u = 1 - t;
  const at = [u * u * a[0] + 2 * u * t * c[0] + t * t * b[0], u * u * a[1] + 2 * u * t * c[1] + t * t * b[1]];
  const P = v => num(v[0]) + "," + num(v[1]);
  return {d:"M" + P(a) + (mid ? " Q" + P(c) + " " : " L") + P(b), mid:[num(at[0]), num(at[1])], pts:[a, m, b]};
}
/* A group-state line's drawing (pure, BUG-67-v3w). route is sceneRoute's: {ends, mid} a direct line (straight, or bowed through mid),
   or {pts} a detour the layout routed around the boxes in its way (layout.mjs routeDetour), drawn as the rounded polyline through
   its points. `off` sets apart the lines of other types between the same two ends: a detour's every stretch moves `off` to its
   left; a direct line's ends slide `off` along the sides of their boxes (ra, rb) - so they stay on them, never inside - and its
   bow moves `off` to the left with them. `along` (-0.5..0.5) moves the count badge along the line. */
function routeGeom(route, off, along, ra, rb){
  off = off || 0; along = along || 0;
  if (route.pts){
    const P = route.pts, n = P.length, nrm = [];
    for (let i = 0; i < n - 1; i++){ const dx = P[i+1][0] - P[i][0], dy = P[i+1][1] - P[i][1], L = Math.hypot(dx, dy) || 1; nrm.push([-dy / L, dx / L]); }
    const pts = P.map((p, i) => {
      const a = nrm[Math.max(0, i - 1)], b = nrm[Math.min(n - 2, i)];
      if (i === 0 || i === n - 1 || Math.abs(a[0] * b[1] - a[1] * b[0]) < 1e-6) return [num(p[0] + a[0] * off), num(p[1] + a[1] * off)];
      return [num(p[0] + (a[0] + b[0]) * off), num(p[1] + (a[1] + b[1]) * off)]; // a square corner: both stretches moved
    });
    let bi = 0, best = -1;
    for (let i = 0; i < n - 1; i++){ const L = Math.hypot(pts[i+1][0] - pts[i][0], pts[i+1][1] - pts[i][1]); if (L > best){ best = L; bi = i; } }
    const t = 0.5 + Math.max(-0.4, Math.min(0.4, along)), u = 1 - t;
    return {d:roundedPath(pts, 7), mid:[num(u * pts[bi][0] + t * pts[bi+1][0]), num(u * pts[bi][1] + t * pts[bi+1][1])], pts:pts};
  }
  const p = route.ends[0], q = route.ends[1];
  if (!off) return curveGeom(route.ends, route.mid, 0, 1, along);
  const L = Math.max(1, Math.hypot(q[0] - p[0], q[1] - p[1])), nx = -(q[1] - p[1]) / L, ny = (q[0] - p[0]) / L;
  const slide = (e, r) => {
    if (!r) return [e[0] + nx * off, e[1] + ny * off];
    const vertical = Math.min(Math.abs(e[0] - r.x), Math.abs(e[0] - r.x - r.w)) <= Math.min(Math.abs(e[1] - r.y), Math.abs(e[1] - r.y - r.h));
    const s = (vertical ? ny : nx) < 0 ? -off : off;
    return vertical ? [e[0], Math.max(r.y, Math.min(r.y + r.h, e[1] + s))] : [Math.max(r.x, Math.min(r.x + r.w, e[0] + s)), e[1]];
  };
  return curveGeom([slide(p, ra), slide(q, rb)], route.mid ? [route.mid[0] + nx * off, route.mid[1] + ny * off] : null, 0, 1, along);
}
/* The detail panel of an aggregate: every member relation with its endpoints, confidence, description and evidence, each one a
   data-edge button that brings out that relation on the drawing. */
function aggregateDetailHtml(agg, model, labelOf){
  const nodes = {}, zones = {}, edges = {};
  ((model && model.nodes) || []).forEach(n => { nodes[n.id] = n; });
  ((model && model.zones) || []).forEach(z => { zones[z.id] = z; });
  ((model && model.edges) || []).forEach(e => { edges[e.id] = e; });
  const meta = (model && model.meta) || {};
  // labelOf names a folder group (BUG-61-v3w); a zone or a node is named from the model
  const groupLabel = g => (labelOf && labelOf(g)) || (zones[g] ? zones[g].label || g : nodes[g] ? nodes[g].title : g);
  const k = relOf(agg.type), ty = REL[k];
  const conf = agg.confidence === "mixed" ? ", " + agg.inferred + " of them inferred" : agg.confidence === "inferred" ? ", all inferred" : "";
  const items = agg.ids.map(id => {
    const e = edges[id]; if (!e) return "";
    const a = nodes[e.from], b = nodes[e.to];
    const ev = (e.evidence || []).map(x => evidenceChipHtml(meta, x.path, x.lines)).join("");
    return '<li class="t-' + k + '"><i></i><span><button class="lnk" data-edge="' + esc(e.id) + '">' + esc(a ? a.title : e.from) + ' → ' + esc(b ? b.title : e.to) + '</button>' +
      ' <span class="muted">· ' + (e.confidence === "inferred" ? "inferred" : "verified") + '</span>' +
      (e.desc || e.label ? '<br><span class="muted">' + codeify(e.desc || e.label) + '</span>' : '') +
      (ev ? '<br><span class="refs">' + ev + '</span>' : '') + '</span></li>';
  }).join("");
  return '<div class="d-head"><h3>' + esc(groupLabel(agg.from)) + ' → ' + esc(groupLabel(agg.to)) + '</h3></div>' +
    '<p class="d-role">' + agg.count + ' ' + esc(ty.label) + ' relations drawn as one line' + conf + '. Click the line again to fold them.</p>' +
    '<div class="d-cols"><div><h4>Relations</h4><ul class="conn">' + items + '</ul></div></div>';
}
const ZK = {browser:"Browser", edge:"Edge", service:"Service", data:"Data", platform:"Platform", external:"External", delivery:"Delivery"};
const SEVN = {high:"High", med:"Medium", low:"Low"};
const SEVR = {high:3, med:2, low:1};
const OPS = [["C","create"],["R","read"],["U","update"],["D","delete"]];

/* evidence links: repoUrl/blob/<commit>/<path>#L<a>-L<b> */
function repoBase(meta){
  const u = meta && meta.repoUrl; if (typeof u !== "string") return null;
  try { const p = new URL(u); return (p.protocol === "https:" || p.protocol === "http:") ? u.replace(/\/+$/, "") : null; } catch (err) { return null; }
}
function evidenceUrl(meta, path, lines){
  const base = repoBase(meta);
  if (!base || !meta.commit) return null;
  const m = /^(\d+)(?:-(\d+))?$/.exec(lines || "");
  const frag = m ? "#L" + m[1] + (m[2] ? "-L" + m[2] : "") : "";
  return base + "/blob/" + encodeURIComponent(meta.commit) + "/" + String(path).split("/").map(encodeURIComponent).join("/") + frag;
}
function evidenceChipHtml(meta, path, lines){
  const label = path + (lines ? ":" + lines : "");
  const url = evidenceUrl(meta, path, lines);
  if (!url) return '<code>' + esc(label) + '</code>';
  return '<a class="evchip" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer"><code>' + esc(label) + '</code></a>';
}
function refChipHtml(meta, ref){
  const m = /^(.*):(\d+(?:-\d+)?)$/.exec(String(ref));
  return m ? evidenceChipHtml(meta, m[1], m[2]) : '<code>' + esc(ref) + '</code>';
}

/* views: a deployment or trust view is recognised by an explicit `kind`, else by its id or title */
function viewRole(v){
  const k = v && typeof v.kind === "string" ? v.kind.toLowerCase() : "";
  if (k === "deployment" || k === "trust" || k === "graph") return k;
  const s = ((v && v.id) || "") + " " + ((v && v.title) || "");
  if (/trust|boundar/i.test(s)) return "trust";
  if (/deploy|release|topolog|infra/i.test(s)) return "deployment";
  return "graph";
}

/* path finder: breadth-first search, so the first path found is a shortest one. Edges are walked in both
   directions unless opts.directed. Ties are broken by edge order, so the result is deterministic.
   Returns {nodes:[ids], edges:[edge ids]} or null when the two nodes are not connected. */
function findPath(edges, from, to, opts){
  const directed = !!(opts && opts.directed);
  if (from === undefined || to === undefined || from === "" || to === "") return null;
  if (from === to) return {nodes:[from], edges:[]};
  const adj = new Map();
  const link = (a, b, id) => { if (!adj.has(a)) adj.set(a, []); adj.get(a).push({to:b, edge:id}); };
  (edges || []).forEach(e => { link(e.from, e.to, e.id); if (!directed) link(e.to, e.from, e.id); });
  if (!adj.has(from) || !adj.has(to)) return null;
  const prev = new Map([[from, null]]);
  const queue = [from];
  for (let qi = 0; qi < queue.length; qi++){
    const cur = queue[qi];
    for (const step of adj.get(cur) || []){
      if (prev.has(step.to)) continue;
      prev.set(step.to, {node:cur, edge:step.edge});
      if (step.to === to){
        const nodes = [to], used = [];
        for (let at = to; prev.get(at); at = prev.get(at).node){ nodes.push(prev.get(at).node); used.push(prev.get(at).edge); }
        return {nodes:nodes.reverse(), edges:used.reverse()};
      }
      queue.push(step.to);
    }
  }
  return null;
}

/* lineage of an entity: its store, the components with access rows on it, the edges from those components to
   the store, and the callers upstream of the accessors up to maxDepth hops. */
function lineageOf(model, entityId, maxDepth){
  const depthLimit = maxDepth === undefined ? 2 : maxDepth;
  const ent = (model.entities || []).find(e => e.id === entityId);
  if (!ent) return null;
  const rows = (model.access || []).filter(a => a.entity === entityId);
  const edges = model.edges || [];
  const depth = new Map();
  if (ent.store) depth.set(ent.store, 0);
  rows.forEach(r => { if (!depth.has(r.node)) depth.set(r.node, 1); });
  const used = new Set();
  const accessors = new Set(rows.map(r => r.node));
  edges.forEach(e => { if (accessors.has(e.from) && e.to === ent.store) used.add(e.id); });
  let frontier = Array.from(accessors);
  for (let d = 1; d <= depthLimit && frontier.length; d++){
    const next = [];
    edges.forEach(e => {
      if (!frontier.includes(e.to) || e.from === ent.store) return;
      used.add(e.id);
      if (!depth.has(e.from)){ depth.set(e.from, d + 1); next.push(e.from); }
    });
    frontier = next;
  }
  return {entity:entityId, store:ent.store, access:rows,
          nodes:Array.from(depth.keys()), edges:edges.filter(e => used.has(e.id)).map(e => e.id)};
}

/* search over nodes, edges, entities and sequences. Every word of the query must occur in the item. `files` (optional, repo
   paths) adds a "file" hit for each path that holds every word; the file hits come after the last node hit. */
function searchModel(model, query, limit, files){
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const nodeTitle = {}; (model.nodes || []).forEach(n => { nodeTitle[n.id] = n.title; });
  const items = [];
  (model.nodes || []).forEach(n => items.push({kind:"node", id:n.id, title:n.title, detail:n.kind + (n.role ? " · " + n.role : ""),
    hay:[n.id, n.title, n.kind, n.role, (n.sub || []).join(" ")]}));
  (model.edges || []).forEach(e => items.push({kind:"edge", id:e.id, title:(nodeTitle[e.from] || e.from) + " → " + (nodeTitle[e.to] || e.to),
    detail:(REL[relOf(e.type)].label) + (e.label ? " · " + e.label : ""), hay:[e.id, e.type, e.label, e.desc, nodeTitle[e.from], nodeTitle[e.to]]}));
  (model.entities || []).forEach(e => items.push({kind:"entity", id:e.id, title:e.name || e.id, detail:(e.kind || "table") + " in " + e.store,
    hay:[e.id, e.name, e.store, (e.fields || []).map(f => f.name).join(" ")]}));
  (model.sequences || []).forEach(s => items.push({kind:"sequence", id:s.id, title:s.title, detail:s.summary || "",
    hay:[s.id, s.title, s.summary, (s.steps || []).map(st => [st.t, st.d].filter(Boolean).join(" ")).join(" ")]}));
  const order = {node:0, entity:1, sequence:2, edge:3};
  const out = [];
  items.forEach(it => {
    const hay = it.hay.filter(x => typeof x === "string").join(" ").toLowerCase();
    if (!words.every(w => hay.indexOf(w) >= 0)) return;
    const t = String(it.title).toLowerCase();
    const score = words.every(w => t.indexOf(w) === 0 || t.indexOf(" " + w) >= 0) ? 3 : words.every(w => t.indexOf(w) >= 0) ? 2 : 1;
    out.push({kind:it.kind, id:it.id, title:it.title, detail:it.detail, score:score});
  });
  out.sort((a, b) => (b.score - a.score) || (order[a.kind] - order[b.kind]) || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
  const max = limit === undefined ? 20 : limit;
  if (Array.isArray(files) && files.length){
    const hits = [];
    files.forEach(p => {
      const low = String(p).toLowerCase();
      if (words.every(w => low.indexOf(w) >= 0)){
        const base = low.slice(low.lastIndexOf("/") + 1), cut = String(p).lastIndexOf("/");
        hits.push({kind:"file", id:String(p), title:String(p).slice(cut + 1), detail:cut < 0 ? "" : String(p).slice(0, cut), score:words.every(w => base.indexOf(w) === 0) ? 3 : 1});
      }
    });
    hits.sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let last = -1;
    out.forEach((h, i) => { if (h.kind === "node") last = i; });
    out.splice.apply(out, [last + 1, 0].concat(hits.slice(0, Math.max(0, max))));
  }
  return out.slice(0, max);
}

/* CRUD matrix: nodes that have access rows (model order) by all entities (model order). One cell per
   node/entity pair that has a row; a pair given twice has its operations merged. */
function crudMatrix(model){
  const access = model.access || [];
  const withRows = new Set(access.map(a => a.node));
  const nodes = (model.nodes || []).filter(n => withRows.has(n.id));
  const entities = model.entities || [];
  const cells = new Map();
  access.forEach(a => {
    const k = a.node + "\u0000" + a.entity;
    const c = cells.get(k) || {node:a.node, entity:a.entity, ops:"", evidence:[]};
    OPS.forEach(o => { if (String(a.ops).indexOf(o[0]) >= 0 && c.ops.indexOf(o[0]) < 0) c.ops += o[0]; });
    c.ops = OPS.map(o => o[0]).filter(l => c.ops.indexOf(l) >= 0).join("");
    (a.evidence || []).forEach(ev => c.evidence.push(ev));
    cells.set(k, c);
  });
  return {nodes:nodes, entities:entities, cells:cells};
}
function opsWords(ops){ return OPS.filter(o => String(ops).indexOf(o[0]) >= 0).map(o => o[1]).join(", "); }
function crudHtml(model){
  const mx = crudMatrix(model);
  let h = '<table class="crud"><thead><tr><th class="corner" scope="col">Component</th>';
  mx.entities.forEach(e => { h += '<th scope="col"><button class="lnk" data-entity="' + esc(e.id) + '">' + esc(e.name || e.id) + '</button></th>'; });
  h += '</tr></thead><tbody>';
  mx.nodes.forEach(n => {
    h += '<tr><th scope="row"><button class="lnk" data-node="' + esc(n.id) + '">' + esc(n.title) + '</button></th>';
    mx.entities.forEach(e => {
      const c = mx.cells.get(n.id + "\u0000" + e.id);
      if (!c){ h += '<td class="empty"></td>'; return; }
      h += '<td class="cell" data-node="' + esc(n.id) + '" data-entity="' + esc(e.id) + '" data-ops="' + esc(c.ops) + '">' +
        '<button class="opb" aria-label="' + esc(n.title + " on " + (e.name || e.id) + ": " + opsWords(c.ops)) + '">' +
        c.ops.split("").map(l => '<span class="op op-' + l.toLowerCase() + '">' + l + '</span>').join("") + '</button></td>';
    });
    h += '</tr>';
  });
  return h + '</tbody></table>';
}

/* ER scene: the cards and relation routes of the layout's `er` block, joined with the model. */
const PROV_RANK = {declared:0, observed:1, inferred:2};
const provOf = p => (PROV_RANK[p] !== undefined ? p : "declared");
// Same keying as layout.mjs: "<from.entity>.<from.field>-><to.entity>.<to.field>", a repeated one gets "#n".
function relationKeys(model){
  const used = new Map();
  return (model.relations || []).map(r => {
    const base = r.from.entity + "." + r.from.field + "->" + r.to.entity + "." + r.to.field;
    const n = (used.get(base) || 0) + 1; used.set(base, n);
    return {key:n === 1 ? base : base + "#" + n, rel:r};
  });
}
// Crow's foot cardinality: the cardinality is read with the "many" end on the side that holds the key (`from`)
// for 1-n, on both ends for n-m and neither for 1-1.
function manyEnds(card){ return {from:card === "1-n" || card === "n-m", to:card === "n-m"}; }
// The glyph at point p of a line arriving from point q: three prongs for many, a bar across the line for one.
function crowFoot(p, q, many){
  const dx = q[0] - p[0], dy = q[1] - p[1], len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len, nx = -uy, ny = ux;
  if (many){
    const bx = p[0] + ux * 12, by = p[1] + uy * 12;
    return "M" + num(bx + nx * 6) + "," + num(by + ny * 6) + " L" + num(p[0]) + "," + num(p[1]) + " L" + num(bx - nx * 6) + "," + num(by - ny * 6);
  }
  const bx = p[0] + ux * 10, by = p[1] + uy * 10;
  return "M" + num(bx + nx * 6) + "," + num(by + ny * 6) + " L" + num(bx - nx * 6) + "," + num(by - ny * 6);
}
function erScene(model, erLayout){
  const L = (erLayout && erLayout.entities) || {};
  const relLayout = (erLayout && erLayout.relations) || {};
  const incoming = new Set(), outgoing = new Map();
  (model.relations || []).forEach(r => { outgoing.set(r.from.entity + "\u0000" + r.from.field, r.to.entity + "." + r.to.field); incoming.add(r.to.entity + "\u0000" + r.to.field); });
  const cards = [], byId = {};
  (model.entities || []).forEach(e => {
    const p = L[e.id]; if (!p) return;
    const fields = (e.fields || []).map((f, i) => {
      const port = (p.ports && p.ports[f.name]) || {x:0, y:30 + 22 * i + 11, side:"EAST"};
      const target = f.fk ? f.fk.entity + "." + f.fk.field : (outgoing.get(e.id + "\u0000" + f.name) || null);
      return {name:f.name, type:f.type || "", pk:!!f.pk, fk:!!(f.fk || target), fkTo:target, nullable:!!f.nullable, prov:provOf(f.provenance),
              y:p.y + 30 + 22 * i, port:[p.x + port.x, p.y + port.y], referenced:incoming.has(e.id + "\u0000" + f.name)};
    });
    const provs = new Set(fields.map(f => f.prov));
    const card = {id:e.id, name:e.name || e.id, kind:e.kind || "table", store:e.store, x:p.x, y:p.y, w:p.w, h:p.h, fields:fields,
                  prov:provs.size === 1 ? Array.from(provs)[0] : provs.size === 0 ? "declared" : "mixed"};
    cards.push(card); byId[e.id] = card;
  });
  const relations = [];
  relationKeys(model).forEach(({key, rel}) => {
    const a = byId[rel.from.entity], b = byId[rel.to.entity]; if (!a || !b) return;
    const fa = a.fields.find(f => f.name === rel.from.field), fb = b.fields.find(f => f.name === rel.to.field);
    const secs = relLayout[key] && relLayout[key].sections;
    let pts = [];
    (secs || []).forEach(sec => [sec.startPoint].concat(sec.bendPoints || [], [sec.endPoint]).forEach(q => {
      if (!q) return;
      const last = pts[pts.length - 1];
      if (!last || last[0] !== q.x || last[1] !== q.y) pts.push([q.x, q.y]);
    }));
    if (pts.length < 2){
      const pa = fa ? fa.port : [a.x + a.w, a.y + a.h / 2], pb = fb ? fb.port : [b.x, b.y + b.h / 2];
      pts = [pa, pb];
    }
    const many = manyEnds(rel.cardinality);
    relations.push({key:key, rel:rel, prov:provOf(rel.provenance), kind:rel.kind, cardinality:rel.cardinality, pts:pts,
      foot:[crowFoot(pts[0], pts[1], many.from), crowFoot(pts[pts.length - 1], pts[pts.length - 2], many.to)].join(" ")});
  });
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const grow = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
  cards.forEach(c => { grow(c.x, c.y); grow(c.x + c.w, c.y + c.h); });
  relations.forEach(r => r.pts.forEach(p => grow(p[0], p[1])));
  if (!isFinite(x0)){ x0 = 0; y0 = 0; x1 = 400; y1 = 120; }
  const pad = 24;
  return {cards:cards, relations:relations, box:{x:x0 - pad, y:y0 - pad, w:(x1 - x0) + 2 * pad, h:(y1 - y0) + 2 * pad}};
}
function roundedPath(pts, rad){
  let d = "M" + pts[0][0] + "," + pts[0][1];
  for (let i = 1; i < pts.length - 1; i++){
    const [x0,y0] = pts[i-1], [x1,y1] = pts[i], [x2,y2] = pts[i+1];
    const d1 = Math.hypot(x1-x0, y1-y0) || 1, d2 = Math.hypot(x2-x1, y2-y1) || 1;
    const rr = Math.min(rad, d1/2, d2/2);
    const ax = x1 + (x0-x1)/d1*rr, ay = y1 + (y0-y1)/d1*rr, bx = x1 + (x2-x1)/d2*rr, by = y1 + (y2-y1)/d2*rr;
    d += " L" + ax + "," + ay + " Q" + x1 + "," + y1 + " " + bx + "," + by;
  }
  const last = pts[pts.length-1];
  return d + " L" + last[0] + "," + last[1];
}
const PROV_WORD = {declared:"declared in the schema", observed:"observed from the live database", inferred:"inferred from names", mixed:"mixed provenance"};
// The inner SVG markup of the ER diagram. opts.issues: {entityId: {count, sev}} for badges.
function erMarkup(model, erLayout, opts){
  const sc = erScene(model, erLayout), issues = (opts && opts.issues) || {};
  let h = '<g class="er-rels">';
  sc.relations.forEach(r => {
    const d = roundedPath(r.pts, 8);
    h += '<g class="rel prov-' + r.prov + ' kind-' + esc(r.kind) + '" data-key="' + esc(r.key) + '" data-from="' + esc(r.rel.from.entity) + '" data-to="' + esc(r.rel.to.entity) + '">' +
      '<path class="hit" d="' + d + '"/><path class="ln" d="' + d + '"/><path class="cf" d="' + r.foot + '"/>' +
      '<title>' + esc(r.rel.from.entity + "." + r.rel.from.field + " → " + r.rel.to.entity + "." + r.rel.to.field + " · " + r.cardinality + " · " + r.kind + " · " + (PROV_WORD[r.prov] || r.prov)) + '</title></g>';
  });
  h += '</g><g class="er-ents">';
  sc.cards.forEach(c => {
    const hd = "M" + c.x + "," + (c.y + 30) + " V" + (c.y + 7) + " Q" + c.x + "," + c.y + " " + (c.x + 7) + "," + c.y +
      " H" + (c.x + c.w - 7) + " Q" + (c.x + c.w) + "," + c.y + " " + (c.x + c.w) + "," + (c.y + 7) + " V" + (c.y + 30) + " Z";
    h += '<g class="ent prov-' + c.prov + ' ek-' + esc(c.kind) + '" data-entity="' + esc(c.id) + '" tabindex="-1" role="button" aria-label="' + esc(c.name + ", " + c.kind + " in " + c.store + ", " + c.fields.length + " fields") + '">' +
      '<rect class="eb" x="' + c.x + '" y="' + c.y + '" width="' + c.w + '" height="' + c.h + '" rx="7"/>' +
      '<path class="ehd" d="' + hd + '"/>' +
      '<text class="en" x="' + (c.x + 10) + '" y="' + (c.y + 19.5) + '">' + esc(c.name) + '</text>' +
      '<text class="ek" x="' + (c.x + c.w - 9) + '" y="' + (c.y + 19.5) + '" text-anchor="end">' + esc(c.kind) + '</text>';
    c.fields.forEach((f, i) => {
      const fy = c.y + 30 + 22 * i;
      h += '<g class="fld prov-' + f.prov + (f.pk ? " pk" : "") + (f.fk ? " fk" : "") + (f.nullable ? " nullable" : "") + '" data-field="' + esc(f.name) + '">' +
        '<rect class="fr" x="' + c.x + '" y="' + fy + '" width="' + c.w + '" height="22"/>' +
        (f.prov !== "declared" ? '<line class="pbar" x1="' + (c.x + 2.5) + '" x2="' + (c.x + 2.5) + '" y1="' + (fy + 3) + '" y2="' + (fy + 19) + '"/>' : '') +
        (f.pk ? '<text class="mk mk-pk" x="' + (c.x + 9) + '" y="' + (fy + 15) + '">PK</text>' : '') +
        (f.fk ? '<text class="mk mk-fk" x="' + (c.x + 29) + '" y="' + (fy + 15) + '">FK</text>' : '') +
        '<text class="fn" x="' + (c.x + 52) + '" y="' + (fy + 15) + '">' + esc(f.name) + '</text>' +
        '<text class="ft" x="' + (c.x + c.w - 9) + '" y="' + (fy + 15) + '" text-anchor="end">' + esc(f.type) + (f.nullable ? "?" : "") + '</text>' +
        '<title>' + esc(f.name + (f.type ? " " + f.type : "") + " · " + (PROV_WORD[f.prov] || f.prov) + (f.fkTo ? " · references " + f.fkTo : "")) + '</title></g>';
    });
    const is = issues[c.id];
    if (is && is.count) h += '<circle class="bdg sev-' + esc(is.sev) + '" cx="' + (c.x + c.w - 3) + '" cy="' + (c.y + 3) + '" r="8.5"/><text class="bdt" x="' + (c.x + c.w - 3) + '" y="' + (c.y + 6.5) + '" text-anchor="middle">' + is.count + '</text>';
    h += '</g>';
  });
  return {viewBox:sc.box.x + " " + sc.box.y + " " + sc.box.w + " " + sc.box.h, width:sc.box.w, inner:h + '</g>', scene:sc};
}

/* Grouped views (pure, BUG-61-v3w). layout.mjs groups a view with many nodes and many edges by the common folder of its nodes' paths
   (else by zone) and writes the view's `groups`: the group list, each node's group (`of`), the collapsed state and one laid-out
   state per open group. One group is open at a time: opening another closes the first, so every state the viewer shows is laid
   out at build time (no ELK in the page). drawnAs(groups, open, id) is what stands for a node on the drawing: the node itself when
   it is in no group or in the open one, else its group's box; it is the groupOf the edges are aggregated by. */
function drawnAs(groups, open, id){
  const g = groups && groups.of ? groups.of[id] : undefined;
  return g && g !== open ? g : id;
}
/* The group to open so that the given nodes show (search, path finder, flow player, an issue anchor): the open group stays when it
   holds one of them or none of them is in a group; otherwise the group of the first of them that is in one. */
function groupToOpen(groups, ids, open){
  const of = (groups && groups.of) || {};
  const grouped = (ids || []).filter(id => of[id]);
  if (!grouped.length) return open === undefined ? null : open;
  if (open && grouped.some(id => of[id] === open)) return open;
  return of[grouped[0]];
}
/* The groups a view is drawn with: the layout's `groups` entry when it is whole (every listed group has a box when collapsed and
   a laid-out open state, every member of the view is in a group or placed), else null - an older layout, or one older than the
   model, draws the view ungrouped. */
function viewGroups(layout, viewId, nodeIds){
  const views = layout && layout.views && typeof layout.views === "object" ? layout.views : {};
  const g = Object.prototype.hasOwnProperty.call(views, viewId) && views[viewId] ? views[viewId].groups : null;
  if (!g || !Array.isArray(g.list) || !g.list.length || !g.of || !g.collapsed || !g.open) return null;
  const ok = st => st && st.nodes && st.zones && st.edges;
  if (!ok(g.collapsed)) return null;
  for (const grp of g.list){
    const o = g.open[grp.id];
    if (!grp || !Array.isArray(grp.nodes) || !g.collapsed.nodes[grp.id] || !ok(o) || !o.nodes[grp.id] || !grp.nodes.every(id => o.nodes[id] && g.of[id] === grp.id)) return null;
  }
  if (!nodeIds.every(id => (g.of[id] && g.list.some(x => x.id === g.of[id])) || g.collapsed.nodes[id])) return null;
  return g;
}

/* The position maps a view is drawn from (BUG-51): the view's own entry in the layout's `views` section when it places every
   node and zone the view draws, else the global graph - a layout written before per-view layouts, or one older than the model,
   still renders as it did. Returns {n, z, e, own}: node rects, zone rects, edge routes by id, and whether they are the view's own. */
function viewPositions(layout, viewId, nodeIds, zoneIds){
  const g = (layout && layout.graph) || {};
  const views = layout && layout.views && typeof layout.views === "object" ? layout.views : {};
  const own = Object.prototype.hasOwnProperty.call(views, viewId) ? views[viewId] : null;
  if (own && own.nodes && own.zones && nodeIds.every(id => own.nodes[id]) && zoneIds.every(id => own.zones[id]))
    return {n:own.nodes, z:own.zones, e:own.edges || {}, own:true};
  return {n:g.nodes || {}, z:g.zones || {}, e:g.edges || {}, own:false};
}

/* trust boundaries: one dashed enclosure around each top-level zone of a view. A zone flagged `outside` is
   untrusted; the rest are inside the boundary. A relation crosses a boundary when its two ends differ in trust. */
function trustBoundaries(zones, rects, zoneById){
  const inView = new Set(zones.map(z => z.id));
  return zones.filter(z => !(z.parent !== undefined && inView.has(z.parent)) && rects[z.id]).map(z => {
    const r = rects[z.id];
    return {zone:z.id, label:z.label || z.id, trusted:!(zoneById[z.id] && zoneById[z.id].outside),
            x:r.x - 12, y:r.y - 18, w:r.w + 24, h:r.h + 30};
  });
}
function rootZoneOf(zoneId, zoneById){
  const seen = new Set(); let z = zoneById[zoneId], root = zoneId;
  while (z && !seen.has(z.id)){ seen.add(z.id); root = z.id; z = z.parent !== undefined ? zoneById[z.parent] : null; }
  return root;
}
function crossesTrust(zoneA, zoneB, zoneById){
  const ra = rootZoneOf(zoneA, zoneById), rb = rootZoneOf(zoneB, zoneById);
  if (ra === rb) return false;
  const trusted = id => !(zoneById[id] && zoneById[id].outside);
  return trusted(ra) !== trusted(rb);
}

/* Flow player (pure): a sequence whose participants carry `node` can be played on the architecture graph, one frame per
   message. A frame names the nodes its two participants point at and the model edge between them (the arrow's own direction
   first, else the reverse, which is how a response finds the call's edge); a node the model lacks is never lit. */
const FLOW_TICK_MS = 1800;
function flowEdgeId(edges, a, b){
  let back = null;
  for (let i = 0; i < edges.length; i++){
    const e = edges[i];
    if (e.from === a && e.to === b) return e.id;
    if (back === null && e.from === b && e.to === a) back = e.id;
  }
  return back;
}
function flowFrames(model, seq){
  const nodeIds = new Set((model.nodes || []).map(n => n.id));
  const nodeOf = {}; let linked = false;
  ((seq && seq.participants) || []).forEach(p => { nodeOf[p.id] = p; if (typeof p.node === "string" && nodeIds.has(p.node)) linked = true; });
  if (!linked) return null;
  const frames = [];
  ((seq && seq.steps) || []).forEach((st, idx) => {
    if (!Array.isArray(st.m) || !nodeOf[st.m[0]] || !nodeOf[st.m[1]]) return;
    const a = nodeOf[st.m[0]], b = nodeOf[st.m[1]];
    const ids = [a, b].map(p => (typeof p.node === "string" && nodeIds.has(p.node)) ? p.node : null);
    const nodes = ids.filter((id, i) => id !== null && ids.indexOf(id) === i);
    const edge = ids[0] !== null && ids[1] !== null && ids[0] !== ids[1] ? flowEdgeId(model.edges || [], ids[0], ids[1]) : null;
    frames.push({step:idx, no:frames.length + 1, title:st.t || "", detail:st.d || "", kind:st.k, ret:!!st.ret, from:a.label, to:b.label, refs:st.r || [], nodes:nodes, edge:edge});
  });
  return frames.length ? frames : null;
}
function flowMarks(model, frame){
  const hotNodes = frame.nodes.slice(), hotEdges = frame.edge === null ? [] : [frame.edge];
  return {hotNodes:hotNodes, hotEdges:hotEdges,
    dimNodes:(model.nodes || []).map(n => n.id).filter(id => hotNodes.indexOf(id) < 0),
    dimEdges:(model.edges || []).map(e => e.id).filter(id => hotEdges.indexOf(id) < 0)};
}
function flowMove(i, n, action){
  if (action === "next") return Math.min(n - 1, i + 1);
  if (action === "prev") return Math.max(0, i - 1);
  if (action === "first") return 0;
  if (action === "last") return Math.max(0, n - 1);
  return i;
}
function flowKeyAction(key){
  return ({ArrowRight:"next", ArrowDown:"next", PageDown:"next", ArrowLeft:"prev", ArrowUp:"prev", PageUp:"prev", Home:"first", End:"last"})[key] || null;
}
// One play tick: the next frame, and whether it is the last (the player stops there).
function flowTick(i, n){
  const next = flowMove(i, n, "next");
  return {i:next, done:next >= n - 1};
}
// The step box text of a frame: the model's strings go through esc/codeify, never raw.
function flowStepHtml(f, i, n){
  return '<div class="sl"><span class="sn">Step ' + (i + 1) + ' of ' + n + '</span><span class="sm">' + esc(f.title) + '</span></div>' +
    '<p class="muted">' + esc(f.from) + (f.from === f.to ? " (internal)" : " \u2192 " + esc(f.to)) + (f.ret ? " \u00b7 response" : "") + '</p>' +
    (f.detail ? '<p>' + codeify(f.detail) + '</p>' : '');
}

// A node that stands for one large file the explorer did not read in full is an unmapped monolith: merge.mjs writes one
// meta.sources row {type: "monolith", id, path, lines?} for it (BUG-17). monolithRows(model) is {node id: row}.
function monolithRows(model){
  const out = {};
  const src = model && model.meta && Array.isArray(model.meta.sources) ? model.meta.sources : [];
  src.forEach(r => { if (r && r.type === "monolith" && typeof r.id === "string" && !(r.id in out)) out[r.id] = r; });
  return out;
}
function monolithNoteHtml(row, sections){
  const what = row && row.path ? " <span class=\"muted\">(" + esc(row.path) + (row.lines ? ", " + esc(row.lines) + " lines" : "") + ")</span>" : "";
  const n = Number(sections) || 0;
  const says = n > 0 ? "monolith: inner structure mapped as " + n + " section" + (n === 1 ? "" : "s") : "monolith: inner structure not mapped: re-run with --profile balanced or --profile max, or refactor";
  return '<p class="d-mono"><b>' + says + '</b>' + what + '</p>';
}
// BUG-55: a node's `notes` (human text) and `locked` flag are the user's own and survive /archmap:update, so the detail
// panel shows them: the notes as escaped text (never markup), the lock as a visible word, not only a colour.
function nodeNotesHtml(n){
  if (!n) return "";
  const notes = typeof n.notes === "string" && n.notes.trim() ? n.notes.trim() : "";
  return (n.locked === true ? '<p class="d-locked" role="note"><b>Locked</b> <span class="muted">kept as written: an update does not change this node</span></p>' : '') +
    (notes ? '<div class="d-notes"><h4>Notes</h4><p>' + esc(notes) + '</p></div>' : '');
}
// BUG-56: meta.coverage (area -> globs) and meta.sources (one row per step: introspections run or skipped, explorers,
// the merge) are written to the model, so the page shows them: the areas with their globs, then one row per source with
// its counts and its skipped reasons. All model text is escaped. A model without the keys (or with malformed ones)
// yields "" so the page shows no section.
const COV_SKIP_KEYS = {index:1, lines:1, sequence:1};
function covCounts(s){
  const out = [];
  const add = (k, v) => { if (typeof v === "number" && isFinite(v)) out.push(k + " " + v); };
  Object.keys(s).forEach(k => { if (!COV_SKIP_KEYS[k]) add(k, s[k]); });
  if (s.derived && typeof s.derived === "object") Object.keys(s.derived).forEach(k => add(k, s.derived[k]));
  if (s.skipped && typeof s.skipped === "object") add("skipped", s.skipped.count);
  return out;
}
function coverageSourcesHtml(meta){
  if (!meta || typeof meta !== "object") return "";
  const cov = meta.coverage && typeof meta.coverage === "object" && !Array.isArray(meta.coverage) ? meta.coverage : {};
  const areas = Object.keys(cov).filter(a => Array.isArray(cov[a]));
  const srcs = (Array.isArray(meta.sources) ? meta.sources : []).filter(s => s && typeof s === "object" && !Array.isArray(s));
  if (!areas.length && !srcs.length) return "";
  let skipped = 0;
  const rows = srcs.map(s => {
    const label = String(s.type || s.kind || "source");
    const where = [s.area, s.id, s.path].filter(x => typeof x === "string" && x).map(x => '<span class="cov-where">' + esc(x) + '</span>').join(" ");
    const status = typeof s.status === "string" ? s.status : "";
    const n = s.skipped && typeof s.skipped === "object" && typeof s.skipped.count === "number" ? s.skipped.count : 0;
    if (status === "skipped" || n > 0) skipped += 1;
    const counts = covCounts(s).map(c => '<span class="cov-n">' + esc(c) + '</span>').join(" ");
    const reasons = s.skipped && Array.isArray(s.skipped.reasons) ? s.skipped.reasons.filter(r => typeof r === "string" && r) : [];
    const text = [s.note, s.reason].filter(x => typeof x === "string" && x).map(x => '<p class="cov-note">' + esc(x) + '</p>').join("");
    const list = reasons.length ? '<ul class="cov-reasons">' + reasons.map(r => '<li>' + esc(r) + '</li>').join("") + '</ul>' : '';
    return '<tr class="cov-src' + (status === "skipped" ? ' cov-skipped' : '') + '"><th scope="row">' + esc(label) + (where ? " " + where : "") + '</th><td>' + (status ? '<span class="cov-st">' + esc(status) + '</span> ' : '') + counts + '</td><td>' + text + list + '</td></tr>';
  });
  const sum = [areas.length ? areas.length + " area" + (areas.length === 1 ? "" : "s") : "", srcs.length ? srcs.length + " source" + (srcs.length === 1 ? "" : "s") : "", skipped ? skipped + " with skipped input" : ""].filter(Boolean).join(" · ");
  const areaRows = areas.map(a => '<tr><th scope="row"><code>' + esc(a) + '</code></th><td>' + (cov[a].length ? cov[a].map(g => '<code>' + esc(g) + '</code>').join(" ") : '<span class="muted">none</span>') + '</td></tr>').join("");
  return '<summary>Coverage and sources <span class="cov-sum">' + esc(sum) + '</span></summary>' +
    (areas.length ? '<h3>Coverage: the files each area read</h3><table><thead><tr><th scope="col">Area</th><th scope="col">Globs</th></tr></thead><tbody>' + areaRows + '</tbody></table>' : '') +
    (srcs.length ? '<h3>Sources: what each step read, made or skipped</h3><table><thead><tr><th scope="col">Source</th><th scope="col">Result</th><th scope="col">Detail and skipped reasons</th></tr></thead><tbody>' + rows.join("") + '</tbody></table>' : '');
}
// A section node (BUG-22-p5e) is one logical part of the one file its `parent` node stands for, with that part's line range
// as evidence. Sections are not drawn on the graph: the parent's detail panel lists them and a section's panel links back.
// sectionsOf(model) is {parent id: [section nodes in file order: start line, then id]}.
const isSection = n => !!n && typeof n.parent === "string";
function sectionStart(n){ const ev = (n.evidence || [])[0]; const m = /^(\d+)/.exec(String(ev && ev.lines || "")); return m ? Number(m[1]) : Infinity; }
function sectionsOf(model){
  const out = {};
  const nodes = (model && model.nodes) || [];
  const byId = {}; nodes.forEach(n => { if (n && typeof n.id === "string") byId[n.id] = n; });
  nodes.forEach(n => {
    if (!isSection(n) || !byId[n.parent] || isSection(byId[n.parent]) || n.parent === n.id) return;
    (out[n.parent] = out[n.parent] || []).push(n);
  });
  Object.keys(out).forEach(k => out[k].sort((a, b) => (sectionStart(a) - sectionStart(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
  return out;
}
function sectionLines(n){ const ev = (n.evidence || [])[0]; return ev && ev.lines ? '<span class="muted">lines ' + esc(ev.lines) + '</span>' : ''; }
function sectionsHtml(list){
  if (!list || !list.length) return "";
  return '<div class="d-secs"><h4>Sections <span class="muted">' + list.length + ' section' + (list.length === 1 ? '' : 's') + '</span></h4><ul class="secs">' +
    list.map(s => '<li><button class="lnk" data-node="' + esc(s.id) + '">' + esc(s.title) + '</button> ' + sectionLines(s) + '</li>').join("") + '</ul></div>';
}
function parentLinkHtml(parent, section){
  if (!parent) return "";
  return '<p class="d-parent">Section of <button class="lnk" data-node="' + esc(parent.id) + '">' + esc(parent.title) + '</button>' + (section ? ' ' + sectionLines(section) : '') + '</p>';
}

/* ───────── Explorer: the file tree, as pure functions (P20.4) ─────────
   Everything the Explorer panel computes, with no DOM, so it is unit-tested under node:test. The file tree comes from the file
   index (treeFromIndex) or, for a map without one, from the model alone (treeFromModel). A tree node is
     {type:"dir"|"file"|"skipped"|"collapsed"|"group", key, name, path, children?, files, lines, bytes, ...}
   `key` is unique within one tree (a file listed under two sequences of the Flow lens has two keys, one path); `path` is the
   repo path. A dir that is the only child of a dir is merged into one row (a/b/c). The matcher and the owner rule are ports of
   scripts/lib/glob.mjs and scripts/lib/owner.mjs (the viewer is one offline file and imports nothing); the tests hold them to
   the originals row for row. */
const cmpU = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const GLOB_NORM = p => String(p).replace(/\\/g, "/").replace(/^(\.\/)+/, "");
const GLOB_CACHE = new Map();
/* The RegExp of one glob, anchored at both ends: ** crosses "/", **\/ also matches no directory, * and ? stay inside one segment. */
function globToRegExp(glob){
  const g = GLOB_NORM(glob);
  let rx = GLOB_CACHE.get(g);
  if (rx) return rx;
  let re = "";
  for (let i = 0; i < g.length; i++){
    const c = g[i];
    if (c === "*"){
      if (g[i + 1] === "*"){
        i++;
        if (g[i + 1] === "/"){ re += "(?:.*/)?"; i++; } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
  }
  rx = new RegExp("^" + re + "$", "s");
  GLOB_CACHE.set(g, rx);
  return rx;
}
function matchGlob(glob, path){
  if (typeof glob !== "string" || glob === "") return false;
  return globToRegExp(glob).test(GLOB_NORM(path));
}

/* The owner of a file: the node whose `paths` glob matches, the deepest level first, then the longest matching glob, then the
   lowest id (what nodeResolver in scripts/lib/owner.mjs does); a section (a node with a parent) never owns a file; a node's
   evidence path is only a fallback when no glob matches. `dir/**` and a single file are looked up in maps (a path is tested
   against its own ancestors), every other glob by its regular expression. `coverage` is meta.coverage (area -> globs): a file
   in one of its globs was read by an explorer. Returns {ownerOf(path), coverageState(path), nodeOf(id)}. */
function ownerIndex(nodes, coverage){
  const list = (Array.isArray(nodes) ? nodes : []).filter(n => n && typeof n === "object" && typeof n.parent !== "string")
    .sort((a, b) => cmpU(String(a.id), String(b.id)));
  const byId = new Map();
  (Array.isArray(nodes) ? nodes : []).forEach(n => { if (n && typeof n === "object") byId.set(String(n.id), n); });
  const dirGlobs = new Map(), fileGlobs = new Map(), rxGlobs = [], evidence = new Map();
  const put = (m, k, v) => { let a = m.get(k); if (!a){ a = []; m.set(k, a); } a.push(v); };
  list.forEach((n, i) => {
    (Array.isArray(n.paths) ? n.paths : []).forEach(g => {
      if (typeof g !== "string" || g === "") return;
      const s = GLOB_NORM(g), item = {i:i, len:g.length};
      if (/^[^*?]+\/\*\*$/.test(s)) put(dirGlobs, s.slice(0, -3), item);
      else if (!/[*?]/.test(s)) put(fileGlobs, s, item);
      else rxGlobs.push({i:i, len:g.length, rx:globToRegExp(g)});
    });
    (Array.isArray(n.evidence) ? n.evidence : []).forEach(e => {
      if (e && typeof e === "object" && typeof e.path === "string" && !evidence.has(e.path)) evidence.set(e.path, n.id);
    });
  });
  const covGlobs = [];
  if (coverage && typeof coverage === "object") Object.keys(coverage).forEach(a => {
    if (Array.isArray(coverage[a])) coverage[a].forEach(g => { if (typeof g === "string" && g !== "") covGlobs.push(g); });
  });
  const owned = new Map(), states = new Map();
  function ownerOf(path){
    path = String(path);
    if (owned.has(path)) return owned.get(path);
    const p = GLOB_NORM(path), hit = new Map();
    const add = it => { if (!hit.has(it.i) || hit.get(it.i) < it.len) hit.set(it.i, it.len); };
    (fileGlobs.get(p) || []).forEach(add);
    for (let k = p.indexOf("/"); k >= 0; k = p.indexOf("/", k + 1)) (dirGlobs.get(p.slice(0, k)) || []).forEach(add);
    rxGlobs.forEach(it => { if (it.rx.test(p)) add(it); });
    let best = -1, level = 0, len = 0;
    Array.from(hit.keys()).sort((a, b) => a - b).forEach(i => {
      const lv = Number(list[i].level) || 0, ln = hit.get(i);
      if (best < 0 || lv > level || (lv === level && ln > len)){ best = i; level = lv; len = ln; }
    });
    const id = best >= 0 ? list[best].id : (evidence.has(path) ? evidence.get(path) : null);
    owned.set(path, id);
    return id;
  }
  function coverageState(path){
    path = String(path);
    let s = states.get(path);
    if (s) return s;
    s = covGlobs.some(g => matchGlob(g, path)) ? "read" : ownerOf(path) !== null ? "mapped" : "unmapped";
    states.set(path, s);
    return s;
  }
  return {ownerOf:ownerOf, coverageState:coverageState, nodeOf:id => byId.get(String(id)) || null};
}
function ownerOf(index, path){ return index ? index.ownerOf(path) : null; }
/* "read" (inside a meta.coverage glob: an explorer read it), "mapped" (a node owns it, no explorer read it) or "unmapped". */
function coverageState(index, path){ return index ? index.coverageState(path) : "unmapped"; }

/* Every claim the model makes about a file: each evidence on nodes, edges, entities, fields and access rows, and each step ref
   ("path:lines") of a sequence. Map path -> [{kind, id, lines, start}] sorted by start line (then kind and id). */
function claimsByFile(model){
  const out = new Map(), m = model || {};
  const KIND = {node:0, edge:1, entity:2, field:3, access:4, step:5};
  const add = (path, lines, kind, id) => {
    if (typeof path !== "string" || path === "") return;
    lines = lines === undefined || lines === null ? "" : String(lines);
    const n = parseInt(lines, 10);
    let a = out.get(path);
    if (!a){ a = []; out.set(path, a); }
    a.push({kind:kind, id:String(id), lines:lines, start:isFinite(n) ? n : 0});
  };
  const ev = (list, kind, id) => { (Array.isArray(list) ? list : []).forEach(e => { if (e && typeof e === "object") add(e.path, e.lines, kind, id); }); };
  (m.nodes || []).forEach(n => ev(n.evidence, "node", n.id));
  (m.edges || []).forEach(e => ev(e.evidence, "edge", e.id));
  (m.entities || []).forEach(e => { ev(e.evidence, "entity", e.id); (e.fields || []).forEach(f => ev(f.evidence, "field", e.id + "." + f.name)); });
  (m.access || []).forEach(a => ev(a.evidence, "access", a.node + ">" + a.entity));
  (m.sequences || []).forEach(s => (s.steps || []).forEach((st, i) => (Array.isArray(st.r) ? st.r : []).forEach(r => {
    r = String(r);
    const k = r.lastIndexOf(":");
    if (k > 0 && /^\d[\d,\s\-–]*$/.test(r.slice(k + 1))) add(r.slice(0, k), r.slice(k + 1), "step", s.id + "#" + (i + 1));
    else add(r, "", "step", s.id + "#" + (i + 1));
  })));
  out.forEach(a => a.sort((p, q) => (p.start - q.start) || (KIND[p.kind] - KIND[q.kind]) || cmpU(p.id, q.id) || cmpU(p.lines, q.lines)));
  return out;
}

/* ── the tree ── */
const ROW_CAP = 200;   // children of one folder drawn before a "show more" row
const newDir = (name, path) => ({type:"dir", key:path, name:name, path:path, children:[], files:0, lines:0, bytes:0, unlisted:0});
const isFolderLike = n => n.type !== "file";
const parentOf = path => { const i = path.lastIndexOf("/"); return i < 0 ? "" : path.slice(0, i); };
const baseOf = path => path.slice(path.lastIndexOf("/") + 1);
/* Merge every dir that has a single dir child (and no unlisted file of its own) into one row, sort each folder (folders first,
   then files, by name in code-unit order) and add up files, lines and bytes. */
function finishTree(node, isRoot){
  node.children.forEach(c => { if (c.type === "dir") finishTree(c, false); });
  if (!isRoot && node.type === "dir"){
    while (node.children.length === 1 && node.children[0].type === "dir" && !node.unlisted){
      const c = node.children[0];
      node.name = node.name + "/" + c.name; node.path = c.path; node.key = c.key; node.children = c.children; node.unlisted = c.unlisted;
    }
  }
  node.children.sort((a, b) => (isFolderLike(b) - isFolderLike(a)) || cmpU(a.name, b.name));
  tally(node);
  return node;
}
function tally(node){
  node.files = node.children.reduce((s, c) => s + c.files, node.unlisted || 0);
  node.lines = node.children.reduce((s, c) => s + (c.lines || 0), 0);
  node.bytes = node.children.reduce((s, c) => s + (c.bytes || 0), 0);
}
function dirMaker(root){
  const dirs = new Map([["", root]]);
  const dirAt = path => {
    let d = dirs.get(path);
    if (d) return d;
    const parent = dirAt(parentOf(path));
    d = newDir(baseOf(path), path);
    parent.children.push(d);
    dirs.set(path, d);
    return d;
  };
  dirAt.has = path => dirs.has(path);
  return dirAt;
}
/* The tree of a file index (schema/archmap-files.schema.json): one file row per listed file, a summary row per skipped and per
   collapsed directory, the count of unlisted files on their folder. The root's files, lines and bytes are the index counts.
   A summary row of a directory that is also a folder in the tree (the cap collapses one directory's own rows, not its
   subtree, so kept sub-directories can remain) goes inside that folder, under a key no path can equal; otherwise it would share
   the folder's key. */
function treeFromIndex(index){
  const root = newDir("", ""), dirAt = dirMaker(root), ix = index || {};
  (Array.isArray(ix.dirs) ? ix.dirs : []).forEach(e => {
    const d = dirAt(String(e.d || ""));
    d.unlisted = (d.unlisted || 0) + (e.x || 0);
    (e.f || []).forEach(r => {
      const path = d.path === "" ? String(r[0]) : d.path + "/" + r[0];
      d.children.push({type:"file", key:path, name:String(r[0]), path:path, files:1, bytes:r[1] || 0, lines:r[2] === undefined ? null : r[2]});
    });
  });
  const skipped = Array.isArray(ix.skipped) ? ix.skipped : [], collapsed = Array.isArray(ix.collapsed) ? ix.collapsed : [];
  // every folder first, so a summary row can tell whether its own directory is one
  skipped.concat(collapsed).forEach(s => dirAt(parentOf(s.dir)));
  const put = (s, row) => {
    if (dirAt.has(s.dir)) dirAt(s.dir).children.push(Object.assign(row, {key:s.dir + "/\u0000" + row.type}));
    else dirAt(parentOf(s.dir)).children.push(row);
  };
  skipped.forEach(s => put(s, {type:"skipped", key:s.dir, name:baseOf(s.dir), path:s.dir, files:s.files || 0, lines:0, bytes:0, reason:s.reason}));
  collapsed.forEach(c => put(c, {type:"collapsed", key:c.dir, name:baseOf(c.dir), path:c.dir, files:c.files || 0, lines:c.lines || 0, bytes:c.bytes || 0}));
  return finishTree(root, true);
}
/* The fallback tree of a map with no file index: the literal directory prefix of each node glob (a glob with no wildcard is a
   file) and every cited path. No sizes, so files only. Marked `derived`. */
function treeFromModel(model){
  const root = newDir("", ""), dirAt = dirMaker(root), m = model || {};
  root.derived = true;
  const files = new Set();
  (m.nodes || []).forEach(n => (Array.isArray(n.paths) ? n.paths : []).forEach(g => {
    if (typeof g !== "string" || g === "") return;
    const seg = GLOB_NORM(g).split("/"), w = seg.findIndex(s => /[*?]/.test(s));
    if (w < 0) files.add(seg.join("/"));
    else if (w > 0) dirAt(seg.slice(0, w).join("/"));
  }));
  claimsByFile(m).forEach((v, p) => files.add(p));
  Array.from(files).sort(cmpU).forEach(p => {
    dirAt(parentOf(p)).children.push({type:"file", key:p, name:baseOf(p), path:p, files:1, bytes:0, lines:null});
  });
  return finishTree(root, true);
}
function everyNodeOf(node, fn){ fn(node); (node.children || []).forEach(c => everyNodeOf(c, fn)); }
/* Fill in, in place, what the model says about a tree: per folder or group `listed` (file rows), `mapped` (files an explorer read
   or a node owns), `read`, `topOwners` (the two nodes owning most of its files) and `zones` (files per zone). Returns the tree. */
function rollups(tree, index, model){
  const walk = node => {
    if (node.type === "file"){
      const o = index ? index.ownerOf(node.path) : null, st = index ? index.coverageState(node.path) : "unmapped";
      return {listed:1, mapped:st === "unmapped" ? 0 : 1, read:st === "read" ? 1 : 0, owners:o === null ? {} : {[o]:1}};
    }
    const sum = {listed:0, mapped:0, read:0, owners:{}};
    (node.children || []).forEach(c => {
      const s = walk(c);
      sum.listed += s.listed; sum.mapped += s.mapped; sum.read += s.read;
      Object.keys(s.owners).forEach(id => { sum.owners[id] = (sum.owners[id] || 0) + s.owners[id]; });
    });
    if (node.children){
      node.listed = sum.listed; node.mapped = sum.mapped; node.read = sum.read;
      node.topOwners = Object.keys(sum.owners).map(id => ({id:id, files:sum.owners[id]}))
        .sort((a, b) => (b.files - a.files) || cmpU(a.id, b.id)).slice(0, 2);
      node.zones = {};
      Object.keys(sum.owners).forEach(id => {
        const n = index ? index.nodeOf(id) : null;
        if (n && typeof n.zone === "string") node.zones[n.zone] = (node.zones[n.zone] || 0) + sum.owners[id];
      });
    }
    return sum;
  };
  walk(tree);
  return tree;
}

/* ── lenses ── */
const LENSES = ["folder", "component", "flow"];
function copyLeaf(leaf, groupKey, extra){
  return Object.assign({}, leaf, {key:groupKey + ">" + leaf.key}, extra || {});
}
function makeGroup(kind, id, name, key, children, unlisted){
  const g = {type:"group", kind:kind, id:id, name:name, key:key, children:children, files:0, lines:0, bytes:0, unlisted:unlisted || 0};
  tally(g);
  return g;
}
const byFileName = (a, b) => cmpU(a.path, b.path);
/* Re-root the same files under virtual folders. "folder" is the tree itself. "component": zone, then node, then its files, and a
   last bucket "Unmapped" for the files no node owns (and for the summary rows and unlisted files, which have no owner).
   "flow": one group per sequence holding the files its steps cite, in the order of first citation (each file says which steps
   cite it), and a last bucket for the files no sequence cites. Component holds every file once; Flow lists a file under every
   sequence that cites it. `model` is the architecture model, `index` the ownerOf index. */
function groupTree(tree, lens, model, index){
  if (lens !== "component" && lens !== "flow") return tree;
  const m = model || {}, files = [], rest = [];
  let unlisted = 0;
  everyNodeOf(tree, n => {
    if (n.type === "file") files.push(n);
    else if (n.type === "skipped" || n.type === "collapsed") rest.push(n);
    else if (n.type === "dir") unlisted += n.unlisted || 0;
  });
  files.sort(byFileName);
  rest.sort(byFileName);
  const root = {type:"dir", key:"", name:"", path:"", children:[], files:0, lines:0, bytes:0, unlisted:0};
  if (lens === "component"){
    const by = new Map(), loose = [];
    files.forEach(f => {
      const o = index ? index.ownerOf(f.path) : null;
      if (o === null) loose.push(f); else { if (!by.has(o)) by.set(o, []); by.get(o).push(f); }
    });
    const zones = new Map();
    Array.from(by.keys()).forEach(id => {
      const n = index.nodeOf(id), z = n && typeof n.zone === "string" ? n.zone : "";
      if (!zones.has(z)) zones.set(z, []);
      zones.get(z).push(id);
    });
    const zoneList = (m.zones || []).filter(z => z && zones.has(z.id)).map(z => ({id:z.id, label:z.label || z.id}));
    zones.forEach((v, z) => { if (!zoneList.some(x => x.id === z)) zoneList.push({id:z, label:z === "" ? "No zone" : z}); });
    zoneList.forEach(z => {
      const comps = zones.get(z.id).map(id => ({id:id, title:(index.nodeOf(id) || {}).title || id}))
        .sort((a, b) => cmpU(a.title, b.title) || cmpU(a.id, b.id));
      const zkey = "zone:" + z.id;
      root.children.push(makeGroup("zone", z.id, z.label, zkey, comps.map(c => {
        const key = zkey + "/comp:" + c.id;
        return makeGroup("component", c.id, c.title, key, by.get(c.id).map(f => copyLeaf(f, key)));
      })));
    });
    if (loose.length || rest.length || unlisted){
      root.children.push(makeGroup("unmapped", "unmapped", "Unmapped", "unmapped", loose.map(f => copyLeaf(f, "unmapped")).concat(rest.map(r => copyLeaf(r, "unmapped"))), unlisted));
    }
  } else {
    const listed = new Map();
    files.forEach(f => listed.set(f.path, f));
    const cited = new Set();
    (m.sequences || []).forEach(s => {
      const order = [], stepsOf = new Map();
      (s.steps || []).forEach((st, i) => (Array.isArray(st.r) ? st.r : []).forEach(r => {
        r = String(r);
        const k = r.lastIndexOf(":"), p = k > 0 && /^\d[\d,\s\-–]*$/.test(r.slice(k + 1)) ? r.slice(0, k) : r;
        if (!listed.has(p)) return;
        if (!stepsOf.has(p)){ stepsOf.set(p, []); order.push(p); }
        if (stepsOf.get(p).indexOf(i + 1) < 0) stepsOf.get(p).push(i + 1);
      }));
      if (!order.length) return;
      const key = "seq:" + s.id;
      order.forEach(p => cited.add(p));
      root.children.push(makeGroup("sequence", s.id, s.title || s.id, key, order.map(p => copyLeaf(listed.get(p), key, {steps:stepsOf.get(p)}))));
    });
    const left = files.filter(f => !cited.has(f.path)).map(f => copyLeaf(f, "noflow")).concat(rest.map(r => copyLeaf(r, "noflow")));
    if (left.length || unlisted) root.children.push(makeGroup("noflow", "noflow", "Not in a flow", "noflow", left, unlisted));
  }
  tally(root);
  if (tree.listed !== undefined) rollups(root, index, model);
  return root;
}

/* ── filter, state, rows, keys ── */
// copy a tree keeping only the rows whose path holds `q` (lower case) and their ancestors; a folder whose own path matches
// keeps its whole subtree (every path below it holds its path)
function pruneTree(n, q){
  if (n.type !== "dir" && n.type !== "group"){
    return typeof n.path === "string" && n.path.toLowerCase().indexOf(q) >= 0 ? n : null;
  }
  if (n.type === "dir" && n.path !== "" && n.path.toLowerCase().indexOf(q) >= 0) return n;
  const kids = (n.children || []).map(c => pruneTree(c, q)).filter(Boolean);
  if (!kids.length) return null;
  const c = Object.assign({}, n, {children:kids, unlisted:0});
  delete c.listed; delete c.mapped; delete c.read; delete c.topOwners; delete c.zones;
  tally(c);
  return c;
}
/* The tree with only the rows whose path holds the query (case-insensitive) and their ancestors; counts follow. The input is not
   changed. A blank query returns the tree itself. */
function filterTree(tree, query){
  const q = String(query || "").trim().toLowerCase();
  if (!q) return tree;
  const out = pruneTree(tree, q);
  if (out) return out;
  const empty = Object.assign({}, tree, {children:[], unlisted:0});
  delete empty.listed; delete empty.mapped; delete empty.read; delete empty.topOwners; delete empty.zones;
  tally(empty);
  return empty;
}
const canOpen = n => n.type === "dir" || n.type === "group";
/* The Explorer's state: {tree, view, expanded:Set, query, saved, focus, selected, showAll:Set, rowCap, owners}. `opts.open` is
   the keys to open; by default the top levels are opened as far as `opts.rows` (30) rows allow. Reducers return a new state. */
function explorerState(tree, opts){
  const o = opts || {};
  const state = {tree:tree, view:tree, expanded:new Set(Array.isArray(o.open) ? o.open : []), query:"", saved:null, focus:null, selected:null,
    showAll:new Set(), rowCap:o.rowCap > 0 ? o.rowCap : ROW_CAP, owners:o.owners || null};
  if (!Array.isArray(o.open)){
    const limit = o.rows > 0 ? o.rows : 30;
    for (let depth = 0; depth < 8; depth++){
      const next = new Set(state.expanded);
      let grew = false;
      // a row of level depth + 1 opens when its parent is open, so the next level of rows shows
      (function walk(n, d){ if (canOpen(n) && d === depth + 1 && n.children.length && !next.has(n.key)){ next.add(n.key); grew = true; } if (d <= depth) (n.children || []).forEach(c => walk(c, d + 1)); })(tree, 0);
      if (!grew) break;
      if (visibleRows(Object.assign({}, state, {expanded:next})).length > limit) break;
      state.expanded = next;
    }
  }
  return state;
}
/* The rows to draw, in order: the children of every open folder, each with the ARIA numbers of the tree pattern (level from 1,
   setsize, posinset), `expanded` on folders only, and `parentKey` ("" for the top). A folder shows at most state.rowCap children
   and then one {type:"more", hidden} row, which counts as the last sibling, until showAll(state, key) is applied. */
function visibleRows(state){
  const rows = [], cap = state.rowCap || ROW_CAP;
  (function walk(node, level, parentKey){
    const kids = node.children || [];
    const shown = state.showAll && state.showAll.has(node.key) || kids.length <= cap ? kids : kids.slice(0, cap);
    const hidden = kids.length - shown.length, size = shown.length + (hidden > 0 ? 1 : 0);
    shown.forEach((c, i) => {
      const row = {key:c.key, node:c, type:c.type, name:c.name, level:level, setsize:size, posinset:i + 1, parentKey:parentKey};
      if (canOpen(c)) row.expanded = state.expanded.has(c.key);
      rows.push(row);
      if (row.expanded) walk(c, level + 1, c.key);
    });
    if (hidden > 0) rows.push({key:node.key + "\u0000more", node:{type:"more", name:"Show " + hidden + " more", path:node.path, key:node.key + "\u0000more"},
      type:"more", name:"Show " + hidden + " more", hidden:hidden, level:level, setsize:size, posinset:size, parentKey:parentKey});
  })(state.view || state.tree, 1, "");
  return rows;
}
function showAll(state, key){
  const s = new Set(state.showAll || []);
  s.add(key);
  return Object.assign({}, state, {showAll:s});
}
/* Filter the tree by a path query. The first non-blank query remembers the open folders; every folder holding a match opens; a
   blank query puts the remembered ones back and shows the whole tree. */
function setFilter(state, query){
  const q = String(query || "").trim();
  if (!q){
    return Object.assign({}, state, {view:state.tree, query:"", only:null, expanded:state.saved ? state.saved : state.expanded, saved:null});
  }
  return filteredState(state, filterTree(state.tree, q), q, null);
}
// the state showing `view` (a filtered copy of the tree) with every folder in it open, remembering the expansion from before
function filteredState(state, view, query, only){
  if (state.owners && view !== state.tree) rollups(view, state.owners);
  const open = new Set();
  everyNodeOf(view, n => { if (canOpen(n) && n.key !== "" && n.children.length) open.add(n.key); });
  return Object.assign({}, state, {view:view, query:query, only:only, expanded:open, saved:state.saved || new Set(state.expanded)});
}
/* Show only the files a component owns (P20.6, "Show files" in a node's detail): the tree keeps the file rows whose owner is `id`
   and their ancestors, every folder on the way opened; setFilter(state, "") restores the tree and the expansion from before. */
function pruneBy(n, keep){
  if (n.type !== "dir" && n.type !== "group") return n.type === "file" && keep(n) ? n : null;
  const kids = (n.children || []).map(c => pruneBy(c, keep)).filter(Boolean);
  if (!kids.length) return null;
  const c = Object.assign({}, n, {children:kids, unlisted:0});
  delete c.listed; delete c.mapped; delete c.read; delete c.topOwners; delete c.zones;
  tally(c);
  return c;
}
function setOwnerFilter(state, index, id){
  const keep = f => ownerOf(index, f.path) === id;
  const view = pruneBy(state.tree, keep) || Object.assign({}, state.tree, {children:[], files:0, lines:0, bytes:0, unlisted:0});
  return filteredState(state, view, "", id);
}
/* The key handling of the WAI-ARIA tree pattern as a pure reducer (state, KeyboardEvent.key) -> state, like flowKeyAction:
   Down/Up move (and stop at the ends), Right opens a closed folder or moves to the first child of an open one, Left closes an
   open folder or moves to the parent, Home/End, Enter selects (and reveals the rows of a show-more row), * opens every folder
   among the focused row's siblings, a single character jumps to the next row whose name starts with it. A key it does not use
   returns the state it was given. */
function treeKey(state, key){
  const rows = visibleRows(state);
  if (!rows.length) return state;
  const i = rows.findIndex(r => r.key === state.focus);
  const go = j => (rows[j].key === state.focus ? state : Object.assign({}, state, {focus:rows[j].key}));
  const row = i >= 0 ? rows[i] : null;
  const withOpen = (keys, on) => {
    const s = new Set(state.expanded);
    keys.forEach(k => { if (on) s.add(k); else s.delete(k); });
    return Object.assign({}, state, {expanded:s});
  };
  switch (key){
    case "ArrowDown": return go(i < 0 ? 0 : Math.min(rows.length - 1, i + 1));
    case "ArrowUp": return go(i < 0 ? 0 : Math.max(0, i - 1));
    case "Home": return go(0);
    case "End": return go(rows.length - 1);
    case "ArrowRight":
      if (!row || row.expanded === undefined) return state;
      if (!row.expanded) return withOpen([row.key], true);
      return rows[i + 1] && rows[i + 1].parentKey === row.key ? go(i + 1) : state;
    case "ArrowLeft": {
      if (!row) return state;
      if (row.expanded === true) return withOpen([row.key], false);
      const p = rows.findIndex(r => r.key === row.parentKey);
      return p >= 0 ? go(p) : state;
    }
    case "Enter": {
      if (!row) return state;
      if (row.type === "more"){
        const next = showAll(state, row.parentKey), after = rows[i - 1] ? visibleRows(next) : [];
        const at = rows[i - 1] ? after.findIndex(r => r.key === rows[i - 1].key) : -1;
        return Object.assign({}, next, {focus:at >= 0 && after[at + 1] ? after[at + 1].key : state.focus});
      }
      return Object.assign({}, state, {selected:row.key});
    }
    case "*": {
      if (!row) return state;
      const sib = rows.filter(r => r.parentKey === row.parentKey && r.expanded === false).map(r => r.key);
      return sib.length ? withOpen(sib, true) : state;
    }
  }
  if (typeof key === "string" && key.length === 1 && key !== " "){
    const c = key.toLowerCase();
    for (let k = 1; k <= rows.length; k++){
      const j = (i + k + rows.length) % rows.length;
      if (rows[j].type !== "more" && String(rows[j].name).toLowerCase().charAt(0) === c) return go(j);
    }
  }
  return state;
}

/* What a folder (or any tree row with files under it) depends on and is used by: the model edges that cross the boundary of the
   set of components owning its files, grouped through aggregateEdges into one entry per other component and relation type.
   Returns {inside:[node ids], internal:<edges inside>, dependsOn:[{id,type,count,ids,confidence,inferred}], usedBy:[...]}. */
function folderLinks(model, index, subtree){
  const inside = new Set();
  if (subtree) everyNodeOf(subtree, n => { if (n.type === "file"){ const o = ownerOf(index, n.path); if (o !== null) inside.add(String(o)); } });
  const IN = "\u0000inside";
  const agg = aggregateEdges((model && model.edges) || [], id => (inside.has(String(id)) ? IN : String(id)));
  const row = (a, other) => ({id:other, type:a.type, count:a.count, ids:a.ids, confidence:a.confidence, inferred:a.inferred});
  return {
    inside:Array.from(inside).sort(cmpU),
    internal:agg.filter(a => a.from === IN && a.to === IN).reduce((s, a) => s + a.count, 0),
    dependsOn:agg.filter(a => a.from === IN && a.to !== IN).map(a => row(a, a.to)),
    usedBy:agg.filter(a => a.to === IN && a.from !== IN).map(a => row(a, a.from)),
  };
}

if (typeof document === "undefined"){
  if (typeof module !== "undefined" && module && typeof module === "object") {
    module.exports = {nodeNotesHtml:nodeNotesHtml, coverageSourcesHtml:coverageSourcesHtml,monolithRows:monolithRows,monolithNoteHtml:monolithNoteHtml, sectionsOf:sectionsOf, sectionsHtml:sectionsHtml, parentLinkHtml:parentLinkHtml, findPath:findPath, lineageOf:lineageOf, searchModel:searchModel, crudMatrix:crudMatrix, crudHtml:crudHtml,
      erScene:erScene, erMarkup:erMarkup, crowFoot:crowFoot, manyEnds:manyEnds, relationKeys:relationKeys, evidenceUrl:evidenceUrl,
      evidenceChipHtml:evidenceChipHtml, viewRole:viewRole, viewPositions:viewPositions, figureScale:figureScale, figureStart:figureStart, figureStartXY:figureStartXY, setOwnerFilter:setOwnerFilter, FIG_MIN_SCALE:FIG_MIN_SCALE, FIT_TOLERANCE:FIT_TOLERANCE,
      fitScale:fitScale, minScale:minScale, clampScale:clampScale, wheelZoom:wheelZoom, gestureZoom:gestureZoom, zoomStep:zoomStep, panBounds:panBounds, clampPan:clampPan, zoomAt:zoomAt,
      cameraCentre:cameraCentre, cameraFromCentre:cameraFromCentre, revealRect:revealRect, cameraKey:cameraKey, nearestBox:nearestBox, canvasHeight:canvasHeight, scaleButtons:scaleButtons, canvasEdges:canvasEdges, PAN_THRESHOLD:PAN_THRESHOLD,
      ZOOM_MAX:ZOOM_MAX, ZOOM_FLOOR:ZOOM_FLOOR, ZOOM_STOPS:ZOOM_STOPS, MIN_FONT_PX:MIN_FONT_PX, SMALLEST_FIG_FONT:SMALLEST_FIG_FONT, trustBoundaries:trustBoundaries, crossesTrust:crossesTrust,
      flowFrames:flowFrames, flowMarks:flowMarks, flowMove:flowMove, flowKeyAction:flowKeyAction, flowTick:flowTick, flowStepHtml:flowStepHtml, FLOW_TICK_MS:FLOW_TICK_MS,
      REL:REL, relOf:relOf, edgeDash:edgeDash, edgeMarkerId:edgeMarkerId,
      aggregateEdges:aggregateEdges, aggregateDetailHtml:aggregateDetailHtml, aggDash:aggDash, aggWidth:aggWidth, EDGE_DENSE_MIN:EDGE_DENSE_MIN, MIXED_DASH:MIXED_DASH,
      linesShown:linesShown, LINE_WEIGHT_MIN:LINE_WEIGHT_MIN, LINE_SHOW_MAX:LINE_SHOW_MAX, curveGeom:curveGeom, routeGeom:routeGeom, sceneRoute:sceneRoute, PEER_GAP:PEER_GAP,
      drawnAs:drawnAs, groupToOpen:groupToOpen, viewGroups:viewGroups,
      globToRegExp:globToRegExp, matchGlob:matchGlob, ownerIndex:ownerIndex, ownerOf:ownerOf, coverageState:coverageState, claimsByFile:claimsByFile,
      treeFromIndex:treeFromIndex, treeFromModel:treeFromModel, rollups:rollups, groupTree:groupTree, LENSES:LENSES, filterTree:filterTree,
      explorerState:explorerState, visibleRows:visibleRows, showAll:showAll, setFilter:setFilter, treeKey:treeKey, folderLinks:folderLinks, ROW_CAP:ROW_CAP};
  }
  return;
}

/* ═════════ (2) the page ═════════ */
// The SVG namespace, read from an inline <svg> the HTML parser already placed in it (no URL literal in shipped code).
const NS = document.getElementById("arch").namespaceURI;
function S(tag, attrs, parent){ const e = document.createElementNS(NS, tag); if (attrs) for (const k in attrs){ const v = attrs[k]; if (v !== undefined && v !== null) e.setAttribute(k, v); } if (parent) parent.appendChild(e); return e; }
const $ = id => document.getElementById(id);
function readJson(id){ const el = $(id); if (!el) return null; try { return JSON.parse(el.textContent); } catch (err) { return null; } }

/* ───────── data ───────── */
const MODEL = readJson("archmap-model") || {meta:{}, zones:[], nodes:[], edges:[]};
const LAYOUT = readJson("archmap-layout") || {};
const ISSUE_DATA = readJson("archmap-issues");
const META = MODEL.meta || {};
const ZONES = MODEL.zones || [], NODES = MODEL.nodes || [], EDGES = MODEL.edges || [], SEQS = MODEL.sequences || [];
const ENTITIES = MODEL.entities || [], ACCESS = MODEL.access || [];
const MONO = monolithRows(MODEL);
const SECTIONS = sectionsOf(MODEL);
// graph positions are read per view (viewPositions): the view's own layout, else LAYOUT.graph
const ISSUES = ((ISSUE_DATA && ISSUE_DATA.issues) || []).slice();
const HAS_ISSUES = !!ISSUE_DATA;

const ZONE = {}; ZONES.forEach(z => { ZONE[z.id] = z; });
const NODE = {}; NODES.forEach(n => { NODE[n.id] = n; });
const ENTITY = {}; ENTITIES.forEach(e => { ENTITY[e.id] = e; });
const zoneKind = id => (ZONE[id] && ZK[ZONE[id].kind] ? ZONE[id].kind : "edge");
function zoneChain(id){ const out = []; const seen = new Set(); let z = ZONE[id]; while (z && !seen.has(z.id)){ out.push(z.id); seen.add(z.id); z = z.parent !== undefined ? ZONE[z.parent] : null; } return out; }
const zoneDepth = id => zoneChain(id).length;

/* ───────── issues index ───────── */
const ISS = {}; ISSUES.forEach(i => { ISS[i.id] = i; });
const ENTITY_STORE = {}; ENTITIES.forEach(e => { ENTITY_STORE[e.id] = e.store; });
const bySev = (a, b) => (SEVR[ISS[b].sev] - SEVR[ISS[a].sev]) || (a < b ? -1 : a > b ? 1 : 0);
function issuesOfNode(id){
  return ISSUES.filter(i => i.anchor && (i.anchor.node === id || (i.anchor.entity !== undefined && ENTITY_STORE[i.anchor.entity] === id))).map(i => i.id).sort(bySev);
}
function issuesOfEdge(id){ return ISSUES.filter(i => i.anchor && i.anchor.edge === id).map(i => i.id).sort(bySev); }
function issuesOfEntity(id){ return ISSUES.filter(i => i.anchor && i.anchor.entity === id).map(i => i.id).sort(bySev); }
function issuesOfStep(seqId, idx, st){
  const ids = new Set();
  if (st.i && ISS[st.i]) ids.add(st.i);
  ISSUES.forEach(i => { if (i.anchor && i.anchor.step === seqId + ":" + idx) ids.add(i.id); });
  return Array.from(ids).sort(bySev);
}
function maxSev(ids){
  let best = "low";
  ids.forEach(id => { const s = ISS[id] && ISS[id].sev; if (s && SEVR[s] > SEVR[best]) best = s; });
  return best;
}
function issueLink(id){
  const x = ISS[id]; if (!x) return "";
  return '<a class="ilink issues-only" href="#issue-' + esc(id) + '" data-issue="' + esc(id) + '"><span class="sev sev-' + esc(x.sev) + '">' + esc(SEVN[x.sev] || x.sev) + '</span><span class="it">' + esc(id) + ' · ' + esc(x.title) + '</span></a>';
}
function wireIssueLinks(root){
  root.querySelectorAll("a[data-issue]").forEach(a => a.addEventListener("click", ev => { ev.preventDefault(); gotoIssue(a.dataset.issue); }));
}
const evidenceChip = (path, lines) => evidenceChipHtml(META, path, lines);
const refChip = ref => refChipHtml(META, ref);

/* ───────── generic graph renderer ───────── */
function addMarkers(svg){
  const pre = svg.id;
  const defs = S("defs", null, svg);
  Object.keys(REL).forEach(t => {
    const m = S("marker", {id:pre + "-m-" + t, viewBox:"0 0 10 10", refX:"9", refY:"5", markerWidth:"9", markerHeight:"9", markerUnits:"userSpaceOnUse", orient:"auto-start-reverse"}, defs);
    S("path", {d:"M0,1 L10,5 L0,9 z", class:"mk t-" + t}, m);
    const mi = S("marker", {id:edgeMarkerId(pre, t, true), viewBox:"0 0 10 10", refX:"9", refY:"5", markerWidth:"9", markerHeight:"9", markerUnits:"userSpaceOnUse", orient:"auto-start-reverse"}, defs);
    S("path", {d:"M1,1.6 L9,5 L1,8.4 z", class:"mki t-" + t, style:"fill:var(--surface);stroke:var(--ec);stroke-width:1.6;stroke-linejoin:round"}, mi);
    const r = S("marker", {id:pre + "-r-" + t, viewBox:"0 0 10 10", refX:"9", refY:"5", markerWidth:"9", markerHeight:"9", markerUnits:"userSpaceOnUse", orient:"auto-start-reverse"}, defs);
    S("path", {d:"M0,1 L9,5 L0,9", class:"mko t-" + t}, r);
  });
}
function anchor(r, side){
  if (side === "l") return [r.x, r.y + r.h/2];
  if (side === "r") return [r.x + r.w, r.y + r.h/2];
  if (side === "t") return [r.x + r.w/2, r.y];
  return [r.x + r.w/2, r.y + r.h];
}
function sidesFor(a, b){
  if (a.x + a.w <= b.x) return ["r","l"];
  if (b.x + b.w <= a.x) return ["l","r"];
  return (b.y + b.h/2) > (a.y + a.h/2) ? ["b","t"] : ["t","b"];
}
// The routed polyline of an edge: ELK's sections when the layout has them, else a straight
// side-to-side segment (a layout older than the model). pos is the view's position maps (viewPositions).
function edgePoints(e, pos){
  const EP = pos.e, NP = pos.n;
  const secs = EP[e.id] && EP[e.id].sections;
  const pts = [];
  if (secs && secs.length){
    secs.forEach(sec => {
      [sec.startPoint].concat(sec.bendPoints || [], [sec.endPoint]).forEach(q => {
        if (!q) return;
        const last = pts[pts.length - 1];
        if (!last || last[0] !== q.x || last[1] !== q.y) pts.push([q.x, q.y]);
      });
    });
  }
  if (pts.length >= 2) return pts;
  const a = NP[e.from], b = NP[e.to];
  const s = sidesFor(a, b);
  return [anchor(a, s[0]), anchor(b, s[1])];
}
function edgeGeom(e, pos){ return polyGeom(edgePoints(e, pos)); }
// a polyline's rounded path and the middle of its longest segment (where a label or a count badge sits)
function polyGeom(pts){
  let best = -1, bi = 0;
  for (let i = 0; i < pts.length - 1; i++){ const L = Math.hypot(pts[i+1][0]-pts[i][0], pts[i+1][1]-pts[i][1]); if (L > best){ best = L; bi = i; } }
  const mid = [(pts[bi][0] + pts[bi+1][0])/2, (pts[bi][1] + pts[bi+1][1])/2];
  return {d:roundedPath(pts, 7), mid:mid, pts:pts};
}
function textWidth(t, fallbackPx){
  let w = 0;
  try { w = t.getComputedTextLength(); } catch (err) { w = 0; }
  return w > 0 ? w : t.textContent.length * fallbackPx;
}

/* ───────── views: projections of the one laid-out graph ───────── */
function buildViews(){
  const defs = (MODEL.views && MODEL.views.length) ? MODEL.views : [{id:"all", title:"All components"}];
  return defs.map(v => {
    const zoneSet = v.zones ? new Set(v.zones) : null;
    let nodes;
    if (v.nodes){ const s = new Set(v.nodes); nodes = NODES.filter(n => s.has(n.id)); }
    else if (zoneSet) nodes = NODES.filter(n => zoneChain(n.zone).some(z => zoneSet.has(z)));
    else nodes = NODES.slice();
    nodes = nodes.filter(n => !isSection(n));
    const zoneIdsOf = list => {
      const zs = new Set();
      if (!v.zones && !v.nodes) ZONES.forEach(z => zs.add(z.id));
      (v.zones || []).forEach(z => zoneChain(z).forEach(a => zs.add(a)));
      list.forEach(n => zoneChain(n.zone).forEach(a => zs.add(a)));
      return zs;
    };
    // the view's own layout when the layout file has one that places all of it, else the global graph (BUG-51)
    const pos = viewPositions(LAYOUT, v.id, nodes.map(n => n.id), [...zoneIdsOf(nodes)]);
    if (!pos.own) nodes = nodes.filter(n => pos.n[n.id]);
    const zs = zoneIdsOf(nodes);
    const zones = ZONES.filter(z => zs.has(z.id) && pos.z[z.id]).map((z, i) => ({z:z, i:i, d:zoneDepth(z.id)}))
      .sort((a, b) => (a.d - b.d) || (a.i - b.i)).map(o => o.z);
    const ids = new Set(nodes.map(n => n.id));
    const edges = EDGES.filter(e => ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
    // a grouped view (BUG-61-v3w) is drawn from its group states, never from the global graph
    const groups = pos.own ? viewGroups(LAYOUT, v.id, nodes.map(n => n.id)) : null;
    const grp = {}; if (groups) groups.list.forEach(g => { grp[g.id] = g; });
    return {id:v.id, title:v.title || v.id, role:viewRole(v), nodes:nodes, zones:zones, edges:edges, pos:pos, box:null, groups:groups, grp:grp};
  });
}
/* What a grouped view draws with `open` the open group (null: collapsed): the state's positions, the nodes shown (in no group or
   in the open one) and the lines - the view's edges aggregated by drawnAs, a group's inner edges left out (its box counts them). */
function groupScene(view, open){
  const g = view.groups, st = (open && g.open[open]) || g.collapsed;
  const pos = {n:st.nodes, z:st.zones, e:st.edges, own:true};
  const nodes = view.nodes.filter(n => drawnAs(g, open, n.id) === n.id);
  const lines = aggregateEdges(view.edges, id => drawnAs(g, open, id)).filter(a => a.from !== a.to);
  return {pos:pos, nodes:nodes, lines:lines, open:open && g.open[open] ? open : null};
}
// a group state's drawing box: its zones, boxes, nodes and routes
function sceneBox(sc, extra){
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const grow = (x, y, w, h) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + w); y1 = Math.max(y1, y + h); };
  [sc.pos.z, sc.pos.n].forEach(m => Object.keys(m).forEach(k => { const r = m[k]; grow(r.x, r.y, r.w, r.h); }));
  Object.keys(sc.pos.e).forEach(k => ((sc.pos.e[k] && sc.pos.e[k].sections) || []).forEach(s => [s.startPoint].concat(s.bendPoints || [], [s.endPoint]).forEach(p => { if (p) grow(p.x, p.y, 0, 0); })));
  if (!isFinite(x0)){ x0 = 0; y0 = 0; x1 = 400; y1 = 120; }
  const pad = 16 + (extra || 0);
  return {x:x0 - pad, y:y0 - pad, w:(x1 - x0) + 2*pad, h:(y1 - y0) + 2*pad};
}
// a group-state line (BUG-66-v3w, BUG-67-v3w): the route the layout chose for the pair, one section from the side of one box to the side
// of the other - with one bend point a direct line bowed through that midpoint ({ends, mid}), with two or more a detour around
// the boxes in its way, drawn through its points ({pts}). A pair the layout lacks runs straight between the facing sides
// (fallback: the two directions of a pair then share the anchors, and are set apart by routeGeom's offset).
function sceneRoute(a, pos){
  const ra = pos.n[a.from], rb = pos.n[a.to];
  if (!ra || !rb) return null;
  const r = pos.e[a.from + ">" + a.to], secs = (r && r.sections) || [], sec = secs.length === 1 ? secs[0] : null;
  const ok = p => !!p && isFinite(p.x) && isFinite(p.y), bends = (sec && sec.bendPoints) || [];
  if (sec && ok(sec.startPoint) && ok(sec.endPoint) && bends.every(ok)){
    // the layout's point for the count badge of this line's type (BUG-69-v3w), placed so no two badges of the state overlap
    const bp = r.badges && r.badges[a.type], badge = ok(bp) ? [bp.x, bp.y] : null;
    if (bends.length >= 2) return {pts:[sec.startPoint].concat(bends, [sec.endPoint]).map(p => [p.x, p.y]), badge:badge};
    return {ends:[[sec.startPoint.x, sec.startPoint.y], [sec.endPoint.x, sec.endPoint.y]], mid:bends.length ? [bends[0].x, bends[0].y] : null, badge:badge};
  }
  const s = sidesFor(ra, rb);
  return {ends:[anchor(ra, s[0]), anchor(rb, s[1])], mid:null, fallback:true};
}
// The drawing box of a view; trust views leave room for the enclosures around their zones.
function viewBox(view, extra){
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const grow = (x, y, w, h) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + w); y1 = Math.max(y1, y + h); };
  const pos = view.pos;
  view.zones.forEach(z => { const r = pos.z[z.id]; grow(r.x, r.y, r.w, r.h); });
  view.nodes.forEach(n => { const r = pos.n[n.id]; grow(r.x, r.y, r.w, r.h); });
  view.edges.forEach(e => edgePoints(e, pos).forEach(p => grow(p[0], p[1], 0, 0)));
  if (!isFinite(x0)){ x0 = 0; y0 = 0; x1 = 400; y1 = 120; }
  const pad = 16 + (extra || 0);
  return {x:x0 - pad, y:y0 - pad, w:(x1 - x0) + 2*pad, h:(y1 - y0) + 2*pad};
}
const ALL_VIEWS = buildViews();

/* Figure scale (BUG-70). One layout unit is one CSS px at 100%, at every screen width: the svg gets an explicit pixel width and
   height (its viewBox stays the drawing's box) inside a canvas (.fig-scroll) of fixed, viewport-relative height that scrolls on both
   axes. A diagram opens at min(1, fit-to-width) - never enlarged - while that keeps it legible, else at the floor FIG_MIN_SCALE,
   scrolled to its components. Fit (the whole drawing on both axes, never above 100%), 100% and the - and + steps stay one click
   away. The choice is kept per figure; __scale is "auto" (the opening rule), "fit", "full" or "manual" (a zoom step), and __k is
   the scale drawn. The control row reads [- 100% +] | [Fit] [100%]; Fit and 100% read as pressed from k (scaleButtons).
   key names what is drawn (a view, "er", a sequence): each key keeps its own camera (BUG-72, see saveCamera). */
function setFigureScale(svg, naturalW, items, key){
  const vb = (svg.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
  // the camera of the drawing being replaced is kept under its key before the new drawing takes the svg
  if (!svg.__cams) svg.__cams = {};
  saveCamera(svg);
  svg.__key = key === undefined ? "" : String(key);
  svg.__natW = Math.max(1, naturalW);
  svg.__natH = Math.max(1, vb.length === 4 && vb[3] > 0 ? vb[3] : svg.__natW);
  // the drawing's own layout width, for the print rules: a printed drawing is fitted to the page but never drawn wider than this (BUG-86-7q7)
  svg.style.setProperty("--nat-w", svg.__natW + "px");
  svg.__org = {x:vb.length === 4 && isFinite(vb[0]) ? vb[0] : 0, y:vb.length === 4 && isFinite(vb[1]) ? vb[1] : 0};
  const saved = svg.__cams[svg.__key];
  // a drawing seen before (this view again, the same view redrawn, a group opened in it) comes back with its own scale and centre;
  // a free zoom belongs to the drawing it was made on, so a drawing not seen yet opens by the opening rule
  if (saved) svg.__scale = saved.mode;
  else if (!svg.__scale || svg.__scale === "manual") svg.__scale = "auto";
  const fig = svg.closest("figure");
  if (fig && !fig.querySelector(".fig-scale") && svg.parentNode){
    const bar = document.createElement("div");
    bar.className = "fig-scale";
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "Diagram scale");
    // the row floats in the canvas's top-right corner (viewer.css .fig-scale, BUG-75): it takes no height above the drawing
    const button = (text, label, set, act) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "btn"; b.textContent = text;
      if (label) b.setAttribute("aria-label", label);
      Object.keys(set).forEach(k => { b.dataset[k] = set[k]; });
      b.addEventListener("click", act);
      bar.appendChild(b);
      return b;
    };
    const step = dir => () => { svg.__scale = "manual"; applyFigureScale(svg, zoomStep(svg.__k || 1, dir)); };
    // a quiet hint, shown for a moment when a plain wheel over the canvas scrolls instead of zooming (the canvas label says it too)
    const hint = document.createElement("span");
    hint.className = "fig-hint"; hint.setAttribute("aria-hidden", "true"); hint.textContent = MOD_KEY + " + scroll to zoom";
    bar.appendChild(hint);
    button("−", "Zoom out", {zoom:"out"}, step(-1));
    const readout = document.createElement("output");
    readout.className = "zoom"; readout.setAttribute("aria-live", "polite"); readout.setAttribute("aria-label", "Zoom");
    bar.appendChild(readout);
    button("+", "Zoom in", {zoom:"in"}, step(1));
    const sep = document.createElement("span");
    sep.className = "sep"; sep.setAttribute("aria-hidden", "true");
    bar.appendChild(sep);
    [["fit", "Fit", "Fit the whole drawing (never above 100%)"], ["full", "100%", "Actual size: one layout unit is one pixel"]].forEach(a =>
      button(a[1], null, {scale:a[0]}, () => { svg.__scale = a[0]; applyFigureScale(svg); }).title = a[2]);
    fig.insertBefore(bar, svg.parentNode);
  }
  // A panel that was hidden when drawn has no width yet: re-apply when it gets one, and when the window is resized.
  if (!svg.__ro && svg.parentNode && typeof ResizeObserver !== "undefined"){
    svg.__ro = new ResizeObserver(() => applyFigureScale(svg));
    svg.__ro.observe(svg.parentNode);
  }
  wireCamera(svg);
  // A drawing not seen before opens on its components (placeFigure); one seen before comes back at its kept centre, and a later
  // resize keeps wherever the reader scrolled to. items are the components' {x, w} in the drawing's own units from its left edge,
  // read from the model, not the DOM: a style flush while the new components exist would start a fade transition for a view drawn
  // under a hover focus. The canvas has no camera of the new drawing yet (__avail), so nothing is kept for it until it is applied.
  svg.__items = items || []; svg.__place = !saved; svg.__avail = null;
  applyFigureScale(svg);
}
/* Per-drawing camera memory (BUG-72). svg.__cams[key] is {mode, k, cx, cy}: the scale rule, the scale and the drawing point at the
   canvas centre in the drawing's own layout coordinates (so a redraw with another box, such as a group opened, keeps the same point
   in the middle). It is kept whenever the camera changes - an applied scale, a scroll, a reveal - but only while the canvas is the
   size the camera was applied at (__avail): a scroll the browser makes while a resize or a hidden panel is pending is not the
   reader's. A top tab switch hides the panel; when it is shown again the ResizeObserver re-applies the camera from what is kept
   here, never from the scroll offsets of a display:none box. Not kept across page loads. */
// the canvas the camera works on: its client box less the band reserved for the zoom row (svg.__inset px)
function canvasAvail(svg, sc){ return {w:sc.clientWidth, h:Math.max(0, sc.clientHeight - (svg.__inset || 0))}; }
function saveCamera(svg){
  const sc = svg.parentNode, a = svg.__avail;
  if (!sc || !a || !svg.__k || !svg.__cams || !svg.__org || sc.clientWidth !== a.w || canvasAvail(svg, sc).h !== a.h) return;
  const c = cameraCentre({k:svg.__k, x:sc.scrollLeft, y:sc.scrollTop}, {w:svg.__natW, h:svg.__natH}, a);
  svg.__cams[svg.__key] = {mode:svg.__scale, k:svg.__k, cx:c.cx + svg.__org.x, cy:c.cy + svg.__org.y};
}
/* Reveal (BUG-72): bring drawn elements into the visible canvas - a search hit, a pinned path, an opened group, a flow frame, the
   current sequence step - by the least scroll, lowering the zoom only when their union does not fit (never below Fit: revealRect).
   The union is measured on the page and turned into layout units from the drawing's top-left. Instant, like every camera move, so
   reduced motion is honoured by construction. onlyIfOut leaves the camera alone while every element is already wholly in view. */
function revealEls(svg, els, onlyIfOut){
  const sc = svg && svg.parentNode;
  els = Array.prototype.filter.call(els || [], Boolean);
  if (!sc || !els.length || sc.clientWidth <= 0 || !svg.__k) return false;
  const s = svg.getBoundingClientRect(), p = sc.getBoundingClientRect();
  const port = {l:p.left + sc.clientLeft, t:p.top + sc.clientTop};
  port.r = port.l + sc.clientWidth; port.b = port.t + sc.clientHeight;
  // what is revealed is brought into the canvas outside the band the zoom row floats over
  port.t += svg.__inset || 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, out = false;
  els.forEach(el => {
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) return;
    x0 = Math.min(x0, r.left); y0 = Math.min(y0, r.top); x1 = Math.max(x1, r.right); y1 = Math.max(y1, r.bottom);
    if (r.left < port.l - 0.5 || r.top < port.t - 0.5 || r.right > port.r + 0.5 || r.bottom > port.b + 0.5) out = true;
  });
  if (!isFinite(x0) || (onlyIfOut && !out)) return false;
  const k = s.width / svg.__natW;
  revealInFigure(svg, {x:(x0 - s.left) / k, y:(y0 - s.top) / k, w:(x1 - x0) / k, h:(y1 - y0) / k});
  return true;
}
// rect is {x, y, w, h} in layout units from the drawing's top-left corner
function revealInFigure(svg, rect){
  const sc = svg.parentNode, nat = {w:svg.__natW, h:svg.__natH};
  const live = () => ({k:svg.__k, x:sc.scrollLeft, y:sc.scrollTop}), avail = () => canvasAvail(svg, sc);
  let cam = revealRect(live(), rect, nat, avail());
  if (Math.abs(cam.k - svg.__k) > 1e-9){
    // too big for the canvas at this zoom: a free zoom down to it, then placed again at the scale drawn (a scrollbar may have gone)
    svg.__scale = "manual";
    applyFigureScale(svg, cam.k);
    // BUG-121-ng0: the zoom was chosen while a scrollbar narrowed the canvas; once it has gone Fit is larger, and the zoom is not under it
    const fitNow = fitScale(nat.w, nat.h, avail().w, avail().h);
    if (svg.__k < fitNow - 1e-9) applyFigureScale(svg, fitNow);
    const again = revealRect(live(), rect, nat, avail());
    cam = clampPan({k:svg.__k, x:again.x, y:again.y}, nat, avail());
  }
  sc.scrollLeft = cam.x; sc.scrollTop = cam.y;
  canvasState(svg);
  saveCamera(svg);
}
/* A figure at the floor opens on the densest window of its components on both axes (figureStartXY, at the scale it opened at), not
   on its top-left corner, which can be an empty zone corner. Any other fresh drawing opens at its top-left corner. */
function placeFigure(svg){
  const sc = svg.parentNode, k = svg.__k;
  svg.__place = false;
  sc.scrollTop = 0; sc.scrollLeft = 0;
  if (svg.dataset.scaleMode !== "floor") return;
  const at = figureStartXY(svg.__items.map(i => ({x:i.x * k, y:i.y * k, w:i.w * k, h:i.h * k})), canvasAvail(svg, sc), {w:svg.__natW * k, h:svg.__natH * k});
  sc.scrollLeft = at.x; sc.scrollTop = at.y;
}
// draw the svg at scale k: its explicit pixel size (floored to 1/100 px, so a fitted drawing never overflows its canvas by rounding)
function sizeFigure(svg, k){
  const px = v => Math.floor(v * 100) / 100 + "px";
  svg.__k = k;
  svg.style.width = px(svg.__natW * k);
  svg.style.height = px(svg.__natH * k);
}
/* Apply the figure's scale rule: on a fresh drawing, a resize, a tab shown again, or a button (kTo is a zoom step's target). A panel
   with no width yet (hidden) is skipped; the ResizeObserver applies it when the panel gets one. at is the canvas point {x, y} a new
   scale zooms about (the cursor of a Ctrl+wheel or a pinch); without it, the canvas centre. */
function applyFigureScale(svg, kTo, at){
  const sc = svg.parentNode;
  // hidden (a top tab switched away): the scroll offsets are no longer the reader's until it is shown and applied again
  if (!sc || sc.clientWidth <= 0){ svg.__avail = null; return; }
  // BUG-88-7q7: the band for the zoom row, measured from the row; the canvas pads itself by it (viewer.css .fig-scroll), the camera works
  // on what is left (canvasAvail), and Fit and the opening scale fit the drawing into that
  const figEl = svg.closest("figure"), barEl = figEl && figEl.querySelector(".fig-scale");
  svg.__inset = barInset(barEl ? barEl.offsetHeight : 0);
  sc.style.setProperty("--inset-t", svg.__inset + "px");
  const nat = {w:svg.__natW, h:svg.__natH}, from = {k:svg.__k || 1, x:sc.scrollLeft, y:sc.scrollTop};
  const before = canvasAvail(svg, sc);
  // the camera to keep: the live one while the canvas is as it was applied (saveCamera checks), else - a resize, a panel shown
  // again, a drawing seen before - the one kept for this drawing. A zoom step or a wheel (kTo) zooms the live camera instead.
  saveCamera(svg);
  const kept = kTo === undefined && !at && svg.__cams ? svg.__cams[svg.__key] : null;
  // the canvas: as high as the drawing at its opening scale, within the viewport-relative cap; held whatever the zoom
  let open = figureScale(nat.w, before.w);
  const h = canvasHeight(nat.h, open.scale, window.innerHeight, window.innerWidth, svg.__inset);
  const boxW = sc.offsetWidth - 2 * sc.clientLeft;
  const fitH = h - svg.__inset;
  const fit = fitScale(nat.w, nat.h, boxW, fitH);
  let mode = svg.__scale, k;
  if (mode === "auto"){ mode = open.fitted ? "fit" : "floor"; k = open.scale; }
  else if (mode === "fit") k = fit;
  else if (mode === "full") k = 1;
  else k = clampScale(kTo === undefined ? (kept ? kept.k : from.k) : kTo, minScale(nat.w, nat.h, boxW, fitH));
  sizeFigure(svg, k);
  sc.style.height = h + "px";
  // the opening rule reads the canvas width the drawing leaves: a vertical scrollbar it brought in narrows it (read once more)
  if (svg.__scale === "auto" && sc.clientWidth !== before.w){
    open = figureScale(nat.w, sc.clientWidth);
    mode = open.fitted ? "fit" : "floor"; k = open.scale;
    sizeFigure(svg, k);
  }
  // h is the height the drawing is shown in: a horizontal scrollbar is added to the canvas, not taken from the drawing
  const gutter = sc.offsetHeight - sc.clientHeight - 2 * sc.clientTop;
  if (gutter > 0) sc.style.height = (h + gutter) + "px";
  svg.dataset.scaleMode = mode;
  const avail = canvasAvail(svg, sc);
  if (svg.__place) placeFigure(svg);
  else if (kept && svg.__org){
    // the kept centre at the scale drawn now, in the canvas as it is now
    const to = cameraFromCentre({k:k, cx:kept.cx - svg.__org.x, cy:kept.cy - svg.__org.y}, nat, avail);
    sc.scrollLeft = to.x; sc.scrollTop = to.y;
  }
  else {
    // a new scale zooms about the anchor (the canvas centre by default); the same scale keeps the offsets, inside the new bounds
    const ax = at ? at.x : before.w / 2, ay = at ? at.y : before.h / 2;
    const cam = Math.abs(k - from.k) > 1e-9 ? zoomAt(from, k, ax, ay, nat, before) : clampPan(from, nat, avail);
    const to = clampPan(cam, nat, avail);
    sc.scrollLeft = to.x; sc.scrollTop = to.y;
  }
  svg.__avail = avail;
  saveCamera(svg);
  canvasState(svg);
  const fig = svg.closest("figure"), bar = fig && fig.querySelector(".fig-scale");
  if (!bar) return;
  const on = scaleButtons(k, fit);
  bar.querySelectorAll("button[data-scale]").forEach(b => b.setAttribute("aria-pressed", on[b.dataset.scale] ? "true" : "false"));
  const lo = minScale(nat.w, nat.h, boxW, fitH);
  bar.querySelectorAll("button[data-zoom]").forEach(b => { b.disabled = b.dataset.zoom === "in" ? k >= ZOOM_MAX - ZOOM_EPS : k <= lo + ZOOM_EPS; });
  const readout = bar.querySelector("output.zoom");
  if (readout) readout.textContent = Math.round(k * 100) + "%";
}

/* Camera input (BUG-71). Zoom is Ctrl/Cmd+wheel and a trackpad pinch (a wheel with ctrlKey; Safari's gesture events), anchored at the
   cursor; the + - 0 1 keys on the focused canvas; the - + Fit 100% buttons. Pan is the canvas's own scrolling (a plain wheel, two
   fingers, the scrollbars, the arrow keys) and a primary-button drag past PAN_THRESHOLD px. A plain wheel is never ours: it scrolls
   the canvas or the page, and shows the hint. A press that does not move is a click as before; the click that ends a drag is
   swallowed. Zoom and pan are instant (no animation), so reduced motion is honoured by construction. */
const MOD_KEY = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || "") ? "⌘" : "Ctrl";
// the canvas's state classes: pannable (the drawing overflows it: grab cursor) and edge-l/r/t/b (drawing hidden behind that edge:
// its shadow). The figure carries the same edge classes and the canvas box, for the shadow overlay it draws over the canvas.
function canvasState(svg){
  const sc = svg.parentNode, fig = svg.closest("figure");
  if (!sc || sc.clientWidth <= 0) return;
  const edges = canvasEdges(sc.scrollLeft, sc.scrollTop, sc.scrollWidth, sc.scrollHeight, sc.clientWidth, sc.clientHeight);
  sc.classList.toggle("pannable", edges !== "" || sc.scrollWidth > sc.clientWidth + 1 || sc.scrollHeight > sc.clientHeight + 1);
  "lrtb".split("").forEach(e => {
    const on = edges.indexOf(e) >= 0;
    sc.classList.toggle("edge-" + e, on);
    if (fig) fig.classList.toggle("edge-" + e, on);
  });
  if (fig){
    fig.style.setProperty("--cv-t", (sc.offsetTop + sc.clientTop) + "px");
    fig.style.setProperty("--cv-l", (sc.offsetLeft + sc.clientLeft) + "px");
    fig.style.setProperty("--cv-w", sc.clientWidth + "px");
    fig.style.setProperty("--cv-h", sc.clientHeight + "px");
  }
}
// zoom the figure to k about the canvas point (px, py): a free zoom
function zoomFigureAt(svg, k, px, py){
  svg.__scale = "manual";
  applyFigureScale(svg, k, {x:px, y:py});
}
function wireCamera(svg){
  const sc = svg.parentNode, fig = svg.closest("figure");
  if (svg.__camWired || !sc) return;
  svg.__camWired = true;
  if (fig) fig.classList.add("cam");
  // a labelled group, and a tab stop itself unless the drawing is one (the sequence figure steps its messages with arrows) or has its
  // own roving box (a graph figure, roveInit: the canvas is then tabindex -1)
  if (svg.getAttribute("tabindex") === null) sc.setAttribute("tabindex", "0");
  sc.setAttribute("role", "group");
  sc.setAttribute("aria-label", (svg.getAttribute("aria-label") || "Diagram") + ": " + MOD_KEY + " + scroll, or + and −, to zoom; 0 for 100%, 1 to fit; drag or scroll to pan");
  // a point in the canvas the camera works on: below the band at the top, when there is one
  const point = ev => { const r = sc.getBoundingClientRect(); return {x:ev.clientX - r.left - sc.clientLeft, y:ev.clientY - r.top - sc.clientTop - (svg.__inset || 0)}; };
  const hint = () => fig && fig.querySelector(".fig-scale .fig-hint");
  let hintTimer = null, gesture = null;
  sc.addEventListener("wheel", ev => {
    if (!(ev.ctrlKey || ev.metaKey)){
      // the plain wheel scrolls the canvas or the page as always; only a reminder that zoom is one key away
      const h = hint();
      if (h){ h.classList.add("show"); clearTimeout(hintTimer); hintTimer = setTimeout(() => h.classList.remove("show"), 1600); }
      return;
    }
    ev.preventDefault();
    if (gesture) return; // Safari: the pinch is the gesture events'
    const p = point(ev);
    zoomFigureAt(svg, wheelZoom(svg.__k || 1, ev.deltaY, ev.deltaMode), p.x, p.y);
  }, {passive:false});
  // Safari's pinch. The listeners are added in every browser: a browser without GestureEvent never fires them, and a gate on
  // window.GestureEvent would keep the path from being exercised by a synthetic event. Only scale, clientX and clientY are read.
  sc.addEventListener("gesturestart", ev => { ev.preventDefault(); gesture = {k:svg.__k || 1}; });
  sc.addEventListener("gesturechange", ev => { ev.preventDefault(); if (!gesture) return; const p = point(ev); zoomFigureAt(svg, gestureZoom(gesture.k, ev.scale), p.x, p.y); });
  sc.addEventListener("gestureend", ev => { ev.preventDefault(); gesture = null; });
  sc.addEventListener("scroll", () => { canvasState(svg); saveCamera(svg); }, {passive:true});
  // the shadow overlay sits where the canvas is: the control row above it can wrap or gain a button without the canvas resizing
  const bar = fig && fig.querySelector(".fig-scale");
  if (bar && typeof ResizeObserver !== "undefined") new ResizeObserver(() => { if (barInset(bar.offsetHeight) !== svg.__inset && bar.offsetHeight > 0) applyFigureScale(svg); else canvasState(svg); }).observe(bar);
  // drag to pan; pointer capture starts at the threshold, so a still press reaches the box it was made on
  let drag = null, swallow = false, swallowTimer = null;
  sc.addEventListener("pointerdown", ev => {
    swallow = false;
    if (ev.pointerType === "touch" || ev.button !== 0 || !sc.classList.contains("pannable")) return;
    drag = {id:ev.pointerId, x:ev.clientX, y:ev.clientY, sl:sc.scrollLeft, st:sc.scrollTop, on:false};
  });
  sc.addEventListener("pointermove", ev => {
    if (!drag || ev.pointerId !== drag.id) return;
    const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
    if (!drag.on){
      if (Math.hypot(dx, dy) < PAN_THRESHOLD) return;
      drag.on = true;
      try { sc.setPointerCapture(drag.id); } catch (e) { /* a synthetic pointer has no capture */ }
      // the drawing stops taking the pointer while it pans: end the hover focus it had, so nothing stays dimmed
      Array.prototype.forEach.call(svg.querySelectorAll(":hover"), el => el.dispatchEvent(new MouseEvent("mouseleave")));
      sc.classList.add("panning");
    }
    sc.scrollLeft = drag.sl - dx; sc.scrollTop = drag.st - dy;
  });
  const end = ev => {
    if (!drag || ev.pointerId !== drag.id) return;
    if (drag.on){
      sc.classList.remove("panning");
      try { sc.releasePointerCapture(drag.id); } catch (e) { /* not captured */ }
      // the click this release makes is the drag's, not a selection
      swallow = ev.type === "pointerup";
      clearTimeout(swallowTimer); swallowTimer = setTimeout(() => { swallow = false; }, 400);
    }
    drag = null;
  };
  sc.addEventListener("pointerup", end);
  sc.addEventListener("pointercancel", end);
  sc.addEventListener("lostpointercapture", ev => { if (drag && drag.on && ev.pointerId === drag.id){ sc.classList.remove("panning"); drag = null; } });
  sc.addEventListener("click", ev => { if (swallow){ swallow = false; ev.preventDefault(); ev.stopPropagation(); } }, true);
  // + - 0 1 on the canvas or anything in it; never with Ctrl, Cmd or Alt, which stay the browser's
  sc.addEventListener("keydown", ev => {
    if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const act = cameraKey(ev.key);
    if (!act) return;
    ev.preventDefault();
    if (act === "in" || act === "out"){ svg.__scale = "manual"; applyFigureScale(svg, zoomStep(svg.__k || 1, act === "in" ? 1 : -1)); }
    else { svg.__scale = act === "reset" ? "full" : "fit"; applyFigureScale(svg); }
  });
}

/* Roving focus between the boxes of a graph figure (BUG-80). The figure is ONE tab stop: exactly one box (a component, a group or a
   count line) has tabindex 0 and the others -1; the canvas is tabindex -1, so a click or Escape still focuses it for the zoom keys
   and the native arrow scrolling, but Tab does not stop on it. The arrow keys move focus to the nearest box in that direction (by the
   centres of the drawn boxes), Home and End to the first and last box, Enter and Space act as on a click (the box's own handler).
   The zoom keys keep working because they bubble to the canvas. Focus is brought into view by the least scroll (revealEls). Escape
   leaves a box for the open group's frame it sits in, then for the canvas. */
const ROVE_ITEMS = ".grp,.node,.edge.agg";
const ROVE_KEYS = {ArrowLeft:"left", ArrowRight:"right", ArrowUp:"up", ArrowDown:"down"};
/* The index of the box nearest pts[i] in a direction, or -1: boxes whose centre lies in the 90 degree cone of that direction,
   the closest centre wins (the cones tile the plane, so every other box is reachable from some arrow). pts are {x, y} centres. */
function nearestBox(pts, i, dir){
  let best = -1, bd = Infinity;
  const a = pts[i];
  pts.forEach((p, j) => {
    if (j === i || !a || !p) return;
    const dx = p.x - a.x, dy = p.y - a.y;
    const ok = dir === "right" ? dx > 0 && dx >= Math.abs(dy) : dir === "left" ? dx < 0 && -dx >= Math.abs(dy) :
      dir === "down" ? dy > 0 && dy >= Math.abs(dx) : dir === "up" ? dy < 0 && -dy >= Math.abs(dx) : false;
    const d = Math.hypot(dx, dy);
    if (ok && d < bd - 1e-6){ best = j; bd = d; }
  });
  return best;
}
// the boxes in reading order: components and closed groups as drawn, then an open group's frame, then the count lines
// (the ER figure sets svg.__roveSel to its entities, ".ent"; every other figure rides the graph's ROVE_ITEMS)
const roveSel = svg => svg.__roveSel || ROVE_ITEMS;
function roveAll(svg){
  const rank = el => el.classList.contains("agg") ? 2 : el.classList.contains("grp") && el.classList.contains("open") ? 1 : 0;
  return Array.prototype.map.call(svg.querySelectorAll(roveSel(svg)), (el, i) => ({el:el, i:i, r:rank(el)}))
    .sort((a, b) => a.r - b.r || a.i - b.i).map(x => x.el);
}
// the boxes the keys reach: a count line that is not drawn by default (a hidden relation type, a thinned crowded view's lighter line) is
// not one - it is shown only while a hover or a focus lights it, and an element that stops being shown loses the focus - unless it is
// pinned or lit by the flow player
const roveItems = svg => roveAll(svg).filter(el => !(svg.__hiddenTypes && svg.__hiddenTypes.has(el.dataset.k)) &&
  !(el.classList.contains("rel-hide") && !el.classList.contains("pin") && !el.classList.contains("flow-hot")));
const roveBox = el => el.querySelector(".nb,.gb,.agg-b,.eb") || el;
const roveKey = el => el.classList.contains("ent") ? "e:" + el.dataset.entity : el.classList.contains("node") ? "n:" + el.dataset.id : el.classList.contains("grp") ? "g:" + el.getAttribute("data-group") : "a:" + el.dataset.f + ">" + el.dataset.t + ":" + el.dataset.k;
function roveSet(svg, el){
  roveAll(svg).forEach(x => x.setAttribute("tabindex", x === el ? "0" : "-1"));
  svg.__rove = roveKey(el);
}
// after a (re)draw or a change of what is shown: the box that had the tab stop keeps it while it is shown, else the selected
// component, else the first box; the canvas is no stop
function roveInit(svg){
  const items = roveItems(svg);
  if (svg.parentNode) svg.parentNode.setAttribute("tabindex", "-1");
  if (!items.length) return;
  const sel = svg.querySelector(".node.sel,.ent.sel");
  roveSet(svg, items.find(x => roveKey(x) === svg.__rove) || (sel && items.indexOf(sel) >= 0 ? sel : items[0]));
}
function roveFocus(svg, el){
  roveSet(svg, el);
  el.focus({preventScroll:true});
  revealEls(svg, [roveBox(el)], true);
}
function wireRoving(svg, opt){
  if (svg.__roveWired) return;
  svg.__roveWired = true;
  const itemOf = t => { const el = t && t.closest ? t.closest(roveSel(svg)) : null; return el && svg.contains(el) ? el : null; };
  // a click, a Tab or a script that focuses a box moves the tab stop to it. The listener is on the canvas: Chrome makes an svg that has
  // a focus listener a tab stop of its own
  (svg.parentNode || svg).addEventListener("focusin", ev => { const el = itemOf(ev.target); if (el && svg.__rove !== roveKey(el)) roveSet(svg, el); });
  svg.addEventListener("keydown", ev => {
    if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return;
    const from = itemOf(ev.target);
    if (!from) return;
    if (ev.key === "Escape"){
      if (opt && opt.keepEscape && opt.keepEscape()) return;
      const frame = svg.querySelector(".grp.open"), f = frame && roveBox(frame).getBoundingClientRect(), r = roveBox(from).getBoundingClientRect();
      const inside = frame && frame !== from && r.left >= f.left - 0.5 && r.right <= f.right + 0.5 && r.top >= f.top - 0.5 && r.bottom <= f.bottom + 0.5;
      ev.preventDefault();
      if (inside) roveFocus(svg, frame); else if (svg.parentNode) svg.parentNode.focus({preventScroll:true});
      return;
    }
    const dir = ROVE_KEYS[ev.key], items = roveItems(svg);
    let to = null;
    if (dir){
      const pts = items.map(el => { const r = roveBox(el).getBoundingClientRect(); return {x:(r.left + r.right) / 2, y:(r.top + r.bottom) / 2}; });
      const j = nearestBox(pts, items.indexOf(from), dir);
      to = j >= 0 ? items[j] : from;
    }
    else if (ev.key === "Home") to = items[0];
    else if (ev.key === "End") to = items[items.length - 1];
    else return;
    // the arrow keys are ours on a box even at the end of a row: a native scroll would move the page, not the focus
    ev.preventDefault();
    if (to) roveFocus(svg, to); // also on the box already focused: it may have been scrolled out of view since
  });
}

/* The aggregates a view draws (BUG-52): none unless the view is dense (EDGE_DENSE_MIN); then the relations between two different
   groups - a node's own zone when the view draws that zone, else the node itself - that are two or more of one type. */
function viewAggregates(view){
  if (view.groups || view.edges.length <= EDGE_DENSE_MIN) return []; // a grouped view aggregates by group (groupScene)
  const ZP = view.pos.z, drawnZones = new Set(view.zones.map(z => z.id));
  const groupOf = id => { const n = NODE[id]; return n && n.zone && drawnZones.has(n.zone) && ZP[n.zone] ? n.zone : id; };
  return aggregateEdges(view.edges, groupOf).filter(a => a.from !== a.to && a.count >= 2);
}
// a group's box: a zone's rect, else the node's
const groupRect = (g, pos) => (ZONE[g] && pos.z[g]) || pos.n[g];
const groupZone = g => (ZONE[g] ? g : NODE[g] && NODE[g].zone);
/* An aggregate's line runs side to side between the two group boxes. Aggregates between the same two groups (other types, the other
   direction) are spread across the line by `slot` of `of`, so none hides another; the count badge moves along the line likewise. */
function aggGeom(ra, rb, slot, of){
  const s = sidesFor(ra, rb), p = anchor(ra, s[0]), q = anchor(rb, s[1]);
  const off = (slot - (of - 1) / 2) * 9, horiz = s[0] === "l" || s[0] === "r";
  const a = horiz ? [p[0], p[1] + off] : [p[0] + off, p[1]], b = horiz ? [q[0], q[1] + off] : [q[0] + off, q[1]];
  const L = Math.max(1, Math.hypot(b[0] - a[0], b[1] - a[1])), along = (slot - (of - 1) / 2) * Math.min(34, L / (of + 1));
  const mid = [(a[0] + b[0]) / 2 + (b[0] - a[0]) / L * along, (a[1] + b[1]) / 2 + (b[1] - a[1]) / L * along];
  return {d:"M" + num(a[0]) + "," + num(a[1]) + " L" + num(b[0]) + "," + num(b[1]), mid:[num(mid[0]), num(mid[1])]};
}
// Which edges and edge labels show: a hidden relation type never does; a member of a folded aggregate only while its aggregate is
// open, it is pinned (path finder, lineage, a search hit), lit by the flow player, or focused (its component hovered). A grouped
// view's line left out of the default drawing (rel-hide, BUG-66-v3w) shows on the same terms.
function edgeVisibility(svg){
  const hid = svg.__hiddenTypes || new Set();
  svg.querySelectorAll(".edge,.elabel").forEach(el => {
    const lit = el.classList.contains("pin") || el.classList.contains("flow-hot") || el.classList.contains("hl");
    const folded = (el.classList.contains("agg-hide") || el.classList.contains("rel-hide")) && !lit;
    el.style.display = hid.has(el.dataset.k) || folded ? "none" : "";
  });
}

function renderGraph(svg, view, opt){
  opt = opt || {};
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  // a grouped view (BUG-61-v3w) draws the laid-out state of its open group (or the collapsed one): group boxes, the nodes shown and
  // the lines between them; any other view draws its own positions, or the global graph's (buildViews)
  const sc = view.groups ? groupScene(view, opt.open || null) : null;
  const pos = sc ? sc.pos : view.pos, nodes = sc ? sc.nodes : view.nodes;
  const NP = pos.n, ZP = pos.z;
  const b = sc ? sceneBox(sc, opt.trust ? 14 : 0) : viewBox(view, opt.trust ? 14 : 0);
  svg.setAttribute("viewBox", b.x + " " + b.y + " " + b.w + " " + b.h);
  const boxes = sc ? view.groups.list.filter(g => g.id !== sc.open).map(g => NP[g.id]) : [];
  // one camera per view: an opened group, Show all relations or a redraw keep it (the key leaves the open group out)
  setFigureScale(svg, b.w, nodes.map(n => NP[n.id]).concat(boxes).map(r => ({x:r.x - b.x, y:r.y - b.y, w:r.w, h:r.h})), "view:" + view.id);
  addMarkers(svg);
  const gT = S("g", {class:"g-trust"}, svg), gZ = S("g", {class:"g-zones"}, svg), gG = S("g", {class:"g-groups"}, svg), gE = S("g", {class:"g-edges"}, svg), gN = S("g", {class:"g-nodes"}, svg), gL = S("g", {class:"g-labels"}, svg), gZL = S("g", {class:"g-zlabels"}, svg);
  if (opt.trust){
    trustBoundaries(view.zones, ZP, ZONE).forEach(tb => {
      const g = S("g", {class:"tb " + (tb.trusted ? "trusted" : "untrusted"), "data-zone":tb.zone}, gT);
      S("rect", {x:tb.x, y:tb.y, width:tb.w, height:tb.h, rx:16}, g);
      const t = S("text", {x:tb.x + tb.w - 12, y:tb.y + 12, "text-anchor":"end"}, g);
      t.textContent = tb.trusted ? "Trust boundary" : "Outside the boundary";
    });
  }
  view.zones.forEach(z => {
    const r = ZP[z.id], sub = z.parent !== undefined && !!ZONE[z.parent], kind = zoneKind(z.id);
    const g = S("g", {class:"zone zc-" + kind + (sub ? " sub" : "") + (z.outside ? " outside" : ""), "data-zone":z.id}, gZ);
    S("rect", {x:r.x, y:r.y, width:r.w, height:r.h, rx:sub ? 8 : 12}, g);
    const lg = S("g", {class:"zone zc-" + kind}, gZL);
    const t = S("text", {x:r.x + 12, y:r.y + (sub ? 17 : 21), class:"zl"}, lg); t.textContent = z.label || z.id;
  });
  // a dense view folds the relations between two groups into one line each (BUG-52); the member edges are still drawn, hidden
  // (agg-hide) until their aggregate is opened, so each keeps its route, its hover, its pin and its details
  const aggs = viewAggregates(view), aggOf = {}, aggEls = [];
  let thinCls = "", thinN = 0; // a grouped view's line left out of the default drawing (BUG-66-v3w): drawn, hidden (rel-hide)
  aggs.forEach((a, j) => { a.members = []; a.ids.forEach(id => { aggOf[id] = a; }); a.j = j; });
  const drawEdge = (e, i, geo) => {
    const k = relOf(e.type), ty = REL[k];
    const cross = !!opt.trust && crossesTrust(NODE[e.from].zone, NODE[e.to].zone, ZONE);
    const fold = (aggOf[e.id] ? " agg-hide" : "") + thinCls;
    const g = S("g", {class:"edge t-" + k + (e.confidence === "inferred" ? " inferred" : "") + (cross ? " cross" : "") + fold, "data-f":e.from, "data-t":e.to, "data-i":i, "data-k":k, "data-id":e.id}, gE);
    if (aggOf[e.id]) aggOf[e.id].members.push(g);
    g.style.setProperty("--w", ty.w + "px");
    S("path", {d:geo.d, class:"hit"}, g);
    if (cross) S("path", {d:geo.d, class:"xhalo"}, g);
    S("path", {d:geo.d, class:"ln", "stroke-width":ty.w, "stroke-dasharray":edgeDash(ty, e.confidence === "inferred"), "marker-end":"url(#" + edgeMarkerId(svg.id, k, e.confidence === "inferred") + ")"}, g);
    const title = S("title", null, g);
    const fromN = NODE[e.from], toN = NODE[e.to];
    title.textContent = ty.label + ": " + fromN.title + " → " + toN.title + (e.desc || e.label ? " · " + (e.desc || e.label) : "") + (cross ? " · crosses a trust boundary" : "");
    const x = geo.mid[0], y = geo.mid[1];
    if (e.label){
      const lg = S("g", {class:"elabel t-" + k + fold, "data-i":i, "data-k":k}, gL);
      if (aggOf[e.id]) aggOf[e.id].members.push(lg);
      const rect = S("rect", {x:x, y:y - 8.5, width:10, height:17, rx:8.5}, lg);
      const t = S("text", {x:x, y:y + 3.7, "text-anchor":"middle"}, lg); t.textContent = e.label;
      const w = textWidth(t, 5.7) + 14;
      rect.setAttribute("x", x - w/2); rect.setAttribute("width", w);
    }
    const iss = issuesOfEdge(e.id);
    if (iss.length){
      const lg = S("g", {class:"elabel t-" + k + fold, "data-i":i, "data-k":k}, gL);
      if (aggOf[e.id]) aggOf[e.id].members.push(lg);
      const cx = x, cy = y - (e.label ? 14 : 0);
      S("circle", {cx:cx, cy:cy, r:7.5, class:"bdg sev-" + maxSev(iss)}, lg);
      const bt = S("text", {x:cx, y:cy + 3.5, class:"bdt", "text-anchor":"middle"}, lg); bt.textContent = iss.length;
    }
  };
  // the aggregates: one line per group pair and type, thicker with the count, with a count badge
  const G = view.grp || {};
  const endZone = g => (G[g] ? G[g].zone : groupZone(g));
  const endName = g => (G[g] ? G[g].label : null) || (ZONE[g] && (ZONE[g].label || g)) || (NODE[g] && NODE[g].title) || g;
  const drawAgg = (a, geo) => {
    const k = relOf(a.type), ty = REL[k];
    const cross = !!opt.trust && crossesTrust(endZone(a.from), endZone(a.to), ZONE);
    const conf = a.confidence === "verified" ? "" : " " + a.confidence;
    const g = S("g", {class:"edge agg t-" + k + conf + (cross ? " cross" : "") + thinCls, "data-f":a.from, "data-t":a.to, "data-i":"a" + a.j, "data-k":k,
      "data-count":a.count, "data-from":a.from, "data-to":a.to, "data-ids":a.ids.join(" "), tabindex:"0", role:"button", "aria-expanded":"false"}, gE);
    const w = aggWidth(ty, a.count);
    g.style.setProperty("--w", w + "px");
    S("path", {d:geo.d, class:"hit", style:"cursor:pointer"}, g);
    if (cross) S("path", {d:geo.d, class:"xhalo"}, g);
    S("path", {d:geo.d, class:"ln", "stroke-width":w, "stroke-dasharray":aggDash(ty, a.confidence), "marker-end":"url(#" + edgeMarkerId(svg.id, k, a.confidence !== "verified") + ")",
      style:a.confidence === "mixed" ? "opacity:.8;stroke-linecap:butt" : null}, g);
    const from = endName(a.from), to = endName(a.to);
    const says = a.count + " " + ty.label + " relations: " + from + " → " + to +
      (a.confidence === "mixed" ? " · " + a.inferred + " inferred, " + (a.count - a.inferred) + " verified" : a.confidence === "inferred" ? " · all inferred" : "") + (cross ? " · crosses a trust boundary" : "");
    S("title", null, g).textContent = says + ". Click to list them";
    g.setAttribute("aria-label", says + ". Press Enter to list them");
    // the badge: the count in a pill on the line, in the type colour (inline, so the sheet needs no rule)
    const txt = String(a.count), bw = 10 + 6.4 * txt.length;
    S("rect", {x:num(geo.mid[0] - bw / 2), y:num(geo.mid[1] - 8.5), width:num(bw), height:17, rx:8.5, class:"agg-b",
      style:"fill:var(--surface);stroke:var(--ec);stroke-width:1.4" + (a.confidence === "verified" ? "" : ";stroke-dasharray:3 2")}, g);
    const t = S("text", {x:geo.mid[0], y:num(geo.mid[1] + 3.7), "text-anchor":"middle", class:"agg-n", style:"font-size:11px;font-weight:700;fill:var(--ec)"}, g);
    t.textContent = txt;
    g.__agg = a; g.__members = a.members;
    a.members.forEach(m => { m.__aggEl = g; });
    const open = () => { if (opt.onAgg) opt.onAgg(g); };
    g.addEventListener("click", ev => { if (ev && ev.stopPropagation) ev.stopPropagation(); open(); });
    g.addEventListener("keydown", ev => { if (ev.key === "Enter" || ev.key === " "){ ev.preventDefault(); open(); } });
    aggEls.push(g);
  };
  if (sc){
    // the lines of the group state, from box side to box side: direct (straight, or bowed through the layout's midpoint, BUG-66-v3w) or
    // around the boxes in their way (BUG-67-v3w), each direction of a pair on its own ports; the lines of other types between the same
    // two ends are set apart across the line (PEER_GAP), their count badges at the points the layout placed clear of each other
    // (BUG-69-v3w; along the line when the layout file has none). A line that is one relation between two shown
    // nodes is that relation, drawn as itself; the rest are aggregates with
    // a count. A crowded view draws every line of the open group and, on a trust view, every line that crosses a boundary, then
    // its heaviest other lines up to LINE_SHOW_MAX in all (linesShown; only those others are capped); the rest are drawn hidden (rel-hide) until "Show all" (opt.allRel), a hover, a pin or
    // the flow player brings them out (edgeVisibility).
    const slots = {}, idx = {};
    view.edges.forEach((e, i) => { idx[e.id] = i; });
    sc.lines.forEach(a => { const key = a.from + "\u0000" + a.to; (slots[key] = slots[key] || []).push(a); });
    const inOpen = sc.open && G[sc.open] ? new Set(G[sc.open].nodes) : null;
    const keepLine = a => (!!inOpen && (inOpen.has(a.from) || inOpen.has(a.to))) || (!!opt.trust && crossesTrust(endZone(a.from), endZone(a.to), ZONE));
    const shown = opt.allRel ? null : new Set(linesShown(sc.lines, keepLine));
    sc.lines.forEach((a, j) => {
      a.j = j; a.members = [];
      const route = sceneRoute(a, pos);
      if (!route) return;
      const peers = slots[a.from + "\u0000" + a.to], slot = peers.indexOf(a) - (peers.length - 1) / 2;
      const geo = routeGeom(route, slot * PEER_GAP + (route.fallback ? PEER_GAP / 2 : 0), Math.max(-0.3, Math.min(0.3, slot * 0.16)), pos.n[a.from], pos.n[a.to]);
      if (route.badge) geo.mid = route.badge;
      thinCls = shown && !shown.has(a) ? " rel-hide" : "";
      if (thinCls) thinN++;
      if (a.count === 1 && !G[a.from] && !G[a.to] && NODE[a.from] && NODE[a.to]) drawEdge(view.edges[idx[a.ids[0]]], idx[a.ids[0]], geo);
      else drawAgg(a, geo);
    });
    thinCls = "";
    // a box per closed group (its folder and how many components it holds), a frame around the open one; a click or Enter opens or
    // closes it
    view.groups.list.forEach(grp => {
      const isOpen = grp.id === sc.open, r = NP[grp.id];
      if (!r) return;
      const n = grp.nodes.length, act = isOpen ? "close" : "open";
      const g = S("g", {class:"grp zc-" + zoneKind(grp.zone) + (isOpen ? " open" : ""), "data-group":grp.id, tabindex:"0", role:"button",
        "aria-expanded":isOpen ? "true" : "false", "aria-label":grp.label + ", a group of " + n + " components. Press Enter to " + act + " it"}, isOpen ? gG : gN);
      S("rect", {x:r.x, y:r.y, width:r.w, height:r.h, rx:isOpen ? 10 : 6, class:"gb"}, g);
      const t = S("text", {x:r.x + 10, y:r.y + 19, class:"gt"}, g); t.textContent = grp.label;
      const c = S("text", {x:r.x + 10, y:r.y + 34, class:"gn"}, g); c.textContent = n + " nodes";
      S("title", null, g).textContent = grp.label + ": " + n + " components. Click to " + act + " the group";
      const toggle = () => { if (opt.onGroup) opt.onGroup(grp.id); };
      g.addEventListener("click", ev => { if (ev && ev.stopPropagation) ev.stopPropagation(); toggle(); });
      g.addEventListener("keydown", ev => { if (ev.key === "Enter" || ev.key === " "){ ev.preventDefault(); toggle(); } });
    });
  } else {
    view.edges.forEach((e, i) => drawEdge(e, i, edgeGeom(e, view.pos)));
    const pairSlots = {};
    aggs.forEach(a => { const key = [a.from, a.to].sort().join("\u0000"); (pairSlots[key] = pairSlots[key] || []).push(a); });
    aggs.forEach(a => {
      const peers = pairSlots[[a.from, a.to].sort().join("\u0000")];
      const ra = groupRect(a.from, view.pos), rb = groupRect(a.to, view.pos);
      if (ra && rb) drawAgg(a, aggGeom(ra, rb, peers.indexOf(a), peers.length));
    });
  }
  nodes.forEach(n => {
    const r = NP[n.id], kind = zoneKind(n.zone);
    const iss = issuesOfNode(n.id);
    const sub = (n.sub || []).filter(Boolean);
    const mono = !!MONO[n.id];
    const g = S("g", {class:"node zc-" + kind + (mono ? " monolith" : ""), "data-id":n.id}, gN);
    g.setAttribute("tabindex", "0"); g.setAttribute("role", "button"); g.setAttribute("aria-label", n.title + (sub.length ? ". " + sub.join(", ") : "") + (mono ? ". Monolith: inner structure not mapped" : "") + (iss.length ? ". " + iss.length + " issue" + (iss.length > 1 ? "s" : "") : ""));
    S("rect", {x:r.x, y:r.y, width:r.w, height:r.h, rx:6, class:"nb"}, g);
    const single = sub.length === 0;
    const t = S("text", {x:r.x + 10, y:single ? r.y + r.h/2 + 4.4 : r.y + 19, class:"nt"}, g); t.textContent = n.title;
    sub.forEach((s, j) => { const st = S("text", {x:r.x + 10, y:r.y + 34 + j*13, class:"ns"}, g); st.textContent = s; });
    if (mono){
      const mt = S("text", {x:r.x + r.w - 8, y:r.y + r.h - 6, class:"ns mono-tag"}, g); mt.textContent = "monolith";
    }
    if (iss.length){
      const cx = r.x + r.w - 3, cy = r.y + 3;
      S("circle", {cx:cx, cy:cy, r:8.5, class:"bdg sev-" + maxSev(iss)}, g);
      const bt = S("text", {x:cx, y:cy + 3.5, class:"bdt", "text-anchor":"middle"}, g); bt.textContent = iss.length;
    }
  });
  return {aggs:aggEls.length, folded:aggEls.reduce((s, g) => s + g.__agg.count, 0), lines:sc ? sc.lines.length : 0, thin:thinN, thinnable:!!sc && sc.lines.length > LINE_SHOW_MAX};
}

/* ───────── tabs ───────── */
const PANEL = {graph:"architecture", er:"er", crud:"crud", sequences:"sequences", deployment:"deployment", trust:"trust", issues:"issues"};
const drawn = {};
const DRAW = {};
let curTab = "graph";
function tabAvailable(name){ const b = document.querySelector('#navlist [data-tab="' + name + '"]'); return !!(b && !b.hidden && !(b.parentNode && b.parentNode.hidden)); }
function showTab(name, noHash){
  if (!PANEL[name] || !tabAvailable(name)) name = "graph";
  curTab = name;
  document.querySelectorAll("#navlist [data-tab]").forEach(b => b.setAttribute("aria-selected", b.dataset.tab === name ? "true" : "false"));
  Object.keys(PANEL).forEach(k => { const el = $(PANEL[k]); if (el) el.hidden = k !== name; });
  if (!drawn[name]){ drawn[name] = true; if (DRAW[name]) DRAW[name](); }
  if (!noHash){ try { history.replaceState(null, "", "#" + PANEL[name]); } catch (err) { /* a sandboxed frame may refuse; the tab still changes */ } }
}

/* ───────── graph panes: architecture, deployment and trust each show their own views ───────── */
const PIN = {on:null};
function makePane(p, views, opt){
  const svg = $(p), tabsEl = $(p + "-tabs"), legendEl = $(p + "-legend"), keyEl = $(p + "-zonekey"), capEl = $(p + "-cap"), detailEl = $(p + "-detail"), helpEl = $(p + "-helplist");
  const VW = {}; views.forEach(v => { VW[v.id] = v; });
  // subject (P20.6): a renderer that holds the detail area for a file or folder the Explorer selected, until a component is picked
  const st = {view:views[0].id, sel:{}, hidden:new Set(), flag:[], pin:null, open:{}, allRel:{}, subject:null};
  // "Show all N relations" (BUG-66-v3w): a crowded grouped view draws its heaviest lines; this button, in the figure's scale bar, draws
  // every one of them (per view) and says how many it hides. A native button, so Tab reaches it and Enter or Space presses it.
  const relBtn = document.createElement("button");
  relBtn.type = "button"; relBtn.className = "btn allrel"; relBtn.hidden = true; relBtn.setAttribute("aria-pressed", "false");
  relBtn.addEventListener("click", () => { st.allRel[st.view] = !st.allRel[st.view]; draw(); });
  wireRoving(svg, opt);
  const q = sel => svg.querySelector(sel);
  const nodeEl = id => q('.node[data-id="' + CSS.escape(id) + '"]');
  // a grouped view (BUG-61-v3w): the box of a closed group stands in for its nodes - for hover, marks, pins and the flow player
  const grpEl = gid => q('.grp[data-group="' + CSS.escape(gid) + '"]');
  function shownEl(id){
    const n = nodeEl(id); if (n) return n;
    const g = VW[st.view].groups;
    return g ? grpEl(g.of[id] || id) : null;
  }
  const openOf = () => st.open[st.view] || null;
  // open (or close) one group of the current view: one group is open at a time, so opening another closes the first
  function toggleGroup(gid){
    st.open[st.view] = openOf() === gid ? null : gid;
    draw();
    if (opt.after) opt.after();
    // the view keeps its camera; the group, opened (its frame) or closed again (its box), is brought into the canvas (BUG-72)
    const el = grpEl(gid);
    if (el) revealEls(svg, [el.querySelector(".gb") || el]);
    // focus follows into an opened group, to its first component (Escape there goes back to the frame, which closes it); a closed
    // group keeps the focus on its own box
    const first = openOf() === gid && VW[st.view].grp && VW[st.view].grp[gid] ? VW[st.view].grp[gid].nodes.map(nodeEl).find(Boolean) : null;
    const to = first || el;
    if (to && to.focus){ roveSet(svg, to); to.focus({preventScroll:true}); }
  }
  // the drawn boxes that show the given nodes (their own, or their closed group's)
  const shownBoxes = ids => ids.map(id => shownEl(isSection(NODE[id]) && NODE[id].parent ? NODE[id].parent : id)).filter(Boolean).map(el => el.querySelector(".nb,.gb") || el);
  // open the group that shows the given nodes (a search hit, a path, a flow frame, an issue anchor) when they are in a closed one
  function reveal(ids){
    const v = VW[st.view];
    if (!v.groups) return false;
    const want = groupToOpen(v.groups, ids, openOf());
    if (want === openOf()) return false;
    st.open[st.view] = want;
    if (drawn[opt.tab]) draw();
    return true;
  }

  function viewTypes(view){ const s = new Set(); view.edges.forEach(e => s.add(relOf(e.type))); return Object.keys(REL).filter(k => s.has(k)); }
  function chipHTML(k, pressed){
    const ty = REL[k];
    return '<button class="chip t-' + k + '" data-k="' + k + '" aria-pressed="' + (pressed ? "true" : "false") + '"><svg viewBox="0 0 26 10" aria-hidden="true"><line x1="1" y1="5" x2="19" y2="5" stroke="var(--ec)" stroke-width="' + Math.min(ty.w, 2.6) + '"' + (ty.dash ? ' stroke-dasharray="' + ty.dash + '"' : '') + ' stroke-linecap="round"/><path d="M18,1 L25,5 L18,9 z" fill="var(--ec)"/></svg><span>' + esc(ty.label) + '</span></button>';
  }
  function drawLegend(){
    const v = VW[st.view];
    legendEl.innerHTML = viewTypes(v).map(k => chipHTML(k, !st.hidden.has(k))).join("");
    legendEl.querySelectorAll(".chip").forEach(c => c.addEventListener("click", () => {
      const k = c.dataset.k;
      if (st.hidden.has(k)) st.hidden.delete(k); else st.hidden.add(k);
      c.setAttribute("aria-pressed", st.hidden.has(k) ? "false" : "true");
      applyHidden();
    }));
    const kinds = new Set(); v.zones.forEach(z => kinds.add(zoneKind(z.id))); v.nodes.forEach(n => kinds.add(zoneKind(n.zone)));
    // the key is one short line of swatches; the explanations of a dense or grouped view and of the zoom input are in the figure's
    // help, behind its "How to read" toggle (BUG-75), so they take no height above the drawing until asked for
    const dense = viewAggregates(v).length > 0;
    keyEl.innerHTML = '<span class="zk">Zones</span>' + Object.keys(ZK).filter(k => kinds.has(k)).map(k => '<span class="zc-' + k + '"><i></i>' + esc(ZK[k]) + '</span>').join("") +
      (v.edges.some(e => e.confidence === "inferred") ? '<span class="iek"><i></i>Inferred edge (fainter, dashed, open arrowhead)</span>' : '') +
      (dense ? '<span class="agk"><b>n</b>Combined relations</span>' : '') +
      (v.groups ? '<span class="grk"><i></i>Group of components</span>' : '') +
      (opt.trust ?'<span class="tbk"><i></i>Trust boundary (dashed); a haloed relation crosses it</span>' : '');
    if (helpEl) helpEl.innerHTML =
      (dense ? '<li class="agk"><b>n</b><span>Dense view: the relations of one type between two zones are one thicker line with their count; a mixed line (dot-dash) has inferred members. Click it to list and show them.</span></li>' : '') +
      (v.groups ? '<li class="grk"><i></i><span>Grouped view: the components are grouped by ' + (v.groups.rule === "folder" ? "the folder of their paths" : "zone") + '; a box counts its components and a line counts the relations of one type between two groups (dot-dash: some inferred). Click a group or press Enter on it to open it; one group is open at a time.</span></li>' : '') +
      '<li><span>Hover over a component to isolate its connections; click it, or press Enter on it, for its details. The relation chips above the diagram show or hide a kind of relation.</span></li>' +
      '<li><span>Zoom: ' + MOD_KEY + ' + scroll, or pinch, zooms at the pointer and a drag pans. With the diagram focused, + and − step the zoom, 0 is 100% and 1 fits the whole drawing. Tab enters the diagram once: the arrow keys then move between the boxes, Home and End go to the first and last, Enter opens one and Escape steps back out.</span></li>';
  }
  function applyHidden(){ svg.__hiddenTypes = st.hidden; edgeVisibility(svg); roveInit(svg); }
  // open or fold an aggregate: its member edges are drawn (or hidden again) and the detail panel lists every one of them
  function toggleAgg(g){
    const open = !g.classList.contains("open");
    g.classList.toggle("open", open);
    g.setAttribute("aria-expanded", open ? "true" : "false");
    g.__members.forEach(m => m.classList.toggle("agg-hide", !open));
    applyHidden();
    if (!open) return;
    const G = VW[st.view].grp || {};
    detailEl.innerHTML = aggregateDetailHtml(g.__agg, MODEL, id => (G[id] ? G[id].label + " (" + G[id].nodes.length + " components)" : null));
    detailEl.querySelectorAll("button[data-edge]").forEach(b => b.addEventListener("click", () => {
      // a relation inside a closed group is not drawn: show it the way a search hit is shown (its group opened, the relation pinned)
      const m = q('.edge[data-id="' + CSS.escape(b.dataset.edge) + '"]'); if (m) focusEdge(m.dataset.i); else goEdge(b.dataset.edge);
    }));
  }
  function clearFocus(){ svg.classList.remove("focusing"); svg.querySelectorAll(".hl").forEach(x => x.classList.remove("hl")); edgeVisibility(svg); if (opt.onFocus) opt.onFocus([]); }
  // the components a focused box stands for: a node itself, a closed group's members
  const membersOf = id => (NODE[id] ? [id] : ((VW[st.view].grp || {})[id] || {}).nodes || []);
  // light some components without selecting or pinning anything (an Explorer row under the pointer); none clears
  function highlight(ids){
    clearFocus();
    if (!ids.length) return;
    svg.classList.add("focusing");
    ids.forEach(id => { const n = shownEl(id); if (n) n.classList.add("hl"); });
    edgeVisibility(svg);
  }
  function focusNode(id){
    clearFocus(); svg.classList.add("focusing");
    const node = shownEl(id); if (node) node.classList.add("hl");
    svg.querySelectorAll(".edge").forEach(e => {
      if (e.dataset.f === id || e.dataset.t === id){
        e.classList.add("hl");
        if (e.__aggEl) e.__aggEl.classList.add("hl"); // a folded member lights its aggregate, and is drawn while focused
        svg.querySelectorAll('.elabel[data-i="' + e.dataset.i + '"]').forEach(l => l.classList.add("hl"));
        const other = e.dataset.f === id ? e.dataset.t : e.dataset.f;
        const on = shownEl(other); if (on) on.classList.add("hl");
      }
    });
    edgeVisibility(svg);
    if (opt.onFocus) opt.onFocus(membersOf(id));
  }
  function focusEdge(i){
    clearFocus(); svg.classList.add("focusing");
    const e = q('.edge[data-i="' + i + '"]'); if (!e) return;
    e.classList.add("hl");
    svg.querySelectorAll('.elabel[data-i="' + i + '"]').forEach(l => l.classList.add("hl"));
    [e.dataset.f, e.dataset.t].forEach(id => { const n = shownEl(id); if (n) n.classList.add("hl"); });
    // an aggregate lights the components its members join
    (e.__members || []).forEach(m => [m.dataset.f, m.dataset.t].forEach(id => { const n = id && nodeEl(id); if (n) n.classList.add("hl"); }));
  }
  // A pinned highlight (path finder, lineage) stays until cleared; hover focus works on top of it.
  function applyPin(){
    svg.classList.toggle("pinning", !!st.pin);
    svg.querySelectorAll(".pin").forEach(x => x.classList.remove("pin"));
    applyPinMarks();
    applyHidden(); // a pinned member of a folded aggregate is drawn while it is pinned
    // a pin from the Explorer brings its components into the figure, again after every redraw (a view switch, the font reflow):
    // the camera's reveal (BUG-72), by the least scroll and only when one of them is out of the canvas
    if (st.pin && st.pin.fit) revealEls(svg, shownBoxes(st.pin.nodes), true);
  }
  function applyPinMarks(){
    if (!st.pin) return;
    st.pin.nodes.forEach(id => { const n = shownEl(id); if (n) n.classList.add("pin"); });
    const ids = new Set(st.pin.edges);
    svg.querySelectorAll(".edge").forEach(e => {
      // a grouped view's line (no member drawn) is pinned when it carries a pinned relation
      if (!(ids.has(e.dataset.id) || (e.__agg && !e.__members.length && e.__agg.ids.some(x => ids.has(x))))) return;
      e.classList.add("pin");
      svg.querySelectorAll('.elabel[data-i="' + e.dataset.i + '"]').forEach(l => l.classList.add("pin"));
    });
  }
  function renderDetail(id){
    if (st.subject){ st.subject(detailEl); return; }
    // a section is drawn in no view: its detail is shown from the model
    const v = VW[st.view], n = v.nodes.find(x => x.id === id) || (isSection(NODE[id]) ? NODE[id] : null);
    if (!n){ detailEl.innerHTML = ""; return; }
    const iss = issuesOfNode(id);
    const conns = v.edges.map(e => {
      if (e.from !== id && e.to !== id) return "";
      const out = e.from === id, other = NODE[out ? e.to : e.from], k = relOf(e.type);
      const eiss = issuesOfEdge(e.id);
      return '<li class="t-' + k + '"><i></i><span>' + (out ? "→ " : "← ") + '<b>' + esc(other.title) + '</b> <span class="muted">· ' + esc(REL[k].label) + '</span>' +
        (e.desc || e.label ? '<br><span class="muted">' + codeify(e.desc || e.label) + '</span>' : '') +
        (eiss.length ? '<br>' + eiss.map(issueLink).join(" ") : '') + '</span></li>';
    }).join("");
    const ev = (n.evidence || []).map(x => evidenceChip(x.path, x.lines)).join("");
    const data = ACCESS.filter(a => a.node === id);
    // Show files (P20.6): the Explorer filtered to the files this component owns
    const owned = opt.files && XP ? XP.count(id) : 0;
    detailEl.innerHTML =
      '<div class="d-head"><span class="zchip zc-' + zoneKind(n.zone) + '">' + esc((ZONE[n.zone] && ZONE[n.zone].label) || n.zone) + '</span><h3>' + esc(n.title) + '</h3>' +
        (owned ? '<button type="button" class="btn showfiles" data-files="' + esc(id) + '" title="Show the files this component owns in the Explorer">Show files <span class="muted">' + esc(owned) + '</span></button>' : '') + '</div>' +
      (n.role ? '<p class="d-role">' + codeify(n.role) + '</p>' : '') +
      (MONO[id] ? (SECTIONS[id] ? monolithNoteHtml(MONO[id], SECTIONS[id].length) : monolithNoteHtml(MONO[id])) : '') +
      (isSection(n) ? parentLinkHtml(NODE[n.parent], n) : '') +
      nodeNotesHtml(n) +
      '<div class="d-cols">' +
        '<div><h4>Facts</h4>' + ((n.facts && n.facts.length) ? '<ul>' + n.facts.map(f => '<li>' + codeify(f) + '</li>').join("") + '</ul>' : '<p class="muted">Nothing beyond the label.</p>') + '</div>' +
        (SECTIONS[id] ? sectionsHtml(SECTIONS[id]) : '') +
        '<div><h4>Connections</h4>' + (conns ? '<ul class="conn">' + conns + '</ul>' : '<p class="muted">None drawn.</p>') + '</div>' +
        (data.length ? '<div><h4>Data access</h4><ul class="dacc">' + data.map(a => '<li><button class="lnk" data-entity="' + esc(a.entity) + '">' + esc((ENTITY[a.entity] && ENTITY[a.entity].name) || a.entity) + '</button> <span class="opset">' + esc(a.ops) + '</span></li>').join("") + '</ul></div>' : '') +
        '<div><h4>Evidence</h4>' + (ev ? '<div class="refs">' + ev + '</div>' : '<p class="muted">None recorded.</p>') + '</div>' +
        (HAS_ISSUES ? '<div class="issues-only"><h4>Issues</h4>' + (iss.length ? '<ul class="conn">' + iss.map(i => '<li><span></span>' + issueLink(i) + '</li>').join("") + '</ul>' : '<p class="muted">No open issues found here.</p>') + '</div>' : '') +
      '</div>';
    wireIssueLinks(detailEl);
    detailEl.querySelectorAll("button[data-entity]").forEach(b => b.addEventListener("click", () => goEntity(b.dataset.entity)));
    detailEl.querySelectorAll("button[data-node]").forEach(b => b.addEventListener("click", () => goNode(b.dataset.node)));
    detailEl.querySelectorAll("button.showfiles").forEach(b => b.addEventListener("click", () => { if (XP) XP.showFiles(b.dataset.files); }));
  }
  // a component picked on the graph (or brought from a link) takes the detail area back from an Explorer subject
  function pick(id, show){ st.subject = null; select(id, show); }
  function select(id, show){
    // brought here from elsewhere (search, a link, an issue): a node inside a closed group opens its group first
    if (show && id) reveal([isSection(NODE[id]) ? NODE[id].parent : id]);
    st.sel[st.view] = id;
    svg.querySelectorAll(".node.sel").forEach(x => x.classList.remove("sel"));
    // a section is not drawn: its parent's box is the one marked
    const n = id ? (nodeEl(id) || (isSection(NODE[id]) ? nodeEl(NODE[id].parent) : null)) : null; if (n) n.classList.add("sel");
    renderDetail(id);
  }
  function draw(){
    const v = VW[st.view];
    const allRel = !!st.allRel[st.view];
    const drew = renderGraph(svg, v, {trust:!!opt.trust, onAgg:toggleAgg, open:openOf(), onGroup:toggleGroup, allRel:allRel});
    const fig = svg.closest("figure"), bar = fig && fig.querySelector(".fig-scale");
    if (bar && relBtn.parentNode !== bar) bar.insertBefore(relBtn, bar.firstChild);
    relBtn.hidden = !drew.thinnable;
    relBtn.setAttribute("aria-pressed", allRel ? "true" : "false");
    relBtn.textContent = allRel ? "Show the main relations only" : "Show all " + drew.lines + " relations (" + drew.thin + " hidden)";
    relBtn.title = allRel ? "Draw only the heaviest lines again" : "Lines of a single relation are hidden by default; hover a box to see its own";
    // The hover/keyboard focus belongs to the nodes just replaced (no mouseleave or blur fires when they are removed), so a
    // redraw while a component was focused would leave the svg dimming every new node until one is hovered. Start unfocused.
    clearFocus();
    const og = v.groups && openOf() ? v.grp[openOf()] : null;
    capEl.textContent = v.nodes.length + " components, " + v.edges.length + " relations" +
      (v.groups ? " in " + v.groups.list.length + " groups by " + (v.groups.rule === "folder" ? "folder" : "zone") + ", drawn as " + drew.lines + " lines" + (drew.thin ? " (" + (drew.lines - drew.thin) + " shown, " + drew.thin + " lighter ones hidden)" : "") + (og ? "; open: " + og.label : "; every group closed") :
        drew.aggs ? " (" + drew.folded + " of them drawn as " + drew.aggs + " lines with a count: a dense view)" : "") +
      (v.nodes.length ? "" : ". Run layout.mjs: this view has no positioned component.");
    drawLegend(); applyHidden();
    svg.querySelectorAll(".node").forEach(g => {
      const id = g.dataset.id;
      g.addEventListener("mouseenter", () => focusNode(id));
      g.addEventListener("mouseleave", clearFocus);
      g.addEventListener("focus", () => focusNode(id));
      g.addEventListener("blur", clearFocus);
      g.addEventListener("click", () => pick(id));
      g.addEventListener("keydown", ev => { if (ev.key === "Enter" || ev.key === " "){ ev.preventDefault(); pick(id); } if (ev.key === "Escape") clearFocus(); });
    });
    svg.querySelectorAll(".edge").forEach(g => {
      g.addEventListener("mouseenter", () => focusEdge(g.dataset.i));
      g.addEventListener("mouseleave", clearFocus);
      // a count line is a box of the roving focus: the keyboard focus isolates it as the pointer does
      if (g.classList.contains("agg")){
        g.addEventListener("focus", () => focusEdge(g.dataset.i));
        g.addEventListener("blur", clearFocus);
      }
    });
    // hover isolation on a closed group's box: the box, its lines and what they reach
    svg.querySelectorAll(".grp").forEach(g => {
      if (g.classList.contains("open")) return;
      const gid = g.getAttribute("data-group");
      g.addEventListener("mouseenter", () => focusNode(gid));
      g.addEventListener("mouseleave", clearFocus);
      g.addEventListener("focus", () => focusNode(gid));
      g.addEventListener("blur", clearFocus);
    });
    st.flag.forEach(id => { const n = shownEl(id); if (n) n.classList.add("flag"); });
    applyPin();
    select(st.sel[st.view] || (v.nodes[0] && v.nodes[0].id));
    roveInit(svg);
  }
  function setView(id){
    if (!VW[id]) return;
    st.view = id; st.flag = [];
    tabsEl.querySelectorAll(".tab").forEach(b => b.setAttribute("aria-selected", b.dataset.view === id ? "true" : "false"));
    if (drawn[opt.tab]) draw();
  }
  tabsEl.innerHTML = views.length > 1 ? views.map(v => '<button class="tab" role="tab" data-view="' + esc(v.id) + '" aria-selected="' + (v.id === st.view ? "true" : "false") + '">' + esc(v.title) + '</button>').join("") : "";
  tabsEl.querySelectorAll(".tab").forEach(b => b.addEventListener("click", () => setView(b.dataset.view)));
  return {
    views:views, st:st, draw:draw, setView:setView, select:pick, highlight:highlight, clearFocus:clearFocus,
    // the detail area shows `fn`'s rendering (an Explorer file or folder) until a component is picked; null gives it back
    setSubject(fn){ st.subject = fn || null; renderDetail(st.sel[st.view] || null); },
    // The view that shows most of the given nodes: the current one when it shows all of them.
    bestView(ids){
      const count = v => ids.filter(id => v.nodes.some(n => n.id === id)).length;
      if (count(VW[st.view]) === ids.length) return VW[st.view];
      return views.slice().sort((a, b) => count(b) - count(a))[0];
    },
    // a pinned path or relation opens the group that holds it (BUG-61-v3w) before it is marked
    // ... and is brought into the canvas, zoomed out only if the whole path does not fit (BUG-72)
    pin(set){ st.pin = set; if (set) reveal(set.nodes); applyPin(); if (set) revealEls(svg, shownBoxes(set.nodes)); },
    reveal:reveal, shownEl:shownEl,
    // scroll the page (vertically only) so the given components are on screen: centred when they fit, else from their top
    scrollToNodes(ids, jump){
      // on a page still loading (#file= on load) the browser would undo the scroll: it waits for the load event and then jumps
      // (no smooth scroll on arrival)
      if (document.readyState && document.readyState !== "complete" && window.addEventListener){
        window.addEventListener("load", () => this.scrollToNodes(ids, true), {once:true});
        return;
      }
      if (typeof window.scrollBy !== "function" || !(window.innerHeight > 0)) return;
      const rs = ids.map(shownEl).filter(e => e && e.getBoundingClientRect).map(e => e.getBoundingClientRect()).filter(r => r && r.width > 0);
      if (!rs.length) return;
      const top = Math.min.apply(null, rs.map(r => r.top)), bottom = Math.max.apply(null, rs.map(r => r.bottom));
      const head = 64, room = window.innerHeight - head - 16;
      if (top >= head && bottom <= window.innerHeight - 16) return;
      window.scrollBy({top:bottom - top <= room ? top - head - (room - (bottom - top)) / 2 : top - head, behavior:jump ? "instant" : "smooth"});
    },
    // bring the boxes of the given nodes into the canvas (onlyIfOut: only when one of them is out of view)
    revealNodes(ids, onlyIfOut){ return revealEls(svg, shownBoxes(ids), onlyIfOut); },
    redrawIfShown(){ if (drawn[opt.tab]) draw(); }
  };
}

const roleViews = role => ALL_VIEWS.filter(v => v.role === role);
const graphViews = (() => { const g = roleViews("graph"); return g.length ? g : ALL_VIEWS; })();
// after a group is opened or closed on the architecture graph, a playing flow puts its marks back (without opening a group itself)
// XP: the Explorer's hooks (P20.6), set once the column is filled; null on a map with no tree. The graph pane offers Show files
// in a component's detail and tells the Explorer which components a hover or keyboard focus lights.
let XP = null;
const PANES = {graph:makePane("arch", graphViews, {tab:"graph", files:true, keepEscape:() => !!flow.frames, after:() => { if (flow.frames) flowApply(true); }, onFocus:ids => { if (XP) XP.markOwners(ids); }})};
if (roleViews("deployment").length) PANES.deployment = makePane("dep", roleViews("deployment"), {tab:"deployment"});
if (roleViews("trust").length) PANES.trust = makePane("trs", roleViews("trust"), {tab:"trust", trust:true});
Object.keys(PANES).forEach(k => { DRAW[k] = () => PANES[k].draw(); });
const GP = PANES.graph;

function goNode(id){
  if (!NODE[id]) return;
  // a section opens in the view that shows its parent
  const view = GP.bestView([isSection(NODE[id]) && NODE[NODE[id].parent] ? NODE[id].parent : id]);
  GP.st.sel[view.id] = id;
  showTab("graph");
  GP.setView(view.id);
  GP.select(id, true);
  GP.revealNodes([id]); // in a zoomed or scrolled figure the hit is brought into the canvas (BUG-72)
  $("architecture").scrollIntoView();
}
function setPin(pin, label){
  GP.pin(pin);
  const bar = $("pinbar");
  bar.hidden = !pin;
  $("pintext").textContent = pin ? label : "";
}
$("pinclear").addEventListener("click", () => { $("pf-out").textContent = ""; setPin(null); });
// fit: bring the pinned components into the figure (an Explorer selection); the path finder and lineage keep the reader's scroll
function pinInGraph(nodes, edges, label, fit){
  const view = GP.bestView(nodes);
  showTab("graph");
  GP.setView(view.id);
  if (fit) $("pf-out").textContent = "";
  setPin({nodes:nodes, edges:edges, fit:!!fit}, label);
  const shown = nodes.filter(id => view.nodes.some(n => n.id === id)).length;
  if (shown >= nodes.length) return;
  const note = (nodes.length - shown) + " of " + nodes.length + " components are not part of the view '" + view.title + "'.";
  $("pf-out").textContent = note;
  // the path finder may be folded (BUG-75): the note then goes with the highlight, which is always shown
  if ($("pathbar").hidden) $("pintext").textContent = label + (/[.!?]$/.test(label) ? " " : ". ") + note;
}
/* ───────── disclosure toggles (BUG-75): the path finder and each figure's help open from a button above the figure ───────── */
document.querySelectorAll("button.tgl[aria-controls]").forEach(b => {
  const region = $(b.getAttribute("aria-controls"));
  if (!region) return;
  b.addEventListener("click", () => {
    const open = b.getAttribute("aria-expanded") !== "true";
    b.setAttribute("aria-expanded", open ? "true" : "false");
    region.hidden = !open;
  });
});
function goEdge(id){
  const e = EDGES.find(x => x.id === id); if (!e) return;
  pinInGraph([e.from, e.to], [e.id], "Relation: " + NODE[e.from].title + " → " + NODE[e.to].title);
  $("architecture").scrollIntoView();
}

/* ───────── path finder ───────── */
(function(){
  const from = $("pf-from"), to = $("pf-to"), out = $("pf-out");
  const sorted = NODES.slice().sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
  const opts = '<option value="">…</option>' + sorted.map(n => '<option value="' + esc(n.id) + '">' + esc(n.title) + '</option>').join("");
  from.innerHTML = opts; to.innerHTML = opts;
  function go(){
    out.textContent = "";
    if (!from.value || !to.value){ out.textContent = "Choose two components."; return; }
    const res = findPath(EDGES, from.value, to.value);
    if (!res){ setPin(null); out.textContent = "No path between " + NODE[from.value].title + " and " + NODE[to.value].title + "."; return; }
    const names = res.nodes.map(id => NODE[id].title).join(" → ");
    pinInGraph(res.nodes, res.edges, "Path (" + res.edges.length + (res.edges.length === 1 ? " hop" : " hops") + "): " + names);
  }
  $("pf-go").addEventListener("click", go);
  [from, to].forEach(s => s.addEventListener("keydown", ev => { if (ev.key === "Enter") go(); }));
})();

/* ───────── ER ───────── */
const ER = {sel:null, scene:null};
const erSvg = $("ersvg");
function entityIssueMap(){
  const m = {};
  ENTITIES.forEach(e => { const ids = issuesOfEntity(e.id); if (ids.length) m[e.id] = {count:ids.length, sev:maxSev(ids)}; });
  return m;
}
function drawEr(){
  const mk = erMarkup(MODEL, LAYOUT.er, {issues:entityIssueMap()});
  erSvg.setAttribute("viewBox", mk.viewBox);
  setFigureScale(erSvg, mk.width, mk.scene.cards.map(c => ({x:c.x - mk.scene.box.x, y:c.y - mk.scene.box.y, w:c.w, h:c.h})), "er");
  erSvg.innerHTML = mk.inner;
  erFocus(null); // the replaced cards take their hover/focus with them; see draw() in makePane
  ER.scene = mk.scene;
  $("er-cap").textContent = mk.scene.cards.length + " entities, " + mk.scene.relations.length + " relations" + (mk.scene.cards.length < ENTITIES.length ? ". Run layout.mjs: " + (ENTITIES.length - mk.scene.cards.length) + " entities have no position." : "");
  erSvg.querySelectorAll(".ent").forEach(g => {
    const id = g.dataset.entity;
    g.addEventListener("mouseenter", () => erFocus(id));
    g.addEventListener("mouseleave", () => erFocus(null));
    g.addEventListener("focus", () => erFocus(id));
    g.addEventListener("blur", () => erFocus(null));
    g.addEventListener("click", () => erSelect(id));
    g.addEventListener("keydown", ev => { if (ev.key === "Enter" || ev.key === " "){ ev.preventDefault(); erSelect(id); } });
  });
  erSelect(ER.sel && ENTITY[ER.sel] ? ER.sel : (mk.scene.cards[0] && mk.scene.cards[0].id));
  // one tab stop, as a graph figure (roveInit: the entity that had it, else the selected one; the canvas is -1); the arrows, Home, End
  // and Escape are the graph's (wireRoving), Enter and Space are the entity's own handler above
  erSvg.__roveSel = ".ent";
  wireRoving(erSvg);
  roveInit(erSvg);
}
function erFocus(id){
  erSvg.classList.toggle("focusing", !!id);
  erSvg.querySelectorAll(".hl").forEach(x => x.classList.remove("hl"));
  if (!id) return;
  const card = erSvg.querySelector('.ent[data-entity="' + CSS.escape(id) + '"]'); if (card) card.classList.add("hl");
  erSvg.querySelectorAll(".rel").forEach(r => {
    if (r.dataset.from !== id && r.dataset.to !== id) return;
    r.classList.add("hl");
    const other = r.dataset.from === id ? r.dataset.to : r.dataset.from;
    const oc = erSvg.querySelector('.ent[data-entity="' + CSS.escape(other) + '"]'); if (oc) oc.classList.add("hl");
  });
}
function erSelect(id){
  ER.sel = id || null;
  erSvg.querySelectorAll(".ent.sel").forEach(x => x.classList.remove("sel"));
  const card = id ? erSvg.querySelector('.ent[data-entity="' + CSS.escape(id) + '"]') : null; if (card) card.classList.add("sel");
  renderEntityDetail(id);
}
function provChip(p){ return '<span class="pchip prov-' + esc(p) + '">' + esc(p) + '</span>'; }
function renderEntityDetail(id){
  const el = $("er-detail"), e = ENTITY[id];
  if (!e){ el.innerHTML = ""; return; }
  const scene = ER.scene, card = scene && scene.cards.find(c => c.id === id);
  const iss = issuesOfEntity(id);
  const store = NODE[e.store];
  const rows = (card ? card.fields : []).map((f, i) => {
    const src = (e.fields || [])[i] || {};
    return '<tr class="prov-' + esc(f.prov) + '"><td>' + (f.pk ? '<span class="mkb mk-pk">PK</span>' : '') + (f.fk ? '<span class="mkb mk-fk">FK</span>' : '') + '</td><td><code>' + esc(f.name) + '</code></td><td>' + esc(f.type) + (f.nullable ? " · nullable" : "") + '</td><td>' + provChip(f.prov) + '</td><td>' +
      (f.fkTo ? '→ <code>' + esc(f.fkTo) + '</code> ' : '') + (src.evidence || []).map(x => evidenceChip(x.path, x.lines)).join("") + '</td></tr>';
  }).join("");
  const rels = relationKeys(MODEL).filter(r => r.rel.from.entity === id || r.rel.to.entity === id).map(({rel}) => {
    const out = rel.from.entity === id, other = out ? rel.to : rel.from;
    return '<li><span>' + (out ? "→ " : "← ") + '<button class="lnk" data-entity="' + esc(other.entity) + '">' + esc((ENTITY[other.entity] && ENTITY[other.entity].name) || other.entity) + '</button> <span class="muted">· <code>' + esc(out ? rel.from.field : rel.to.field) + '</code> ' + (out ? "references" : "is referenced by") + ' <code>' + esc(other.field) + '</code> · ' + esc(rel.cardinality) + ' · ' + esc(rel.kind) + '</span> ' + provChip(rel.provenance || "declared") + '</span></li>';
  }).join("");
  const acc = ACCESS.filter(a => a.entity === id).map(a => '<li><button class="lnk" data-node="' + esc(a.node) + '">' + esc((NODE[a.node] && NODE[a.node].title) || a.node) + '</button> <span class="opset">' + esc(a.ops) + '</span> <span class="refs">' + (a.evidence || []).map(x => evidenceChip(x.path, x.lines)).join("") + '</span></li>').join("");
  const idx = (e.indexes || []).map(x => '<li><code>' + esc(x.name) + '</code> (' + esc((x.fields || []).join(", ")) + ')' + (x.unique ? ' · unique' : '') + '</li>').join("");
  const ev = (e.evidence || []).map(x => evidenceChip(x.path, x.lines)).join("");
  el.innerHTML =
    '<div class="d-head"><span class="zchip zc-data">' + esc(e.kind || "table") + '</span><h3>' + esc(e.name || e.id) + '</h3>' +
      '<span class="muted">in ' + (store ? '<button class="lnk" data-node="' + esc(e.store) + '">' + esc(store.title) + '</button>' : esc(e.store)) + '</span>' +
      (ACCESS.some(a => a.entity === id) ? '<button class="btn" id="lin-go">Highlight lineage in the graph</button>' : '') + '</div>' +
    '<div class="tablewrap"><table class="ftable"><thead><tr><th>Key</th><th>Field</th><th>Type</th><th>Provenance</th><th>References and evidence</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    '<div class="d-cols">' +
      '<div><h4>Relations</h4>' + (rels ? '<ul class="conn plain">' + rels + '</ul>' : '<p class="muted">None.</p>') + '</div>' +
      '<div><h4>Accessed by</h4>' + (acc ? '<ul class="conn plain">' + acc + '</ul>' : '<p class="muted">No access rows.</p>') + '</div>' +
      '<div><h4>Indexes</h4>' + (idx ? '<ul class="plain">' + idx + '</ul>' : '<p class="muted">None.</p>') + '</div>' +
      '<div><h4>Evidence</h4>' + (ev ? '<div class="refs">' + ev + '</div>' : '<p class="muted">None recorded.</p>') + '</div>' +
      (HAS_ISSUES ? '<div class="issues-only"><h4>Issues</h4>' + (iss.length ? '<ul class="conn">' + iss.map(i => '<li><span></span>' + issueLink(i) + '</li>').join("") + '</ul>' : '<p class="muted">No open issues found here.</p>') + '</div>' : '') +
    '</div>';
  wireIssueLinks(el);
  el.querySelectorAll("button[data-entity]").forEach(b => b.addEventListener("click", () => goEntity(b.dataset.entity)));
  el.querySelectorAll("button[data-node]").forEach(b => b.addEventListener("click", () => goNode(b.dataset.node)));
  const lg = $("lin-go"); if (lg) lg.addEventListener("click", () => goLineage(id));
}
function goEntity(id){
  if (!ENTITY[id]) return;
  ER.sel = id;
  showTab("er");
  erSelect(id);
  const c = erSvg.querySelector('.ent[data-entity="' + CSS.escape(id) + '"]'); if (c && c.scrollIntoView) c.scrollIntoView({block:"nearest", inline:"center"});
}
function goLineage(id){
  const lin = lineageOf(MODEL, id, 2); if (!lin) return;
  $("pf-out").textContent = "";
  pinInGraph(lin.nodes, lin.edges, "Lineage of " + ((ENTITY[id] && ENTITY[id].name) || id) + ": " + lin.access.length + " accessing component" + (lin.access.length === 1 ? "" : "s") + ", with " + (lin.access.length === 1 ? "its" : "their") + " callers upstream");
  $("architecture").scrollIntoView();
}
$("er-key").innerHTML =
  '<span class="ekey"><svg viewBox="0 0 34 12" aria-hidden="true"><path d="M2,6 H22" class="ln"/><path d="M22,6 L32,0 M22,6 L32,6 M22,6 L32,12" class="cf"/></svg>many</span>' +
  '<span class="ekey"><svg viewBox="0 0 34 12" aria-hidden="true"><path d="M2,6 H32" class="ln"/><path d="M26,0 V12" class="cf"/></svg>one</span>' +
  '<span class="ekey"><span class="mkb mk-pk">PK</span> primary key</span><span class="ekey"><span class="mkb mk-fk">FK</span> foreign key or reference</span>' +
  '<span class="ekey prov-declared"><i></i>declared</span><span class="ekey prov-observed"><i></i>observed</span><span class="ekey prov-inferred"><i></i>inferred</span>';
DRAW.er = drawEr;

/* ───────── CRUD matrix ───────── */
function drawCrud(){
  const wrap = $("crud-wrap");
  wrap.innerHTML = crudHtml(MODEL);
  wrap.querySelectorAll("button[data-entity]").forEach(b => b.addEventListener("click", () => goEntity(b.dataset.entity)));
  wrap.querySelectorAll("th button[data-node]").forEach(b => b.addEventListener("click", () => goNode(b.dataset.node)));
  wrap.querySelectorAll("td.cell").forEach(td => td.addEventListener("click", () => crudCell(td)));
  const mx = crudMatrix(MODEL);
  $("crud-cap").textContent = mx.nodes.length + " components, " + mx.entities.length + " entities, " + mx.cells.size + " access rows.";
  crudCell(wrap.querySelector("td.cell"));
}
function crudCell(td){
  const el = $("crud-detail");
  $("crud-wrap").querySelectorAll("td.sel").forEach(x => x.classList.remove("sel"));
  if (!td){ el.innerHTML = ""; return; }
  td.classList.add("sel");
  const node = NODE[td.dataset.node], ent = ENTITY[td.dataset.entity];
  const c = crudMatrix(MODEL).cells.get(td.dataset.node + "\u0000" + td.dataset.entity);
  el.innerHTML =
    '<div class="d-head"><h3><button class="lnk" data-node="' + esc(node.id) + '">' + esc(node.title) + '</button> on <button class="lnk" data-entity="' + esc(ent.id) + '">' + esc(ent.name || ent.id) + '</button></h3><span class="opset">' + esc(c.ops) + '</span> <span class="muted">' + esc(opsWords(c.ops)) + '</span>' +
    '<button class="btn" id="crud-lin">Highlight lineage in the graph</button></div>' +
    '<div><h4>Evidence</h4>' + (c.evidence.length ? '<div class="refs">' + c.evidence.map(x => evidenceChip(x.path, x.lines)).join("") + '</div>' : '<p class="muted">None recorded.</p>') + '</div>';
  el.querySelectorAll("button[data-entity]").forEach(b => b.addEventListener("click", () => goEntity(b.dataset.entity)));
  el.querySelectorAll("button[data-node]").forEach(b => b.addEventListener("click", () => goNode(b.dataset.node)));
  $("crud-lin").addEventListener("click", () => goLineage(ent.id));
}
$("crud-key").innerHTML = OPS.map(o => '<span class="ekey"><span class="op op-' + o[0].toLowerCase() + '">' + o[0] + '</span>' + o[1] + '</span>').join("");
DRAW.crud = drawCrud;

/* ───────── sequences ───────── */
const seqSvg = $("seq");
const seqState = {id:SEQS.length ? SEQS[0].id : null, cur:{}};
const SEQ = {}; SEQS.forEach(s => { SEQ[s.id] = s; });
function wrapText(s, max){
  const words = String(s).split(" "), lines = []; let line = "";
  words.forEach(w => { if ((line + " " + w).trim().length > max){ if (line) lines.push(line); line = w; } else line = (line + " " + w).trim(); });
  if (line) lines.push(line);
  return lines;
}
function renderSeq(seq){
  const svg = seqSvg;
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  addMarkers(svg);
  const P = seq.participants || [], n = Math.max(1, P.length), M = 92;
  const colW = n > 1 ? Math.min(196, Math.max(150, (1200 - 2*M) / (n - 1))) : 196;
  const W = 2*M + colW*(n - 1);
  const X = {}; P.forEach((p, i) => { X[p.id] = M + i*colW; });
  let y = 82; const rows = [], frags = [], stack = []; let no = 0;
  (seq.steps || []).forEach((st, idx) => {
    if (st.frag){
      if (st.frag === "end"){ const f = stack.pop(); if (f){ f.y1 = y + 2; y += 12; } }
      else if (st.frag === "else"){ if (stack.length){ stack[stack.length - 1].elses.push({y:y + 4, t:st.t}); y += 24; } }
      else { const f = {kind:st.frag, t:st.t, y0:y, depth:stack.length, elses:[]}; stack.push(f); frags.push(f); y += 30; }
      return;
    }
    if (st.note){
      const ids = [].concat(st.note).filter(id => X[id] !== undefined); if (!ids.length) return;
      const xs = ids.map(id => X[id]);
      let x0 = Math.min.apply(null, xs) - 64, x1 = Math.max.apply(null, xs) + 64;
      if (ids.length === 1){ x0 = X[ids[0]] - 90; x1 = X[ids[0]] + 90; }
      const lines = wrapText(st.t, Math.max(20, Math.floor((x1 - x0 - 26) / 5.9)));
      const h = 12 + lines.length*15;
      rows.push({type:"note", idx:idx, x0:x0, x1:x1, y:y + 4, h:h, lines:lines, tone:st.tone, iss:issuesOfStep(seq.id, idx, st)});
      y += h + 16; return;
    }
    if (!st.m || X[st.m[0]] === undefined || X[st.m[1]] === undefined) return;
    no++;
    const self = st.m[0] === st.m[1];
    rows.push(Object.assign({type:"msg", idx:idx, no:no, y0:y, yy:y + (self ? 20 : 26), rh:self ? 48 : 38, iss:issuesOfStep(seq.id, idx, st)}, st));
    y += self ? 48 : 38;
  });
  stack.forEach(f => { f.y1 = y + 2; });
  const H = y + 26;
  svg.setAttribute("viewBox", "0 0 " + W + " " + H);
  setFigureScale(svg, W, null, "seq:" + seq.id);
  const gB = S("g", null, svg), gF = S("g", null, svg), gLf = S("g", null, svg), gM = S("g", null, svg), gH = S("g", null, svg);
  P.forEach(p => S("line", {x1:X[p.id], y1:58, x2:X[p.id], y2:H - 10, class:"life"}, gLf));
  frags.forEach(f => {
    const x0 = 16 + f.depth*8, x1 = W - 16 - f.depth*8;
    const g = S("g", {class:"frag"}, gF);
    S("rect", {class:"box", x:x0, y:f.y0, width:x1 - x0, height:f.y1 - f.y0, rx:4}, g);
    const lab = S("text", {x:x0 + 8, y:f.y0 + 14}, g);
    const kb = S("tspan", {class:"fk"}, lab); kb.textContent = f.kind.toUpperCase();
    const kt = S("tspan", {dx:"6"}, lab); kt.textContent = "[" + f.t + "]";
    f.elses.forEach(e => {
      S("line", {x1:x0, y1:e.y, x2:x1, y2:e.y}, g);
      const et = S("text", {x:x0 + 8, y:e.y + 14}, g); et.textContent = "[" + e.t + "]";
    });
  });
  rows.forEach(r => {
    if (r.type === "note"){
      const g = S("g", {class:"note" + (r.tone === "warn" ? " warn" : "")}, gM);
      S("rect", {x:r.x0, y:r.y, width:r.x1 - r.x0, height:r.h, rx:5}, g);
      r.lines.forEach((ln, j) => { const t = S("text", {x:r.x0 + 10, y:r.y + 18 + j*15}, g); t.textContent = ln; });
      if (r.iss.length) S("circle", {cx:r.x1 - 2, cy:r.y + 2, r:6.5, class:"idot sev-" + maxSev(r.iss)}, g);
      return;
    }
    const ty = relOf(r.k), x1 = X[r.m[0]], x2 = X[r.m[1]], self = r.m[0] === r.m[1];
    const g = S("g", {class:"msg t-" + ty + (r.ret ? " ret" : ""), "data-no":r.no, tabindex:"-1"}, gM);
    S("rect", {class:"rowbg t-" + ty, x:8, y:r.y0 + 2, width:W - 16, height:r.rh - 4, rx:4, "data-no":r.no}, gB);
    S("rect", {class:"hit", x:Math.min(x1, x2) - 14, y:r.y0 + 2, width:Math.abs(x2 - x1) + (self ? 220 : 28), height:r.rh - 4}, g);
    let d;
    if (self) d = "M" + x1 + "," + (r.yy - 6) + " h34 v16 h-29";
    else { const dir = x2 > x1 ? 1 : -1; d = "M" + (x1 + dir*3) + "," + r.yy + " L" + (x2 - dir*4) + "," + r.yy; }
    S("path", {d:d, class:"ln", "marker-end":"url(#" + seqSvg.id + (r.ret ? "-r-" : "-m-") + ty + ")"}, g);
    const pill = S("rect", {class:"pill", height:18, rx:9}, g);
    const circ = S("circle", {class:"num", r:8.5}, g);
    const ct = S("text", {class:"numt", "text-anchor":"middle"}, g); ct.textContent = r.no;
    const t = S("text", {class:"mt"}, g); t.textContent = r.t;
    const tw = textWidth(t, 6.1);
    const extra = r.iss.length ? 16 : 0;
    const pw = tw + 30 + extra;
    let px, py;
    if (self){ px = x1 + 42; py = r.yy - 7; if (px + pw > W - 8) px = x1 - 8 - pw; }
    else { px = (x1 + x2)/2 - pw/2; py = r.yy - 22; }
    px = Math.max(8, Math.min(px, W - 8 - pw));
    pill.setAttribute("x", px); pill.setAttribute("y", py); pill.setAttribute("width", pw);
    circ.setAttribute("cx", px + 10); circ.setAttribute("cy", py + 9);
    ct.setAttribute("x", px + 10); ct.setAttribute("y", py + 13);
    t.setAttribute("x", px + 22); t.setAttribute("y", py + 13);
    if (r.iss.length) S("circle", {class:"idot sev-" + maxSev(r.iss), cx:px + pw - 10, cy:py + 9, r:4.5}, g);
    g.addEventListener("click", () => setStep(r.no));
  });
  P.forEach(p => {
    const g = S("g", {class:"participant" + (p.zone && ZONE[p.zone] ? " zc-" + zoneKind(p.zone) : "")}, gH);
    S("rect", {x:X[p.id] - 70, y:12, width:140, height:46, rx:7}, g);
    // a title with no subtitle sits at the vertical middle of its 46px box; with one, the pair is stacked (title 31, subtitle 46)
    const t = S("text", {x:X[p.id], y:p.sub ? 31 : 39, class:"pt", "text-anchor":"middle"}, g); t.textContent = p.label;
    const s = S("text", {x:X[p.id], y:46, class:"ps", "text-anchor":"middle"}, g); s.textContent = p.sub || "";
  });
  seq._rows = rows.filter(r => r.type === "msg");
}
function setStep(no){
  const seq = SEQ[seqState.id]; if (!seq) return;
  const msgs = seq._rows; if (!msgs || !msgs.length){ $("stepbox").innerHTML = '<p class="muted">This sequence has no messages.</p>'; return; }
  no = Math.max(1, Math.min(msgs.length, no));
  seqState.cur[seq.id] = no;
  seqSvg.querySelectorAll(".msg.cur,.rowbg.cur").forEach(x => x.classList.remove("cur"));
  seqSvg.querySelectorAll('[data-no="' + no + '"]').forEach(x => x.classList.add("cur"));
  // the current step's label is brought into the canvas (BUG-72): its row may be below or beside a zoomed, scrolled view
  revealEls(seqSvg, [seqSvg.querySelector('.msg.cur .pill')]);
  const r = msgs[no - 1], k = relOf(r.k);
  const P = seq.participants || [];
  const from = P.find(p => p.id === r.m[0]), to = P.find(p => p.id === r.m[1]);
  const box = $("stepbox");
  box.className = "stepbox t-" + k;
  const refs = (r.r || []).map(refChip).join("") + r.iss.map(issueLink).join("");
  box.innerHTML =
    '<div class="sl"><span class="sn">Step ' + no + ' of ' + msgs.length + '</span><span class="sm">' + esc(r.t) + '</span></div>' +
    '<p class="muted">' + esc(from.label) + (from === to ? " (internal)" : " → " + esc(to.label)) + ' · ' + esc(REL[k].label) + (r.ret ? " · response" : "") + '</p>' +
    (r.d ? '<p>' + codeify(r.d) + '</p>' : '') +
    (refs ? '<div class="refs">' + refs + '</div>' : '');
  wireIssueLinks(box);
  $("seqprev").disabled = no <= 1;
  $("seqnext").disabled = no >= msgs.length;
}
// The message number of a step index (a fragment or note maps to the next message).
function stepNo(seq, idx){
  const msgs = seq._rows || [];
  const r = msgs.find(m => m.idx >= idx);
  return r ? r.no : msgs.length;
}
function setSeq(id){
  const seq = SEQ[id]; if (!seq) return;
  seqState.id = id;
  document.querySelectorAll("#seqtabs .tab").forEach(b => b.setAttribute("aria-selected", b.dataset.seq === id ? "true" : "false"));
  $("seqsum").textContent = seq.summary || "";
  renderSeq(seq);
  setStep(seqState.cur[id] || 1);
  flowSync();
}
$("seqtabs").innerHTML = SEQS.map(s => '<button class="tab" role="tab" data-seq="' + esc(s.id) + '" aria-selected="false">' + esc(s.title) + '</button>').join("");
document.querySelectorAll("#seqtabs .tab").forEach(b => b.addEventListener("click", () => setSeq(b.dataset.seq)));
$("seqprev").addEventListener("click", () => setStep((seqState.cur[seqState.id] || 1) - 1));
$("seqnext").addEventListener("click", () => setStep((seqState.cur[seqState.id] || 1) + 1));
seqSvg.addEventListener("keydown", ev => {
  if (ev.key === "ArrowRight" || ev.key === "ArrowDown"){ ev.preventDefault(); setStep((seqState.cur[seqState.id] || 1) + 1); }
  if (ev.key === "ArrowLeft" || ev.key === "ArrowUp"){ ev.preventDefault(); setStep((seqState.cur[seqState.id] || 1) - 1); }
});
if (!SEQS.length){
  $("stepbox").innerHTML = '<p class="muted">The model has no sequences.</p>';
  $("seqprev").disabled = true; $("seqnext").disabled = true;
}
DRAW.sequences = () => { if (seqState.id) setSeq(seqState.id); };

/* ───────── flow player: play the selected sequence on the architecture graph ───────── */
// The controls and the bar are built here when needed; the static page carries none of it. Marks are classes on the
// graph's own nodes and edges (flow-hot, flow-dim), so a redraw of the view starts clean and the player re-applies them.
const flow = {frames:null, i:0, timer:null, bar:null, seqId:null};
const playBtn = document.createElement("button");
playBtn.className = "btn"; playBtn.id = "seqplay"; playBtn.hidden = true;
playBtn.textContent = "Play on graph";
playBtn.setAttribute("aria-label", "Play this sequence on the architecture graph");
$("seqnext").parentNode.appendChild(playBtn);
function flowStopTimer(){ if (flow.timer !== null){ clearInterval(flow.timer); flow.timer = null; } }
function flowSvg(){ return $("arch"); }
function flowClear(){
  const svg = flowSvg(); svg.classList.remove("flowing");
  svg.querySelectorAll(".flow-hot").forEach(x => x.classList.remove("flow-hot"));
  edgeVisibility(svg);
}
// keep: after the reader opened or closed a group by hand, the marks are put back on what is drawn, no group is opened for them
function flowApply(keep){
  if (!flow.frames) return;
  const svg = flowSvg(), f = flow.frames[flow.i], k = flowMarks(MODEL, f);
  // a frame node inside a closed group opens that group (BUG-61-v3w); a node in another closed group is lit by its group's box
  if (!keep) GP.reveal(k.hotNodes);
  flowClear();
  svg.classList.add("flowing");
  k.hotNodes.forEach(id => { const n = GP.shownEl(id); if (n) n.classList.add("flow-hot"); });
  svg.querySelectorAll(".edge").forEach(e => {
    const lot = e.__agg && !e.__members.length ? e.__agg.ids : [e.dataset.id]; // a grouped view's line carries its relations
    if (!lot.some(id => k.hotEdges.indexOf(id) >= 0)) return;
    e.classList.add("flow-hot");
    svg.querySelectorAll('.elabel[data-i="' + e.dataset.i + '"]').forEach(l => l.classList.add("flow-hot"));
  });
  edgeVisibility(svg); // a lit member of a folded aggregate is drawn while it is lit
  // the frame's components are brought into the canvas when one is out of view; not after a group was toggled by hand (keep)
  if (!keep) GP.revealNodes(k.hotNodes, true);
  const box = flow.bar.querySelector(".stepbox");
  box.className = "stepbox t-" + relOf(f.kind);
  box.innerHTML = flowStepHtml(f, flow.i, flow.frames.length);
  flow.bar.querySelector('[data-act="prev"]').disabled = flow.i <= 0;
  flow.bar.querySelector('[data-act="next"]').disabled = flow.i >= flow.frames.length - 1;
  const play = flow.bar.querySelector('[data-act="play"]');
  play.textContent = flow.timer !== null ? "Pause" : (flow.i >= flow.frames.length - 1 ? "Replay" : "Play");
}
function flowGo(action){
  if (!flow.frames) return;
  flow.i = flowMove(flow.i, flow.frames.length, action);
  flowApply();
}
function flowTogglePlay(){
  if (!flow.frames) return;
  if (flow.timer !== null){ flowStopTimer(); flowApply(); return; }
  if (flow.i >= flow.frames.length - 1) flow.i = 0;
  flow.timer = setInterval(() => {
    const t = flowTick(flow.i, flow.frames.length);
    flow.i = t.i;
    if (t.done) flowStopTimer();
    flowApply();
  }, FLOW_TICK_MS);
  flowApply();
}
function flowBar(){
  if (flow.bar) return flow.bar;
  const bar = document.createElement("div");
  bar.className = "flowbar"; bar.setAttribute("role", "group"); bar.setAttribute("aria-label", "Flow player");
  bar.innerHTML = '<div class="flowctl"><button class="btn" data-act="prev" aria-label="Previous step">&larr; Prev</button>' +
    '<button class="btn" data-act="play">Play</button><button class="btn" data-act="next" aria-label="Next step">Next &rarr;</button>' +
    '<button class="btn" data-act="exit">Back to the sequence</button><span class="flowname muted"></span></div>' +
    '<div class="stepbox" aria-live="polite"></div>';
  bar.addEventListener("click", ev => {
    const b = ev.target.closest("button[data-act]"); if (!b) return;
    if (b.dataset.act === "play") flowTogglePlay(); else if (b.dataset.act === "exit") flowExit(true); else flowGo(b.dataset.act);
  });
  const anchorEl = $("pathbar") || $("arch").closest(".panel").firstChild;
  anchorEl.parentNode.insertBefore(bar, anchorEl.nextSibling);
  flow.bar = bar;
  return bar;
}
function flowEnter(){
  const seq = SEQ[seqState.id]; if (!seq) return;
  const frames = flowFrames(MODEL, seq); if (!frames) return;
  flowStopTimer();
  flow.frames = frames; flow.seqId = seq.id;
  flow.i = Math.min(frames.length - 1, Math.max(0, (seqState.cur[seq.id] || 1) - 1));
  const bar = flowBar(); bar.hidden = false;
  bar.querySelector(".flowname").textContent = seq.title;
  const ids = []; frames.forEach(f => f.nodes.forEach(id => { if (ids.indexOf(id) < 0) ids.push(id); }));
  const view = GP.bestView(ids);
  if (view.id !== GP.st.view) GP.setView(view.id);
  showTab("graph");
  flowApply();
  bar.querySelector('[data-act="play"]').focus();
}
function flowExit(toSequence){
  if (!flow.frames) return;
  flowStopTimer();
  const at = flow.i + 1, id = flow.seqId;
  flowClear();
  if (flow.bar) flow.bar.hidden = true;
  flow.frames = null;
  if (toSequence){ showTab("sequences"); if (seqState.id === id) setStep(at); }
}
function flowSync(){
  const frames = SEQ[seqState.id] ? flowFrames(MODEL, SEQ[seqState.id]) : null;
  playBtn.hidden = !frames;
  if (flow.frames && (!frames || seqState.id !== flow.seqId)) flowExit(false);
}
playBtn.addEventListener("click", flowEnter);
// A redraw of the architecture pane (another view tab) drops the marks: put them back.
$("arch-tabs").addEventListener("click", () => { if (flow.frames) flowApply(); });
document.addEventListener("keydown", ev => {
  if (!flow.frames || ev.defaultPrevented || ev.altKey || ev.ctrlKey || ev.metaKey || curTab !== "graph") return;
  const tag = ev.target && ev.target.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
  if (ev.key === "Escape"){ ev.preventDefault(); flowExit(true); return; }
  const action = flowKeyAction(ev.key);
  if (action){ ev.preventDefault(); flowGo(action); }
});
flowSync();

/* ───────── issues (internal and shared builds only) ───────── */
const findingsEl = $("findings");
function anchorText(a){
  if (!a) return "";
  if (a.node !== undefined) return NODE[a.node] ? NODE[a.node].title : a.node;
  if (a.edge !== undefined){ const e = EDGES.find(x => x.id === a.edge); return e && NODE[e.from] && NODE[e.to] ? NODE[e.from].title + " → " + NODE[e.to].title : a.edge; }
  if (a.entity !== undefined) return a.entity;
  if (a.step !== undefined){ const cut = a.step.lastIndexOf(":"), s = SEQ[a.step.slice(0, cut)]; return s ? s.title + ", step" : a.step; }
  return "";
}
function renderIssues(){
  if (!findingsEl) return;
  const list = ISSUES.map(i => i.id).sort(bySev).map(id => ISS[id]);
  findingsEl.innerHTML = list.length ? list.map(x =>
    '<article class="finding sev-' + esc(x.sev) + '" id="issue-' + esc(x.id) + '" data-sev="' + esc(x.sev) + '">' +
      '<div class="fh"><span class="sev sev-' + esc(x.sev) + '">' + esc(SEVN[x.sev] || x.sev) + '</span><span class="iid">' + esc(x.id) + '</span><h3>' + esc(x.title) + '</h3>' +
      '<span class="area">' + esc(x.category) + '</span>' + (x.track ? '<span class="track">' + esc(x.track) + '</span>' : '') +
      (anchorText(x.anchor) ? '<button class="btn showon" data-id="' + esc(x.id) + '">Show: ' + esc(anchorText(x.anchor)) + '</button>' : '') + '</div>' +
      '<dl><dt>Summary</dt><dd>' + codeify(x.summary || "") + '</dd><dt>Impact</dt><dd>' + codeify(x.impact || "") + '</dd></dl>' +
      '<dl><dt>Fix</dt><dd>' + codeify(x.fix || "") + '</dd>' +
        ((x.evidence && x.evidence.length) ? '<dt>Evidence</dt><dd class="refs">' + x.evidence.map(e => evidenceChip(e.path, e.lines)).join("") + '</dd>' : '') + '</dl>' +
      (x.detail ? '<dl class="full"><dt>Detail</dt><dd>' + codeify(x.detail) + '</dd></dl>' : '') +
    '</article>').join("") : '<p class="empty">No issues recorded.</p>';
  const counts = {high:0, med:0, low:0}; ISSUES.forEach(x => { if (counts[x.sev] !== undefined) counts[x.sev]++; });
  $("tally").innerHTML = ["high","med","low"].map(s => '<span class="sev-' + s + '"><b>' + counts[s] + '</b>' + SEVN[s] + '</span>').join("");
  document.querySelectorAll("#sevtabs .tab").forEach(b => b.addEventListener("click", () => {
    const s = b.dataset.sev;
    document.querySelectorAll("#sevtabs .tab").forEach(x => x.setAttribute("aria-selected", x === b ? "true" : "false"));
    findingsEl.querySelectorAll(".finding").forEach(f => { f.hidden = !(s === "all" || f.dataset.sev === s); });
  }));
  findingsEl.querySelectorAll(".showon").forEach(b => b.addEventListener("click", () => showAnchor(ISS[b.dataset.id])));
}
DRAW.issues = renderIssues;
// Bring an issue's anchor into view: its component on the first view that holds it, flagged and selected;
// its entity in the ER tab; or its sequence step.
function showAnchor(x){
  const a = x && x.anchor; if (!a) return;
  if (a.step !== undefined){
    const cut = a.step.lastIndexOf(":"), seq = SEQ[a.step.slice(0, cut)]; if (!seq) return;
    showTab("sequences");
    setSeq(seq.id); setStep(stepNo(seq, Number(a.step.slice(cut + 1))));
    $("sequences").scrollIntoView(); return;
  }
  if (a.entity !== undefined && ENTITY[a.entity] && tabAvailable("er")){ goEntity(a.entity); $("er").scrollIntoView(); return; }
  let ids = [];
  if (a.node !== undefined) ids = [a.node];
  else if (a.entity !== undefined && ENTITY_STORE[a.entity]) ids = [ENTITY_STORE[a.entity]];
  else if (a.edge !== undefined){ const e = EDGES.find(y => y.id === a.edge); if (e) ids = [e.from, e.to]; }
  if (!ids.length) return;
  const v = GP.bestView(ids);
  showTab("graph");
  GP.setView(v.id);
  GP.st.flag = ids.slice(); GP.st.sel[v.id] = ids[0]; GP.st.subject = null;
  if (!GP.reveal(ids)) GP.draw();
  GP.revealNodes(ids);
  $("architecture").scrollIntoView();
}
function gotoIssue(id){
  if (!findingsEl) return;
  showTab("issues");
  document.querySelectorAll("#sevtabs .tab").forEach(x => x.setAttribute("aria-selected", x.dataset.sev === "all" ? "true" : "false"));
  findingsEl.querySelectorAll(".finding").forEach(f => { f.hidden = false; });
  const el = $("issue-" + id); if (!el) return;
  el.scrollIntoView({block:"start"});
  el.classList.add("ping"); setTimeout(() => el.classList.remove("ping"), 1600);
}
const issueSwitch = $("issues-switch");
if (issueSwitch) issueSwitch.addEventListener("change", () => {
  document.body.classList.toggle("issues-off", !issueSwitch.checked);
  // the Issues tab and panel are hidden while the switch is off; do not leave the user on a blank page
  if (!issueSwitch.checked && curTab === "issues") showTab("graph");
});

/* ───────── search ───────── */
(function(){
  const input = $("q"), box = $("qres");
  let hits = [], cur = -1;
  const KIND = {node:"Component", edge:"Relation", entity:"Entity", sequence:"Sequence", file:"File"};
  function close(){ box.hidden = true; cur = -1; input.setAttribute("aria-expanded", "false"); }
  function mark(){ box.querySelectorAll("li").forEach((li, i) => li.classList.toggle("cur", i === cur)); }
  function open(h){
    close(); input.value = "";
    if (h.kind === "node") goNode(h.id);
    else if (h.kind === "edge") goEdge(h.id);
    else if (h.kind === "entity") goEntity(h.id);
    else if (h.kind === "sequence"){ showTab("sequences"); setSeq(h.id); $("sequences").scrollIntoView(); }
    // a file hit opens its row in the Explorer (selected, its folders opened) and the graph beside it
    else if (h.kind === "file" && XP){ XP.selectPath(h.id); $("architecture").scrollIntoView(); }
  }
  function run(){
    hits = searchModel(MODEL, input.value, 12, XP ? XP.files() : undefined); cur = hits.length ? 0 : -1;
    if (!input.value.trim()){ close(); return; }
    box.innerHTML = hits.length ? hits.map((h, i) => '<li role="option" data-i="' + i + '"><span class="rk">' + esc(KIND[h.kind]) + '</span><span class="rt">' + esc(h.title) + '</span>' + (h.detail ? '<span class="rd">' + esc(h.detail) + '</span>' : '') + '</li>').join("") : '<li class="none">Nothing matches.</li>';
    box.hidden = false; input.setAttribute("aria-expanded", "true"); mark();
    box.querySelectorAll("li[data-i]").forEach(li => li.addEventListener("mousedown", ev => { ev.preventDefault(); open(hits[Number(li.dataset.i)]); }));
  }
  input.addEventListener("input", run);
  input.addEventListener("focus", () => { if (input.value.trim()) run(); });
  input.addEventListener("blur", () => setTimeout(close, 120));
  input.addEventListener("keydown", ev => {
    if (ev.key === "ArrowDown" && hits.length){ ev.preventDefault(); cur = (cur + 1) % hits.length; mark(); }
    else if (ev.key === "ArrowUp" && hits.length){ ev.preventDefault(); cur = (cur - 1 + hits.length) % hits.length; mark(); }
    else if (ev.key === "Enter" && hits[cur]){ ev.preventDefault(); open(hits[cur]); }
    else if (ev.key === "Escape"){ input.value = ""; close(); }
  });
})();

/* ───────── Explorer: the docked file tree (P20.5) ───────── */
// The column is static in template.html (hidden); this fills it. The tree is the file index's (#archmap-files) when the map has
// one, else the one derived from the model's globs and evidence (treeFromModel); a map with neither keeps the column hidden and
// the figure takes the panel. Rows are drawn from visibleRows (the children of open folders only, so a folder's rows are drawn
// when it is opened), the keys go through treeKey, and one row holds the roving tab stop. It opens unfolded from 900px up and
// folded to its rail below, where it stacks above the figure (viewer.css).
const XFILES = readJson("archmap-files");
const XIDX = ownerIndex(NODES, META.coverage);
const xroot = XFILES ? treeFromIndex(XFILES) : treeFromModel(MODEL);
// the keys of every folder or group above `depth` (0: none), for the level buttons
function xOpenTo(tree, depth){
  const out = [];
  (function walk(n, d){ (n.children || []).forEach(c => { if ((c.type === "dir" || c.type === "group") && d < depth){ out.push(c.key); walk(c, d + 1); } }); })(tree, 0);
  return out;
}
const xCount = n => (n < 1000 ? String(n) : (Math.round(n / 100) / 10).toFixed(1).replace(/\.0$/, "") + "k");
const XICON = {
  chev:'<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg>',
  dir:'<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 3.8c0-.4.3-.8.8-.8h3.6l1.5 1.6h6.3c.4 0 .8.3.8.8v7.8c0 .4-.3.8-.8.8H2.3c-.4 0-.8-.3-.8-.8z"/></svg>',
  dirOpen:'<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 12.6V3.8c0-.4.3-.8.8-.8h3.6l1.5 1.6h5.3c.4 0 .8.3.8.8V7"/><path d="M1.6 12.6 3.4 7.6c.1-.3.4-.5.7-.5h10.3c.5 0 .8.5.7.9l-1.7 4.6c-.1.3-.4.5-.7.5H2.3"/></svg>',
  file:'<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.2c0-.4.3-.7.7-.7h5.3L12.5 4.6v9.2c0 .4-.3.7-.7.7H4.2c-.4 0-.7-.3-.7-.7z"/><path d="M9.3 1.6v3.2h3.1"/></svg>',
  skipped:'<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 3.8c0-.4.3-.8.8-.8h3.6l1.5 1.6h6.3c.4 0 .8.3.8.8v7.8c0 .4-.3.8-.8.8H2.3c-.4 0-.8-.3-.8-.8z" stroke-dasharray="2 1.6"/><path d="M5.5 11.5 10.5 6.5"/></svg>',
  collapsed:'<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5h11v8.5h-11zM1.5 2.5h13v2h-13z"/><path d="M6.5 7.5h3"/></svg>',
  zone:'<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2.5"/></svg>',
  component:'<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="9" rx="1.5"/><path d="M2.5 6.5h11"/></svg>',
  sequence:'<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="4" r="1.6"/><circle cx="12.5" cy="12" r="1.6"/><path d="M5.1 4h4.4c1.6 0 2.5.9 2.5 2.4s-.9 2.4-2.5 2.4h-3c-1.6 0-2.5.9-2.5 2.4 0 .6.2.8.6.8h5.3"/></svg>',
  more:'<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="8" r=".9"/><circle cx="8" cy="8" r=".9"/><circle cx="12" cy="8" r=".9"/></svg>',
};
const XCOV = {read:"Read by an explorer", mapped:"Owned by a component, not read", unmapped:"Not mapped"};
(function explorer(){
  if (!xroot || !xroot.children.length) return;
  const ex = $("explorer"), xtreeEl = $("xtree"), xbody = $("xbody"), rail = $("xrail"), xfilter = $("xfilter"), xnote = $("xnote");
  if (!ex || !xtreeEl || !xbody || !rail) return;
  const panel = ex.parentNode;
  rollups(xroot, XIDX, MODEL);
  let xlens = "folder", xview = xroot, xs;
  xs = explorerState(xview, { open: [], owners: XIDX });
  const derived = !!xroot.derived;
  const xmeta = $("xmeta");
  if (xmeta){
    xmeta.textContent = xCount(xroot.files) + " files" + (derived ? " · model" : XFILES.commit ? " · " + String(XFILES.commit).slice(0, 7) : "");
    xmeta.setAttribute("title", derived ? "No file index: the files and folders the model names" : xroot.files + " files in the index at commit " + String(XFILES.commit || ""));
  }
  const ownerTitle = id => (id && NODE[id] ? NODE[id].title || id : id || "");

  /* ── P20.6: the Explorer linked to the graph ── */
  const xLeaves = [];
  everyNodeOf(xroot, n => { if (n.type === "file") xLeaves.push(n); });
  const xPaths = xLeaves.map(n => n.path);
  const xOwned = new Map();
  xLeaves.forEach(n => { const o = XIDX.ownerOf(n.path); if (o !== null) xOwned.set(o, (xOwned.get(o) || 0) + 1); });
  let xClaims = null;
  const claimsOf = path => { if (!xClaims) xClaims = claimsByFile(MODEL); return xClaims.get(path) || []; };
  // the components owning the files under a row (the row itself for a file), sorted; memoised per tree node
  const xOwnersMemo = new WeakMap();
  function ownersUnder(n){
    if (!n || typeof n !== "object") return [];
    let s = xOwnersMemo.get(n);
    if (!s){
      const set = new Set();
      everyNodeOf(n, c => { if (c.type === "file"){ const o = XIDX.ownerOf(c.path); if (o !== null) set.add(String(o)); } });
      s = Array.from(set).sort(cmpU);
      xOwnersMemo.set(n, s);
    }
    return s;
  }
  const plural = (k, one, many) => k + " " + (k === 1 ? one : (many || one + "s"));
  const xBytes = b => (b < 1024 ? b + " B" : b < 1048576 ? (Math.round(b / 102.4) / 10) + " KB" : (Math.round(b / 104857.6) / 10) + " MB");
  // a path as a heading: the folders muted, the last segment strong
  const pathHtml = p => { const i = String(p).lastIndexOf("/"); return (i >= 0 ? '<span class="xdir">' + esc(p.slice(0, i + 1)) + '</span>' : '') + '<span class="xbase">' + esc(p.slice(i + 1)) + '</span>'; };
  const covHtml = st => '<span class="xdcov" data-cov="' + esc(st) + '"><i class="xcov cov-' + esc(st) + '"></i>' + esc(XCOV[st] || st) + '</span>';
  const nodeLink = id => (NODE[id] ? '<button type="button" class="lnk" data-node="' + esc(id) + '">' + esc(ownerTitle(id)) + '</button>' : '<code>' + esc(id) + '</code>');
  const zoneChip = id => (NODE[id] ? '<span class="zchip zc-' + zoneKind(NODE[id].zone) + '">' + esc((ZONE[NODE[id].zone] && ZONE[NODE[id].zone].label) || NODE[id].zone || "") + '</span>' : '');
  const CLAIM_KIND = {node:"Component", edge:"Relation", entity:"Entity", field:"Field", access:"Data access", step:"Flow step"};
  function claimTarget(c){
    const id = c.id;
    if (c.kind === "node") return nodeLink(id);
    if (c.kind === "edge"){ const e = EDGES.find(x => x.id === id); return e ? '<button type="button" class="lnk" data-edge="' + esc(id) + '">' + esc(ownerTitle(e.from) + " → " + ownerTitle(e.to)) + '</button>' : '<code>' + esc(id) + '</code>'; }
    if (c.kind === "entity" || c.kind === "field"){
      const ent = c.kind === "entity" ? id : id.slice(0, id.lastIndexOf(".")), name = (ENTITY[ent] && ENTITY[ent].name) || ent;
      const label = c.kind === "field" ? name + "." + id.slice(id.lastIndexOf(".") + 1) : name;
      return ENTITY[ent] && tabAvailable("er") ? '<button type="button" class="lnk" data-entity="' + esc(ent) + '">' + esc(label) + '</button>' : '<code>' + esc(label) + '</code>';
    }
    if (c.kind === "access"){ const k = id.indexOf(">"), node = id.slice(0, k), ent = id.slice(k + 1); return nodeLink(node) + ' <span class="muted">on ' + esc((ENTITY[ent] && ENTITY[ent].name) || ent) + '</span>'; }
    const k = id.lastIndexOf("#"), seq = SEQ[id.slice(0, k)];
    return seq ? '<button type="button" class="lnk" data-step="' + esc(id) + '">' + esc((seq.title || seq.id) + ", step " + id.slice(k + 1)) + '</button>' : '<code>' + esc(id) + '</code>';
  }
  // the links of a detail: a component, a relation, an entity, a flow step or a sequence; a relation count pins its relations
  function wireDetail(el, n){
    el.querySelectorAll("button[data-node]").forEach(b => b.addEventListener("click", () => goNode(b.dataset.node)));
    el.querySelectorAll("button[data-edge]").forEach(b => b.addEventListener("click", () => goEdge(b.dataset.edge)));
    el.querySelectorAll("button[data-entity]").forEach(b => b.addEventListener("click", () => goEntity(b.dataset.entity)));
    el.querySelectorAll("button[data-step]").forEach(b => b.addEventListener("click", () => {
      const id = b.dataset.step, k = id.lastIndexOf("#"), seq = SEQ[id.slice(0, k)]; if (!seq) return;
      showTab("sequences"); setSeq(seq.id); setStep(stepNo(seq, Number(id.slice(k + 1)) - 1)); $("sequences").scrollIntoView();
    }));
    el.querySelectorAll("button[data-edges]").forEach(b => b.addEventListener("click", () => {
      const ids = b.dataset.edges.split(" "), nodes = new Set();
      EDGES.forEach(e => { if (ids.indexOf(e.id) >= 0){ nodes.add(e.from); nodes.add(e.to); } });
      pinInGraph(Array.from(nodes), ids, b.getAttribute("data-label") || "", true);
    }));
  }
  function fileDetail(el, n){
    const path = n.path, o = XIDX.ownerOf(path), cov = XIDX.coverageState(path), claims = claimsOf(path);
    const flows = [], steps = {};
    claims.forEach(c => { if (c.kind !== "step") return; const k = c.id.lastIndexOf("#"), sid = c.id.slice(0, k); if (!steps[sid]){ steps[sid] = []; flows.push(sid); } if (steps[sid].indexOf(c.id.slice(k + 1)) < 0) steps[sid].push(c.id.slice(k + 1)); });
    const size = [];
    if (typeof n.lines === "number") size.push(plural(n.lines, "line"));
    if (n.bytes) size.push(xBytes(n.bytes));
    el.innerHTML = '<div class="xdetail" data-kind="file" data-path="' + esc(path) + '">' +
      '<div class="d-head"><span class="xdkind">File</span><h3 class="xdpath">' + pathHtml(path) + '</h3></div>' +
      '<p class="xdfacts">' + [covHtml(cov)].concat(size.map(s => '<span>' + esc(s) + '</span>')).join(" ") + '</p>' +
      '<div class="d-cols">' +
        '<div><h4>Owner</h4>' + (o !== null ? '<p class="xdown">' + zoneChip(o) + nodeLink(o) + '</p>' : '<p class="muted">No component owns this file.</p>') + '</div>' +
        '<div><h4>Flows through it</h4>' + (flows.length ? '<ul class="fflows">' + flows.map(sid => '<li><button type="button" class="lnk" data-step="' + esc(sid + "#" + steps[sid][0]) + '">' + esc((SEQ[sid] && SEQ[sid].title) || sid) + '</button> <span class="muted">' + plural(steps[sid].length, "step") + ' ' + esc(steps[sid].join(", ")) + '</span></li>').join("") + '</ul>' : '<p class="muted">No flow cites this file.</p>') + '</div>' +
      '</div>' +
      '<div class="xdclaims"><h4>Claims citing it <span class="muted">' + claims.length + '</span></h4>' + (claims.length ? '<ul class="fclaims">' + claims.map(c =>
        '<li><span class="xck">' + esc(CLAIM_KIND[c.kind] || c.kind) + '</span><span class="xct">' + claimTarget(c) + '</span><span class="refs">' + evidenceChip(path, c.lines) + '</span></li>').join("") + '</ul>' : '<p class="muted">No claim of the map cites this file.</p>') + '</div>' +
    '</div>';
    wireDetail(el, n);
  }
  const GROUP_KIND = {zone:"Zone", component:"Component", sequence:"Flow", unmapped:"Unmapped files", noflow:"Files in no flow"};
  function folderDetail(el, n){
    const isDir = n.type === "dir", where = isDir ? n.path : n.name;
    const links = folderLinks(MODEL, XIDX, n);
    const per = new Map();
    everyNodeOf(n, c => { if (c.type === "file"){ const o = XIDX.ownerOf(c.path); if (o !== null) per.set(String(o), (per.get(String(o)) || 0) + 1); } });
    const listed = n.listed !== undefined ? n.listed : per.size, read = n.read || 0, owned = Math.max(0, (n.mapped || 0) - read), none = Math.max(0, listed - read - owned);
    const facts = [plural(n.files || 0, "file")];
    if (n.lines) facts.push(plural(n.lines, "line"));
    if (n.unlisted) facts.push(n.unlisted + " not listed");
    const relRows = (list, dir) => list.map(r => {
      const k = relOf(r.type), label = plural(r.count, REL[k].label.toLowerCase() + " relation") + (dir === "out" ? " from " + where + " to " : " to " + where + " from ") + ownerTitle(r.id);
      return '<li class="t-' + k + '" data-id="' + esc(r.id) + '" data-type="' + esc(r.type) + '" data-count="' + r.count + '"><i></i><span>' + nodeLink(r.id) +
        ' <span class="muted">· ' + esc(REL[k].label) + (r.confidence !== "verified" ? ', ' + esc(r.confidence) : '') + '</span> ' +
        '<button type="button" class="lnk xlc" data-edges="' + esc(r.ids.join(" ")) + '" data-label="' + esc(label) + '" title="Show ' + esc(label) + ' on the graph">' + plural(r.count, "relation") + '</button></span></li>';
    }).join("");
    el.innerHTML = '<div class="xdetail" data-kind="' + (isDir ? "folder" : "group") + '" data-path="' + esc(isDir ? n.path : n.key) + '">' +
      '<div class="d-head"><span class="xdkind">' + esc(isDir ? "Folder" : GROUP_KIND[n.kind] || "Group") + '</span><h3 class="xdpath">' + (isDir ? pathHtml(n.path) : '<span class="xbase">' + esc(n.name) + '</span>') + '</h3></div>' +
      '<p class="xdfacts">' + facts.map(s => '<span>' + esc(s) + '</span>').join(" ") +
        (listed ? ' <span class="xdbar" title="' + read + ' read, ' + owned + ' owned only, ' + none + ' not mapped"><span class="xbar"><b class="cov-read" style="width:' + Math.round(100 * read / listed) + '%"></b><b class="cov-mapped" style="width:' + Math.round(100 * owned / listed) + '%"></b></span>' +
          esc(read + " read · " + owned + " owned only · " + none + " not mapped") + '</span>' : '') + '</p>' +
      '<div class="d-cols">' +
        '<div><h4>Components inside <span class="muted">' + links.inside.length + '</span></h4>' + (links.inside.length ? '<ul class="xdin" data-links="inside">' + links.inside.map(id =>
          '<li data-id="' + esc(id) + '" data-count="' + (per.get(id) || 0) + '">' + nodeLink(id) + ' <span class="muted">' + plural(per.get(id) || 0, "file") + '</span></li>').join("") + '</ul>' : '<p class="muted">No component owns a file here.</p>') +
          (links.internal ? '<p class="muted">' + plural(links.internal, "relation") + ' between them.</p>' : '') + '</div>' +
        '<div><h4>Depends on <span class="muted">' + links.dependsOn.length + '</span></h4>' + (links.dependsOn.length ? '<ul class="conn" data-links="dependsOn">' + relRows(links.dependsOn, "out") + '</ul>' : '<p class="muted">Nothing outside it.</p>') + '</div>' +
        '<div><h4>Used by <span class="muted">' + links.usedBy.length + '</span></h4>' + (links.usedBy.length ? '<ul class="conn" data-links="usedBy">' + relRows(links.usedBy, "in") + '</ul>' : '<p class="muted">Nothing outside it.</p>') + '</div>' +
      '</div></div>';
    wireDetail(el, n);
  }
  function summaryDetail(el, n){
    el.innerHTML = '<div class="xdetail" data-kind="summary" data-path="' + esc(n.path) + '">' +
      '<div class="d-head"><span class="xdkind">' + (n.type === "skipped" ? "Skipped folder" : "Collapsed folder") + '</span><h3 class="xdpath">' + pathHtml(n.path) + '</h3></div>' +
      '<p class="xdfacts"><span>' + esc(plural(n.files || 0, "file")) + '</span>' + (n.lines ? ' <span>' + esc(plural(n.lines, "line")) + '</span>' : '') + '</p>' +
      '<p class="muted">' + esc(n.type === "skipped" ? "Not listed in the file index: " + (n.reason || "skipped") + "." : "Too many files to list one by one; the index keeps their totals.") + '</p></div>';
  }
  // a row selected (click, Enter, a search hit, #file=): its detail below the figure, the components owning its files pinned on the
  // graph and brought into view, the address bar naming it
  function xPick(row){
    if (!row || row.type === "more") return;
    const n = row.node, owners = ownersUnder(n);
    const render = n.type === "file" ? el => fileDetail(el, n) : n.type === "dir" || n.type === "group" ? el => folderDetail(el, n) : el => summaryDetail(el, n);
    const where = n.type === "group" ? n.name : n.path;
    GP.st.subject = render;
    if (owners.length){
      const set = new Set(owners);
      const edges = EDGES.filter(e => set.has(e.from) && set.has(e.to)).map(e => e.id);
      const label = n.type === "file" ? ownerTitle(owners[0]) + " owns " + where : plural(owners.length, "component") + (n.type === "group" ? " in " : " under ") + where;
      pinInGraph(owners, edges, label, true);
    } else { showTab("graph"); setPin(null); }
    GP.setSubject(render);
    if (owners.length) GP.scrollToNodes(owners);
    if (n.type !== "group" && typeof n.path === "string" && n.path){
      try { history.replaceState(null, "", "#file=" + n.path.split("/").map(encodeURIComponent).join("/")); } catch (err) { /* a sandboxed frame may refuse */ }
    }
  }
  // the components a graph hover or focus lights: their file rows get .xhit, the closed folders holding one .xhas; nothing opens
  let xMarked = [];
  function applyMarks(){
    const set = new Set(xMarked);
    xtreeEl.querySelectorAll('[role="treeitem"]').forEach(li => {
      const row = xRowAt.get(li.getAttribute("data-key")), n = row && row.node;
      const hit = !!(set.size && n && n.type === "file" && set.has(String(XIDX.ownerOf(n.path))));
      const has = !!(set.size && row && row.expanded === false && ownersUnder(n).some(id => set.has(id)));
      li.classList.toggle("xhit", hit);
      li.classList.toggle("xhas", has);
    });
  }
  let xRowAt = new Map();
  function rowHtml(r){
    const n = r.node, type = r.type;
    let ind = "";
    for (let i = 1; i < r.level; i++) ind += "<i></i>";
    const open = r.expanded === true;
    const icon = type === "dir" ? (open ? XICON.dirOpen : XICON.dir) : type === "group" ? (XICON[n.kind] || (open ? XICON.dirOpen : XICON.dir)) : (XICON[type] || XICON.file);
    const zc = type === "group" && n.kind === "zone" ? " zc-" + zoneKind(n.id) : type === "group" && n.kind === "component" && NODE[n.id] ? " zc-" + zoneKind(NODE[n.id].zone) : "";
    // the owner sits between the name and the marks and gives way first when the row is short of room
    let meta = "", own = "";
    if (type === "file"){
      const o = XIDX.ownerOf(n.path), st = XIDX.coverageState(n.path);
      if (o !== null && xlens !== "component") own = '<span class="xown" title="Owned by ' + esc(ownerTitle(o)) + '">' + esc(ownerTitle(o)) + '</span>';
      if (n.steps && n.steps.length) meta += '<span class="xcnt" title="Cited by step ' + esc(n.steps.join(", ")) + '">#' + esc(n.steps.join(",")) + '</span>';
      meta += '<span class="xcov cov-' + st + '" title="' + esc(XCOV[st]) + '" aria-label="' + esc(XCOV[st]) + '"></span>';
    } else if (type === "dir" || type === "group"){
      const top = n.topOwners && n.topOwners[0];
      if (top && type === "dir") own = '<span class="xown" title="Most files owned by ' + esc(ownerTitle(top.id)) + '">' + esc(ownerTitle(top.id)) + '</span>';
      meta += '<span class="xcnt" title="' + esc(n.files) + ' files">' + esc(xCount(n.files)) + '</span>';
      // the folder's coverage, in the file dots' two meanings: read by an explorer (green), owned by a component only (accent)
      const listed = n.listed || 0, read = n.read || 0, owned = Math.max(0, (n.mapped || 0) - read);
      const pr = listed ? Math.round(100 * read / listed) : 0, po = listed ? Math.round(100 * (read + owned) / listed) - pr : 0;
      if (listed) meta += '<span class="xbar" title="' + esc(read) + ' read, ' + esc(owned) + ' owned only, of ' + esc(listed) + ' files" aria-label="' + (pr + po) + '% mapped">' +
        '<b class="cov-read" style="width:' + pr + '%"></b><b class="cov-mapped" style="width:' + po + '%"></b></span>';
    } else if (type === "skipped"){
      meta += '<span class="xtag" title="' + esc(n.reason || "skipped") + '">skipped</span><span class="xcnt">' + esc(xCount(n.files)) + '</span>';
    } else if (type === "collapsed"){
      meta += '<span class="xtag" title="Too many files to list">collapsed</span><span class="xcnt">' + esc(xCount(n.files)) + '</span>';
    }
    // the Flow lens numbers a sequence's files in the order its steps first cite them
    // (in the chevron's place, which a file leaves empty)
    const num = type === "file" && n.steps && n.steps.length ? '<span class="xnum" title="File ' + r.posinset + ' of the flow, in step order">' + r.posinset + '</span>' : "";
    return '<span class="xind" aria-hidden="true">' + ind + '</span>' + (num || '<span class="xchev" aria-hidden="true">' + (r.expanded !== undefined ? XICON.chev : "") + '</span>') +
      '<span class="xico' + zc + '">' + icon + '</span><span class="xname">' + esc(r.name) + '</span>' + (own || '<span class="xgap"></span>') + (meta ? '<span class="xmeta-r">' + meta + '</span>' : "");
  }
  function xRender(moveFocus){
    const rows = visibleRows(xs);
    while (xtreeEl.firstChild) xtreeEl.removeChild(xtreeEl.firstChild);
    const stop = rows.some(r => r.key === xs.focus) ? xs.focus : (rows[0] ? rows[0].key : null);
    let focusEl = null;
    xRowAt = new Map(rows.map(r => [r.key, r]));
    rows.forEach(r => {
      const li = document.createElement("li");
      li.className = "xrow x-" + (r.type === "group" ? "group x-" + r.node.kind : r.type);
      li.setAttribute("role", "treeitem");
      li.setAttribute("data-key", r.key);
      li.setAttribute("aria-level", String(r.level));
      li.setAttribute("aria-setsize", String(r.setsize));
      li.setAttribute("aria-posinset", String(r.posinset));
      if (r.expanded !== undefined) li.setAttribute("aria-expanded", r.expanded ? "true" : "false");
      li.setAttribute("aria-selected", r.key === xs.selected ? "true" : "false");
      li.setAttribute("tabindex", r.key === stop ? "0" : "-1");
      if (r.node && r.node.path) li.setAttribute("title", r.node.path);
      li.innerHTML = rowHtml(r);
      xtreeEl.appendChild(li);
      if (r.key === stop) focusEl = li;
    });
    if (xnote){
      // Show files: the note names the component and offers the way back to the whole tree
      if (xs.only) xnote.innerHTML = '<span>' + esc(plural(xs.view.files || 0, "file")) + ' of <b>' + esc(ownerTitle(xs.only)) + '</b></span><button type="button" class="xclear">Show all files</button>';
      else xnote.textContent = !rows.length ? "No file matches “" + xs.query + "”." : derived && !xs.query ? "No file index: these are the files and folders the model names." : "";
    }
    applyMarks();
    if (moveFocus && focusEl) focusEl.focus();
  }
  if (xnote) xnote.addEventListener("click", ev => {
    if (!(ev.target && ev.target.closest && ev.target.closest(".xclear"))) return;
    xs = setFilter(xs, ""); xRender(false);
  });
  // the column shows, unfolded from 900px up and folded to its rail below
  ex.hidden = false;
  panel.classList.add("has-dock");
  function xSetOpen(open){
    xbody.hidden = !open;
    rail.setAttribute("aria-expanded", open ? "true" : "false");
    const label = open ? "Collapse the Explorer" : "Open the Explorer";
    rail.setAttribute("aria-label", label); rail.setAttribute("title", label);
    panel.classList.toggle("dock-collapsed", !open);
  }
  const mq = window.matchMedia ? window.matchMedia("(min-width: 900px)") : null;
  xSetOpen(!mq || mq.matches);
  if (mq){
    const onWidth = () => xSetOpen(mq.matches);
    if (mq.addEventListener) mq.addEventListener("change", onWidth); else if (mq.addListener) mq.addListener(onWidth);
  }
  rail.addEventListener("click", () => xSetOpen(xbody.hidden));
  xRender(false);

  // a click on a row: a folder opens or closes, any row is focused and selected; the show-more row draws the rest
  xtreeEl.addEventListener("click", ev => {
    const li = ev.target && ev.target.closest ? ev.target.closest('[role="treeitem"]') : null;
    if (!li) return;
    const key = li.getAttribute("data-key"), row = visibleRows(xs).find(r => r.key === key);
    if (!row) return;
    if (row.type === "more"){ xs = treeKey(Object.assign({}, xs, {focus:key}), "Enter"); xRender(true); return; }
    const open = new Set(xs.expanded);
    if (row.expanded === true) open.delete(key); else if (row.expanded === false) open.add(key);
    xs = Object.assign({}, xs, {expanded:open, focus:key, selected:key});
    xRender(true);
    xPick(row);
  });
  // a row under the pointer lights the components owning its files on the graph; nothing is selected or pinned
  let xHover = null;
  xtreeEl.addEventListener("mouseover", ev => {
    const li = ev.target && ev.target.closest ? ev.target.closest('[role="treeitem"]') : null;
    if (!li || li === xHover) return;
    xHover = li;
    const row = xRowAt.get(li.getAttribute("data-key"));
    if (row && curTab === "graph") GP.highlight(ownersUnder(row.node));
  });
  xtreeEl.addEventListener("mouseout", ev => {
    const to = ev.relatedTarget && ev.relatedTarget.closest ? ev.relatedTarget.closest('[role="treeitem"]') : null;
    if (!xHover || to === xHover) return;
    xHover = null;
    if (!to) GP.highlight([]);
  });
  // the keys of the tree pattern, through treeKey; a key it handles is not left to the page (scrolling, the flow player)
  const XKEYS = /^(ArrowDown|ArrowUp|ArrowLeft|ArrowRight|Home|End|Enter|\*)$/;
  xtreeEl.addEventListener("keydown", ev => {
    if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
    const k = ev.key, typed = typeof k === "string" && k.length === 1 && k !== " ";
    if (!XKEYS.test(k) && !typed) return;
    const before = xs;
    if (!rowsHave(xs.focus)){ const li = ev.target && ev.target.closest ? ev.target.closest('[role="treeitem"]') : null; if (li) xs = Object.assign({}, xs, {focus:li.getAttribute("data-key")}); }
    xs = treeKey(xs, ev.key);
    if (xs === before && !XKEYS.test(k)) return;
    ev.preventDefault();
    if (ev.stopPropagation) ev.stopPropagation();
    xRender(true);
    // Enter selects: the same as a click
    const at = xRowAt.get(xs.focus);
    if (k === "Enter" && at && at.type !== "more" && xs.selected === at.key) xPick(at);
  });
  function rowsHave(key){ return key !== null && visibleRows(xs).some(r => r.key === key); }
  // Tab into the tree lands on the row holding the stop: it becomes the focus treeKey moves from
  xtreeEl.addEventListener("focusin", ev => {
    const li = ev.target && ev.target.closest ? ev.target.closest('[role="treeitem"]') : null;
    if (li && xs.focus !== li.getAttribute("data-key")) xs = Object.assign({}, xs, {focus:li.getAttribute("data-key")});
  });

  // the toolbar: filter, lens, show toggles and open-to-level
  if (xfilter){
    xfilter.addEventListener("input", () => { xs = setFilter(xs, xfilter.value); xRender(false); });
    xfilter.addEventListener("keydown", ev => {
      if (ev.key === "Escape" && xfilter.value){ ev.preventDefault(); xfilter.value = ""; xs = setFilter(xs, ""); xRender(false); }
      else if (ev.key === "ArrowDown"){ ev.preventDefault(); xRender(true); }
    });
  }
  const pressed = (box, attr, val) => { if (box && box.querySelectorAll) box.querySelectorAll("[" + attr + "]").forEach(b => b.setAttribute("aria-pressed", b.getAttribute(attr) === val ? "true" : "false")); };
  const lensBox = $("xlens");
  if (lensBox) lensBox.addEventListener("click", ev => {
    const b = ev.target && ev.target.closest ? ev.target.closest("[data-lens]") : null;
    if (!b || b.getAttribute("data-lens") === xlens) return;
    xlens = b.getAttribute("data-lens");
    pressed(lensBox, "data-lens", xlens);
    xview = groupTree(xroot, xlens, MODEL, XIDX);
    xs = explorerState(xview, {open:xlens === "folder" ? [] : xOpenTo(xview, 1), owners:XIDX});
    if (xfilter && xfilter.value.trim()) xs = setFilter(xs, xfilter.value);
    xRender(false);
  });
  const showBox = $("xshow");
  if (showBox) showBox.addEventListener("click", ev => {
    const b = ev.target && ev.target.closest ? ev.target.closest("[data-show]") : null;
    if (!b) return;
    const on = b.getAttribute("aria-pressed") !== "true";
    b.setAttribute("aria-pressed", on ? "true" : "false");
    xtreeEl.classList.toggle("no-" + b.getAttribute("data-show"), !on);
  });
  const levelBox = $("xlevels");
  if (levelBox) levelBox.addEventListener("click", ev => {
    const b = ev.target && ev.target.closest ? ev.target.closest("[data-level]") : null;
    if (!b) return;
    xs = Object.assign({}, xs, {expanded:new Set(xOpenTo(xs.view, Number(b.getAttribute("data-level")) - 1))});
    xRender(false);
  });

  // the folder or file at `path` in a tree, with the rows above it: [top, ..., it], or null
  function chainTo(tree, path){
    const out = [];
    (function walk(n){
      for (const c of n.children || []){
        if (c.path === path && (c.type === "file" || c.type === "dir")){ out.push(c); return true; }
        if (canOpen(c) && typeof c.path === "string" && path.indexOf(c.path + "/") === 0){ out.push(c); if (walk(c)) return true; out.pop(); }
      }
      return false;
    })(tree);
    return out.length && out[out.length - 1].path === path ? out : null;
  }
  // open the row of a file or folder path (a search hit, #file=): back to the Folder lens and the whole tree when the row is not
  // in the current one, its folders opened, the row shown, focused and selected. An unknown path changes nothing; returns false.
  function selectPath(path){
    path = String(path || "");
    if (!path || !chainTo(xroot, path)) return false;
    if (xlens !== "folder" || xs.query || xs.only){
      if (xlens !== "folder"){ xlens = "folder"; pressed(lensBox, "data-lens", xlens); xview = xroot; xs = explorerState(xview, {open:[], owners:XIDX}); }
      if (xs.query || xs.only){ if (xfilter) xfilter.value = ""; xs = setFilter(xs, ""); }
    }
    const chain = chainTo(xs.view, path), it = chain[chain.length - 1];
    const open = new Set(xs.expanded);
    chain.slice(0, -1).forEach(c => open.add(c.key));
    xs = Object.assign({}, xs, {expanded:open, focus:it.key, selected:it.key});
    chain.slice(0, -1).forEach(c => { if (!visibleRows(xs).some(r => r.key === it.key)) xs = showAll(xs, c.key); });
    if (xbody.hidden) xSetOpen(true);
    xRender(false);
    const li = Array.prototype.find.call(xtreeEl.querySelectorAll('[role="treeitem"]'), x => x.getAttribute("data-key") === it.key);
    if (li){
      const lr = li.getBoundingClientRect(), tr = xtreeEl.getBoundingClientRect();
      if (lr.top < tr.top || lr.bottom > tr.bottom) xtreeEl.scrollTop += lr.top - tr.top - tr.height / 2;
    }
    xPick(xRowAt.get(it.key));
    return true;
  }
  XP = {
    files:() => xPaths,
    count:id => xOwned.get(id) || 0,
    selectPath:selectPath,
    showFiles(id){
      if (!xOwned.get(id)) return;
      if (xfilter) xfilter.value = "";
      xs = setOwnerFilter(xs.query || xs.only ? setFilter(xs, "") : xs, XIDX, id);
      if (xbody.hidden) xSetOpen(true);
      xRender(false);
    },
    markOwners(ids){ xMarked = ids.slice(); applyMarks(); },
  };
})();
// Escape on the graph tab clears the highlight: a pin (an Explorer selection, a path, a relation), the hover focus and the tree's
// marks. A key a control used first (the flow player, the search box, the tree filter) is left to it.
document.addEventListener("keydown", ev => {
  if (ev.key !== "Escape" || ev.defaultPrevented || curTab !== "graph") return;
  const tag = ev.target && ev.target.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
  if (!$("pinbar").hidden){ $("pf-out").textContent = ""; setPin(null); }
  GP.clearFocus();
});

/* ───────── header, footer, tabs ───────── */
$("title").textContent = META.project || "Architecture";
$("eyebrow").textContent = "Architecture map" + (META.commit ? " · commit " + String(META.commit).slice(0, 7) : "") + (META.generatedAt ? " · " + String(META.generatedAt).slice(0, 10) : "");
$("foot").textContent = "Generated by archmap from the model" + (META.commit ? " at commit " + String(META.commit).slice(0, 12) : "") + ". Evidence references point at that commit.";
// BUG-56: the coverage and sources section sits in the footer, after the generated-by line, and is left out of an old model.
const COVERAGE_HTML = coverageSourcesHtml(META);
if (COVERAGE_HTML){
  const covEl = document.createElement("details"); covEl.id = "coverage"; covEl.className = "cov"; covEl.setAttribute("open", "");
  covEl.innerHTML = COVERAGE_HTML;
  const footWrap = $("foot").parentNode; if (footWrap) footWrap.appendChild(covEl);
}
function hideTab(name){ const b = document.querySelector('#navlist [data-tab="' + name + '"]'); if (b) b.hidden = true; }
if (!ENTITIES.length) hideTab("er");
if (!ACCESS.length) hideTab("crud");
if (!PANES.deployment) hideTab("deployment");
if (!PANES.trust) hideTab("trust");
document.querySelectorAll("#navlist [data-tab]").forEach(b => b.addEventListener("click", () => showTab(b.dataset.tab)));

/* ───────── tab strips (BUG-76) ─────────
   The view tabs and the section nav are each one horizontally scrollable row. The CSS fades the edge that has more tabs behind it
   (data-fade: "r" more to the right, "l" more to the left, "lr" both, absent when nothing overflows); the selected tab is kept in
   view when it changes and when the strip first gets a width (its pane was hidden). The tabs stay buttons, so Tab reaches each. */
function enhanceStrip(el){
  if (!el || typeof el.addEventListener !== "function") return;
  const PAD = 32;
  let wasShown = false;
  function fade(){
    const max = el.scrollWidth - el.clientWidth, x = el.scrollLeft;
    const side = max > 1 ? (x > 1 ? "l" : "") + (x < max - 1 ? "r" : "") : "";
    if (side) el.setAttribute("data-fade", side); else el.removeAttribute("data-fade");
  }
  // bring a tab (the selected one by default) fully into the strip, clear of the fade; the page is not scrolled
  function reveal(t){
    t = t || el.querySelector('[aria-selected="true"]');
    if (!t || !el.clientWidth || t.getClientRects().length === 0) return;
    const a = el.getBoundingClientRect(), b = t.getBoundingClientRect();
    if (b.left < a.left + PAD) el.scrollLeft += b.left - a.left - PAD;
    else if (b.right > a.right - PAD) el.scrollLeft += b.right - a.right + PAD;
  }
  el.addEventListener("scroll", fade, {passive:true});
  // a tab reached with Tab is brought in whole: the browser leaves one that is partly visible where it is, under the fade
  el.addEventListener("focusin", ev => reveal(ev.target));
  if (typeof MutationObserver === "function") new MutationObserver(() => { reveal(); fade(); }).observe(el, {childList:true, subtree:true, attributes:true, attributeFilter:["aria-selected", "hidden"]});
  if (typeof ResizeObserver === "function") new ResizeObserver(() => {
    const shown = el.clientWidth > 0;
    if (shown && !wasShown) reveal();
    wasShown = shown; fade();
  }).observe(el);
  fade();
}
document.querySelectorAll(".tabs, nav.sections ul").forEach(enhanceStrip);

/* ───────── boot ───────── */
function hashText(){ try { return decodeURIComponent((location.hash || "").slice(1)); } catch (err) { return ""; } }
// The sticky section nav covers the top of the window once the page has scrolled past the header; what a hash jump or scrollIntoView
// leaves above its target is that nav's height (css: html scroll-padding-top), kept from the nav as it is drawn (BUG-89-7q7).
(function keepNavHeight(){
  const nav = document.querySelector("nav.sections");
  if (!nav) return;
  const set = () => { const h = nav.getBoundingClientRect().height; if (h > 0) document.documentElement.style.setProperty("--nav-h", h + "px"); };
  set();
  if (typeof ResizeObserver === "function") new ResizeObserver(set).observe(nav);
})();
function tabFromHash(){
  const h = hashText();
  if (/^issue-/.test(h)) return "issues";
  return Object.keys(PANEL).find(k => PANEL[k] === h) || "graph";
}
// #file=<path> (P20.6): the Explorer row of that file or folder, selected; an unknown path does nothing
const fileFromHash = () => { const m = /^file=(.+)$/.exec(hashText()); return m ? m[1] : null; };
showTab(tabFromHash(), true);
if (XP && fileFromHash() !== null) XP.selectPath(fileFromHash());
// Text widths are measured on the drawn page: once the fonts are in, redraw what is on screen.
if (document.fonts && document.fonts.ready){
  document.fonts.ready.then(() => {
    Object.keys(drawn).forEach(k => { if (k !== "issues" && k !== "crud") drawn[k] = false; });
    drawn[curTab] = true;
    if (curTab !== "issues" && curTab !== "crud" && DRAW[curTab]) DRAW[curTab]();
  });
}
window.addEventListener("hashchange", () => {
  const f = fileFromHash();
  if (f !== null){ if (XP) XP.selectPath(f); return; }
  const t = tabFromHash(); if (t !== curTab) showTab(t, true);
});
})();
