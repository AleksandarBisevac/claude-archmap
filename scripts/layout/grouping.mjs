// layout/grouping.mjs - the grouped views: which views are grouped and how their nodes fall into folder (else zone) groups.
// Part of scripts/layout.mjs (the entry: layoutModel and the CLI; the group states are in group-state.mjs); it never imports the entry.

import { byId } from './geometry.mjs';

// ---------------------------------------------------------------------------
// grouped views (BUG-61-v3w)
//
// A view with many nodes and many edges (more than GROUP_NODES_MIN nodes and more than GROUP_EDGES_MIN edges - the
// viewer's EDGE_DENSE_MIN) is drawn grouped: one box per group, inside its zone, the edges between two groups drawn as
// one line per relation type with a count. The group key is the common folder of a node's paths at one depth for the
// whole view, refined per zone to the shortest prefix that separates its components (folderGroups below), falling back to the node's zone, then to no grouping. A view with fewer nodes keeps
// BUG-52's zone aggregation only: 30-40 boxes still read; the trouble is a canvas of 70+.
//
// The per-view entry then carries `groups`:
//   { rule: "folder"|"zone", depth?, list: [{id, label, zone, nodes}], of: {nodeId: groupId},
//     collapsed: {nodes, zones, edges}, open: {groupId: {nodes, zones, edges}} }
// collapsed places every group box (keyed by group id) and every ungrouped node; open[g] is the same view with group g
// open - its frame (keyed by g) holding its members - and every other group still a box. One group is open at a time,
// so the viewer reads every state it can show from the file and never runs ELK. Edge routes in a group state are keyed
// "<from>><to>" by the drawn ends (a group id, or a node id for a node that is shown), one route per ordered pair; a route whose
// lines carry a count badge also holds badges: {relationType: {x, y}}, the badge centre of the line of that type (BUG-69-v3w).
//
// BUG-66-v3w: a group state is not laid out by ELK layered. On a real frontend (15 groups, 74 lines) layered placement spread the
// boxes over a 2832px canvas and its orthogonal routes ran as long parallel buses across the figure. A group state is packed
// instead (layoutGroupState in ../layout.mjs): every container (the root, a zone, the open group's frame) puts its children in balanced
// rows no wider than PACK_W, the sources of the container's lines first (net out-degree, then id; since BUG-69-v3w a container of
// boxes is placed by relation weight instead, below), so the grouped overview
// fits a ~1568px panel at or above the legibility floor. Its lines are direct: one curve per ordered pair from the side of one
// box to the side of the other, written as a section whose single bend point is the curve's midpoint; the bow (to the left of
// the line's direction, so the two directions of a pair never overlap) is the smallest that keeps the line off every other box.
//
// BUG-67-v3w: on the real map, lines into the hub groups (shared, core) still bunched, and a line no side or bow kept clear took the
// route crossing the fewest boxes - over unrelated ones. The choice made: placement stays (rows in flow order) and the routing
// guarantees the clearance. A direct curve is taken only when the drawn curve itself keeps off every other box and zone label and
// never runs through its own two boxes; any other line is routed around (routeDetour): out of its box square to a side, through
// the channels between the rows and columns of boxes, into the other box square to a side, its stretches set apart in lanes
// where detours share a channel (laneDetours). Every line meets its box at a port of its own along the side (fan-in), a pair
// with several relation types reserving room for the viewer to set its lines apart. A detour is a section with two or more bend
// points; the viewer draws it as a rounded polyline.
//
// BUG-69-v3w: with the boxes in flow order the hub groups (the sinks of most lines) landed in the bottom row of their zone, so their
// lines took long detours around it and the count badges near them overlapped. A container of boxes (a zone holding no zone, the
// open group's frame) now places its boxes by relation weight (weightedRows): the rows keep the balanced packing's count per row,
// the heaviest box takes the middle of the grid, each next one (by weight) the free place nearest the boxes it is joined to, then
// pairwise swaps shorten the weighted distances; the rows are drawn centred. The root and a zone holding zones keep flow order,
// so the zones still read top down along their lines. The routing above is unchanged, so no line crosses a box. Each count badge
// gets its point from the layout (route.badges, placeBadges) clear of every other badge of the state.
export const GROUP_NODES_MIN = 40;
export const GROUP_EDGES_MIN = 80;
export const GROUP_TARGET = [4, 15];
const GLOB = /[*?[\]{}]/;

