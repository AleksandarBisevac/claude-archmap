// layout/group-state.mjs - the group states of a view: the state object the stages work on (newGroupState), one state laid out
// (layoutGroupState, with the runs kept and the growth caps tried) and all the states of a view (layoutGroups).
// The stages, in order: packState (packing.mjs), routeState (routing.mjs), settleRoutes (routing.mjs), badgeState (badges.mjs) and residuePass
// (routing.mjs), run by chooseDrawing (choice.mjs). docs/design.md section 4 has the map.
// Part of scripts/layout.mjs (the entry: layoutModel and the CLI); it never imports the entry.

import { byId, ZONE_PAD, nodeSize } from './geometry.mjs';
import { GROUP_NODES_MIN, GROUP_EDGES_MIN, folderGroups } from './grouping.mjs';
import { labelW, FRAME_PAD, groupBoxSize, WIDEN_GROWTH, growthRungs } from './packing.mjs';
import { routeDetour } from './routing.mjs';
import { chooseDrawing } from './choice.mjs';

// One group state: the view's zones, its ungrouped nodes, a box per closed group and, for the open group, a frame holding its
// members, packed in balanced rows per container; one direct line per ordered pair of drawn ends.
// Internal: exported for tests only (layoutModel is the public entry). `route` (BF8.29) is the detour router of this one call, the
// shipped routeDetour unless a test hands in a stand-in that finds no route (a real layout keeps its channels open, so no line is
// boxed in there); nothing is shared between calls but the runs kept for the same groups (BUG-93-ng0, at layoutGroupState) (BUG-81-ng0: the router's working lists are kept from one search to the next and
// reset for each, and the grid a list of boxes gives is kept with that list, which a call makes for itself).
// `stats` (P20-R6), when given, is an object of the caller's that the call fills with the work it did, and draws nothing
// differently for:
// - `passes`, `demand` (the lane demand each pass left) and `baseHeight` (P20-R7: the height of the first packing, before any
//   gap was widened) describe the run of the cap the state keeps, not one drawing: `passes` and `demand` cover all the widening
//   passes of that run (the drawing kept from them may be an earlier pass), and `baseHeight` is that run's first packing;
//   only `repairs` (and `crowding`) belong to the one drawing the state keeps;
// - `routes` (the detour routings) and `searched` (BUG-81-ng0: the states those routings' searches settled) count the work over
//   all drawings finished, kept or not, and every cap tried;
// - `repairsTried` (BUG-96-ng0) is the lines the track repair re-routed over all those drawings too, while `repairs` is the lines
//   it re-routed in the drawing the state keeps.
// BUG-82-ng0: `growth` (the cap on the row gaps' growth, WIDEN_GROWTH unless a test gives another) is a cap that never makes a state
// taller by being tighter. The height of a packing is not monotone in the cap: a row gap held back leaves demand that the gaps
// beside the boxes absorb, a container comes out a few px wider and no longer fits beside its neighbour, which goes into a row of
// its own (the hub fixture's core state: 848px at a cap of 0.3, 1136 at 0.29). A cap tighter than WIDEN_GROWTH is therefore also
// tried at each GROWTH_STEPS rung between it and WIDEN_GROWTH, and the lowest state is the one drawn (the cap given first on a tie).
// BUG-131-ng0: that holds for any cap value, not only the 0.05 grid: growthRungs snaps the cap down onto the ladder, so the rungs of a
// tighter cap are a superset of a looser cap's by construction (a cap above WIDEN_GROWTH, 0.42 or 0.5, is the shipped cap).
// The shipped cap is the top of the rungs, so the shipped layout lays each state out once, as before; the extra runs are the cost
// of a tighter cap, and they are in the stats record (`routes`, `searched`, `runs`).
// BUG-93-ng0: a run of one state at one cap is kept with the folder groups it was laid out for (the shipped router, no stats record: a
// call that asks for the work counted, or brings its own router, is laid out afresh), so a later call that tries the same cap -
// each tighter cap tries the rungs above it, and the shipped cap is the top rung of every one - takes the run from there, as a copy.
// A run the cap never held back (`capped` false) is the run of every cap that leaves the row gaps the room they grew to (`used`
// px of the first packing's `baseH`): a run is kept as that too.
const runsKept = new WeakMap();
const runsOf = (sub, g) => {
  let k = runsKept.get(g);
  if (!k || k.sub !== sub) runsKept.set(g, (k = { sub, runs: new Map() }));
  return k.runs;
};
export async function layoutGroupState(sub, g, open, { route = routeDetour, stats = null, growth = WIDEN_GROWTH } = {}) {
  const caps = growthRungs(growth);
  const kept = !stats && route === routeDetour ? runsOf(sub, g) : null;
  // `capped`: whether the cap held a row gap back in the run
  const runAt = async (cap, own) => {
    const mine = kept?.get(open ?? '') ?? [];
    const hit = mine.find((e) => (e.cap === cap && e.capped) || (!e.capped && Math.floor(cap * e.baseH) >= e.used));
    if (hit) return { st: structuredClone(hit.st), capped: hit.capped && hit.cap === cap };
    const flag = { capped: false, used: 0, baseH: 0 };
    const st = await layoutGroupStateAt(sub, g, open, { route, stats: own, growth: cap, capFlag: flag });
    if (kept) kept.set(open ?? '', [...mine, { cap, st: structuredClone(st), ...flag }]);
    return { st, capped: flag.capped };
  };
  if (caps.length === 1) return (await runAt(caps[0], stats)).st;
  let best = null, runs = 0;
  const work = { routes: 0, searched: 0, repairsTried: 0 };
  for (const cap of caps) {
    const own = stats ? { ...(stats.exhaustive ? { exhaustive: true } : {}), ...(stats.slack !== undefined ? { slack: stats.slack } : {}) } : null; // (BUG-99-ng0: a check's knobs go to each rung)
    const { st, capped } = await runAt(cap, own);
    runs++;
    if (own) {
      work.routes += own.routes;
      work.searched += own.searched;
      work.repairsTried += own.repairsTried;
    }
    const h = Math.max(0, ...Object.values(st.zones).map((z) => z.y + z.h));
    if (!best || h < best.h) best = { st, h, own };
    // a run the cap never held back would be drawn just the same under any looser cap (the cap enters the widening nowhere else,
    // and the first packing does not know it): the rungs left cannot beat it, and a tie is the first one's
    if (!capped) break;
  }
  if (stats) Object.assign(stats, best.own, work, { runs });
  return best.st;
}

