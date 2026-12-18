// layout/elk.mjs - the vendored elkjs (assets/viewer/elk.bundled.js), its options and the fresh layered layout of a graph.
// Part of scripts/layout.mjs (the entry: layoutModel and the CLI; the group states are in group-state.mjs); it never imports the entry.

import { createRequire } from 'node:module';
import { byId, ZONE_PAD, section } from './geometry.mjs';
import { zoneLabelW } from './packing.mjs';

const require = createRequire(import.meta.url);
export const ELK = require('../../assets/viewer/elk.bundled.js');

// ---------------------------------------------------------------------------
// elk

export const ELK_ROOT = {
  'elk.algorithm': 'layered',
  'elk.direction': 'RIGHT',
  'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
  'elk.edgeRouting': 'ORTHOGONAL',
  'elk.randomSeed': '1',
  'elk.separateConnectedComponents': 'false',
  'elk.spacing.nodeNode': '32',
  'elk.spacing.edgeNode': '20',
  'elk.layered.spacing.nodeNodeBetweenLayers': '72',
  'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
  'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
  'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
};

// absolute rectangles of every laid-out ELK element, by ELK id; edge points made absolute too
export function collect(root) {
  const abs = new Map([[root.id, { x: 0, y: 0, w: root.width ?? 0, h: root.height ?? 0 }]]);
  const edges = [];
  const walk = (node, ox, oy) => {
    for (const c of node.children ?? []) {
      const r = { x: ox + (c.x ?? 0), y: oy + (c.y ?? 0), w: c.width, h: c.height };
      abs.set(c.id, r);
      walk(c, r.x, r.y);
    }
    for (const e of node.edges ?? []) edges.push({ edge: e, ox, oy });
  };
  walk(root, 0, 0);
  const routes = new Map();
  for (const { edge, ox, oy } of edges) {
    const base = edge.container && abs.has(edge.container) ? abs.get(edge.container) : { x: ox, y: oy };
    const pt = (p) => ({ x: p.x + base.x, y: p.y + base.y });
    routes.set(edge.id, (edge.sections ?? []).map((s) => section(pt(s.startPoint), (s.bendPoints ?? []).map(pt), pt(s.endPoint))));
  }
  return { abs, routes };
}

export async function elkGraphLayout(model, sizes) {
  const zones = [...(model.zones ?? [])].sort(byId);
  const known = new Set(zones.map((z) => z.id));
  const zoneNode = new Map(
    zones.map((z) => [z.id, {
      id: `z:${z.id}`, children: [],
      layoutOptions: {
        'elk.padding': `[top=${ZONE_PAD.top},left=${ZONE_PAD.left},bottom=${ZONE_PAD.bottom},right=${ZONE_PAD.right}]`,
        'elk.nodeSize.constraints': 'MINIMUM_SIZE',
        'elk.nodeSize.minimum': `(${zoneLabelW(z)}, 0)`,
      },
    }]),
  );
  const root = { id: 'root', layoutOptions: ELK_ROOT, children: [], edges: [] };
  for (const z of zones) {
    const parent = z.parent !== undefined && known.has(z.parent) && z.parent !== z.id ? zoneNode.get(z.parent) : root;
    parent.children.push(zoneNode.get(z.id));
  }
  for (const n of [...(model.nodes ?? [])].sort(byId)) {
    const parent = zoneNode.get(n.zone) ?? root;
    parent.children.push({ id: `n:${n.id}`, width: sizes.nodes.get(n.id).w, height: sizes.nodes.get(n.id).h });
  }
  for (const e of [...(model.edges ?? [])].sort(byId)) {
    root.edges.push({ id: `e:${e.id}`, sources: [`n:${e.from}`], targets: [`n:${e.to}`] });
  }
  return collect(await new ELK().layout(root));
}