// the folder a node's paths share, as segments: globs and a trailing file name dropped; [] when it has none
function folderSegs(paths) {
  const lists = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p.trim()).map((p) => {
    const segs = p.trim().replace(/^\.\//, '').split('/').filter((s) => s && s !== '.');
    const cut = segs.findIndex((s) => GLOB.test(s));
    const dir = cut < 0 ? segs : segs.slice(0, cut);
    return cut < 0 && dir.length && dir.at(-1).includes('.') ? dir.slice(0, -1) : dir;
  });
  if (!lists.length) return [];
  let common = lists[0];
  for (const l of lists.slice(1)) {
    let i = 0;
    while (i < common.length && i < l.length && common[i] === l[i]) i++;
    common = common.slice(0, i);
  }
  return common;
}

// BUG-73-ng0: a folder group never holds more than this many nodes when its folder splits one level deeper into two real groups
export const GROUP_SIZE_MAX = 16;

// BUG-73-ng0: the group key of each pathed node, refined per zone from the view-wide depth `level` (in segments) to the shortest
// prefix that separates the zone's components:
// - a key holding every pathed node of its zone (it says no more than the zone does), or more than GROUP_SIZE_MAX nodes, is
//   split at the first deeper level where its members' folders differ (so a prefix they all share is skipped); the split
//   is taken when it gives two or more keys of two or more nodes, and its parts are refined in turn;
// - a node whose folder is the split key itself keeps that key, and a key that is the ancestor of another key in the same
//   zone is no group: its nodes are drawn as themselves, so no box is labelled by a prefix its neighbours share.
// Returns Map(nodeId -> key, or null for a node drawn as itself). Deterministic: the members are visited in id order.
function refineKeys(pathed, segs, level) {
  const keyOf = (n, l) => segs.get(n.id).slice(0, l).join('/');
  const out = new Map();
  const bucket = (members, l) => {
    const by = new Map();
    for (const n of members) { const k = keyOf(n, l); if (!by.has(k)) by.set(k, []); by.get(k).push(n); }
    return by;
  };
  const refine = (members, l, zoneSize) => {
    const deepest = Math.max(...members.map((n) => segs.get(n.id).length));
    if (members.length >= 2 && (members.length === zoneSize || members.length > GROUP_SIZE_MAX)) {
      for (let d = l + 1; d <= deepest; d++) {
        const parts = bucket(members, d);
        if (parts.size < 2) continue;
        if ([...parts.values()].filter((p) => p.length >= 2).length < 2) break;
        for (const p of parts.values()) refine(p, d, zoneSize);
        return;
      }
    }
    for (const n of members) out.set(n.id, keyOf(n, l));
  };
  const zones = new Map();
  for (const n of pathed) { if (!zones.has(n.zone)) zones.set(n.zone, []); zones.get(n.zone).push(n); }
  for (const members of zones.values()) {
    for (const part of bucket(members, level).values()) refine(part, level, members.length);
    const keys = new Set(members.map((n) => out.get(n.id)));
    for (const n of members) {
      const k = out.get(n.id);
      if ([...keys].some((o) => o !== k && o.startsWith(`${k}/`))) out.set(n.id, null);
    }
    gatherSingles(members, out);
  }
  return out;
}

// P20-R3: a key holding one node would be drawn as a box of its own, so a zone of many single-node folders (src/<x> for
// twenty values of x) stayed a field of boxes. The single-node keys that share a parent folder are gathered into one group keyed
// by that parent path (the label), when the parent holds two or more of them; a parent holding more than GROUP_SIZE_MAX of them
// is cut into balanced chunks in id order, labelled "<parent> (i of n)". A top-level key has no parent folder and stays as it is.
// The parent key is free to take: a key that is the ancestor of another key was set to null above, so no group carries it.
function gatherSingles(members, out) {
  const count = new Map();
  for (const n of members) { const k = out.get(n.id); if (k) count.set(k, (count.get(k) || 0) + 1); }
  const byParent = new Map();
  for (const n of members) { // members are in id order: the chunks below are deterministic
    const k = out.get(n.id);
    if (!k || count.get(k) !== 1 || !k.includes('/')) continue;
    const parent = k.slice(0, k.lastIndexOf('/'));
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(n);
  }
  for (const [parent, singles] of byParent) {
    if (singles.length < 2) continue;
    const chunks = Math.ceil(singles.length / GROUP_SIZE_MAX);
    const per = Math.ceil(singles.length / chunks);
    singles.forEach((n, i) => {
      const c = Math.floor(i / per);
      out.set(n.id, chunks === 1 ? parent : `${parent} (${c + 1} of ${chunks})`);
    });
  }
}

