// layout/er.mjs - the ER view: relation keys, port sides, the wide-ER wrap search over ELK, and the seeded entity layout.
// Part of scripts/layout.mjs (the entry: layoutModel and the CLI; the group states are in group-state.mjs); it never imports the entry.

import {
  isObj, byId, r2, NODE_GAP, GRID, entitySize, portY, overlaps, growAll, union, centre, near, seedRect,
} from './geometry.mjs';
import { ELK, ELK_ROOT, collect } from './elk.mjs';
import { park, routePorts } from './seeded.mjs';

const relationKey = (r) => `${r.from.entity}.${r.from.field}->${r.to.entity}.${r.to.field}`;
function relationKeys(model) {
  const used = new Map();
  return (model.relations ?? []).map((r) => {
    const base = relationKey(r);
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return { key: n === 1 ? base : `${base}#${n}`, rel: r };
  });
}

// one port per field row; a field that is only ever a relation target sits on the west side
function portSides(model) {
  const sides = new Map();
  const targets = new Set((model.relations ?? []).map((r) => `${r.to.entity}\0${r.to.field}`));
  const sources = new Set((model.relations ?? []).map((r) => `${r.from.entity}\0${r.from.field}`));
  for (const e of model.entities ?? []) {
    for (const f of e.fields ?? []) {
      const k = `${e.id}\0${f.name}`;
      sides.set(k, targets.has(k) && !sources.has(k) ? 'WEST' : 'EAST');
    }
  }
  return sides;
}

// unconnected entity clusters are packed side by side toward a 16:9 drawing instead of stacked in one tall column (BUG-74)
const ER_PACK = { 'elk.separateConnectedComponents': 'true', 'elk.aspectRatio': '1.78', 'elk.spacing.componentComponent': '48' };

// A connected component cannot be packed: one hub related to many entities lays out as two layers, the spokes in one tall
// column (BUG-87-7q7). The drawing must stay within ER_ASPECT; when the first layout is outside it, the layout is retried with a
// bound on the nodes per layer (a tall one) or with the layers wrapped (a wide one), and the nearest to 16:9 is kept.
const ER_ASPECT = { min: 1.0, max: 2.6, target: 1.78 };
// ELK's MULTI_EDGE wrapping with its default correction factor leaves a long chain in one row (3072 x 1092 for 12 entities);
// how early it wraps depends on the chain length, so a spread of factors is searched (in ascending order, which ER_NEAR cuts short) and the nearest to 16:9 is kept (BUG-93-7q7).
export const ER_WRAP_FACTORS = [null, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32];

function erExtent(abs, routes, ids) {
  const xs = [], ys = [];
  for (const id of ids) { const r = abs.get(`en:${id}`); xs.push(r.x, r.x + r.w); ys.push(r.y, r.y + r.h); }
  for (const secs of routes.values()) for (const s of secs) for (const p of [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]) { xs.push(p.x); ys.push(p.y); }
  return (Math.max(...xs) - Math.min(...xs)) / Math.max(1, Math.max(...ys) - Math.min(...ys));
}

// A retry that lands inside ER_ASPECT and within this ratio of the 16:9 target ends the retry (BF9-R4): each pass is a full ELK
// layout, so the sweep is cut short instead of running every try. The tries are in a fixed order, so the pass that stops it is the
// same on every run; a try inside ER_ASPECT but farther off does not stop it, and the nearest to 16:9 of the tries run is kept.
const ER_NEAR = 1.3;

