import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

// Case ids (v1, v2, ...) lead every title so the suite prints them first.
// The viewer's pure functions (path finder, ER markup, CRUD matrix, evidence links, search, lineage) are
// loaded from the viewer.js INSIDE the rendered golden HTML, so what is tested is what ships. viewer.js
// hands them to `module.exports` when it runs without a `document`; nothing else of it runs then.
const GOLDEN = fileURLToPath(new URL('./fixtures/golden/', import.meta.url));
const model = JSON.parse(readFileSync(join(GOLDEN, 'architecture.model.json'), 'utf8'));
const issues = JSON.parse(readFileSync(join(GOLDEN, 'issues.json'), 'utf8'));

const { layoutModel } = await import('../scripts/layout.mjs');
const { renderHtml } = await import('../scripts/render.mjs');
const { findChromium } = await import('../scripts/export.mjs');
const { openPage, MOD } = await import('./helpers/cdp.mjs');
const layout = await layoutModel(model);

const clean = renderHtml({ model, layout, mode: 'clean' });
const internal = renderHtml({ model, layout, issues, mode: 'internal' });

function viewerScriptOf(html) {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].filter((m) => !/application\/json/.test(m[1]));
  assert.equal(scripts.length, 1, 'expected exactly one inline viewer script');
  return scripts[0][2];
}
function viewerOf(html) {
  const mod = { exports: {} };
  new Function('module', viewerScriptOf(html))(mod);
  return mod.exports;
}
const V = viewerOf(clean);

test('v1 the rendered golden HTML has tabs and panels for graph, ER, CRUD, sequences, deployment and trust (Issues tab in issue builds only)', () => {
  const tabsOf = (html) => [...html.matchAll(/<button\b[^>]*\brole="tab"[^>]*\bdata-tab="([a-z]+)"[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
  assert.deepEqual(tabsOf(clean), ['graph', 'er', 'crud', 'sequences', 'deployment', 'trust']);
  assert.deepEqual(tabsOf(internal), ['graph', 'er', 'crud', 'sequences', 'deployment', 'trust', 'issues']);
  const panel = { graph: 'architecture', er: 'er', crud: 'crud', sequences: 'sequences', deployment: 'deployment', trust: 'trust', issues: 'issues' };
  for (const [tab, id] of Object.entries(panel)) {
    const html = tab === 'issues' ? internal : clean;
    assert.match(html, new RegExp(`<section\\b[^>]*\\bid="${id}"[^>]*\\brole="tabpanel"`), `no panel #${id} for tab ${tab}`);
    assert.match(html, new RegExp(`data-tab="${tab}"[^>]*aria-controls="${id}"`), `tab ${tab} does not control #${id}`);
  }
  assert.doesNotMatch(clean, /id="issues"/, 'a clean build carries the Issues panel');
  // The Issues switch is internal-only; the search box and the path finder are in every build.
  for (const html of [clean, internal]) {
    assert.match(html, /id="q"/, 'no search box');
    assert.match(html, /id="pf-from"/, 'no path finder');
  }
  // The golden model has a release view and a trust view for the Deployment and Trust tabs.
  assert.deepEqual(model.views.map((v) => V.viewRole(v)).sort(), ['deployment', 'graph', 'graph', 'graph', 'graph', 'trust']);
});

test('v2 the ER tab lists every golden entity with PK and FK markers and provenance classes (fields, relations, entities)', () => {
  const mk = V.erMarkup(model, layout.er);
  const ents = mk.inner.split('<g class="ent ').slice(1);
  assert.equal(ents.length, model.entities.length, 'one card per entity');
  const relationSources = new Set(model.relations.map((r) => `${r.from.entity}.${r.from.field}`));
  for (const e of model.entities) {
    const block = ents.find((b) => b.includes(`data-entity="${e.id}"`));
    assert.ok(block, `entity ${e.id} is not drawn`);
    const provs = new Set(e.fields.map((f) => f.provenance));
    const want = provs.size === 1 ? [...provs][0] : 'mixed';
    assert.match(block, /^prov-(declared|observed|inferred|mixed)\b/, `${e.id}: no entity provenance class`);
    assert.ok(block.startsWith(`prov-${want}`), `${e.id}: entity class is not prov-${want}`);
    const fields = block.split('<g class="fld ').slice(1);
    assert.equal(fields.length, e.fields.length, `${e.id}: one row per field`);
    for (const f of e.fields) {
      const row = fields.find((r) => r.includes(`data-field="${f.name}"`));
      assert.ok(row, `${e.id}.${f.name} has no row`);
      const cls = row.slice(0, row.indexOf('"')).split(' ');
      assert.ok(cls.includes(`prov-${f.provenance}`), `${e.id}.${f.name}: no prov-${f.provenance} class (${cls})`);
      assert.equal(cls.includes('pk'), f.pk === true, `${e.id}.${f.name}: pk class`);
      const isFk = f.fk !== undefined || relationSources.has(`${e.id}.${f.name}`);
      assert.equal(cls.includes('fk'), isFk, `${e.id}.${f.name}: fk class`);
      assert.equal(/>PK<\/text>/.test(row), f.pk === true, `${e.id}.${f.name}: PK marker`);
      assert.equal(/>FK<\/text>/.test(row), isFk, `${e.id}.${f.name}: FK marker`);
    }
  }
  // Every observed and inferred provenance of the golden fields is drawn as such.
  for (const p of ['observed', 'inferred']) assert.ok(mk.inner.includes(`fld prov-${p}`), `no ${p} field drawn`);
  // Relations: one per model relation, carrying its provenance, with a crow's foot per many end.
  const rels = mk.inner.split('<g class="rel ').slice(1);
  assert.equal(rels.length, model.relations.length);
  for (const [i, r] of model.relations.entries()) assert.match(rels[i], new RegExp(`^prov-${r.provenance} kind-${r.kind}`));
  assert.deepEqual(V.manyEnds('1-n'), { from: true, to: false });
  assert.deepEqual(V.manyEnds('n-m'), { from: true, to: true });
  assert.deepEqual(V.manyEnds('1-1'), { from: false, to: false });
  const foot = V.crowFoot([100, 50], [140, 50], true);
  assert.match(foot, /^M112,56 L100,50 L112,44$/, 'three-pronged foot at the end point');
  assert.match(V.crowFoot([100, 50], [140, 50], false), /^M110,56 L110,44$/, 'a bar for one');
  // The scene has no NaN anywhere: every coordinate of the markup is finite.
  assert.doesNotMatch(mk.inner, /NaN|undefined|Infinity/);
});

test('v3 the CRUD matrix has one cell per golden access row, carrying its node, entity and ops, and click-through headers', () => {
  const html = V.crudHtml(model);
  const cells = [...html.matchAll(/<td class="cell" data-node="([^"]+)" data-entity="([^"]+)" data-ops="([A-Z]+)">/g)].map((m) => ({ node: m[1], entity: m[2], ops: m[3] }));
  assert.equal(cells.length, model.access.length, 'one cell per access row');
  for (const a of model.access) {
    const c = cells.find((x) => x.node === a.node && x.entity === a.entity);
    assert.ok(c, `no cell for ${a.node} on ${a.entity}`);
    assert.equal(c.ops, a.ops, `${a.node} on ${a.entity}: ops`);
    const held = [...html.matchAll(new RegExp(`data-node="${a.node}" data-entity="${a.entity}"[^>]*>(.*?)</td>`, 'g'))][0][1];
    for (const l of 'CRUD') assert.equal(held.includes(`op-${l.toLowerCase()}">${l}<`), a.ops.includes(l), `${a.node} on ${a.entity}: letter ${l}`);
  }
  // Columns are all entities, rows the nodes with access rows; both are buttons that open the node or entity.
  for (const e of model.entities) assert.ok(html.includes(`<button class="lnk" data-entity="${e.id}">`), `no column button for ${e.id}`);
  for (const n of new Set(model.access.map((a) => a.node))) assert.ok(html.includes(`<button class="lnk" data-node="${n}">`), `no row button for ${n}`);
  assert.equal([...html.matchAll(/<tr><th scope="row">/g)].length, new Set(model.access.map((a) => a.node)).size);
  // A pair named twice is one cell with the union of its ops.
  const dup = { ...model, access: [{ node: 'order-service', entity: 'orders', ops: 'R', evidence: [] }, { node: 'order-service', entity: 'orders', ops: 'UC', evidence: [] }] };
  assert.equal(V.crudMatrix(dup).cells.get('order-service\u0000orders').ops, 'CRU');
});

test('v4 evidence chips link to repoUrl/blob/<commit>/<path>#L<start>-L<end> and degrade to plain code without a repo', () => {
  const { repoUrl, commit } = model.meta;
  const all = [...model.nodes, ...model.edges, ...model.entities].flatMap((x) => x.evidence);
  assert.ok(all.length > 10);
  for (const ev of all) {
    const [a, b] = ev.lines.split('-');
    const want = `${repoUrl}/blob/${commit}/${ev.path}#L${a}${b ? `-L${b}` : ''}`;
    assert.equal(V.evidenceUrl(model.meta, ev.path, ev.lines), want);
    const chip = V.evidenceChipHtml(model.meta, ev.path, ev.lines);
    assert.ok(chip.includes(`href="${want}"`), `chip has no href ${want}: ${chip}`);
    assert.match(chip, /rel="noopener noreferrer"/);
    assert.ok(chip.includes(`${ev.path}:${ev.lines}`), 'chip text is path:lines');
  }
  assert.equal(V.evidenceUrl(model.meta, 'a/b.py', '7'), `${repoUrl}/blob/${commit}/a/b.py#L7`);
  assert.equal(V.evidenceUrl({ ...model.meta, repoUrl: `${repoUrl}///` }, 'a b/c#d.py', '1-2'), `${repoUrl}/blob/${commit}/a%20b/c%23d.py#L1-L2`, 'trailing slashes dropped, path segments encoded');
  for (const meta of [{ commit }, { repoUrl }, { repoUrl: 'javascript:alert(1)', commit }, { repoUrl: 'not a url', commit }]) {
    assert.equal(V.evidenceUrl(meta, 'a.py', '1-2'), null, `link built for ${JSON.stringify(meta)}`);
    assert.equal(V.evidenceChipHtml(meta, 'a.py', '1-2'), '<code>a.py:1-2</code>');
  }
  assert.doesNotMatch(V.evidenceChipHtml(model.meta, '"><img src=x>', '1-2'), /<img/, 'path is escaped');
  // The viewer script itself names no URL: links are built from the embedded repoUrl only.
  assert.doesNotMatch(clean.replace(/<script type="application\/json"[^>]*>[\s\S]*?<\/script>/g, ''), /https?:\/\//);
});

test('v5 the BFS path finder returns the shortest node path on the golden graph, with the edges it walked', () => {
  const ids = model.nodes.map((n) => n.id);
  // Independent reference: Floyd-Warshall hop counts over the undirected graph.
  const dist = new Map(ids.map((a) => [a, new Map(ids.map((b) => [b, a === b ? 0 : Infinity]))]));
  for (const e of model.edges) { dist.get(e.from).set(e.to, 1); dist.get(e.to).set(e.from, 1); }
  for (const k of ids) for (const i of ids) for (const j of ids) {
    const d = dist.get(i).get(k) + dist.get(k).get(j);
    if (d < dist.get(i).get(j)) dist.get(i).set(j, d);
  }
  let checked = 0;
  for (const a of ids) for (const b of ids) {
    const want = dist.get(a).get(b);
    const got = V.findPath(model.edges, a, b);
    if (want === Infinity) { assert.equal(got, null, `${a} to ${b} is not connected`); continue; }
    assert.ok(got, `no path ${a} to ${b}`);
    assert.equal(got.nodes[0], a); assert.equal(got.nodes.at(-1), b);
    assert.equal(got.nodes.length, want + 1, `${a} to ${b}: not the shortest (${got.nodes.length - 1} vs ${want} hops)`);
    assert.equal(got.edges.length, want);
    got.nodes.slice(1).forEach((n, i) => {
      const e = model.edges.find((x) => x.id === got.edges[i]);
      assert.ok(e, `edge ${got.edges[i]} is not in the model`);
      assert.ok((e.from === got.nodes[i] && e.to === n) || (e.to === got.nodes[i] && e.from === n), `edge ${e.id} does not join ${got.nodes[i]} and ${n}`);
    });
    checked++;
  }
  assert.ok(checked > ids.length * 10, 'the golden graph is mostly connected');
  assert.ok(dist.get('web-app').get('ops-db') >= 3, 'the golden pair is several hops apart');
  assert.deepEqual(V.findPath(model.edges, 'web-app', 'web-app'), { nodes: ['web-app'], edges: [] });
  assert.equal(V.findPath(model.edges, 'web-app', 'no-such-node'), null);
  // Directed mode follows the arrows only; a pure caller cannot be reached from its callee.
  assert.equal(V.findPath(model.edges, 'ops-db', 'web-app', { directed: true }), null);
  const fwd = V.findPath(model.edges, 'web-app', 'token-guard', { directed: true });
  assert.deepEqual(fwd && fwd.nodes, ['web-app', 'ingress-gw', 'token-guard'], 'the caller reaches the guard along the arrows');
  fwd.edges.forEach((id, i) => { const e = model.edges.find((x) => x.id === id); assert.equal(e.from, fwd.nodes[i]); assert.equal(e.to, fwd.nodes[i + 1]); });
  // Deterministic: the same call gives the same path.
  assert.deepEqual(V.findPath(model.edges, 'web-app', 'ops-db'), V.findPath(model.edges, 'web-app', 'ops-db'));
});

test('v6 search covers nodes, edges, entities and sequences; lineage runs from an entity through access rows and edges; trust crossings follow the outside flag', () => {
  const kinds = (q) => new Set(V.searchModel(model, q, 50).map((h) => h.kind));
  assert.ok(V.searchModel(model, 'orders', 50).some((h) => h.kind === 'entity' && h.id === 'orders'));
  assert.ok(kinds('orders').has('node') || kinds('orders').has('edge'));
  const seq = model.sequences[0];
  assert.ok(V.searchModel(model, seq.title, 5).some((h) => h.kind === 'sequence' && h.id === seq.id), 'sequence found by title');
  const edge = model.edges.find((e) => e.label);
  assert.ok(V.searchModel(model, edge.label, 50).some((h) => h.kind === 'edge' && h.id === edge.id), 'edge found by label');
  const node = model.nodes[0];
  assert.ok(V.searchModel(model, node.title.toUpperCase(), 50).some((h) => h.kind === 'node' && h.id === node.id), 'case-insensitive');
  assert.deepEqual(V.searchModel(model, '   ', 5), []);
  assert.deepEqual(V.searchModel(model, 'zzzz-nothing-matches', 5), []);
  assert.equal(V.searchModel(model, 'a', 3).length, 3, 'limit honoured');

  const lin = V.lineageOf(model, 'shipments', 2);
  const accessors = model.access.filter((a) => a.entity === 'shipments').map((a) => a.node);
  assert.equal(lin.store, model.entities.find((e) => e.id === 'shipments').store);
  for (const n of [lin.store, ...accessors]) assert.ok(lin.nodes.includes(n), `lineage lacks ${n}`);
  for (const id of lin.edges) {
    const e = model.edges.find((x) => x.id === id);
    assert.ok(lin.nodes.includes(e.from) && lin.nodes.includes(e.to), `lineage edge ${id} leaves the lineage nodes`);
  }
  assert.ok(lin.nodes.length > accessors.length + 1, 'callers upstream of the accessors are included');
  assert.equal(V.lineageOf(model, 'no-such-entity'), null);
  assert.ok(V.lineageOf(model, 'shipments', 0).nodes.length <= lin.nodes.length);

  const zoneById = Object.fromEntries(model.zones.map((z) => [z.id, z]));
  assert.equal(V.crossesTrust('zb-web', 'zg-ingress', zoneById), true, 'inside to outside crosses');
  assert.equal(V.crossesTrust('zs-api', 'zs-worker', zoneById), false, 'same root zone does not');
  assert.equal(V.crossesTrust('zs-api', 'zd-stores', zoneById), false, 'two inside zones do not');
  const rects = Object.fromEntries(model.zones.map((z) => [z.id, layout.graph.zones[z.id]]));
  const tb = V.trustBoundaries(model.zones, rects, zoneById);
  assert.equal(tb.length, model.zones.filter((z) => z.parent === undefined).length, 'one enclosure per top-level zone');
  assert.deepEqual(tb.filter((b) => !b.trusted).map((b) => b.zone).sort(), model.zones.filter((z) => z.outside).map((z) => z.id).sort());
});

test('v7 a view picks its renderer from kind when present, and falls back to the id/title name regex without kind', () => {
  // A neutral id and title: only kind can say which renderer this is.
  assert.equal(V.viewRole({ id: 'zones-overview', title: 'Zones overview', kind: 'trust' }), 'trust');
  assert.equal(V.viewRole({ id: 'zones-overview', title: 'Zones overview', kind: 'deployment' }), 'deployment');
  assert.equal(V.viewRole({ id: 'zones-overview', title: 'Zones overview', kind: 'graph' }), 'graph');
  // kind wins over a name that would match the regex.
  assert.equal(V.viewRole({ id: 'trust-boundaries', title: 'Trust boundaries', kind: 'graph' }), 'graph');
  assert.equal(V.viewRole({ id: 'release-plan', title: 'Release', kind: 'trust' }), 'trust');
  // Without kind the regex fallback is unchanged.
  assert.equal(V.viewRole({ id: 'trust-boundaries', title: 'Boundaries' }), 'trust');
  assert.equal(V.viewRole({ id: 'release', title: 'Release topology' }), 'deployment');
  assert.equal(V.viewRole({ id: 'zones-overview', title: 'Zones overview' }), 'graph');
});

test('v8 a figure that would fit below the legibility floor opens at the floor (scrolling), one that fits above it opens fitted, and Fit stays available', () => {
  const floor = V.FIG_MIN_SCALE;
  // The floor comes from a minimum drawn font, not a fixed 0.5: the smallest svg text at the floor is still readable.
  assert.ok(V.MIN_FONT_PX >= 9 && V.MIN_FONT_PX <= 10, `the minimum drawn font is about 9-10 px (got ${V.MIN_FONT_PX})`);
  assert.ok(floor * V.SMALLEST_FIG_FONT >= V.MIN_FONT_PX - 1e-9, `floor ${floor} x smallest font ${V.SMALLEST_FIG_FONT} is below ${V.MIN_FONT_PX} px`);
  assert.ok(floor >= 0.85 && floor <= 0.95, `the legibility floor is about 0.85-0.95 (got ${floor})`);
  // SMALLEST_FIG_FONT is honest: no svg text rule in viewer.css draws smaller than it.
  const css = readFileSync(fileURLToPath(new URL('../assets/viewer/viewer.css', import.meta.url)), 'utf8');
  const svgText = /\.(?:node \.(?:nt|ns)|elabel text|msg \.(?:mt|numt)|participant \.(?:pt|ps)|bdt|frag text|note text)\{[^}]*font-size:([\d.]+)px/g;
  const sizes = [...css.matchAll(svgText)].map((m) => Number(m[1]));
  assert.ok(sizes.length >= 8, `found the svg text size rules (got ${sizes.length})`);
  assert.ok(Math.min(...sizes) >= V.SMALLEST_FIG_FONT, `an svg text rule draws at ${Math.min(...sizes)} user units, below ${V.SMALLEST_FIG_FONT}`);
  // A wide figure in a 400 px container: whole-drawing fit would be 400/1600 = 0.25, below the floor.
  const wide = V.figureScale(1600, 400);
  assert.equal(wide.fit, 0.25, 'the fit scale is still computed');
  assert.ok(wide.scale >= floor, `opens at ${wide.scale}, below the floor ${floor}`);
  assert.equal(wide.scale, floor);
  assert.equal(wide.scrolls, true, 'the floor scale needs sideways scrolling');
  assert.equal(wide.fitted, false);
  // Across many narrow widths the opening scale is never below the floor.
  for (const w of [200, 320, 400, 480, 600]) for (const nat of [900, 1200, 1600, 2400]) {
    assert.ok(V.figureScale(nat, w).scale >= floor, `${nat} in ${w}: below the floor`);
  }
  // A figure that fits above the floor still opens fitted, with no scrolling.
  const ok = V.figureScale(420, 400);
  assert.equal(ok.scale, 400 / 420);
  assert.equal(ok.fitted, true);
  assert.equal(ok.scrolls, false);
  // A figure narrower than its container is never enlarged.
  assert.equal(V.figureScale(300, 400).scale, 1);
  assert.equal(V.figureScale(300, 400).scrolls, false);
  // Fit stays available: the Fit scale is the true fit. That the Fit and 100% buttons are built for every figure is read from
  // the built DOM in a real browser (v93: two [data-scale] buttons in the figure's control row), not from the script's text.
  assert.equal(V.figureScale(1600, 400).fit, 0.25);
});

// ---------------------------------------------------------------------------------------------
// P13.11: the flow player. A sequence whose participants carry `node` can be played on the architecture graph: one
// frame per message, the two nodes and the edge between them lit, the rest dimmed. The pure parts are tested here;
// the DOM glue only calls them.

const seqOf = (id) => model.sequences.find((s) => s.id === id);
const placeOrder = seqOf('place-order');
const messages = (s) => s.steps.filter((st) => Array.isArray(st.m));

test('v9 flowFrames makes one frame per message of a node-linked sequence: its title and detail, the nodes its two participants point at, and the model edge between them when there is one', () => {
  const frames = V.flowFrames(model, placeOrder);
  const msgs = messages(placeOrder);
  assert.equal(frames.length, msgs.length, 'one frame per message, fragments and notes make none');
  const nodeOf = Object.fromEntries(placeOrder.participants.map((p) => [p.id, p.node]));
  let withEdge = 0;
  frames.forEach((f, i) => {
    const m = msgs[i];
    assert.equal(f.title, m.t);
    assert.equal(f.detail, m.d);
    assert.equal(f.step, placeOrder.steps.indexOf(m), 'the frame knows its step, for the diagram');
    assert.deepEqual(f.nodes, [...new Set(m.m.map((p) => nodeOf[p]))], `frame ${i}: the nodes are the participants' nodes, once each`);
    if (f.edge === null) {
      const joined = model.edges.some((e) => (e.from === f.nodes[0] && e.to === f.nodes[1]) || (e.to === f.nodes[0] && e.from === f.nodes[1]));
      assert.equal(f.nodes.length < 2 || !joined, true, `frame ${i}: an edge joins ${f.nodes} but none was found`);
    } else {
      const e = model.edges.find((x) => x.id === f.edge);
      assert.ok(e, `edge ${f.edge} is not in the model`);
      assert.ok(f.nodes.includes(e.from) && f.nodes.includes(e.to), `frame ${i}: edge ${e.id} does not join ${f.nodes}`);
      withEdge++;
    }
  });
  assert.ok(withEdge >= 3, `the golden flow walks several real edges (got ${withEdge})`);
  // a self-message lights its one node and no edge
  const self = frames[msgs.findIndex((m) => m.m[0] === m.m[1])];
  assert.equal(self.nodes.length, 1);
  assert.equal(self.edge, null);
  // a model edge drawn the other way still joins a returning message
  const back = V.flowFrames({ ...model, sequences: [] }, { participants: [{ id: 'a', label: 'a', node: 'web-app' }, { id: 'b', label: 'b', node: 'ingress-gw' }], steps: [{ m: ['b', 'a'], k: 'api', t: 'back', d: '', r: [] }] });
  const e = model.edges.find((x) => x.from === 'web-app' && x.to === 'ingress-gw');
  assert.ok(e, 'the golden has web-app > ingress-gw');
  assert.equal(back[0].edge, e.id);
  // no participant node: nothing to play, so no player is offered
  const plain = { participants: placeOrder.participants.map(({ node, ...p }) => p), steps: placeOrder.steps };
  assert.equal(V.flowFrames(model, plain), null);
  // a node that is not in the model is ignored, never lit
  const ghost = V.flowFrames(model, { participants: [{ id: 'a', label: 'a', node: 'no-such-node' }, { id: 'b', label: 'b', node: 'web-app' }], steps: [{ m: ['a', 'b'], k: 'call', t: 't', d: 'd', r: [] }] });
  assert.deepEqual(ghost[0].nodes, ['web-app']);
  assert.equal(V.flowFrames(model, { participants: [{ id: 'a', label: 'a', node: 'no-such-node' }], steps: [] }), null);
});

test('v10 flowMarks lights the current frame\'s nodes and edge and dims every other node and edge', () => {
  const frames = V.flowFrames(model, placeOrder);
  for (const f of frames) {
    const k = V.flowMarks(model, f);
    assert.deepEqual([...k.hotNodes].sort(), [...f.nodes].sort());
    assert.deepEqual(k.hotEdges, f.edge === null ? [] : [f.edge]);
    assert.deepEqual([...k.dimNodes].sort(), model.nodes.map((n) => n.id).filter((id) => !f.nodes.includes(id)).sort());
    assert.deepEqual([...k.dimEdges].sort(), model.edges.map((e) => e.id).filter((id) => id !== f.edge).sort());
    for (const id of k.hotNodes) assert.ok(!k.dimNodes.includes(id), 'a lit node is not dimmed');
  }
});

test('v11 next, previous, the arrow keys, Home and End move the frame and stop at the ends; play advances one frame and stops after the last', () => {
  const n = 5;
  assert.equal(V.flowMove(0, n, 'next'), 1);
  assert.equal(V.flowMove(4, n, 'next'), 4, 'next stops at the last frame');
  assert.equal(V.flowMove(3, n, 'prev'), 2);
  assert.equal(V.flowMove(0, n, 'prev'), 0, 'previous stops at the first frame');
  assert.equal(V.flowMove(2, n, 'first'), 0);
  assert.equal(V.flowMove(2, n, 'last'), 4);
  assert.equal(V.flowMove(2, n, 'nonsense'), 2);
  assert.deepEqual(['ArrowRight', 'ArrowDown', 'PageDown', 'ArrowLeft', 'ArrowUp', 'PageUp', 'Home', 'End', 'a', 'Enter'].map((k) => V.flowKeyAction(k)),
    ['next', 'next', 'next', 'prev', 'prev', 'prev', 'first', 'last', null, null]);
  assert.deepEqual(V.flowTick(1, n), { i: 2, done: false });
  assert.deepEqual(V.flowTick(3, n), { i: 4, done: true }, 'the tick that reaches the last frame stops the play');
  assert.deepEqual(V.flowTick(4, n), { i: 4, done: true });
  // a one-frame flow is already at its end
  assert.deepEqual(V.flowTick(0, 1), { i: 0, done: true });
  assert.ok(V.FLOW_TICK_MS >= 800 && V.FLOW_TICK_MS <= 3000, `a readable pace (${V.FLOW_TICK_MS} ms)`);
});

test('v12 the player adds nothing to the clean render before it is used: no overlay text or marker outside the script, and the script runs nothing from the model', () => {
  const body = clean.replace(/<script\b[\s\S]*?<\/script>/g, '').replace(/<style\b[\s\S]*?<\/style>/g, '');
  assert.doesNotMatch(body, /flow-?bar|flowbar|play on graph|class="[^"]*\bflow/i, 'player markup in the static HTML');
  assert.doesNotMatch(body, /\bflow-(?:hot|dim)\b/, 'a flow mark in the static HTML');
  const js = clean.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? [...clean.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].find((m) => !/application\/json/.test(m[1]))[2];
  assert.match(js, /Play on graph/, 'the control is built by the script');
  assert.doesNotMatch(js, /\beval\s*\(|new Function\s*\(|innerHTML\s*=\s*[a-z]*\.(?:title|detail|t|d)\b/, 'a model string is handed to the DOM raw');
  // a string of the model reaches the stepbox escaped
  const evil = V.flowFrames(model, { participants: [{ id: 'a', label: 'a', node: 'web-app' }, { id: 'b', label: 'b', node: 'ingress-gw' }], steps: [{ m: ['a', 'b'], k: 'api', t: '<img src=x onerror=alert(1)>', d: '</b><script>1</script>', r: [] }] });
  const html = V.flowStepHtml(evil[0], 0, 1);
  assert.doesNotMatch(html, /<img|<script/i, 'the step title and detail are escaped');
  assert.match(html, /&lt;img/);
});

test('v13 interaction-state parity: every interactive selector the sheet styles has a hover (and, for entities and nodes, a focus) rule that changes visuals only, never the box it sits in', () => {
  const css = readFileSync(fileURLToPath(new URL('../assets/viewer/viewer.css', import.meta.url)), 'utf8');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].split(',').map((s) => s.trim()), body: m[2] }));
  const GEOMETRY = /^(?:width|height|min-width|min-height|max-width|max-height|margin(?:-[a-z]+)?|padding(?:-[a-z]+)?|border-width|font-size|line-height|display|position|top|left|right|bottom|flex(?:-[a-z]+)?)$/;
  const stateRule = (subject, state) => rules.filter((r) => r.sel.some((s) => s === `${subject}:${state}` || s.startsWith(`${subject}:${state} `)));
  const subjects = [
    ['#qres li', ['hover']], ['.btn', ['hover']], ['.ent', ['focus-visible', 'hover']], ['.evchip', ['hover']], ['.fld', ['hover']],
    ['.ilink', ['hover']], ['.lnk', ['hover']], ['.node', ['focus-visible', 'hover']], ['.opb', ['hover']], ['.tab', ['hover']],
    ['a', ['hover']], ['nav.sections .navtab', ['hover']],
  ];
  for (const [subject, states] of subjects) {
    for (const state of states) {
      const found = stateRule(subject, state);
      assert.ok(found.length >= 1, `${subject}:${state} has no rule`);
      for (const r of found) {
        const decls = r.body.split(';').map((d) => d.trim()).filter(Boolean).map((d) => d.split(':')[0].trim());
        assert.ok(decls.length >= 1, `${subject}:${state} declares nothing`);
        for (const d of decls) assert.ok(!GEOMETRY.test(d), `${subject}:${state} changes ${d}, which moves the box`);
      }
    }
  }
  // the entity and node cards also lose the browser outline on plain focus, so :focus-visible is the one focus cue
  for (const s of ['.ent', '.node']) assert.ok(stateRule(s, 'focus').some((r) => /outline:none/.test(r.body)), `${s}:focus drops the outline`);
  // the player's own controls reuse the sheet's button states
  assert.match(css, /\.flowbar\b/, 'the player bar is styled');
  assert.ok(stateRule('.flowbar .btn', 'hover').length + stateRule('.btn', 'hover').length >= 1);
});

test('v14 every edge type of the schema has its own relation style, legend entry and colour in all three themes: depends, lineage and artifact do not fall back to the call style', () => {
  const css = readFileSync(fileURLToPath(new URL('../assets/viewer/viewer.css', import.meta.url)), 'utf8');
  const schema = JSON.parse(readFileSync(fileURLToPath(new URL('../schema/archmap-model.schema.json', import.meta.url)), 'utf8'));
  const types = schema.$defs.edge.properties.type.enum;
  for (const t of types) {
    assert.ok(V.REL[t], `REL has an entry for ${t}`);
    assert.equal(V.relOf(t), t, `${t} is not drawn as the fallback`);
    assert.ok(V.REL[t].label && typeof V.REL[t].w === 'number', `${t} has a label and a stroke width`);
    assert.match(css, new RegExp(`\\.t-${t}\\{--ec:var\\(--rel-${t}\\)\\}`), `${t} has its edge class`);
    assert.equal(css.split(new RegExp(`--rel-${t}:#[0-9A-Fa-f]{6}`)).length - 1, 3, `${t} has a colour in the light, dark-by-preference and dark-by-choice blocks`);
  }
  assert.equal(V.relOf('nonsense'), 'call', 'an unknown type still falls back to call');
  for (const t of ['depends', 'lineage', 'artifact']) {
    const same = Object.keys(V.REL).filter((k) => k !== t && V.REL[k].dash === V.REL[t].dash && V.REL[k].w === V.REL[t].w);
    assert.deepEqual(same, [], `${t} differs from every other type in dash or width`);
  }
});

// ---------------------------------------------------------------------------------------------
// P13.17: the flow player's DOM glue (flowEnter, flowApply, flowBar, the play timer, the document keydown handler,
// flowSync, flowExit) runs here against a minimal hand-written DOM stub: elements with classList, dataset, attributes,
// listeners, querySelector and innerHTML; fake timers; the real viewer script from the rendered golden HTML. The stub
// answers the architecture svg's queries from the model's own node and edge ids, so the marks the player puts on the
// graph can be read back. Zero dependencies; nothing here touches a browser.

class StubEl {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase(); this.doc = doc;
    this.cls = new Set(); this.attrs = {}; this.dataset = {}; this.children = []; this.listeners = {};
    this.hidden = false; this.disabled = false; this.textContent = ''; this.innerHTML = ''; this.id = '';
    this.parentNode = null; this.picked = new Map(); this.style = { setProperty() {}, removeProperty() {} }; this.clientWidth = 1000; this.value = '';
    const me = this;
    // the class attribute and classList are one list, as in a DOM: a class set by setAttribute is seen by classList and back
    const sync = () => { if ('class' in me.attrs || me.cls.size) me.attrs.class = [...me.cls].join(' '); };
    this.classList = { add: (...c) => { c.forEach((x) => me.cls.add(x)); sync(); }, remove: (...c) => { c.forEach((x) => me.cls.delete(x)); sync(); }, contains: (c) => me.cls.has(c), toggle: (c, on) => { ((on ?? !me.cls.has(c)) ? me.cls.add(c) : me.cls.delete(c)); sync(); } };
  }
  get className() { return [...this.cls].join(' '); }
  set className(v) { this.cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  // a data-* attribute is in dataset too, as in a DOM (BF8.15: the viewer's hover reads dataset.f / dataset.t of the lines it drew)
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = v; if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  dispatch(type, ev = {}) { (this.listeners[type] || []).forEach((fn) => fn(ev)); }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  insertBefore(c) { c.parentNode = this; this.children.push(c); return c; }
  focus() { this.doc.focused = this; }
  closest() { return this; }
  getBoundingClientRect() { return { width: 1000, height: 600, left: 0, top: 0 }; }
  remove() {}
  contains() { return false; }
  get firstChild() { return this.children[0] ?? null; }
  get nextSibling() { return null; }
  // an element a script asked for by selector is made once and handed back every time: the stub's "found" element
  querySelector(sel) {
    if (!this.picked.has(sel)) {
      const e = new StubEl('div', this.doc);
      const act = /\[data-act="([a-z]+)"\]/.exec(sel); if (act) { e.tagName = 'BUTTON'; e.dataset.act = act[1]; }
      this.picked.set(sel, e);
    }
    return this.picked.get(sel);
  }
  querySelectorAll() { return []; }
}

// opts.canvas (BF9.28): give the architecture svg a scroll canvas (its parentNode) with a box, as the page has, so the viewer's
// camera wiring (wireCamera) runs on the stub too; without it the svg has no parent and wireCamera returns at once.
// Every other key of opts adds to the stub window (P20.5: the Explorer asks window.matchMedia whether the screen is wide).
function flowRig(script, html = clean, opts = {}) {
  const { canvas: withCanvas, ...win } = opts;
  const jsons = Object.fromEntries([...html.matchAll(/<script\b([^>]*application\/json[^>]*)>([\s\S]*?)<\/script>/g)].map((m) => [/\bid="([^"]+)"/.exec(m[1])[1], m[2]]));
  const doc = { focused: null, created: [], byId: new Map(), listeners: {}, tabs: [] };
  const timers = { list: [], next: 1 };
  const env = {
    setInterval: (fn, ms) => { const t = { id: timers.next++, fn, ms }; timers.list.push(t); return t.id; },
    clearInterval: (id) => { timers.list = timers.list.filter((t) => t.id !== id); },
    setTimeout: () => 0, clearTimeout: () => {}, location: { hash: '' }, history: { replaceState() {} }, CSS: { escape: (s) => String(s) },
  };
  const svg = new StubEl('svg', doc); svg.namespaceURI = 'svg-ns'; svg.id = 'arch';
  let canvas = null;
  if (withCanvas) {
    canvas = new StubEl('div', doc); canvas.cls.add('fig-scroll');
    Object.assign(canvas, { offsetWidth: 1000, offsetHeight: 600, clientHeight: 600, clientLeft: 0, clientTop: 0, scrollLeft: 0, scrollTop: 0, scrollWidth: 1000, scrollHeight: 600 });
    canvas.appendChild(svg);
  }
  const marked = []; // the nodes, edges and edge labels the player may light
  for (const n of model.nodes) { const e = new StubEl('g', doc); e.cls.add('node'); e.dataset.id = n.id; marked.push(e); }
  model.edges.forEach((x, i) => { const e = new StubEl('g', doc); e.cls.add('edge'); e.dataset.id = x.id; e.dataset.i = String(i); marked.push(e); const l = new StubEl('text', doc); l.cls.add('elabel'); l.dataset.i = String(i); marked.push(l); });
  const nodeEl = (id) => marked.find((e) => e.cls.has('node') && e.dataset.id === id);
  const hotIds = () => marked.filter((e) => e.cls.has('flow-hot')).map((e) => `${[...e.cls].filter((c) => c !== 'flow-hot')[0]}:${e.dataset.id ?? e.dataset.i}`).sort();
  const matches = (e, sel) => (sel === '.flow-hot' ? e.cls.has('flow-hot') : sel === '.edge' ? e.cls.has('edge') : (m => m && e.cls.has('node') && e.dataset.id === m[1])(/^\.node\[data-id="(.*)"\]$/.exec(sel)) || (m => m && e.cls.has('elabel') && e.dataset.i === m[1])(/^\.elabel\[data-i="(.*)"\]$/.exec(sel)));
  svg.querySelectorAll = (sel) => marked.filter((e) => matches(e, sel));
  svg.querySelector = (sel) => svg.querySelectorAll(sel)[0] ?? null;
  doc.byId.set('arch', svg);
  const document = {
    getElementById(id) {
      if (id in jsons) { const j = new StubEl('script', doc); j.textContent = jsons[id]; return j; }
      if (!doc.byId.has(id)) { const e = new StubEl('div', doc); e.id = id; e.parentNode = new StubEl('div', doc); doc.byId.set(id, e); }
      return doc.byId.get(id);
    },
    createElement(tag) { const e = new StubEl(tag, doc); doc.created.push(e); return e; },
    createElementNS(ns, tag) { return new StubEl(tag, doc); },
    querySelector(sel) {
      const m = /^#navlist \[data-tab="([a-z]+)"\]$/.exec(sel);
      if (!m) return null;
      if (!doc.navs) doc.navs = {};
      return (doc.navs[m[1]] ||= Object.assign(new StubEl('button', doc), { dataset: { tab: m[1] } }));
    },
    querySelectorAll(sel) {
      if (sel !== '#seqtabs .tab') return [];
      if (!doc.tabs.length) for (const s of model.sequences) { const b = new StubEl('button', doc); b.dataset.seq = s.id; doc.tabs.push(b); }
      return doc.tabs;
    },
    addEventListener(type, fn) { (doc.listeners[type] ||= []).push(fn); },
    documentElement: new StubEl('html', doc), body: new StubEl('body', doc),
  };
  const mod = { exports: {} };
  new Function('module', 'document', 'window', ...Object.keys(env), script)(mod, document, { addEventListener() {}, innerWidth: 1280, innerHeight: 800, ...win }, ...Object.values(env));
  const key = (k, extra = {}) => {
    const ev = { key: k, defaultPrevented: false, target: new StubEl('body', doc), preventDefault() { this.defaultPrevented = true; }, ...extra };
    (doc.listeners.keydown || []).forEach((fn) => fn(ev));
    return ev;
  };
  const clickBar = (bar, act) => { const b = bar.querySelector(`[data-act="${act}"]`); bar.dispatch('click', { target: { closest: () => b } }); return b; };
  return { doc, timers, svg, canvas, marked, nodeEl, hotIds, key, clickBar, playBtn: () => doc.created.find((e) => e.id === 'seqplay'), bar: () => doc.created.find((e) => e.className.split(' ').includes('flowbar')) };
}

// Plays place-order on the stub and asserts what a person sees at each step; throws an AssertionError the moment
// the glue does not do what the player promises.
function driveFlow(script) {
  const frames = V.flowFrames(model, placeOrder);
  const last = frames.length - 1;
  const hotNodes = (f) => f.nodes.map((n) => `node:${n}`);
  const r = flowRig(script);
  const play = r.playBtn();
  assert.ok(play, 'the script builds the Play on graph control');
  assert.equal(play.hidden, false, 'a node-linked sequence is offered the player');
  assert.equal(r.bar(), undefined, 'no bar exists before the player is used');
  assert.deepEqual(r.hotIds(), [], 'nothing is lit before the player is used');

  // enter: the first frame is lit, the bar opens, the graph tab is shown, previous is off and next is on
  play.dispatch('click');
  const bar = r.bar();
  assert.ok(bar, 'entering builds the flow bar');
  assert.equal(bar.hidden, false, 'the bar is open');
  assert.ok(r.svg.cls.has('flowing'), 'the graph is marked as flowing');
  const lit = () => r.hotIds().filter((x) => x.startsWith('node:'));
  assert.deepEqual(lit(), hotNodes(frames[0]).sort(), 'the first frame lights its nodes');
  const stepbox = () => bar.querySelector('.stepbox');
  assert.match(stepbox().innerHTML, new RegExp(frames[0].title.replace(/[^\w ]/g, '.').slice(0, 12)), 'the stepbox shows the first message');
  assert.equal(r.doc.byId.get('architecture').hidden, false, 'the graph tab is shown');
  assert.match(stepbox().className, /\bt-[a-z]+\b/, 'the stepbox carries the relation class');
  assert.equal(bar.querySelector('[data-act="prev"]').disabled, true, 'previous is off on the first frame');
  assert.equal(bar.querySelector('[data-act="next"]').disabled, false);
  assert.equal(bar.querySelector('.flowname').textContent, placeOrder.title, 'the bar names the sequence');
  assert.equal(r.doc.focused, bar.querySelector('[data-act="play"]'), 'focus moves to the Play button');

  // next: the lit step moves on and the old step's marks go
  r.clickBar(bar, 'next');
  assert.deepEqual(lit(), hotNodes(frames[1]).sort(), 'next lights the second frame');
  assert.deepEqual(r.hotIds().filter((x) => x.startsWith('edge:')), frames[1].edge === null ? [] : [`edge:${frames[1].edge}`], 'the frame edge is lit, and only it');
  assert.equal(bar.querySelector('[data-act="prev"]').disabled, false, 'previous is on after a step');
  // every frame, in turn: its nodes and its edge lit and nothing else, so a frame with an edge shows it
  const edgesLit = () => r.hotIds().filter((x) => x.startsWith('edge:') || x.startsWith('elabel:'));
  for (let i = 2; i <= last; i++) {
    r.key('ArrowRight');
    assert.deepEqual(lit(), hotNodes(frames[i]).sort(), `frame ${i}: its nodes are lit`);
    assert.equal(edgesLit().some((x) => x.startsWith('edge:')), frames[i].edge !== null, `frame ${i}: its edge is lit exactly when it has one`);
  }
  assert.ok(frames.some((f) => f.edge !== null), 'place-order walks real edges');
  r.key('Home'); r.clickBar(bar, 'next');

  // the keys, while the player is open: handled keys are prevented, the others are left alone
  assert.equal(r.key('ArrowLeft').defaultPrevented, true);
  assert.deepEqual(lit(), hotNodes(frames[0]).sort(), 'ArrowLeft goes back one frame');
  assert.equal(r.key('End').defaultPrevented, true);
  assert.deepEqual(lit(), hotNodes(frames[last]).sort(), 'End jumps to the last frame');
  assert.equal(bar.querySelector('[data-act="next"]').disabled, true, 'next is off on the last frame');
  assert.equal(r.key('Home').defaultPrevented, true);
  assert.deepEqual(lit(), hotNodes(frames[0]).sort(), 'Home jumps to the first frame');
  assert.equal(r.key('PageDown').defaultPrevented, true);
  assert.deepEqual(lit(), hotNodes(frames[1]).sort(), 'PageDown steps forward');
  assert.equal(r.key('x').defaultPrevented, false, 'an unrelated key is not swallowed');
  assert.equal(r.key('ArrowRight', { ctrlKey: true }).defaultPrevented, false, 'a modified key is left to the browser');
  assert.equal(r.key('ArrowRight', { target: new StubEl('input', r.doc) }).defaultPrevented, false, 'typing in a field is left alone');
  assert.deepEqual(lit(), hotNodes(frames[1]).sort(), 'none of those moved the frame');
  r.clickBar(bar, 'prev');

  // play: one frame per tick at the viewer's pace, Pause while it runs, the timer gone after the last frame
  assert.equal(r.timers.list.length, 0, 'no timer runs before Play');
  r.clickBar(bar, 'play');
  assert.equal(r.timers.list.length, 1, 'Play starts one timer');
  assert.equal(r.timers.list[0].ms, V.FLOW_TICK_MS);
  assert.equal(bar.querySelector('[data-act="play"]').textContent, 'Pause');
  r.timers.list[0].fn();
  assert.deepEqual(lit(), hotNodes(frames[1]).sort(), 'a tick advances one frame');
  r.clickBar(bar, 'play');
  assert.equal(r.timers.list.length, 0, 'Pause stops the timer');
  assert.equal(bar.querySelector('[data-act="play"]').textContent, 'Play');
  r.clickBar(bar, 'play');
  for (let i = 1; i < last; i++) r.timers.list[0].fn();
  assert.deepEqual(lit(), hotNodes(frames[last]).sort(), 'ticks reach the last frame');
  assert.equal(r.timers.list.length, 0, 'the tick that reaches the last frame stops the timer');
  assert.equal(bar.querySelector('[data-act="play"]').textContent, 'Replay');

  // exit on Escape: the marks go, the bar closes, the sequences tab is back on the step the player stopped at, and the keys are free again
  const esc = r.key('Escape');
  assert.equal(esc.defaultPrevented, true, 'Escape is handled while the player is open');
  assert.equal(bar.hidden, true, 'the bar closes');
  assert.equal(r.svg.cls.has('flowing'), false, 'the graph is no longer flowing');
  assert.deepEqual(r.hotIds(), [], 'no mark is left on the graph');
  assert.equal(r.doc.byId.get('sequences').hidden, false, 'the sequences tab is shown again');
  assert.equal(r.doc.byId.get('architecture').hidden, true);
  assert.match(r.doc.byId.get('stepbox').innerHTML, new RegExp(`Step ${last + 1} of`), 'the sequence view is back on the last step');
  assert.equal(r.key('ArrowRight').defaultPrevented, false, 'a closed player lets the arrow keys through');
  assert.equal(r.key('Escape').defaultPrevented, false);

  // enter again, leave by the Back button, enter again and change sequence: flowSync closes the player
  play.dispatch('click');
  assert.equal(bar.hidden, false, 'the same bar reopens');
  assert.deepEqual(lit(), hotNodes(frames[last]).sort(), 'the player starts at the step the sequence view was on');
  r.clickBar(bar, 'exit');
  assert.equal(bar.hidden, true, 'the Back button closes the player');
  assert.deepEqual(r.hotIds(), []);
  play.dispatch('click');
  assert.equal(bar.hidden, false);
  r.doc.tabs.find((b) => b.dataset.seq === 'rate-quote').dispatch('click');
  assert.equal(bar.hidden, true, 'selecting another sequence closes the player');
  assert.deepEqual(r.hotIds(), [], 'and clears its marks');
  assert.equal(play.hidden, false, 'the other node-linked sequence is still offered the player');
  return r;
}

test('v15 the flow player\'s glue, on a minimal DOM stub: enter lights the first frame, next, the keys and a play tick move the lit step, Escape, the Back button and a sequence change close it', () => {
  driveFlow(viewerScriptOf(clean));
});

test('v16 the flow player test can fail: a viewer whose glue is broken in any of five places is caught by it', () => {
  const src = viewerScriptOf(clean);
  const breaks = {
    'the first frame is not lit': ['n.classList.add("flow-hot")', 'n.classList.add("flow-hotx")'],
    'an arrow key is not prevented': ['if (action){ ev.preventDefault(); flowGo(action); }', 'if (action){ flowGo(action); }'],
    'the last tick leaves the timer running': ['if (t.done) flowStopTimer();', ''],
    'exit leaves the bar open': ['if (flow.bar) flow.bar.hidden = true;', ''],
    'a sequence change leaves the player open': ['if (flow.frames && (!frames || seqState.id !== flow.seqId)) flowExit(false);', ''],
  };
  assert.doesNotThrow(() => driveFlow(src), 'the unbroken viewer passes');
  for (const [what, [from, to]] of Object.entries(breaks)) {
    assert.ok(src.includes(from), `the viewer no longer has the text this case breaks (${what})`);
    assert.throws(() => driveFlow(src.replace(from, to)), assert.AssertionError, `broken (${what}) was not caught`);
  }
});

// BF3.5: an inferred edge must not read as a verified one
const cssText = readFileSync(fileURLToPath(new URL('../assets/viewer/viewer.css', import.meta.url)), 'utf8');
const jsText = readFileSync(fileURLToPath(new URL('../assets/viewer/viewer.js', import.meta.url)), 'utf8');

test('v17 an inferred edge is drawn with a dash pattern of its own for every relation type (solid types turn dashed, dashed types change pattern) and stays dashed with its type colour', () => {
  assert.equal(typeof V.edgeDash, 'function', 'the viewer exports edgeDash(type, inferred)');
  for (const [k, ty] of Object.entries(V.REL)) {
    assert.equal(V.edgeDash(ty, false), ty.dash, `${k}: a verified edge keeps the type dash`);
    const inf = V.edgeDash(ty, true);
    assert.ok(inf, `${k}: an inferred edge is dashed`);
    assert.notEqual(inf, ty.dash, `${k}: an inferred edge differs from the verified one of its own type`);
    assert.match(inf, /^\d+(\.\d+)?( \d+(\.\d+)?)+$/, `${k}: a valid dasharray`);
  }
  // solid types borrow the same "long dash" as .rel.prov-inferred
  assert.equal(V.edgeDash(V.REL.api, true), '7 4');
});

test('v18 the edge drawing applies the inferred dash, the sheet fades inferred edges well past a trace and does not override the dash with a CSS dasharray, and the legend explains it', () => {
  assert.match(jsText, /"stroke-dasharray":edgeDash\(ty, e\.confidence === "inferred"\)/, 'the line path takes edgeDash');
  const rule = cssText.match(/\.edge\.inferred \.ln\{([^}]*)\}/);
  assert.ok(rule, 'an .edge.inferred .ln rule exists');
  const op = rule[1].match(/opacity:([\d.]+)/);
  assert.ok(op && Number(op[1]) <= 0.7, 'inferred edges are visibly fainter than the .78 slight change');
  assert.ok(!/stroke-dasharray/.test(rule[1]), 'a CSS dasharray would beat the per-type attribute and erase the type pattern');
  assert.match(jsText, /class="iek"/, 'the legend has an inferred-edge key');
  assert.match(jsText, /Inferred edge \(fainter, dashed, open arrowhead\)/, 'the legend names every cue that is drawn, the open arrowhead included');
  assert.match(cssText, /\.iek i\{[^}]*dashed/, 'the key swatch is dashed');
  const key = viewerScriptOf(clean);
  assert.ok(key.includes('iek'), 'the inline script carries the key');
});

// BF3.8: the dash alone cannot carry "inferred" (nine types already have a dash and only lengthen it); an open arrowhead
// is drawn for every relation type, independent of its dasharray.
const drawnGraph = (html = clean) => {
  const r = flowRig(viewerScriptOf(html), html);
  const all = (el) => [el, ...el.children.flatMap(all)];
  return all(r.svg);
};

test('v19 every relation type has a hollow arrowhead of its own for inferred edges, distinct from the solid verified one, whatever its dash', () => {
  assert.equal(typeof V.edgeMarkerId, 'function', 'the viewer exports edgeMarkerId(prefix, type, inferred)');
  const els = drawnGraph();
  const markers = new Map(els.filter((e) => e.tagName === 'MARKER').map((m) => [m.attrs.id, m]));
  for (const k of Object.keys(V.REL)) {
    const plain = V.edgeMarkerId('arch', k, false), open = V.edgeMarkerId('arch', k, true);
    assert.equal(plain, `arch-m-${k}`, `${k}: a verified edge keeps its solid arrowhead`);
    assert.notEqual(open, plain, `${k}: an inferred edge points with another marker`);
    const m = markers.get(open);
    assert.ok(m, `${k}: the open arrowhead ${open} is defined in the svg defs`);
    const head = m.children[0];
    assert.ok(head && /\bmki\b/.test(head.attrs.class) && head.attrs.class.split(' ').includes(`t-${k}`), `${k}: the open arrowhead is a hollow .mki path in the type colour class`);
    assert.match(head.attrs.style, /fill:var\(--surface\);stroke:var\(--ec\)/, `${k}: hollow - surface fill, type-colour outline (inline, so the sheet needs no rule)`);
    assert.ok(/\bmk\b/.test(markers.get(plain).children[0].attrs.class), `${k}: the verified head is still the filled .mk`);
  }
});

test('v20 a drawn inferred edge points with the open arrowhead and a verified edge with the solid one', () => {
  const edges = drawnGraph().filter((e) => e.tagName === 'G' && /(^| )edge( |$)/.test(e.attrs.class ?? ''));
  const inferredIds = new Set(model.edges.filter((e) => e.confidence === 'inferred').map((e) => e.id));
  assert.ok(inferredIds.size > 0, 'the golden model has inferred edges');
  let inf = 0, ver = 0;
  for (const g of edges) {
    const ln = g.children.find((c) => /(^| )ln( |$)/.test(c.attrs.class ?? ''));
    const k = g.attrs['data-k'], mk = ln.attrs['marker-end'];
    if (inferredIds.has(g.attrs['data-id'])) { inf++; assert.equal(mk, `url(#arch-mi-${k})`, `${g.attrs['data-id']}: inferred edge uses the open head`); }
    else { ver++; assert.equal(mk, `url(#arch-m-${k})`, `${g.attrs['data-id']}: verified edge keeps the solid head`); }
  }
  assert.ok(inf > 0 && ver > 0, `drawn edges of both kinds were seen (${inf} inferred, ${ver} verified)`);
});

// BUG-16: a first real-project use reported the graph view "small and faded until hovered" after Fit. Reproduced in a real
// browser on the golden map (34 components, 9 zones): the faded half does not happen - nodes are at full opacity and the svg carries
// no focusing/flowing/pinning class after load, after Fit, after 100% and after a view switch. The small half is Fit doing what it
// says (the whole drawing), while the page OPENS at the legible floor. This case keeps both facts true in a real browser.
const SCENARIO_FIT = `
      clickBtn('#architecture .fig-scale [data-scale="fit"]'); snap('fit');
      clickBtn('#architecture .fig-scale [data-scale="full"]'); snap('full');
      document.querySelectorAll('#arch-tabs .tab').forEach(function(t, i){
        t.click(); snap('tab' + i);
        clickBtn('#architecture .fig-scale [data-scale="fit"]'); snap('tab' + i + 'fit');
      });`;
// the pointer rests on a component (the view is in its hover focus) while the view is switched without the pointer
// (keyboard, a search result, a redraw): the nodes the focus marked are gone, so nothing may stay faded because of them
const SCENARIO_STALE = `
      var tabs = document.querySelectorAll('#arch-tabs .tab');
      svg.querySelector('.node').dispatchEvent(new MouseEvent('mouseenter'));
      snap('hovered');
      tabs[1].click(); snap('switched');
      clickBtn('#architecture .fig-scale [data-scale="fit"]'); snap('switchedfit');
      tabs[0].click(); snap('back');`;
// BF4.15 (BUG-28-p5e): the page probe runs to its end inside page load, so --dump-dom never serialises a half-run probe; the flake
// was Chromium not starting. Under CPU load macOS Chrome exits 2 with the display-link error below
// (no flag tried - --use-gl=swiftshader, --disable-gpu-compositing, --headless=new, --use-angle - made it go away). That is an
// environment launch failure, not a probe result: only exit 2 with that exact error is launched again (a bounded
// number of times; the failures come in bursts). Any other exit, and every assertion about the probe's result, is never retried.
const CHROME_LAUNCH_ERROR = /CVDisplayLinkCreateWithCGDisplay failed/;
const CHROME_LAUNCHES = 5, CHROME_LAUNCH_PAUSE_MS = 1000, CHROME_TIMEOUT_MS = 60000;
function launchChrome(chrome, args) {
  let r;
  for (let launches = 1; ; launches++) {
    // --use-mock-keychain: macOS Chrome otherwise asks for a login keychain (a modal "keychain not found" when HOME is empty) and the
    // headless run hangs until the timeout (BUG-65-v3w)
    r = spawnSync(chrome, ['--use-mock-keychain', ...args], { encoding: 'utf8', timeout: CHROME_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 });
    const launchFailure = r.status === 2 && CHROME_LAUNCH_ERROR.test(r.stderr ?? '');
    if (!launchFailure || launches >= CHROME_LAUNCHES) return Object.assign(r, { launches });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CHROME_LAUNCH_PAUSE_MS); // a pause for the burst to pass
  }
}
// the exit assertion for a launched browser, worded by cause (BF4.31). A failed spawn (no pid, or ENOENT/EACCES; stderr and stdout null)
// is named by its error code and the browser path. A browser that started and then hit spawnSync's timeout (r.error.code ETIMEDOUT,
// r.signal the killSignal) is reported as a timeout, naming the limit and the signal; any other error after a start is "did not finish".
// A browser that ran is reported by its exit status and the head of its stderr
function assertBrowserRan(r, chrome) {
  if (r.error) {
    const code = r.error.code ?? r.error.name;
    const tail = `for ${chrome} after ${r.launches} launch(es)`;
    if (!r.pid || code === 'ENOENT' || code === 'EACCES') assert.fail(`browser could not be spawned: ${code} (${r.error.message}) ${tail}`);
    const why = code === 'ETIMEDOUT' ? `timed out after ${CHROME_TIMEOUT_MS} ms, killed by ${r.signal ?? 'a signal'}` : r.error.message;
    assert.fail(`browser did not finish: ${code} (${why}) ${tail}${r.stderr ? `: ${String(r.stderr).slice(0, 300)}` : ''}`);
  }
  assert.equal(r.status, 0, `browser exit ${r.status} after ${r.launches} launch(es): ${(r.stderr ?? '').slice(0, 300)}`);
}
// frameWidth (P20.5): headless Chrome will not open a window under 500px, so a narrower viewport is an iframe that wide in an
// outer page; the outer page copies the probe's result out of the frame in its own load event (a file:// frame is readable with
// --allow-file-access-from-files), still inside page load, so --dump-dom never serialises a half-run probe.
function probeInBrowser(html, chrome, scenario, windowSize = '1440,900', frameWidth = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'archmap-v21-'));
  try {
    const probe = `<script>(function(){
      var svg = document.getElementById('arch'), out = {};
      // BUG-90-ng0: read the settled state, not a frame of the .15s opacity/transform transitions: under machine load the
      // probe's style reads can land mid-transition. getAnimations() flushes style, so every transition the last change started
      // is listed; finishing them jumps each to its end value (other animation kinds, e.g. the flow loop, are left alone).
      function settle(){
        if (typeof document.getAnimations !== 'function') return;
        document.getAnimations().forEach(function(a){
          if (typeof CSSTransition !== 'undefined' && a instanceof CSSTransition) { try { a.finish(); } catch (e) {} }
        });
      }
      function snap(label){
        settle();
        var nodes = Array.prototype.slice.call(svg.querySelectorAll('.node'));
        var nb = nodes[0].querySelector('.nb').getBoundingClientRect();
        out[label] = { cls: svg.getAttribute('class') || '', mode: svg.dataset.scaleMode, nodes: nodes.length,
          ops: Array.from(new Set(nodes.map(function(n){ return getComputedStyle(n).opacity; }))), nbw: nb.width,
          nbnat: Number(nodes[0].querySelector('.nb').getAttribute('width')) };
      }
      function clickBtn(sel){ document.querySelector(sel).click(); }
      snap('load');
      ${scenario}
      var pre = document.createElement('pre'); pre.id = 'v21-result'; pre.textContent = JSON.stringify(out);
      document.body.appendChild(pre);
    })();</script>`;
    let file = join(dir, 'probe.html');
    writeFileSync(file, html.replace('</body>', probe + '</body>'));
    const extra = [];
    if (frameWidth > 0) {
      const outer = `<!doctype html><html><body style="margin:0"><iframe id="frame" src="probe.html" style="width:${frameWidth}px;height:${windowSize.split(',')[1]}px;border:0;display:block"></iframe><script>addEventListener('load', function () {
        var d = document.getElementById('frame').contentDocument, p = d && d.getElementById('v21-result'), o = document.createElement('pre');
        o.id = 'v21-result'; o.textContent = p ? p.textContent : JSON.stringify({ probeError: 'the framed probe reported nothing' }); document.body.appendChild(o); });</script></body></html>`;
      file = join(dir, 'outer.html');
      writeFileSync(file, outer);
      extra.push('--allow-file-access-from-files');
    }
    const r = launchChrome(chrome, ['--headless', '--disable-gpu', '--no-sandbox', ...extra, `--user-data-dir=${join(dir, 'profile')}`, `--window-size=${windowSize}`, '--dump-dom', pathToFileURL(file).href]);
    assertBrowserRan(r, chrome);
    const m = r.stdout.match(/<pre id="v21-result">([\s\S]*?)<\/pre>/);
    assert.ok(m, 'the probe reported nothing: the page script did not run to the end');
    return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
// every state in which a figure is meant to show at full contrast: nothing focused, no flow playing, nothing pinned
const atFullContrast = (s) => !/\b(focusing|flowing|pinning)\b/.test(s.cls) && s.ops.length === 1 && s.ops[0] === '1';

test('v21 a real browser: the 30-node graph opens legible (at or above the floor) and stays at full contrast after load, Fit, 100% and a view switch; a focused figure is what fades', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const res = probeInBrowser(clean, chrome, SCENARIO_FIT);
  assert.ok(res.load.nodes >= 30, `a map of about 30 components (${res.load.nodes})`);
  // opens at the legible floor: the node box is drawn at no less than FIG_MIN_SCALE of its 200px natural width
  assert.ok(res.load.nbw >= 200 * V.FIG_MIN_SCALE - 2, `opens at ${res.load.nbw}px per 200px node, below the floor ${V.FIG_MIN_SCALE}`);
  // BF9.1 (BUG-70): and never enlarged - no state draws the box wider than its layout width (one unit is one CSS px at 100%)
  for (const [label, s] of Object.entries(res)) assert.ok(s.nbw <= s.nbnat + 0.5, `${label}: the node box is drawn ${s.nbw}px wide, its layout width is ${s.nbnat}: magnified`);
  assert.notEqual(res.load.mode, 'fit', 'a wide map opens at the floor, not shrunk to the panel');
  for (const [label, s] of Object.entries(res)) assert.ok(atFullContrast(s), `${label}: faded or marked (class "${s.cls}", opacities ${s.ops})`);
  assert.equal(res.fit.mode, 'fit');
  assert.ok(res.fit.nbw < res.load.nbw, 'Fit is the whole drawing: smaller than the floor on a wide map, by design');
  assert.equal(res.full.mode, 'full');
  // the probe can see a fade: the same page with the figure marked as focused is reported as not at full contrast
  const forced = probeInBrowser(clean, chrome, `svg.classList.add('focusing'); snap('forced');`);
  assert.ok(!atFullContrast(forced.forced), 'a figure put in the focusing state is seen as faded by the probe');
});

test('v22 a real browser: switching the view while a component is hovered (pointer parked on the diagram, view switched from the keyboard) leaves the new view at full contrast, not faded until a component is hovered', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const res = probeInBrowser(clean, chrome, SCENARIO_STALE);
  assert.match(res.hovered.cls, /focusing/, 'the probe did hover a component');
  assert.ok(res.hovered.ops.includes('1'), 'the hovered component is at full contrast');
  for (const label of ['switched', 'switchedfit', 'back']) assert.ok(atFullContrast(res[label]), `${label}: still faded after the view switch (class "${res[label].cls}", opacities ${res[label].ops})`);
});

// BF4.7 (BUG-17): a node that stands for one large file is drawn as a monolith (dashed outline and a tag) and its detail
// panel says its inside is not mapped. The rows come from meta.sources (type "monolith"), written by merge.mjs.
const MONO_TEXT = 'monolith: inner structure not mapped: re-run with --profile balanced or --profile max, or refactor';
const NO_SUCH_PROFILE = /deep profile/i; // pipeline.mjs accepts only max, balanced and economy
const monoModel = () => {
  const m = JSON.parse(JSON.stringify(model));
  m.meta.sources = [...(m.meta.sources ?? []), { area: 'web', type: 'monolith', id: m.nodes[0].id, path: 'web/<app>.html', lines: 4200, note: 'x' }, { area: 'web', type: 'explorer', skipped: { count: 0, reasons: [] } }];
  return m;
};

test('v23 monolithRows reads the monolith rows of meta.sources by node id (none for a model without them) and the detail line carries the exact words with the path and line count escaped', () => {
  assert.equal(typeof V.monolithRows, 'function', 'the viewer exports monolithRows(model)');
  assert.deepEqual(V.monolithRows(model), {}, 'the golden model has no monolith row');
  assert.deepEqual(V.monolithRows({ meta: {} }), {});
  assert.deepEqual(V.monolithRows({}), {});
  const m = monoModel();
  const rows = V.monolithRows(m);
  assert.deepEqual(Object.keys(rows), [m.nodes[0].id]);
  const html = V.monolithNoteHtml(rows[m.nodes[0].id]);
  assert.ok(html.includes(MONO_TEXT), html);
  assert.ok(html.includes('web/&lt;app&gt;.html') && html.includes('4200'), `the file and its size are named, escaped: ${html}`);
  assert.ok(!html.includes('<app>'));
  assert.ok(V.monolithNoteHtml({ id: 'x' }).includes(MONO_TEXT), 'a row without path or lines still says it');
  assert.ok(!NO_SUCH_PROFILE.test(html), 'the advice names no profile that does not exist');
});

test('v24 the drawn graph marks a monolith node with a dashed outline and a tag, leaves every other node plain, and the detail panel code shows the line', () => {
  const m = monoModel();
  const html = renderHtml({ model: m, layout, mode: 'clean' });
  const all = (el) => [el, ...el.children.flatMap(all)];
  const nodes = drawnGraph(html).filter((e) => e.tagName === 'G' && /(^| )node( |$)/.test(e.attrs.class ?? ''));
  assert.ok(nodes.length > 1);
  const marked = nodes.filter((g) => /(^| )monolith( |$)/.test(g.attrs.class));
  assert.deepEqual(marked.map((g) => g.attrs['data-id']), [m.nodes[0].id]);
  const parts = all(marked[0]);
  assert.ok(parts.some((e) => /(^| )mono-tag( |$)/.test(e.attrs.class ?? '') && e.textContent === 'monolith'), 'a tag reading "monolith"');
  const nb = parts.find((e) => /(^| )nb( |$)/.test(e.attrs.class ?? ''));
  assert.ok(/(^| )monolith( |$)/.test(marked[0].attrs.class), 'the outline is dashed by the .monolith class (v25 checks the rule)');
  assert.ok(/not mapped/.test(marked[0].attrs['aria-label']), 'the label names it for a screen reader');
  for (const g of nodes.filter((x) => x !== marked[0])) {
    assert.ok(!all(g).some((e) => /mono-tag/.test(e.attrs.class ?? '') || e.attrs['stroke-dasharray']), `${g.attrs['data-id']} stays plain`);
    assert.ok(!/(^| )monolith( |$)/.test(g.attrs.class), `${g.attrs['data-id']} is not marked`);
  }
  assert.ok(viewerScriptOf(html).includes('monolithNoteHtml(MONO[id])'), 'the detail panel writes the line');
});

// BF4.11 (BUG-21-p5e): the monolith marker is styled by viewer.css like the other node states, not by SVG attributes.
test('v25 viewer.css styles the monolith marker (.node.monolith .nb dashed, .mono-tag, .d-mono, dark-safe) and the drawn monolith node carries no inline marker styling', () => {
  const rule = (sel) => { const m = cssText.match(new RegExp(`(^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`)); return m ? m[2] : null; };
  const nbRule = rule('.node.monolith .nb');
  assert.ok(nbRule && /stroke-dasharray\s*:\s*6 3/.test(nbRule), `.node.monolith .nb draws the dashed outline: ${nbRule}`);
  const tagRule = rule('.node.monolith .mono-tag');
  assert.ok(tagRule && /text-anchor\s*:\s*end/.test(tagRule), `.node.monolith .mono-tag is styled: ${tagRule}`);
  const dRule = rule('.d-mono');
  assert.ok(dRule && /var\(--/.test(dRule), `.d-mono is styled with theme variables: ${dRule}`);
  for (const r of [nbRule, tagRule, dRule]) assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgb\(/.test(r), `no literal colour, so light and dark both follow the theme: ${r}`);
  const html = renderHtml({ model: monoModel(), layout, mode: 'clean' });
  const all = (el) => [el, ...el.children.flatMap(all)];
  const g = drawnGraph(html).find((e) => e.tagName === 'G' && /(^| )monolith( |$)/.test(e.attrs.class ?? ''));
  assert.ok(g, 'a monolith node is drawn');
  for (const e of all(g)) {
    assert.ok(!('stroke-dasharray' in e.attrs), `${e.tagName} carries no stroke-dasharray attribute`);
    assert.ok(!('text-anchor' in e.attrs && /mono-tag/.test(e.attrs.class ?? '')), 'the tag carries no text-anchor attribute');
    assert.ok(!('style' in e.attrs), `${e.tagName} carries no style attribute`);
  }
  assert.ok(!/class="d-mono"[^>]*style=/.test(jsText), 'the detail line has no inline style');
});

// BF4.11: interaction-state parity - each interactive control has a hover rule (and focus where it is focusable), not only a rest rule.
test('v26 every interactive control in viewer.css has its own hover rule, and the focusable graph nodes and entities a focus rule too', () => {
  const hover = ['#qres li', '.btn', '.ent', '.evchip', '.fld', '.ilink', '.lnk', '.node', '.opb', '.tab', 'nav.sections .navtab', 'a'];
  for (const sel of hover) assert.ok(cssText.split('\n').some((l) => l.startsWith(sel + ':hover') || l.includes(',' + sel + ':hover') || l.includes(sel + ':hover ')), `${sel} has a :hover rule`);
  for (const sel of ['.ent', '.node']) assert.ok(cssText.includes(sel + ':focus-visible') && cssText.includes(sel + ':focus{'), `${sel} has focus rules`);
});

// BF4.14 (BUG-26-p5e): v13/v26 only read the sheet for a hover/focus rule. This case measures the effect in a real browser.
// A headless --dump-dom page has no pointer, so the state is mirrored: every style rule whose selector names :hover (or
// :focus / :focus-visible) gets a twin inserted right after it with the pseudo-class swapped for a plain class (same
// specificity, same source order, so the cascade between the state rules is unchanged), and the class is put on the control
// ALONE (no ancestor, no sibling). What changes in the computed style of the control and its own descendants (the .nb inside
// a .node, the code inside a .evchip) is therefore caused only by the state rules whose subject is that control. Everything
// runs synchronously inside the page's load, before --dump-dom serialises, so there is no timer to race.
function parityProbe(out) {
  var injected = document.createElement('style'); injected.textContent = '*{transition:none!important;animation:none!important}'; document.head.appendChild(injected);
  var STATE = { hover: { re: /:hover/g, cls: '__st_hover' }, focus: { re: /:focus-visible|:focus(?![-\w])/g, cls: '__st_focus' } };
  function splitTop(sel) { var parts = [], depth = 0, cur = ''; for (var i = 0; i < sel.length; i++) { var c = sel[i]; if (c === '(' || c === '[') depth++; if (c === ')' || c === ']') depth--; if (c === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += c; } parts.push(cur); return parts; }
  function twins(owner, st) {
    var list = owner.cssRules;
    for (var i = list.length - 1; i >= 0; i--) {
      var r = list[i];
      if (r.type === 1) {
        var kept = splitTop(r.selectorText).filter(function (s) { st.re.lastIndex = 0; return st.re.test(s); }).map(function (s) { return s.replace(st.re, '.' + st.cls); });
        if (kept.length) owner.insertRule(kept.join(',') + '{' + r.style.cssText + '}', i + 1);
      } else if (r.cssRules && r.type !== 7 && !(r.type === 4 && !matchMedia(r.conditionText).matches)) twins(r, st);
    }
  }
  // the page's own sheet; the injected one above has no state rule
  Array.prototype.forEach.call(document.styleSheets, function (sh) { twins(sh, STATE.hover); twins(sh, STATE.focus); });
  // the panes are drawn when first opened: open each once so every control exists
  Array.prototype.forEach.call(document.querySelectorAll('#navlist [data-tab]'), function (b) { if (!b.hidden) b.click(); });
  document.querySelector('#navlist [data-tab="graph"]').click();
  // issue links sit in a component's detail panel: open components until one lists an issue
  Array.prototype.some.call(document.querySelectorAll('#arch .node'), function (n) { n.dispatchEvent(new MouseEvent('click', { bubbles: true })); return !!document.querySelector('.ilink'); });
  // the search results exist only after a query: run one the way a user does
  var q = document.getElementById('q'); q.value = 'a'; q.dispatchEvent(new Event('input'));
  function snap(el) {
    var all = [el].concat(Array.prototype.slice.call(el.querySelectorAll('*'))), res = [];
    all.forEach(function (e) { var cs = getComputedStyle(e), m = {}; for (var i = 0; i < cs.length; i++) m[cs[i]] = cs.getPropertyValue(cs[i]); res.push(m); });
    return res;
  }
  function label(e) { return e.tagName.toLowerCase() + (e.getAttribute('class') ? '.' + e.getAttribute('class').split(' ').join('.') : ''); }
  // a changed property that paints nothing is not a visible change: a line colour or width whose line is not drawn in either state
  function unpainted(p, a, b) {
    var side = /^border-(top|right|bottom|left)-(color|width)$/.exec(p);
    if (side) return a['border-' + side[1] + '-style'] === 'none' && b['border-' + side[1] + '-style'] === 'none';
    if (/^outline-(color|width|offset)$/.test(p)) return a['outline-style'] === 'none' && b['outline-style'] === 'none';
    if (p === 'text-decoration-color') return a['text-decoration-line'] === 'none' && b['text-decoration-line'] === 'none';
    return false;
  }
  function measure(el, st, ownOnly) {
    var rest = snap(el), all = [el].concat(Array.prototype.slice.call(el.querySelectorAll('*')));
    if (ownOnly) { all = [el]; rest = rest.slice(0, 1); }
    el.classList.add(STATE[st].cls); var on = snap(el).slice(0, all.length); el.classList.remove(STATE[st].cls);
    var changes = [];
    all.forEach(function (e, i) { Object.keys(rest[i]).forEach(function (p) { if (rest[i][p] !== on[i][p] && !unpainted(p, rest[i], on[i])) changes.push(label(e) + ' ' + p + ': ' + rest[i][p] + ' -> ' + on[i][p]); }); });
    return { n: changes.length, sample: changes.slice(0, 4), restored: JSON.stringify(rest) === JSON.stringify(snap(el).slice(0, all.length)) };
  }
  // BF10.1 (BUG-100): a pressed scale button exists only when the opening scale equals Fit's or 100% (a narrow window opens fitted to
  // the panel, which is neither), so a selector that asks for the pressed state gets one made first: the 100% button of the first
  // figure the page shows is clicked (Fit's when that does not press), and what it was pressed from is reported in `prep`.
  function pressedScale(sel) {
    if (sel.indexOf('[aria-pressed="true"]') < 0 || document.querySelector(sel)) return null;
    var bar = Array.prototype.filter.call(document.querySelectorAll('figure.cam .fig-scale'), function (b) { var sc = b.closest('figure').querySelector('.fig-scroll'); return sc && sc.clientWidth > 0; })[0];
    if (!bar) return { clicked: null };
    var prep = { clicked: null, before: Array.prototype.map.call(bar.querySelectorAll('[data-scale]'), function (b) { return b.dataset.scale + '=' + b.getAttribute('aria-pressed'); }) };
    ['full', 'fit'].some(function (k) { var b = bar.querySelector('[data-scale="' + k + '"]'); if (b) { b.click(); prep.clicked = k; } return !!document.querySelector(sel); });
    return prep;
  }
  out.parity = {};
  JSON.parse(document.getElementById('parity-controls').textContent).forEach(function (c) {
    var prep = pressedScale(c.sel);
    // c.own: the rule's subject is the element itself (a bare `a`), so only its own box is read, over every such element
    var els = c.own ? Array.prototype.slice.call(document.querySelectorAll(c.sel)) : [document.querySelector(c.sel)].filter(Boolean), r = { found: els.length > 0 };
    if (prep) r.prep = prep;
    if (els.length) {
      r.picked = label(els[0]);
      var hov = els.map(function (e) { return measure(e, 'hover', c.own); });
      r.hover = { n: hov.reduce(function (a, m) { return a + m.n; }, 0), sample: hov[0].sample, restored: hov.every(function (m) { return m.restored; }), elements: els.length };
      r.focusable = els.every(function (e) { return e.matches('a[href],button,input,[tabindex]'); });
      if (r.focusable) { var foc = els.map(function (e) { return measure(e, 'focus', c.own); }); r.focus = { n: foc.reduce(function (a, m) { return a + m.n; }, 0), sample: foc[0].sample }; }
    }
    out.parity[c.sel] = r;
  });
}
const PARITY_CONTROLS = ['#qres li:not(.cur):not(.none)', '.btn', '.ent:not(.sel)', '.evchip', '.fld', '.ilink', '.lnk', '.node:not(.sel)', '.opb', '.tab:not([aria-selected="true"])', 'nav.sections .navtab:not([aria-selected="true"])'].map((sel) => ({ sel }));
// the bare `a:hover` rule (text-decoration-color) acts on the anchor's own box, over every anchor the page draws
const PARITY_ANCHORS = { sel: 'a', own: true };

test('v27 a real browser: every control the sheet gives a hover rule changes its own computed style (the control or what it contains) in the hover state, and each focusable one in the focus state', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const controls = [...PARITY_CONTROLS, PARITY_ANCHORS, { sel: 'h1' }];
  const page = internal.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
  const probed = probeInBrowser(page, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`);
  assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
  const res = probed.parity;
  for (const { sel } of PARITY_CONTROLS) {
    const r = res[sel];
    assert.ok(r.found, `${sel}: the page has no such control to measure`);
    assert.ok(r.hover.restored, `${sel}: the probe left the control in a different state than it found it`);
    assert.ok(r.hover.n > 0, `${sel} (${r.picked}) shows no computed-style change in the hover state: a rule exists but nothing visible changes`);
    // a control a keyboard can reach is owed a visible focus state as well
    if (r.focusable) assert.ok(r.focus.n > 0, `${sel} (${r.picked}) is focusable but shows no computed-style change in the focus state`);
  }
  for (const sel of ['.ent:not(.sel)', '.node:not(.sel)']) assert.ok(res[sel].focusable && res[sel].focus.n > 0, `${sel} is focusable and its focus state is visible`);
  // the probe can see nothing where nothing is styled: a heading has no hover or focus rule, so it reports no change
  assert.ok(res.h1.found && res.h1.hover.n === 0, `the probe reports a change on a heading that has no state rule: ${JSON.stringify(res.h1.hover.sample)}`);
  // a keyboard reaches every anchor, and the global focus ring shows on its own box
  assert.ok(res.a.found && res.a.focusable && res.a.focus.n > 0, 'an anchor shows a focus ring');
  // BF4.16 (BUG-29-p5e): every anchor the viewer draws (.evchip, .ilink) sets text-decoration:none, so the old
  // `a:hover{text-decoration-color:currentColor}` changed a colour of a line that is not drawn. The sheet now gives an anchor a
  // visible hover in its own box (a background tint from theme variables), measured here over every anchor the page draws.
  assert.ok(res.a.hover.n > 0, `a:hover shows no visible change in an anchor's own box: ${JSON.stringify(res.a.hover.sample)}`);
});

// BF4.20 (BUG-22-p5e): a monolith file's logical sections are section nodes (kind "section", `parent` = the monolith node).
// The parent's detail panel lists them (title, line range, a link to each one's detail), a section's panel links back to
// its parent, the monolith note says how many sections map its inside, and search finds the sections.
const secModel = () => {
  const m = monoModel();
  const p = m.nodes[0];
  const file = (p.evidence[0] && p.evidence[0].path) || 'web/app.html';
  const mk = (id, title, lines) => ({ id, zone: p.zone, kind: 'section', title, paths: p.paths.slice(), level: 3, parent: p.id, evidence: [{ path: file, lines }] });
  m.nodes.push(mk('zz-sec-late', 'Checkout <screen>', '900-1200'), mk('zz-sec-early', 'Boot loader', '12-80'), mk('aa-sec-tie', 'Cart screen', '900-950'));
  return { m, p };
};

test('v28 sectionsOf groups section nodes under their parent sorted by start line then id; sectionsHtml lists each with its title (escaped), line range and a link to its detail; parentLinkHtml links back; the monolith note counts the sections; search finds a section', () => {
  assert.equal(typeof V.sectionsOf, 'function', 'the viewer exports sectionsOf(model)');
  assert.deepEqual(V.sectionsOf(model), {}, 'the golden model has no section');
  assert.deepEqual(V.sectionsOf({}), {});
  const { m, p } = secModel();
  const by = V.sectionsOf(m);
  assert.deepEqual(Object.keys(by), [p.id]);
  assert.deepEqual(by[p.id].map((s) => s.id), ['zz-sec-early', 'aa-sec-tie', 'zz-sec-late'], 'start line first, then id on a tie');
  const list = V.sectionsHtml(by[p.id]);
  for (const s of by[p.id]) {
    assert.ok(list.includes(`data-node="${s.id}"`), `${s.id} is a link to its detail: ${list}`);
    assert.ok(list.includes(s.evidence[0].lines), `${s.id} shows its line range`);
  }
  assert.ok(list.includes('Checkout &lt;screen&gt;') && !list.includes('<screen>'), `titles are escaped: ${list}`);
  assert.match(list, /<button class="lnk" data-node=/, 'the links are the panel\'s styled link buttons (.lnk, with its hover rule), wired like every other node link');
  assert.ok(/\b3 sections\b/.test(list), `the list says how many: ${list}`);
  assert.equal(V.sectionsHtml([]), '', 'no sections, nothing written');
  const back = V.parentLinkHtml(p);
  const htmlEsc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  assert.ok(back.includes(`data-node="${p.id}"`) && back.includes(htmlEsc(p.title)), `the section links to its parent: ${back}`);
  // the monolith note
  const row = V.monolithRows(m)[p.id];
  const note = V.monolithNoteHtml(row, by[p.id].length);
  assert.ok(note.includes('inner structure mapped as 3 sections'), note);
  assert.ok(!note.includes('not mapped'), note);
  assert.ok(V.monolithNoteHtml(row).includes(MONO_TEXT), 'with no sections it still says not mapped');
  assert.ok(V.monolithNoteHtml(row, 0).includes(MONO_TEXT));
  // search
  assert.ok(V.searchModel(m, 'boot loader', 50).some((h) => h.kind === 'node' && h.id === 'zz-sec-early'), 'search finds a section by title');
  // the detail panel writes the list on a parent and the link on a section
  const js = viewerScriptOf(renderHtml({ model: m, layout, mode: 'clean' }));
  assert.ok(js.includes('sectionsHtml(SECTIONS[id]') || js.includes('sectionsHtml(SECTIONS[n.id]'), 'the detail panel lists the sections');
  assert.ok(js.includes('parentLinkHtml('), 'the detail panel links a section to its parent');
});

test('v29 a real browser: sections take no box on the graph; the parent\'s detail panel lists them, a click opens a section\'s detail with a link back, and that link reopens the parent', async (t) => {
  const { m, p } = secModel();
  const lay = await layoutModel(m);
  for (const id of ['zz-sec-early', 'aa-sec-tie', 'zz-sec-late']) assert.equal(lay.graph.nodes[id], undefined, `${id} has no box in the layout`);
  assert.deepEqual(lay.graph.zones, layout.graph.zones, 'the zones are the size they are without the sections');
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const html = renderHtml({ model: m, layout: lay, mode: 'clean' });
  const dir = mkdtempSync(join(tmpdir(), 'archmap-v29-'));
  try {
    const probe = `<script>(function(){
      var out = {}, d = document.getElementById('arch-detail');
      function state(){ return { head: (d.querySelector('h3') || {}).textContent || '', secs: Array.prototype.map.call(d.querySelectorAll('.d-secs button[data-node]'), function(b){ return b.dataset.node + '|' + b.parentNode.textContent; }),
        back: Array.prototype.map.call(d.querySelectorAll('.d-parent button[data-node]'), function(b){ return b.dataset.node; }), mono: (d.querySelector('.d-mono') || {}).textContent || '' }; }
      out.drawn = Array.prototype.map.call(document.querySelectorAll('#arch .node'), function(g){ return g.dataset.id; });
      var g = document.querySelector('#arch .node[data-id="${p.id}"]');
      if (g) g.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      out.parent = state();
      var b = d.querySelector('.d-secs button[data-node="aa-sec-tie"]');
      if (b) b.click();
      out.section = state();
      out.selected = Array.prototype.map.call(document.querySelectorAll('#arch .node.sel'), function(x){ return x.dataset.id; });
      var back = d.querySelector('.d-parent button[data-node]');
      if (back) back.click();
      out.back = state();
      var pre = document.createElement('pre'); pre.id = 'v29-result'; pre.textContent = JSON.stringify(out); document.body.appendChild(pre);
    })();</script>`;
    const file = join(dir, 'probe.html');
    writeFileSync(file, html.replace('</body>', probe + '</body>'));
    const r = launchChrome(chrome, ['--headless', '--disable-gpu', '--no-sandbox', `--user-data-dir=${join(dir, 'profile')}`, '--window-size=1440,900', '--dump-dom', pathToFileURL(file).href]);
    assertBrowserRan(r, chrome);
    const mm = r.stdout.match(/<pre id="v29-result">([\s\S]*?)<\/pre>/);
    assert.ok(mm, 'the probe reported nothing: the page script did not run to the end');
    const res = JSON.parse(mm[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    assert.ok(res.drawn.includes(p.id), 'the parent is drawn');
    assert.ok(!res.drawn.some((id) => /sec-/.test(id)), `no section is drawn: ${res.drawn}`);
    assert.equal(res.parent.head, p.title);
    assert.deepEqual(res.parent.secs.map((s) => s.split('|')[0]), ['zz-sec-early', 'aa-sec-tie', 'zz-sec-late'], JSON.stringify(res.parent));
    assert.ok(res.parent.secs.every((s) => /lines \d+-\d+/.test(s)), `each section shows its line range: ${res.parent.secs}`);
    assert.match(res.parent.mono, /inner structure mapped as 3 sections/);
    assert.equal(res.section.head, 'Cart screen', JSON.stringify(res.section));
    assert.deepEqual(res.section.back, [p.id], 'the section links back to its parent');
    assert.deepEqual(res.selected, [p.id], 'the parent box is marked while its section is shown');
    assert.equal(res.back.head, p.title, 'the link back reopens the parent');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// BF4.20: the section links and the link back are .lnk buttons in a new place (the detail panel's section list and the
// parent line). Their hover state is measured on their OWN box in a real browser, the way v27 measures the sheet's
// controls: every :hover rule gets a twin with the pseudo-class swapped for a plain class, and the class is put on the link.
test('v30 a real browser: a section link in the parent\'s list and the link back to the parent each change their own computed style in the hover state', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const { m, p } = secModel();
  const html = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const dir = mkdtempSync(join(tmpdir(), 'archmap-v30-'));
  try {
    const probe = `<script>(function(){
      var out = {}, d = document.getElementById('arch-detail');
      var style = document.createElement('style'); style.textContent = '*{transition:none!important;animation:none!important}'; document.head.appendChild(style);
      Array.prototype.forEach.call(document.styleSheets, function (sh) {
        var list = sh.cssRules;
        for (var i = list.length - 1; i >= 0; i--) {
          var r = list[i];
          if (r.type === 1 && /:hover/.test(r.selectorText)) {
            var kept = r.selectorText.split(',').filter(function (s) { return /:hover/.test(s); }).map(function (s) { return s.replace(/:hover/g, '.__st_hover'); });
            sh.insertRule(kept.join(',') + '{' + r.style.cssText + '}', i + 1);
          }
        }
      });
      function snap(el){ var cs = getComputedStyle(el), m = {}; for (var i = 0; i < cs.length; i++) m[cs[i]] = cs.getPropertyValue(cs[i]); return m; }
      function measure(el){
        if (!el) return null;
        var rest = snap(el); el.classList.add('__st_hover'); var on = snap(el); el.classList.remove('__st_hover');
        var changed = Object.keys(rest).filter(function (k) { return rest[k] !== on[k]; });
        return { changed: changed, restored: JSON.stringify(rest) === JSON.stringify(snap(el)) };
      }
      var g = document.querySelector('#arch .node[data-id="${p.id}"]');
      if (g) g.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      var sec = d.querySelector('.d-secs .lnk');
      out.list = measure(sec);
      if (sec) sec.click();
      out.back = measure(d.querySelector('.d-parent .lnk'));
      var pre = document.createElement('pre'); pre.id = 'v30-result'; pre.textContent = JSON.stringify(out); document.body.appendChild(pre);
    })();</script>`;
    const file = join(dir, 'probe.html');
    writeFileSync(file, html.replace('</body>', probe + '</body>'));
    const r = launchChrome(chrome, ['--headless', '--disable-gpu', '--no-sandbox', `--user-data-dir=${join(dir, 'profile')}`, '--window-size=1440,900', '--dump-dom', pathToFileURL(file).href]);
    assertBrowserRan(r, chrome);
    const mm = r.stdout.match(/<pre id="v30-result">([\s\S]*?)<\/pre>/);
    assert.ok(mm, 'the probe reported nothing: the page script did not run to the end');
    const res = JSON.parse(mm[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    for (const [where, x] of Object.entries(res)) {
      assert.ok(x, `${where}: the link is not in the panel`);
      assert.ok(x.restored, `${where}: the probe left the link in another state`);
      assert.ok(x.changed.length > 0, `${where}: the link shows no computed-style change in its hover state`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// BF4.21 (BUG-31-p5e): a browser that cannot be spawned (a missing binary, no permission) leaves r.status null, r.stdout and r.stderr null and
// r.error set; the exit-code assertion used to read r.stderr.slice and died with a TypeError that hid the reason. The BF4.15 relaunch
// rule is untouched: only exit 2 with the display-link error is launched again, so a failed spawn is reported on the first launch.
test('v31 a browser that cannot be spawned fails the helper with an assertion naming the error code and the browser path (no TypeError on a null stderr), after one launch', () => {
  const missing = join(tmpdir(), 'archmap-no-such-browser-' + process.pid, 'chrome');
  const r = launchChrome(missing, ['--headless']);
  assert.equal(r.launches, 1, 'a failed spawn is not the display-link failure: it is not launched again');
  assert.equal(r.status, null);
  assert.ok(r.error, 'spawnSync reports the failed spawn in r.error');
  assert.throws(() => assertBrowserRan(r, missing), (e) => {
    assert.equal(e.name, 'AssertionError', `an assertion, not ${e.name}: ${e.message}`);
    assert.match(e.message, new RegExp(r.error.code), 'names the error code');
    assert.ok(e.message.includes(missing), 'names the browser path');
    return true;
  });
  // a browser that ran and exited non-zero still reports its exit status and the head of its stderr
  assert.throws(() => assertBrowserRan({ status: 3, stderr: 'boom', launches: 2 }, missing), /exit 3.*2 launch\(es\).*boom/s);
  assert.doesNotThrow(() => assertBrowserRan({ status: 0, stderr: '', launches: 1 }, missing));
  // BF4.31: a browser that started and hit the spawnSync timeout is a timeout, not a spawn failure (synthetic result, no real wait)
  const timedOut = { pid: 4242, status: null, signal: 'SIGKILL', stdout: '', stderr: 'partial output', launches: 1,
    error: Object.assign(new Error('spawnSync chrome ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
  assert.throws(() => assertBrowserRan(timedOut, missing), (e) => {
    assert.equal(e.name, 'AssertionError');
    assert.match(e.message, /did not finish: ETIMEDOUT/, 'worded as a hang');
    assert.ok(e.message.includes(String(CHROME_TIMEOUT_MS)) && e.message.includes('SIGKILL'), 'names the timeout and the signal');
    assert.ok(e.message.includes('partial output'), 'carries the head of stderr');
    assert.doesNotMatch(e.message, /could not be spawned/, 'not a spawn failure');
    return true;
  });
  // a real spawn failure keeps its wording even when it is EACCES with a pid-less result
  for (const code of ['ENOENT', 'EACCES']) {
    assert.throws(() => assertBrowserRan({ pid: 0, status: null, stderr: null, launches: 1, error: Object.assign(new Error('x'), { code }) }, missing),
      new RegExp(`could not be spawned: ${code}`));
  }
});

// BF8.2 (BUG-53): diagram panels use nearly the full screen width (about 80% of the viewport), text stays in the readable column,
// the panel is a CSS grid so a docked side panel can sit left of the graph later, and the first screen shows diagram content.
// The window is 2000px wide: 80% of it (1600px) is past the 1280px reading column, so a panel still capped by the column fails.
const WIDE_WINDOW = '2000,1000';
const SCENARIO_WIDE = `
      var panel = svg.closest('.panel'), sc = svg.parentNode, head = document.querySelector('#architecture .shead');
      var vw = innerWidth, vh = innerHeight, r = panel.getBoundingClientRect();
      var nodes = Array.prototype.slice.call(svg.querySelectorAll('.node'));
      var seen = nodes.filter(function (n) { var b = n.getBoundingClientRect(); return b.width > 0 && b.right > 0 && b.left < vw && b.bottom > 0 && b.top < vh; });
      var fig = svg.closest('figure').getBoundingClientRect();
      out.wide = { vw: vw, vh: vh, panelW: r.width, display: getComputedStyle(panel).display, mode: svg.dataset.scaleMode,
        scrolls: sc.scrollWidth > sc.clientWidth + 1, headW: head.getBoundingClientRect().width, nodes: nodes.length, seen: seen.length,
        figTop: fig.top, scrollLeft: sc.scrollLeft, natW: svg.__natW, avail: sc.clientWidth,
        svgW: svg.getBoundingClientRect().width,
        items: nodes.map(function (n) { var b = n.getBoundingClientRect(), s = svg.getBoundingClientRect(); return { x: b.left - s.left, w: b.width }; }) };
      // a docked side panel (the coming Explorer tree) sits left of the figure inside the panel grid
      var dock = document.createElement('aside'); dock.className = 'dock'; dock.textContent = 'dock';
      panel.style.setProperty('--dock-w', '320px'); panel.insertBefore(dock, panel.firstChild);
      var d = dock.getBoundingClientRect(), f = svg.closest('figure').getBoundingClientRect(), p2 = panel.getBoundingClientRect();
      out.dock = { w: d.width, right: d.right, figLeft: f.left, left: d.left, panelLeft: p2.left, top: d.top, panelTop: p2.top, bottom: d.bottom, panelBottom: p2.bottom };`;

test('v32 figure panels are not capped by the 1280px column and open fitted to content: about 80% of the viewport wide, the heading text stays in its readable column, the panel is a grid with a dock slot, and the first screen shows nodes', (t) => {
  const css = readFileSync(fileURLToPath(new URL('../assets/viewer/viewer.css', import.meta.url)), 'utf8');
  // the sheet: the section's wrap is no longer the 1280px column, the panel is a grid, the heading keeps its measure
  const rule = (sel) => (css.match(new RegExp('(?:^|\\n)' + sel.replace(/[.*+?^${}()|[\]\\>]/g, '\\$&') + '\\s*\\{([^}]*)\\}')) || [])[1] ?? '';
  assert.doesNotMatch(rule('section.block > .wrap'), /max-width:\s*1280px/, 'a section wrap is still capped by the 1280px column');
  assert.match(rule('.panel'), /display:\s*grid/, 'the panel is not a CSS grid');
  assert.match(css, /\.shead\s*\{[^}]*max-width:\s*80ch/, 'the heading text lost its readable column');
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const { wide: w, dock } = probeInBrowser(clean, chrome, SCENARIO_WIDE, WIDE_WINDOW);
  assert.equal(w.vw, 2000, 'the probe window is 2000px wide');
  assert.ok(w.panelW > 1280 && w.panelW >= 0.75 * w.vw, `the panel is ${w.panelW}px of a ${w.vw}px viewport: still capped by the reading column`);
  assert.ok(w.panelW <= w.vw, 'the panel stays inside the viewport');
  assert.ok(w.headW <= 80 * 12, `the section heading is ${w.headW}px wide: text must stay in the readable column`);
  assert.equal(w.display, 'grid');
  // opens fitted whenever the wide panel makes that legible: the whole drawing, no sideways scroll; otherwise at the floor
  const want = V.figureScale(w.natW, w.avail);
  assert.ok(w.avail > 1280 * 0.9, `the figure's scroll area is ${w.avail}px: the wide panel is not what it is drawn in`);
  assert.equal(w.mode, want.fitted ? 'fit' : 'floor', `the figure opens in ${w.mode}, figureScale(${w.natW}, ${w.avail}) says ${want.fitted ? 'fit' : 'floor'}`);
  if (want.fitted) assert.equal(w.scrolls, false, 'a fitted figure does not scroll sideways');
  // a figure opened at the floor starts on the densest window of components (V.figureStart), not on the left edge
  if (!want.fitted) assert.equal(w.scrollLeft, V.figureStart(w.items, w.avail, w.svgW), 'the floor-opened figure did not start on its components ' + JSON.stringify({ sl: w.scrollLeft, want: V.figureStart(w.items, w.avail, w.svgW), avail: w.avail, svgW: w.svgW }));
  // the first screen shows diagram content, not an empty corner
  assert.ok(w.seen >= Math.min(3, w.nodes), `${w.seen} of ${w.nodes} nodes are on the first screen`);
  assert.ok(w.figTop < w.vh, `the figure starts at ${w.figTop}px, below the first screen of ${w.vh}px`);
  // the dock slot: left of the figure, inside the panel, as wide as asked
  assert.ok(Math.abs(dock.w - 320) <= 1, `the dock is ${dock.w}px wide, asked 320px`);
  assert.ok(dock.right <= dock.figLeft + 1, 'the dock sits left of the figure');
  assert.ok(Math.abs(dock.left - dock.panelLeft) <= 2, 'the dock is at the panel\'s left edge');
});

// BF8.2: the panel's layout changed (a grid), so the state parity of every interactive control is measured again in the wide layout
// with the same probe v27 uses: each control's OWN box (a bare `a`, over every anchor) changes in its hover state, and a focusable
// .ent or .node in its focus state too.
test('v33 a real browser at the wide window: every control the sheet gives a hover rule still changes its own box in the hover state, .ent and .node in the focus state too', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const controls = [...PARITY_CONTROLS, PARITY_ANCHORS];
  const page = internal.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
  const probed = probeInBrowser(page, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, WIDE_WINDOW);
  assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
  for (const { sel } of controls) {
    const r = probed.parity[sel];
    assert.ok(r.found, `${sel}: the page has no such control to measure`);
    assert.ok(r.hover.restored, `${sel}: the probe left the control in a different state than it found it`);
    assert.ok(r.hover.n > 0, `${sel} shows no change of its own box in the hover state at the wide window: ${JSON.stringify(r.hover.sample)}`);
    if (sel === '.ent:not(.sel)' || sel === '.node:not(.sel)') assert.ok(r.focusable && r.focus.n > 0, `${sel} shows no change of its own box in the focus state at the wide window`);
  }
});

// BF8.2 (BUG-53): a figure that opens at the floor and scrolls sideways opens on the part of the drawing that holds the most
// components, not on the left edge, which can be an empty zone corner: V.figureStart(items, availW, totalW) is that scroll start.
test('v34 a floor-opened figure opens on the densest window of components, never past the drawing, and at 0 when nothing is left of the window', () => {
  const at = (xs, w = 100) => xs.map((x) => ({ x, w }));
  // an empty left corner: the components sit past the first screen, so the opening scrolls to them
  const s = V.figureStart(at([1500, 1600, 1700, 1800]), 900, 3000);
  assert.ok(s > 0 && s <= 1500, `scroll start ${s} should reach the components at 1500-1900 (and not pass them)`);
  const covered = (st) => at([1500, 1600, 1700, 1800]).filter((i) => i.x + i.w / 2 >= st && i.x + i.w / 2 <= st + 900).length;
  assert.equal(covered(s), 4, 'every component is on the first screen');
  // the densest window wins over the first cluster; ties go to the leftmost window
  const dense = V.figureStart(at([0, 2000, 2100, 2200, 2300]), 900, 3000);
  assert.ok(dense >= 1500, `the window with four components (${dense}) beats the one with a single component at 0`);
  assert.equal(V.figureStart(at([0, 100, 200]), 900, 3000), 0, 'components at the left edge keep the opening at 0');
  assert.equal(V.figureStart(at([0, 2400]), 900, 3000), 0, 'a tie keeps the leftmost window');
  // clamped to the scrollable range and safe on empty or fitted input
  assert.ok(V.figureStart(at([2950]), 900, 3000) <= 3000 - 900, 'never scrolls past the right edge');
  assert.equal(V.figureStart([], 900, 3000), 0);
  assert.equal(V.figureStart(at([100]), 900, 800), 0, 'a drawing narrower than the window does not scroll');
});

// BUG-51: each view is drawn from its own layout (layout.views) when the layout file has one, and from the global graph when it does not
test('v35 a view draws from its own layout when the layout file has one that places all of it, and falls back to the global graph for an older layout file', (t) => {
  // worker-components (a graph-role view, a tab of the architecture pane): 10 nodes spread over the whole-system canvas by the global layout
  const v = model.views.find((x) => x.id === 'worker-components');
  const zoneIds = Object.keys(layout.views[v.id].zones);
  const own = V.viewPositions(layout, v.id, v.nodes, zoneIds);
  assert.equal(own.own, true, 'a layout with a views entry for the view is not used');
  assert.equal(own.n, layout.views[v.id].nodes);
  assert.equal(own.e, layout.views[v.id].edges);
  // an older layout file (no views section), a view the section does not list, and an entry that misses a node: the global graph
  const { views: _drop, ...old } = layout;
  for (const [why, pos] of [
    ['no views section', V.viewPositions(old, v.id, v.nodes, zoneIds)],
    ['no entry for the view', V.viewPositions(layout, 'no-such-view', v.nodes, zoneIds)],
    ['an entry that misses a node', V.viewPositions(layout, v.id, [...v.nodes, 'rating-service'], zoneIds)],
    ['an entry that misses a zone', V.viewPositions(layout, v.id, v.nodes, [...zoneIds, 'zb-web'])],
  ]) {
    assert.equal(pos.own, false, `${why}: not the global graph`);
    assert.equal(pos.n, layout.graph.nodes, `${why}: node positions are not the global graph's`);
    assert.equal(pos.z, layout.graph.zones);
  }
  // in a real browser the view's drawing box is its own small frame; the old layout file still draws it, on the global canvas
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const scenario = `
      var b = document.querySelector('#arch-tabs .tab[data-view="worker-components"]'); b.click();
      var vb = svg.getAttribute('viewBox').split(' ').map(Number);
      out.view = { w: vb[2], h: vb[3], nodes: svg.querySelectorAll('.node').length };`;
  const area = (r) => r.w * r.h;
  const mine = probeInBrowser(clean, chrome, scenario).view;
  const older = probeInBrowser(renderHtml({ model, layout: old, mode: 'clean' }), chrome, scenario).view;
  assert.equal(mine.nodes, v.nodes.length, 'the view draws all of its nodes');
  assert.equal(older.nodes, v.nodes.length, 'a layout without views still draws every node of the view');
  assert.ok(area(mine) < 0.6 * area(older), `the own-layout box ${mine.w}x${mine.h} is not smaller than the global-graph box ${older.w}x${older.h}`);
});

// BUG-52: a dense view (a real frontend map: 218 of 248 edges are static imports between 71 modules) draws one line per group pair
// and relation type, with a count, instead of every edge. aggregateEdges(edges, groupOf) is the one shared helper; groupOf is
// pluggable (node, area/zone, folder) because the Explorer file tree reuses it for folder-level dependencies.
test('v36 aggregateEdges groups edges by a pluggable groupOf into one entry per group pair and relation type, with a count, the member ids and an honest confidence, in a deterministic order', () => {
  assert.equal(typeof V.aggregateEdges, 'function', 'the viewer exports aggregateEdges(edges, groupOf)');
  const E = (id, from, to, type = 'call', confidence = 'verified') => ({ id, from, to, type, confidence });
  const edges = [
    E('e5', 'b/y', 'a/x'), E('e1', 'a/x', 'b/y'), E('e2', 'a/z', 'b/y'), E('e3', 'a/x', 'b/w', 'call', 'inferred'),
    E('e4', 'a/x', 'b/y', 'api'), E('e6', 'a/z', 'a/x'), E('e7', 'c/q', 'b/y', 'call', 'inferred'), E('e8', 'c/r', 'b/y', 'call', 'inferred'),
    E('e9', 'a/x', 'zz'), E('e10', 'a/x', 'b/y', 'call', 'inferred'),
  ];
  const before = JSON.stringify(edges);
  const row = (a) => [a.from, a.to, a.type, a.count, a.ids, a.confidence, a.inferred];
  // by folder: an endpoint with no group (zz) leaves its edge out; different relation types are never merged into one line
  const folder = (id) => (id.includes('/') ? id.split('/')[0] : null);
  const byFolder = V.aggregateEdges(edges, folder);
  assert.deepEqual(byFolder.map(row), [
    ['a', 'a', 'call', 1, ['e6'], 'verified', 0],
    ['a', 'b', 'api', 1, ['e4'], 'verified', 0],
    ['a', 'b', 'call', 4, ['e1', 'e10', 'e2', 'e3'], 'mixed', 2],
    ['b', 'a', 'call', 1, ['e5'], 'verified', 0],
    ['c', 'b', 'call', 2, ['e7', 'e8'], 'inferred', 2],
  ]);
  assert.equal(JSON.stringify(edges), before, 'the input edges are not changed');
  // deterministic: the order of the input does not change the output
  for (const order of [[...edges].reverse(), [...edges].sort((p, q) => (p.to + p.id < q.to + q.id ? -1 : 1))]) {
    assert.deepEqual(V.aggregateEdges(order, folder), byFolder, 'a reordered input gives another result');
  }
  // by node: only true parallel edges (the same two nodes, the same type) share a line
  const byNode = V.aggregateEdges(edges, (id) => id);
  assert.deepEqual(byNode.filter((a) => a.count > 1).map(row), [['a/x', 'b/y', 'call', 2, ['e1', 'e10'], 'mixed', 1]]);
  assert.equal(byNode.reduce((s, a) => s + a.count, 0), edges.length, 'every edge is in exactly one entry when every node has a group');
  // by an area/zone map
  const area = { 'a/x': 'front', 'a/z': 'front', 'b/y': 'back', 'b/w': 'back', 'c/q': 'front', 'c/r': 'front' };
  const byArea = V.aggregateEdges(edges, (id) => area[id]);
  assert.deepEqual(byArea.map((a) => [a.from, a.to, a.type, a.count]), [['back', 'front', 'call', 1], ['front', 'back', 'api', 1], ['front', 'back', 'call', 6], ['front', 'front', 'call', 1]]);
  assert.deepEqual(V.aggregateEdges([], folder), []);
});

// a dense copy of the golden map: every web component calls every api component (statically found, a few only inferred), and the
// web components reach the api over three api edges as well
const denseModel = () => {
  const m = JSON.parse(JSON.stringify(model));
  const zoneOf = Object.fromEntries(m.nodes.map((n) => [n.id, n.zone]));
  const web = m.nodes.filter((n) => n.zone === 'zb-web' && !n.parent), api = m.nodes.filter((n) => n.zone === 'zs-api' && !n.parent);
  let k = 0;
  for (const a of web) for (const b of api) {
    m.edges.push({ id: `e-dense-${++k}`, from: a.id, to: b.id, type: 'call', desc: 'static import', evidence: [{ path: `frontend/src/dense${k}.ts`, lines: '1' }], confidence: k % 7 === 0 ? 'inferred' : 'verified', foundBy: 'static' });
  }
  for (let i = 0; i < 3; i++) m.edges.push({ id: `e-dense-api-${i}`, from: web[i].id, to: api[i].id, type: 'api', desc: 'fetch', evidence: [{ path: `frontend/src/api${i}.ts`, lines: '2' }], confidence: 'inferred', foundBy: 'static' });
  return { m, zoneOf };
};

test('v37 a dense view draws parallel edges between the same groups once, with a count badge and a thicker line, keeps mixed confidence visible, and expands its members on demand', async () => {
  assert.equal(typeof V.EDGE_DENSE_MIN, 'number', 'the viewer exports the density threshold EDGE_DENSE_MIN');
  const isG = (cls) => (e) => e.tagName === 'G' && (e.attrs.class ?? '').split(' ').includes(cls);
  // the golden map is not dense: every edge is drawn on its own and nothing is aggregated
  assert.ok(model.edges.length <= V.EDGE_DENSE_MIN, `the golden map (${model.edges.length} edges) is under the threshold`);
  assert.equal(drawnGraph().filter(isG('agg')).length, 0, 'the golden map draws an aggregate');

  const { m, zoneOf } = denseModel();
  assert.ok(m.edges.length > V.EDGE_DENSE_MIN, `the dense map (${m.edges.length} edges) is over the threshold`);
  const html = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const r = flowRig(viewerScriptOf(html), html);
  const all = (el) => [el, ...el.children.flatMap(all)];
  const els = all(r.svg);
  const aggs = els.filter(isG('agg'));
  assert.ok(aggs.length > 0, 'the dense view draws no aggregate');
  // one aggregate per group pair and type, carrying its count and members; the counts are the model's own
  const seen = new Set();
  for (const g of aggs) {
    const ids = g.attrs['data-ids'].split(' ');
    assert.equal(Number(g.attrs['data-count']), ids.length, 'data-count is the number of members');
    assert.ok(ids.length >= 2, 'an aggregate has at least two members');
    const key = `${g.attrs['data-from']}>${g.attrs['data-to']}:${g.attrs['data-k']}`;
    assert.ok(!seen.has(key), `${key} is drawn twice`); seen.add(key);
    const members = ids.map((id) => m.edges.find((e) => e.id === id));
    for (const e of members) {
      assert.ok(e, 'a member id is a model edge');
      assert.equal(V.relOf(e.type), g.attrs['data-k'], `${e.id}: a ${e.type} edge is merged into a ${g.attrs['data-k']} line`);
      assert.equal(zoneOf[e.from], g.attrs['data-from']); assert.equal(zoneOf[e.to], g.attrs['data-to']);
    }
    const badge = all(g).find((c) => (c.attrs.class ?? '').split(' ').includes('agg-n'));
    assert.ok(badge && String(badge.textContent) === String(ids.length), `${key}: no count badge reading ${ids.length}`);
    // confidence stays honest: all verified looks verified, all inferred looks inferred, a mix looks like a mix
    const inf = members.filter((e) => e.confidence === 'inferred').length;
    const cls = g.attrs.class.split(' ');
    assert.equal(cls.includes('inferred'), inf === ids.length, `${key}: the inferred class`);
    assert.equal(cls.includes('mixed'), inf > 0 && inf < ids.length, `${key}: the mixed class`);
    const ln = all(g).find((c) => (c.attrs.class ?? '').split(' ').includes('ln'));
    const ty = V.REL[g.attrs['data-k']];
    if (inf > 0) assert.ok(ln.attrs['stroke-dasharray'] && ln.attrs['stroke-dasharray'] !== ty.dash, `${key}: an aggregate with inferred members is drawn like a verified line`);
    if (inf > 0 && inf < ids.length) assert.notEqual(ln.attrs['stroke-dasharray'], V.edgeDash(ty, true), `${key}: a mixed aggregate looks all-inferred`);
    assert.ok(Number(ln.attrs['stroke-width']) > ty.w, `${key}: the aggregate line is not thicker than one edge`);
  }
  // the web-to-api imports are one call line, the api fetches another: types are not merged
  const callIds = m.edges.filter((e) => e.type === 'call' && zoneOf[e.from] === 'zb-web' && zoneOf[e.to] === 'zs-api').map((e) => e.id).sort();
  const calls = aggs.find((g) => g.attrs['data-from'] === 'zb-web' && g.attrs['data-to'] === 'zs-api' && g.attrs['data-k'] === 'call');
  assert.ok(calls, 'the web-to-api imports are not one aggregate');
  assert.deepEqual(calls.attrs['data-ids'].split(' ').sort(), callIds);
  assert.ok(calls.attrs.class.split(' ').includes('mixed'), 'the web-to-api calls mix verified and inferred');
  assert.ok(aggs.some((g) => g.attrs['data-from'] === 'zb-web' && g.attrs['data-to'] === 'zs-api' && g.attrs['data-k'] === 'api'), 'the api fetches lost their own line');
  // fewer lines than edges: every member's own edge is drawn but hidden until the aggregate is opened
  const edgeEls = els.filter(isG('edge'));
  const members = new Set(aggs.flatMap((g) => g.attrs['data-ids'].split(' ')));
  const shown = edgeEls.filter((g) => !(g.attrs.class ?? '').split(' ').includes('agg-hide'));
  assert.ok(shown.length + aggs.length < edgeEls.length / 2, `the dense view still draws ${shown.length} edges and ${aggs.length} aggregates`);
  for (const id of members) {
    const own = edgeEls.find((g) => g.attrs['data-id'] === id);
    assert.ok(own, `${id}: the member edge is not drawn at all, its details are lost`);
    assert.ok(own.attrs.class.split(' ').includes('agg-hide'), `${id}: a member is drawn on top of its aggregate`);
  }
  // on demand: a click opens the aggregate (its members drawn, the detail panel lists each member with its evidence), a second closes it
  const hidden = () => edgeEls.filter((g) => calls.attrs['data-ids'].split(' ').includes(g.attrs['data-id']) && g.attrs.class.split(' ').includes('agg-hide')).length;
  const ev = { target: calls, stopPropagation() {}, preventDefault() {} };
  calls.dispatch('click', ev);
  assert.equal(hidden(), 0, 'a click does not draw the members of the aggregate');
  assert.ok(calls.attrs.class.split(' ').includes('open'), 'the opened aggregate is not marked open');
  const panel = r.doc.byId.get('arch-detail');
  for (const id of callIds) {
    const e = m.edges.find((x) => x.id === id);
    assert.ok(panel.innerHTML.includes(`data-edge="${id}"`), `${id}: the detail panel does not list the member`);
    assert.ok(panel.innerHTML.includes(e.evidence[0].path), `${id}: the member's evidence is not reachable from the panel`);
  }
  calls.dispatch('click', ev);
  assert.equal(hidden(), callIds.length, 'a second click does not close the aggregate');
  // the drawing is deterministic
  assert.equal(renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' }), html);
});

// BF8.7 (BUG-55): a node's `notes` (human text that survives /archmap:update) and `locked` flag reach the detail panel.
test('v38 the node detail shows a node\'s notes as escaped text and a visible locked marker, shows neither for a plain node, and styles both with theme variables only', () => {
  // The viewer opens on the first node of the first view and renders its detail on load; the stub rig has no click wiring
  // for nodes, so each variant of that one node is its own render.
  const probe = flowRig(viewerScriptOf(clean), clean);
  let first = null;
  const walk = (el) => { if (!first && el.tagName === 'G' && (el.attrs.class ?? '').split(' ').includes('node') && el.attrs['data-id']) first = el.attrs['data-id']; el.children.forEach(walk); };
  walk(probe.svg);
  assert.ok(first, 'the first view draws a node');
  const detailOf = (patch) => {
    const m = JSON.parse(JSON.stringify(model));
    Object.assign(m.nodes.find((n) => n.id === first), patch);
    const html = renderHtml({ model: m, layout, mode: 'clean' });
    return flowRig(viewerScriptOf(html), html).doc.byId.get('arch-detail').innerHTML;
  };
  const d0 = detailOf({});
  assert.ok(d0.includes('class="d-head"'), `the node's detail is open on load: ${d0}`);
  assert.ok(!d0.includes('d-notes') && !d0.includes('d-locked'), 'a plain node shows neither');
  const d1 = detailOf({ notes: 'Keep <img src=x onerror=alert(1)> & "quoted" text' });
  assert.ok(d1.includes('class="d-notes"'), `a noted node's detail has a notes block: ${d1}`);
  assert.ok(d1.includes('Keep &lt;img src=x onerror=alert(1)&gt; &amp; &quot;quoted&quot; text'), 'the notes are shown as escaped text');
  assert.ok(!d1.includes('<img'), 'a note never becomes markup');
  assert.ok(!d1.includes('d-locked'), 'an unlocked node carries no locked marker');
  const d2 = detailOf({ locked: true });
  assert.match(d2, /class="d-locked"[^>]*>\s*<b>Locked<\/b>/, `a locked node's detail says Locked in words, not colour alone: ${d2}`);
  assert.match(d2, /class="d-locked" role="note"/, 'the marker is a note landmark for a screen reader');
  assert.ok(!d2.includes('d-notes'), 'a node without notes has no notes block');
  const d3 = detailOf({ notes: 'second note', locked: true });
  assert.ok(d3.includes('second note') && d3.includes('d-locked') && d3.includes('d-notes'), 'a node with both shows both');
  assert.ok(d3.indexOf('d-locked') < d3.indexOf('d-notes'), 'the lock comes before the notes');
  // a blank or non-string note is not shown
  assert.equal(V.nodeNotesHtml({ id: 'x', notes: '   ' }), '');
  assert.equal(V.nodeNotesHtml({ id: 'x', notes: 5 }), '');
  assert.equal(V.nodeNotesHtml({ id: 'x', locked: false }), '');
  assert.ok(V.nodeNotesHtml({ id: 'x', locked: true }).includes('d-locked'));
  // sheet: both blocks are styled, with theme variables and no literal colour, in every theme at once
  const rule = (sel) => { const mm = cssText.match(new RegExp(`(^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`)); return mm ? mm[2] : null; };
  for (const sel of ['.d-notes', '.d-locked']) {
    const body = rule(sel);
    assert.ok(body, `viewer.css has a ${sel} rule`);
    assert.ok(/var\(--/.test(body), `${sel} uses theme variables: ${body}`);
    assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(body), `${sel} carries a literal colour: ${body}`);
  }
});

// BF8.8 (BUG-56): meta.coverage and meta.sources are written to the model; the page shows them in one compact section.
test('v39 the page shows meta.coverage (area -> globs) and one row per meta.sources entry with its counts and skipped reasons, escapes all text, omits the section for an old model, and styles it with theme variables only', () => {
  const meta = model.meta;
  const html = V.coverageSourcesHtml(meta);
  assert.ok(html.includes('Coverage and sources'), 'the section has a heading');
  for (const [area, globs] of Object.entries(meta.coverage)) {
    assert.ok(html.includes(`>${area}<`), `coverage area ${area} is listed`);
    for (const g of globs) assert.ok(html.includes(g), `glob ${g} of ${area} is listed`);
  }
  const rows = html.split('<tr class="cov-src').slice(1);
  assert.equal(rows.length, meta.sources.length, 'one row per source');
  for (const s of meta.sources) {
    const row = rows.find((r) => r.includes(s.kind));
    assert.ok(row, `the ${s.kind} source has a row`);
    for (const t of [s.status, s.note, s.reason]) if (t !== undefined) assert.ok(row.includes(t), `the ${s.kind} row shows "${t}"`);
  }
  // a row of the shape the merge and the explorers write: counts, a skipped tally and its reasons
  const rich = {
    sources: [
      { type: 'derivation', note: 'merge made <b>1</b> entity', derived: { entities: 1, carried: 24 }, skipped: { count: 0, reasons: [] } },
      { type: 'explorer', area: 'docs', skipped: { count: 2, reasons: ['vendored <script>bundle</script> & "data" not read', 'second reason'] } },
      { type: 'normalisation', area: 'docs', fixed: 3 },
    ],
    coverage: { 'a<b': ['src/**', 'x&y/*.js'] },
  };
  const h = V.coverageSourcesHtml(rich);
  assert.ok(h.includes('entities 1') && h.includes('carried 24'), `derived counts are shown: ${h}`);
  assert.ok(h.includes('skipped 2'), 'the skipped tally is shown');
  assert.ok(h.includes('fixed 3'), 'a top-level count is shown');
  assert.ok(h.includes('vendored &lt;script&gt;bundle&lt;/script&gt; &amp; &quot;data&quot; not read') && h.includes('second reason'), 'every skipped reason is shown, escaped');
  assert.ok(h.includes('merge made &lt;b&gt;1&lt;/b&gt; entity'), 'the note is escaped');
  assert.ok(h.includes('a&lt;b') && h.includes('x&amp;y/*.js'), 'coverage text is escaped');
  assert.ok(!/<script|<b>1<\/b>/.test(h), 'no model text becomes markup');
  // an old model without the keys, or with malformed ones, shows nothing and does not throw
  for (const m of [undefined, {}, { sources: 'x', coverage: 5 }, { sources: [], coverage: {} }, { sources: [null, 7], coverage: [] }]) assert.equal(V.coverageSourcesHtml(m), '', `no section for ${JSON.stringify(m)}`);
  assert.ok(V.coverageSourcesHtml({ coverage: { api: ['a/**'] } }).includes('a/**'), 'coverage alone is shown');
  assert.ok(V.coverageSourcesHtml({ sources: [{ kind: 'static', status: 'run' }] }).includes('static'), 'sources alone are shown');
  // the page: the section is built on load from the model, and is absent when the model has neither key
  const mounted = (m) => { const rig = flowRig(viewerScriptOf(renderHtml({ model: m, layout, mode: 'clean' })), renderHtml({ model: m, layout, mode: 'clean' })); return rig.doc.created.find((e) => e.id === 'coverage'); };
  const el = mounted(model);
  assert.ok(el, 'the page mounts a #coverage section');
  assert.equal(el.innerHTML, html, 'the mounted section is the one built from meta');
  const old = JSON.parse(JSON.stringify(model)); delete old.meta.sources; delete old.meta.coverage;
  assert.equal(mounted(old), undefined, 'an old model renders no coverage section');
  // sheet: theme variables and no literal colour
  const rule = (sel) => { const mm = cssText.match(new RegExp(`(^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`)); return mm ? mm[2] : null; };
  for (const sel of ['.cov', '.cov table']) {
    const body = rule(sel);
    assert.ok(body, `viewer.css has a ${sel} rule`);
    assert.ok(/var\(--/.test(body), `${sel} uses theme variables: ${body}`);
    assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(body), `${sel} carries a literal colour: ${body}`);
  }
});

// BF8.11 (BUG-61-v3w): a real frontend map (81 nodes, 71 of them in one browser zone, about 250 edges, most of them static imports)
// still drew every edge group on a canvas far wider than the panel after BF8.4. A dense view with many nodes is grouped by the
// common folder of its nodes' paths (falling back to zone, then node), opens collapsed - one box per group, inside its zone, the
// edges between groups aggregated - and expands one group at a time. layout.mjs lays out the collapsed state and every
// one-group-open state in the per-view section, so the browser never runs ELK.
const { folderGroups, GROUP_NODES_MIN, GROUP_EDGES_MIN, GROUP_TARGET } = await import('../scripts/layout.mjs');
const FOLDERS = ['feature-analytics', 'feature-orders', 'feature-billing', 'feature-admin', 'feature-reports', 'shared', 'core'];
const SUBS = ['onboarding', 'store', 'layout', 'widgets', 'api', 'hooks', 'pages', 'utils', 'forms', 'charts', 'tables'];
// the synthetic dense map, shaped like the real case: 71 web modules over 7 folders in one zone, a few server, store and
// external nodes, 218 static imports and some api, sql and cache edges; one sequence crosses two web folders
const folderModel = () => {
  const m = JSON.parse(JSON.stringify(model));
  const zones = ['zb-web', 'zs-backend', 'zs-api', 'zd-stores', 'zx-partners'];
  m.zones = m.zones.filter((z) => zones.includes(z.id));
  const node = (id, zone, kind, paths) => ({ id, zone, kind, level: 3, title: id, sub: [], role: `the ${id} module`, facts: [], evidence: [{ path: paths[0] ? paths[0].replace('**', 'index.ts') : `vendor/${id}.ts`, lines: '1' }], paths });
  const web = [];
  for (let i = 0; i < 71; i++) { const f = FOLDERS[i % 7], s = SUBS[Math.floor(i / 7)]; web.push(node(`${f}-${s}`, 'zb-web', 'module', [`src/${f}/${s}/**`])); }
  const api = ['orders', 'billing', 'reports', 'admin', 'auth', 'files'].map((x) => node(`api-${x}`, 'zs-api', 'service', [`server/api/${x}/**`]));
  const db = [node('orders-db', 'zd-stores', 'store', ['db/orders/**']), node('cache', 'zd-stores', 'store', ['db/cache/**'])];
  const ext = [node('pay-provider', 'zx-partners', 'external', []), node('mail-provider', 'zx-partners', 'external', [])];
  m.nodes = [...web, ...api, ...db, ...ext];
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const edges = [], seen = new Set();
  const add = (from, to, type, confidence) => {
    const k = `${from}>${to}:${type}`;
    if (from === to || seen.has(k)) return;
    seen.add(k);
    const at = m.nodes.find((n) => n.id === from).evidence[0].path;
    edges.push({ id: `e${edges.length + 1}`, from, to, type, desc: type === 'call' ? 'static import' : type, evidence: [{ path: at, lines: String(edges.length + 1) }], confidence, foundBy: 'static' });
  };
  // a frontend's imports are layered: most stay in their feature folder or go down to shared and core, a few cross to another
  // folder (a uniformly random graph would join every ordered pair of the seven folders, which no grouping can draw in 30 lines)
  const inFolder = (f) => web.filter((n) => n.paths[0].startsWith(`src/${f}/`));
  while (edges.length < 218) {
    const a = web[rnd(71)], r = rnd(10);
    const pool = r < 4 ? inFolder(a.paths[0].split('/')[1]) : r < 7 ? inFolder('shared') : r < 9 ? inFolder('core') : web;
    add(a.id, pool[rnd(pool.length)].id, 'call', edges.length % 9 === 0 ? 'inferred' : 'verified');
  }
  while (edges.length < 240) add(web[rnd(71)].id, api[rnd(6)].id, 'api', edges.length % 3 === 0 ? 'inferred' : 'verified');
  for (const a of api) add(a.id, rnd(2) ? 'orders-db' : 'cache', 'sql', 'verified');
  add('api-billing', 'pay-provider', 'api', 'verified'); add('api-files', 'mail-provider', 'api', 'inferred'); add('api-auth', 'cache', 'cache', 'verified');
  m.edges = edges;
  m.entities = []; m.relations = []; m.access = [];
  m.sequences = [{
    id: 'cross-folder', title: 'Cross-folder flow', summary: 'An order screen reads the shared layout and calls the API.',
    participants: [
      { id: 'pa', label: 'Orders store', sub: 'web', zone: 'zb-web', node: 'feature-orders-store' },
      { id: 'pb', label: 'Shared onboarding', sub: 'web', zone: 'zb-web', node: 'shared-onboarding' },
      { id: 'pc', label: 'Orders API', sub: 'api', zone: 'zs-api', node: 'api-orders' },
    ],
    steps: [
      { m: ['pa', 'pb'], k: 'call', t: 'read the layout', d: 'a static import', r: [] },
      { m: ['pb', 'pc'], k: 'api', t: 'place the order', d: 'a fetch', r: [] },
      { m: ['pc', 'pa'], k: 'api', t: 'reply', d: 'the order id', r: [] },
    ],
  }];
  const top = ['zb-web', 'zs-backend', 'zd-stores', 'zx-partners'];
  m.views = [
    { id: 'system', title: 'System', zones: top },
    { id: 'orders-detail', title: 'Orders detail', zones: ['zb-web'], nodes: web.filter((n) => n.id.startsWith('feature-orders-')).map((n) => n.id) },
    { id: 'release', title: 'Release', kind: 'deployment', zones: top },
    { id: 'trust', title: 'Trust', kind: 'trust', zones: top },
  ];
  return m;
};
const clsOf = (e) => (e.attrs.class ?? '').split(' ').filter(Boolean);
const isCls = (cls) => (e) => e.tagName === 'G' && clsOf(e).includes(cls);
const treeOf = (el) => [el, ...el.children.flatMap(treeOf)];
const insideRect = (a, b, eps = 0.01) => a.x >= b.x - eps && a.y >= b.y - eps && a.x + a.w <= b.x + b.w + eps && a.y + a.h <= b.y + b.h + eps;
const boxOfLay = (lay) => {
  const pts = [...Object.values(lay.zones), ...Object.values(lay.nodes),
    ...Object.values(lay.edges).flatMap((e) => e.sections.flatMap((s) => [s.startPoint, ...(s.bendPoints || []), s.endPoint])).map((p) => ({ x: p.x, y: p.y, w: 0, h: 0 }))];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of pts) { x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h); }
  return { w: x1 - x0, h: y1 - y0 };
};
// a selector matcher over the drawn stub tree (tag, classes, [attr] and [attr="v"], the last compound of a descendant
// selector, comma lists), so the flow player's marks land on what the viewer actually drew
const matchSel = (e, sel) => sel.split(',').some((one) => {
  const last = one.trim().split(/\s+/).pop();
  const m = /^([a-z]*)((?:\.[\w-]+)*)((?:\[[\w-]+(?:="[^"]*")?\])*)$/i.exec(last);
  if (!m) return false;
  if (m[1] && e.tagName !== m[1].toUpperCase()) return false;
  if (m[2].split('.').filter(Boolean).some((c) => !e.cls.has(c))) return false;
  for (const a of m[3].matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
    const ds = a[1].startsWith('data-') ? e.dataset[a[1].slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] : undefined;
    const v = e.attrs[a[1]] ?? ds;
    if (v === undefined || (a[2] !== undefined && String(v) !== a[2])) return false;
  }
  return true;
});

test('v40 folderGroups groups a view\'s nodes by the common folder of their paths at the depth that gives a sensible number of groups, one zone per group, falling back to zone, then node; deterministic', () => {
  assert.equal(typeof folderGroups, 'function', 'layout.mjs exports folderGroups(nodes)');
  assert.ok(Array.isArray(GROUP_TARGET) && GROUP_TARGET[0] >= 3 && GROUP_TARGET[1] <= 16 && GROUP_TARGET[0] < GROUP_TARGET[1], `GROUP_TARGET is about [4, 15] (got ${GROUP_TARGET})`);
  assert.equal(GROUP_EDGES_MIN, V.EDGE_DENSE_MIN, 'layout.mjs and the viewer agree on when a view is dense');
  assert.ok(GROUP_NODES_MIN > 34 && GROUP_NODES_MIN < 80, `a view is grouped above a node count between the golden map and the real case (got ${GROUP_NODES_MIN})`);
  const N = (id, paths, zone = 'z1') => ({ id, zone, paths });
  const shape = (g) => ({ rule: g.rule, groups: g.list.map((x) => [x.label, x.zone, x.nodes]) });
  // one level below the common root gives four groups: that depth is taken
  const four = [N('a1', ['src/a/x/**']), N('a2', ['src/a/y/**']), N('b1', ['src/b/x/**']), N('b2', ['src/b/y/**']), N('c1', ['src/c/x/**']), N('c2', ['src/c/z/**']), N('d1', ['src/d/q/**']), N('d2', ['src/d/r/**'])];
  const g4 = folderGroups(four);
  assert.deepEqual(shape(g4), { rule: 'folder', groups: [['src/a', 'z1', ['a1', 'a2']], ['src/b', 'z1', ['b1', 'b2']], ['src/c', 'z1', ['c1', 'c2']], ['src/d', 'z1', ['d1', 'd2']]] });
  for (const x of g4.list) for (const id of x.nodes) assert.equal(g4.of[id], x.id);
  assert.equal(new Set(g4.list.map((x) => x.id)).size, 4, 'group ids are unique');
  assert.ok(g4.list.every((x) => !four.some((n) => n.id === x.id)), 'a group id never collides with a node id');
  assert.deepEqual(folderGroups([...four].reverse()), g4, 'the input order does not change the grouping');
  // too few folders one level down: the next level is taken; a node whose own paths share a shallower folder keeps that folder
  const deep = [N('p1', ['src/a/x/1/**']), N('p2', ['src/a/x/2/**']), N('p3', ['src/a/y/1/**']), N('p4', ['src/a/y/2/**']), N('p5', ['src/b/z/**']), N('p6', ['src/b/z/k/**']), N('p7', ['src/b/w/**']), N('p8', ['src/b/w/k/**']), N('p9', ['src/a/x/**', 'src/a/y/**'])];
  assert.deepEqual(shape(folderGroups(deep)).groups.map((x) => x[0]), ['src/a/x', 'src/a/y', 'src/b/w', 'src/b/z'], 'depth 2 below the root: four folders');
  assert.equal(folderGroups(deep).of.p9, undefined, 'p9 (src/a, shallower than the chosen depth) is a group of one, drawn as itself');
  // one folder holds a node in two zones: a group never spans zones
  const split = [...four, N('a3', ['src/a/z/**'], 'z2'), N('a4', ['src/a/w/**'], 'z2')];
  const gs = folderGroups(split);
  assert.deepEqual(gs.list.filter((x) => x.label === 'src/a').map((x) => [x.zone, x.nodes]), [['z1', ['a1', 'a2']], ['z2', ['a3', 'a4']]]);
  // no paths: zones; one zone and no paths: nothing to group
  const bare = [N('m1', [], 'z1'), N('m2', [], 'z1'), N('m3', [], 'z2'), N('m4', [], 'z2'), N('m5', [], 'z3')];
  assert.deepEqual(shape(folderGroups(bare)), { rule: 'zone', groups: [['z1', 'z1', ['m1', 'm2']], ['z2', 'z2', ['m3', 'm4']]] });
  assert.deepEqual(shape(folderGroups(bare.map((n) => ({ ...n, zone: 'z1' })))), { rule: 'node', groups: [] });
});

test('v41 a dense single-zone view opens collapsed to one box per folder inside its zone, draws at most 30 edge groups with honest confidence, fits a 1568px panel at or above the floor, and expands one group at a time on click or Enter', async () => {
  const m = folderModel();
  assert.ok(m.nodes.length >= 80 && m.edges.length >= 240, `the fixture is shaped like the real case (${m.nodes.length} nodes, ${m.edges.length} edges)`);
  const lay = await layoutModel(m);
  assert.equal(JSON.stringify(await layoutModel(folderModel())), JSON.stringify(lay), 'the grouped layout is deterministic');
  // the golden map and BF8.4's dense copy have too few nodes to be grouped; a small sub-view of the dense map is not grouped either
  for (const v of model.views) assert.equal(layout.views[v.id].groups, undefined, `golden ${v.id} is grouped`);
  assert.equal(lay.views['orders-detail'].groups, undefined, 'a ten-node sub-view is grouped');
  const pathsOf = Object.fromEntries(m.nodes.map((n) => [n.id, n.paths])), zoneOf = Object.fromEntries(m.nodes.map((n) => [n.id, n.zone]));
  const under = (p, folder) => p === folder || p.startsWith(`${folder}/`);
  for (const vid of ['system', 'release', 'trust']) {
    const vl = lay.views[vid], g = vl.groups;
    assert.ok(g, `${vid}: a dense whole-system view has no groups`);
    assert.equal(g.rule, 'folder');
    const viewIds = Object.keys(vl.nodes);
    assert.deepEqual(g.list.filter((x) => x.zone === 'zb-web').map((x) => x.label).sort(), FOLDERS.map((f) => `src/${f}`).sort(), `${vid}: the browser zone is one group per web folder`);
    const shown = g.list.length + viewIds.filter((id) => !(id in g.of)).length;
    assert.ok(g.list.length >= GROUP_TARGET[0] && g.list.length <= GROUP_TARGET[1], `${vid}: ${g.list.length} groups`);
    assert.ok(shown <= 20, `${vid}: ${shown} boxes when collapsed`);
    for (const grp of g.list) {
      assert.ok(grp.nodes.length >= 2, `${grp.id}: a group of one is drawn as its node`);
      for (const id of grp.nodes) {
        assert.equal(g.of[id], grp.id);
        assert.equal(zoneOf[id], grp.zone, `${id} is not in its group's zone`);
        for (const p of pathsOf[id]) assert.ok(under(p, grp.label), `${id}: ${p} is not under ${grp.label}`);
      }
    }
    // collapsed: a box per group inside its zone, members not placed, one route per drawn group pair
    const c = g.collapsed;
    for (const grp of g.list) {
      assert.ok(c.nodes[grp.id] && insideRect(c.nodes[grp.id], c.zones[grp.zone]), `${vid}: ${grp.id} has no box inside ${grp.zone}`);
      for (const id of grp.nodes) assert.equal(c.nodes[id], undefined, `${vid}: member ${id} is placed in the collapsed state`);
    }
    const viewEdges = m.edges.filter((e) => viewIds.includes(e.from) && viewIds.includes(e.to));
    const lines = V.aggregateEdges(viewEdges, (id) => V.drawnAs(g, null, id));
    assert.ok(lines.length <= 30, `${vid}: ${lines.length} edge groups when collapsed`);
    for (const l of lines) if (l.from !== l.to) assert.ok(c.edges[`${l.from}>${l.to}`], `${vid}: ${l.from}>${l.to} is not routed`);
    const box = boxOfLay(c), fs = V.figureScale(box.w, 1568);
    assert.ok(fs.fitted && fs.scale >= V.FIG_MIN_SCALE, `${vid}: the collapsed canvas ${Math.round(box.w)}x${Math.round(box.h)} does not fit 1568px at the floor`);
    // one-open states: the open group's members inside its frame, every other group still a box
    for (const grp of g.list) {
      const o = g.open[grp.id];
      assert.ok(o, `${vid}: no laid-out state with ${grp.id} open`);
      for (const id of grp.nodes) assert.ok(o.nodes[id] && insideRect(o.nodes[id], o.nodes[grp.id]), `${vid}: ${id} is not inside its open frame`);
      for (const other of g.list) if (other !== grp) { assert.ok(o.nodes[other.id]); for (const id of other.nodes) assert.equal(o.nodes[id], undefined); }
    }
  }
  // the drawing: the system view opens collapsed
  const sys = lay.views.system.groups, viewIds = Object.keys(lay.views.system.nodes);
  const ungrouped = viewIds.filter((id) => !(id in sys.of)).sort();
  const html = renderHtml({ model: m, layout: lay, mode: 'clean' });
  const r = flowRig(viewerScriptOf(html), html);
  const drawn = () => treeOf(r.svg);
  const grps = () => drawn().filter(isCls('grp'));
  const elOf = (gid) => grps().find((e) => e.attrs['data-group'] === gid);
  const nodeIds = () => drawn().filter(isCls('node')).map((e) => e.attrs['data-id']).sort();
  const visible = () => drawn().filter((e) => (isCls('agg')(e) || isCls('edge')(e)) && !clsOf(e).includes('agg-hide'));
  assert.equal(grps().length, sys.list.length, 'one box per group');
  for (const el of grps()) {
    const grp = sys.list.find((x) => x.id === el.attrs['data-group']);
    assert.ok(grp, `a drawn box names no group: ${el.attrs['data-group']}`);
    assert.equal(el.attrs['aria-expanded'], 'false');
    assert.equal(el.attrs.role, 'button'); assert.equal(el.attrs.tabindex, '0');
    const texts = treeOf(el).map((t) => String(t.textContent));
    assert.ok(texts.includes(grp.label), `${grp.id}: the box is not labelled ${grp.label}`);
    assert.ok(texts.includes(`${grp.nodes.length} nodes`), `${grp.id}: the box does not count its ${grp.nodes.length} nodes`);
  }
  assert.deepEqual(nodeIds(), ungrouped, 'collapsed: only the ungrouped nodes are drawn as nodes');
  assert.ok(visible().length <= 30, `collapsed: ${visible().length} edge groups drawn`);
  const vb = String(r.svg.attrs.viewBox ?? '').split(' ').map(Number);
  assert.ok(vb.length === 4 && V.figureScale(vb[2], 1568).fitted, `the drawn canvas ${vb} does not fit 1568px`);
  const honest = () => {
    for (const a of drawn().filter(isCls('agg'))) {
      const ids = a.attrs['data-ids'].split(' '), members = ids.map((id) => m.edges.find((e) => e.id === id));
      const inf = members.filter((e) => e.confidence === 'inferred').length;
      assert.equal(clsOf(a).includes('inferred'), inf === ids.length, `${a.attrs['data-from']}>${a.attrs['data-to']}: the inferred class`);
      assert.equal(clsOf(a).includes('mixed'), inf > 0 && inf < ids.length, `${a.attrs['data-from']}>${a.attrs['data-to']}: the mixed class`);
    }
  };
  honest();
  // click opens a group: its nodes drawn, every other group still a box, its edges to other groups aggregated per node and group
  const ev = (el, extra = {}) => ({ target: el, defaultPrevented: false, stopPropagation() {}, preventDefault() { this.defaultPrevented = true; }, ...extra });
  const orders = sys.list.find((x) => x.label === 'src/feature-orders'), shared = sys.list.find((x) => x.label === 'src/shared');
  elOf(orders.id).dispatch('click', ev(elOf(orders.id)));
  assert.deepEqual(nodeIds(), [...ungrouped, ...orders.nodes].sort(), 'a click does not draw the group\'s nodes');
  assert.equal(elOf(orders.id).attrs['aria-expanded'], 'true');
  assert.ok(grps().filter((e) => e !== elOf(orders.id)).every((e) => e.attrs['aria-expanded'] === 'false'), 'another group opened too');
  const ends = visible().flatMap((e) => [e.attrs['data-from'], e.attrs['data-to']]).filter(Boolean);
  for (const id of ends) assert.ok(!(id in sys.of) || orders.nodes.includes(id) || sys.list.some((x) => x.id === id), `a line ends at ${id}, a member of a collapsed group`);
  assert.ok(drawn().filter(isCls('agg')).some((a) => orders.nodes.includes(a.attrs['data-from']) && sys.list.some((x) => x.id === a.attrs['data-to'])), 'no aggregate from an open node to a collapsed group');
  honest();
  // Enter on another group opens it and closes the first: one group is open at a time
  const k = ev(elOf(shared.id), { key: 'Enter' });
  elOf(shared.id).dispatch('keydown', k);
  assert.equal(k.defaultPrevented, true, 'Enter on a group is handled');
  assert.deepEqual(nodeIds(), [...ungrouped, ...shared.nodes].sort(), 'Enter does not open the group');
  assert.equal(elOf(orders.id).attrs['aria-expanded'], 'false', 'the first group stayed open');
  // a click on the open group's frame collapses it again
  elOf(shared.id).dispatch('click', ev(elOf(shared.id)));
  assert.deepEqual(nodeIds(), ungrouped, 'a second click does not collapse the group');
  // auto-expand: a target inside a collapsed group opens its group; a target already shown keeps the open group
  const a = 'feature-orders-store', b = 'shared-onboarding';
  assert.equal(V.drawnAs(sys, null, a), sys.of[a]); assert.equal(V.drawnAs(sys, sys.of[a], a), a); assert.equal(V.drawnAs(sys, null, 'pay-provider'), 'pay-provider');
  assert.equal(V.groupToOpen(sys, [a], null), sys.of[a]);
  assert.equal(V.groupToOpen(sys, [a, b], sys.of[b]), sys.of[b], 'a group holding one of the targets stays open');
  assert.equal(V.groupToOpen(sys, ['pay-provider'], sys.of[b]), sys.of[b]);
  assert.equal(V.groupToOpen(sys, ['pay-provider'], null), null);
  // the flow player on a node inside a collapsed group: the group opens, the node is lit, the other group's box stands in for its node
  r.svg.querySelectorAll = (sel) => drawn().filter((e) => matchSel(e, sel));
  r.svg.querySelector = (sel) => r.svg.querySelectorAll(sel)[0] ?? null;
  r.playBtn().dispatch('click');
  assert.ok(nodeIds().includes(a), 'the flow does not open the group of its first node');
  const hot = drawn().filter((e) => e.cls.has('flow-hot'));
  assert.ok(hot.some((e) => isCls('node')(e) && e.attrs['data-id'] === a), `${a} is not lit`);
  assert.ok(hot.some((e) => isCls('grp')(e) && e.attrs['data-group'] === sys.of[b]), `the box of ${b}'s group is not lit`);
  // the drawing is deterministic
  assert.equal(renderHtml({ model: m, layout: await layoutModel(folderModel()), mode: 'clean' }), html);
});

// BF8.15 (BUG-66-v3w): measured after BF8.11 on the real frontend map: 15 folder groups, 74 aggregate lines (most of them a single
// import), routed as orthogonal buses across the whole figure, a 2832px canvas that opened at the floor with sideways scroll
// and the leftmost group label cut ("uild config"). The spread fixture is shaped like that: twelve web folders with long names,
// the API folder and two store folders (fifteen folder keys), every feature folder leaning on shared and core, and a thin web of
// one-import lines between the feature folders and to the API. `cross` (tenths of the ordered feature pairs that get a one-import
// line) gives two shapes the layout must both fit: 3 is tangled (about 65 lines, layered deep), 0 is flat (ten feature boxes in
// one layer, the wide case).
const SPREAD = ['build-config', 'authentication', 'billing-invoices', 'order-management', 'product-catalog', 'search-results', 'administration', 'reports-dashboard', 'account-settings', 'notifications-inbox', 'shared', 'core'];
const INBOX = 'notifications-inbox', REPORTS = 'reports-dashboard';
const spreadModel = (cross = 3) => {
  const m = folderModel();
  const node = (id, zone, kind, paths) => ({ id, zone, kind, level: 3, title: id, sub: [], role: `the ${id} module`, facts: [], evidence: [{ path: paths[0] ? paths[0].replace('**', 'index.ts') : `vendor/${id}.ts`, lines: '1' }], paths });
  const web = SPREAD.flatMap((f) => [0, 1, 2, 3, 4].map((j) => node(`${f}-m${j}`, 'zb-web', 'module', [`src/${f}/m${j}/**`])));
  const keep = m.nodes.filter((n) => n.zone !== 'zb-web');
  m.nodes = [...web, ...keep];
  const api = keep.filter((n) => n.zone === 'zs-api');
  let seed = 11;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const edges = [], seen = new Set();
  const add = (from, to, type, confidence = 'verified') => {
    const k = `${from}>${to}:${type}`;
    if (from === to || seen.has(k)) return;
    seen.add(k);
    edges.push({ id: `s${edges.length + 1}`, from, to, type, desc: type === 'call' ? 'static import' : type, evidence: [{ path: `src/x/${edges.length + 1}.ts`, lines: '1' }], confidence, foundBy: 'static' });
  };
  const of = (f) => web.filter((n) => n.id.startsWith(`${f}-`));
  const features = SPREAD.filter((f) => f !== 'shared' && f !== 'core');
  for (const f of SPREAD) for (let i = 0; i < 8; i++) { const p = of(f); add(p[rnd(5)].id, p[rnd(5)].id, 'call'); }
  for (const f of features) {
    for (let i = 0; i < 3; i++) add(of(f)[i].id, of('shared')[rnd(5)].id, 'call', i === 2 ? 'inferred' : 'verified');
    for (let i = 0; i < 2; i++) add(of(f)[i + 2].id, of('core')[rnd(5)].id, 'call');
  }
  // the thin web: one import between two feature folders, `cross` tenths of the ordered pairs (inbox -> reports is set below)
  for (const a of features) for (const b of features) if (a !== b && !(a === INBOX && b === REPORTS) && rnd(10) < cross) add(of(a)[rnd(5)].id, of(b)[rnd(5)].id, 'call', rnd(4) === 0 ? 'inferred' : 'verified');
  for (let i = 0; i < 20; i++) add(web[rnd(web.length)].id, api[rnd(api.length)].id, 'api', i % 3 === 0 ? 'inferred' : 'verified');
  add(`${INBOX}-m0`, `${REPORTS}-m0`, 'call');
  add(`${REPORTS}-m0`, 'api-orders', 'api');
  for (const a of api) add(a.id, rnd(2) ? 'orders-db' : 'cache', 'sql');
  add('api-billing', 'pay-provider', 'api'); add('api-files', 'mail-provider', 'api', 'inferred');
  m.edges = edges;
  m.sequences = [{
    id: 'thin-flow', title: 'A thin flow', summary: 'An inbox screen reads a report and the report calls the API.',
    participants: [
      { id: 'pa', label: 'Inbox', sub: 'web', zone: 'zb-web', node: `${INBOX}-m0` },
      { id: 'pb', label: 'Reports', sub: 'web', zone: 'zb-web', node: `${REPORTS}-m0` },
      { id: 'pc', label: 'Orders API', sub: 'api', zone: 'zs-api', node: 'api-orders' },
    ],
    steps: [
      { m: ['pa', 'pb'], k: 'call', t: 'read a report', d: 'a static import', r: [] },
      { m: ['pb', 'pc'], k: 'api', t: 'fetch the orders', d: 'a fetch', r: [] },
    ],
  }];
  const top = ['zb-web', 'zs-backend', 'zd-stores', 'zx-partners'];
  m.views = [{ id: 'system', title: 'System', zones: top }, { id: 'trust', title: 'Trust', kind: 'trust', zones: top }];
  return m;
};
const lineKey = (l) => `${l.from}>${l.to}:${l.type}`;

test('v42 a spread grouped map (15 folder keys, most relations a single import): the grouped system and trust views fit a 1568px panel at or above the floor, the default drawing shows at most LINE_SHOW_MAX of the heaviest relations, and a Show all button states the hidden count and reveals every line', async () => {
  assert.equal(typeof V.linesShown, 'function', 'the viewer exports linesShown(lines), the relations drawn by default');
  assert.ok(Number.isInteger(V.LINE_WEIGHT_MIN) && V.LINE_WEIGHT_MIN >= 2, `a relation is drawn by default from a weight of 2 or more (LINE_WEIGHT_MIN ${V.LINE_WEIGHT_MIN})`);
  assert.ok(Number.isInteger(V.LINE_SHOW_MAX) && V.LINE_SHOW_MAX >= 10 && V.LINE_SHOW_MAX <= 30, `at most about 10-30 lines by default (LINE_SHOW_MAX ${V.LINE_SHOW_MAX})`);
  // the rule on its own: a view with few lines keeps all of them; a crowded one keeps the heaviest, never a single import
  const L = (from, to, count, type = 'call') => ({ from, to, type, count, ids: [], confidence: 'verified', inferred: 0 });
  const few = [L('a', 'b', 1), L('b', 'c', 1), L('c', 'a', 5)];
  assert.deepEqual(V.linesShown(few), few, 'a view with few lines is not thinned');
  const crowd = [];
  for (let i = 0; i < 60; i++) crowd.push(L(`g${i % 12}`, `g${(i * 5 + 1) % 12}x${i}`, i % 4 === 0 ? 1 + (i % 9) : 1));
  const kept = V.linesShown(crowd);
  assert.ok(kept.length <= V.LINE_SHOW_MAX, `${kept.length} lines kept`);
  assert.ok(kept.length > 0 && kept.every((l) => l.count >= V.LINE_WEIGHT_MIN), 'a kept line is under the weight threshold');
  const minKept = Math.min(...kept.map((l) => l.count));
  assert.ok(crowd.filter((l) => !kept.includes(l)).every((l) => l.count <= minKept), 'a hidden line is heavier than a kept one');
  assert.deepEqual(V.linesShown([...crowd].reverse()).map(lineKey).sort(), kept.map(lineKey).sort(), 'the choice depends on the input order');

  for (const cross of [3, 0]) {
    const mx = spreadModel(cross);
    const lx = await layoutModel(mx);
    assert.equal(JSON.stringify(await layoutModel(spreadModel(cross))), JSON.stringify(lx), `cross ${cross}: the grouped layout is deterministic`);
    for (const vid of ['system', 'trust']) {
      const vl = lx.views[vid], g = vl.groups;
      assert.ok(g && g.list.length >= 12, `cross ${cross} ${vid}: the spread map is grouped into at least 12 boxes (${g && g.list.length})`);
      // every state: collapsed and each one-open state fits the wide panel; the collapsed one is about a screen tall
      for (const [state, c] of [['collapsed', g.collapsed], ...Object.entries(g.open)]) {
        const box = boxOfLay(c), fs = V.figureScale(box.w, 1568);
        assert.ok(fs.fitted && fs.scale >= V.FIG_MIN_SCALE, `cross ${cross} ${vid} ${state}: the canvas ${Math.round(box.w)}x${Math.round(box.h)} does not fit 1568px at or above the floor`);
      }
      // the lines are not orthogonal buses: one section from a side of one box to a side of the other, either direct (at most one
      // bend, the midpoint of a bow) or, where no direct line keeps off the boxes between (BUG-67-v3w, v46), a detour of square
      // stretches that leaves and enters its boxes square to their sides; the lines that can be direct are
      const onSide = (p, r) => (Math.abs(p.x - r.x) < 0.02 || Math.abs(p.x - r.x - r.w) < 0.02 || Math.abs(p.y - r.y) < 0.02 || Math.abs(p.y - r.y - r.h) < 0.02) && p.x >= r.x - 0.02 && p.x <= r.x + r.w + 0.02 && p.y >= r.y - 0.02 && p.y <= r.y + r.h + 0.02;
      const square = (p, q) => Math.abs(p.x - q.x) < 0.02 || Math.abs(p.y - q.y) < 0.02;
      const across = (p, q, r) => (Math.abs(p.x - r.x) < 0.02 || Math.abs(p.x - r.x - r.w) < 0.02 ? Math.abs(p.y - q.y) < 0.02 : Math.abs(p.x - q.x) < 0.02);
      let detours = 0;
      for (const [k, route] of Object.entries(g.collapsed.edges)) {
        const [a, b] = k.split('>'), s = route.sections, bends = s[0].bendPoints ?? [];
        assert.equal(s.length, 1, `cross ${cross} ${vid} ${k}: not one section (${JSON.stringify(s)})`);
        assert.ok(onSide(s[0].startPoint, g.collapsed.nodes[a]) && onSide(s[0].endPoint, g.collapsed.nodes[b]), `cross ${cross} ${vid} ${k}: the line does not run from box side to box side`);
        if (bends.length <= 1) continue;
        detours++;
        const pts = [s[0].startPoint, ...bends, s[0].endPoint];
        assert.ok(pts.every((p, i) => i === 0 || square(pts[i - 1], p)), `cross ${cross} ${vid} ${k}: a detour stretch is not square (${JSON.stringify(pts)})`);
        assert.ok(across(pts[0], pts[1], g.collapsed.nodes[a]) && across(pts.at(-1), pts.at(-2), g.collapsed.nodes[b]), `cross ${cross} ${vid} ${k}: the detour does not leave and enter square to the sides`);
      }
      assert.ok(detours < Object.keys(g.collapsed.edges).length, `cross ${cross} ${vid}: every one of the ${detours} lines takes a detour`);
      const box = boxOfLay(g.collapsed);
      assert.ok(box.h <= 1000, `cross ${cross} ${vid}: the collapsed canvas is ${Math.round(box.w)}x${Math.round(box.h)}, taller than a screen`);
      const viewIds = Object.keys(vl.nodes);
      const lines = V.aggregateEdges(mx.edges.filter((e) => viewIds.includes(e.from) && viewIds.includes(e.to)), (id) => V.drawnAs(g, null, id)).filter((l) => l.from !== l.to);
      if (cross) assert.ok(lines.length >= 60 && lines.filter((l) => l.count === 1).length > lines.length / 2, `${vid}: shaped like the real case (${lines.length} lines)`);
      assert.ok(V.linesShown(lines).length <= V.LINE_SHOW_MAX);
    }
  }

  // the drawing: the system view opens collapsed with the heaviest lines only, and the toggle names what it hides
  const m = spreadModel(), lay = await layoutModel(m);
  const html = renderHtml({ model: m, layout: lay, mode: 'clean' });
  const r = flowRig(viewerScriptOf(html), html);
  const drawn = () => treeOf(r.svg);
  const lineEls = () => drawn().filter((e) => (isCls('agg')(e) || isCls('edge')(e)) && !clsOf(e).includes('agg-hide'));
  const visible = () => lineEls().filter((e) => !clsOf(e).includes('rel-hide'));
  const total = lineEls().length;
  assert.ok(total >= 60, `${total} relation lines drawn in the collapsed system view`);
  assert.ok(visible().length > 0 && visible().length <= V.LINE_SHOW_MAX, `${visible().length} lines shown by default`);
  const tog = r.doc.created.find((e) => e.cls.has('allrel'));
  assert.ok(tog, 'no Show all relations control');
  assert.equal(tog.tagName, 'BUTTON', 'the toggle is a button, so the keyboard reaches it');
  assert.equal(tog.hidden, false, 'the toggle is hidden while lines are hidden');
  const hiddenN = total - visible().length;
  assert.match(String(tog.textContent), new RegExp(`Show all ${total} relations`), `the toggle reads "${tog.textContent}"`);
  assert.match(String(tog.textContent), new RegExp(`${hiddenN} hidden`), `the toggle does not state the ${hiddenN} hidden`);
  assert.equal(tog.attrs['aria-pressed'], 'false');
  const click = (el) => el.dispatch('click', { target: el, defaultPrevented: false, stopPropagation() {}, preventDefault() { this.defaultPrevented = true; } });
  click(tog);
  assert.equal(visible().length, total, 'Show all does not reveal every line');
  assert.equal(tog.attrs['aria-pressed'], 'true');
  click(tog);
  assert.equal(visible().length, total - hiddenN, 'a second press does not go back to the heaviest lines');
  // confidence stays honest on every drawn line, shown or hidden
  for (const a of drawn().filter(isCls('agg'))) {
    const members = a.attrs['data-ids'].split(' ').map((id) => m.edges.find((e) => e.id === id)), inf = members.filter((e) => e.confidence === 'inferred').length;
    assert.equal(clsOf(a).includes('inferred'), inf === members.length); assert.equal(clsOf(a).includes('mixed'), inf > 0 && inf < members.length);
  }
  // the flow player shows the single-import line it walks: the lit line is never a hidden one
  r.svg.querySelectorAll = (sel) => drawn().filter((e) => matchSel(e, sel));
  r.svg.querySelector = (sel) => r.svg.querySelectorAll(sel)[0] ?? null;
  r.playBtn().dispatch('click');
  const hotLines = drawn().filter((e) => e.cls.has('flow-hot') && (isCls('agg')(e) || isCls('edge')(e)));
  assert.ok(hotLines.length > 0, 'the flow lights no line');
  for (const e of hotLines) assert.notEqual(e.style.display, 'none', `the lit line ${e.attrs['data-f']}>${e.attrs['data-t']} is hidden`);
  // a hidden line is drawn, so a hover brings it out: focus a box with a hidden line and that line shows
  r.svg.querySelectorAll = (sel) => drawn().filter((e) => matchSel(e, sel));
  const thin = lineEls().find((e) => clsOf(e).includes('rel-hide') && lay.views.system.groups.list.some((x) => x.id === e.attrs['data-f']));
  assert.ok(thin, 'no hidden line from a group box');
  assert.equal(thin.style.display, 'none', 'a hidden line is displayed');
  const box = drawn().find((e) => isCls('grp')(e) && e.attrs['data-group'] === thin.attrs['data-f']);
  box.dispatch('mouseenter', { target: box });
  assert.notEqual(thin.style.display, 'none', 'hovering its box does not bring out the hidden line');
  box.dispatch('mouseleave', { target: box });
  assert.equal(thin.style.display, 'none', 'the hidden line stays out after the hover');
  assert.equal(renderHtml({ model: m, layout: await layoutModel(spreadModel()), mode: 'clean' }), html, 'the drawing is deterministic');
});

// BF8.16 (BUG-67-v3w): after BF8.15 the grouped overview of a real 81-node map still drew lines into its hub groups (shared and
// core, eleven nodes each) bunched in one band through the gap between rows, all ending on one point of the hub's side, and a
// line no side or bow kept clear took the route crossing the fewest boxes - over unrelated boxes. Every route of the collapsed
// state (each line, shown or behind Show all) must clear every box but its own two, never run through its own boxes, and the
// lines at one box must meet it at distinct points (fan-in ports).
const PORT_GAP = 4;
// the part of segment p-q inside rectangle r shrunk by `inset` (Liang-Barsky); true when any of it is left
const segHitsRect = (p, q, r, inset = 1) => {
  const x0 = r.x + inset, y0 = r.y + inset, x1 = r.x + r.w - inset, y1 = r.y + r.h - inset;
  if (x1 <= x0 || y1 <= y0) return false;
  const dx = q.x - p.x, dy = q.y - p.y;
  let t0 = 0, t1 = 1;
  for (const [pp, qq] of [[-dx, p.x - x0], [dx, x1 - p.x], [-dy, p.y - y0], [dy, y1 - p.y]]) {
    if (pp === 0) { if (qq < 0) return false; continue; }
    const t = qq / pp;
    if (pp < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return t1 - t0 > 1e-9;
};
// the points a group-state route is drawn through: a section with one bend point is the quadratic whose midpoint that is
// (sampled finely), any other is the polyline through its points
const routePoints = (route) => route.sections.flatMap((s) => {
  const b = s.bendPoints ?? [], p = s.startPoint, q = s.endPoint;
  if (b.length !== 1) return [p, ...b, q];
  const c = { x: 2 * b[0].x - (p.x + q.x) / 2, y: 2 * b[0].y - (p.y + q.y) / 2 };
  return Array.from({ length: 65 }, (_, i) => { const t = i / 64, u = 1 - t; return { x: u * u * p.x + 2 * u * t * c.x + t * t * q.x, y: u * u * p.y + 2 * u * t * c.y + t * t * q.y }; });
});
// the points of a drawn path (absolute M, L and Q commands, as the viewer writes them), each Q sampled finely
const drawnPoints = (d) => {
  const pts = [];
  for (const [, cmd, args] of d.matchAll(/([MLQ])\s*([^MLQ]*)/g)) {
    const n = args.trim().split(/[\s,]+/).map(Number);
    if (cmd === 'Q') {
      const p = pts[pts.length - 1], c = { x: n[0], y: n[1] }, q = { x: n[2], y: n[3] };
      for (let i = 1; i <= 16; i++) { const t = i / 16, u = 1 - t; pts.push({ x: u * u * p.x + 2 * u * t * c.x + t * t * q.x, y: u * u * p.y + 2 * u * t * c.y + t * t * q.y }); }
    } else pts.push({ x: n[0], y: n[1] });
  }
  return pts;
};
// lines: [{key, a, b, pts}] from box a to box b; boxes: {id: rect}
const lineDefects = (boxes, lines) => {
  const crossings = [], bunched = [];
  const ends = new Map();
  for (const { key: k, a, b, pts } of lines) {
    for (const [id, r] of Object.entries(boxes)) {
      for (let i = 0; i + 1 < pts.length; i++) {
        if (segHitsRect(pts[i], pts[i + 1], r)) { crossings.push(`${k} ${id === a || id === b ? 'runs through its own box' : 'crosses'} ${id}`); break; }
      }
    }
    for (const [id, p] of [[a, pts[0]], [b, pts[pts.length - 1]]]) {
      if (!ends.has(id)) ends.set(id, []);
      ends.get(id).push([k, p]);
    }
  }
  for (const [id, list] of ends) {
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const [ka, p] = list[i], [kb, q] = list[j];
      if (Math.hypot(p.x - q.x, p.y - q.y) < PORT_GAP) bunched.push(`${ka} and ${kb} meet ${id} at the same point (${Math.round(p.x)},${Math.round(p.y)})`);
    }
  }
  return { crossings, bunched };
};
const overviewDefects = (c) => lineDefects(c.nodes, Object.entries(c.edges).map(([key, route]) => { const [a, b] = key.split('>'); return { key, a, b, pts: routePoints(route) }; }));

test('v46 in the grouped overview of the dense fixtures no route of a line intersects a box other than its two endpoints (nor runs through its own), and the lines at one box end at distinct points along its sides', async () => {
  // the checker itself: a segment over a box is caught, one touching its side or passing beside it is not
  const R = { x: 100, y: 100, w: 100, h: 50 };
  assert.equal(segHitsRect({ x: 0, y: 125 }, { x: 300, y: 125 }, R), true);
  assert.equal(segHitsRect({ x: 0, y: 100 }, { x: 300, y: 100 }, R), false, 'running along a side is not a crossing');
  assert.equal(segHitsRect({ x: 150, y: 150 }, { x: 150, y: 300 }, R), false, 'leaving from a side is not a crossing');
  assert.equal(segHitsRect({ x: 0, y: 0 }, { x: 90, y: 300 }, R), false);
  assert.deepEqual(overviewDefects({ nodes: { a: { x: 0, y: 0, w: 50, h: 50 }, b: { x: 200, y: 0, w: 50, h: 50 }, c: { x: 100, y: 0, w: 50, h: 50 } }, edges: { 'a>b': { sections: [{ startPoint: { x: 50, y: 25 }, endPoint: { x: 200, y: 25 } }] }, 'c>b': { sections: [{ startPoint: { x: 125, y: 50 }, bendPoints: [{ x: 150, y: 80 }], endPoint: { x: 200, y: 25 } }] } } }),
    { crossings: ['a>b crosses c'], bunched: ['a>b and c>b meet b at the same point (200,25)'] }, 'the defect finder finds a crossing and a shared end point');

  const fixtures = [['folder', folderModel(), ['system', 'release', 'trust']], ['spread 3', spreadModel(3), ['system', 'trust']], ['spread 0', spreadModel(0), ['system', 'trust']]];
  for (const [name, m, views] of fixtures) {
    const lay = await layoutModel(m);
    for (const vid of views) {
      const g = lay.views[vid].groups;
      assert.ok(g && Object.keys(g.collapsed.edges).length > 0, `${name} ${vid}: no grouped overview to check`);
      const { crossings, bunched } = overviewDefects(g.collapsed);
      assert.deepEqual(crossings, [], `${name} ${vid}: ${crossings.length} lines cross a box`);
      assert.deepEqual(bunched, [], `${name} ${vid}: ${bunched.length} pairs of lines share an end point`);
    }
    // what the viewer draws: every line of the collapsed system view (shown or behind Show all), read from its drawn path, against
    // the drawn boxes - the per-type offsets and the detours' rounded corners included
    const html = renderHtml({ model: m, layout: lay, mode: 'clean' });
    const r = flowRig(viewerScriptOf(html), html);
    const all = treeOf(r.svg);
    const nodes = {};
    for (const e of all.filter((x) => isCls('grp')(x) || isCls('node')(x))) {
      const rc = e.children.find((c) => c.tagName === 'RECT');
      nodes[e.attrs['data-group'] ?? e.attrs['data-id']] = { x: +rc.attrs.x, y: +rc.attrs.y, w: +rc.attrs.width, h: +rc.attrs.height };
    }
    const lineEls = all.filter((x) => isCls('edge')(x) && !clsOf(x).includes('agg-hide'));
    assert.ok(lineEls.length >= Object.keys(lay.views.system.groups.collapsed.edges).length, `${name}: ${lineEls.length} lines drawn`);
    const lines = lineEls.map((e) => {
      const a = e.attrs['data-f'], b = e.attrs['data-t'];
      return { key: `${a}>${b}:${e.attrs['data-k']}`, a, b, pts: drawnPoints(e.children.find((c) => clsOf(c).includes('ln')).attrs.d) };
    });
    const { crossings, bunched } = lineDefects(nodes, lines);
    assert.deepEqual(crossings, [], `${name}: ${crossings.length} drawn lines cross a box`);
    assert.deepEqual(bunched, [], `${name}: ${bunched.length} pairs of drawn lines share an end point`);
  }
});

// BF8.18 (BUG-69-v3w): the count badges near a hub group piled on each other. The layout places every badge of a group state
// (route.badges, by relation type) clear of the others; the viewer draws each one at that point, so in the drawing too no two
// count pills of the collapsed overview overlap - shown lines and the ones behind Show all alike.
test('v47 the grouped overview of the dense fixtures draws each count badge at the point the layout placed it, and no two count badges overlap', async () => {
  for (const [name, m] of [['folder', folderModel()], ['spread 3', spreadModel(3)], ['spread 0', spreadModel(0)]]) {
    const lay = await layoutModel(m);
    const c = lay.views.system.groups.collapsed;
    const html = renderHtml({ model: m, layout: lay, mode: 'clean' });
    const r = flowRig(viewerScriptOf(html), html);
    const aggs = treeOf(r.svg).filter((x) => isCls('agg')(x));
    assert.ok(aggs.length > 0, `${name}: no count badge drawn`);
    const pills = aggs.map((e) => {
      const rc = e.children.find((x) => clsOf(x).includes('agg-b'));
      const p = { k: `${e.attrs['data-f']}>${e.attrs['data-t']} ${e.attrs['data-k']}`, x: +rc.attrs.x, y: +rc.attrs.y, w: +rc.attrs.width, h: +rc.attrs.height };
      const types = [...new Set(m.edges.filter((x) => e.attrs['data-ids'].split(' ').includes(x.id)).map((x) => x.type))];
      const at = c.edges[`${e.attrs['data-f']}>${e.attrs['data-t']}`].badges?.[types[0]];
      assert.ok(at, `${name}: ${p.k} has no badge point in the layout`);
      assert.ok(Math.abs(p.x + p.w / 2 - at.x) < 0.01 && Math.abs(p.y + p.h / 2 - at.y) < 0.01, `${name}: ${p.k} is drawn at (${p.x + p.w / 2},${p.y + p.h / 2}), not at the layout's (${at.x},${at.y})`);
      return p;
    });
    const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    const clash = [];
    for (let i = 0; i < pills.length; i++) for (let j = i + 1; j < pills.length; j++) if (hit(pills[i], pills[j])) clash.push(`${pills[i].k} / ${pills[j].k}`);
    assert.deepEqual(clash, [], `${name}: ${clash.length} pairs of drawn count badges overlap`);
  }
});

test('v48 linesShown keeps every line `keep` asks for (a boundary-crossing or open-group line) even past LINE_SHOW_MAX, and caps only the optional heavy lines in the slots that remain (BF8-R4)', () => {
  const L = (from, to, count, type = 'call') => ({ from, to, type, count, ids: [], confidence: 'verified', inferred: 0 });
  const M = V.LINE_SHOW_MAX;
  const isMust = (l) => l.from.startsWith('m');
  // more must-lines than the cap, all of one relation, among plenty of heavy optional lines
  const musts = Array.from({ length: M + 5 }, (_, i) => L(`m${i}`, `z${i}`, 1));
  const heavy = Array.from({ length: 30 }, (_, i) => L(`h${i}`, `y${i}`, 2 + (i % 7)));
  const all = [...heavy, ...musts];
  const kept = V.linesShown(all, isMust);
  for (const l of musts) assert.ok(kept.includes(l), `the must-line ${lineKey(l)} is hidden by default`);
  assert.equal(kept.length, musts.length, `with ${musts.length} must-lines past the cap, no optional line fits (${kept.length} kept)`);
  assert.deepEqual(V.linesShown([...all].reverse(), isMust).map(lineKey).sort(), kept.map(lineKey).sort(), 'the choice depends on the input order');
  // fewer must-lines than the cap: they all stay and the remaining slots go to the heaviest optional lines, M lines in all
  const few = musts.slice(0, 6);
  const mixed = V.linesShown([...heavy, ...few, L('q1', 'q2', 1), L('q3', 'q4', 1)], isMust);
  for (const l of few) assert.ok(mixed.includes(l), `the must-line ${lineKey(l)} is hidden by default`);
  assert.equal(mixed.length, M, `the cap holds the remaining slots for optional lines (${mixed.length} kept)`);
  const optional = mixed.filter((l) => !isMust(l));
  assert.equal(optional.length, M - few.length);
  assert.ok(optional.every((l) => l.count >= V.LINE_WEIGHT_MIN), 'a single-relation optional line is drawn by default');
  const minOpt = Math.min(...optional.map((l) => l.count));
  assert.ok(heavy.filter((l) => !mixed.includes(l)).every((l) => l.count <= minOpt), 'a hidden optional line is heavier than a kept one');
});

// BF8.2's figureStart picks the densest window; a start that falls inside a component cuts its label at the left edge
test('v43 a floor-opened figure starts on a component edge: the opening scroll never cuts a component in two at the left edge', () => {
  const at = (xs, w) => xs.map((x) => ({ x, w }));
  // the boxes of a grouped figure sit in rows: a wide box of one row can start left of the densest window while its centre lies
  // outside it, so a start taken from the next row's left edge falls inside that box (the real case cut "build config")
  const rows = [...at([1500, 1800, 2100], 250), { x: 1000, w: 500 }];
  const rows2 = [...at([300, 700, 1100, 1500, 1900], 300), ...at([0, 560, 1120, 1680], 520)];
  const cases = [[rows, 900, 3000], [rows2, 1000, 2400], [at([1000, 1250, 1500, 1750, 2000], 200), 900, 3000], [at([40, 460, 900, 1340, 1780, 2220], 380), 1000, 2700], [at([0, 700, 950, 1200, 1450], 230), 800, 2000], [at([1500, 1600, 1700, 1800], 100), 900, 3000]];
  for (const [items, avail, total] of cases) {
    const s = V.figureStart(items, avail, total);
    assert.ok(s >= 0 && s <= Math.max(0, total - avail), `${s} is outside the scroll range`);
    const cut = items.filter((i) => i.x < s - 0.5 && i.x + i.w > s + 0.5);
    assert.deepEqual(cut, [], `scroll start ${s} cuts ${JSON.stringify(cut)}`);
    assert.ok(items.some((i) => i.x >= s && i.x + i.w <= s + avail), `scroll start ${s} shows no whole component`);
  }
});

// the grouped spread map in a real browser at the 2000px window: both grouped views open fitted (no sideways scroll), no box or
// label is cut by the scroll area, the default lines are bounded and the toggle reveals all of them
const SCENARIO_GROUPED = `
      function look(sv) {
        var sc = sv.parentNode, r = sc.getBoundingClientRect();
        function rect(e) { var b = e.getBoundingClientRect(); return { id: e.getAttribute('data-group') || e.getAttribute('data-id') || e.textContent, l: b.left, r: b.right, w: b.width }; }
        var boxes = Array.prototype.slice.call(sv.querySelectorAll('.grp, .node, .grp text, .node text')).map(rect).filter(function (b) { return b.w > 0; });
        var lines = Array.prototype.slice.call(sv.querySelectorAll('.agg, .edge')).filter(function (e) { var cs = getComputedStyle(e); return cs.display !== 'none' && cs.visibility !== 'hidden' && e.getBoundingClientRect().width + e.getBoundingClientRect().height > 0; }).length;
        var tog = sv.closest('section').querySelector('.allrel');
        return { mode: sv.dataset.scaleMode, scrolls: sc.scrollWidth > sc.clientWidth + 1, avail: sc.clientWidth, left: r.left, right: r.right, boxes: boxes, lines: lines, grps: sv.querySelectorAll('.grp').length,
          tog: tog ? { text: tog.textContent, tag: tog.tagName, hidden: tog.hidden, pressed: tog.getAttribute('aria-pressed') } : null };
      }
      function all(sv) { var t = sv.closest('section').querySelector('.allrel'); if (!t) return null; t.click(); var o = look(sv); t.click(); return o; }
      out.sys = look(svg); out.sysAll = all(svg);
      document.querySelector('#navlist [data-tab="trust"]').click();
      var trs = document.getElementById('trs'); out.trust = look(trs); out.trustAll = all(trs);`;

test('v44 a real browser at the 2000px window: the grouped system and trust views of the spread map open fitted with no box or label cut, at most LINE_SHOW_MAX lines drawn, and Show all draws every line', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  for (const cross of [3, 0]) {
    const m = spreadModel(cross);
    const html = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
    const res = probeInBrowser(html, chrome, SCENARIO_GROUPED, WIDE_WINDOW);
    for (const view of ['sys', 'trust']) {
      const v = res[view], vid = `cross ${cross} ${view}`;
      assert.ok(v.grps >= 12, `${vid}: ${v.grps} group boxes drawn`);
      assert.ok(v.avail >= 1500, `${vid}: the figure is drawn in ${v.avail}px`);
      assert.equal(v.mode, 'fit', `${vid}: opens in ${v.mode}, not fitted`);
      assert.equal(v.scrolls, false, `${vid}: scrolls sideways on open`);
      const cut = v.boxes.filter((b) => (b.l < v.left - 0.5 && b.r > v.left + 0.5) || (b.l < v.right - 0.5 && b.r > v.right + 0.5));
      assert.deepEqual(cut, [], `${vid}: boxes or labels cut by the scroll area on open`);
      assert.ok(v.lines > 0 && v.lines <= V.LINE_SHOW_MAX, `${vid}: ${v.lines} lines drawn on open`);
      assert.ok(v.tog && v.tog.tag === 'BUTTON' && !v.tog.hidden && v.tog.pressed === 'false', `${vid}: no visible Show all button (${JSON.stringify(v.tog)})`);
      const n = Number((/Show all (\d+) relations/.exec(v.tog.text) || [])[1]);
      assert.ok(n > v.lines, `${vid}: the toggle reads "${v.tog.text}"`);
      assert.equal(res[view + 'All'].lines, n, `${vid}: Show all draws ${res[view + 'All'].lines} of the ${n} relations it names`);
    }
  }
});

// BF8.15 touches viewer.css: the state parity of every control the sheet gives a hover rule is measured again with the v27 probe,
// now with the controls the grouped overview adds - the group box (hover and focus) and the Show all relations button
test('v45 a real browser: every control with a hover rule, the group box and the Show all relations button included, changes its own box in the hover state; .ent, .node and .grp in the focus state too', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const probe = (page, controls) => {
    const p = page.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
    const probed = probeInBrowser(p, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, WIDE_WINDOW);
    assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
    return probed.parity;
  };
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const res = { ...probe(internal, [...PARITY_CONTROLS, PARITY_ANCHORS]), ...probe(grouped, [{ sel: '.grp[aria-expanded="false"]' }, { sel: '.btn.allrel' }]) };
  const focusOwed = ['.ent:not(.sel)', '.node:not(.sel)', '.grp[aria-expanded="false"]'];
  for (const [sel, r] of Object.entries(res)) {
    assert.ok(r.found, `${sel}: the page has no such control to measure`);
    assert.ok(r.hover.restored, `${sel}: the probe left the control in a different state than it found it`);
    assert.ok(r.hover.n > 0, `${sel} (${r.picked}) shows no change of its own box in the hover state: ${JSON.stringify(r.hover.sample)}`);
    if (focusOwed.includes(sel)) assert.ok(r.focusable && r.focus.n > 0, `${sel} shows no change of its own box in the focus state`);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The Explorer's pure functions (P20.4): everything the file tree computes, DOM-free, in part (1) of viewer.js. Each is held
// to a reference written here in a different style (a brute-force count, the script-side resolver and glob matcher), not to
// the viewer's own helpers.
const { nodeResolver } = await import('../scripts/lib/owner.mjs');
const scriptGlob = await import('../scripts/lib/glob.mjs');
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// every path the golden model cites, found by a generic walk (any `evidence` list, and the `r` refs of sequence steps)
const citedRefs = (m) => {
  const out = [];
  const walk = (v) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v.evidence)) v.evidence.forEach((e) => out.push({ path: e.path, lines: e.lines }));
    for (const [k, x] of Object.entries(v)) if (k !== 'evidence') walk(x);
  };
  const { sequences, ...rest } = m;
  walk(rest);
  for (const s of sequences) for (const st of s.steps) for (const r of st.r ?? []) { const i = r.lastIndexOf(':'); out.push({ path: r.slice(0, i), lines: r.slice(i + 1) }); }
  return out;
};
// the listed files of a pretend repository: every cited file, plus files the model's globs reach, files only a coverage glob
// reaches, a file two nodes of different level match, and files nothing maps
const EXPL_FILES = [...new Set([
  ...citedRefs(model).map((c) => c.path),
  'backend/app/security/helper.py', 'backend/app/routers/extra.py', 'frontend/src/screens/orders/OrdersScreen.test.tsx',
  'frontend/public/logo.svg', 'frontend/package.json', 'backend/migrations/versions/0001_init.py', 'README.md',
  'docs/guide/intro.md', 'docs/guide/setup.md', 'tools/gen/templates/one.txt', 'scripts/dev/run.sh', 'scripts/dev/seed.py',
])].sort(cmpStr);
// a file index of those files (the shape of schema/archmap-files.schema.json) with a skipped directory, a collapsed one and
// three unlisted files in one directory
function explIndex(paths = EXPL_FILES, { skipped = [{ dir: 'tests/fixtures', files: 12, reason: 'test data' }], collapsed = [{ dir: 'vendor/blob', files: 7, bytes: 7000, lines: 700 }], unlisted = { 'frontend/public': 3 } } = {}) {
  const by = new Map();
  for (const p of paths) {
    const i = p.lastIndexOf('/');
    const d = i < 0 ? '' : p.slice(0, i);
    if (!by.has(d)) by.set(d, []);
    by.get(d).push([p.slice(i + 1), 100 + p.length, 10 + (p.length % 7)]);
  }
  const dirs = [...by.keys()].sort(cmpStr).map((d) => {
    const e = { d, f: by.get(d).sort((a, b) => cmpStr(a[0], b[0])) };
    if (unlisted[d]) e.x = unlisted[d];
    return e;
  });
  const sum = (i) => dirs.reduce((n, e) => n + e.f.reduce((m, r) => m + r[i], 0), 0);
  const xs = Object.values(unlisted).reduce((a, b) => a + b, 0);
  return {
    schemaVersion: 1, commit: 'abc1234', scope: '',
    counts: {
      files: paths.length + xs + skipped.reduce((n, s) => n + s.files, 0) + collapsed.reduce((n, c) => n + c.files, 0),
      listed: paths.length, dirs: dirs.length, bytes: sum(1) + collapsed.reduce((n, c) => n + c.bytes, 0),
      lines: sum(2) + collapsed.reduce((n, c) => n + c.lines, 0), skipped: skipped.reduce((n, s) => n + s.files, 0), unlisted: xs,
    },
    dirs, skipped, collapsed, marks: {},
  };
}
const nodesById = new Map(model.nodes.map((n) => [n.id, n]));
const refOwner = nodeResolver(nodesById);
const everyNode = (t, fn) => { fn(t); (t.children ?? []).forEach((c) => everyNode(c, fn)); };
const nodeAt = (t, path) => { let hit = null; everyNode(t, (n) => { if (n.path === path && hit === null) hit = n; }); return hit; };
const leavesOf = (t, type = 'file') => { const out = []; everyNode(t, (n) => { if (n.type === type) out.push(n); }); return out; };
// every directory path a tree holds, a compacted row (a/b/c) standing for a, a/b and a/b/c
const treePaths = (t) => {
  const out = new Set();
  everyNode(t, (n) => { if (n.path === '' || n.path === undefined) return; const seg = n.path.split('/'); for (let i = 1; i <= seg.length; i++) out.add(seg.slice(0, i).join('/')); });
  return out;
};

test('v49 the viewer glob matcher agrees with scripts/lib/glob.mjs on every row of the shared table tests/fixtures/glob-cases.json', () => {
  const rows = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/glob-cases.json', import.meta.url)), 'utf8'));
  assert.equal(typeof V.matchGlob, 'function', 'the viewer exports matchGlob(glob, path)');
  assert.equal(typeof V.globToRegExp, 'function', 'the viewer exports globToRegExp(glob)');
  assert.ok(rows.length >= 30);
  for (const r of rows) {
    assert.equal(V.matchGlob(r.glob, r.path), r.expected, `viewer matchGlob(${JSON.stringify(r.glob)}, ${JSON.stringify(r.path)}) should be ${r.expected}`);
    assert.equal(V.matchGlob(r.glob, r.path), scriptGlob.matchGlob(r.glob, r.path), `viewer and script disagree on ${JSON.stringify(r)}`);
  }
  assert.ok(V.globToRegExp('a/**') instanceof RegExp);
  assert.equal(V.matchGlob(undefined, 'a'), false);
});

test('v50 ownerOf agrees with the script resolver nodeResolver on the golden model for every listed file, a file two nodes match, a tie, a longer glob, a section and the evidence fallback included', () => {
  assert.equal(typeof V.ownerIndex, 'function', 'the viewer exports ownerIndex(nodes, coverage)');
  const idx = V.ownerIndex(model.nodes, model.meta.coverage);
  let owned = 0;
  for (const p of EXPL_FILES) {
    const want = refOwner(p);
    assert.equal(V.ownerOf(idx, p), want, `${p}: the owner differs from nodeResolver`);
    assert.equal(idx.ownerOf(p), want);
    if (want) owned++;
  }
  assert.ok(owned > 20 && owned < EXPL_FILES.length, `some files are owned and some are not (${owned} of ${EXPL_FILES.length})`);
  // matched by two nodes: api-service (level 2, backend/app/**) and token-guard (level 3): the deeper level wins
  assert.equal(V.ownerOf(idx, 'backend/app/security/helper.py'), 'token-guard');
  assert.equal(V.ownerOf(idx, 'backend/app/routers/extra.py'), 'api-service');
  assert.equal(V.ownerOf(idx, 'README.md'), null);
  // synthetic: same level and glob length -> the lower id; a longer glob beats a shorter one; a section never owns; evidence is a fallback
  const nodes = [
    { id: 'b', level: 3, paths: ['x/**'] }, { id: 'a', level: 3, paths: ['x/**'] }, { id: 'c', level: 3, paths: ['x/y/**'] },
    { id: 's', level: 4, parent: 'a', paths: ['x/y/z/**'] }, { id: 'e', level: 1, paths: [], evidence: [{ path: 'q/r.txt', lines: '1-2' }] },
    { id: 'top', level: 5, paths: ['x/y/k.txt'] },
  ];
  const ref = nodeResolver(new Map(nodes.map((n) => [n.id, n])));
  const syn = V.ownerIndex(nodes);
  for (const p of ['x/a.txt', 'x/y/b.txt', 'x/y/z/w.txt', 'q/r.txt', 'q/other.txt', 'x/y/k.txt', 'nope/a.txt']) assert.equal(V.ownerOf(syn, p), ref(p), `${p}: synthetic owner`);
  assert.equal(V.ownerOf(syn, 'x/a.txt'), 'a');
  assert.equal(V.ownerOf(syn, 'x/y/b.txt'), 'c');
  assert.equal(V.ownerOf(syn, 'x/y/z/w.txt'), 'c', 'a section does not own');
  assert.equal(V.ownerOf(syn, 'q/r.txt'), 'e');
  assert.equal(V.ownerOf(syn, 'x/y/k.txt'), 'top');
  assert.equal(V.ownerOf(V.ownerIndex([]), 'a'), null);
  assert.equal(V.ownerOf(V.ownerIndex(undefined), 'a'), null);
});

test('v51 claimsByFile lists every evidence of nodes, edges, entities, fields and access rows and every sequence step ref exactly once per file, sorted by start line', () => {
  assert.equal(typeof V.claimsByFile, 'function', 'the viewer exports claimsByFile(model)');
  const claims = V.claimsByFile(model);
  const want = citedRefs(model);
  let total = 0;
  const byPath = new Map();
  for (const [path, list] of claims) {
    total += list.length;
    byPath.set(path, list);
    for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].start <= list[i].start, `${path}: claims are not sorted by start line`);
    for (const c of list) {
      assert.ok(['node', 'edge', 'entity', 'field', 'access', 'step'].includes(c.kind), `claim kind ${c.kind}`);
      assert.equal(typeof c.id, 'string');
      assert.equal(c.start, Number.parseInt(String(c.lines), 10) || 0, `${path}: start is the first line of "${c.lines}"`);
    }
  }
  assert.equal(total, want.length, 'every evidence and every step ref is listed once');
  assert.deepEqual([...claims.keys()].sort(cmpStr), [...new Set(want.map((w) => w.path))].sort(cmpStr), 'exactly the cited files are keys');
  const asKey = (p, l) => `${p}\u0000${l}`;
  assert.deepEqual(
    [...claims].flatMap(([p, list]) => list.map((c) => asKey(p, c.lines))).sort(cmpStr),
    want.map((w) => asKey(w.path, w.lines)).sort(cmpStr),
    'the same (file, lines) pairs as the model cites',
  );
  // the kinds add up to what the model holds
  const count = (k) => [...claims.values()].flat().filter((c) => c.kind === k).length;
  assert.equal(count('node'), model.nodes.reduce((n, x) => n + (x.evidence?.length ?? 0), 0));
  assert.equal(count('edge'), model.edges.reduce((n, x) => n + (x.evidence?.length ?? 0), 0));
  assert.equal(count('entity'), model.entities.reduce((n, x) => n + (x.evidence?.length ?? 0), 0));
  assert.equal(count('field'), model.entities.reduce((n, e) => n + e.fields.reduce((m, f) => m + (f.evidence?.length ?? 0), 0), 0));
  assert.equal(count('access'), model.access.reduce((n, x) => n + (x.evidence?.length ?? 0), 0));
  assert.equal(count('step'), model.sequences.reduce((n, s) => n + s.steps.reduce((m, st) => m + (st.r?.length ?? 0), 0), 0));
  // a file with several claims, out of order in the model, comes back by line
  const m2 = { nodes: [{ id: 'n1', evidence: [{ path: 'f.js', lines: '40-50' }, { path: 'f.js', lines: '3-9' }] }], edges: [{ id: 'e1', from: 'n1', to: 'n1', type: 'call', evidence: [{ path: 'f.js', lines: '20' }] }], sequences: [{ id: 's1', steps: [{ m: ['a', 'a'], r: ['f.js:1-2', 'g.js'] }] }] };
  assert.deepEqual(V.claimsByFile(m2).get('f.js').map((c) => [c.kind, c.id, c.start]), [['step', 's1#1', 1], ['node', 'n1', 3], ['edge', 'e1', 20], ['node', 'n1', 40]]);
  assert.equal(V.claimsByFile(m2).get('g.js').length, 1, 'a step ref without lines is still a claim');
  assert.equal(V.claimsByFile({}).size, 0);
});

test('v52 coverageState is read for a file in a meta.coverage glob, mapped for a file in a node glob only, unmapped for neither', () => {
  assert.equal(typeof V.coverageState, 'function', 'the viewer exports coverageState(index, path)');
  const idx = V.ownerIndex(model.nodes, model.meta.coverage);
  const covered = (p) => Object.values(model.meta.coverage).some((gs) => scriptGlob.matchAny(gs, p));
  assert.equal(V.coverageState(idx, 'backend/app/routers/orders.py'), 'read', 'in a coverage glob and a node glob');
  assert.equal(V.coverageState(idx, 'frontend/public/logo.svg'), 'read', 'in a coverage glob, no node owns it');
  assert.equal(V.coverageState(idx, 'backend/migrations/versions/0001_init.py'), 'mapped', 'in a node glob only');
  assert.equal(V.coverageState(idx, 'README.md'), 'unmapped');
  assert.equal(V.coverageState(idx, 'tools/gen/templates/one.txt'), 'unmapped');
  for (const p of EXPL_FILES) {
    const want = covered(p) ? 'read' : refOwner(p) ? 'mapped' : 'unmapped';
    assert.equal(V.coverageState(idx, p), want, `${p}: coverage state`);
    assert.equal(idx.coverageState(p), want);
  }
  const states = new Set(EXPL_FILES.map((p) => V.coverageState(idx, p)));
  assert.deepEqual([...states].sort(), ['mapped', 'read', 'unmapped'], 'the file list reaches all three states');
  // an index built without a coverage map has no read files
  assert.equal(V.coverageState(V.ownerIndex(model.nodes), 'backend/app/routers/orders.py'), 'mapped');
});

test('v53 treeFromIndex compacts single-child folder chains, keeps skipped and collapsed rows as summary rows, and its rollups add up to the index counts', () => {
  assert.equal(typeof V.treeFromIndex, 'function', 'the viewer exports treeFromIndex(index)');
  const index = explIndex();
  const before = JSON.stringify(index);
  const tree = V.treeFromIndex(index);
  assert.equal(JSON.stringify(index), before, 'the index is not changed');
  assert.equal(tree.type, 'dir');
  assert.equal(tree.path, '');
  // compact chains: tools/gen/templates is one row; tools and tools/gen are not rows of their own
  const chain = nodeAt(tree, 'tools/gen/templates');
  assert.ok(chain, 'the chain tools/gen/templates is one row');
  assert.equal(chain.type, 'dir');
  assert.equal(chain.name, 'tools/gen/templates');
  assert.equal(nodeAt(tree, 'tools'), null);
  assert.equal(nodeAt(tree, 'tools/gen'), null);
  // a folder with two children is not compacted into its child
  assert.ok(nodeAt(tree, 'frontend/src'), 'frontend/src is a row');
  assert.equal(nodeAt(tree, 'frontend').name, 'frontend');
  // skipped and collapsed rows survive as non-expandable summary rows, with their reason and count
  const sk = nodeAt(tree, 'tests/fixtures');
  assert.ok(sk && sk.type === 'skipped', 'the skipped directory is a summary row');
  assert.equal(sk.files, 12);
  assert.equal(sk.reason, 'test data');
  assert.ok(!sk.children || sk.children.length === 0);
  const co = nodeAt(tree, 'vendor/blob');
  assert.ok(co && co.type === 'collapsed', 'the collapsed directory is a summary row');
  assert.deepEqual([co.files, co.bytes, co.lines], [7, 7000, 700]);
  assert.equal(nodeAt(tree, 'tests').type, 'dir', 'a folder holding only a skipped row stays a folder');
  // folders first, then files, each by name
  const kids = nodeAt(tree, 'backend/app/routers').children.map((c) => c.name);
  assert.deepEqual(kids, [...kids].sort(cmpStr), 'children are sorted by name');
  const rootKids = tree.children.map((c) => [c.type === 'file' ? 1 : 0, c.name]);
  assert.deepEqual(rootKids, [...rootKids].sort((a, b) => a[0] - b[0] || cmpStr(a[1], b[1])), 'folders come before files');
  // rollups add up
  assert.equal(tree.files, index.counts.files, 'files: listed + unlisted + skipped + collapsed');
  assert.equal(tree.lines, index.counts.lines);
  assert.equal(tree.bytes, index.counts.bytes);
  everyNode(tree, (n) => {
    if (n.type !== 'dir') return;
    assert.equal(n.files, n.children.reduce((s, c) => s + c.files, 0) + (n.unlisted ?? 0), `${n.path || '(root)'}: files = children + unlisted`);
    assert.equal(n.lines, n.children.reduce((s, c) => s + c.lines, 0), `${n.path || '(root)'}: lines = children`);
  });
  assert.equal(nodeAt(tree, 'frontend/public').unlisted, 3, 'unlisted files are counted on their folder');
  assert.equal(leavesOf(tree).length, index.counts.listed, 'one file row per listed file');
  // owners, coverage and zones add up too
  const idx = V.ownerIndex(model.nodes, model.meta.coverage);
  const out = V.rollups(tree, idx, model);
  assert.equal(out, tree, 'rollups fills the tree in and returns it');
  const brute = (paths) => {
    const owners = {}, zones = {};
    let mapped = 0, read = 0;
    for (const p of paths) {
      const o = refOwner(p);
      if (o) { owners[o] = (owners[o] ?? 0) + 1; const z = nodesById.get(o).zone; zones[z] = (zones[z] ?? 0) + 1; }
      const cov = Object.values(model.meta.coverage).some((gs) => scriptGlob.matchAny(gs, p));
      if (cov) read++;
      if (o || cov) mapped++;
    }
    const top = Object.entries(owners).sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0])).slice(0, 2).map(([id, files]) => ({ id, files }));
    return { listed: paths.length, mapped, read, top, zones };
  };
  const check = (n) => {
    const want = brute(leavesOf(n).map((l) => l.path));
    assert.equal(n.listed, want.listed, `${n.path || '(root)'}: listed`);
    assert.equal(n.mapped, want.mapped, `${n.path || '(root)'}: mapped`);
    assert.equal(n.read, want.read, `${n.path || '(root)'}: read`);
    assert.deepEqual(n.topOwners, want.top, `${n.path || '(root)'}: top owners`);
    assert.deepEqual(n.zones, want.zones, `${n.path || '(root)'}: zone mix`);
  };
  check(tree);
  check(nodeAt(tree, 'backend/app'));
  check(nodeAt(tree, 'frontend'));
  check(nodeAt(tree, 'docs/guide'));
  assert.equal(tree.listed, index.counts.listed);
  assert.ok(tree.mapped > 0 && tree.mapped < tree.listed, 'some files are mapped and some are not');
  // an index with nothing in it still gives a root
  const empty = V.treeFromIndex({ schemaVersion: 1, commit: 'x', counts: { files: 0, listed: 0, dirs: 0 }, dirs: [] });
  assert.deepEqual([empty.type, empty.files, empty.children.length], ['dir', 0, 0]);
});

test('v53b treeFromIndex with a collapsed a/b and kept sub-directories a/b/c and a/b/e yields one a/b folder holding them and the summary row, every key unique, rollups adding up', () => {
  const index = {
    schemaVersion: 1, commit: 'abc1234', scope: '',
    counts: { files: 8, listed: 5, dirs: 4, bytes: 450, lines: 45, skipped: 0, unlisted: 0 },
    dirs: [
      { d: '', f: [['README.md', 10, 1]] },
      { d: 'a', f: [['top.txt', 20, 2]] },
      { d: 'a/b/c', f: [['c1.txt', 30, 3]] },
      { d: 'a/b/e', f: [['e1.txt', 40, 4], ['e2.txt', 50, 5]] },
    ],
    skipped: [], collapsed: [{ dir: 'a/b', files: 3, bytes: 300, lines: 30 }], marks: {},
  };
  const tree = V.treeFromIndex(index);
  const keyOf = (n) => n.key ?? n.path;
  // every key in the tree is unique (Explorer state keys on it)
  const keys = [];
  everyNode(tree, (n) => keys.push(keyOf(n)));
  assert.equal(new Set(keys).size, keys.length, `duplicate keys: ${keys.filter((k, i) => keys.indexOf(k) !== i).join(', ')}`);
  // one folder a/b, not a folder and a collapsed row side by side
  const a = nodeAt(tree, 'a');
  assert.ok(a && a.type === 'dir', 'a is a folder');
  const bs = a.children.filter((c) => c.name === 'b' || c.path === 'a/b');
  assert.equal(bs.length, 1, 'exactly one a/b node under a');
  const b = bs[0];
  assert.equal(b.type, 'dir', 'a/b is a folder');
  assert.equal(a.children.filter((c) => c.type === 'collapsed').length, 0, 'no collapsed row beside the folder');
  // the folder holds the kept sub-directories and the summary row
  assert.ok(b.children.some((c) => c.path === 'a/b/c'), 'a/b/c is inside a/b');
  assert.ok(b.children.some((c) => c.path === 'a/b/e'), 'a/b/e is inside a/b');
  const summary = b.children.filter((c) => c.type === 'collapsed');
  assert.equal(summary.length, 1, 'the collapsed summary row is inside a/b');
  assert.deepEqual([summary[0].files, summary[0].bytes, summary[0].lines], [3, 300, 30]);
  assert.notEqual(keyOf(summary[0]), keyOf(b), 'the summary row key is not the folder key');
  // rollups: the folder counts its kept files and the summary
  assert.deepEqual([b.files, b.bytes, b.lines], [6, 30 + 90 + 300, 3 + 9 + 30]);
  assert.deepEqual([tree.files, tree.bytes, tree.lines], [index.counts.files, index.counts.bytes, index.counts.lines]);
  everyNode(tree, (n) => {
    if (n.type !== 'dir') return;
    assert.equal(n.files, n.children.reduce((s, c) => s + c.files, 0) + (n.unlisted ?? 0), `${n.path || '(root)'}: files = children + unlisted`);
    assert.equal(n.lines, n.children.reduce((s, c) => s + c.lines, 0), `${n.path || '(root)'}: lines = children`);
  });
  assert.equal(leavesOf(tree).length, 5, 'one file row per listed file');
});

test('v54 the fallback treeFromModel (a map without an index) holds exactly the owned prefixes and the cited paths', () => {
  assert.equal(typeof V.treeFromModel, 'function', 'the viewer exports treeFromModel(model)');
  const tree = V.treeFromModel(model);
  assert.equal(tree.derived, true, 'the tree says it is built from the model, not from a file index');
  // expected: the literal directory prefix of each node glob (a glob with no wildcard is a file), and each cited path
  const wantFiles = new Set(citedRefs(model).map((c) => c.path));
  const wantDirs = new Set();
  for (const n of model.nodes) for (const g of n.paths ?? []) {
    const seg = g.split('/');
    const w = seg.findIndex((s) => /[*?]/.test(s));
    if (w < 0) { wantFiles.add(g); continue; }
    if (w > 0) wantDirs.add(seg.slice(0, w).join('/'));
  }
  const expected = new Set();
  for (const p of [...wantFiles, ...wantDirs]) { const seg = p.split('/'); for (let i = 1; i <= seg.length; i++) expected.add(seg.slice(0, i).join('/')); }
  assert.deepEqual([...treePaths(tree)].sort(cmpStr), [...expected].sort(cmpStr), 'every row is an owned prefix or a cited path, and every one of those is a row');
  assert.deepEqual(leavesOf(tree).map((l) => l.path).sort(cmpStr), [...wantFiles].sort(cmpStr).filter((p) => !wantDirs.has(p)), 'the file rows are the cited paths and the single-file globs');
  // a cited file under an owned prefix sits under that folder; the chain frontend/src/screens is one row only when it has one child
  assert.ok(nodeAt(tree, 'backend/app/security'), 'an owned prefix is a folder row');
  assert.equal(nodeAt(tree, 'backend/app/security/token_guard.py').type, 'file');
  assert.equal(tree.files, wantFiles.size, 'files are the file rows');
  // an empty or missing model gives an empty root
  assert.equal(V.treeFromModel({}).children.length, 0);
});

test('v55 the Folder, Component and Flow lenses hold the same set of files; Component ends with an unmapped bucket and Flow lists the files its steps cite in step order', () => {
  assert.equal(typeof V.groupTree, 'function', 'the viewer exports groupTree(tree, lens, model, index)');
  const tree = V.rollups(V.treeFromIndex(explIndex()), V.ownerIndex(model.nodes, model.meta.coverage), model);
  const idx = V.ownerIndex(model.nodes, model.meta.coverage);
  const base = leavesOf(tree).map((l) => l.path).sort(cmpStr);
  assert.equal(V.groupTree(tree, 'folder', model, idx), tree, 'the Folder lens is the tree itself');
  const comp = V.groupTree(tree, 'component', model, idx);
  const flow = V.groupTree(tree, 'flow', model, idx);
  assert.deepEqual(leavesOf(comp).map((l) => l.path).sort(cmpStr), base, 'Component holds every file once');
  assert.deepEqual([...new Set(leavesOf(flow).map((l) => l.path))].sort(cmpStr), base, 'Flow holds every file at least once');
  // Component: zone > component > file; the last row is the unmapped bucket, holding exactly the unowned files
  const last = comp.children[comp.children.length - 1];
  assert.equal(last.type, 'group');
  assert.equal(last.kind, 'unmapped', 'Component ends with an unmapped bucket');
  assert.deepEqual(leavesOf(last).map((l) => l.path).sort(cmpStr), base.filter((p) => !refOwner(p)));
  assert.ok(leavesOf(last, 'skipped').length === 1 && leavesOf(last, 'collapsed').length === 1, 'skipped and collapsed summary rows are not dropped');
  const zoneGroups = comp.children.slice(0, -1);
  assert.ok(zoneGroups.length >= 4 && zoneGroups.every((z) => z.type === 'group' && z.kind === 'zone'));
  for (const z of zoneGroups) for (const g of z.children) {
    assert.equal(g.kind, 'component');
    assert.equal(nodesById.get(g.id).zone, z.id, `${g.id} sits under its own zone`);
    for (const l of leavesOf(g)) assert.equal(refOwner(l.path), g.id, `${l.path} sits under its owner`);
  }
  const keys = []; everyNode(comp, (n) => keys.push(n.key));
  assert.equal(new Set(keys).size, keys.length, 'every row of the Component lens has its own key');
  assert.equal(comp.files, tree.files, 'the Component lens counts the same files as the Folder lens');
  // Flow: one group per sequence that cites a listed file, files in order of first citation; the rest in a last bucket
  const seqGroups = flow.children.filter((g) => g.kind === 'sequence');
  assert.ok(seqGroups.length >= 5);
  const listed = new Set(base);
  for (const g of seqGroups) {
    const seq = model.sequences.find((s) => s.id === g.id);
    const order = [];
    for (const st of seq.steps) for (const r of st.r ?? []) { const p = r.slice(0, r.lastIndexOf(':')); if (listed.has(p) && !order.includes(p)) order.push(p); }
    assert.deepEqual(g.children.filter((c) => c.type === 'file').map((c) => c.path), order, `${g.id}: files in step order`);
    assert.ok(g.children.every((c) => c.type !== 'file' || Array.isArray(c.steps) && c.steps.length > 0), `${g.id}: each file says which steps cite it`);
  }
  const rest = flow.children[flow.children.length - 1];
  assert.equal(rest.kind, 'noflow', 'Flow ends with the files no sequence cites');
  const cited = new Set(seqGroups.flatMap((g) => leavesOf(g).map((l) => l.path)));
  assert.deepEqual(leavesOf(rest).map((l) => l.path).sort(cmpStr), base.filter((p) => !cited.has(p)));
  const fkeys = []; everyNode(flow, (n) => fkeys.push(n.key));
  assert.equal(new Set(fkeys).size, fkeys.length, 'every row of the Flow lens has its own key even when a file is cited by two sequences');
  // a model without nodes: everything is unmapped
  const bare = V.groupTree(V.treeFromIndex(explIndex(['a/b.txt', 'c.txt'], { skipped: [], collapsed: [], unlisted: {} })), 'component', {}, V.ownerIndex([]));
  assert.deepEqual(bare.children.map((c) => c.kind), ['unmapped']);
});

test('v56 filterTree keeps the ancestors of every match and the explorer state restores the earlier expansion when the filter is cleared', () => {
  assert.equal(typeof V.filterTree, 'function', 'the viewer exports filterTree(tree, query)');
  const tree = V.treeFromIndex(explIndex());
  const all = leavesOf(tree).map((l) => l.path);
  const q = 'orders';
  const view = V.filterTree(tree, q);
  const wantFiles = all.filter((p) => p.toLowerCase().includes(q));
  assert.ok(wantFiles.length >= 2);
  assert.deepEqual(leavesOf(view).map((l) => l.path).sort(cmpStr), wantFiles.sort(cmpStr), 'exactly the matching files remain');
  for (const p of wantFiles) { const seg = p.split('/'); for (let i = 1; i < seg.length; i++) assert.ok(treePaths(view).has(seg.slice(0, i).join('/')), `${p}: ancestor ${seg.slice(0, i).join('/')} is kept`); }
  assert.equal(view.files, wantFiles.length, 'counts follow the filter');
  assert.equal(V.filterTree(tree, 'ORDERS').files, view.files, 'case-insensitive');
  assert.equal(V.filterTree(tree, '').children.length, tree.children.length, 'an empty query keeps everything');
  assert.equal(V.filterTree(tree, 'zzz-no-such-file').children.length, 0);
  assert.equal(JSON.stringify(tree), JSON.stringify(V.treeFromIndex(explIndex())), 'the full tree is not changed');
  // state: open one folder, filter, change the filter, clear
  const s0 = V.explorerState(tree, { open: ['backend', 'backend/app'] });
  const open0 = [...s0.expanded].sort(cmpStr);
  const s1 = V.setFilter(s0, q);
  assert.notEqual(s1.view, tree);
  assert.equal(s1.query, q);
  for (const p of wantFiles) { const seg = p.split('/'); for (let i = 1; i < seg.length; i++) { const dir = seg.slice(0, i).join('/'); if (nodeAt(s1.view, dir)) assert.ok(s1.expanded.has(dir), `${dir} is open so the match shows`); } }
  assert.ok(V.visibleRows(s1).some((r) => r.node.path === 'backend/app/routers/orders.py'), 'a match is visible without opening anything by hand');
  const s2 = V.setFilter(s1, 'ord');
  assert.ok(leavesOf(s2.view).length >= wantFiles.length);
  const s3 = V.setFilter(s2, '');
  assert.equal(s3.view, tree, 'the full tree is back');
  assert.deepEqual([...s3.expanded].sort(cmpStr), open0, 'the expansion from before the first filter is restored, not the one the filter forced');
  assert.equal(s3.query, '');
  assert.equal(V.setFilter(s3, '   ').view, tree, 'a blank query is no filter');
});

test('v57 treeKey covers every key of the ARIA tree pattern (Up, Down, Left, Right, Home, End, Enter, *, a typed letter) and stops at the ends', () => {
  assert.equal(typeof V.treeKey, 'function', 'the viewer exports treeKey(state, key)');
  const tree = V.treeFromIndex(explIndex(['a/x.txt', 'a/y.txt', 'a/sub/z.txt', 'b.txt', 'c/d/e/f.txt', 'docs/readme.md'], { skipped: [], collapsed: [], unlisted: {} }));
  const keyRows = (s) => V.visibleRows(s).map((r) => r.key);
  const s0 = V.explorerState(tree, { open: [] });
  assert.deepEqual(keyRows(s0), ['a', 'c/d/e', 'docs', 'b.txt'], 'closed: folders first, the chain c/d/e is one row');
  assert.equal(s0.focus, null);
  const press = (s, ...keys) => keys.reduce((st, k) => V.treeKey(st, k), s);
  // Down / Up
  const s1 = press(s0, 'ArrowDown');
  assert.equal(s1.focus, 'a', 'Down from nothing focuses the first row');
  assert.equal(press(s1, 'ArrowUp').focus, 'a', 'Up stops at the first row');
  assert.equal(press(s1, 'ArrowDown').focus, 'c/d/e');
  assert.equal(press(s1, 'ArrowDown', 'ArrowDown', 'ArrowDown').focus, 'b.txt');
  assert.equal(press(s1, 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown').focus, 'b.txt', 'Down stops at the last row');
  // Right: opens a closed folder, then moves to its first child; nothing on a file
  const s2 = press(s1, 'ArrowRight');
  assert.ok(s2.expanded.has('a'), 'Right opens the folder');
  assert.equal(s2.focus, 'a');
  assert.deepEqual(keyRows(s2), ['a', 'a/sub', 'a/x.txt', 'a/y.txt', 'c/d/e', 'docs', 'b.txt']);
  const s3 = press(s2, 'ArrowRight');
  assert.equal(s3.focus, 'a/sub', 'Right on an open folder moves to its first child');
  assert.equal(press(s3, 'ArrowRight').focus, 'a/sub', 'sub is a folder: Right opens it first');
  assert.ok(press(s3, 'ArrowRight').expanded.has('a/sub'));
  const onFile = press(s3, 'ArrowDown');
  assert.equal(onFile.focus, 'a/x.txt');
  assert.equal(press(onFile, 'ArrowRight').focus, 'a/x.txt', 'Right on a file does nothing');
  assert.deepEqual([...press(onFile, 'ArrowRight').expanded], [...onFile.expanded], 'and leaves the expansion as it was');
  // Left: closes an open folder, else moves to the parent, nothing at the top
  assert.equal(press(s3, 'ArrowLeft').focus, 'a', 'Left on a closed folder moves to its parent');
  assert.ok(!press(s2, 'ArrowLeft').expanded.has('a'), 'Left on an open folder closes it');
  assert.equal(press(s2, 'ArrowLeft').focus, 'a');
  assert.equal(press(onFile, 'ArrowLeft').focus, 'a', 'Left on a file moves to its folder');
  const top = press(s0, 'ArrowDown', 'ArrowLeft');
  assert.equal(top.focus, 'a', 'Left on a closed top-level folder does nothing');
  // Home / End
  assert.equal(press(s2, 'End').focus, 'b.txt');
  assert.equal(press(s2, 'End', 'End').focus, 'b.txt');
  assert.equal(press(s2, 'End', 'Home').focus, 'a');
  // Enter selects the focused row and leaves the expansion alone
  const picked = press(s0, 'End', 'Enter');
  assert.equal(picked.selected, 'b.txt');
  assert.equal(press(s2, 'Enter').selected, 'a');
  assert.equal(press(s2, 'Enter').expanded.has('a'), true);
  // * opens every sibling folder of the focused row
  const star = press(s0, 'ArrowDown', '*');
  assert.deepEqual([...star.expanded].sort(cmpStr), ['a', 'c/d/e', 'docs']);
  assert.equal(star.focus, 'a');
  // type-ahead: the next row (after the focus, wrapping) whose name starts with the letter, any case
  assert.equal(press(star, 'd').focus, 'docs');
  assert.equal(press(star, 'D').focus, 'docs');
  assert.equal(press(star, 'd', 'x').focus, 'a/x.txt', 'wraps round to the start');
  assert.equal(press(star, 'z').focus, 'a', 'no row starts with z: the focus stays');
  assert.equal(press(star, 'r').focus, 'docs/readme.md');
  // keys the pattern does not use leave the state as it was
  assert.equal(V.treeKey(star, 'Shift'), star);
  assert.equal(V.treeKey(star, 'Tab'), star);
  assert.equal(V.treeKey(star, 'F5'), star);
  // an empty tree: no row, no crash
  const none = V.explorerState(V.treeFromIndex({ schemaVersion: 1, commit: 'x', counts: { files: 0, listed: 0, dirs: 0 }, dirs: [] }), { open: [] });
  for (const k of ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', '*', 'a']) assert.doesNotThrow(() => V.treeKey(none, k), k);
});

test('v58 visibleRows gives aria-level, aria-setsize and aria-posinset for each row, lists only the children of open folders, and caps the rows of one folder with a show-more row', () => {
  assert.equal(typeof V.visibleRows, 'function', 'the viewer exports visibleRows(state)');
  const tree = V.treeFromIndex(explIndex());
  const state = V.explorerState(tree, { open: ['backend', 'backend/app', 'backend/app/routers', 'frontend', 'frontend/src', 'tests'] });
  const rows = V.visibleRows(state);
  const byParent = new Map();
  for (const r of rows) { if (!byParent.has(r.parentKey)) byParent.set(r.parentKey, []); byParent.get(r.parentKey).push(r); }
  assert.ok(byParent.has(''), 'the top-level rows have the root as parent');
  for (const [parent, list] of byParent) {
    list.forEach((r, i) => {
      assert.equal(r.posinset, i + 1, `${r.key}: aria-posinset`);
      assert.equal(r.setsize, list.length, `${r.key}: aria-setsize counts the siblings`);
    });
    const lv = new Set(list.map((r) => r.level));
    assert.equal(lv.size, 1, `${parent}: siblings share a level`);
  }
  for (const r of rows) {
    if (r.parentKey === '') assert.equal(r.level, 1);
    else assert.equal(r.level, rows.find((p) => p.key === r.parentKey).level + 1, `${r.key}: one level below its folder`);
    if (r.node.type === 'dir') assert.equal(typeof r.expanded, 'boolean', `${r.key}: a folder has aria-expanded`);
    else assert.equal(r.expanded, undefined, `${r.key}: only folders have aria-expanded`);
    assert.equal(r.node.type === 'dir' && state.expanded.has(r.key), r.expanded === true);
  }
  assert.ok(rows.some((r) => r.key === 'backend/app/routers/orders.py'), 'the children of an open folder are rows');
  assert.ok(rows.some((r) => r.key === 'backend/migrations/versions' && r.expanded === false), 'a closed folder is a row (the chain migrations/versions is one)');
  assert.ok(!rows.some((r) => r.key.startsWith('backend/migrations/versions/')), 'the children of a closed folder are not');
  assert.ok(rows.some((r) => r.node.type === 'skipped' && r.expanded === undefined), 'a skipped row is a row but not expandable');
  // the cap: one folder shows at most rowCap children and then a "show more" row that counts the rest
  const wide = V.treeFromIndex(explIndex(Array.from({ length: 12 }, (_, i) => `w/f${String(i).padStart(2, '0')}.txt`), { skipped: [], collapsed: [], unlisted: {} }));
  const capped = V.explorerState(wide, { open: ['w'], rowCap: 5 });
  const cr = V.visibleRows(capped);
  const kids = cr.filter((r) => r.parentKey === 'w');
  assert.equal(kids.length, 6, 'five files and the show-more row');
  assert.equal(kids[5].type, 'more');
  assert.equal(kids[5].hidden, 7);
  assert.equal(kids[5].posinset, 6);
  assert.equal(kids[5].setsize, 6);
  assert.equal(kids[0].setsize, 6);
  const more = V.showAll(capped, 'w');
  assert.equal(V.visibleRows(more).filter((r) => r.parentKey === 'w').length, 12, 'show more reveals every child');
  assert.equal(V.visibleRows(more).filter((r) => r.parentKey === 'w').at(-1).setsize, 12);
  assert.equal(V.visibleRows(V.explorerState(wide, { open: ['w'] })).filter((r) => r.parentKey === 'w').length, 12, 'the default cap is above 12');
  // the type-ahead and keys see the more row as an end of the list, not a folder
  assert.equal(V.treeKey(V.treeKey(capped, 'End'), 'ArrowRight').focus, kids[5].key);
});

test('v59 folderLinks equals a brute-force count of the model edges that cross the subtree boundary, aggregated through aggregateEdges', () => {
  assert.equal(typeof V.folderLinks, 'function', 'the viewer exports folderLinks(model, index, subtree)');
  const idx = V.ownerIndex(model.nodes, model.meta.coverage);
  const tree = V.treeFromIndex(explIndex());
  const check = (path) => {
    const sub = path === '' ? tree : nodeAt(tree, path);
    assert.ok(sub, `${path}: the subtree exists`);
    const inside = new Set(leavesOf(sub).map((l) => refOwner(l.path)).filter(Boolean));
    const out = {}, inn = {};
    let internal = 0;
    for (const e of model.edges) {
      const a = inside.has(e.from), b = inside.has(e.to);
      if (a && b) internal++;
      else if (a) { const k = `${e.to}|${e.type}`; (out[k] ??= []).push(e.id); }
      else if (b) { const k = `${e.from}|${e.type}`; (inn[k] ??= []).push(e.id); }
    }
    const got = V.folderLinks(model, idx, sub);
    assert.deepEqual(got.inside, [...inside].sort(cmpStr), `${path}: the components inside`);
    assert.equal(got.internal, internal, `${path}: relations inside the subtree`);
    const rowsOf = (list) => list.map((r) => [`${r.id}|${r.type}`, r.count, [...r.ids].sort(cmpStr)]).sort((x, y) => cmpStr(x[0], y[0]));
    const wantRows = (o) => Object.entries(o).map(([k, ids]) => [k, ids.length, [...ids].sort(cmpStr)]).sort((x, y) => cmpStr(x[0], y[0]));
    assert.deepEqual(rowsOf(got.dependsOn), wantRows(out), `${path}: depends on`);
    assert.deepEqual(rowsOf(got.usedBy), wantRows(inn), `${path}: used by`);
    return got;
  };
  const fe = check('frontend');
  assert.ok(fe.dependsOn.length > 0, 'the front end depends on something outside it');
  const be = check('backend/app');
  assert.ok(be.usedBy.length > 0);
  check('backend/app/security');
  check('.github/workflows');
  check('');
  const none = V.folderLinks(model, idx, nodeAt(tree, 'docs/guide'));
  assert.deepEqual([none.inside, none.dependsOn, none.usedBy, none.internal], [[], [], [], 0], 'a folder with no owned file has no links');
  assert.ok(fe.dependsOn.every((r) => ['verified', 'inferred', 'mixed'].includes(r.confidence)), 'rows carry the honest confidence of aggregateEdges');
});

test('v60 searchModel with a file list adds file hits after every node hit, matches every word against the path, and leaves a search without files as it was', () => {
  const files = EXPL_FILES;
  const plain = V.searchModel(model, 'orders', 50);
  assert.deepEqual(V.searchModel(model, 'orders', 50, []), plain, 'no files: the same hits');
  assert.deepEqual(V.searchModel(model, 'orders', 50, undefined), plain);
  const hits = V.searchModel(model, 'orders', 100, files);
  const fileHits = hits.filter((h) => h.kind === 'file');
  const want = files.filter((p) => p.toLowerCase().includes('orders'));
  assert.ok(want.length >= 2);
  assert.deepEqual(fileHits.map((h) => h.id).sort(cmpStr), want.sort(cmpStr), 'every file whose path holds the word, and no other');
  assert.ok(hits.some((h) => h.kind === 'node'), 'node hits are there too');
  const lastNode = hits.map((h) => h.kind).lastIndexOf('node');
  const firstFile = hits.findIndex((h) => h.kind === 'file');
  assert.ok(firstFile > lastNode, `file hits (from ${firstFile}) come after the last node hit (${lastNode})`);
  assert.deepEqual(hits.filter((h) => h.kind !== 'file'), plain, 'the model hits keep their order');
  for (const h of fileHits) { assert.equal(typeof h.title, 'string'); assert.ok(h.title.length > 0); assert.equal(typeof h.detail, 'string'); }
  // every word must occur in the path; a word of no path gives no file hit; the limit counts the file hits
  assert.deepEqual(V.searchModel(model, 'routers extra', 20, files).filter((h) => h.kind === 'file').map((h) => h.id), ['backend/app/routers/extra.py']);
  assert.equal(V.searchModel(model, 'zzzz-nothing-matches', 5, files).length, 0);
  assert.equal(V.searchModel(model, 'orders', 3, files).length, 3);
  assert.deepEqual(V.searchModel(model, '  ', 5, files), []);
  // a file hit with no node hit at all still comes out
  const only = V.searchModel(model, 'seed.py', 5, files);
  assert.deepEqual(only.map((h) => [h.kind, h.id]), [['file', 'scripts/dev/seed.py']]);
});

// ---------------------------------------------------------------------------------------------------------------------
// P20.5: the docked Explorer panel. The static shell (template.html) carries the column, its toolbar and an empty role=tree;
// the script draws the rows from the pure functions above (visibleRows, treeKey, ...) and wires the toolbar.
// The DOM contract these cases hold the viewer to:
//   aside#explorer.dock        the column, `hidden` in the shell, the first child of the Architecture .panel
//   button#xrail               the collapse rail (aria-expanded, aria-controls="xbody")
//   div#xbody                  the toolbar and the tree; hidden while the column is folded to its rail
//   ul#xtree[role=tree]        one li[role=treeitem][data-key] per visible row, drawn by the script (lazily: open folders only)
//   the panel                  .has-dock while the column shows, .dock-collapsed while it is folded
const idxHtml = (index = explIndex(), m = model) => renderHtml({ model: m, layout, mode: 'clean', files: index });
// a model that names no path anywhere (no glob, no evidence, no step ref, no coverage): no index and no model-derived tree
const pathlessModel = () => {
  const m = JSON.parse(JSON.stringify(model));
  const walk = (v) => { if (Array.isArray(v)) return v.forEach(walk); if (!v || typeof v !== 'object') return; delete v.evidence; Object.values(v).forEach(walk); };
  walk(m);
  for (const n of m.nodes) n.paths = [];
  for (const s of m.sequences) for (const st of s.steps) delete st.r;
  delete m.meta.coverage;
  return m;
};
// the stub window answers the Explorer's width query: wide (900px and up) or narrow
const mediaOf = (wide) => ({ matchMedia: (q) => ({ matches: wide && /min-width/.test(String(q)), media: String(q), addEventListener() {}, addListener() {} }) });
function explorerRig(script, html, wide = true) {
  const r = flowRig(script, html, mediaOf(wide));
  const el = (id) => r.doc.byId.get(id);
  const rows = () => (el('xtree')?.children ?? []).filter((e) => e.attrs.role === 'treeitem');
  const row = (key) => rows().find((e) => e.dataset.key === key);
  const stops = () => rows().filter((e) => e.attrs.tabindex === '0').map((e) => e.dataset.key);
  const keydown = (key) => {
    const ev = { key, target: r.doc.focused ?? rows()[0], defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
    el('xtree').dispatch('keydown', ev);
    return ev;
  };
  const click = (target) => el('xtree').dispatch('click', { target, preventDefault() {}, stopPropagation() {} });
  return { ...r, el, rows, row, stops, keydown, click };
}

// Opens a map with an index on the stub and asserts what a person sees; throws an AssertionError the moment the glue does not
// do what the Explorer promises.
function driveExplorer(script) {
  const index = explIndex();
  const tree = V.treeFromIndex(index);
  const want = (open) => V.visibleRows(V.explorerState(tree, { open }));
  const keysOf = (list) => list.map((r) => r.key);
  const x = explorerRig(script, idxHtml(index), true);
  const ex = x.el('explorer');
  assert.ok(ex, 'the script finds the Explorer column');
  assert.equal(ex.hidden, false, 'a map with an index shows the Explorer');
  assert.ok(ex.parentNode.cls.has('has-dock'), 'the panel makes room for the column');
  assert.ok(!ex.parentNode.cls.has('dock-collapsed'), 'the column opens unfolded on a wide screen');
  assert.equal(x.el('xbody').hidden, false, 'the tree shows on a wide screen');
  assert.equal(x.el('xrail').getAttribute('aria-expanded'), 'true', 'the rail says the column is open');

  // opening draws the top level only, each row with its three ARIA position attributes
  const top = want([]);
  assert.deepEqual(x.rows().map((e) => e.dataset.key), keysOf(top), 'only the top-level rows are drawn on open');
  x.rows().forEach((e, i) => {
    assert.equal(e.attrs['aria-level'], '1', `${e.dataset.key}: aria-level`);
    assert.equal(e.attrs['aria-posinset'], String(i + 1), `${e.dataset.key}: aria-posinset`);
    assert.equal(e.attrs['aria-setsize'], String(top.length), `${e.dataset.key}: aria-setsize`);
    assert.ok(e.innerHTML.includes(top[i].node.name), `${e.dataset.key}: the row shows its name`);
    if (top[i].node.type === 'dir') assert.equal(e.attrs['aria-expanded'], 'false', `${e.dataset.key}: a closed folder`);
    else assert.equal(e.attrs['aria-expanded'], undefined, `${e.dataset.key}: only folders carry aria-expanded`);
  });
  assert.deepEqual(x.stops(), [top[0].key], 'one roving tab stop, on the first row');

  // expanding (a click on the folder) draws its children right under it, one level down
  const dir = top.find((r) => r.node.type === 'dir' && r.node.children.length > 1).key;
  x.click(x.row(dir));
  const opened = want([dir]);
  assert.deepEqual(x.rows().map((e) => e.dataset.key), keysOf(opened), 'expanding draws the folder\'s children under it');
  assert.equal(x.row(dir).attrs['aria-expanded'], 'true');
  assert.equal(x.row(dir).attrs['aria-selected'], 'true', 'the clicked row is selected');
  const kids = opened.filter((r) => r.parentKey === dir);
  assert.ok(kids.length > 1);
  kids.forEach((k, i) => {
    const e = x.row(k.key);
    assert.equal(e.attrs['aria-level'], '2', `${k.key}: aria-level`);
    assert.equal(e.attrs['aria-posinset'], String(i + 1), `${k.key}: aria-posinset`);
    assert.equal(e.attrs['aria-setsize'], String(kids.length), `${k.key}: aria-setsize`);
  });
  assert.deepEqual(x.stops(), [dir], 'the clicked row holds the tab stop');
  assert.equal(x.doc.focused, x.row(dir), 'and the focus');

  // the keys move the roving tab stop through treeKey
  const down = x.keydown('ArrowDown');
  assert.equal(down.defaultPrevented, true, 'a tree key is handled');
  assert.deepEqual(x.stops(), [kids[0].key], 'Down moves the tab stop to the first child');
  assert.equal(x.doc.focused, x.row(kids[0].key), 'and focuses it');
  x.keydown('ArrowLeft');
  assert.deepEqual(x.stops(), [dir], 'Left on a child goes back to its folder');
  x.keydown('ArrowLeft');
  assert.equal(x.row(dir).attrs['aria-expanded'], 'false', 'Left on an open folder closes it');
  assert.equal(x.row(kids[0].key), undefined, 'and its children are no longer drawn');
  x.keydown('ArrowRight');
  assert.equal(x.row(dir).attrs['aria-expanded'], 'true', 'Right opens it again');
  x.keydown('End');
  assert.deepEqual(x.stops(), [opened.at(-1).key], 'End goes to the last row');
  x.keydown('Home');
  assert.deepEqual(x.stops(), [top[0].key], 'Home goes to the first row');
  assert.equal(x.doc.focused, x.row(top[0].key));
  // * opens every folder beside the focused row
  x.keydown('*');
  const dirs = top.filter((r) => r.node.type === 'dir').map((r) => r.key);
  for (const d of dirs) assert.equal(x.row(d).attrs['aria-expanded'], 'true', `* opened ${d}`);
  // type-ahead: a letter moves to the next row whose name starts with it
  const starred = want(dirs);
  const first = starred[0].node.name[0].toLowerCase();
  const target = starred.find((r) => /^[a-z]/i.test(r.node.name) && r.node.name[0].toLowerCase() !== first);
  x.keydown(target.node.name[0]);
  assert.deepEqual(x.stops(), [target.key], `typing "${target.node.name[0]}" moves to ${target.key}`);
  assert.equal(x.keydown('F5').defaultPrevented, false, 'a key the tree does not use is left to the browser');

  // the rail folds the column away and gives it back
  x.el('xrail').dispatch('click', {});
  assert.equal(x.el('xbody').hidden, true, 'the rail hides the tree');
  assert.equal(x.el('xrail').getAttribute('aria-expanded'), 'false');
  assert.ok(ex.parentNode.cls.has('dock-collapsed'), 'the panel narrows the column to its rail');
  x.el('xrail').dispatch('click', {});
  assert.equal(x.el('xbody').hidden, false, 'a second click shows the tree again');
  assert.ok(!ex.parentNode.cls.has('dock-collapsed'));
  return x;
}

test('v61 the Explorer\'s glue, on a minimal DOM stub: opening draws the top level only, expanding adds the children with aria-level, aria-setsize and aria-posinset, the keys move the roving tab stop, the rail hides the tree; narrow screens open folded, the fallback tree shows without an index, and a map with neither has no column', () => {
  const script = viewerScriptOf(clean);
  driveExplorer(script);
  // below 900px the column opens folded to its rail
  const narrow = explorerRig(script, idxHtml(), false);
  assert.equal(narrow.el('explorer').hidden, false, 'the column is there on a narrow screen');
  assert.equal(narrow.el('xbody').hidden, true, 'but folded: the tree is hidden');
  assert.equal(narrow.el('xrail').getAttribute('aria-expanded'), 'false');
  assert.ok(narrow.el('explorer').parentNode.cls.has('dock-collapsed'));
  // a map without an index shows the tree derived from the model
  const fb = explorerRig(script, clean, true);
  assert.equal(fb.el('explorer').hidden, false, 'the fallback tree shows');
  assert.deepEqual(fb.rows().map((e) => e.dataset.key), V.visibleRows(V.explorerState(V.treeFromModel(model), { open: [] })).map((r) => r.key), 'the top level of the model-derived tree');
  // a map with neither: no column at all (the shell's `hidden` stands, the panel gives the figure all of it)
  const bare = pathlessModel();
  assert.equal(V.treeFromModel(bare).children.length, 0, 'the pathless model gives no fallback tree');
  const none = explorerRig(script, renderHtml({ model: bare, layout, mode: 'clean' }), true);
  const nx = none.el('explorer');
  assert.ok(!nx || nx.hidden === true, 'a map with neither shows no Explorer');
  assert.ok(!nx || !nx.parentNode.cls.has('has-dock'), 'and the panel keeps no column for it');
  assert.equal(none.rows().length, 0, 'and draws no row');
});

test('v62 the Explorer test can fail: a viewer whose Explorer glue is broken in any of six places is caught by it', () => {
  const src = viewerScriptOf(clean);
  const breaks = {
    'opening draws every level': ['xs = explorerState(xview, { open: [], owners: XIDX });', 'xs = explorerState(xview, { open: xOpenTo(xview, 9), owners: XIDX });'],
    'a row has no aria-setsize': ['li.setAttribute("aria-setsize", String(r.setsize));', ''],
    'a key does not move the tab stop': ['xs = treeKey(xs, ev.key);', 'treeKey(xs, ev.key);'],
    'the roving stop is not moved': ['li.setAttribute("tabindex", r.key === stop ? "0" : "-1");', 'li.setAttribute("tabindex", "-1");'],
    'the rail leaves the tree shown': ['xbody.hidden = !open;', ''],
    'a map with neither still shows a column': ['if (!xroot || !xroot.children.length) return;', ''],
  };
  assert.doesNotThrow(() => driveExplorer(src), 'the unbroken viewer passes');
  for (const [what, [from, to]] of Object.entries(breaks)) {
    assert.ok(src.includes(from), `the viewer no longer has the text this case breaks (${what})`);
    const broken = src.replace(from, to);
    assert.throws(() => {
      driveExplorer(broken);
      // the "neither" break shows up only on the pathless map
      const none = explorerRig(broken, renderHtml({ model: pathlessModel(), layout, mode: 'clean' }), true).el('explorer');
      assert.ok(!none || none.hidden === true, 'a map with neither shows no Explorer');
    }, assert.AssertionError, `broken (${what}) was not caught`);
  }
});

// The real-browser cases: the probe page gets an error catcher first in <head>, so an exception or console.error while the
// viewer starts is reported, not lost.
const ERR_CATCH = '<script>window.__errs=[];addEventListener("error",function(e){__errs.push(String(e.message))});(function(c){console.error=function(){__errs.push(Array.prototype.map.call(arguments,String).join(" "));return c.apply(console,arguments);};})(console.error);</script>';
const EX_PROBE = `
      var ex = document.getElementById('explorer'), panel = ex.parentNode, fig = document.querySelector('#architecture figure');
      var xtree = document.getElementById('xtree'), xbody = document.getElementById('xbody'), rail = document.getElementById('xrail');
      function rect(e){ var b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height }; }
      function rows(){ return Array.prototype.map.call(xtree.querySelectorAll('[role="treeitem"]'), function (li) {
        return { key: li.getAttribute('data-key'), level: li.getAttribute('aria-level'), exp: li.getAttribute('aria-expanded'), tab: li.getAttribute('tabindex'), sel: li.getAttribute('aria-selected'), h: li.getBoundingClientRect().height }; }); }
      function active(){ var a = document.activeElement; return a ? a.getAttribute('data-key') : null; }
      function press(k){ var ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }); document.activeElement.dispatchEvent(ev); return { focus: active(), prevented: ev.defaultPrevented, rows: rows() }; }
      function state(){ return { vw: innerWidth, hidden: ex.hidden, display: getComputedStyle(ex).display, ex: rect(ex), fig: rect(fig), panel: rect(panel),
        bodyShown: !xbody.hidden && xbody.getClientRects().length > 0, rows: rows(), docW: document.documentElement.scrollWidth, rail: rail.getAttribute('aria-expanded'), errs: window.__errs.slice() }; }
      out.st = state();`;
function explorerInBrowser(html, chrome, windowSize, scenario = '', frameWidth = 0) {
  const page = html.replace(/<head>/, '<head>' + ERR_CATCH);
  const res = probeInBrowser(page, chrome, `try { ${EX_PROBE} ${scenario} out.errs = window.__errs.slice(); } catch (e) { out.probeError = String(e && e.stack); }`, windowSize, frameWidth);
  assert.ok(!res.probeError, `the probe threw: ${res.probeError}`);
  return res;
}

test('v63 a real browser at 1440px: the Explorer is open on load, left of a figure still about 80% of the viewport wide, with no console error; click and keyboard expand and collapse, * opens the folders beside, and typing a letter moves the focus', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const index = explIndex();
  const tree = V.treeFromIndex(index);
  const want = (open) => V.visibleRows(V.explorerState(tree, { open })).map((r) => r.key);
  const topRows = V.visibleRows(V.explorerState(tree, { open: [] }));
  const top = topRows.map((r) => r.key);
  const dir = topRows.find((r) => r.expanded === false).key;
  const kids = V.visibleRows(V.explorerState(tree, { open: [dir] })).filter((r) => r.parentKey === dir);
  const dirs = topRows.filter((r) => r.node.type === 'dir').map((r) => r.key);
  const starred = V.visibleRows(V.explorerState(tree, { open: dirs }));
  const target = starred.find((r) => /^[a-z]/i.test(r.node.name) && r.node.name[0].toLowerCase() !== starred[0].node.name[0].toLowerCase());
  const res = explorerInBrowser(idxHtml(index), chrome, '1440,1000', `
      var first = xtree.querySelector('[role="treeitem"][data-key="${dir}"]');
      first.click(); out.click = { rows: rows(), focus: active() };
      out.down = press('ArrowDown');
      out.up = press('ArrowUp');
      out.leftClose = press('ArrowLeft');
      out.rightOpen = press('ArrowRight');
      xtree.querySelector('[data-key="${dir}"]').click(); out.reclick = { rows: rows(), focus: active() };
      out.home = press('Home');
      out.star = press('*');
      out.type = press(${JSON.stringify(target.node.name[0])});`);
  const s = res.st;
  assert.equal(s.vw, 1440, 'the probe window is 1440px wide');
  assert.deepEqual(res.errs, [], 'no console error or exception while the viewer starts and the tree is used');
  // open on load, docked left of the figure, inside the panel
  assert.equal(s.hidden, false);
  assert.notEqual(s.display, 'none');
  assert.ok(s.bodyShown, 'the tree shows on load');
  assert.equal(s.rail, 'true');
  assert.ok(s.ex.w >= 200 && s.ex.w <= 380, `the column is ${s.ex.w}px wide`);
  assert.ok(s.ex.r <= s.fig.l + 1, 'the column sits left of the figure');
  assert.ok(Math.abs(s.ex.l - s.panel.l) <= 2, 'at the panel\'s left edge');
  // the figure stays wide: the BUG-53 bar v32 holds the whole panel to (75% of the viewport), now held by the figure beside the column
  assert.ok(s.fig.w >= 0.75 * s.vw, `the figure is ${s.fig.w}px of a ${s.vw}px window beside the Explorer`);
  assert.ok(s.docW <= s.vw, `the page scrolls sideways (${s.docW}px in ${s.vw}px)`);
  // compact IDE rows: the top level only, each about 24px high
  assert.deepEqual(s.rows.map((r) => r.key), top, 'the top level only on load');
  for (const r of s.rows) assert.ok(r.h >= 20 && r.h <= 28, `${r.key}: a row ${r.h}px high, not a compact ~24px row`);
  // click expands and focuses; the keys follow treeKey; a second click collapses
  assert.deepEqual(res.click.rows.map((r) => r.key), want([dir]), 'a click on a folder opens it');
  assert.equal(res.click.focus, dir, 'and moves the focus to it');
  assert.equal(res.click.rows.find((r) => r.key === dir).sel, 'true', 'and selects it');
  assert.deepEqual([res.down.focus, res.down.prevented], [kids[0].key, true], 'ArrowDown moves to the first child');
  assert.equal(res.down.rows.filter((r) => r.tab === '0').length, 1, 'one roving tab stop');
  assert.equal(res.up.focus, dir, 'ArrowUp back to the folder');
  assert.deepEqual(res.leftClose.rows.map((r) => r.key), top, 'ArrowLeft closes the open folder');
  assert.equal(res.leftClose.focus, dir);
  assert.deepEqual(res.rightOpen.rows.map((r) => r.key), want([dir]), 'ArrowRight opens it');
  assert.deepEqual(res.reclick.rows.map((r) => r.key), top, 'a click on an open folder closes it');
  assert.equal(res.home.focus, top[0], 'Home goes to the first row');
  assert.deepEqual(res.star.rows.map((r) => r.key), starred.map((r) => r.key), '* opens every folder beside the focused row');
  assert.equal(res.type.focus, target.key, `typing "${target.node.name[0]}" moves to the next row it starts`);
});

test('v64 a real browser at 400px: the Explorer is stacked above the figure and folded to its rail, the page does not scroll sideways, and the rail opens it', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  // the page runs in a 400px iframe: headless Chrome opens no window under 500px
  const res = explorerInBrowser(idxHtml(), chrome, '500,1000', `rail.click(); out.opened = state();`, 400);
  const s = res.st;
  assert.equal(s.vw, 400, 'the probe viewport is 400px wide');
  assert.deepEqual(res.errs, [], 'no console error or exception');
  assert.equal(s.hidden, false, 'the column is there');
  assert.ok(s.ex.b <= s.fig.t + 1, `the Explorer (bottom ${s.ex.b}) is stacked above the figure (top ${s.fig.t})`);
  assert.equal(s.bodyShown, false, 'and folded: the tree is hidden');
  assert.equal(s.rail, 'false');
  assert.ok(s.ex.h <= 60, `the folded column is a ${s.ex.h}px bar, not a tall panel`);
  assert.ok(s.fig.w >= s.panel.w - 4, 'the figure takes the panel\'s width');
  assert.ok(s.docW <= s.vw, `the page scrolls sideways (${s.docW}px in ${s.vw}px)`);
  const o = res.opened;
  assert.equal(o.bodyShown, true, 'the rail opens the tree');
  assert.ok(o.rows.length > 0);
  assert.ok(o.ex.b <= o.fig.t + 1, 'still above the figure');
  assert.ok(o.docW <= o.vw, `the open tree scrolls the page sideways (${o.docW}px in ${o.vw}px)`);
});

test('v65 a real browser: a map without an index shows the tree derived from the model, and a map with neither shows no column, the figure taking the whole panel', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const fb = explorerInBrowser(clean, chrome, '1440,1000').st;
  assert.deepEqual(fb.errs, []);
  assert.notEqual(fb.display, 'none', 'the fallback tree shows');
  assert.deepEqual(fb.rows.map((r) => r.key), V.visibleRows(V.explorerState(V.treeFromModel(model), { open: [] })).map((r) => r.key));
  const none = explorerInBrowser(renderHtml({ model: pathlessModel(), layout, mode: 'clean' }), chrome, '1440,1000').st;
  assert.deepEqual(none.errs, []);
  assert.equal(none.display, 'none', 'a map with neither shows no column');
  assert.ok(Math.abs(none.fig.l - none.panel.l) <= 2 && none.fig.w >= none.panel.w - 4, 'the figure takes the whole panel');
});

// P20.5 touches viewer.css: the state parity of every control the sheet gives a hover rule is measured again with the v27 probe,
// at the wide window with the Explorer open beside the figure, now with the Explorer's own controls - the row (hover and focus),
// the rail and the toolbar buttons. The sheet's Explorer state rules change visuals only, never the box.
const EXPLORER_CONTROLS = [{ sel: '.xrow:not([aria-selected="true"])' }, { sel: '.xrail' }, { sel: '.xbtn:not([aria-pressed="true"])' }];
test('v66 a real browser with the Explorer open: every control with a hover rule (#qres li, .btn, .ent, .evchip, .fld, .grp, .ilink, .lnk, .node, .opb, .tab, a, the section nav tab) and the Explorer\'s row, rail and toolbar buttons changes its own box in the hover state; .ent, .node, .grp and the Explorer row in the focus state too', async (t) => {
  // the sheet first: each Explorer state rule changes no geometry
  const rules = [...cssText.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].split(',').map((s) => s.trim()), body: m[2] }));
  const GEOMETRY = /^(?:width|height|min-width|min-height|max-width|max-height|margin(?:-[a-z]+)?|padding(?:-[a-z]+)?|border-width|font-size|line-height|display|position|top|left|right|bottom|flex(?:-[a-z]+)?)$/;
  for (const subject of ['.xrow', '.xrail', '.xbtn']) {
    const found = rules.filter((r) => r.sel.some((s) => s.startsWith(subject + ':hover')));
    assert.ok(found.length >= 1, `${subject}:hover has no rule`);
    for (const r of found) for (const d of r.body.split(';').map((x) => x.trim().split(':')[0].trim()).filter(Boolean)) assert.ok(!GEOMETRY.test(d), `${subject}:hover changes ${d}, which moves the box`);
  }
  assert.ok(rules.some((r) => r.sel.some((s) => s.startsWith('.xrow:focus-visible'))), '.xrow has a focus-visible rule');
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const probe = (page, controls) => {
    const p = page.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
    const probed = probeInBrowser(p, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, WIDE_WINDOW);
    assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
    return probed.parity;
  };
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const withIdx = renderHtml({ model, layout, issues, mode: 'internal', files: explIndex() });
  const res = {
    ...probe(withIdx, [...PARITY_CONTROLS, PARITY_ANCHORS, ...EXPLORER_CONTROLS]),
    ...probe(grouped, [{ sel: '.grp[aria-expanded="false"]' }, { sel: '.btn.allrel' }]),
  };
  const focusOwed = ['.ent:not(.sel)', '.node:not(.sel)', '.grp[aria-expanded="false"]', '.xrow:not([aria-selected="true"])'];
  for (const [sel, r] of Object.entries(res)) {
    assert.ok(r.found, `${sel}: the page has no such control to measure`);
    assert.ok(r.hover.restored, `${sel}: the probe left the control in a different state than it found it`);
    assert.ok(r.hover.n > 0, `${sel} (${r.picked}) shows no change of its own box in the hover state: ${JSON.stringify(r.hover.sample)}`);
    if (focusOwed.includes(sel)) assert.ok(r.focusable && r.focus.n > 0, `${sel} shows no change of its own box in the focus state`);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// P20.6: the Explorer and the graph linked. The DOM contract these cases hold the viewer to (on top of P20.5's):
//   selecting a row (click, Enter)   pins the nodes owning files under it (#pinbar shown, #pintext names the count and the
//                                    path) and fits the view to them; #arch-detail shows the file or the folder
//   hovering a row                   lights its owners on the graph; no selection, no pin
//   hovering or focusing a graph node  its visible file rows get .xhit, the collapsed folders holding one get .xhas
//   Escape                           clears the pin and the marks
//   the node detail                  carries button.showfiles; it filters the tree to the files that node owns, opened to
//                                    them, with a button.xclear in #xnote that restores the tree
//   the file detail (.xdetail[data-kind=file][data-path])  the owner by title, [data-cov] the coverage state, one
//                                    li per claim in .fclaims with its a.evchip, .fflows li per sequence through it, the size
//   the folder detail (.xdetail[data-kind=folder])  [data-links=inside|dependsOn|usedBy] li[data-id][data-type][data-count]
//   the Flow lens                    a sequence's file rows carry .xnum 1..n in step order
//   global search                    a file hit opens the row; #file=<path> on load selects it
const XLINK_HEAD = '<script>window.__logs=[];["log","warn","info","debug"].forEach(function(k){var c=console[k];console[k]=function(){__logs.push(k+": "+Array.prototype.map.call(arguments,String).join(" "));return c.apply(console,arguments);};});</script>';
const XLINK_PROBE = `
      var nt = document.createElement('style'); nt.textContent = '*{transition:none!important;animation:none!important}'; document.head.appendChild(nt);
      function rowEl(k){ return Array.prototype.find.call(xtree.querySelectorAll('[role="treeitem"]'), function (li) { return li.getAttribute('data-key') === k; }) || null; }
      function reveal(keys){ keys.forEach(function (k) { var r = rowEl(k); if (r && r.getAttribute('aria-expanded') === 'false') r.click(); }); }
      function ids(list){ return Array.prototype.map.call(list, function (n) { return n.getAttribute('data-id'); }); }
      function graph(){ var s = document.getElementById('arch'), all = s.querySelectorAll('.node');
        return { cls: s.getAttribute('class') || '', drawn: ids(all), full: ids(Array.prototype.filter.call(all, function (n) { return getComputedStyle(n).opacity === '1'; })),
          bar: !document.getElementById('pinbar').hidden, text: document.getElementById('pintext').textContent }; }
      function inFig(list){ var sc = document.querySelector('#architecture .fig-scroll').getBoundingClientRect();
        return list.map(function (id) { var n = document.querySelector('#arch .node[data-id="' + id + '"]'); if (!n) return { id: id, drawn: false };
          var b = n.getBoundingClientRect(); return { id: id, drawn: true, inside: b.left >= sc.left - 1 && b.right <= sc.right + 1 && b.top >= sc.top - 1 && b.bottom <= sc.bottom + 1 }; }); }
      function marks(){ return Array.prototype.map.call(xtree.querySelectorAll('[role="treeitem"]'), function (li) {
        return { key: li.getAttribute('data-key'), file: li.getAttribute('aria-expanded') === null, hit: li.classList.contains('xhit'), has: li.classList.contains('xhas'), sel: li.getAttribute('aria-selected') }; }); }
      function esc(){ document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); }
      function nodeShown(id){ var tabs = document.querySelectorAll('#arch-tabs .tab');
        for (var i = 0; i < tabs.length && !document.querySelector('#arch .node[data-id="' + id + '"]'); i++) tabs[i].click();
        return document.querySelector('#arch .node[data-id="' + id + '"]'); }
      function detail(){ var d = document.getElementById('arch-detail'), x = d.querySelector('.xdetail');
        function links(k){ return Array.prototype.map.call(d.querySelectorAll('[data-links="' + k + '"] li[data-id]'), function (li) {
          return { id: li.getAttribute('data-id'), type: li.getAttribute('data-type'), count: li.getAttribute('data-count'), text: li.textContent }; }); }
        var cv = d.querySelector('[data-cov]');
        return { text: d.textContent, kind: x && x.getAttribute('data-kind'), path: x && x.getAttribute('data-path'), cov: cv ? cv.getAttribute('data-cov') : null,
          claims: Array.prototype.map.call(d.querySelectorAll('.fclaims > li'), function (li) { var a = li.querySelector('a.evchip'); return a ? a.getAttribute('href') : null; }),
          flows: d.querySelectorAll('.fflows li').length, inside: links('inside'), dependsOn: links('dependsOn'), usedBy: links('usedBy') }; }`;
function xlinkInBrowser(html, chrome, scenario, { hash = '', windowSize = '1440,1000' } = {}) {
  const head = XLINK_HEAD + (hash ? `<script>history.replaceState(null, '', ${JSON.stringify(hash)});</script>` : '');
  return explorerInBrowser(html.replace(/<head>/, '<head>' + head), chrome, windowSize, `${XLINK_PROBE} ${scenario} out.logs = window.__logs.slice();`);
}
// the folder rows to click, top down, to bring a path into view in the Folder lens (each a compacted folder row holding it)
function revealKeys(tree, path) {
  const open = [];
  for (;;) {
    const row = V.visibleRows(V.explorerState(tree, { open })).find((r) => r.node.type === 'dir' && !open.includes(r.key) && path.startsWith(r.key + '/'));
    if (!row) return open;
    open.push(row.key);
  }
}
const XL_INDEX = explIndex();
const XL_TREE = V.treeFromIndex(XL_INDEX);
const ownedBy = (id) => EXPL_FILES.filter((p) => refOwner(p) === id);
const selectedKeys = `marks().filter(function (m) { return m.sel === 'true'; }).map(function (m) { return m.key; })`;

test('v67 a real browser: selecting a folder row pins exactly the nodes owning files under it, the pin bar names the count and the folder, they sit inside the visible figure; hovering a row lights its owners without selecting; Escape clears', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const folder = 'frontend/src/screens';
  const owners = [...new Set(EXPL_FILES.filter((p) => p.startsWith(folder + '/')).map(refOwner).filter(Boolean))].sort(cmpStr);
  assert.ok(owners.length >= 2, `the folder has several owners (${owners})`);
  const frontOwners = new Set(EXPL_FILES.filter((x) => x.startsWith('frontend/')).map(refOwner).filter(Boolean));
  const res = xlinkInBrowser(idxHtml(XL_INDEX), chrome, `
      out.before = graph();
      reveal(${JSON.stringify(revealKeys(XL_TREE, folder + '/x'))});
      esc();
      var row = rowEl(${JSON.stringify(folder)}); out.found = !!row;
      if (row) { row.click(); out.pinned = graph(); out.inFig = inFig(${JSON.stringify(owners)}); out.sel = ${selectedKeys}; }
      esc(); out.cleared = graph(); out.clearedSel = ${selectedKeys};
      // hover a row: its owners light up, nothing is selected or pinned
      var top = rowEl('frontend');
      top.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); top.dispatchEvent(new MouseEvent('mouseenter'));
      out.hover = graph(); out.hoverSel = ${selectedKeys};
      top.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })); top.dispatchEvent(new MouseEvent('mouseleave'));
      out.left = graph();`);
  assert.deepEqual(res.errs, [], 'no console error or exception');
  assert.deepEqual(res.logs, [], 'nothing logged');
  assert.equal(res.before.bar, false, 'no pin on load');
  assert.ok(res.found, `the folder row ${folder} is in the tree after opening its ancestors`);
  const p = res.pinned;
  assert.equal(p.bar, true, 'selecting the folder shows the pin bar');
  assert.ok(new RegExp(`\\b${owners.length} components?\\b`).test(p.text), `the pin bar names the count ${owners.length}: "${p.text}"`);
  assert.ok(p.text.includes(folder), `the pin bar names the folder: "${p.text}"`);
  assert.match(p.cls, /\bpinning\b/, 'the graph is in its pinned state');
  for (const id of owners) assert.ok(p.drawn.includes(id), `${id} owns a file under ${folder} and is drawn in the view the pin opened`);
  assert.deepEqual([...p.full].sort(cmpStr), owners, 'exactly the owners are at full strength, every other node is faded');
  for (const f of res.inFig) assert.ok(f.drawn && f.inside, `${f.id} is inside the visible figure after the fit`);
  assert.deepEqual(res.sel, [folder], 'the folder row is the selected row');
  assert.equal(res.cleared.bar, false, 'Escape hides the pin bar');
  assert.doesNotMatch(res.cleared.cls, /\bpinning\b/, 'Escape clears the pin');
  assert.equal(res.hover.bar, false, 'a hover pins nothing');
  assert.ok(res.hover.full.length > 0 && res.hover.full.length < res.hover.drawn.length, `a hover fades the nodes that own nothing under the row (${res.hover.full.length} of ${res.hover.drawn.length} at full strength)`);
  for (const id of res.hover.full) assert.ok(frontOwners.has(id), `${id} is lit by a hover on frontend but owns nothing under it`);
  assert.deepEqual(res.hoverSel, res.clearedSel, 'a hover changes no selection');
  assert.equal(res.left.full.length, res.left.drawn.length, 'leaving the row restores full contrast');
});

test('v68 a real browser: Show files in a node\'s detail leaves only the files that node owns, opened to them, with their ancestors; clearing restores the tree as it was', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const id = 'token-guard';
  const files = ownedBy(id);
  assert.ok(files.length >= 2, `${id} owns several listed files`);
  const res = xlinkInBrowser(idxHtml(XL_INDEX), chrome, `
      reveal(['backend']); out.before = marks().map(function (m) { return m.key; });
      var n = nodeShown(${JSON.stringify(id)}); out.node = !!n;
      if (n) n.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      var b = document.querySelector('#arch-detail button.showfiles'); out.btn = !!b;
      if (b) { b.click(); out.shown = marks(); out.note = document.getElementById('xnote').textContent;
        var c = document.querySelector('#xnote button.xclear'); out.clear = !!c; if (c) { c.click(); out.after = marks().map(function (m) { return m.key; }); } }`);
  assert.deepEqual(res.errs, [], 'no console error or exception');
  assert.ok(res.node, `${id} is drawn in some view`);
  assert.ok(res.btn, 'the node detail has a Show files button');
  const shown = res.shown;
  assert.deepEqual(shown.filter((r) => r.file).map((r) => r.key).sort(cmpStr), [...files].sort(cmpStr), 'exactly the files the node owns show, every one of them without opening anything by hand');
  for (const r of shown.filter((x) => !x.file)) assert.ok(files.some((f) => f.startsWith(r.key + '/')), `${r.key} is shown but holds none of the node's files`);
  assert.ok(res.clear, 'the note offers a way back to the whole tree');
  assert.deepEqual(res.after, res.before, 'clearing restores the rows and the expansion from before');
});

test('v69 a real browser: a file\'s detail names its owner and coverage, lists every claim citing it with a working evidence link, the flows through it and its size; a folder\'s detail lists the components inside and Depends on and Used by with the folderLinks counts', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const claims = V.claimsByFile(model);
  const idx = V.ownerIndex(model.nodes, model.meta.coverage);
  const file = [...claims.keys()].filter((p) => EXPL_FILES.includes(p) && refOwner(p)).sort((a, b) => claims.get(b).length - claims.get(a).length || cmpStr(a, b))[0];
  const owner = nodesById.get(refOwner(file));
  const want = claims.get(file).map((c) => V.evidenceUrl(model.meta, file, c.lines));
  const flows = model.sequences.filter((s) => s.steps.some((st) => (st.r ?? []).some((r) => r.slice(0, r.lastIndexOf(':')) === file))).length;
  const dirOf = file.slice(0, file.lastIndexOf('/'));
  const lines = XL_INDEX.dirs.find((d) => d.d === dirOf).f.find((f) => f[0] === file.slice(file.lastIndexOf('/') + 1))[2];
  const folder = 'frontend';
  const links = V.folderLinks(model, idx, nodeAt(XL_TREE, folder));
  const res = xlinkInBrowser(idxHtml(XL_INDEX), chrome, `
      reveal(${JSON.stringify(revealKeys(XL_TREE, file))});
      var f = rowEl(${JSON.stringify(file)}); out.fileFound = !!f; if (f) { f.click(); out.file = detail(); }
      var d = rowEl(${JSON.stringify(folder)}); out.dirFound = !!d; if (d) { d.click(); out.dir = detail(); }`);
  assert.deepEqual(res.errs, [], 'no console error or exception');
  assert.ok(res.fileFound, `${file} is a row once its folders are open`);
  const f = res.file;
  assert.equal(f.kind, 'file');
  assert.equal(f.path, file);
  assert.ok(f.text.includes(owner.title), `the file detail names its owner "${owner.title}"`);
  assert.equal(f.cov, V.coverageState(idx, file), 'and its coverage state');
  assert.ok(want.length >= 2 && want.every((u) => typeof u === 'string' && u.startsWith(`${model.meta.repoUrl}/blob/${model.meta.commit}/`)), 'the links are code-host links at the commit');
  assert.deepEqual(f.claims, want, `one claim per citation (${want.length}), each with its evidence link`);
  assert.equal(f.flows, flows, `the flows through it (${flows})`);
  assert.match(f.text, new RegExp(`\\b${lines} lines\\b`), `the size: ${lines} lines`);
  assert.ok(res.dirFound, `the ${folder} row`);
  const d = res.dir;
  assert.equal(d.kind, 'folder');
  assert.equal(d.path, folder);
  assert.deepEqual(d.inside.map((r) => r.id).sort(cmpStr), links.inside, 'the components inside');
  const asRows = (list) => list.map((r) => `${r.id}|${r.type}|${r.count}`).sort(cmpStr);
  assert.ok(links.dependsOn.length > 0, 'the folder depends on something outside it');
  assert.deepEqual(asRows(d.dependsOn), asRows(links.dependsOn), 'Depends on: one row per component and relation type with the folderLinks count');
  assert.deepEqual(asRows(d.usedBy), asRows(links.usedBy), 'Used by: the same');
  for (const r of [...d.dependsOn, ...d.usedBy]) assert.ok(r.text.includes(r.count), `${r.id}: the count shows in the row text`);
});

test('v70 a real browser: a file-name search opens the row, #file=<path> on load selects it, an unknown #file= does nothing and logs nothing, and the Flow lens numbers a sequence\'s files in step order', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const target = 'backend/app/routers/extra.py';
  const html = idxHtml(XL_INDEX);
  const sel = `out.sel = ${selectedKeys}; out.det = detail(); out.graphTab = document.querySelector('#navlist [data-tab="graph"]').getAttribute('aria-selected'); out.bar = !document.getElementById('pinbar').hidden;`;
  const search = xlinkInBrowser(html, chrome, `
      document.querySelector('#navlist [data-tab="er"]').click();
      var q = document.getElementById('q'); q.value = 'extra.py'; q.dispatchEvent(new Event('input'));
      var hit = Array.prototype.find.call(document.querySelectorAll('#qres li'), function (li) { return li.textContent.indexOf('extra.py') >= 0; });
      // a pointer press opens a hit (the list keeps the input's focus by acting on mousedown)
      out.hit = !!hit; if (hit) { hit.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); hit.click(); }
      ${sel}`);
  assert.deepEqual(search.errs, []);
  assert.ok(search.hit, 'the search lists the file');
  assert.equal(search.graphTab, 'true', 'opening the hit shows the graph tab');
  assert.deepEqual(search.sel, [target], 'the file row is open and selected');
  assert.equal(search.det.path, target, 'and its detail shows');
  const deep = xlinkInBrowser(html, chrome, sel, { hash: `#file=${target}` });
  assert.deepEqual(deep.errs, []);
  assert.deepEqual(deep.logs, []);
  assert.deepEqual(deep.sel, [target], '#file= selects the row on load');
  assert.equal(deep.det.path, target);
  const none = xlinkInBrowser(html, chrome, sel, { hash: '#file=no/such/file.txt' });
  assert.deepEqual(none.errs, [], 'an unknown path raises nothing');
  assert.deepEqual(none.logs, [], 'and logs nothing');
  assert.deepEqual(none.sel, [], 'selects nothing');
  assert.equal(none.bar, false, 'and pins nothing');
  assert.equal(none.graphTab, 'true');
  // the Flow lens: the first sequence's file rows carry their order
  const idx = V.ownerIndex(model.nodes, model.meta.coverage);
  const flow = V.groupTree(V.rollups(V.treeFromIndex(XL_INDEX), idx, model), 'flow', model, idx);
  const first = flow.children.find((g) => g.kind === 'sequence');
  const order = first.children.filter((c) => c.type === 'file').map((c) => c.path.slice(c.path.lastIndexOf('/') + 1));
  assert.ok(order.length >= 2, 'the first sequence cites several files');
  const lens = xlinkInBrowser(html, chrome, `
      document.querySelector('#xlens [data-lens="flow"]').click();
      var g = rowEl(${JSON.stringify(first.key)}); out.group = !!g;
      if (g && g.getAttribute('aria-expanded') === 'false') g.click();
      out.nums = Array.prototype.filter.call(xtree.querySelectorAll('[role="treeitem"]'), function (li) { return li.getAttribute('data-key').indexOf(${JSON.stringify(first.key + '>')}) === 0; })
        .map(function (li) { var s = li.querySelector('.xnum'); return { n: s ? s.textContent.trim() : null, text: li.textContent }; });`);
  assert.ok(lens.group, `the Flow lens has the row ${first.key}`);
  assert.deepEqual(lens.errs, []);
  assert.deepEqual(lens.nums.map((x) => x.n), order.map((_, i) => String(i + 1)), 'the files of the open sequence are numbered 1..n');
  lens.nums.forEach((x, i) => assert.ok(x.text.includes(order[i]), `step ${i + 1} is ${order[i]}`));
});

test('v71 a real browser: hovering or focusing a graph node marks its file rows and the collapsed folders holding them without expanding anything; Escape clears', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const id = 'token-guard';
  const files = ownedBy(id);
  const top = V.visibleRows(V.explorerState(XL_TREE, { open: [] })).filter((r) => r.node.type === 'dir').map((r) => r.key);
  const wantHas = top.filter((k) => files.some((f) => f.startsWith(k + '/'))).sort(cmpStr);
  assert.ok(wantHas.length >= 1);
  const res = xlinkInBrowser(idxHtml(XL_INDEX), chrome, `
      var n = nodeShown(${JSON.stringify(id)}); out.node = !!n;
      if (n) {
        out.rest = marks();
        n.dispatchEvent(new MouseEvent('mouseenter')); out.hovered = marks();
        n.dispatchEvent(new MouseEvent('mouseleave')); out.left = marks();
        reveal(${JSON.stringify(revealKeys(XL_TREE, files[0]))}); esc();
        n.dispatchEvent(new MouseEvent('mouseenter')); out.openHover = marks();
        n.dispatchEvent(new MouseEvent('mouseleave'));
        n.focus(); n.dispatchEvent(new FocusEvent('focus')); out.focused = marks();
        esc(); out.esc = marks(); out.bar = !document.getElementById('pinbar').hidden;
      }`);
  assert.deepEqual(res.errs, []);
  assert.ok(res.node, `${id} is drawn in some view`);
  const keys = (m) => m.map((r) => r.key);
  assert.deepEqual(keys(res.hovered), keys(res.rest), 'a hover expands nothing');
  assert.deepEqual(res.hovered.filter((r) => r.has).map((r) => r.key).sort(cmpStr), wantHas, 'the collapsed folders holding its files carry a marker');
  assert.deepEqual(res.hovered.filter((r) => r.hit), [], 'no file row is visible yet to mark');
  assert.ok(res.left.every((r) => !r.has && !r.hit), 'leaving the node clears the markers');
  const wantHit = res.openHover.filter((r) => r.file && files.includes(r.key)).map((r) => r.key);
  assert.ok(wantHit.length >= 1, 'opened, some of its files are rows');
  assert.deepEqual(res.openHover.filter((r) => r.hit).map((r) => r.key), wantHit, 'its visible file rows are marked, and no other row');
  assert.deepEqual(res.focused.filter((r) => r.hit).map((r) => r.key), wantHit, 'focusing the node marks them too');
  assert.ok(res.esc.every((r) => !r.has && !r.hit), 'Escape clears every marker');
  assert.equal(res.bar, false, 'and leaves nothing pinned');
});

// P20.6 touches viewer.css: the state parity of every control the sheet gives a hover rule is measured again on a page with
// an index, in internal mode, with the node detail's new Show files button among the controls.
test('v72 a real browser with the Explorer linked to the graph: #qres li, .btn, .ent, .evchip, .fld, .grp, .ilink, .lnk, .node, .opb, .tab, a, the section nav tab and the node detail\'s Show files button each change their own box in the hover state; .ent, .node and .grp in the focus state too', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const page = renderHtml({ model, layout, issues, mode: 'internal', files: XL_INDEX })
    .replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify([...PARITY_CONTROLS, PARITY_ANCHORS, { sel: '#arch-detail .showfiles' }])}</script></body>`);
  const probed = probeInBrowser(page, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, WIDE_WINDOW);
  assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
  // the group box lives in a dense grouped view: the spread map, here with an index of its own beside it
  const m = spreadModel();
  const spreadFiles = explIndex([...new Set(m.nodes.flatMap((n) => (n.paths ?? []).map((g) => g.replace(/\/?\*\*.*$/, '/index.js'))))].filter((p) => !p.includes('*')).sort(cmpStr), { skipped: [], collapsed: [], unlisted: {} });
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean', files: spreadFiles })
    .replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify([{ sel: '.grp[aria-expanded="false"]' }])}</script></body>`);
  const g = probeInBrowser(grouped, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, WIDE_WINDOW);
  assert.ok(!g.probeError, `the probe threw: ${g.probeError}`);
  const focusOwed = ['.ent:not(.sel)', '.node:not(.sel)', '.grp[aria-expanded="false"]'];
  for (const [sel, r] of Object.entries({ ...probed.parity, ...g.parity })) {
    assert.ok(r.found, `${sel}: the page has no such control to measure`);
    assert.ok(r.hover.restored, `${sel}: the probe left the control in a different state than it found it`);
    assert.ok(r.hover.n > 0, `${sel} (${r.picked}) shows no change of its own box in the hover state: ${JSON.stringify(r.hover.sample)}`);
    if (focusOwed.includes(sel)) assert.ok(r.focusable && r.focus.n > 0, `${sel} shows no change of its own box in the focus state`);
  }
});

// ---------------------------------------------------------------------------------------------
// BF9.1 (BUG-70): one layout unit is one CSS pixel at 100%, at every screen width. A figure opens at min(1, fit-to-width) with the
// legibility floor, Fit shows the whole drawing on both axes and is capped at 100%, and the canvas has a viewport-relative height.
// The camera is native scroll: the zoom k is the SVG's pixel size over its viewBox, the pan is the canvas's scroll offsets.
// cam = {k, x, y} (x, y the scroll offsets in px); nat = {w, h} in layout units; avail = {w, h} the canvas client size in px.

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} is not within ${eps} of ${b}`);

test('v89 fitScale fits the whole drawing on both axes and never enlarges it; minScale keeps Fit reachable; clampScale holds the range; figureScale treats a fit within 0.02 of the floor as fitted', () => {
  for (const f of ['fitScale', 'minScale', 'clampScale']) assert.equal(typeof V[f], 'function', `the viewer exports ${f}`);
  assert.equal(V.fitScale(300, 200, 400, 300), 1, 'a small drawing is never enlarged');
  assert.equal(V.fitScale(1600, 400, 400, 300), 0.25, 'the width binds');
  assert.equal(V.fitScale(400, 3000, 1200, 600), 0.2, 'the height binds');
  assert.equal(V.fitScale(400, 3000, 1200, 0), 1, 'availH 0 fits the width only');
  assert.equal(V.fitScale(1600, 3000, 400, 0), 0.25, 'availH 0 fits the width only');
  assert.equal(V.fitScale(300, 200, 400, 300, 1.25), 1.25, 'the cap is a parameter');
  assert.equal(V.minScale(300, 200, 400, 300), 0.25, 'the zoom floor is 0.25 when Fit is above it');
  assert.equal(V.minScale(4000, 400, 400, 300), 0.1, 'the zoom floor is Fit when Fit is below 0.25');
  for (const [w, h] of [[100, 100], [1000, 500], [8000, 6000]]) assert.ok(V.minScale(w, h, 800, 600) <= 0.25, `${w}x${h}: never above 0.25`);
  assert.equal(V.clampScale(5, 0.25), 4, 'the top is 400%');
  assert.equal(V.clampScale(0.1, 0.25), 0.25, 'the bottom is the given minimum');
  assert.equal(V.clampScale(1.3, 0.25), 1.3);
  assert.equal(V.clampScale(3, 0.25, 2), 2, 'the top is a parameter');
  // N7: a drawing that misses fitting by under 2% of the floor opens fitted instead of scrolling a few px sideways
  const floor = V.FIG_MIN_SCALE;
  const close = V.figureScale(1000, Math.round(1000 * (floor - 0.01)));
  assert.equal(close.fitted, true, `fit ${close.fit} is within 0.02 of the floor ${floor}: opens fitted`);
  assert.equal(close.scrolls, false);
  assert.equal(close.scale, close.fit);
  const far = V.figureScale(1000, Math.round(1000 * (floor - 0.03)));
  assert.equal(far.fitted, false, `fit ${far.fit} is more than 0.02 below the floor: opens at the floor`);
  assert.equal(far.scale, floor);
});

test('v90 wheelZoom scales by 2^(-px/100) with a per-event limit; zoomStep walks the stop ladder; cameraKey maps + = - _ 0 1 f F; scaleButtons derives the pressed buttons from k', () => {
  for (const f of ['wheelZoom', 'zoomStep', 'cameraKey', 'scaleButtons']) assert.equal(typeof V[f], 'function', `the viewer exports ${f}`);
  assert.equal(V.wheelZoom(1.5, 0, 0), 1.5, 'no delta, no change');
  near(V.wheelZoom(1, -40, 0), 2 ** 0.4, 1e-12, 'a -40px wheel zooms in by 2^0.4');
  assert.equal(V.wheelZoom(1, 100, 0), V.wheelZoom(1, 1000, 0), 'a delta is limited per event');
  near(V.wheelZoom(1, 3, 1), V.wheelZoom(1, 48, 0), 1e-12, 'line mode: a line is 16px');
  near(V.wheelZoom(1, 0.1, 2), V.wheelZoom(1, 40, 0), 1e-12, 'page mode: a page is 400px');
  near(V.wheelZoom(V.wheelZoom(0.8, -30, 0), 30, 0), 0.8, 1e-9, 'in then out by the same delta returns k');
  assert.equal(V.zoomStep(1, 1), 1.1);
  assert.equal(V.zoomStep(1, -1), 0.9);
  assert.equal(V.zoomStep(0.95, 1), 1, 'between stops, up goes to the next stop');
  assert.equal(V.zoomStep(0.95, -1), 0.9, 'between stops, down goes to the stop below');
  assert.equal(V.zoomStep(4, 1), 4, 'the top stop stays');
  assert.equal(V.zoomStep(0.1, -1), 0.1, 'the bottom stop stays');
  assert.equal(V.zoomStep(0.9 + 1e-9, 1), 1, 'a k a rounding error above a stop is that stop');
  for (const [key, want] of [['+', 'in'], ['=', 'in'], ['-', 'out'], ['_', 'out'], ['0', 'reset'], ['1', 'fit'], ['f', 'fit'], ['F', 'fit']]) assert.equal(V.cameraKey(key), want, `key ${key}`);
  for (const key of ['ArrowLeft', 'ArrowDown', 'a', 'Enter', ' ', '2', 'Home']) assert.equal(V.cameraKey(key), null, `key ${key} is not the camera's`);
  assert.deepEqual(V.scaleButtons(1, 1), { fit: true, full: true }, 'a small drawing: Fit is 100%, both read as pressed');
  assert.deepEqual(V.scaleButtons(0.5, 0.5), { fit: true, full: false });
  assert.deepEqual(V.scaleButtons(1, 0.5), { fit: false, full: true });
  assert.deepEqual(V.scaleButtons(1.1, 0.5), { fit: false, full: false }, 'a free zoom: neither');
});

test('v91 panBounds, clampPan, zoomAt, cameraCentre, cameraFromCentre and revealRect keep the camera inside the drawing and the point under the cursor fixed', () => {
  for (const f of ['panBounds', 'clampPan', 'zoomAt', 'cameraCentre', 'cameraFromCentre', 'revealRect']) assert.equal(typeof V[f], 'function', `the viewer exports ${f}`);
  const avail = { w: 800, h: 600 };
  // a drawing smaller than the canvas: no scroll, centred; a larger one: scrolls by the overflow
  assert.deepEqual(V.panBounds(1, { w: 300, h: 200 }, { w: 1000, h: 500 }), { maxX: 0, maxY: 0, offX: 350, offY: 150 });
  assert.deepEqual(V.panBounds(1, { w: 2000, h: 1000 }, { w: 1000, h: 500 }), { maxX: 1000, maxY: 500, offX: 0, offY: 0 });
  assert.deepEqual(V.panBounds(2, { w: 300, h: 200 }, { w: 1000, h: 500 }), { maxX: 0, maxY: 0, offX: 200, offY: 50 }, 'k scales the drawing');
  const big = { w: 2000, h: 1000 };
  assert.deepEqual(V.clampPan({ k: 1, x: -50, y: -9 }, big, avail), { k: 1, x: 0, y: 0 }, 'negative offsets clamp to 0');
  assert.deepEqual(V.clampPan({ k: 1, x: 5000, y: 5000 }, big, avail), { k: 1, x: 1200, y: 400 }, 'oversized offsets clamp to the overflow');
  assert.deepEqual(V.clampPan({ k: 1, x: 300, y: 200 }, big, avail), { k: 1, x: 300, y: 200 });
  // zoomAt: the drawing point under the cursor stays under it (seeded, no clamping in these ranges)
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const under = (cam, px, py, nat) => { const b = V.panBounds(cam.k, nat, avail); return [(cam.x + px - b.offX) / cam.k, (cam.y + py - b.offY) / cam.k]; };
  const nat = { w: 4000, h: 3000 };
  for (let i = 0; i < 20; i++) {
    const k = 0.75 + rnd() * 0.75, k2 = 0.75 + rnd() * 0.75;
    const cam = { k, x: (nat.w * k - avail.w) / 2 + (rnd() * 200 - 100), y: (nat.h * k - avail.h) / 2 + (rnd() * 200 - 100) };
    const px = rnd() * avail.w, py = rnd() * avail.h;
    const after = V.zoomAt(cam, k2, px, py, nat, avail);
    assert.equal(after.k, k2);
    const [u0, v0] = under(cam, px, py, nat), [u1, v1] = under(after, px, py, nat);
    near(u1, u0, 1e-6, `case ${i}: x of the point under the cursor`);
    near(v1, v0, 1e-6, `case ${i}: y of the point under the cursor`);
  }
  // the cursor at the canvas centre keeps the centre; k2 = k is the identity; the result is always inside the bounds
  const cam0 = { k: 1, x: 600, y: 400 };
  const c0 = V.cameraCentre(cam0, nat, avail), c1 = V.cameraCentre(V.zoomAt(cam0, 1.5, avail.w / 2, avail.h / 2, nat, avail), nat, avail);
  near(c1.cx, c0.cx, 1e-6, 'centre x kept'); near(c1.cy, c0.cy, 1e-6, 'centre y kept');
  assert.deepEqual(V.zoomAt(cam0, 1, 123, 45, nat, avail), cam0, 'the same k is the identity');
  for (let i = 0; i < 20; i++) {
    const n = { w: 200 + rnd() * 3000, h: 200 + rnd() * 3000 };
    const r = V.zoomAt({ k: 0.3 + rnd() * 3, x: rnd() * 9000 - 1000, y: rnd() * 9000 - 1000 }, 0.1 + rnd() * 3.9, rnd() * 800, rnd() * 600, n, avail);
    const b = V.panBounds(r.k, n, avail);
    assert.ok(r.x >= 0 && r.x <= b.maxX && r.y >= 0 && r.y <= b.maxY, `case ${i}: (${r.x}, ${r.y}) is outside the bounds (${b.maxX}, ${b.maxY})`);
  }
  // cameraCentre / cameraFromCentre: a round trip is the identity, and after a resize the same drawing point is at the new centre
  assert.deepEqual(V.cameraCentre({ k: 2, x: 100, y: 50 }, { w: 1000, h: 1000 }, avail), { k: 2, cx: 250, cy: 175 });
  const cam1 = { k: 1.25, x: 700, y: 450 };
  const back = V.cameraFromCentre(V.cameraCentre(cam1, nat, avail), nat, avail);
  near(back.x, cam1.x, 1e-9, 'round trip x'); near(back.y, cam1.y, 1e-9, 'round trip y'); assert.equal(back.k, 1.25);
  const avail2 = { w: 1200, h: 500 }, c = V.cameraCentre(cam1, nat, avail);
  const moved = V.cameraCentre(V.cameraFromCentre(c, nat, avail2), nat, avail2);
  near(moved.cx, c.cx, 1e-9, 'resize keeps centre x'); near(moved.cy, c.cy, 1e-9, 'resize keeps centre y');
  // revealRect: in view, the camera is kept; off to a side, the least scroll that shows it with the padding; too big, k is lowered to
  // fit it, never below Fit
  const cam2 = { k: 1, x: 100, y: 100 };
  assert.deepEqual(V.revealRect(cam2, { x: 300, y: 300, w: 200, h: 56 }, big, avail), cam2, 'a box already in view moves nothing');
  assert.deepEqual(V.revealRect(cam2, { x: 1200, y: 300, w: 200, h: 56 }, big, avail), { k: 1, x: 1200 + 200 + 24 - 800, y: 100 }, 'off to the right: the least scroll, with 24px padding');
  assert.deepEqual(V.revealRect(cam2, { x: 50, y: 300, w: 200, h: 56 }, big, avail), { k: 1, x: 26, y: 100 }, 'off to the left');
  const wide = V.revealRect(cam2, { x: 100, y: 100, w: 1500, h: 300 }, big, avail);
  assert.ok(wide.k < 1 && wide.k >= V.fitScale(big.w, big.h, avail.w, avail.h), `a box wider than the canvas lowers k (${wide.k}), not below Fit`);
  const bw = V.panBounds(wide.k, big, avail), left = 100 * wide.k + bw.offX - wide.x, right = 1600 * wide.k + bw.offX - wide.x;
  assert.ok(left >= -1e-6 && right <= avail.w + 1e-6, `the lowered box is in view: ${left}..${right}`);
  const all = V.revealRect(cam2, { x: 0, y: 0, w: 2000, h: 1000 }, big, avail);
  near(all.k, V.fitScale(big.w, big.h, avail.w, avail.h), 1e-9, 'the whole drawing with padding lowers k only to Fit');
});

test('v92 canvasHeight hugs a small drawing (at least 240px), caps a tall one at the viewport height less 140px (at least 320px), and at 60% of the height on a phone', () => {
  assert.equal(typeof V.canvasHeight, 'function', 'the viewer exports canvasHeight');
  assert.equal(V.canvasHeight(294, 1, 800, 1280), 294, 'a small drawing: its own height');
  assert.equal(V.canvasHeight(294, 1, 1440, 2560), 294, 'the same at a wide screen');
  assert.equal(V.canvasHeight(100, 1, 800, 1280), 240, 'at least 240px');
  assert.equal(V.canvasHeight(293.2, 1, 800, 1280), 294, 'rounded up to a whole px');
  assert.equal(V.canvasHeight(1000, 0.5, 800, 1280), 500, 'the opening scale applies');
  assert.equal(V.canvasHeight(5000, 1, 800, 1280), 660, 'a tall drawing: the viewport height less 140px');
  assert.equal(V.canvasHeight(5000, 1, 1440, 2560), 1300);
  assert.equal(V.canvasHeight(5000, 1, 400, 1280), 320, 'the desktop cap is at least 320px');
  assert.equal(V.canvasHeight(5000, 1, 800, 400), 480, 'a phone: 60% of the viewport height');
  assert.equal(V.canvasHeight(100, 1, 300, 400), 180, 'a phone with a short viewport: the floor is the cap when the cap is below 240');
  for (const [n, vh, vw] of [[10, 800, 1280], [9000, 800, 1280], [9000, 700, 500], [300, 1440, 2560]]) {
    const cap = vw < 640 ? 0.6 * vh : Math.max(320, vh - 140);
    assert.ok(V.canvasHeight(n, 1, vh, vw) <= cap, `${n} at ${vw}x${vh}: never above the cap ${cap}`);
  }
});

// a view of four components in one zone: small enough that a panel at 1280 or 2560 would magnify it
const smallModel = () => {
  const m = JSON.parse(JSON.stringify(model));
  const zone = 'zb-web', ids = m.nodes.filter((n) => n.zone === zone).slice(0, 4).map((n) => n.id);
  m.views = [{ id: 'small-view', title: 'Small view', zones: [zone], nodes: ids }, ...m.views];
  return m;
};
// one figure's camera as the DOM shows it: the drawn scale, a node box, the readout and the pressed buttons, the canvas box
const SCENARIO_CAMERA = `
      var sc = svg.parentNode, row = document.querySelector('#architecture .fig-scale');
      function btn(sel){ return row.querySelector(sel); }
      function cam(label){
        var vb = svg.viewBox.baseVal, s = svg.getBoundingClientRect(), r = sc.getBoundingClientRect();
        var node = svg.querySelector('.node'), nb = node.querySelector('.nb'), nt = node.querySelector('.nt');
        var out1 = row.querySelector('output'), fit = btn('[data-scale="fit"]'), full = btn('[data-scale="full"]');
        out[label] = { vw: innerWidth, vh: innerHeight, mode: svg.dataset.scaleMode, natW: vb.width, natH: vb.height,
          k: s.width / vb.width, kh: s.height / vb.height, nbw: nb.getBoundingClientRect().width, nbAttr: Number(nb.getAttribute('width')),
          font: parseFloat(getComputedStyle(nt).fontSize), readout: out1 ? out1.textContent : null,
          fitPressed: fit && fit.getAttribute('aria-pressed'), fullPressed: full && full.getAttribute('aria-pressed'),
          scaleBtns: row.querySelectorAll('[data-scale]').length, zoomBtns: row.querySelectorAll('[data-zoom]').length,
          cw: sc.clientWidth, ch: sc.clientHeight, sw: sc.scrollWidth, sh: sc.scrollHeight, canvasH: r.height, inset: parseFloat(getComputedStyle(sc).paddingTop) || 0,
          box: { l: s.left - r.left, r: s.right - r.left, t: s.top - r.top, b: s.bottom - r.top } };
      }
      function press(sel){ var b = btn(sel); if (b) b.click(); }
      cam('load');
      press('[data-scale="fit"]'); cam('fit');
      press('[data-scale="full"]'); cam('full');
      press('[data-zoom="in"]'); cam('in');
      press('[data-zoom="out"]'); cam('out');`;
const SIZE_WINDOWS = ['1280,800', '2560,1440'];

test('v93 a real browser at 1280 and 2560: a small view opens at 100% with each node box its layout width in CSS px, Fit never exceeds 100%, 100% is 100%, - and + step the zoom with a readout and the pressed buttons follow k', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = smallModel();
  const html = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const byWidth = {};
  for (const win of SIZE_WINDOWS) {
    const res = probeInBrowser(html, chrome, SCENARIO_CAMERA, win), at = `at ${win}`;
    byWidth[win] = res;
    const { load, fit, full, in: zin, out } = res;
    assert.equal(load.vw, Number(win.split(',')[0]), `${at}: the window is as wide as asked`);
    assert.ok(load.natW < load.cw, `${at}: the small view (${load.natW} units) is narrower than its canvas (${load.cw}px)`);
    assert.equal(load.scaleBtns, 2, `${at}: the control row has the Fit and 100% buttons ([data-scale])`);
    assert.equal(load.zoomBtns, 2, `${at}: the control row has the - and + buttons ([data-zoom])`);
    // the regression for BUG-70: one layout unit is one CSS px, the box is not stretched to the panel
    near(load.nbw, load.nbAttr, 0.5, `${at}: on open the node box is drawn at its layout width`);
    near(load.k, 1, 0.001, `${at}: on open the drawn scale`);
    near(load.kh, 1, 0.001, `${at}: on open the drawn scale on the vertical axis`);
    near(load.font * load.k, 12.5, 0.2, `${at}: the node title in drawn px`);
    assert.equal(load.readout, '100%', `${at}: the readout on open`);
    // Fit is capped at 100%: the whole drawing, never enlarged
    assert.ok(fit.k <= 1.001, `${at}: Fit draws the small view at ${fit.k}`);
    near(fit.nbw, fit.nbAttr, 0.5, `${at}: after Fit the node box`);
    assert.equal(fit.readout, '100%', `${at}: the readout after Fit`);
    assert.equal(fit.mode, 'fit');
    assert.deepEqual([fit.fitPressed, fit.fullPressed], ['true', 'true'], `${at}: Fit and 100% are the same scale for a small drawing, both read as pressed`);
    near(full.k, 1, 0.001, `${at}: 100% is 100%`);
    assert.equal(full.mode, 'full');
    assert.equal(full.readout, '100%');
    // + and - walk the stop ladder about the current scale; a free zoom presses neither button
    near(zin.k, V.zoomStep(1, 1), 0.001, `${at}: + steps up`);
    assert.equal(zin.readout, '110%');
    assert.deepEqual([zin.fitPressed, zin.fullPressed], ['false', 'false'], `${at}: after + neither Fit nor 100% is pressed`);
    near(out.k, 1, 0.001, `${at}: - steps back`);
    assert.equal(out.readout, '100%');
    // the canvas hugs a small drawing: its height is the drawing's, by the canvasHeight rule
    // (BF9.18: plus the band the zoom row floats over, which is outside the drawing)
    near(load.canvasH, V.canvasHeight(load.natH, 1, load.vh, load.vw, load.inset), 2, `${at}: the canvas height`);
  }
  const [a, b] = SIZE_WINDOWS.map((w) => byWidth[w].load);
  near(a.nbw, b.nbw, 0.5, 'a node box is the same pixel size at 1280 and at 2560');
  near(a.canvasH, b.canvasH, 1, 'the small view\'s canvas is the same height at 1280 and at 2560');
});

test('v94 a real browser at 1280x800 and 2560x1440: the 30-node map opens at min(1, fit-to-width) with the floor, Fit shows the whole drawing on both axes, 100% is 100%, and the canvas height is viewport-relative', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  for (const win of SIZE_WINDOWS) {
    const { load, fit, full } = probeInBrowser(clean, chrome, SCENARIO_CAMERA, win), at = `at ${win}`;
    // opens by the opening rule, never enlarged
    near(load.k, V.figureScale(load.natW, load.cw).scale, 0.005, `${at}: the opening scale`);
    assert.ok(load.k <= 1.001 && load.nbw <= load.nbAttr + 0.5, `${at}: opened magnified (${load.k})`);
    // the canvas: viewport-relative, held between 240px (or the cap) and the viewport height less 140px. That is the height the
    // drawing is shown in (clientHeight): a horizontal scrollbar, where the platform draws one, is added below it, not taken from it
    const cap = Math.max(320, load.vh - 140);
    assert.ok(load.ch <= cap + 1, `${at}: the canvas shows the drawing in ${load.ch}px, above the cap ${cap}`);
    // (BF9.18: the canvas holds the band the zoom row floats over, outside the drawing: the drawing area is the rest)
    near(load.ch, V.canvasHeight(load.natH, load.k, load.vh, load.vw, load.inset), 2, `${at}: the canvas height`);
    assert.ok(load.inset > 0, `${at}: the canvas reserves a band for the zoom row`);
    assert.ok(load.canvasH <= load.ch + 24, `${at}: the canvas box (${load.canvasH}px) is more than a scrollbar taller than its drawing area (${load.ch}px)`);
    // Fit: the whole drawing inside the canvas on both axes, capped at 1
    near(fit.k, V.fitScale(fit.natW, fit.natH, fit.cw, fit.ch - fit.inset), 0.005, `${at}: the Fit scale`);
    assert.ok(fit.k <= 1.001, `${at}: Fit enlarged the drawing (${fit.k})`);
    assert.ok(fit.sw <= fit.cw + 1 && fit.sh <= fit.ch + 1, `${at}: after Fit the canvas still scrolls (${fit.sw}x${fit.sh} in ${fit.cw}x${fit.ch})`);
    assert.ok(fit.box.l >= -1 && fit.box.t >= -1 && fit.box.r <= fit.cw + 1 && fit.box.b <= fit.ch + 1, `${at}: after Fit the drawing is outside its canvas ${JSON.stringify(fit.box)}`);
    assert.equal(fit.fitPressed, 'true');
    assert.equal(fit.readout, Math.round(fit.k * 100) + '%', `${at}: the readout after Fit`);
    assert.equal(fit.ch, load.ch, `${at}: the canvas's drawing area is held while zooming`);
    // 100%: the true size, the node box its layout width
    near(full.k, 1, 0.001, `${at}: 100% is 100%`);
    near(full.nbw, full.nbAttr, 0.5, `${at}: at 100% the node box`);
    assert.equal(full.fullPressed, 'true');
    assert.equal(full.readout, '100%');
  }
});

// BF9.1 touches viewer.css (the canvas, the control row): the state parity of every control the sheet gives a hover rule is measured
// again with the v27 probe at the two standard windows, the new - and + buttons included; .ent, .node and .grp in the focus state too
test('v95 a real browser at 1280x800 and 2560x1440: every control with a hover rule, the zoom buttons and the group box included, changes its own box in the hover state; .ent, .node and .grp in the focus state too', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const focusOwed = ['.ent:not(.sel)', '.node:not(.sel)', '.grp[aria-expanded="false"]'];
  for (const win of SIZE_WINDOWS) {
    const probe = (page, controls) => {
      const p = page.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
      const probed = probeInBrowser(p, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, win);
      assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
      return probed.parity;
    };
    const res = { ...probe(internal, [...PARITY_CONTROLS, PARITY_ANCHORS, { sel: '.btn[data-zoom="in"]' }, { sel: '.btn[data-zoom="out"]' }]), ...probe(grouped, [{ sel: '.grp[aria-expanded="false"]' }, { sel: '.btn.allrel' }]) };
    for (const [sel, r] of Object.entries(res)) {
      assert.ok(r.found, `at ${win}: ${sel}: the page has no such control to measure`);
      assert.ok(r.hover.restored, `at ${win}: ${sel}: the probe left the control in a different state than it found it`);
      assert.ok(r.hover.n > 0, `at ${win}: ${sel} (${r.picked}) shows no change of its own box in the hover state: ${JSON.stringify(r.hover.sample)}`);
      if (focusOwed.includes(sel)) assert.ok(r.focusable && r.focus.n > 0, `at ${win}: ${sel} shows no change of its own box in the focus state`);
    }
  }
});

// BF9.2 (BUG-71): zoom and pan input on the canvas, driven with TRUSTED input (tests/helpers/cdp.mjs) so that what the browser
// does by itself - scroll the page on a plain wheel, zoom the page on Ctrl+wheel, move focus on Tab, click after a drag - is real.
// The canvas is the scroll container around the drawing (the svg's parent); k is the svg's drawn width over its viewBox width.
const CAM_HELPERS = `(function(){
  var svg = document.getElementById('arch'), sc = svg.parentNode, row = document.querySelector('#architecture .fig-scale');
  function rect(el){ var r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2 }; }
  // what the canvas and its frame paint at their edges: shadows and gradients of the box and its ::before / ::after
  function paint(){
    var res = [];
    [sc, sc.parentNode].forEach(function(el){ [null, '::before', '::after'].forEach(function(p){
      var cs = getComputedStyle(el, p);
      res.push(p && (cs.content === 'none' || cs.display === 'none') ? '-' : [cs.boxShadow, cs.backgroundImage, cs.opacity].join('|'));
    }); });
    return res.join(';');
  }
  function shown(el){ var cs = getComputedStyle(el); return !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.5; }
  window.__cam = function(){
    var vb = svg.viewBox.baseVal, s = svg.getBoundingClientRect(), out1 = row.querySelector('output'), hint = row.querySelector('.fig-hint');
    var a = document.activeElement;
    return { k: s.width / vb.width, natW: vb.width, natH: vb.height, readout: out1 ? out1.textContent : null,
      sl: sc.scrollLeft, st: sc.scrollTop, cw: sc.clientWidth, ch: sc.clientHeight, sw: sc.scrollWidth, sh: sc.scrollHeight,
      cls: sc.getAttribute('class') || '', cursor: getComputedStyle(sc).cursor, scrollBehavior: getComputedStyle(sc).scrollBehavior,
      edges: ['l', 'r', 't', 'b'].filter(function(e){ return sc.classList.contains('edge-' + e); }).join(''), paint: paint(),
      scrollY: window.scrollY, vv: window.visualViewport ? visualViewport.scale : 1,
      selected: Array.prototype.map.call(document.querySelectorAll('#arch .node.sel'), function(x){ return x.dataset.id; }),
      active: a === sc ? 'canvas' : (sc.contains(a) ? 'inside' : 'outside'),
      tabindex: sc.getAttribute('tabindex'), role: sc.getAttribute('role'), label: sc.getAttribute('aria-label') || '', svgTabindex: svg.getAttribute('tabindex'),
      hint: hint ? { text: hint.textContent, shown: shown(hint), transition: getComputedStyle(hint).transitionDuration } : null };
  };
  // the node whose box centre is nearest the canvas centre and well inside the visible canvas (another than avoid)
  window.__node = function(avoid){
    var c = rect(sc), best = null, mx = c.l + sc.clientLeft + sc.clientWidth / 2, my = c.t + sc.clientTop + sc.clientHeight / 2;
    Array.prototype.forEach.call(svg.querySelectorAll('.node'), function(n){
      if (n.dataset.id === avoid) return;
      var r = rect(n.querySelector('.nb'));
      if (r.cx < c.l + 30 || r.cx > c.l + sc.clientWidth - 30 || r.cy < c.t + 30 || r.cy > c.t + sc.clientHeight - 30) return;
      var d = Math.hypot(r.cx - mx, r.cy - my);
      if (!best || d < best.d) best = { id: n.dataset.id, x: r.cx, y: r.cy, d: d };
    });
    return best;
  };
  window.__nodeAt = function(id){ var r = rect(svg.querySelector('.node[data-id="' + id + '"] .nb')); return { x: r.cx, y: r.cy }; };
  window.__canvasCentre = function(){ var c = rect(sc); return { x: c.l + sc.clientWidth / 2, y: c.t + sc.clientHeight / 2 }; };
  // the canvas near the top of the window, the page left with room to scroll below
  window.__toCanvas = function(top){ window.scrollTo({ top: window.scrollY + rect(sc).t - top, behavior: 'instant' }); return window.scrollY; };
  window.__scrollCanvas = function(x, y){ sc.scrollLeft = x; sc.scrollTop = y; sc.dispatchEvent(new Event('scroll')); return [sc.scrollLeft, sc.scrollTop]; };
  window.__focusCanvas = function(){ sc.focus({ preventScroll: true }); return document.activeElement === sc; };
  window.__focusFirstInside = function(){ var f = svg.querySelector('[tabindex="0"]'); if (f) f.focus({ preventScroll: true }); return !!f; };
  // a plain wheel the page can see: is it default-prevented, and does it change k
  window.__syntheticWheel = function(x, y, ctrl){ return sc.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, clientX: x, clientY: y, ctrlKey: !!ctrl, bubbles: true, cancelable: true })); };
  window.__syntheticKey = function(key, ctrl){ return sc.dispatchEvent(new KeyboardEvent('keydown', { key: key, ctrlKey: !!ctrl, bubbles: true, cancelable: true })); };
  return true;
})()`;
// the page in a temp file, opened over the DevTools pipe; the browser and the file are removed when done
async function withTrustedPage(html, chrome, opts, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'archmap-trusted-'));
  const file = join(dir, 'page.html');
  writeFileSync(file, html);
  const page = await openPage(chrome, pathToFileURL(file).href, opts);
  try {
    assert.equal(await page.eval(CAM_HELPERS), true, 'the page helpers installed');
    return await fn(page);
  } finally { await page.close(); rmSync(dir, { recursive: true, force: true }); }
}
const KEY_CODES = { '+': ['Equal', 187], '-': ['Minus', 189], '0': ['Digit0', 48], '1': ['Digit1', 49], Tab: ['Tab', 9],
  ArrowLeft: ['ArrowLeft', 37], ArrowUp: ['ArrowUp', 38], ArrowRight: ['ArrowRight', 39], ArrowDown: ['ArrowDown', 40],
  Enter: ['Enter', 13], ' ': ['Space', 32], Home: ['Home', 36], End: ['End', 35], Escape: ['Escape', 27], f: ['KeyF', 70] };
const press = (page, key, modifiers = 0) => page.key(key, { code: KEY_CODES[key][0], keyCode: KEY_CODES[key][1], modifiers });

test('v96 a real browser, trusted input: the canvas is one labelled tab stop; + - 0 1 zoom with a readout; Ctrl/Cmd+wheel zooms at the cursor and the page does not scroll; a drag pans by the pointer delta, shows grab/grabbing and selects nothing, a still click selects; an overflowing canvas shows edge shadows', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  await withTrustedPage(clean, chrome, { width: 1280, height: 800 }, async (page) => {
    const cam = () => page.eval('__cam()');
    const readoutOf = (s) => Math.round(s.k * 100) + '%';
    await page.eval('__toCanvas(60)');
    // one labelled tab stop: the canvas is focusable once, labelled, and the boxes inside follow it in the tab order
    const s0 = await cam();
    // BF9.11: the figure is ONE tab stop, its roving box (v112); the canvas is labelled and focusable (-1) by a click or Escape
    assert.equal(s0.tabindex, '-1', 'the canvas is focusable by script and click, not a tab stop (the roving box is)');
    assert.equal(s0.role, 'group', 'the canvas is a group');
    assert.match(s0.label, /zoom/i, `the canvas label names the figure and its zoom keys: "${s0.label}"`);
    assert.equal(s0.svgTabindex, null, 'the drawing itself is not a second tab stop');
    assert.equal(s0.scrollBehavior, 'auto', 'the canvas scrolls instantly (no smooth scroll inherited from the page)');
    assert.ok(await page.eval('__focusFirstInside()'), 'a box inside the drawing is focusable');
    await press(page, 'Tab', MOD.shift);
    assert.equal((await cam()).active, 'outside', 'Shift+Tab from the roving box leaves the figure: one stop, not several');
    await press(page, 'Tab');
    assert.equal((await cam()).active, 'inside', 'Tab comes back to the roving box inside it');
    await press(page, 'Tab');
    assert.equal((await cam()).active, 'outside', 'and the next Tab leaves the figure');
    await page.eval('__toCanvas(60)');
    // keys on the focused canvas: 0 is 100%, + and - step the ladder, 1 is Fit; the readout follows k
    assert.ok(await page.eval('__focusCanvas()'));
    const steps = [['0', 1], ['+', 1.1], ['-', 1], ['-', 0.9]];
    for (const [key, k] of steps) {
      await press(page, key);
      const s = await cam();
      near(s.k, k, 0.002, `after key ${key}`);
      assert.equal(s.readout, readoutOf(s), `after key ${key}: the readout shows the zoom`);
    }
    await press(page, '1');
    const fit = await cam();
    near(fit.k, V.fitScale(fit.natW, fit.natH, fit.cw, fit.ch), 0.005, 'key 1 is Fit');
    assert.equal(fit.readout, readoutOf(fit));
    assert.ok(fit.sw <= fit.cw + 1 && fit.sh <= fit.ch + 1, 'after Fit nothing overflows');
    assert.equal(fit.edges, '', 'a canvas that does not overflow shows no edge shadow');
    assert.notEqual(fit.cursor, 'grab', 'nothing to pan: no grab cursor');
    // Ctrl held: the keys are the browser's, not the canvas's
    assert.equal(await page.eval(`__syntheticKey('0', true)`), true, 'Ctrl+0 is not default-prevented');
    await press(page, '0', MOD.ctrl);
    near((await cam()).k, fit.k, 0.001, 'Ctrl+0 leaves the drawing zoom alone');
    // zoom in until the drawing overflows the canvas on both axes
    for (const key of ['0', '+', '+', '+']) await press(page, key);
    const big = await cam();
    near(big.k, 1.5, 0.002, '0 then + + + is 150%');
    assert.ok(big.sw > big.cw + 200 && big.sh > big.ch + 200, `at 150% the drawing overflows the canvas on both axes (${big.sw}x${big.sh} in ${big.cw}x${big.ch})`);
    assert.equal(big.cursor, 'grab', 'an overflowing canvas offers a grab cursor');
    // edge shadows: at the top-left only the right and bottom edges have more drawing behind them
    await page.eval('__scrollCanvas(0, 0)'); await page.frames(3);
    const tl = await cam();
    assert.equal(tl.edges, 'rb', 'scrolled to the top-left: shadows on the right and bottom edges');
    assert.notEqual(tl.paint, fit.paint, 'the edge shadow is painted: the canvas or its frame draws something it does not when nothing overflows');
    // Ctrl+wheel over a node: zooms about the cursor (the node stays under it), the page neither scrolls nor zooms
    await page.eval('__scrollCanvas((__cam().sw - __cam().cw) / 2, (__cam().sh - __cam().ch) / 2)'); await page.frames(3);
    for (const [mod, name] of [[MOD.ctrl, 'Ctrl'], [MOD.meta, 'Cmd']]) {
      const before = await cam(), n = await page.eval('__node()');
      assert.ok(n, `${name}: a node is in view`);
      await page.mouse('mouseMoved', n.x, n.y);
      await page.mouse('mouseWheel', n.x, n.y, { deltaY: -40, modifiers: mod });
      await page.frames(3);
      const after = await cam(), at = await page.eval(`__nodeAt(${JSON.stringify(n.id)})`);
      near(after.k / before.k, 2 ** 0.4, 0.02 * 2 ** 0.4, `${name}+wheel -40 multiplies k by 2^0.4`);
      assert.ok(Math.hypot(at.x - n.x, at.y - n.y) < 1.5, `${name}+wheel: the node under the cursor moved (${at.x - n.x}, ${at.y - n.y})`);
      assert.equal(after.scrollY, before.scrollY, `${name}+wheel: the page did not scroll`);
      assert.equal(after.vv, 1, `${name}+wheel: the page did not zoom`);
      assert.equal(after.readout, readoutOf(after), `${name}+wheel: the readout shows the zoom`);
    }
    // a plain wheel is never ours: not default-prevented, k unchanged
    const c = await page.eval('__canvasCentre()'), k0 = (await cam()).k;
    assert.equal(await page.eval(`__syntheticWheel(${c.x}, ${c.y}, false)`), true, 'a plain wheel is not default-prevented');
    near((await cam()).k, k0, 1e-9, 'a plain wheel does not zoom');
    // drag to pan: press on a node, move (-60, -30) in six steps, release (from the zoomed middle of the drawing: room on every side)
    const d0 = await cam(), p = await page.eval('__node()');
    assert.ok(p, 'a node is in view');
    assert.ok(d0.sl > 1 && d0.st > 1 && d0.sl + 60 < d0.sw - d0.cw && d0.st + 30 < d0.sh - d0.ch, `the canvas has room to pan from (${d0.sl}, ${d0.st})`);
    assert.ok(!d0.selected.includes(p.id), 'the node the drag starts on is not selected yet');
    await page.mouse('mouseMoved', p.x, p.y);
    await page.mouse('mousePressed', p.x, p.y);
    let mid;
    for (let i = 1; i <= 6; i++) {
      await page.mouse('mouseMoved', p.x - 10 * i, p.y - 5 * i, { buttons: 1 });
      if (i === 3) mid = await cam();
    }
    await page.mouse('mouseReleased', p.x - 60, p.y - 30);
    await page.frames(3);
    const d1 = await cam();
    near(d1.sl - d0.sl, 60, 1, 'the drag panned right by the pointer delta');
    near(d1.st - d0.st, 30, 1, 'the drag panned down by the pointer delta');
    assert.match(mid.cls, /\bpanning\b/, 'while dragging the canvas is marked as panning');
    assert.equal(mid.cursor, 'grabbing', 'while dragging the cursor is grabbing');
    assert.doesNotMatch(d1.cls, /\bpanning\b/, 'after the drag the panning mark is gone');
    assert.equal(d1.cursor, 'grab', 'after the drag the cursor is grab again');
    assert.deepEqual(d1.selected, d0.selected, 'the click that ends a drag selects nothing');
    assert.equal(d1.edges, 'lrtb', 'scrolled into the middle: shadows on all four edges');
    near(d1.k, d0.k, 1e-9, 'a drag does not zoom');
    // a still click on another node selects it
    const q = await page.eval(`__node(${JSON.stringify(p.id)})`);
    await page.mouse('mouseMoved', q.x, q.y);
    await page.mouse('mousePressed', q.x, q.y);
    await page.mouse('mouseReleased', q.x, q.y);
    await page.frames(2);
    assert.deepEqual((await cam()).selected, [q.id], 'a still click selects the node it was made on');
  });
});

test('v97 a real browser, trusted input, reduced motion: a plain wheel over a canvas with nothing to scroll scrolls the page and shows the "Ctrl/⌘ + scroll to zoom" hint without animation; four Ctrl+wheel steps zoom the drawing, not the page', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = smallModel();
  const html = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  await withTrustedPage(html, chrome, { width: 1280, height: 800, media: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, async (page) => {
    const cam = () => page.eval('__cam()');
    await page.eval('__toCanvas(100)');
    const s0 = await cam();
    assert.ok(s0.sw <= s0.cw + 1 && s0.sh <= s0.ch + 1, 'the small view does not overflow its canvas');
    assert.equal(s0.edges, '', 'no edge shadow');
    assert.notEqual(s0.cursor, 'grab', 'no grab cursor with nothing to pan');
    assert.ok(s0.hint, 'the control row carries the zoom hint (.fig-hint)');
    assert.match(s0.hint.text, /(Ctrl|⌘) \+ scroll to zoom/, `the hint wording: "${s0.hint.text}"`);
    assert.equal(s0.hint.shown, false, 'the hint is quiet until a plain wheel over the canvas');
    const c = await page.eval('__canvasCentre()');
    await page.mouse('mouseMoved', c.x, c.y);
    await page.mouse('mouseWheel', c.x, c.y, { deltaY: 120 });
    await page.frames(4);
    const s1 = await cam();
    near(s1.scrollY - s0.scrollY, 120, 2, 'a plain wheel over the canvas scrolls the page');
    near(s1.k, s0.k, 1e-9, 'a plain wheel does not zoom');
    assert.equal(s1.hint.shown, true, 'a plain wheel over the canvas shows the hint');
    assert.equal(s1.hint.transition.split(',').every((d) => parseFloat(d) === 0), true, `with reduced motion the hint does not animate (${s1.hint.transition})`);
    assert.equal(s1.scrollBehavior, 'auto');
    // Ctrl+wheel: four steps of -40 are 2^1.6 = 3.03x; the page neither scrolls nor zooms
    const c2 = await page.eval('__canvasCentre()');
    await page.mouse('mouseMoved', c2.x, c2.y);
    for (let i = 0; i < 4; i++) await page.mouse('mouseWheel', c2.x, c2.y, { deltaY: -40, modifiers: MOD.ctrl });
    await page.frames(3);
    const s2 = await cam();
    near(s2.k / s1.k, 2 ** 1.6, 0.03, 'four Ctrl+wheel steps of -40');
    assert.equal(s2.scrollY, s1.scrollY, 'Ctrl+wheel does not scroll the page');
    assert.equal(s2.vv, 1, 'Ctrl+wheel does not zoom the page');
    assert.equal(s2.readout, Math.round(s2.k * 100) + '%');
  });
});

// BF9.2 touches viewer.css (the canvas, its focus ring, grab cursors, edge shadows and the hint): the state parity of every control
// the sheet gives a hover rule is measured again with the v27 probe at the two standard windows; .ent, .node and .grp in the focus
// state too, and the canvas, now a tab stop, shows a focus state on its own box
test('v98 a real browser at 1280x800 and 2560x1440: every control with a hover rule changes its own box in the hover state (#qres li, .btn, .ent, .evchip, .fld, .grp, .ilink, .lnk, .node, .opb, .tab, a, nav.sections .navtab); .ent, .node, .grp and the canvas in the focus state', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const focusOwed = ['.ent:not(.sel)', '.node:not(.sel)', '.grp[aria-expanded="false"]', '.fig-scroll'];
  const hoverOwed = [...PARITY_CONTROLS.map((c) => c.sel), 'a', '.grp[aria-expanded="false"]'];
  for (const win of SIZE_WINDOWS) {
    const probe = (page, controls) => {
      const p = page.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
      const probed = probeInBrowser(p, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, win);
      assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
      return probed.parity;
    };
    const res = { ...probe(internal, [...PARITY_CONTROLS, PARITY_ANCHORS, { sel: '.fig-scroll' }]), ...probe(grouped, [{ sel: '.grp[aria-expanded="false"]' }]) };
    for (const sel of [...hoverOwed, ...focusOwed]) {
      const r = res[sel];
      assert.ok(r && r.found, `at ${win}: ${sel}: the page has no such control to measure`);
      assert.ok(r.hover.restored, `at ${win}: ${sel}: the probe left the control in a different state than it found it`);
      if (hoverOwed.includes(sel)) assert.ok(r.hover.n > 0, `at ${win}: ${sel} (${r.picked}) shows no change of its own box in the hover state: ${JSON.stringify(r.hover.sample)}`);
      if (focusOwed.includes(sel)) assert.ok(r.focusable && r.focus.n > 0, `at ${win}: ${sel} (${r.picked}) shows no change of its own box in the focus state`);
    }
  }
});

// BF9.3 (BUG-72): what the viewer selects or steps to is brought into the visible part of a zoomed, scrolled canvas, and each
// view keeps its own camera. The helpers work on any figure by its svg id; the canvas is the svg's parent, its port the client
// box in window coordinates. k is the drawn width over the viewBox width; (cx, cy) the drawing point at the canvas centre.
const VIEW_HELPERS = `(function(){
  function svgOf(id){ return document.getElementById(id); }
  function scOf(id){ return svgOf(id).parentNode; }
  function box(el){ var r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; }
  function port(id){ var c = scOf(id), r = c.getBoundingClientRect(), l = r.left + c.clientLeft, t = r.top + c.clientTop; return { l: l, t: t, r: l + c.clientWidth, b: t + c.clientHeight }; }
  function inside(b, p){ return b.l >= p.l - 1 && b.t >= p.t - 1 && b.r <= p.r + 1 && b.b <= p.b + 1; }
  function outside(b, p){ return b.r <= p.l || b.l >= p.r || b.b <= p.t || b.t >= p.b; }
  function keyOf(el){ var o = el.closest('[data-id],[data-group]'); return o ? (o.getAttribute('data-id') || o.getAttribute('data-group')) : null; }
  window.__fig = function(id){
    var svg = svgOf(id), c = scOf(id), vb = svg.viewBox.baseVal, s = svg.getBoundingClientRect(), p = port(id), k = s.width / vb.width;
    return { k: k, natW: vb.width, natH: vb.height, sl: c.scrollLeft, st: c.scrollTop, cw: c.clientWidth, ch: c.clientHeight, inset: svg.__inset || 0, sw: c.scrollWidth, sh: c.scrollHeight,
      cx: (p.l + c.clientWidth / 2 - s.left) / k, cy: (p.t + c.clientHeight / 2 - s.top) / k, mode: svg.dataset.scaleMode || '' };
  };
  // the figure's own control row: 100%, then n steps of +
  window.__zoomTo = function(id, n){
    var row = svgOf(id).closest('section').querySelector('.fig-scale');
    row.querySelector('[data-scale="full"]').click();
    for (var i = 0; i < n; i++) row.querySelector('[data-zoom="in"]').click();
    return __fig(id).k;
  };
  window.__scrollTo = function(id, x, y){ var c = scOf(id); c.scrollLeft = x; c.scrollTop = y; c.dispatchEvent(new Event('scroll')); return [c.scrollLeft, c.scrollTop]; };
  window.__scrollMid = function(id){ var c = scOf(id); return __scrollTo(id, (c.scrollWidth - c.clientWidth) / 2, (c.scrollHeight - c.clientHeight) / 2); };
  // the boxes sel matches in the figure, each with whether it is wholly inside the visible canvas
  window.__boxes = function(id, sel){
    var p = port(id);
    return Array.prototype.map.call(svgOf(id).querySelectorAll(sel), function(el){ var b = box(el); return { id: keyOf(el), box: b, inside: inside(b, p), outside: outside(b, p) }; });
  };
  // the elements (sel, keyed by attr) wholly outside the visible canvas, farthest from its top-left first
  window.__farOut = function(id, sel, attr){
    var p = port(id);
    return Array.prototype.map.call(svgOf(id).querySelectorAll(sel), function(el){ return { id: el.getAttribute(attr), b: box(el) }; })
      .filter(function(x){ return outside(x.b, p); })
      .sort(function(a, b){ return (b.b.l + b.b.t) - (a.b.l + a.b.t) || (a.id < b.id ? -1 : 1); })
      .map(function(x){ return x.id; });
  };
  window.__search = function(title){
    var q = document.getElementById('q'); q.focus(); q.value = title; q.dispatchEvent(new Event('input', { bubbles: true }));
    var li = Array.prototype.filter.call(document.querySelectorAll('#qres li'), function(l){
      var rk = l.querySelector('.rk'), rt = l.querySelector('.rt'); return rk && rt && rk.textContent === 'Component' && rt.textContent === title; })[0];
    if (!li) return false;
    // a result is picked on mousedown (before the field's blur closes the list)
    li.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); return true;
  };
  window.__findPath = function(a, b){
    var f = document.getElementById('pf-from'), t = document.getElementById('pf-to');
    f.value = a; f.dispatchEvent(new Event('change', { bubbles: true }));
    t.value = b; t.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('pf-go').click();
    return document.getElementById('pf-out').textContent;
  };
  window.__nav = function(tab){ document.querySelector('#navlist [data-tab="' + tab + '"]').click(); return true; };
  window.__view = function(v){ document.querySelector('#arch-tabs .tab[data-view="' + v + '"]').click(); return true; };
  window.__views = function(){ return Array.prototype.map.call(document.querySelectorAll('#arch-tabs .tab[data-view]'), function(b){ return b.dataset.view; }); };
  return true;
})()`;
async function withViewPage(html, chrome, opts, fn) {
  return withTrustedPage(html, chrome, opts, async (page) => {
    assert.equal(await page.eval(VIEW_HELPERS), true, 'the view helpers installed');
    return fn(page);
  });
}
const allInside = (boxes, what) => {
  assert.ok(boxes.length > 0, `${what}: nothing to measure`);
  for (const b of boxes) assert.ok(b.inside, `${what}: ${b.id} is not inside the visible canvas: ${JSON.stringify(b.box)}`);
};

// BUG-128-ng0: the viewer fits the drawing into the available canvas: clientHeight less the zoom-row inset (svg.__inset, read from the viewer)
const fitAvail = (s) => V.fitScale(s.natW, s.natH, s.cw, s.ch - s.inset);

test('v99 a real browser: after zooming in and scrolling away, a search hit, a path-finder result, an opened group and the current sequence step are brought into the visible canvas, keeping the zoom when they fit', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const titleOf = new Map(model.nodes.map((n) => [n.id, n.title]));
  await withViewPage(clean, chrome, { width: 1280, height: 800 }, async (page) => {
    const fig = (id) => page.eval(`__fig(${JSON.stringify(id)})`);
    // search hit: zoomed to 300% and scrolled to the top-left, a component far outside the canvas is searched for and picked
    near(await page.eval(`__zoomTo('arch', 5)`), 3, 0.005, 'the graph is zoomed to 300%');
    await page.eval(`__scrollTo('arch', 0, 0)`); await page.frames(3);
    const far = await page.eval(`__farOut('arch', '.node', 'data-id')`);
    assert.ok(far.length > 0, 'at 300% scrolled to the top-left some component is outside the canvas');
    const hit = far[0];
    assert.ok(await page.eval(`__search(${JSON.stringify(titleOf.get(hit))})`), `the search lists the component ${hit}`);
    await page.frames(3);
    const s1 = await fig('arch');
    assert.deepEqual((await page.eval(`__boxes('arch', '.node.sel')`)).map((b) => b.id), [hit], 'the search hit is selected');
    allInside(await page.eval(`__boxes('arch', '.node.sel .nb')`), 'search hit');
    near(s1.k, 3, 0.005, 'a search hit that fits the canvas keeps the zoom');
    // path finder: two linked components both outside the canvas; the pinned path is brought into view
    await page.eval(`__scrollTo('arch', 0, 0)`); await page.frames(3);
    const out = new Set(await page.eval(`__farOut('arch', '.node', 'data-id')`));
    const pair = model.edges.map((e) => [e.from, e.to]).find(([a, b]) => a !== b && a !== hit && b !== hit && out.has(a) && out.has(b));
    assert.ok(pair, 'two linked components are both outside the canvas');
    await page.eval(`__findPath(${JSON.stringify(pair[0])}, ${JSON.stringify(pair[1])})`);
    await page.frames(3);
    const s2 = await fig('arch'), pins = await page.eval(`__boxes('arch', '.node.pin .nb')`);
    assert.ok(pins.length >= 2, `the path is pinned in the drawing (${pins.length} pinned boxes)`);
    allInside(pins, 'path finder');
    assert.ok(s2.k <= 3 + 0.005 && s2.k >= fitAvail(s2) - 0.005, `the path reveal keeps k between Fit and 300% (${s2.k})`);
    // the current sequence step: 300%, scrolled to the top, then stepped down the sequence
    await page.eval(`__nav('sequences')`); await page.frames(3);
    near(await page.eval(`__zoomTo('seq', 5)`), 3, 0.005, 'the sequence is zoomed to 300%');
    await page.eval(`__scrollTo('seq', 0, 0)`); await page.frames(3);
    for (let i = 0; i < 14; i++) await page.eval(`document.getElementById('seqnext').click()`);
    await page.frames(3);
    allInside(await page.eval(`__boxes('seq', '.msg.cur .pill')`), 'sequence step');
    near((await fig('seq')).k, 3, 0.005, 'stepping keeps the zoom');
  });
  // an opened group: the grouped spread map at 200%, scrolled to the top-left, a group far outside the canvas is opened
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  await withViewPage(grouped, chrome, { width: 1280, height: 800 }, async (page) => {
    near(await page.eval(`__zoomTo('arch', 4)`), 2, 0.005, 'the grouped map is zoomed to 200%');
    await page.eval(`__scrollTo('arch', 0, 0)`); await page.frames(3);
    const far = await page.eval(`__farOut('arch', '.grp[aria-expanded="false"]', 'data-group')`);
    assert.ok(far.length > 0, 'at 200% scrolled to the top-left some group is outside the canvas');
    const sel = JSON.stringify(`#arch .grp[data-group="${far[0]}"]`);
    // an svg group has no click(): a click event, as a mouse makes it
    await page.eval(`document.querySelector(${sel}).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`);
    await page.frames(3);
    const s = await page.eval(`__fig('arch')`), frame = await page.eval(`__boxes('arch', ${JSON.stringify(`.grp.open[data-group="${far[0]}"] > .gb`)})`);
    assert.equal(frame.length, 1, `the group ${far[0]} is drawn open`);
    allInside(frame, 'opened group');
    const fits = frame[0].box.w * (2 / s.k) <= s.cw - 48 && frame[0].box.h * (2 / s.k) <= s.ch - 48;
    if (fits) near(s.k, 2, 0.005, 'an opened group that fits the canvas keeps the zoom');
    else assert.ok(s.k < 2 && s.k >= fitAvail(s) - 0.005, `a group too big for the canvas lowers k, never below Fit of the available canvas (clientHeight less the zoom-row inset), whatever scrollbars the system draws (${s.k})`);
  });
});

test('v99 a real browser: the reveal zoom is bounded below by Fit of the available canvas (clientHeight less the zoom-row inset, read from the viewer), not of the full canvas', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  // a short window makes the drawing height-limited, where Fit of the full canvas and Fit of the available canvas differ
  await withViewPage(clean, chrome, { width: 1280, height: 520 }, async (page) => {
    near(await page.eval(`__zoomTo('arch', 5)`), 3, 0.005, 'the graph is zoomed to 300%');
    await page.eval(`__scrollTo('arch', 0, 0)`); await page.frames(3);
    const out = new Set(await page.eval(`__farOut('arch', '.node', 'data-id')`));
    const pair = model.edges.map((e) => [e.from, e.to]).find(([a, b]) => a !== b && out.has(a) && out.has(b));
    assert.ok(pair, 'two linked components are both outside the canvas');
    await page.eval(`__findPath(${JSON.stringify(pair[0])}, ${JSON.stringify(pair[1])})`);
    await page.frames(3);
    const s = await page.eval(`__fig('arch')`);
    assert.ok(s.inset > 0, `the viewer reserves a zoom-row inset (${s.inset}px)`);
    const full = V.fitScale(s.natW, s.natH, s.cw, s.ch), avail = fitAvail(s);
    assert.ok(avail < full - 1e-6, `height-limited: Fit of the available canvas (${avail}) is strictly below Fit of the full canvas (${full})`);
    assert.ok(s.k >= avail - 0.005 && s.k <= 3 + 0.005, `the reveal keeps k between Fit of the available canvas and 300% (${s.k})`);
  });
});

test('v99 a real browser: at a height-limited size a reveal too tall for the canvas bottoms out at Fit of the available canvas, below Fit of the full canvas', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  // a layout with one linked pair at the top and the bottom of the drawing: the pinned path is as tall as the drawing, so it fits the available
  // canvas (clientHeight less the zoom-row inset, less 24px padding each side) at no zoom above Fit. The pair, ingress-gw and webhook-routes, is
  // linked in the model; only the layout is moved (the node to the foot of the drawing), nothing the viewer reads from the model.
  const [TOP, BOTTOM] = ['ingress-gw', 'webhook-routes'];
  const tall = JSON.parse(JSON.stringify(layout));
  // the opening view is system-context; the top-level graph holds the same drawing
  for (const g of [tall.graph, tall.views['system-context']]) {
    const foot = Math.max(...Object.values(g.nodes).map((n) => n.y + n.h));
    g.nodes[BOTTOM].y = foot - g.nodes[BOTTOM].h;
  }
  const html = renderHtml({ model, layout: tall, mode: 'clean' });
  await withViewPage(html, chrome, { width: 1280, height: 420 }, async (page) => {
    near(await page.eval(`__zoomTo('arch', 5)`), 3, 0.005, 'the graph is zoomed to 300%');
    await page.eval(`__scrollTo('arch', 0, 0)`); await page.frames(3);
    await page.eval(`__findPath(${JSON.stringify(TOP)}, ${JSON.stringify(BOTTOM)})`); await page.frames(3);
    const s = await page.eval(`__fig('arch')`), pins = await page.eval(`__boxes('arch', '.node.pin .nb')`);
    const pinIds = pins.map((b) => b.id).sort();
    assert.deepEqual(pinIds, [BOTTOM, TOP].sort(), 'the path is the two pinned components');
    const full = V.fitScale(s.natW, s.natH, s.cw, s.ch), avail = fitAvail(s);
    assert.ok(s.inset > 0, `the viewer reserves a zoom-row inset (${s.inset}px)`);
    assert.ok(avail < full - 0.01, `height-limited: Fit of the available canvas (${avail}) is clearly below Fit of the full canvas (${full})`);
    // the pinned path is taller than the available canvas allows at any zoom above Fit: the zoom that would fit it (need) is below Fit
    const h = (Math.max(...pins.map((b) => b.box.b)) - Math.min(...pins.map((b) => b.box.t))) / s.k;
    const need = (s.ch - s.inset - 48) / h;
    assert.ok(need < avail - 0.001, `the zoom that fits the path (${need}) is below Fit of the available canvas (${avail}): the floor decides`);
    // the viewer's own reveal lands on the floor: Fit of the available canvas, not Fit of the full canvas
    near(s.k, avail, 0.002, `the reveal zoom (${s.k}) is Fit of the available canvas (${avail})`);
    assert.ok(s.k < full - 0.01, `and below Fit of the full canvas (${full}), so a viewer flooring at the full canvas fails`);
  });
});

test('v100 a real browser: each graph view keeps its own zoom and scroll offset across a top tab switch, a view switch and a window resize; a view never zoomed opens by the opening rule', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  await withViewPage(clean, chrome, { width: 1280, height: 800 }, async (page) => {
    const fig = () => page.eval(`__fig('arch')`);
    const same = (s, want, what) => {
      near(s.k, want.k, 0.002, `${what}: k`);
      near(s.sl, want.sl, 1, `${what}: scrollLeft`);
      near(s.st, want.st, 1, `${what}: scrollTop`);
    };
    const sameCentre = (s, want, what) => {
      near(s.k, want.k, 0.002, `${what}: k`);
      near(s.cx, want.cx, 1, `${what}: the drawing point at the canvas centre (x)`);
      near(s.cy, want.cy, 1, `${what}: the drawing point at the canvas centre (y)`);
    };
    const [A, B] = await page.eval('__views()');
    assert.ok(A && B, 'the graph has two views');
    const a0 = await fig();
    await page.eval(`__view(${JSON.stringify(B)})`); await page.frames(3);
    const b0 = await fig();
    await page.eval(`__view(${JSON.stringify(A)})`); await page.frames(3);
    near((await fig()).k, a0.k, 0.002, 'a view never zoomed reopens by the opening rule');
    // view A at 150%, scrolled to the middle
    near(await page.eval(`__zoomTo('arch', 3)`), 1.5, 0.005, 'view A at 150%');
    await page.eval(`__scrollMid('arch')`); await page.frames(3);
    const camA = await fig();
    assert.ok(camA.sl > 10 && camA.st > 10, `view A is scrolled (${camA.sl}, ${camA.st})`);
    // a top tab switch and back
    await page.eval(`__nav('er')`); await page.frames(3);
    await page.eval(`__nav('graph')`); await page.frames(3);
    same(await fig(), camA, 'after a round trip to the ER tab');
    // view B opens by its own opening rule, not at A's zoom; give it a camera of its own
    await page.eval(`__view(${JSON.stringify(B)})`); await page.frames(3);
    near((await fig()).k, b0.k, 0.002, 'view B opens at its own opening scale, not at view A\'s 150%');
    near(await page.eval(`__zoomTo('arch', 5)`), 3, 0.005, 'view B at 300%');
    await page.eval(`__scrollTo('arch', 120, 60)`); await page.frames(3);
    const camB = await fig();
    near(camB.sl, 120, 1, 'view B scrolled sideways'); near(camB.st, 60, 1, 'view B scrolled down');
    await page.eval(`__view(${JSON.stringify(A)})`); await page.frames(3);
    same(await fig(), camA, 'back on view A');
    await page.eval(`__view(${JSON.stringify(B)})`); await page.frames(3);
    same(await fig(), camB, 'back on view B');
    // a resize while B is shown: B keeps k and the drawing point at the canvas centre; A, hidden through it, keeps its own
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 760, deviceScaleFactor: 1, mobile: false });
    await page.frames(6);
    const r1 = await fig();
    assert.notEqual(r1.cw, camB.cw, 'the canvas changed size with the window');
    sameCentre(r1, camB, 'view B after a resize');
    await page.eval(`__view(${JSON.stringify(A)})`); await page.frames(3);
    sameCentre(await fig(), camA, 'view A after a resize it was hidden through');
    // and a top tab switch after the resize still keeps A's camera
    const camA2 = await fig();
    await page.eval(`__nav('sequences')`); await page.frames(3);
    await page.eval(`__nav('graph')`); await page.frames(3);
    same(await fig(), camA2, 'view A after the resize and a round trip to the Sequences tab');
  });
});

// BF9.4 (BUG-73): the print stylesheet. A printed figure is the whole drawing at the page width: not scrolled, not clipped, no
// controls, no edge shadows, no path finder, and no page break through it. The inline pixel sizes the camera sets are overridden.
const viewerCss = readFileSync(fileURLToPath(new URL('../assets/viewer/viewer.css', import.meta.url)), 'utf8');
function printRules(css) {
  const out = [];
  for (let at = css.indexOf('@media print'); at >= 0; at = css.indexOf('@media print', at + 1)) {
    let i = css.indexOf('{', at), depth = 0, j = i;
    for (; j < css.length; j++) { if (css[j] === '{') depth++; else if (css[j] === '}' && --depth === 0) break; }
    out.push(css.slice(i + 1, j));
  }
  return out.join('\n');
}

test('v101 the stylesheet carries @media print rules that show each figure whole (canvas unclipped, drawing at the page width, no page break inside) and hide the zoom controls, the hint, the edge shadows and the path finder', () => {
  const p = printRules(viewerCss);
  assert.ok(p.length > 0, 'no @media print block');
  const hidden = ['.fig-scale', '.pathbar', 'figure.cam::after'];
  for (const sel of hidden) assert.match(p, new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^{}]*(?:,[^{}]*)*\\{[^}]*display:\\s*none'), `print does not hide ${sel}`);
  assert.match(p, /\.fig-scroll[^{}]*\{[^}]*overflow:\s*visible\s*!important/, 'the canvas is still a scroller in print');
  assert.match(p, /\.fig-scroll[^{}]*\{[^}]*height:\s*auto\s*!important/, 'the canvas keeps its screen height in print (the inline height needs !important to be beaten)');
  assert.match(p, /\.fig-scroll svg[^{}]*\{[^}]*width:\s*100%\s*!important/, 'the drawing is not set to the page width in print');
  assert.match(p, /\.fig-scroll svg[^{}]*\{[^}]*height:\s*auto\s*!important/, 'the drawing keeps its inline pixel height in print');
  assert.match(p, /figure[^{}]*\{[^}]*break-inside:\s*avoid/, 'a figure may break across pages');
});

test('v102 a real browser in print media, a figure zoomed to 300% and scrolled: the canvas has nothing to scroll, the whole drawing is inside it at its own aspect ratio, and the zoom row, hint, edge shadows and path finder are not rendered', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  await withTrustedPage(clean, chrome, { width: 1280, height: 800 }, async (page) => {
    await page.eval(`(function(){ var b = document.querySelector('#architecture .fig-scale [data-zoom="in"]'); for (var i = 0; i < 10; i++) b.click(); var sc = document.querySelector('#arch').parentNode; sc.scrollLeft = 80; sc.scrollTop = 40; })()`);
    await page.frames(3);
    const probe = `(function(){
      var svg = document.getElementById('arch'), sc = svg.parentNode, fig = sc.closest('figure'), vb = svg.viewBox.baseVal;
      var s = svg.getBoundingClientRect(), c = sc.getBoundingClientRect();
      var disp = function(el, p){ return getComputedStyle(el, p).display; };
      return { sw: sc.scrollWidth, cw: sc.clientWidth, sh: sc.scrollHeight, ch: sc.clientHeight, sl: sc.scrollLeft, st: sc.scrollTop,
        ox: getComputedStyle(sc).overflowX, oy: getComputedStyle(sc).overflowY,
        inside: s.left >= c.left - 1 && s.right <= c.right + 1 && s.top >= c.top - 1 && s.bottom <= c.bottom + 1,
        w: s.width, h: s.height, ratio: vb.width / vb.height, cwidth: c.width,
        row: disp(document.querySelector('#architecture .fig-scale')), hint: document.querySelector('#architecture .fig-hint').getClientRects().length ? 'rendered' : 'none',
        after: disp(fig, '::after'), pathbar: disp(document.getElementById('pathbar')), breakInside: getComputedStyle(fig).breakInside };
    })()`;
    // BF9.6 (BUG-75): the path finder is folded behind its button on load; it is opened, so print has something to hide
    await page.eval(`document.getElementById('pf-toggle').click()`);
    await page.frames(2);
    const screen = await page.eval(probe);
    assert.ok(screen.sw > screen.cw + 1 || screen.sh > screen.ch + 1, 'the 300% drawing overflows its canvas on screen');
    assert.notEqual(screen.row, 'none', 'the zoom row is shown on screen');
    assert.notEqual(screen.pathbar, 'none', 'the path finder is shown on screen');
    await page.send('Emulation.setEmulatedMedia', { media: 'print' });
    await page.frames(3);
    const p = await page.eval(probe);
    assert.ok(p.sw <= p.cw + 1 && p.sh <= p.ch + 1, `in print the canvas still overflows (${p.sw}x${p.sh} in ${p.cw}x${p.ch})`);
    assert.equal(p.ox, 'visible'); assert.equal(p.oy, 'visible');
    assert.equal(p.sl, 0, 'in print the canvas is scrolled sideways'); assert.equal(p.st, 0, 'in print the canvas is scrolled down');
    assert.ok(p.inside, 'in print the drawing is clipped by its canvas');
    assert.ok(p.w <= p.cwidth + 1, `in print the drawing (${p.w}px) is wider than the page column (${p.cwidth}px)`);
    near(p.w / p.h, p.ratio, 0.02, 'in print the drawing keeps its aspect ratio');
    for (const k of ['row', 'hint', 'after', 'pathbar']) assert.equal(p[k], 'none', `in print ${k} is rendered`);
    assert.equal(p.breakInside, 'avoid', 'a figure may break across pages');
  });
});

// BF9.6 (BUG-75): on a 1280x800 window the graph started about 570px down the page - the header, the section heading, the
// path finder bar, the zone key prose and the scale row stood above it. The figure is brought above the fold: the path finder
// opens from a button, the grouped-view and dense-view explanations sit behind a help toggle, the scale row is in the canvas
// corner. Both toggles are buttons (Space/Enter) with aria-expanded and aria-controls naming the region they open.
const FOLD_HELPERS = `(function(){
  function shown(el){ return !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'; }
  // a text the page renders: some text node holding the needle has a rendered parent
  window.__rendered = function(root, needle){
    var w = document.createTreeWalker(document.querySelector(root), NodeFilter.SHOW_TEXT), n;
    while ((n = w.nextNode())) if (n.nodeValue.indexOf(needle) >= 0 && shown(n.parentElement)) return true;
    return false;
  };
  // the buttons of the Graph section that open a region (aria-controls), with what the region holds
  window.__toggles = function(){
    return Array.prototype.map.call(document.querySelectorAll('#architecture button[aria-controls]'), function(b){
      var r = document.getElementById(b.getAttribute('aria-controls'));
      return { id: b.id, controls: b.getAttribute('aria-controls'), expanded: b.getAttribute('aria-expanded'), shown: shown(b),
        label: (b.getAttribute('aria-label') || b.textContent).trim(), regionShown: shown(r),
        holdsPath: !!(r && r.querySelector('#pf-from')), text: r ? r.textContent : '' };
    });
  };
  window.__fold = function(){
    var svg = document.getElementById('arch'), sc = svg.parentNode, fig = svg.closest('figure'), row = fig.querySelector('.fig-scale');
    var ex = document.getElementById('explorer'), fr = ex ? ex.getBoundingClientRect() : null;
    return { docked: !!(fr && shown(ex) && fr.width > 100 && fr.right <= fig.getBoundingClientRect().left + 1), scrollY: window.scrollY, vh: innerHeight, vw: innerWidth, figTop: fig.getBoundingClientRect().top, canvasTop: sc.getBoundingClientRect().top,
      row: row ? { shown: shown(row), top: row.getBoundingClientRect().top, bottom: row.getBoundingClientRect().bottom } : null,
      pfFrom: shown(document.getElementById('pf-from')) };
  };
  window.__focusOn = function(id){ var b = document.getElementById(id); b.focus(); return document.activeElement === b; };
  window.__activeId = function(){ return document.activeElement ? document.activeElement.id : null; };
  return true;
})()`;
const FOLD_TOP_MAX = 360;
// BUG-114-ng0: the bound is met with room to spare, so a font change does not tip the figure past the fold (it stood 3px under it)
const FOLD_MARGIN_MIN = 24;
// BUG-122-ng0: why 24. The floor is one body text line (15px at line-height 1.55 = 23.25px, rounded up to 24): the largest step a font
// change or one more wrapped line above the figure (the title, the eyebrow, the search) adds, so the figure stays under the bound after
// one such step. BUG-129-ng0: the check is relative - the margin to the fold bound (floor plus spare) - and pins no absolute figure-top
// pixel value, which a font or Chrome version would move. The spare is asserted too: the figure top must stay the floor plus the spare under the bound, so the spare is part of the limit, not slack beside it.
const FOLD_MARGIN_SPARE = 8;
const SPACE = ['Space', 32];
const pressSpace = (page) => page.key(' ', { code: SPACE[0], keyCode: SPACE[1] });

test('v103 a real browser at 1280x800: the Graph figure starts within 360px of the viewport top; the path finder opens from a button and the grouped-view help from a toggle, both from the keyboard, with aria-expanded following', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  for (const [name, html] of [['clean', clean], ['issues build', internal], ['grouped', grouped]]) {
    await withTrustedPage(html, chrome, { width: 1280, height: 800 }, async (page) => {
      assert.equal(await page.eval(FOLD_HELPERS), true, 'the fold helpers installed');
      const f = await page.eval('__fold()');
      assert.equal(f.scrollY, 0, `${name}: the page opens at its top`);
      assert.ok(f.docked, `${name}: the Explorer is docked beside the figure`);
      assert.ok(f.figTop <= FOLD_TOP_MAX, `${name}: the figure starts ${Math.round(f.figTop)}px down the 800px window (want at most ${FOLD_TOP_MAX})`);
      assert.ok(f.figTop <= FOLD_TOP_MAX - FOLD_MARGIN_MIN, `${name}: with the Explorer docked the figure starts ${Math.round(f.figTop)}px down the window, ${Math.round(FOLD_TOP_MAX - f.figTop)}px under the ${FOLD_TOP_MAX}px bound (want at least ${FOLD_MARGIN_MIN})`);
      assert.ok(f.figTop <= FOLD_TOP_MAX - FOLD_MARGIN_MIN - FOLD_MARGIN_SPARE, `${name}: the figure starts ${f.figTop.toFixed(2)}px down, ${(FOLD_TOP_MAX - f.figTop).toFixed(2)}px under the bound; want at least ${FOLD_MARGIN_MIN + FOLD_MARGIN_SPARE} (the floor ${FOLD_MARGIN_MIN} and ${FOLD_MARGIN_SPARE}px spare)`);
      assert.ok(f.canvasTop <= FOLD_TOP_MAX, `${name}: the canvas starts ${Math.round(f.canvasTop)}px down the 800px window (want at most ${FOLD_TOP_MAX})`);
      assert.ok(f.row && f.row.shown && f.row.bottom <= f.vh, `${name}: the zoom controls are shown above the fold: ${JSON.stringify(f.row)}`);
      // the path finder: folded on load, opened and closed by a button from the keyboard
      assert.equal(f.pfFrom, false, `${name}: the path finder's fields are not shown on load`);
      const pathBtn = (await page.eval('__toggles()')).find((b) => b.holdsPath);
      assert.ok(pathBtn, `${name}: a button with aria-controls opens the region that holds the path finder`);
      assert.ok(pathBtn.id, `${name}: the path finder button has an id`);
      assert.ok(pathBtn.shown, `${name}: the path finder button is shown`);
      assert.match(pathBtn.label, /path/i, `${name}: the button names the path finder: "${pathBtn.label}"`);
      assert.equal(pathBtn.expanded, 'false', `${name}: the path finder button reads collapsed on load`);
      assert.equal(pathBtn.regionShown, false, `${name}: the path finder region is folded on load`);
      assert.ok(await page.eval(`__focusOn(${JSON.stringify(pathBtn.id)})`), `${name}: the path finder button takes focus`);
      await pressSpace(page); await page.frames(2);
      const open = (await page.eval('__toggles()')).find((b) => b.id === pathBtn.id);
      assert.equal(open.expanded, 'true', `${name}: Space on the button opens the path finder (aria-expanded)`);
      assert.ok(open.regionShown && (await page.eval('__fold()')).pfFrom, `${name}: the path finder's fields are shown once opened`);
      assert.equal(await page.eval('__activeId()'), pathBtn.id, `${name}: focus stays on the button`);
      await pressSpace(page); await page.frames(2);
      const shut = (await page.eval('__toggles()')).find((b) => b.id === pathBtn.id);
      assert.equal(shut.expanded, 'false', `${name}: a second Space folds it again`);
      assert.equal(shut.regionShown, false, `${name}: the path finder region is folded again`);
      if (name !== 'grouped') return;
      // the grouped-view explanation: behind a help toggle, not on the page until asked for
      const NEEDLE = 'Grouped view:';
      assert.equal(await page.eval(`__rendered('#architecture', ${JSON.stringify(NEEDLE)})`), false, 'the grouped-view explanation is not shown on load');
      const help = (await page.eval('__toggles()')).find((b) => b.text.includes(NEEDLE));
      assert.ok(help, 'a button with aria-controls opens the region that holds the grouped-view explanation');
      assert.ok(help.id && help.shown, 'the help toggle has an id and is shown');
      assert.match(help.label, /help|about|explain|how to read/i, `the toggle reads as help: "${help.label}"`);
      assert.equal(help.expanded, 'false');
      assert.ok(await page.eval(`__focusOn(${JSON.stringify(help.id)})`), 'the help toggle takes focus');
      await pressSpace(page); await page.frames(2);
      assert.equal((await page.eval('__toggles()')).find((b) => b.id === help.id).expanded, 'true', 'Space opens the help (aria-expanded)');
      assert.equal(await page.eval(`__rendered('#architecture', ${JSON.stringify(NEEDLE)})`), true, 'the grouped-view explanation is shown once the help is open');
      await pressSpace(page); await page.frames(2);
      assert.equal((await page.eval('__toggles()')).find((b) => b.id === help.id).expanded, 'false', 'a second Space folds the help');
      assert.equal(await page.eval(`__rendered('#architecture', ${JSON.stringify(NEEDLE)})`), false, 'the grouped-view explanation is folded again');
    });
  }
});

// BUG-134-ng0: v103 asserts the figure top against FOLD_TOP_MAX - FOLD_MARGIN_MIN - FOLD_MARGIN_SPARE (the asserted limit, 328); it stood
// 326.92px down, about 1px under that limit, so one more pixel of header or heading failed it. The measured top stays at least this far
// under the asserted limit, read from the same page and the same helper, so the headroom of the check itself is what is pinned.
const FOLD_MEASURED_SPARE = 8;

test('v103 keeps the figure top at least 8px under its asserted limit at 1280x800 with the Explorer docked', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const limit = FOLD_TOP_MAX - FOLD_MARGIN_MIN - FOLD_MARGIN_SPARE;
  for (const [name, html] of [['clean', clean], ['issues build', internal], ['grouped', grouped]]) {
    await withTrustedPage(html, chrome, { width: 1280, height: 800 }, async (page) => {
      assert.equal(await page.eval(FOLD_HELPERS), true, 'the fold helpers installed');
      const f = await page.eval('__fold()');
      assert.ok(f.docked, `${name}: the Explorer is docked beside the figure`);
      assert.ok(f.figTop <= limit - FOLD_MEASURED_SPARE, `${name}: the figure starts ${f.figTop.toFixed(2)}px down, ${(limit - f.figTop).toFixed(2)}px under the asserted limit ${limit}; want at least ${FOLD_MEASURED_SPARE}`);
    });
  }
});

// BUG-114-ng0 touches viewer.css (the header, the section and the panel's padding): the state parity of every control the sheet gives a
// hover rule is measured again with the v27 probe at 1280x800 with the Explorer docked, the Explorer's own controls (filter, tree, rail,
// rows, toolbar buttons, the clear button) and the opened path finder toggle included; .ent, .node, .grp and the Explorer row in the focus state too
test('v103b a real browser at 1280x800 with the Explorer docked: every control with a hover rule changes its own box in the hover state (#qres li, .btn, .ent, .evchip, .fld, .grp, .ilink, .lnk, .node, .opb, .tab, a, nav.sections .navtab, the pressed scale button, the open .tgl, .xbtn, .xclear, .xfilter, .xrail, .xrow, .xtree); .ent, .node, .grp and .xrow in the focus state', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const withIdx = renderHtml({ model, layout, issues, mode: 'internal', files: explIndex() });
  const pressed = '.fig-scale .btn[data-scale][aria-pressed="true"]';
  const open = '.tgl[aria-expanded="true"]';
  const probe = (page, controls, prep = '') => {
    const p = page.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
    const probed = probeInBrowser(p, chrome, `try { ${prep} (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, '1280,800');
    assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
    return probed.parity;
  };
  const res = {
    ...probe(withIdx, [...PARITY_CONTROLS, PARITY_ANCHORS, { sel: pressed }, ...EXPLORER_CONTROLS, { sel: '.xfilter' }]),
    // the path finder toggle is opened first, so the control the sheet styles in its open state exists
    ...probe(withIdx, [{ sel: open }], `document.getElementById('pf-toggle').click();`),
    // a node's Show files filters the tree to the files it owns, and the note beside the filter then holds the clear button
    ...probe(withIdx, [{ sel: '.xclear' }], `document.querySelector('#arch .node').dispatchEvent(new MouseEvent('click', { bubbles: true })); var sf = document.querySelector('#arch-detail .showfiles'); if (sf) sf.click();`),
    ...probe(grouped, [{ sel: '.grp[aria-expanded="false"]' }]),
  };
  // the tree's hover rule paints its descendants (the indent guides brighten), the list's own box has nothing to change: the guide is read in both states
  const xt = probeInBrowser(withIdx.replace('</body>', '<script type="application/json" id="parity-controls">[]</script></body>'), chrome, `try { (${parityProbe.toString()})(out);
    var tree = document.getElementById('xtree');
    for (var n = 0; n < 6 && !tree.querySelector('.xind i'); n++) { var f = tree.querySelector('[aria-expanded="false"]'); if (!f) break; f.click(); }
    var i = tree.querySelector('.xind i'), rest = getComputedStyle(i, '::before').borderLeftColor;
    tree.classList.add('__st_hover'); var hov = getComputedStyle(i, '::before').borderLeftColor; tree.classList.remove('__st_hover');
    out.guide = { rest: rest, hover: hov, restored: getComputedStyle(i, '::before').borderLeftColor === rest };
  } catch (e) { out.probeError = String(e && e.stack); }`, '1280,800');
  assert.ok(!xt.probeError, `the probe threw: ${xt.probeError}`);
  assert.ok(xt.guide.restored, '.xtree: the probe left the tree in a different state than it found it');
  assert.notEqual(xt.guide.hover, xt.guide.rest, `.xtree shows no change in the hover state (indent guide ${xt.guide.rest})`);
  const focusOwed = ['.ent:not(.sel)', '.node:not(.sel)', '.grp[aria-expanded="false"]', '.xrow:not([aria-selected="true"])'];
  const hoverOwed = [...PARITY_CONTROLS.map((c) => c.sel), 'a', pressed, open, ...EXPLORER_CONTROLS.map((c) => c.sel), '.xfilter', '.xclear', '.grp[aria-expanded="false"]'];
  for (const sel of [...hoverOwed, ...focusOwed]) {
    const r = res[sel];
    assert.ok(r && r.found, `${sel}: the page has no such control to measure`);
    assert.ok(r.hover.restored, `${sel}: the probe left the control in a different state than it found it`);
    if (hoverOwed.includes(sel)) assert.ok(r.hover.n > 0, `${sel} (${r.picked}) shows no change of its own box in the hover state: ${JSON.stringify(r.hover.sample)}`);
    if (focusOwed.includes(sel)) assert.ok(r.focusable && r.focus.n > 0, `${sel} (${r.picked}) shows no change of its own box in the focus state`);
  }
});

// BF9.6 touches viewer.css (the header, the section heading, the scale row in the canvas corner, the two new toggles): the state
// parity of every control the sheet gives a hover rule is measured again with the v27 probe at 1280x800 and 1920x1080, the path
// finder button and the help toggle included; .ent, .node, .grp, the canvas and both toggles in the focus state too
test('v104 a real browser at 1280x800 and 1920x1080: every control with a hover rule changes its own box in the hover state (#qres li, .btn, .ent, .evchip, .fld, .grp, .ilink, .lnk, .node, .opb, .tab, a, nav.sections .navtab, the path finder and help toggles); .ent, .node, .grp, the canvas and both toggles in the focus state', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const toggles = ['#architecture button[aria-controls="pathbar"]', '#architecture button[aria-controls="arch-help"]'];
  const focusOwed = ['.ent:not(.sel)', '.node:not(.sel)', '.grp[aria-expanded="false"]', '.fig-scroll', ...toggles];
  const hoverOwed = [...PARITY_CONTROLS.map((c) => c.sel), 'a', '.grp[aria-expanded="false"]', ...toggles];
  for (const win of ['1280,800', '1920,1080']) {
    const probe = (page, controls) => {
      const p = page.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
      const probed = probeInBrowser(p, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, win);
      assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
      return probed.parity;
    };
    const res = { ...probe(internal, [...PARITY_CONTROLS, PARITY_ANCHORS, { sel: '.fig-scroll' }]), ...probe(grouped, [{ sel: '.grp[aria-expanded="false"]' }, ...toggles.map((sel) => ({ sel }))]) };
    for (const sel of [...hoverOwed, ...focusOwed]) {
      const r = res[sel];
      assert.ok(r && r.found, `at ${win}: ${sel}: the page has no such control to measure`);
      assert.ok(r.hover.restored, `at ${win}: ${sel}: the probe left the control in a different state than it found it`);
      if (hoverOwed.includes(sel)) assert.ok(r.hover.n > 0, `at ${win}: ${sel} (${r.picked}) shows no change of its own box in the hover state: ${JSON.stringify(r.hover.sample)}`);
      if (focusOwed.includes(sel)) assert.ok(r.focusable && r.focus.n > 0, `at ${win}: ${sel} (${r.picked}) shows no change of its own box in the focus state`);
    }
  }
});

// BF9.7 (BUG-76): the view tabs wrapped onto several rows (nine sequence tabs stood four rows tall at 400px) and the section nav
// scrolled with no sign that more lay beyond the edge. Each strip is one horizontally scrollable row; an edge fade shows on the side
// that has more tabs behind it, and only while it overflows; the active tab is scrolled into view; every tab is a tab stop.
const manySeqs = () => {
  const m = structuredClone(model), src = m.sequences[0];
  m.sequences = Array.from({ length: 9 }, (_, i) => ({ ...structuredClone(src), id: `bf97-seq-${i + 1}`, title: `Flow ${i + 1}: from the cart to the payment` }));
  return m;
};
const STRIP_HELPERS = `(function(){
  function shown(el){ return !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'; }
  window.__strip = function(sel){
    var el = document.querySelector(sel), cs = getComputedStyle(el), r = el.getBoundingClientRect();
    var tabs = Array.prototype.filter.call(el.querySelectorAll('button'), shown);
    var rects = tabs.map(function(b){ return b.getBoundingClientRect(); });
    var mask = cs.maskImage && cs.maskImage !== 'none' ? cs.maskImage : (cs.webkitMaskImage || 'none');
    var sel2 = tabs.filter(function(b){ return b.getAttribute('aria-selected') === 'true'; })[0];
    var sr = sel2 && sel2.getBoundingClientRect();
    return { n: tabs.length, rows: new Set(rects.map(function(x){ return Math.round(x.top); })).size, wrap: cs.flexWrap, overflowX: cs.overflowX,
      sw: el.scrollWidth, cw: el.clientWidth, left: el.scrollLeft, max: el.scrollWidth - el.clientWidth, mask: mask,
      activeIn: sr ? (sr.left >= r.left - 1 && sr.right <= r.right + 1) : null, activeLabel: sel2 ? sel2.textContent : null };
  };
  window.__scrollStrip = function(sel, x){ document.querySelector(sel).scrollLeft = x; return document.querySelector(sel).scrollLeft; };
  window.__tabIn = function(sel, el){ var r = document.querySelector(sel).getBoundingClientRect(), t = el.getBoundingClientRect(); return t.left >= r.left - 1 && t.right <= r.right + 1; };
  window.__clickTab = function(sel){ var bs = document.querySelectorAll(sel); bs[bs.length - 1].click(); return bs[bs.length - 1].textContent; };
  window.__focusTab = function(sel, i){ var b = document.querySelectorAll(sel)[i]; b.focus(); return document.activeElement === b; };
  window.__activeTab = function(sel){ var a = document.activeElement, bs = Array.prototype.slice.call(document.querySelectorAll(sel)); return { i: bs.indexOf(a), inside: a && document.querySelector(sel.split(' ')[0]).contains(a) }; };
  return true;
})()`;

test('v105 a real browser at 400 and 1280: nine sequence tabs and the section nav are one scrolling row each; an edge fade shows on the sides with more behind them and only while the strip overflows; the active tab is scrolled into view; every tab is reachable with Tab', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = manySeqs();
  const html = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  for (const width of [400, 1280]) {
    await withTrustedPage(html, chrome, { width, height: 800 }, async (page) => {
      assert.equal(await page.eval(STRIP_HELPERS), true, 'the strip helpers installed');
      const at = `at ${width}`;
      await page.eval(`document.querySelector('#navlist [data-tab="sequences"]').click()`); await page.frames(3);
      // the nine tabs: one row, no wrapping, the strip scrolls sideways
      const strip = '#seqtabs';
      const s0 = await page.eval(`__strip(${JSON.stringify(strip)})`);
      assert.equal(s0.n, 9, `${at}: nine sequence tabs`);
      assert.equal(s0.rows, 1, `${at}: the nine tabs stand in ${s0.rows} rows (want one)`);
      assert.equal(s0.wrap, 'nowrap', `${at}: the strip does not wrap`);
      assert.match(s0.overflowX, /auto|scroll/, `${at}: the strip scrolls sideways`);
      assert.ok(s0.sw > s0.cw + 50, `${at}: nine tabs overflow the strip (${s0.sw} in ${s0.cw})`);
      // edge fades: start of the strip - more on the right only; the far end - more on the left only; between - both; the three differ
      assert.equal((await page.eval(`__scrollStrip(${JSON.stringify(strip)}, 0)`)), 0); await page.frames(3);
      const first = await page.eval(`__strip(${JSON.stringify(strip)})`);
      await page.eval(`__scrollStrip(${JSON.stringify(strip)}, ${Math.round(first.max)})`); await page.frames(3);
      const last = await page.eval(`__strip(${JSON.stringify(strip)})`);
      await page.eval(`__scrollStrip(${JSON.stringify(strip)}, ${Math.round(first.max / 2)})`); await page.frames(3);
      const mid = await page.eval(`__strip(${JSON.stringify(strip)})`);
      for (const [name, s] of [['start', first], ['middle', mid], ['end', last]]) assert.notEqual(s.mask, 'none', `${at}: an overflowing strip shows an edge fade at its ${name}`);
      assert.equal(new Set([first.mask, mid.mask, last.mask]).size, 3, `${at}: the fade follows the scroll position (start, middle and end read differently): ${JSON.stringify([first.mask, mid.mask, last.mask])}`);
      // the active tab is scrolled into view: pick the last tab from the start
      await page.eval(`__scrollStrip(${JSON.stringify(strip)}, 0)`);
      assert.match(await page.eval(`__clickTab('#seqtabs .tab')`), /Flow 9/); await page.frames(3);
      const picked = await page.eval(`__strip(${JSON.stringify(strip)})`);
      assert.equal(picked.activeIn, true, `${at}: the selected tab ("${picked.activeLabel}") is inside the strip after it was picked`);
      assert.ok(picked.left > 0 || width >= 2000, `${at}: the strip scrolled to bring it in`);
      // keyboard: from the first tab, Tab walks the nine tabs in order and each one is in view when it has focus
      await page.eval(`__scrollStrip(${JSON.stringify(strip)}, 0)`);
      assert.ok(await page.eval(`__focusTab('#seqtabs .tab', 0)`), `${at}: the first tab takes focus`);
      for (let i = 1; i < 9; i++) {
        await press(page, 'Tab'); await page.frames(2);
        const a = await page.eval(`__activeTab('#seqtabs .tab')`);
        assert.equal(a.i, i, `${at}: Tab number ${i} lands on tab ${i} of the strip (got ${a.i})`);
        assert.equal(await page.eval(`__tabIn('#seqtabs', document.activeElement)`), true, `${at}: the focused tab ${i} is inside the strip`);
      }
      // the section nav: the same
      const nav = '#navlist';
      const n0 = await page.eval(`__strip(${JSON.stringify(nav)})`);
      assert.equal(n0.rows, 1, `${at}: the section nav is one row`);
      assert.match(n0.overflowX, /auto|scroll/, `${at}: the section nav scrolls sideways`);
      const overflows = n0.sw > n0.cw + 1;
      if (width === 400) assert.ok(overflows, `${at}: seven section tabs overflow a 400px nav (${n0.sw} in ${n0.cw})`);
      if (width === 1280) assert.ok(!overflows, `${at}: the section nav fits a 1280px window (${n0.sw} in ${n0.cw})`);
      assert.equal(n0.mask !== 'none', overflows, `${at}: the section nav shows an edge fade exactly when it overflows (mask ${n0.mask}, ${n0.sw} in ${n0.cw})`);
      // every graph/deployment/trust strip is one row as well, and its fade matches its overflow
      for (const id of ['#arch-tabs']) {
        await page.eval(`document.querySelector('#navlist [data-tab="graph"]').click()`); await page.frames(3);
        const s = await page.eval(`__strip(${JSON.stringify(id)})`);
        assert.equal(s.rows, 1, `${at}: ${id} is one row`);
        assert.equal(s.mask !== 'none', s.sw > s.cw + 1, `${at}: ${id} shows an edge fade exactly when it overflows (${s.sw} in ${s.cw}, mask ${s.mask})`);
      }
      if (width === 400) {
        // the last section tab picked from the start of the nav comes into view
        await page.eval(`__scrollStrip('#navlist', 0)`);
        await page.eval(`(function(){ var bs = Array.prototype.filter.call(document.querySelectorAll('#navlist [data-tab]'), function(b){ return !b.hidden; }); bs[bs.length - 1].click(); })()`); await page.frames(3);
        const picked2 = await page.eval(`__strip('#navlist')`);
        assert.equal(picked2.activeIn, true, `${at}: the selected section tab ("${picked2.activeLabel}") is inside the nav after it was picked`);
        assert.ok(picked2.left > 0, `${at}: the nav scrolled to bring it in`);
      }
    });
  }
});

// BF9.7 touches viewer.css (the two strips and their edge fades): the state parity of every control the sheet gives a hover rule is
// measured again with the v27 probe at 1280x800 and 500x900, the tabs and section tabs included; .ent, .node and .grp in the focus
// state too
test('v106 a real browser at 1280x800 and 500x900: every control with a hover rule changes its own box in the hover state (#qres li, .btn, .ent, .evchip, .fld, .grp, .ilink, .lnk, .node, .opb, .tab, a, nav.sections .navtab); .ent, .node and .grp in the focus state', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const focusOwed = ['.ent:not(.sel)', '.node:not(.sel)', '.grp[aria-expanded="false"]'];
  const hoverOwed = [...PARITY_CONTROLS.map((c) => c.sel), 'a', '.grp[aria-expanded="false"]'];
  for (const win of ['1280,800', '500,900']) {
    const probe = (page, controls) => {
      const p = page.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
      const probed = probeInBrowser(p, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, win);
      assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
      return probed.parity;
    };
    const res = { ...probe(internal, [...PARITY_CONTROLS, PARITY_ANCHORS]), ...probe(grouped, [{ sel: '.grp[aria-expanded="false"]' }]) };
    for (const sel of [...hoverOwed, ...focusOwed]) {
      const r = res[sel];
      assert.ok(r && r.found, `at ${win}: ${sel}: the page has no such control to measure`);
      assert.ok(r.hover.restored, `at ${win}: ${sel}: the probe left the control in a different state than it found it`);
      if (hoverOwed.includes(sel)) assert.ok(r.hover.n > 0, `at ${win}: ${sel} (${r.picked}) shows no change of its own box in the hover state: ${JSON.stringify(r.hover.sample)}`);
      if (focusOwed.includes(sel)) assert.ok(r.focusable && r.focus.n > 0, `at ${win}: ${sel} (${r.picked}) shows no change of its own box in the focus state`);
    }
  }
});

// BF9.8 (BUG-77): a participant box without a subtitle centres its title vertically; a figure that opens at the floor starts on the
// densest window of components on both axes (V.figureStartXY), not only along x; a fit within 0.02 of the floor counts as fitted
test('v107 a participant without a subtitle has its title vertically centred; figureStartXY picks the densest window on both axes; a fit within 0.02 of the floor counts as fitted', async (t) => {
  // two-axis opening position: items are {x, y, w, h} in px from the drawing's top-left corner
  assert.equal(typeof V.figureStartXY, 'function', 'the viewer exports figureStartXY');
  const box = (xs, ys, w = 100, h = 60) => xs.map((x, i) => ({ x, y: ys[i], w, h }));
  const avail = { w: 900, h: 600 }, total = { w: 3000, h: 3000 };
  // an empty top band: the components sit well below the first screen, so the opening scrolls down to them
  const band = V.figureStartXY(box([100, 250, 400, 550], [1500, 1600, 1700, 1800]), avail, total);
  assert.equal(band.x, 0, 'the components are in the first window along x');
  assert.ok(band.y > 0 && band.y <= 1500, `scroll top ${band.y} should reach the components at 1500-1860 and not pass them`);
  assert.equal(box([100, 250, 400, 550], [1500, 1600, 1700, 1800]).filter((i) => i.y + i.h / 2 >= band.y && i.y + i.h / 2 <= band.y + 600).length, 4, 'every component is on the first screen');
  // both axes at once: a lone box at the origin loses to the cluster far right and far down
  const both = V.figureStartXY([...box([0], [0]), ...box([2000, 2100, 2200, 2300], [2000, 2100, 2200, 2300])], avail, total);
  assert.ok(both.x >= 1500 && both.y >= 1500, `the window with four components (${JSON.stringify(both)}) beats the single one at the origin`);
  // the vertical window is chosen among the components of the chosen horizontal window, not among all of them
  const columns = V.figureStartXY([...box([0, 150, 300], [2500, 2550, 2600]), ...box([1500, 1650, 1800, 1950], [100, 200, 300, 400])], avail, total);
  assert.ok(columns.x >= 1000, `x is the dense column (${columns.x})`);
  assert.ok(columns.y <= 400, `y follows the components of that column at the top (${columns.y}), not the three low ones`);
  // no cut at the top edge, inside the scroll range, safe on empty input and on a drawing that does not overflow
  const rows = [...box([0], [1400], 300, 400), ...box([0, 400, 800, 1200], [1700, 1700, 1700, 1700])];
  const r = V.figureStartXY(rows, avail, total);
  assert.deepEqual(rows.filter((i) => i.y < r.y - 0.5 && i.y + i.h > r.y + 0.5), [], `scroll top ${r.y} cuts a component`);
  assert.ok(r.y >= 0 && r.y <= total.h - avail.h);
  assert.deepEqual(V.figureStartXY([], avail, total), { x: 0, y: 0 });
  assert.deepEqual(V.figureStartXY(box([500], [500]), { w: 900, h: 600 }, { w: 800, h: 500 }), { x: 0, y: 0 }, 'a drawing smaller than the canvas does not scroll');
  assert.equal(V.figureStartXY(box([1500, 1600], [100, 150]), avail, total).x, V.figureStart(box([1500, 1600], [100, 150]), 900, 3000), 'the x axis is the one figureStart picks');
  // N7: a drawing that misses the floor by about 1% (fit 0.855 against 0.864) opens fitted
  const near = V.figureScale(1000, 855);
  assert.equal(near.fitted, true, `fit ${near.fit} is within 0.02 of the floor ${V.FIG_MIN_SCALE}`);
  assert.equal(near.scrolls, false);
  assert.equal(V.figureScale(1000, 820).fitted, false, 'more than 0.02 below the floor still opens at the floor');

  // N12: in a real browser, a participant with no subtitle has its title centred in the box; one with a subtitle keeps it above
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = structuredClone(model);
  const seq = m.sequences.find((s) => s.id === 'place-order');
  delete seq.participants[0].sub;
  const html = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  await withTrustedPage(html, chrome, { width: 1280, height: 800 }, async (page) => {
    await page.eval(`document.querySelector('#navlist [data-tab="sequences"]').click()`); await page.frames(3);
    const got = await page.eval(`(function(){
      var gs = Array.prototype.slice.call(document.querySelectorAll('#seq .participant'));
      return gs.map(function (g) {
        var r = g.querySelector('rect'), pt = g.querySelector('.pt'), ps = g.querySelector('.ps'), b = pt.getBBox();
        var y = Number(r.getAttribute('y')), h = Number(r.getAttribute('height'));
        return { sub: ps.textContent, dy: (b.y + b.height / 2) - (y + h / 2) };
      });
    })()`);
    assert.ok(got.length >= 2, 'the sequence draws its participants');
    assert.equal(got[0].sub, '', 'the first participant has no subtitle');
    assert.ok(Math.abs(got[0].dy) <= 2, `the title is ${got[0].dy}px off the vertical centre of its box`);
    assert.ok(got.slice(1).every((g) => g.sub && g.dy < -3), `a participant with a subtitle keeps its title above the centre: ${JSON.stringify(got)}`);
  });
});

// BF9.10 (BUG-79): type and contrast. The viewer sheet and script are read as text; the contrast numbers are WCAG 2.x relative
// luminance over the sheet's own light palette, and color-mix(in srgb) is the plain per-channel mix the browser does.
const VIEWER_CSS = readFileSync(fileURLToPath(new URL('../assets/viewer/viewer.css', import.meta.url)), 'utf8');
const VIEWER_JS = readFileSync(fileURLToPath(new URL('../assets/viewer/viewer.js', import.meta.url)), 'utf8');
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const lum = (c) => { const [r, g, b] = c.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
const mixRgb = (a, pct, b) => a.map((v, i) => v * pct + b[i] * (1 - pct));
// the light palette is the first :root block: every `--name:#hex` in it
const lightPalette = (() => {
  const start = VIEWER_CSS.indexOf(':root{');
  const block = VIEWER_CSS.slice(start, VIEWER_CSS.indexOf('}', start));
  return Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*(#[0-9A-Fa-f]{6})\b/g)].map((m) => [m[1], hexRgb(m[2])]));
})();
const lightTint = Number(/:root\{[^}]*--tint:(\d+)%/.exec(VIEWER_CSS)[1]) / 100;

test('v108 no svg text rule in the sheet (and no inline svg text style in the script) draws below 11px, and the legibility floor is re-derived from it', () => {
  const SVG_TEXT = ['.node .nt', '.node .ns', '.grp .gt', '.grp .gn', '.zone .zl', '.bdt', '.elabel text', '.frag text', '.note text',
    '.msg .mt', '.msg .numt', '.participant .pt', '.participant .ps', '.tb text', '.ent .en', '.ent .ek', '.fld .fn', '.fld .ft', '.fld .mk'];
  const sizeOf = (sel) => {
    const at = VIEWER_CSS.split('\n').find((l) => l.startsWith(sel + '{'));
    assert.ok(at, `the sheet has a rule for ${sel}`);
    const m = /font(?:-size)?:(?:[\w ]*? )?([\d.]+)px/.exec(at);
    assert.ok(m, `${sel} states a pixel size`);
    return Number(m[1]);
  };
  for (const sel of SVG_TEXT) assert.ok(sizeOf(sel) >= 11, `${sel} draws at ${sizeOf(sel)} user units, below 11`);
  const inline = [...VIEWER_JS.matchAll(/style:"[^"]*font-size:([\d.]+)px/g)].map((m) => Number(m[1]));
  assert.ok(inline.length >= 1, 'the script has an inline svg text size');
  for (const px of inline) assert.ok(px >= 11, `an inline svg text style draws at ${px}, below 11`);
  // the floor is derived from the smallest drawn font: SMALLEST_FIG_FONT is 11, and at the floor scale it still draws at MIN_FONT_PX
  assert.equal(V.SMALLEST_FIG_FONT, 11);
  assert.ok(Math.abs(V.FIG_MIN_SCALE - V.MIN_FONT_PX / V.SMALLEST_FIG_FONT) < 1e-9, 'the floor is MIN_FONT_PX / SMALLEST_FIG_FONT');
  assert.ok(V.MIN_FONT_PX >= 9.5, `the smallest text draws at ${V.MIN_FONT_PX}px at the floor, not under 9.5px`);
});

test('v109 light theme: every zone label reaches 4.5:1 on its zone tint, and the node and entity borders reach 3:1 on the surface', () => {
  const surface = lightPalette.surface, line = lightPalette.line;
  const kinds = ['browser', 'edge', 'service', 'data', 'platform', 'external', 'delivery'];
  for (const k of kinds) {
    const zc = lightPalette[`zone-${k}`];
    assert.ok(zc, `the light palette has --zone-${k}`);
    // .zone rect fill and the label's own halo are color-mix(zc var(--tint), surface); the label is zc itself
    const label = contrast(zc, mixRgb(zc, lightTint, surface));
    assert.ok(label >= 4.5, `zone ${k}: the label is ${label.toFixed(2)}:1 on its tint, under 4.5:1`);
    // .node .nb stroke is color-mix(zc 62%, line); the ER box (.ent .eb) is drawn with the same mix
    const border = contrast(mixRgb(zc, 0.62, line), surface);
    assert.ok(border >= 3, `zone ${k}: the node border is ${border.toFixed(2)}:1 on the surface, under 3:1`);
  }
  assert.match(VIEWER_CSS, /\.node \.nb\{[^}]*color-mix\(in srgb,var\(--zc\) 62%,var\(--line\)\)/, 'the node border is the 62% mix this test measures');
  assert.match(VIEWER_CSS, /\.ent \.eb\{[^}]*color-mix\(in srgb,var\(--zc\) 62%,var\(--line\)\)/, 'the entity border is the same 62% mix');
});

test('v111 a real browser: at 11px type every entity row keeps a clear gap between the field name and its type, and the name clears the key marks', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  await withTrustedPage(clean, chrome, { width: 1280, height: 800 }, async (page) => {
    await page.eval(`document.querySelector('#navlist [data-tab="er"]').click()`); await page.frames(3);
    const rows = await page.eval(`(function(){
      return Array.prototype.map.call(document.querySelectorAll('#er .fld'), function (g) {
        var fn = g.querySelector('.fn').getBBox(), ft = g.querySelector('.ft').getBBox();
        return { name: g.dataset.field, gap: ft.x - (fn.x + fn.width) };
      });
    })()`);
    assert.ok(rows.length >= 30, `the ER draws the golden's fields (${rows.length})`);
    const tight = rows.filter((r) => r.gap < 10);
    assert.deepEqual(tight, [], `field name and type are closer than 10px: ${JSON.stringify(tight.slice(0, 4))}`);
  });
});

test('v110 a real browser: a switched-off legend chip keeps its label at full contrast with a strike-through, and only the line sample fades', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  await withTrustedPage(clean, chrome, { width: 1280, height: 800 }, async (page) => {
    const got = await page.eval(`(function(){
      var chip = document.querySelector('.legend .chip');
      var cs = function (e) { return getComputedStyle(e); };
      var on = { chip: cs(chip).opacity, label: cs(chip.querySelector('span')).opacity, sample: cs(chip.querySelector('svg')).opacity };
      chip.click();
      return { pressed: chip.getAttribute('aria-pressed'), on: on, off: { chip: cs(chip).opacity, label: cs(chip.querySelector('span')).opacity,
        deco: cs(chip.querySelector('span')).textDecorationLine, sample: cs(chip.querySelector('svg')).opacity } };
    })()`);
    assert.equal(got.pressed, 'false', 'the click switched the chip off');
    assert.deepEqual(got.on, { chip: '1', label: '1', sample: '1' }, 'a switched-on chip is at full strength');
    assert.equal(got.off.chip, '1', 'the switched-off chip is not faded as a whole');
    assert.equal(got.off.label, '1', 'the label stays at full contrast');
    assert.match(got.off.deco, /line-through/, 'the label is struck through');
    assert.ok(Number(got.off.sample) < 1, `the line sample fades (opacity ${got.off.sample})`);
  });
});

// BF9.11 (BUG-80): roving focus between the boxes of a graph figure, driven with trusted keys. One model is chosen and held here: the
// ROVING BOX is the figure's tab stop (exactly one box has tabindex 0, the canvas has -1), Escape moves focus to the canvas, and the
// zoom keys keep working from a box because they bubble to the canvas.
const ROVING_HELPERS = `(function(){
  var svg = document.getElementById('arch'), sc = svg.parentNode;
  function rect(el){ var r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2 }; }
  window.__rv = function(){
    var a = document.activeElement;
    var stops = Array.prototype.map.call(sc.querySelectorAll('[tabindex="0"]'), function(e){ return e.dataset.id || e.dataset.group || e.tagName; });
    var nodes = Array.prototype.map.call(svg.querySelectorAll('.node'), function(n){ var r = rect(n.querySelector('.nb')); return { id: n.dataset.id, cx: r.cx, cy: r.cy }; });
    var c = rect(sc), cr = { l: c.l + sc.clientLeft, t: c.t + sc.clientTop }; cr.r = cr.l + sc.clientWidth; cr.b = cr.t + sc.clientHeight;
    var act = a && a.closest ? a.closest('.node') : null, ab = act ? rect(act.querySelector('.nb')) : null;
    return { stops: stops, canvasTabindex: sc.getAttribute('tabindex'), nodes: nodes, scrollY: window.scrollY, k: svg.getBoundingClientRect().width / svg.viewBox.baseVal.width,
      where: a === sc ? 'canvas' : (sc.contains(a) ? 'inside' : 'outside'), activeId: act ? act.dataset.id : null, activeIsNode: act === a,
      activeInside: ab ? ab.l >= cr.l - 0.5 && ab.r <= cr.r + 0.5 && ab.t >= cr.t - 0.5 && ab.b <= cr.b + 0.5 : null,
      selected: Array.prototype.map.call(svg.querySelectorAll('.node.sel'), function(x){ return x.dataset.id; }),
      order: Array.prototype.map.call(svg.querySelectorAll('.node'), function(n){ return n.dataset.id; }) };
  };
  window.__focusNode = function(id){ var n = svg.querySelector('.node[data-id="' + id + '"]'); n.focus({ preventScroll: true }); return document.activeElement === n; };
  return true;
})()`;
// the nearest box in a direction, by geometry: among the boxes whose centre lies in the 90 degree cone of that direction the one whose
// centre is closest (null when the cone is empty)
const nearestIn = (nodes, from, dir) => {
  let best = null;
  for (const n of nodes) {
    if (n.id === from.id) continue;
    const dx = n.cx - from.cx, dy = n.cy - from.cy;
    const inCone = dir === 'ArrowRight' ? dx > 0 && dx >= Math.abs(dy) : dir === 'ArrowLeft' ? dx < 0 && -dx >= Math.abs(dy) : dir === 'ArrowDown' ? dy > 0 && dy >= Math.abs(dx) : dy < 0 && -dy >= Math.abs(dx);
    if (!inCone) continue;
    const d = Math.hypot(dx, dy);
    if (!best || d < best.d - 1e-6) best = { id: n.id, d };
  }
  return best && best.id;
};

test('v112 a real browser, trusted keys: a graph figure is one tab stop (one roving box); arrows move focus to the nearest box in that direction, Home and End to the first and last, Enter and Space open the detail, + - 0 1 f still zoom, the camera reveals the focused box, Escape goes to the canvas', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  await withTrustedPage(clean, chrome, { width: 1280, height: 800 }, async (page) => {
    assert.equal(await page.eval(ROVING_HELPERS), true, 'the roving helpers installed');
    const rv = () => page.eval('__rv()'), cam = () => page.eval('__cam()');
    await page.eval('__toCanvas(60)');
    // one tab stop: exactly one box has tabindex 0, the canvas has -1 (it stays focusable by Escape and by a click)
    const s0 = await rv();
    assert.equal(s0.stops.length, 1, `exactly one element of the figure has tabindex 0: ${JSON.stringify(s0.stops)}`);
    assert.ok(s0.order.includes(s0.stops[0]), 'that element is a box of the graph');
    assert.equal(s0.canvasTabindex, '-1', 'the canvas is not a second tab stop');
    // Tab from before the figure enters at the roving box; the next Tab leaves the figure
    assert.ok(await page.eval('__focusCanvas()'));
    for (let i = 0; i < 12 && (await rv()).where !== 'outside'; i++) await press(page, 'Tab', MOD.shift);
    assert.equal((await rv()).where, 'outside', 'Shift+Tab from the canvas leaves the figure');
    let entered = null;
    for (let i = 0; i < 12 && !entered; i++) { await press(page, 'Tab'); const s = await rv(); if (s.where !== 'outside') entered = s; }
    assert.ok(entered, 'Tab reaches the figure');
    assert.equal(entered.where, 'inside', 'Tab enters the figure at a box, not at the canvas');
    assert.equal(entered.activeId, s0.stops[0], 'the box Tab enters at is the roving box');
    await press(page, 'Tab');
    assert.equal((await rv()).where, 'outside', 'the next Tab leaves the figure: one tab stop');
    await page.eval(`__focusNode(${JSON.stringify(s0.stops[0])})`);
    // arrows: focus moves to the nearest box in that direction; the roving tabindex follows; the page does not scroll
    let moved = 0;
    for (const dir of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'ArrowUp']) {
      const before = await rv(), from = before.nodes.find((n) => n.id === before.activeId);
      const want = nearestIn(before.nodes, from, dir);
      await press(page, dir);
      const after = await rv();
      assert.equal(after.scrollY, before.scrollY, `${dir}: the page did not scroll`);
      assert.equal(after.where, 'inside', `${dir}: focus stays in the figure`);
      assert.deepEqual(after.stops, [after.activeId], `${dir}: the focused box is the one box with tabindex 0`);
      if (want) { assert.equal(after.activeId, want, `${dir} from ${before.activeId} goes to the nearest box in that direction`); moved++; }
      else assert.equal(after.activeId, before.activeId, `${dir} from ${before.activeId}: nothing in that direction, focus stays`);
    }
    assert.ok(moved >= 6, `the arrow sequence moved focus ${moved} times`);
    // Enter and Space open the detail of the focused box
    const a1 = await rv();
    await press(page, 'Enter');
    const e1 = await rv();
    assert.deepEqual(e1.selected, [a1.activeId], 'Enter opens the detail of the focused box');
    assert.equal(e1.activeId, a1.activeId, 'Enter keeps focus on the box');
    await press(page, 'Home');
    const h = await rv();
    assert.equal(h.activeId, h.order[0], 'Home goes to the first box');
    assert.deepEqual(h.stops, [h.order[0]], 'Home moves the roving tabindex');
    await press(page, 'End');
    const en = await rv();
    assert.equal(en.activeId, en.order[en.order.length - 1], 'End goes to the last box');
    await press(page, ' ');
    const sp = await rv();
    assert.deepEqual(sp.selected, [en.activeId], 'Space opens the detail of the focused box');
    assert.equal(sp.scrollY, en.scrollY, 'Space does not scroll the page');
    // the zoom keys keep working from a box, and focus stays on it
    await press(page, '0');
    near((await rv()).k, 1, 0.002, 'key 0 from a box is 100%');
    await press(page, '+');
    const z1 = await rv();
    near(z1.k, 1.1, 0.002, 'key + from a box steps the zoom');
    assert.equal(z1.activeId, en.activeId, 'zooming keeps focus on the box');
    await press(page, '-'); await press(page, '-');
    near((await rv()).k, 0.9, 0.002, 'key - from a box steps the zoom');
    await press(page, '1');
    const fit = await cam();
    near(fit.k, V.fitScale(fit.natW, fit.natH, fit.cw, fit.ch), 0.005, 'key 1 from a box is Fit');
    await press(page, '0'); await press(page, 'f');
    const ff = await cam();
    near(ff.k, V.fitScale(ff.natW, ff.natH, ff.cw, ff.ch), 0.005, 'key f from a box is Fit');
    assert.equal((await rv()).activeId, en.activeId, 'Fit keeps focus on the box');
    // the camera reveals the focused box: zoomed in and scrolled away, every move brings the box into the visible canvas
    for (let i = 0; i < 30 && (await cam()).k < 2.5; i++) await press(page, '+');
    const big = await cam();
    assert.ok(big.k >= 2.5 && big.sw > big.cw + 200, `zoomed in the drawing overflows the canvas (k ${big.k})`);
    await page.eval('__scrollCanvas(0, 0)'); await page.frames(3);
    for (const key of ['End', 'Home', 'ArrowDown', 'ArrowRight', 'End', 'ArrowUp', 'ArrowLeft']) {
      await press(page, key); await page.frames(3);
      const s = await rv();
      assert.equal(s.activeInside, true, `after ${key} at ${Math.round(big.k * 100)}% the focused box ${s.activeId} is inside the visible canvas`);
    }
    // Escape: focus to the canvas (still the zoom keys' target); Tab from there goes back into the figure at the roving box
    await press(page, 'Escape');
    assert.equal((await rv()).where, 'canvas', 'Escape moves focus to the canvas');
    await press(page, '0');
    near((await rv()).k, 1, 0.002, 'key 0 on the canvas is 100%');
    await press(page, 'Tab');
    const back = await rv();
    assert.equal(back.where, 'inside', 'Tab from the canvas goes to the boxes');
    assert.equal(back.activeId, back.stops[0], 'and lands on the roving box');
    // parity: the focused box isolates its connections as a hover does (same classes), and a blur ends it
    await page.eval(`__focusNode(${JSON.stringify(back.stops[0])})`);
    const par = await page.eval(`(function(){ var svg = document.getElementById('arch'), f = svg.querySelector('.node:focus');
      return { focusing: svg.classList.contains('focusing'), hl: f ? f.classList.contains('hl') : null }; })()`);
    assert.deepEqual(par, { focusing: true, hl: true }, 'a focused box is isolated like a hovered one');
  });
});

test('v73 a real browser, trusted keys: in a grouped view the groups and count lines are boxes of the same roving focus (one tab stop); Enter opens a group and focus follows to a box inside it; Escape goes from there to the frame, then to the canvas; Enter on the frame closes the group and focus stays on its box', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  await withTrustedPage(grouped, chrome, { width: 1280, height: 800 }, async (page) => {
    assert.equal(await page.eval(ROVING_HELPERS), true, 'the roving helpers installed');
    const st = () => page.eval(`(function(){
      var svg = document.getElementById('arch'), sc = svg.parentNode, a = document.activeElement, open = svg.querySelector('.grp.open');
      var r = function(el){ var b = el.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; };
      var item = a && a.closest ? a.closest('.grp,.node,.edge.agg') : null, ob = open ? r(open.querySelector('.gb')) : null, ab = item ? r(item.querySelector('.nb,.gb,.agg-b') || item) : null;
      return { zeros: sc.querySelectorAll('[tabindex="0"]').length, canvasTabindex: sc.getAttribute('tabindex'), where: a === sc ? 'canvas' : (sc.contains(a) ? 'inside' : 'outside'),
        kind: item ? (item.classList.contains('node') ? 'node' : item.classList.contains('grp') ? (item.classList.contains('open') ? 'frame' : 'group') : 'line') : null,
        group: item && item.dataset.group || null, open: open ? open.dataset.group : null, expanded: item ? item.getAttribute('aria-expanded') : null,
        within: !!(ob && ab && item !== open && ab.l >= ob.l - 0.5 && ab.r <= ob.r + 0.5 && ab.t >= ob.t - 0.5 && ab.b <= ob.b + 0.5), scrollY: window.scrollY,
        groups: svg.querySelectorAll('.grp').length, lines: svg.querySelectorAll('.edge.agg').length };
    })()`);
    await page.eval('__toCanvas(60)');
    const s0 = await st();
    assert.ok(s0.groups > 1, `the grouped map draws closed groups (${s0.groups})`);
    assert.equal(s0.zeros, 1, 'one tab stop in a grouped figure: exactly one box has tabindex 0');
    assert.equal(s0.canvasTabindex, '-1', 'the canvas is no second tab stop');
    // Home is the first box; an arrow moves between boxes (groups and count lines included) and keeps one tab stop
    assert.ok(await page.eval(`document.querySelector('#arch .grp').focus(), document.activeElement.classList.contains('grp')`), 'a group box is focusable');
    await press(page, 'Home');
    assert.equal((await st()).kind, 'group', 'Home goes to the first box, a closed group');
    for (const key of ['ArrowRight', 'ArrowDown', 'ArrowDown', 'ArrowLeft']) {
      await press(page, key);
      const s = await st();
      assert.equal(s.zeros, 1, `after ${key} one box has tabindex 0`);
      assert.equal(s.where, 'inside', `after ${key} focus stays in the figure`);
    }
    // open a group from the keyboard: focus follows into it
    await page.eval(`document.querySelector('#arch .grp').focus()`);
    const gid = (await page.eval(`document.activeElement.dataset.group`));
    await press(page, 'Enter'); await page.frames(3);
    const o = await st();
    assert.equal(o.open, gid, 'Enter opened the group');
    assert.equal(o.kind, 'node', `focus follows into the opened group, onto one of its boxes (it is on a ${o.kind})`);
    assert.ok(o.within, 'that box lies inside the open frame');
    assert.equal(o.zeros, 1, 'still one tab stop');
    // Escape: to the frame, then to the canvas
    await press(page, 'Escape');
    const e1 = await st();
    assert.equal(e1.kind, 'frame', 'Escape inside an open group goes to its frame');
    assert.equal(e1.group, gid);
    await press(page, 'Escape');
    assert.equal((await st()).where, 'canvas', 'Escape on the frame goes to the canvas');
    // Enter on the frame closes the group; focus stays on that group's box
    await page.eval(`document.querySelector('#arch .grp.open').focus()`);
    await press(page, 'Enter'); await page.frames(3);
    const c = await st();
    assert.equal(c.open, null, 'Enter on the frame closed the group');
    assert.equal(c.kind, 'group', 'focus is on a closed group box');
    assert.equal(c.group, gid, 'the box of the group that was closed');
    assert.equal(c.zeros, 1, 'still one tab stop');
    // a count line is a box too: reach one by End when the view draws any, and it has the same focus isolation as a hover
    if (c.lines > 0) {
      await press(page, 'End');
      const l = await st();
      assert.equal(l.kind, 'line', 'End goes to the last box, a count line');
      assert.equal(l.zeros, 1);
      assert.equal(await page.eval(`document.getElementById('arch').classList.contains('focusing')`), true, 'a focused count line isolates its relation like a hover');
    }
  });
});

// BF9.14 (BUG-84-7q7): the overflow edge shade of a canvas was mixed from the foreground colour, so in the dark theme (light
// foreground) it showed as a light glow. A shade is a shadow: laid over the canvas surface it must come out darker than the
// surface, in both themes. Measured in a real browser on the resolved colours: the shade composited over the surface.
function edgeShadeProbe(out) {
  function rgba(c) {
    var n = c.match(/-?\d*\.?\d+(?:e-?\d+)?%?/g).map(function (x) { return x.slice(-1) === '%' ? parseFloat(x) / 100 : parseFloat(x); });
    if (/^color\(/.test(c)) return { r: n[0] * 255, g: n[1] * 255, b: n[2] * 255, a: n.length > 3 ? n[3] : 1 };
    return { r: n[0], g: n[1], b: n[2], a: n.length > 3 ? n[3] : 1 };
  }
  function lin(v) { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }
  function lum(c) { return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b); }
  var fig = document.querySelector('figure.cam');
  out.edge = { found: !!fig };
  if (!fig) return;
  ['light', 'dark'].forEach(function (theme) {
    document.documentElement.setAttribute('data-theme', theme);
    var p = document.createElement('i');
    p.style.cssText = 'position:absolute;width:1px;height:1px;background:var(--edge-shade);color:var(--surface)';
    fig.appendChild(p);
    var shade = rgba(getComputedStyle(p).backgroundColor), surface = rgba(getComputedStyle(p).color);
    fig.removeChild(p);
    var over = { r: shade.r * shade.a + surface.r * (1 - shade.a), g: shade.g * shade.a + surface.g * (1 - shade.a), b: shade.b * shade.a + surface.b * (1 - shade.a) };
    out.edge[theme] = { shade: shade, surface: surface, alpha: shade.a, surfaceLum: lum(surface), overLum: lum(over) };
  });
}

test('v74 a real browser: the overflow edge shade of a canvas is a visible shadow, darker than the canvas surface once laid over it, in the dark theme and in the light theme', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const probed = probeInBrowser(clean, chrome, `try { (${edgeShadeProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`);
  assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
  assert.ok(probed.edge.found, 'the page draws a figure.cam canvas');
  for (const theme of ['light', 'dark']) {
    const m = probed.edge[theme];
    assert.ok(m.alpha > 0.05, `${theme}: the edge shade is visible (alpha ${m.alpha})`);
    assert.ok(m.overLum < m.surfaceLum, `${theme}: the edge shade over the surface is darker than the surface (luminance ${m.overLum} vs ${m.surfaceLum}; shade ${JSON.stringify(m.shade)})`);
  }
});

// BF9.14: the pressed scale button (`.fig-scale .btn[data-scale][aria-pressed="true"]`) has its own hover rule; v27's list
// does not name it, so its hover is measured here in the same real-browser way (its own box, in the mirrored hover state).
test('v75 a real browser: the pressed zoom-row scale button changes its own computed style in the hover state', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const sel = '.fig-scale .btn[data-scale][aria-pressed="true"]';
  const page = clean.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify([{ sel }])}</script></body>`);
  // BF10.1 (BUG-100): which scale button reads pressed at the opening depends on the window (a narrow one opens fitted to the
  // panel, and the opening scale then equals neither Fit's nor 100%), so the probe presses one itself; both windows are measured.
  for (const win of ['1440,900', '640,800']) {
    const probed = probeInBrowser(page, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, win);
    assert.ok(!probed.probeError, `${win}: the probe threw: ${probed.probeError}`);
    const r = probed.parity[sel];
    assert.ok(r.found, `${win}: ${sel}: the page has no such control to measure`);
    assert.ok(r.hover.restored, `${win}: the probe left the control in a different state than it found it`);
    assert.ok(r.hover.n > 0, `${win}: ${sel} shows no computed-style change in the hover state`);
  }
});

test('v77 gesturemap: gestureZoom maps the cumulative gesture scale onto the start zoom, and a scale that is missing, zero, negative or not finite leaves the zoom alone', () => {
  assert.equal(typeof V.gestureZoom, 'function', 'the viewer exports gestureZoom');
  assert.equal(V.gestureZoom(1, 1), 1, 'scale 1 is no change');
  near(V.gestureZoom(1.5, 1.2), 1.8, 1e-12, 'the start zoom times the scale');
  near(V.gestureZoom(0.5, 0.5), 0.25, 1e-12, 'a pinch in from 50%');
  near(V.gestureZoom(V.gestureZoom(2, 1.5), 1 / 1.5), 2, 1e-12, 'a scale and its inverse return the start');
  for (const bad of [undefined, null, 0, -1, NaN, Infinity, '2', {}]) assert.equal(V.gestureZoom(1.5, bad), 1.5, `scale ${String(bad)} leaves the zoom at the start`);
});

// BF9.15 (BUG-85-7q7): Safari reports a trackpad pinch as gesturestart / gesturechange / gestureend with a cumulative `scale` (1 at the
// start) and the client point of the gesture. Chrome has no GestureEvent, so the page is driven with a plain Event that carries
// scale, clientX and clientY, the properties the handler may read and nothing else (no pageX, no offsetX, no target-relative point).
const GESTURE_HELPERS = `(function(){
  var sc = document.getElementById('arch').parentNode;
  window.__gesture = function(type, scale, x, y){
    var ev = new Event(type, { bubbles: true, cancelable: true });
    if (scale !== undefined) Object.defineProperty(ev, 'scale', { value: scale });
    if (x !== undefined) { Object.defineProperty(ev, 'clientX', { value: x }); Object.defineProperty(ev, 'clientY', { value: y }); }
    var notPrevented = sc.dispatchEvent(ev);
    return { notPrevented: notPrevented, defaultPrevented: ev.defaultPrevented };
  };
  return true;
})()`;

test('v76 gesturezoom: a real browser, synthetic Safari gesture events: gesturechange zooms the canvas about the gesture point by start k x scale, the range is clamped, gestureend finishes it, and none of it scrolls or zooms the page', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  await withTrustedPage(clean, chrome, { width: 1280, height: 800 }, async (page) => {
    assert.equal(await page.eval(GESTURE_HELPERS), true, 'the gesture helper installed');
    const cam = () => page.eval('__cam()');
    await page.eval('__toCanvas(60)');
    assert.ok(await page.eval('__focusCanvas()'));
    // 100%, then in to 150% so the drawing overflows and a point under the cursor can stay put
    for (const key of ['0', '+', '+', '+']) await press(page, key);
    await page.eval('__scrollCanvas((__cam().sw - __cam().cw) / 2, (__cam().sh - __cam().ch) / 2)'); await page.frames(3);
    const k0 = (await cam()).k;
    near(k0, 1.5, 0.002, 'the gesture starts from 150%');
    const n = await page.eval('__node()');
    assert.ok(n, 'a node is in view');
    // gesturestart is ours: default-prevented (Safari would zoom the page), and k does not move by itself
    const start = await page.eval(`__gesture('gesturestart', 1, ${n.x}, ${n.y})`);
    assert.equal(start.defaultPrevented, true, 'gesturestart is default-prevented');
    near((await cam()).k, k0, 1e-9, 'gesturestart alone does not zoom');
    // gesturechange: k = k0 x scale (scale is cumulative since the start), the node under the gesture point stays under it
    const before = await cam();
    const ch = await page.eval(`__gesture('gesturechange', 1.2, ${n.x}, ${n.y})`);
    assert.equal(ch.defaultPrevented, true, 'gesturechange is default-prevented');
    await page.frames(2);
    const a = await cam(), at = await page.eval(`__nodeAt(${JSON.stringify(n.id)})`);
    near(a.k, k0 * 1.2, 0.002 * 1.2, 'scale 1.2 multiplies the start k by 1.2');
    assert.ok(Math.hypot(at.x - n.x, at.y - n.y) < 1.5, `the node under the gesture point moved (${at.x - n.x}, ${at.y - n.y})`);
    assert.equal(a.readout, Math.round(a.k * 100) + '%', 'the readout shows the zoom');
    assert.equal(a.scrollY, before.scrollY, 'the page did not scroll');
    assert.equal(a.vv, 1, 'the page did not zoom');
    // a second change is relative to the START of the gesture, not to the previous change
    await page.eval(`__gesture('gesturechange', 0.8, ${n.x}, ${n.y})`); await page.frames(2);
    const b = await cam(), at2 = await page.eval(`__nodeAt(${JSON.stringify(n.id)})`);
    near(b.k, k0 * 0.8, 0.002 * 0.8, 'scale 0.8 after 1.2 is 0.8 x the start k, not 0.96 x the previous k');
    assert.ok(Math.hypot(at2.x - n.x, at2.y - n.y) < 1.5, `zooming out: the node under the gesture point moved (${at2.x - n.x}, ${at2.y - n.y})`);
    // the range: a huge scale stops at the top, a tiny one at the floor, and the node still holds at the top
    await page.eval(`__gesture('gesturechange', 100, ${n.x}, ${n.y})`); await page.frames(2);
    const hi = await cam();
    near(hi.k, V.clampScale(1e9, 0.25), 1e-9, 'a huge scale stops at 400%');
    await page.eval(`__gesture('gesturechange', 0.0001, ${n.x}, ${n.y})`); await page.frames(2);
    const lo = await cam();
    near(lo.k, V.minScale(lo.natW, lo.natH, lo.cw, lo.ch), 1e-9, 'a tiny scale stops at the zoom floor');
    assert.ok(lo.k <= 0.25 + 1e-9 && lo.k > 0, `the floor is at most 25% (${lo.k})`);
    // a scale the browser cannot give (missing, zero, NaN, negative) is no zoom and no error
    for (const bad of [undefined, 0, NaN, -1]) {
      const k = (await cam()).k;
      await page.eval(`__gesture('gesturechange', ${bad === undefined ? 'undefined' : String(bad)}, ${n.x}, ${n.y})`); await page.frames(1);
      const kk = (await cam()).k;
      assert.ok(Number.isFinite(kk) && kk > 0, `scale ${bad}: k stays a positive number (${kk})`);
      assert.ok(kk === k || Math.abs(kk - lo.k) < 1e-9 || Math.abs(kk - k0) < 1e-9, `scale ${bad}: k is unchanged or at the start k, not a jump (${k} -> ${kk})`);
    }
    // gestureend is ours too, and ends the gesture: a change after it zooms nothing
    const end = await page.eval(`__gesture('gestureend', 1, ${n.x}, ${n.y})`);
    assert.equal(end.defaultPrevented, true, 'gestureend is default-prevented');
    const kEnd = (await cam()).k;
    await page.eval(`__gesture('gesturechange', 2, ${n.x}, ${n.y})`); await page.frames(2);
    near((await cam()).k, kEnd, 1e-9, 'a gesturechange with no gesture in progress does not zoom');
    // and the next gesture starts from the k it finds
    await page.eval(`__gesture('gesturestart', 1, ${n.x}, ${n.y})`);
    await page.eval(`__gesture('gesturechange', 1.1, ${n.x}, ${n.y})`); await page.frames(2);
    near((await cam()).k, Math.min(4, kEnd * 1.1), 0.002 * kEnd, 'the next gesture starts from the current k');
    await page.eval(`__gesture('gestureend', 1.1, ${n.x}, ${n.y})`);
  });
});

// BF9.28 (BUG-85-7q7, BF9-R3): v76 is a real-browser case and skips without Chrome, and v77 tests only the pure gestureZoom. This case
// runs everywhere: the real viewer script on the minimal DOM stub (flowRig with a canvas), the gesture listeners wireCamera put on
// the canvas reached through the stub's recorded handlers, fed fake events that carry scale, clientX, clientY and preventDefault.
test('v88 gesturestub: on a DOM stub with no browser, the canvas gets gesturestart, gesturechange and gestureend listeners; start and end are default-prevented, a change zooms the figure by start k x scale, a bad scale or a change with no gesture zooms nothing', () => {
  const r = flowRig(viewerScriptOf(clean), clean, { canvas: true });
  const { canvas, svg } = r;
  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) assert.equal((canvas.listeners[type] || []).length, 1, `the canvas has one ${type} listener`);
  assert.ok(svg.__k > 0 && isFinite(svg.__k), `the stub figure was drawn at a scale (k=${svg.__k})`);
  // a fake event: only scale, clientX, clientY and preventDefault, the properties the handlers may read
  const fire = (type, scale, x = 300, y = 200) => {
    const ev = { type, scale, clientX: x, clientY: y, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    canvas.dispatch(type, ev);
    return ev;
  };
  const k0 = svg.__k;
  // a change before any start zooms nothing (the pinch belongs to a gesture in progress), but is still ours: default-prevented
  const stray = fire('gesturechange', 1.1);
  assert.equal(stray.defaultPrevented, true, 'a stray gesturechange is default-prevented');
  near(svg.__k, k0, 1e-12, 'a gesturechange with no gesture in progress does not zoom');
  // start: default-prevented (Safari would zoom the page), and k does not move by itself
  assert.equal(fire('gesturestart', 1).defaultPrevented, true, 'gesturestart is default-prevented');
  near(svg.__k, k0, 1e-12, 'gesturestart alone does not zoom');
  // change: k = start k x cumulative scale, as a free zoom
  const hi = V.ZOOM_MAX;
  const target = Math.min(hi, k0 * 1.2);
  assert.equal(fire('gesturechange', 1.2).defaultPrevented, true, 'gesturechange is default-prevented');
  near(svg.__k, target, 1e-9, 'gesturechange zooms by the scale from the start');
  assert.equal(svg.__scale, 'manual', 'a pinch is a free zoom');
  // a second change is relative to the START of the gesture, not to the previous change
  fire('gesturechange', 0.9);
  near(svg.__k, k0 * 0.9, 1e-9, 'a second change is relative to the start k, not to the previous change');
  // a scale that is not a positive finite number maps to the gesture's start k (gestureZoom): the pinch is not applied
  for (const bad of [undefined, null, 0, -1, NaN, Infinity, '2']) { fire('gesturechange', 0.9); fire('gesturechange', bad); near(svg.__k, k0, 1e-9, `scale ${String(bad)} returns k to the gesture's start`); }
  fire('gesturechange', 1.2);
  const kHeld = svg.__k;
  // end: default-prevented, and it ends the gesture, so a later change zooms nothing
  assert.equal(fire('gestureend', 1).defaultPrevented, true, 'gestureend is default-prevented');
  fire('gesturechange', 2);
  near(svg.__k, kHeld, 1e-12, 'a gesturechange after gestureend does not zoom');
  // the next gesture starts from the k it finds
  fire('gesturestart', 1); fire('gesturechange', 1.1);
  near(svg.__k, Math.min(hi, kHeld * 1.1), 1e-9, 'the next gesture starts from the current k');
  fire('gestureend', 1.1);
});

// BF9.16 (BUG-86-7q7): the print rules set the drawing to the page width, so a small drawing (3 nodes, a few hundred layout px wide)
// was blown up to fill the page. A printed drawing is capped at its own layout width (one layout unit is one CSS pixel) and a
// wider one is still fitted to the page.
// (smallModel, defined earlier, opens on a view of four components in one zone)
test('v78 a real browser in print media: a small view is drawn no wider than its layout width (not stretched to the page), and a wide view is still fitted to the page column at its own aspect ratio', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const sm = smallModel();
  const small = renderHtml({ model: sm, layout: await layoutModel(sm), mode: 'clean' });
  const probe = `(function(){
    var svg = document.getElementById('arch'), sc = svg.parentNode, vb = svg.viewBox.baseVal, s = svg.getBoundingClientRect();
    return { w: s.width, h: s.height, natW: vb.width, natH: vb.height, cw: sc.getBoundingClientRect().width };
  })()`;
  const inPrint = async (html) => withTrustedPage(html, chrome, { width: 1280, height: 800 }, async (page) => {
    await page.send('Emulation.setEmulatedMedia', { media: 'print' });
    await page.frames(3);
    return page.eval(probe);
  });
  const s = await inPrint(small);
  assert.ok(s.natW < s.cw - 100, `the small drawing (${s.natW}px) is narrower than the page column (${s.cw}px), so the test can tell stretched from capped`);
  assert.ok(s.w <= s.natW + 1, `in print the small drawing is ${s.w}px wide, wider than its layout width ${s.natW}px (stretched to the page)`);
  near(s.w / s.h, s.natW / s.natH, 0.02, 'the capped drawing keeps its aspect ratio');
  const w = await inPrint(clean);
  assert.ok(w.natW > w.cw, `the golden view (${w.natW}px) is wider than the page column (${w.cw}px), so it must be fitted`);
  assert.ok(w.w <= w.cw + 1, `in print the wide drawing (${w.w}px) is wider than the page column (${w.cw}px)`);
  assert.ok(w.w >= w.cw - 2, `in print the wide drawing (${w.w}px) is not fitted to the page column (${w.cw}px)`);
  near(w.w / w.h, w.natW / w.natH, 0.02, 'the fitted drawing keeps its aspect ratio');
});

// BF9.16: the print rule sits in viewer.css next to the control rules; every control the sheet gives a hover rule (and the pressed
// scale button) still changes its own box in the hover state, .ent, .node and .grp in the focus state too.
test('v79 a real browser at 1280x800: every control with a hover rule (#qres li, .btn, .ent, .evchip, .fld, .grp, .ilink, .lnk, .node, .opb, .tab, a, nav.sections .navtab) and the pressed zoom-row scale button changes its own box in the hover state; .ent, .node and .grp in the focus state', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const pressed = '.fig-scale .btn[data-scale][aria-pressed="true"]';
  const focusOwed = ['.ent:not(.sel)', '.node:not(.sel)', '.grp[aria-expanded="false"]'];
  const hoverOwed = [...PARITY_CONTROLS.map((c) => c.sel), 'a', '.grp[aria-expanded="false"]', pressed];
  const probe = (page, controls) => {
    const p = page.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
    const probed = probeInBrowser(p, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, '1280,800');
    assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
    return probed.parity;
  };
  const res = { ...probe(internal, [...PARITY_CONTROLS, PARITY_ANCHORS, { sel: pressed }]), ...probe(grouped, [{ sel: '.grp[aria-expanded="false"]' }]) };
  for (const sel of [...hoverOwed, ...focusOwed]) {
    const r = res[sel];
    assert.ok(r && r.found, `${sel}: the page has no such control to measure`);
    assert.ok(r.hover.restored, `${sel}: the probe left the control in a different state than it found it`);
    if (hoverOwed.includes(sel)) assert.ok(r.hover.n > 0, `${sel} (${r.picked}) shows no change of its own box in the hover state: ${JSON.stringify(r.hover.sample)}`);
    if (focusOwed.includes(sel)) assert.ok(r.focusable && r.focus.n > 0, `${sel} (${r.picked}) shows no change of its own box in the focus state`);
  }
});

// BF9.18 (BUG-88-7q7): the zoom row floats over the canvas corner, so the drawing started under it. The canvas reserves a band as high as
// the row (measured from the row, at the top of every figure), the drawing sits outside it at the
// opening position, and Fit shows the whole drawing outside it too. Measured on every figure the page draws, at two window sizes.
const TOOLBAR_HELPERS = `(function(){
  function rect(el){ var r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; }
  function meets(a, b){ return a.l < b.r - 0.5 && a.r > b.l + 0.5 && a.t < b.b - 0.5 && a.b > b.t + 0.5; }
  function keyOf(s){ return s.id || s.getAttribute('aria-label'); }
  // the figures the page shows now (a hidden panel has a canvas with no width)
  window.__tbShown = function(){
    return Array.prototype.filter.call(document.querySelectorAll('figure.cam .fig-scroll svg'), function(s){ return s.parentNode.clientWidth > 0; }).map(keyOf);
  };
  window.__tb = function(key, scale){
    var svg = Array.prototype.filter.call(document.querySelectorAll('figure.cam .fig-scroll svg'), function(s){ return keyOf(s) === key && s.parentNode.clientWidth > 0; })[0];
    var sc = svg.parentNode, fig = svg.closest('figure'), bar = fig.querySelector('.fig-scale');
    if (scale) bar.querySelector('[data-scale="' + scale + '"]').click();
    sc.scrollTop = 0; sc.scrollLeft = 0; sc.dispatchEvent(new Event('scroll'));
    var b = rect(bar), c = rect(sc), s = rect(svg), hits = [];
    var port = { l: c.l + sc.clientLeft, t: c.t + sc.clientTop }; port.r = port.l + sc.clientWidth; port.b = port.t + sc.clientHeight;
    Array.prototype.forEach.call(svg.querySelectorAll('rect, text, path, circle, ellipse'), function(el){
      var r = rect(el); if (r.r - r.l < 0.5 && r.b - r.t < 0.5) return;
      if (meets(r, b)) hits.push((el.tagName + '.' + (el.getAttribute('class') || '') + ' ' + (el.textContent || '').slice(0, 24)).trim());
    });
    return { bar: b, port: port, svg: s, hits: hits.slice(0, 6), nHits: hits.length };
  };
  return true;
})()`;

test('v80 a real browser at 1280x800 and 1920x1080: at the opening position and after Fit, no box or label of any figure meets the zoom row; the drawing sits clear of it and Fit shows the whole drawing', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  for (const [width, height] of [[1280, 800], [1920, 1080]]) {
    await withViewPage(clean, chrome, { width, height }, async (page) => {
      assert.equal(await page.eval(TOOLBAR_HELPERS), true, 'the toolbar helpers installed');
      const tabs = await page.eval(`Array.prototype.map.call(document.querySelectorAll('#navlist [data-tab]'), function(b){ return b.dataset.tab; })`);
      const seen = [];
      const check = async (where, scale) => {
        for (const key of await page.eval('__tbShown()')) {
          const m = await page.eval(`__tb(${JSON.stringify(key)}, ${JSON.stringify(scale)})`);
          const w = `${width}x${height} ${where} ${key}${scale ? ' after ' + scale : ' at the opening position'}`;
          seen.push(key);
          assert.equal(m.nHits, 0, `${w}: ${m.nHits} drawn elements meet the zoom row (${m.hits.join('; ')}); row ${JSON.stringify(m.bar)}, drawing ${JSON.stringify(m.svg)}`);
          // the band is as high as the row: the drawing starts below it
          assert.ok(m.svg.t >= m.bar.b - 0.5, `${w}: the drawing starts at ${m.svg.t}, above the row's bottom ${m.bar.b}`);
          if (scale === 'fit') {
            assert.ok(m.svg.l >= m.port.l - 1 && m.svg.r <= m.port.r + 1, `${w}: Fit leaves the drawing wider than the canvas (${m.svg.l}..${m.svg.r} in ${m.port.l}..${m.port.r})`);
            assert.ok(m.svg.t >= m.port.t - 1 && m.svg.b <= m.port.b + 1, `${w}: Fit leaves the drawing taller than the canvas (${m.svg.t}..${m.svg.b} in ${m.port.t}..${m.port.b})`);
          }
        }
      };
      for (const tab of tabs) {
        await page.eval(`__nav(${JSON.stringify(tab)})`); await page.frames(3);
        const views = tab === 'architecture' ? await page.eval('__views()') : [];
        for (const v of views.length ? views : [null]) {
          if (v) { await page.eval(`__view(${JSON.stringify(v)})`); await page.frames(3); }
          await check(`${tab}${v ? '/' + v : ''}`, null);
          await check(`${tab}${v ? '/' + v : ''}`, 'fit');
        }
      }
      assert.ok(seen.length >= 3, `${width}x${height}: the test measured ${seen.length} figures (${seen.join(', ')})`);
    });
  }
});

// BF9.18 touches viewer.css: the state parity of every control the sheet gives a hover rule, measured at the large window with the
// v27 probe (v79 does it at 1280x800), the pressed zoom-row scale button included; .ent, .node and .grp in the focus state too.
test('v81 a real browser at 1920x1080: every control with a hover rule (#qres li, .btn, .ent, .evchip, .fld, .grp, .ilink, .lnk, .node, .opb, .tab, a, nav.sections .navtab) and the pressed zoom-row scale button changes its own box in the hover state; .ent, .node and .grp in the focus state', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const pressed = '.fig-scale .btn[data-scale][aria-pressed="true"]';
  const focusOwed = ['.ent:not(.sel)', '.node:not(.sel)', '.grp[aria-expanded="false"]'];
  const hoverOwed = [...PARITY_CONTROLS.map((c) => c.sel), 'a', '.grp[aria-expanded="false"]', pressed];
  const probe = (page, controls) => {
    const p = page.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
    const probed = probeInBrowser(p, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, '1920,1080');
    assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
    return probed.parity;
  };
  const res = { ...probe(internal, [...PARITY_CONTROLS, PARITY_ANCHORS, { sel: pressed }]), ...probe(grouped, [{ sel: '.grp[aria-expanded="false"]' }]) };
  for (const sel of [...hoverOwed, ...focusOwed]) {
    const r = res[sel];
    assert.ok(r && r.found, `${sel}: the page has no such control to measure`);
    assert.ok(r.hover.restored, `${sel}: the probe left the control in a different state than it found it`);
    if (hoverOwed.includes(sel)) assert.ok(r.hover.n > 0, `${sel} (${r.picked}) shows no change of its own box in the hover state: ${JSON.stringify(r.hover.sample)}`);
    if (focusOwed.includes(sel)) assert.ok(r.focusable && r.focus.n > 0, `${sel} (${r.picked}) shows no change of its own box in the focus state`);
  }
});

// BF9.19 (BUG-89-7q7): opening the map at a section hash (file://...archmap.html#architecture) left the header half scrolled away above the
// sticky nav - a dark band across the top of the window - because the page reserved 64px under the window top for the sticky nav,
// which is about 41px high and is not stuck yet at that scroll position. The reserve is the nav's own height now, so the section
// lands just below the nav with the nav stuck at the top of the window and the header scrolled off. Real browser, each tab's hash.
const HASH_PANELS = ['architecture', 'er', 'crud', 'sequences', 'deployment', 'trust', 'issues'];
const HASH_PROBE = `(function(){
  function rect(el){ var r = el.getBoundingClientRect(); return { t: r.top, b: r.bottom, l: r.left, r: r.right }; }
  var id = decodeURIComponent(location.hash.slice(1)), sec = document.getElementById(id), nav = document.querySelector('nav.sections');
  if (!sec) return { id: id, found: false };
  var h = sec.querySelector('h2') || sec, nr = rect(nav), hr = rect(h), sr = rect(sec), hd = rect(document.querySelector('header.top'));
  function within(el, ancestors){ return ancestors.some(function(a){ return a && a.contains(el); }); }
  // what is painted over the part of the window above the section: nothing but the nav and, if it has not all scrolled off, the header
  var over = [];
  [2, nr.t + 2, (nr.t + nr.b) / 2, nr.b - 2].forEach(function(y){
    [20, 200, 640, 1000].forEach(function(x){
      var e = document.elementFromPoint(x, y);
      if (y <= nr.b && !within(e, [nav, document.querySelector('header.top')])) over.push(x + ',' + y + ':' + (e && e.tagName + '.' + e.className));
    });
  });
  var mid = document.elementFromPoint((hr.l + hr.r) / 2 < 0 ? 40 : Math.min(hr.l + 40, 1200), (hr.t + hr.b) / 2);
  return { id: id, found: true, hidden: sec.hidden, y: window.scrollY, max: document.documentElement.scrollHeight - window.innerHeight,
    nav: nr, head: hr, sec: sr, header: hd, over: over, headCovered: !(mid && h.contains(mid)),
    stuck: getComputedStyle(nav).position === 'sticky' };
})()`;
test('v82 a real browser at 1280x800: opening the map at each tab hash lands the section just below the stuck sticky nav, its heading at or below the nav, no band of the header above the nav and nothing laid over it', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const dir = mkdtempSync(join(tmpdir(), 'archmap-hash-'));
  const file = join(dir, 'page.html');
  writeFileSync(file, internal);
  const seen = [];
  try {
    for (const id of HASH_PANELS) {
      const page = await openPage(chrome, pathToFileURL(file).href + '#' + id, { width: 1280, height: 800 });
      try {
        // the hash scroll may be smooth: wait until the scroll position has held still
        let last = -1, still = 0;
        for (let i = 0; i < 100 && still < 8; i++) { await page.frames(2); const y = await page.eval('window.scrollY'); still = y === last ? still + 1 : 0; last = y; }
        const r = await page.eval(HASH_PROBE);
        assert.ok(r.found, `#${id}: the page has no such section`);
        if (r.hidden) continue; // a tab this build does not offer falls back to the first one
        seen.push(id);
        const at = `#${id} at 1280x800 (scrollY ${r.y}, nav ${r.nav.t.toFixed(1)}..${r.nav.b.toFixed(1)}, section top ${r.sec.t.toFixed(1)}, heading top ${r.head.t.toFixed(1)}, header ${r.header.t.toFixed(1)}..${r.header.b.toFixed(1)})`;
        assert.ok(r.stuck, 'the section nav is sticky');
        assert.ok(r.head.t >= r.nav.b - 0.5, `${at}: the heading starts at or below the bottom of the nav`);
        assert.deepEqual(r.over, [], `${at}: something other than the nav and header is painted across the top of the window`);
        assert.ok(!r.headCovered, `${at}: the heading is covered by another element`);
        if (r.y < r.max - 1) {
          assert.ok(Math.abs(r.nav.t) <= 0.5, `${at}: the nav is stuck at the top of the window (not left under a band of the header)`);
          assert.ok(r.header.b <= 0.5, `${at}: the header is scrolled off, none of it shows above the nav`);
          assert.ok(Math.abs(r.sec.t - r.nav.b) <= 1, `${at}: the section starts just below the nav, not a gap of ${(r.sec.t - r.nav.b).toFixed(1)}px under it`);
        }
      } finally { await page.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.ok(seen.length >= 5, `the test measured ${seen.length} tab hashes (${seen.join(', ')})`);
});

// BF9.21 (BUG-91-7q7): the ER figure had every entity at tabindex 0 (20-odd tab stops). It takes the model of the graph figures (v112): one
// roving entity is the tab stop, the canvas is -1, the arrows move to the nearest entity in that direction, Home and End to the first and
// last, Enter and Space open the detail, Escape goes to the canvas. The sequence figure is one stop already (its svg, messages at -1, arrows
// step the messages); deployment and trust are graph panes, so v112 and v73 hold for them.
test('v84 a real browser, trusted keys: the ER figure is one tab stop (one roving entity); arrows move focus to the nearest entity in that direction, Home and End to the first and last, Enter and Space open the detail, Escape goes to the canvas', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  await withTrustedPage(clean, chrome, { width: 1280, height: 800 }, async (page) => {
    await page.eval(`document.querySelector('#navlist [data-tab="er"]').click()`); await page.frames(3);
    assert.equal(await page.eval(`(function(){
      var svg = document.getElementById('ersvg'), sc = svg.parentNode;
      function rect(el){ var r = el.getBoundingClientRect(); return { cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2 }; }
      window.__er = function(){
        var a = document.activeElement, act = a && a.closest ? a.closest('.ent') : null;
        return { stops: Array.prototype.map.call(sc.querySelectorAll('[tabindex="0"]'), function(e){ return e.dataset.entity || e.tagName; }),
          all: svg.querySelectorAll('.ent').length, canvasTabindex: sc.getAttribute('tabindex'), scrollY: window.scrollY,
          where: a === sc ? 'canvas' : (sc.contains(a) ? 'inside' : 'outside'), activeId: act ? act.dataset.entity : null, onEnt: act === a,
          nodes: Array.prototype.map.call(svg.querySelectorAll('.ent'), function(e){ var r = rect(e.querySelector('.eb')); return { id: e.dataset.entity, cx: r.cx, cy: r.cy }; }),
          order: Array.prototype.map.call(svg.querySelectorAll('.ent'), function(e){ return e.dataset.entity; }),
          selected: Array.prototype.map.call(svg.querySelectorAll('.ent.sel'), function(e){ return e.dataset.entity; }),
          focusing: svg.classList.contains('focusing'), hl: act ? act.classList.contains('hl') : null };
      };
      window.__erTop = function(){ window.scrollTo({ top: window.scrollY + sc.getBoundingClientRect().top - 60, behavior: 'instant' }); return true; };
      window.__erFocusCanvas = function(){ sc.focus({ preventScroll: true }); return document.activeElement === sc; };
      window.__erFocus = function(id){ var e = svg.querySelector('.ent[data-entity="' + id + '"]'); e.focus({ preventScroll: true }); return document.activeElement === e; };
      return true; })()`), true, 'the ER helpers installed');
    const er = () => page.eval('__er()');
    await page.eval('__erTop()');
    const s0 = await er();
    assert.ok(s0.all >= 5, `the ER draws the golden's entities (${s0.all})`);
    assert.equal(s0.stops.length, 1, `exactly one element of the ER figure has tabindex 0, not one per entity: ${JSON.stringify(s0.stops)}`);
    assert.ok(s0.order.includes(s0.stops[0]), 'that element is an entity');
    assert.equal(s0.canvasTabindex, '-1', 'the ER canvas is no second tab stop');
    // Tab enters the figure at the roving entity; the next Tab leaves it
    assert.ok(await page.eval('__erFocusCanvas()'));
    for (let i = 0; i < 12 && (await er()).where !== 'outside'; i++) await press(page, 'Tab', MOD.shift);
    assert.equal((await er()).where, 'outside', 'Shift+Tab from the canvas leaves the figure');
    let entered = null;
    for (let i = 0; i < 12 && !entered; i++) { await press(page, 'Tab'); const s = await er(); if (s.where !== 'outside') entered = s; }
    assert.ok(entered, 'Tab reaches the ER figure');
    assert.equal(entered.where, 'inside', 'Tab enters at an entity, not at the canvas');
    assert.equal(entered.activeId, s0.stops[0], 'the entity Tab enters at is the roving entity');
    await press(page, 'Tab');
    assert.equal((await er()).where, 'outside', 'the next Tab leaves the figure: one tab stop');
    await page.eval(`__erFocus(${JSON.stringify(s0.stops[0])})`);
    // arrows: nearest entity in that direction; the roving tabindex follows; the page does not scroll
    let moved = 0;
    for (const dir of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'ArrowUp']) {
      const before = await er(), from = before.nodes.find((n) => n.id === before.activeId);
      const want = nearestIn(before.nodes, from, dir);
      await press(page, dir);
      const after = await er();
      assert.equal(after.scrollY, before.scrollY, `${dir}: the page did not scroll`);
      assert.equal(after.where, 'inside', `${dir}: focus stays in the figure`);
      assert.deepEqual(after.stops, [after.activeId], `${dir}: the focused entity is the one with tabindex 0`);
      if (want) { assert.equal(after.activeId, want, `${dir} from ${before.activeId} goes to the nearest entity in that direction`); moved++; }
      else assert.equal(after.activeId, before.activeId, `${dir} from ${before.activeId}: nothing in that direction, focus stays`);
    }
    assert.ok(moved >= 4, `the arrow sequence moved focus ${moved} times`);
    // a focused entity isolates its relations as a hover does
    const par = await er();
    assert.deepEqual([par.focusing, par.hl], [true, true], 'a focused entity is isolated like a hovered one');
    // Home and End; Enter and Space open the detail of the focused entity
    await press(page, 'Home');
    const h = await er();
    assert.equal(h.activeId, h.order[0], 'Home goes to the first entity');
    assert.deepEqual(h.stops, [h.order[0]], 'Home moves the roving tabindex');
    await press(page, 'End');
    const en = await er();
    assert.equal(en.activeId, en.order[en.order.length - 1], 'End goes to the last entity');
    await press(page, 'Enter');
    const e1 = await er();
    assert.deepEqual(e1.selected, [en.activeId], 'Enter opens the detail of the focused entity');
    assert.equal(e1.activeId, en.activeId, 'Enter keeps focus on the entity');
    await press(page, 'Home'); await press(page, ' ');
    const sp = await er();
    assert.deepEqual(sp.selected, [sp.order[0]], 'Space opens the detail of the focused entity');
    assert.equal(sp.scrollY, e1.scrollY, 'Space does not scroll the page');
    // Escape: focus to the canvas; Tab from there goes back to the roving entity
    await press(page, 'Escape');
    assert.equal((await er()).where, 'canvas', 'Escape moves focus to the canvas');
    await press(page, 'Tab');
    const back = await er();
    assert.equal(back.where, 'inside', 'Tab from the canvas goes to the entities');
    assert.equal(back.activeId, back.stops[0], 'and lands on the roving entity');
  });
});

// BF9.19 touches viewer.css (scroll-padding-top of the page): the state parity of every control the sheet gives a hover rule, measured
// at the 1366x768 laptop window with the v27 probe (v79 does it at 1280x800, v81 at 1920x1080); .ent, .node and .grp in the focus state too.
test('v83 a real browser at 1366x768: every control with a hover rule (#qres li, .btn, .ent, .evchip, .fld, .grp, .ilink, .lnk, .node, .opb, .tab, a, nav.sections .navtab) and the pressed zoom-row scale button changes its own box in the hover state; .ent, .node and .grp in the focus state', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const pressed = '.fig-scale .btn[data-scale][aria-pressed="true"]';
  const focusOwed = ['.ent:not(.sel)', '.node:not(.sel)', '.grp[aria-expanded="false"]'];
  const hoverOwed = [...PARITY_CONTROLS.map((c) => c.sel), 'a', '.grp[aria-expanded="false"]', pressed];
  const probe = (page, controls) => {
    const p = page.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
    const probed = probeInBrowser(p, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, '1366,768');
    assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
    return probed.parity;
  };
  const res = { ...probe(internal, [...PARITY_CONTROLS, PARITY_ANCHORS, { sel: pressed }]), ...probe(grouped, [{ sel: '.grp[aria-expanded="false"]' }]) };
  for (const sel of [...hoverOwed, ...focusOwed]) {
    const r = res[sel];
    assert.ok(r && r.found, `${sel}: the page has no such control to measure`);
    assert.ok(r.hover.restored, `${sel}: the probe left the control in a different state than it found it`);
    if (hoverOwed.includes(sel)) assert.ok(r.hover.n > 0, `${sel} (${r.picked}) shows no change of its own box in the hover state: ${JSON.stringify(r.hover.sample)}`);
    if (focusOwed.includes(sel)) assert.ok(r.focusable && r.focus.n > 0, `${sel} (${r.picked}) shows no change of its own box in the focus state`);
  }
});

// BF9.23 (BUG-94-7q7): a link to an issue card (an ilink in a detail, or file://...archmap.html#issue-NF-06) landed the card about 70px
// under the sticky nav: .finding carried scroll-margin-top:70px on top of the page's scroll-padding-top (the nav's own height,
// BF9.19). The reserve is counted once. Real browser: following each link puts the card's top within 4px below the bottom of the nav.
const CARD_PROBE = `(function(){
  var id = decodeURIComponent(location.hash.slice(1)), card = document.getElementById(id), nav = document.querySelector('nav.sections');
  if (!card) return { id: id, found: false };
  var c = card.getBoundingClientRect(), n = nav.getBoundingClientRect();
  return { id: id, found: true, y: window.scrollY, max: document.documentElement.scrollHeight - window.innerHeight,
    cardTop: c.top, navTop: n.top, navBottom: n.bottom, stuck: getComputedStyle(nav).position === 'sticky',
    margin: getComputedStyle(card).scrollMarginTop };
})()`;
test('v85 a real browser at 1280x800: following a link to an issue card (opening the hash, and clicking an in-page link) puts its top within 4px below the sticky nav', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const dir = mkdtempSync(join(tmpdir(), 'archmap-card-'));
  const file = join(dir, 'page.html');
  writeFileSync(file, internal);
  const settle = async (page) => { let last = -1, still = 0; for (let i = 0; i < 100 && still < 8; i++) { await page.frames(2); const y = await page.eval('window.scrollY'); still = y === last ? still + 1 : 0; last = y; } };
  const check = (r, how) => {
    const at = `${how} #${r.id} (scrollY ${r.y}/${r.max}, nav ${r.navTop.toFixed(1)}..${r.navBottom.toFixed(1)}, card top ${r.cardTop.toFixed(1)}, scroll-margin-top ${r.margin})`;
    assert.ok(r.found, `${how}: the page has no such card`);
    assert.ok(r.stuck, `${at}: the section nav is sticky`);
    if (r.y >= r.max - 1) return false; // the page ends before the card can reach the nav: nothing to measure
    assert.ok(r.cardTop >= r.navBottom - 0.5, `${at}: the card starts at or below the bottom of the nav`);
    assert.ok(r.cardTop - r.navBottom <= 4, `${at}: the card starts ${(r.cardTop - r.navBottom).toFixed(1)}px under the nav, more than 4px`);
    return true;
  };
  let measured = 0;
  try {
    for (const id of ['NF-01', 'NF-03']) {
      const page = await openPage(chrome, pathToFileURL(file).href + '#issue-' + id, { width: 1280, height: 800 });
      try { await settle(page); if (check(await page.eval(CARD_PROBE), 'opening')) measured++; } finally { await page.close(); }
    }
    // an in-page link to a card, from the panel itself
    const page = await openPage(chrome, pathToFileURL(file).href + '#issues', { width: 1280, height: 800 });
    try {
      await settle(page);
      const href = await page.eval(`(function(){ var a = document.createElement('a'); a.setAttribute('href', '#issue-NF-04'); document.body.appendChild(a); a.click(); return a.getAttribute('href'); })()`);
      assert.equal(href, '#issue-NF-04', 'an in-page link to an issue card was followed');
      await settle(page);
      if (check(await page.eval(CARD_PROBE), 'clicking the link to')) measured++;
    } finally { await page.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.ok(measured >= 1, `the test measured ${measured} card landings`);
});

// BF9.25 (BUG-96-7q7): BF9.21 gave the ER figure roving keys, but only the graph panes said so. The ER panel carries a help line of its own,
// in the style and wording of the graph panes' "How to read" help, that names Tab, the arrow keys, Home and End, Enter and Escape.
test('v87 the ER panel help text names Tab, the arrow keys, Home/End, Enter and Escape, in the wording of the graph panes help', () => {
  const panelOf = (html, id) => { const m = html.match(new RegExp(`<section\\b[^>]*\\bid="${id}"[^>]*>[\\s\\S]*?</section>`)); assert.ok(m, `no panel #${id}`); return m[0]; };
  const textOf = (s) => s.replace(/<[^>]*>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ');
  for (const html of [clean, internal]) {
    const er = panelOf(html, 'er');
    const help = [...er.matchAll(/<div\b[^>]*\bclass="fighelp"[^>]*>[\s\S]*?<\/div>/g)].map((m) => ({ tag: m[0], text: textOf(m[0]) }));
    assert.equal(help.length, 1, 'the ER panel has one "How to read" help region');
    const line = help[0].text;
    assert.match(line, /\bTab\b/, 'the help names Tab');
    assert.match(line, /arrow keys/i, 'the help names the arrow keys');
    assert.match(line, /Home and End/, 'the help names Home and End'); assert.match(line, /\bEnter\b/, 'the help names Enter'); assert.match(line, /\bEscape\b/, 'the help names Escape');
    // a toggle button, as the graph panes have: "How to read", aria-expanded, aria-controls naming the folded region
    const id = help[0].tag.match(/\bid="([^"]+)"/)[1];
    assert.match(help[0].tag, /\bhidden\b/, 'the help is folded on load');
    assert.match(er, new RegExp(`<button\\b[^>]*\\bclass="btn tgl"[^>]*\\baria-expanded="false"[^>]*\\baria-controls="${id}"[^>]*>How to read</button>`), 'a "How to read" toggle opens it');
    // the graph panes say the same keys in the same words
    const tail = 'the arrow keys then move between the';
    assert.ok(viewerScriptOf(html).includes('Tab enters the diagram once: ' + tail + ' boxes, Home and End go to the first and last, Enter opens one and Escape steps back out.'), 'the graph panes help carries the key sentence');
    assert.ok(line.includes('Tab enters the diagram once: ' + tail + ' entities, Home and End go to the first and last, Enter opens one and Escape steps back out.'), 'the ER help has the graph panes key sentence, with entities for boxes');
  }
});

// BF9.23 touches viewer.css (the issue card's scroll margin): the state parity of every control the sheet gives a hover rule, measured
// at the 1536x864 window with the v27 probe (v79 does it at 1280x800, v81 at 1920x1080, v83 at 1366x768); .ent, .node and .grp in the focus state too.
test('v86 a real browser at 1536x864: every control with a hover rule (#qres li, .btn, .ent, .evchip, .fld, .grp, .ilink, .lnk, .node, .opb, .tab, a, nav.sections .navtab) and the pressed zoom-row scale button changes its own box in the hover state; .ent, .node and .grp in the focus state', async (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const m = spreadModel();
  const grouped = renderHtml({ model: m, layout: await layoutModel(m), mode: 'clean' });
  const pressed = '.fig-scale .btn[data-scale][aria-pressed="true"]';
  const focusOwed = ['.ent:not(.sel)', '.node:not(.sel)', '.grp[aria-expanded="false"]'];
  const hoverOwed = [...PARITY_CONTROLS.map((c) => c.sel), 'a', '.grp[aria-expanded="false"]', pressed];
  const probe = (page, controls) => {
    const p = page.replace('</body>', `<script type="application/json" id="parity-controls">${JSON.stringify(controls)}</script></body>`);
    const probed = probeInBrowser(p, chrome, `try { (${parityProbe.toString()})(out); } catch (e) { out.probeError = String(e && e.stack); }`, '1536,864');
    assert.ok(!probed.probeError, `the probe threw: ${probed.probeError}`);
    return probed.parity;
  };
  const res = { ...probe(internal, [...PARITY_CONTROLS, PARITY_ANCHORS, { sel: pressed }]), ...probe(grouped, [{ sel: '.grp[aria-expanded="false"]' }]) };
  for (const sel of [...hoverOwed, ...focusOwed]) {
    const r = res[sel];
    assert.ok(r && r.found, `${sel}: the page has no such control to measure`);
    assert.ok(r.hover.restored, `${sel}: the probe left the control in a different state than it found it`);
    if (hoverOwed.includes(sel)) assert.ok(r.hover.n > 0, `${sel} (${r.picked}) shows no change of its own box in the hover state: ${JSON.stringify(r.hover.sample)}`);
    if (focusOwed.includes(sel)) assert.ok(r.focusable && r.focus.n > 0, `${sel} (${r.picked}) shows no change of its own box in the focus state`);
  }
});