// What the stages of one state share: the options of the call, the containers to pack (`root` with its `zones`, the open group's
// `frame` and the `leaves`), the lines to draw (`keys`, `ends`, `pairs`, `typeN`) and the memos kept between its drawings (`joined`, `weighed`,
// `sideMemo`, `aggOf`). What belongs to one drawing is in the object packState returns and the later stages add to.
export function newGroupState(sub, g, open, { route = routeDetour, stats = null, growth = WIDEN_GROWTH, capFlag = null } = {}) {
  // (`stats.routes` counts the routings; BUG-81-ng0: `stats.searched`, the states their searches settled)
  if (stats) {
    const r = route;
    Object.assign(stats, { routes: 0, searched: 0, repairs: 0, repairsTried: 0 });
    route = (starts, goals, boxes, labels, used, avoid = null, work = null, lanes = null) => { stats.routes++; return r(starts, goals, boxes, labels, used, avoid, stats, lanes); };
  }
  const of = g.of;
  const shownAs = (id) => (of[id] && of[id] !== open ? of[id] : id);
  const members = new Set(open ? g.list.find((x) => x.id === open).nodes : []);
  const zones = [...sub.zones].sort(byId);
  const known = new Set(zones.map((z) => z.id));
  const root = { id: 'root', pad: { top: 0, left: 0, right: 0, bottom: 0 }, children: [], minW: 0 };
  const zoneNode = new Map(zones.map((z) => [z.id, { id: `z:${z.id}`, zone: z.id, pad: ZONE_PAD, children: [], minW: labelW(z.label ?? z.id, ZONE_PAD) }]));
  for (const z of zones) (z.parent !== undefined && known.has(z.parent) && z.parent !== z.id ? zoneNode.get(z.parent) : root).children.push(zoneNode.get(z.id));
  const leaves = [];
  const leaf = (id, s) => { const l = { id, w: s.w, h: s.h }; leaves.push(l); return l; };
  let frame = null;
  for (const grp of g.list) {
    const parent = zoneNode.get(grp.zone) ?? root;
    if (grp.id === open) {
      frame = { id: grp.id, pad: FRAME_PAD, children: [], minW: labelW(grp.label, FRAME_PAD) };
      parent.children.push(frame);
    } else parent.children.push(leaf(grp.id, groupBoxSize(grp)));
  }
  const nodes = [...sub.nodes].sort(byId).filter((n) => !of[n.id] || members.has(n.id));
  for (const n of nodes) (members.has(n.id) ? frame : zoneNode.get(n.zone) ?? root).children.push(leaf(n.id, nodeSize(n)));
  const pairs = new Map(); // "<from>><to>" -> the relation types between them (the viewer draws one line per type)
  const typeN = new Map(); // "<from>><to>" -> {type: how many relations} (the count on the line's badge)
  const edgeN = new Map(); // "<from>><to>" -> how many relations
  for (const e of sub.edges) {
    const a = shownAs(e.from), b = shownAs(e.to);
    if (a === b) continue;
    const k = `${a}>${b}`;
    if (!pairs.has(k)) { pairs.set(k, new Set()); typeN.set(k, new Map()); }
    pairs.get(k).add(e.type);
    typeN.get(k).set(e.type, (typeN.get(k).get(e.type) ?? 0) + 1);
    edgeN.set(k, (edgeN.get(k) ?? 0) + 1);
  }
  const keys = [...pairs.keys()].sort();
  const ends = keys.map((k) => k.split('>'));
  // the drawn ends inside each container, so its children can be put in the order of its lines: the sources first
  const inside = new Map();
  const collectIds = (c) => {
    const ids = c.children ? c.children.flatMap(collectIds) : [c.id];
    inside.set(c, new Set(ids));
    return ids;
  };
  collectIds(root);
  return {
    g, open, route, stats, growth, capFlag,
    root, frame, leaves, zones, zoneNode, inside,
    keys, ends, pairs, typeN, groupIds: new Set(g.list.map((x) => x.id)),
    // the edges between two children of a container, and a child's relations (its edges to anything outside it), for BUG-69-v3w's
    // placement by weight
    holder: new Map(), // container child -> the drawn ends inside it
    joined: new Map(), // a child -> another child -> the relations between them
    // (P20-R6: the ends of each pair split once, not once a pair for every two children weighed)
    edgeEnds: [...edgeN].map(([k, c]) => [...k.split('>'), c]),
    weighed: new Map(), // (a child's drawn ends do not change between the packings of one state, nor its weight)
    sideMemo: new Map(), // line key -> the sides its detour joins
    aggOf: new Map(), // line key -> whether it joins a closed or open group
  };
}

const sorted = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
async function layoutGroupStateAt(sub, g, open, opts) {
  const { out, unrouted } = chooseDrawing(newGroupState(sub, g, open, opts));
  return { nodes: sorted(out.nodes), zones: sorted(out.zones), edges: sorted(out.edges), ...(unrouted.length ? { unrouted: unrouted.sort() } : {}) };
}

// Every state of a view: the overview (`collapsed`) and one per open group; null when the view is not grouped.
export async function layoutGroups(sub) {
  if (sub.nodes.length <= GROUP_NODES_MIN || sub.edges.length <= GROUP_EDGES_MIN) return null;
  const g = folderGroups(sub.nodes);
  if (g.rule === 'node') return null;
  const collapsed = await layoutGroupState(sub, g, null);
  const open = {};
  for (const grp of g.list) open[grp.id] = await layoutGroupState(sub, g, grp.id);
  return { ...g, collapsed, open };
}

