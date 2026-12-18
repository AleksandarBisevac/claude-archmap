#!/usr/bin/env node
// layout.mjs - lay out an archmap model with the vendored elkjs and persist the positions.
//
//   node scripts/layout.mjs <model.json> [--layout <layout.json>] [--out <file>]
//
// Reads architecture.model.json (validated first; an invalid model is refused) and, optionally, a
// previous architecture.layout.json used as seeds, and writes architecture.layout.json:
//
//   { schemaVersion: 1,
//     graph: { nodes: {id: {x,y,w,h,pinned?}}, zones: {id: {x,y,w,h}}, edges: {id: {sections}} },
//     er:    { entities: {id: {x,y,w,h,pinned?,ports:{field:{x,y,side}}}}, relations: {key: {sections}} },
//     views: { viewId: { nodes: {id: {x,y,w,h,pinned?}}, zones: {id: {x,y,w,h}}, edges: {id: {sections}} } } }
//
// views (optional; written when the model declares views) lays out each model view on its own: only the
// nodes, zones and edges that view draws (the viewer's projection rule, viewProjection in layout/seeded.mjs), in a frame of
// its own that starts at the origin, so a small view is sized to its few nodes instead of inheriting the
// whole-system canvas. A view with no previous entry is laid out fresh by ELK (deterministic, like the fresh
// graph); a view with one is seeded from it with the graph's rules (BF8-R1): an unchanged-size node keeps its
// position, a node pinned in the view entry keeps it unconditionally and the flag is written back, new or
// resized nodes are parked. A view has a frame of its own, so only a `pinned` flag in the view's entry pins
// there; a pin in `graph` shapes the global graph. A viewer given a layout without views (or without an entry
// for a view) draws that view from the global graph, as before.
//
// A view entry may also carry `groups` (BUG-61-v3w): a view with more than GROUP_NODES_MIN nodes and more than
// GROUP_EDGES_MIN edges is grouped by the common folder of its nodes' paths (else by zone) and the entry holds the
// collapsed state and one state per open group, all laid out here (see "grouped views" in layout/grouping.mjs). A viewer without
// that key, or a layout without it, draws the view ungrouped.
//
// All graph coordinates are absolute (zones, nodes, edge points share one frame). Entity ports are
// relative to their entity. A relation key is "<from.entity>.<from.field>-><to.entity>.<to.field>".
//
// Fresh layout: ELK "layered", compound zones (zone.parent nesting), fixed random seed and inputs
// sorted by id, so the same model always yields byte-identical output. Seeded layout: nodes that have
// a previous position and an unchanged size keep it; pinned nodes keep it unconditionally; new or
// resized nodes are "parked" in free space next to their zone (design 14.3), and only edges touching
// a moved node are re-routed. Output is the layout file unchanged when nothing changed.
//
// --out defaults to the --layout file (in-place update), else architecture.layout.json beside the model.
// Exit 0 ok, 1 the model is invalid (nothing is written), 2 usage, unreadable input or layout failure.
// Node >= 18, ESM, zero npm dependencies (elkjs is vendored: assets/viewer/ELK-NOTICE.md).

import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './validate.mjs';
import { isObj, seedOf } from './layout/geometry.mjs';
import { layoutEr } from './layout/er.mjs';
import { layoutGraph, layoutViews } from './layout/seeded.mjs';
import { layoutGroups } from './layout/group-state.mjs';

// the public names that live in the modules under layout/
export { PEER_GAP } from './layout/geometry.mjs';
export { ER_WRAP_FACTORS, searchErWrap } from './layout/er.mjs';
export { viewProjection } from './layout/seeded.mjs';
export { GROUP_NODES_MIN, GROUP_EDGES_MIN, GROUP_TARGET, GROUP_SIZE_MAX, folderGroups } from './layout/grouping.mjs';
export { FRAME_PAD, PACK_W, LABEL_CHAR, WIDEN_PASSES, WIDEN_EXTRA, WIDEN_GROWTH, growthRungs } from './layout/packing.mjs';
export { layoutGroupState } from './layout/group-state.mjs';
export { BADGE_H, BADGE_GAP, BADGE_SHIFT, badgeWidth } from './layout/badges.mjs';
export { routePts, segInside, sharedLength, CROWD_SHARE, crowdingOf } from './layout/crowding.mjs';

export const LAYOUT_SCHEMA_VERSION = 1;


// public API

/**
 * Lay out a model. The model is assumed valid (the CLI validates first).
 * @param {object} model parsed architecture.model.json
 * @param {{layout?: object, stats?: {freshElkRuns?: number, erPasses?: number}}} [opts] layout = a previous architecture.layout.json, used as seeds;
 *   stats = an observer object: stats.freshElkRuns is set to the number of fresh ELK runs a seeded layout needed (BUG-78 check),
 *   stats.erPasses to the number of ELK passes the ER layout ran (BF9-R4)
 * @returns {Promise<object>} the architecture.layout.json content
 */