async function elkErLayout(model, sizes, sides, stats) {
  const ids = (model.entities ?? []).map((e) => e.id);
  const pass = async (extra) => {
    if (stats) stats.erPasses = (stats.erPasses ?? 0) + 1;
    const got = await elkErOnce(model, sizes, sides, extra);
    return { got, a: erExtent(got.abs, got.routes, ids) };
  };
  const { got: first, a: aspect } = await pass({});
  if (ids.length < 2) return first;
  if (aspect >= ER_ASPECT.min && aspect <= ER_ASPECT.max) return first;
  let best = first;
  let bestDist = Math.abs(Math.log(aspect / ER_ASPECT.target));
  // true when the try ends the retry; keeps the nearest to 16:9 otherwise
  const take = ({ got, a }) => {
    const dist = Math.abs(Math.log(a / ER_ASPECT.target));
    if (dist < bestDist) { best = got; bestDist = dist; }
    return a >= ER_ASPECT.min && a <= ER_ASPECT.max && dist <= Math.log(ER_NEAR);
  };
  if (aspect < ER_ASPECT.min) {
    // a bound on the nodes per layer: the tries are few, run in order up to the first near 16:9
    for (const b of [2, 3, 4, 5, 6]) {
      if (take(await pass({ 'elk.layered.layering.strategy': 'COFFMAN_GRAHAM', 'elk.layered.layering.coffmanGraham.layerBound': String(b) }))) break;
    }
  } else {
    // wrapped layers: see searchErWrap; the result of each try is kept by factor so the chosen one can be returned
    const tried = new Map();
    const { factor, index } = await searchErWrap(ER_WRAP_FACTORS, async (c) => {
      const t = await pass({ 'elk.layered.wrapping.strategy': 'MULTI_EDGE', ...(c === null ? {} : { 'elk.layered.wrapping.correctionFactor': String(c) }) });
      tried.set(c, t.got);
      return t.a;
    }, aspect);
    if (index >= 0) best = tried.get(factor);
  }
  return best;
}

// The wide-ER search over the wrap correction factors, pure so a stubbed aspect-of-factor function tests it (BUG-99-7q7). The aspect
// grows with the factor (a plateau between factors), so the factors are first searched by bisection: at most ceil(log2(11)) = 4
// passes however long the chain. That assumes the aspect is monotone in the factor; when the bisection ends without a try inside
// ER_ASPECT, the factors it did not visit are swept in order, with the same stop-near-16:9 and keep-nearest rules. `baseAspect` is
// the first pass's aspect: a factor is chosen only when it is nearer to 16:9 than that. Returns { index, factor, passes }; index
// is -1 and factor undefined when no try beat the first pass.
export async function searchErWrap(factors, aspectOf, baseAspect) {
  const dist = (a) => Math.abs(Math.log(a / ER_ASPECT.target));
  const inBounds = (a) => a >= ER_ASPECT.min && a <= ER_ASPECT.max;
  let bestIndex = -1, bestDist = dist(baseAspect), passes = 0, found = false;
  const visited = new Set();
  // true when the try ends the search; keeps the nearest to 16:9 otherwise
  const run = async (i) => {
    visited.add(i);
    passes++;
    const a = await aspectOf(factors[i]);
    const d = dist(a);
    if (d < bestDist) { bestIndex = i; bestDist = d; }
    if (inBounds(a)) found = true;
    return { a, stop: inBounds(a) && d <= Math.log(ER_NEAR) };
  };
  let lo = 0, hi = factors.length - 1, stopped = false;
  while (lo <= hi && !stopped) {
    const mid = (lo + hi) >> 1;
    const t = await run(mid);
    if (t.stop) stopped = true;
    else if (t.a < ER_ASPECT.target) lo = mid + 1; else hi = mid - 1;
  }
  if (!stopped && !found) {
    for (let i = 0; i < factors.length && !stopped; i++) {
      if (!visited.has(i)) stopped = (await run(i)).stop;
    }
  }
  return { index: bestIndex, factor: bestIndex >= 0 ? factors[bestIndex] : undefined, passes };
}

async function elkErOnce(model, sizes, sides, extra) {
  const root = { id: 'root', layoutOptions: { ...ELK_ROOT, 'elk.hierarchyHandling': 'SEPARATE_CHILDREN', 'elk.spacing.nodeNode': '40', ...ER_PACK, ...extra }, children: [], edges: [] };
  const port = (e, f) => `p:${e}.${f}`;
  for (const e of [...(model.entities ?? [])].sort(byId)) {
    const { w, h } = sizes.entities.get(e.id);
    root.children.push({
      id: `en:${e.id}`, width: w, height: h,
      layoutOptions: { 'elk.portConstraints': 'FIXED_POS' },
      ports: (e.fields ?? []).map((f, i) => {
        const side = sides.get(`${e.id}\0${f.name}`);
        return {
          id: port(e.id, f.name), x: side === 'WEST' ? 0 : w, y: portY(i), width: 0, height: 0,
          layoutOptions: { 'elk.port.side': side },
        };
      }),
    });
  }
  relationKeys(model).forEach(({ rel }, i) => {
    root.edges.push({ id: `r:${i}`, sources: [port(rel.from.entity, rel.from.field)], targets: [port(rel.to.entity, rel.to.field)] });
  });
  return collect(await new ELK().layout(root));
}