const groupId = (zone, label) => `grp:${zone}:${label}`;
function groupsBy(nodes, keyOf, rule, depth) {
  const by = new Map();
  for (const n of nodes) {
    const label = keyOf(n);
    if (label === null) continue;
    const id = groupId(n.zone, label);
    if (!by.has(id)) by.set(id, { id, label, zone: n.zone, nodes: [] });
    by.get(id).nodes.push(n.id);
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const list = [...by.values()].filter((g) => g.nodes.length >= 2)
    .map((g) => ({ ...g, nodes: g.nodes.sort(cmp) }))
    .sort((a, b) => cmp(a.label, b.label) || cmp(a.zone, b.zone));
  const of = {};
  for (const g of list) for (const id of g.nodes) of[id] = g.id;
  return { rule, ...(depth === undefined ? {} : { depth }), list, of };
}

/**
 * Group a view's nodes ({id, zone, paths}) by folder (BUG-61-v3w). The rule, documented:
 * - a node's folder is the common directory of its paths (globs and a file name dropped); the root is the folder every
 *   pathed node shares (e.g. `src`);
 * - depth d keys each node by the first d folders below the root (a node whose folder is shallower keeps its own
 *   folder); a group never spans two zones, so the key is (zone, folder);
 * - the depth taken is the shallowest one that gives GROUP_TARGET[0] or more keys, one level less when that gives
 *   more than GROUP_TARGET[1] (and the level above still splits the view); when no depth reaches the minimum, the one
 *   with the most keys;
 * - BUG-73-ng0: each zone's keys are then refined to the shortest prefix that separates its components (refineKeys): a key
 *   holding the whole zone or more than GROUP_SIZE_MAX nodes is split where its members' folders first differ, and a key
 *   that is the ancestor of another key in its zone is no group, so labels are unique and none is a prefix all share;
 * - P20-R3: the single-node keys that share a parent folder are gathered into one group labelled with that parent path (chunks
 *   of at most GROUP_SIZE_MAX, labelled "<parent> (i of n)"); a key holding one node with no sibling to join is no group: that
 *   node is drawn as itself, and so is a node without paths;
 * - fewer than two groups by folder: group by zone; fewer than two by zone: rule "node", no groups.
 * Deterministic: the input order does not matter.
 * @param {{id: string, zone: string, paths?: string[]}[]} nodes
 * @returns {{rule: 'folder'|'zone'|'node', depth?: number, list: {id: string, label: string, zone: string, nodes: string[]}[], of: Object<string, string>}}
 */
export function folderGroups(nodes) {
  const all = [...nodes].sort(byId);
  const segs = new Map(all.map((n) => [n.id, folderSegs(n.paths)]));
  const pathed = all.filter((n) => segs.get(n.id).length);
  if (pathed.length) {
    let root = segs.get(pathed[0].id);
    for (const n of pathed) {
      const s = segs.get(n.id);
      let i = 0;
      while (i < root.length && i < s.length && root[i] === s[i]) i++;
      root = root.slice(0, i);
    }
    const maxDepth = Math.max(...pathed.map((n) => segs.get(n.id).length - root.length));
    const keyAt = (d) => (n) => (segs.get(n.id).length ? segs.get(n.id).slice(0, root.length + d).join('/') : null);
    const keys = (d) => new Set(pathed.map((n) => `${n.zone}\0${keyAt(d)(n)}`)).size;
    let pick = 0;
    for (let d = 1; d <= maxDepth; d++) {
      const k = keys(d);
      if (k >= GROUP_TARGET[0]) { pick = k > GROUP_TARGET[1] && d > 1 && keys(d - 1) >= 2 ? d - 1 : d; break; }
    }
    if (!pick) {
      let best = -1;
      for (let d = 1; d <= maxDepth; d++) { const k = keys(d); if (k > best) { best = k; pick = d; } }
    }
    if (pick) {
      const key = refineKeys(pathed, segs, root.length + pick);
      const g = groupsBy(all, (n) => key.get(n.id) ?? null, 'folder', pick);
      if (g.list.length >= 2) return g;
    }
  }
  const byZone = groupsBy(all, (n) => (typeof n.zone === 'string' ? n.zone : null), 'zone');
  if (byZone.list.length >= 2) return byZone;
  return { rule: 'node', list: [], of: {} };
}