export async function layoutModel(model, { layout, stats } = {}) {
  const seed = seedOf(layout);
  // a section node (BUG-22-p5e, `parent` set) is listed in its parent's detail panel and drawn in no view, so it takes no
  // room on the graph: no box of its own, and none in its zone
  const sections = new Set((model.nodes ?? []).filter((n) => typeof n?.parent === 'string').map((n) => n.id));
  const drawn = sections.size
    ? { ...model, nodes: model.nodes.filter((n) => !sections.has(n.id)), edges: (model.edges ?? []).filter((e) => !sections.has(e.from) && !sections.has(e.to)) }
    : model;
  if (stats) { stats.freshElkRuns = 0; stats.erPasses = 0; }
  const graph = await layoutGraph(drawn, seed, stats);
  const er = await layoutEr(model, seed, stats);
  const out = { schemaVersion: LAYOUT_SCHEMA_VERSION, graph, er };
  // each model view laid out on its own (BUG-51); a model without views keeps the old three-key file
  if (Array.isArray(model.views) && model.views.length) out.views = await layoutViews(drawn, seed.views, stats, layoutGroups);
  return out;
}

// BF8.26: one line per group state of a layout that holds lines no route reached (state.unrouted): the lines keep their direct
// curve and cross a box, which the CLI prints on stderr so it is not silent. Empty when every line found its route.
export function unroutedNotes(layout) {
  const notes = [];
  for (const [view, v] of Object.entries(layout?.views ?? {})) {
    const g = v?.groups;
    if (!g) continue;
    for (const [name, st] of [['overview', g.collapsed], ...Object.entries(g.open ?? {}).map(([id, s]) => [`group ${id} open`, s])]) {
      const u = st?.unrouted;
      if (Array.isArray(u) && u.length) notes.push(`layout: view ${view}, ${name}: ${u.length} line(s) found no route clear of the boxes and cross one: ${u.join(', ')}`);
    }
  }
  return notes;
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = 'usage: node scripts/layout.mjs <model.json> [--layout <layout.json>] [--out <file>]';

class UsageError extends Error {}

function parseArgs(argv) {
  const o = { model: undefined, layout: undefined, out: undefined, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--layout' || a === '--out') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
      o[a.slice(2)] = v;
    } else if (a.startsWith('--')) throw new UsageError(`unknown option ${a}`);
    else if (o.model === undefined) o.model = a;
    else throw new UsageError(`unexpected argument ${a}`);
  }
  if (!o.help && o.model === undefined) throw new UsageError('missing <model.json>');
  return o;
}

function readJson(path, what, { optional = false } = {}) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (optional && e.code === 'ENOENT') return undefined;
    throw new UsageError(`cannot read ${what} ${path}: ${e.code ?? e.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UsageError(`${what} ${path} is not valid JSON: ${e.message}`);
  }
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
    if (opts.help) {
      console.log(USAGE);
      return 0;
    }
    const model = readJson(opts.model, 'model');
    let layout;
    if (opts.layout !== undefined) {
      layout = readJson(opts.layout, 'layout file', { optional: true });
      if (layout === undefined) console.error(`layout: no seed file at ${opts.layout}; laying out from scratch`);
      else if (!isObj(layout) || layout.schemaVersion !== LAYOUT_SCHEMA_VERSION) {
        throw new UsageError(`layout file ${opts.layout} is not a schemaVersion ${LAYOUT_SCHEMA_VERSION} layout`);
      }
    }
    const result = validate(model);
    if (!result.ok) {
      for (const f of result.findings) console.log(`${f.code}  ${f.pointer || '/'}  ${f.message}`);
      console.log(`FAIL: ${result.findings.length} finding(s); the model is invalid, no layout written`);
      return 1;
    }
    let out;
    try {
      out = await layoutModel(model, { layout });
    } catch (e) {
      throw new UsageError(`layout failed: ${e?.message ?? e}`);
    }
    const target = opts.out ?? opts.layout ?? join(dirname(opts.model), 'architecture.layout.json');
    writeFileSync(target, `${JSON.stringify(out, null, 2)}\n`);
    for (const note of unroutedNotes(out)) console.error(note);
    console.log(`OK: layout of ${Object.keys(out.graph.nodes).length} nodes, ${Object.keys(out.graph.zones).length} zones, ${Object.keys(out.er.entities).length} entities written to ${target}`);
    return 0;
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`layout: ${e.message}\n${USAGE}`);
    return 2;
  }
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) process.exitCode = await main(process.argv.slice(2));