// ---------------------------------------------------------------------------
// ER view

export async function layoutEr(model, seed, stats) {
  const entities = [...(model.entities ?? [])].sort(byId);
  const sizes = { entities: new Map(entities.map((e) => [e.id, entitySize(e)])) };
  const sides = portSides(model);
  const keyed = relationKeys(model);
  const seeded = entities.some((e) => seedRect(seed.entities[e.id]));
  const pinned = new Set(entities.filter((e) => seed.entities[e.id]?.pinned === true && seedRect(seed.entities[e.id])).map((e) => e.id));
  let rects;
  let routes;

  if (!seeded) {
    const { abs, routes: elkRoutes } = await elkErLayout(model, sizes, sides, stats);
    rects = new Map(entities.map((e) => [e.id, abs.get(`en:${e.id}`)]));
    routes = new Map(keyed.map(({ key }, i) => [key, elkRoutes.get(`r:${i}`) ?? []]));
  } else {
    rects = new Map();
    const pending = [];
    for (const e of entities) {
      const s = seedRect(seed.entities[e.id]);
      const size = sizes.entities.get(e.id);
      if (s && pinned.has(e.id)) rects.set(e.id, { x: s.x, y: s.y, w: size.w, h: size.h });
      else if (s && s.w === size.w && s.h === size.h) rects.set(e.id, s);
      else pending.push({ e, size, prefer: s ? centre(s) : null });
    }
    for (const { e, size, prefer } of pending) {
      const friend = keyed
        .map(({ rel }) => (rel.from.entity === e.id ? rel.to.entity : rel.to.entity === e.id ? rel.from.entity : null))
        .find((id) => id !== null && id !== e.id && rects.has(id));
      const all = rects.size ? union([...rects.values()]) : { x: 0, y: 0, w: 0, h: 0 };
      const at = prefer ?? (friend ? { x: rects.get(friend).x + rects.get(friend).w * 1.5 + 40, y: centre(rects.get(friend)).y } : { x: all.x + size.w / 2, y: all.y + all.h + size.h });
      const ok = (r) => {
        const clear = growAll(r, NODE_GAP + 10);
        for (const m of rects.values()) if (overlaps(clear, m)) return false;
        return true;
      };
      rects.set(e.id, park(size, at, ok, { x: all.x, y: all.y + all.h + 2 * GRID }));
    }
    routes = new Map();
    for (const { key, rel } of keyed) {
      const a = rects.get(rel.from.entity);
      const b = rects.get(rel.to.entity);
      const pa = portPoint(model, a, rel.from, sides);
      const pb = portPoint(model, b, rel.to, sides);
      const prev = seed.relations[key]?.sections;
      const keep = Array.isArray(prev) && prev.length > 0 && isObj(prev[0]?.startPoint) && isObj(prev.at(-1)?.endPoint) &&
        near(prev[0].startPoint, pa.pt) && near(prev.at(-1).endPoint, pb.pt);
      routes.set(key, keep ? prev : routePorts(pa.pt, pa.dir, pb.pt, pb.dir));
    }
  }

  const outEntities = {};
  for (const e of entities) {
    const r = rects.get(e.id);
    const ports = {};
    (e.fields ?? []).forEach((f, i) => {
      const side = sides.get(`${e.id}\0${f.name}`);
      ports[f.name] = { x: side === 'WEST' ? 0 : r2(r.w), y: portY(i), side };
    });
    outEntities[e.id] = { x: r2(r.x), y: r2(r.y), w: r2(r.w), h: r2(r.h), ports };
    if (pinned.has(e.id)) outEntities[e.id].pinned = true;
  }
  const outRelations = {};
  for (const { key } of [...keyed].sort((a, b) => (a.key < b.key ? -1 : 1))) outRelations[key] = { sections: routes.get(key) };
  return { entities: outEntities, relations: outRelations };
}

function portPoint(model, rectOf, side, sides) {
  const e = (model.entities ?? []).find((x) => x.id === side.entity);
  const i = (e?.fields ?? []).findIndex((f) => f.name === side.field);
  const west = sides.get(`${side.entity}\0${side.field}`) === 'WEST';
  return { pt: { x: west ? rectOf.x : rectOf.x + rectOf.w, y: rectOf.y + portY(Math.max(0, i)) }, dir: west ? -1 : 1 };
}
