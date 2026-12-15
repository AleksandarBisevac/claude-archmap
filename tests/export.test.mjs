import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Case ids (x1, x2, ...) lead every title so the suite prints them first.
// Exports are ALWAYS clean: the golden model carries issue refs on sequence steps (steps[].i) and the
// golden issues.json holds the ids, so "never in any output" is observable.
const CLI = fileURLToPath(new URL('../scripts/export.mjs', import.meta.url));
const GOLDEN = fileURLToPath(new URL('./fixtures/golden/', import.meta.url));
const MODEL = join(GOLDEN, 'architecture.model.json');
const model = JSON.parse(readFileSync(MODEL, 'utf8'));
const issues = JSON.parse(readFileSync(join(GOLDEN, 'issues.json'), 'utf8'));

const clone = (x) => JSON.parse(JSON.stringify(x));
const tmp = mkdtempSync(join(tmpdir(), 'archmap-export-'));
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));

const { toMermaidFlowchart, toMermaidER, toMermaidSequence, toPlantUmlComponent, toPlantUmlER, toPlantUmlSequence, toSvgGraph, toSvgER, findChromium, chromiumArgs } = await import('../scripts/export.mjs');
const { layoutModel } = await import('../scripts/layout.mjs');

let seq = 0;
const fresh = (name) => {
  const d = join(tmp, `${name}-${++seq}`);
  mkdirSync(d, { recursive: true });
  return d;
};
/** Put a model at <root>/docs/architecture/architecture.model.json, the layout the default output dir assumes. */
function place(m) {
  const root = fresh('proj');
  const dir = join(root, 'docs', 'architecture');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'architecture.model.json');
  writeFileSync(file, JSON.stringify(m, null, 2));
  return { root, dir, file, exports: join(dir, 'exports') };
}
const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
const files = (dir) => (existsSync(dir) ? readdirSync(dir).sort() : []);
const readAll = (dir) => files(dir).map((f) => ({ f, text: readFileSync(join(dir, f), 'utf8') }));

// Reading a Mermaid line back: numeric entity codes and <br/> are the only escapes the exporter may use.
const decode = (s) => s.replace(/<br\/>/g, '\n').replace(/#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
// The text with every legitimate escape removed: whatever is left is raw and must be harmless.
const bare = (s) => s.replace(/<br\/>/g, '').replace(/#\d+;/g, '');
const lines = (s) => s.split('\n');

// The viewer's reading of a view (viewer.js buildViews): explicit nodes, else the nodes in the zones (and below), else all.
const zoneById = new Map(model.zones.map((z) => [z.id, z]));
const zoneChain = (id) => {
  const out = [];
  for (let z = zoneById.get(id); z; z = zoneById.get(z.parent)) out.push(z.id);
  return out;
};
function viewNodes(v) {
  if (v.nodes) return model.nodes.filter((n) => v.nodes.includes(n.id));
  if (v.zones) return model.nodes.filter((n) => zoneChain(n.zone).some((z) => v.zones.includes(z)));
  return model.nodes.slice();
}
const viewEdges = (v) => {
  const ids = new Set(viewNodes(v).map((n) => n.id));
  return model.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
};

test('x1 mermaid writes one flowchart per view, er.mmd and one sequence file per sequence into <model dir>/exports', () => {
  const p = place(model);
  const r = run([p.file, 'mermaid']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const expected = [
    ...model.views.map((v) => `${v.id}.flowchart.mmd`),
    'er.mmd',
    ...model.sequences.map((s) => `${s.id}.sequence.mmd`),
  ].sort();
  assert.deepEqual(files(p.exports), expected);
  assert.equal(expected.length, 6 + 1 + 7);
  assert.match(readFileSync(join(p.exports, 'er.mmd'), 'utf8'), /^erDiagram\n/);
  assert.match(readFileSync(join(p.exports, 'place-order.sequence.mmd'), 'utf8'), /^sequenceDiagram\n/);
  assert.match(readFileSync(join(p.exports, 'system-context.flowchart.mmd'), 'utf8'), /^flowchart /);
});

test('x2 the flowchart groups nodes by zone in subgraphs and labels every edge with its type and label', () => {
  for (const v of model.views) {
    const out = toMermaidFlowchart(model, v.id);
    assert.match(out, /^flowchart /);
    // node -> the label of the subgraph that encloses it
    const stack = [];
    const enclosing = new Map();
    for (const line of lines(out)) {
      const t = line.trim();
      if (t.startsWith('subgraph ')) stack.push(decode(t));
      else if (t === 'end') stack.pop();
      else {
        const m = t.match(/^\w+\["(.*)"\]$/);
        if (m) enclosing.set(decode(m[1]), stack[stack.length - 1]);
      }
    }
    assert.equal(stack.length, 0, `${v.id}: every subgraph is closed`);
    for (const n of viewNodes(v)) {
      const sub = enclosing.get(n.title);
      assert.ok(sub, `${v.id}: node ${n.id} is declared`);
      assert.ok(sub.includes(zoneById.get(n.zone).label), `${v.id}: ${n.id} sits in the subgraph of zone ${n.zone}`);
    }
    // edges: type, then ": label" when the model has one; a multiset match
    const got = lines(out)
      .map((l) => l.trim())
      .filter((l) => l.includes('-->'))
      .map((l) => {
        const m = decode(l).match(/^\w+ -->\|"([^"]*)"\| \w+$/);
        assert.ok(m, `${v.id}: edge line has the shape A -->|"label"| B: ${l}`);
        return m[1];
      })
      .sort();
    const want = viewEdges(v)
      .map((e) => (e.label ? `${e.type}: ${e.label}` : e.type))
      .sort();
    assert.deepEqual(got, want, `${v.id}: edge labels`);
  }
  // nested zones nest: zs-api is a child of zs-backend
  const api = toMermaidFlowchart(model, 'api-components');
  const depth = Math.max(0, ...(() => { let d = 0; return lines(api).map((l) => (l.trim().startsWith('subgraph ') ? ++d : l.trim() === 'end' ? --d : d)); })());
  assert.ok(depth >= 1);
  const sys = toMermaidFlowchart(model, 'system-context');
  let d = 0, max = 0;
  for (const l of lines(sys)) { const t = l.trim(); if (t.startsWith('subgraph ')) max = Math.max(max, ++d); else if (t === 'end') d--; }
  assert.ok(max >= 2, 'a child zone is a subgraph inside its parent zone subgraph');
});

test("x3 the erDiagram carries fields with type, PK/FK markers and crow's-foot cardinality", () => {
  const out = toMermaidER(model);
  assert.match(out, /^erDiagram\n/);
  const L = lines(out).map((l) => l.trim());
  assert.equal(L.filter((l) => /^\w+ \{$/.test(l)).length, model.entities.length);
  assert.ok(L.some((l) => /^INTEGER id PK$/.test(l)), 'a primary key is marked PK');
  assert.ok(L.some((l) => /\bcustomer_id\b.*\bFK\b/.test(l)), 'a relation field is marked FK');
  // 1-n puts the many end on the side that holds the key (`from`); n-m is many on both; 1-1 is one on both
  assert.ok(L.some((l) => /^customers \|\|--o\{ orders\b/.test(l)), '1-n: customers one, orders many');
  assert.ok(L.some((l) => /^order_lines \}o--o\{ stock_levels\b/.test(l)), 'n-m');
  assert.ok(L.some((l) => /^parcels \|\|--\|\| shipping_labels\b/.test(l)), '1-1');
  assert.equal(L.filter((l) => /\|\|--|\}o--/.test(l)).length, model.relations.length);
});

test('x4 the sequenceDiagram renders participants, messages, dashed returns, alt/else/end, loop, opt and notes', () => {
  for (const s of model.sequences) {
    const out = toMermaidSequence(model, s.id);
    assert.match(out, /^sequenceDiagram\n/);
    const L = lines(out).map((l) => l.trim());
    const count = (re) => L.filter((l) => re.test(l)).length;
    const frag = (k) => s.steps.filter((st) => st.frag === k).length;
    assert.equal(count(/^participant /), s.participants.length, `${s.id}: participants`);
    assert.equal(count(/^alt\b/), frag('alt'), `${s.id}: alt`);
    assert.equal(count(/^else\b/), frag('else'), `${s.id}: else`);
    assert.equal(count(/^opt\b/), frag('opt'), `${s.id}: opt`);
    assert.equal(count(/^loop\b/), frag('loop'), `${s.id}: loop`);
    assert.equal(count(/^end$/), frag('end'), `${s.id}: end`);
    const msgs = s.steps.filter((st) => st.m);
    assert.equal(count(/^\w+-->>\w+: /), msgs.filter((st) => st.ret !== undefined).length, `${s.id}: dashed returns`);
    assert.equal(count(/^\w+->>\w+: /), msgs.filter((st) => st.ret === undefined).length, `${s.id}: calls`);
    assert.equal(count(/^Note over /), s.steps.filter((st) => st.note).length, `${s.id}: notes`);
  }
  const po = lines(toMermaidSequence(model, 'place-order')).map((l) => l.trim());
  assert.ok(po.some((l) => l.startsWith('alt ') && decode(l).includes('token invalid or expired')));
  assert.ok(po.some((l) => l.startsWith('else ') && decode(l).includes('token valid')));
  assert.ok(po.some((l) => l.startsWith('loop ') && decode(l).includes('each order line')));
  assert.ok(po.some((l) => l.startsWith('opt ')));
  assert.ok(po.some((l) => /^\w+-->>\w+: /.test(l) && decode(l).includes('401 Unauthorized')));
  // a two-participant note spans both; a one-participant note sits over one
  assert.ok(po.some((l) => /^Note over \w+,\w+: /.test(l)));
  assert.ok(lines(toMermaidSequence(model, model.sequences.find((s) => s.steps.some((st) => st.note?.length === 1)).id)).some((l) => /^\s*Note over \w+: /.test(l)));
});

test('x5 no output contains an issue id or a step issue ref', () => {
  const ids = issues.issues.map((i) => i.id);
  const refs = model.sequences.flatMap((s) => s.steps.map((st) => st.i)).filter(Boolean);
  assert.ok(refs.length > 0, 'the golden model has step refs, so this case can fail');
  const p = place(model);
  const r = run([p.file, 'mermaid']);
  assert.equal(r.status, 0, r.stderr);
  for (const { f, text } of readAll(p.exports)) {
    for (const id of new Set([...ids, ...refs])) assert.ok(!text.includes(id), `${f} contains ${id}`);
    assert.ok(!/\bNF-\d+/.test(text), `${f} carries an issue-shaped id`);
  }
  // even a hostile-looking title that is an issue id in the model is the model's text; refs on steps are never read
  const m = clone(model);
  m.sequences[0].steps[0].i = 'ZZ-99';
  assert.ok(!toMermaidSequence(m, m.sequences[0].id).includes('ZZ-99'));
});

const HOSTILE = 'He said "hi" [x] {y} (z) | a; b #c <b>x</b> & more\nline2 %% end';
test('x6 model text is escaped for Mermaid: quotes, brackets, pipes, semicolons and newlines cannot break out', () => {
  const m = clone(model);
  const node = m.nodes[0];
  node.title = `${HOSTILE} a"]\nn_evil["pwned`;
  const edge = m.edges.find((e) => e.from === node.id) ?? m.edges[0];
  edge.label = HOSTILE;
  m.zones[0].label = HOSTILE;
  const seqm = m.sequences[0];
  const msg = seqm.steps.find((s) => s.m);
  msg.t = `${HOSTILE}\nNote over ${seqm.participants[0].id}: injected`;
  seqm.participants[0].label = HOSTILE;
  const ent = m.entities[0];
  ent.fields[1].name = 'we ird"; name';
  ent.fields[1].type = 'VAR CHAR(10)"';

  const outs = [];
  for (const v of m.views) outs.push(toMermaidFlowchart(m, v.id));
  outs.push(toMermaidER(m), toMermaidSequence(m, seqm.id));
  for (const out of outs) {
    assert.ok(!/#(?!\d+;)/.test(out), 'a # that is not an entity code');
    for (const l of lines(out)) {
      assert.ok(!/^\s*n_evil/.test(l), 'label text started a statement of its own');
      assert.ok(!l.includes('%%') || l.trim().startsWith('%%'), 'raw %% would start a comment');
    }
  }
  const flow = outs[m.views.findIndex((v) => viewNodes(v).some((n) => n.id === node.id))];
  const nodeLine = lines(flow).find((l) => /^\s*n_\w+\[/.test(l) && l.includes('He said'));
  assert.ok(nodeLine);
  const nm = nodeLine.match(/^\s*\w+\["([^"]*)"\]$/);
  assert.ok(nm, `the node label stays one quoted token: ${nodeLine}`);
  assert.ok(!/[\[\]|;<>{}]/.test(bare(nm[1])));
  assert.equal(decode(nm[1]), node.title, 'escaping is lossless');
  assert.ok(!lines(flow).some((l) => l.startsWith('line2')), 'a newline did not start a new line');

  const edgeLines = outs.slice(0, m.views.length).flatMap(lines).filter((l) => l.includes('-->') && l.includes('He said'));
  assert.ok(edgeLines.length > 0);
  for (const l of edgeLines) {
    const em = l.match(/^\s*\w+ -->\|"([^"]*)"\| \w+$/);
    assert.ok(em, `edge label stays one quoted token: ${l}`);
    assert.ok(!/[|;<>]/.test(bare(em[1])));
  }

  const sq = outs[outs.length - 1];
  const sl = lines(sq).map((l) => l.trim());
  assert.equal(sl.filter((l) => l.startsWith('Note over ')).length, seqm.steps.filter((s) => s.note).length, 'no injected note');
  const mline = sl.find((l) => /^\w+-?-?>>\w+: /.test(l) && l.includes('He said'));
  assert.ok(mline);
  assert.ok(!/[;<>]/.test(bare(mline.slice(mline.indexOf(': ')))), 'message text has no raw ; < >');
  assert.ok(!/[;"<>]/.test(bare(sl.find((l) => l.startsWith('participant ') && l.includes('He said')))));

  const er = outs[outs.length - 2];
  for (const l of lines(er).map((x) => x.trim())) {
    if (l === '' || /^[^\s{}]+ [^\s{}]+( (PK|FK|PK, FK))?$/.test(l) || /^\w+ \{$/.test(l) || l === '}' || l === 'erDiagram' || /\|\|--|\}o--/.test(l)) continue;
    assert.fail(`ER line is not a plain statement: ${l}`);
  }
  assert.ok(!/we ird|VAR CHAR/.test(er), 'field names and types are reduced to Mermaid-safe words');
});

test('x7 two runs give byte-identical files', () => {
  const a = fresh('a');
  const b = fresh('b');
  const p = place(model);
  assert.equal(run([p.file, 'mermaid', '--out', a]).status, 0);
  assert.equal(run([p.file, 'mermaid', '--out', b]).status, 0);
  assert.deepEqual(files(a), files(b));
  assert.ok(files(a).length > 0);
  for (const f of files(a)) assert.ok(readFileSync(join(a, f)).equals(readFileSync(join(b, f))), `${f} differs between runs`);
  // the pure functions are deterministic too
  assert.equal(toMermaidER(model), toMermaidER(clone(model)));
});

test('x8 --view selects one view; an unknown view exits 2 and writes nothing', () => {
  const p = place(model);
  const ok = run([p.file, 'mermaid', '--view', 'api-components']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(files(p.exports), ['api-components.flowchart.mmd']);
  const q = place(model);
  const bad = run([q.file, 'mermaid', '--view', 'no-such-view']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /no-such-view/);
  assert.deepEqual(files(q.exports), []);
});

test('x9 an invalid model is refused: exit 1, nothing written', () => {
  const m = clone(model);
  m.edges[0].to = 'no-such-node';
  const p = place(m);
  const r = run([p.file, 'mermaid']);
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.ok(!existsSync(p.exports), 'the default exports dir was not even created');
  const out = fresh('out');
  assert.equal(run([p.file, 'mermaid', '--out', out]).status, 1);
  assert.deepEqual(files(out), []);
});

test('x10 usage errors and unknown formats exit 2 and write nothing', () => {
  const p = place(model);
  assert.equal(run([p.file, 'docx']).status, 2);
  assert.equal(run([p.file]).status, 2);
  assert.equal(run([]).status, 2);
  assert.equal(run([join(tmp, 'missing.json'), 'mermaid']).status, 2);
  assert.equal(run([p.file, 'mermaid', '--bogus']).status, 2);
  assert.equal(run([p.file, 'mermaid', '--out']).status, 2);
  assert.ok(!existsSync(p.exports));
});

test('x11 --out writes into that directory (created if missing)', () => {
  const p = place(model);
  const out = join(fresh('o'), 'deep', 'er');
  const r = run([p.file, 'mermaid', '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(files(out).length, 14);
  assert.ok(!existsSync(p.exports));
});

test('x12 ids are sanitised to Mermaid-safe identifiers without collisions, and file names cannot leave the output dir', () => {
  const m = clone(model);
  const base = m.nodes.find((n) => n.zone === 'zb-web');
  const a = { ...clone(base), id: 'a-b', title: 'Alpha' };
  const b = { ...clone(base), id: 'a_b', title: 'Beta' };
  const c = { ...clone(base), id: 'end', title: 'Gamma' };
  m.nodes.push(a, b, c);
  m.views.push({ id: 'collide', title: 'Collide', nodes: ['a-b', 'a_b', 'end'], zones: ['zb-web'] });
  m.views.push({ id: '../escape me', title: 'Escape' });
  m.views.push({ id: '..-escape-me', title: 'Collides with the sanitised name' });
  const flow = toMermaidFlowchart(m, 'collide');
  const ids = lines(flow).map((l) => l.trim().match(/^(\w+)\["/)).filter(Boolean).map((x) => x[1]);
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3, 'colliding ids stay distinct');
  for (const id of ids) assert.match(id, /^[A-Za-z_][A-Za-z0-9_]*$/);
  assert.ok(!ids.includes('end'), 'the reserved word end is never an id');

  const p = place(m);
  const out = join(fresh('safe'), 'out');
  const r = run([p.file, 'mermaid', '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  const names = files(out);
  assert.equal(names.length, 14 + 3);
  for (const f of names) assert.match(f, /^[A-Za-z0-9][A-Za-z0-9._-]*$/, `unsafe file name ${f}`);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(files(dirname(out)).filter((f) => f !== 'out'), [], 'nothing written beside the output dir');
});

// ---- PlantUML (P7.2) ----
// Statements are one per line; model text sits after " : " or inside a quoted string. Lines are read back here.
const pumlFiles = (dir) => files(dir).filter((f) => f.endsWith('.puml'));
const ASYNC_TYPES = ['queue', 'event'];
// PlantUML draws <U+XXXX> as that character; reading a line back decodes it.
const decodeU = (s) => s.replace(/<U\+([0-9A-F]{4,6})>/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
const edgeText = (e) => (e.label ? `${e.type}: ${e.label}` : e.type);

test('x13 plantuml writes one component file per view, er.puml and one sequence file per sequence, each @startuml ... @enduml', () => {
  const p = place(model);
  const r = run([p.file, 'plantuml']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const expected = [
    ...model.views.map((v) => `${v.id}.component.puml`),
    'er.puml',
    ...model.sequences.map((s) => `${s.id}.sequence.puml`),
  ].sort();
  assert.deepEqual(files(p.exports), expected);
  assert.equal(expected.length, 6 + 1 + 7);
  for (const { f, text } of readAll(p.exports)) {
    assert.ok(text.startsWith('@startuml\n'), `${f} starts @startuml`);
    assert.ok(text.endsWith('\n@enduml\n'), `${f} ends @enduml`);
    assert.equal(lines(text).filter((l) => l.startsWith('@')).length, 2, `${f}: exactly one start and one end`);
  }
  // --view selects the one component file only
  const q = place(model);
  assert.equal(run([q.file, 'plantuml', '--view', 'api-components']).status, 0);
  assert.deepEqual(files(q.exports), ['api-components.component.puml']);
});

test('x14 the component diagram nests zones as packages, declares nodes as components and draws every edge labelled, async dashed', () => {
  for (const v of model.views) {
    const out = toPlantUmlComponent(model, v.id);
    assert.match(out, /^@startuml\n/);
    assert.match(out, /\n@enduml\n$/);
    const stack = [];
    const enclosing = new Map();
    const alias = new Map();
    for (const line of lines(out)) {
      const t = line.trim();
      let m;
      if ((m = t.match(/^package "(.*)" as \w+ \{$/))) stack.push(decodeU(m[1]));
      else if (t === '}') stack.pop();
      else if ((m = t.match(/^component "(.*)" as (\w+)$/))) { enclosing.set(decodeU(m[1]), stack[stack.length - 1]); alias.set(m[2], decodeU(m[1])); }
    }
    assert.equal(stack.length, 0, `${v.id}: every package is closed`);
    for (const n of viewNodes(v)) {
      const sub = enclosing.get(n.title);
      assert.ok(sub, `${v.id}: node ${n.id} is declared`);
      assert.ok(sub.includes(zoneById.get(n.zone).label), `${v.id}: ${n.id} sits in the package of zone ${n.zone}`);
    }
    assert.equal(new Set(alias.keys()).size, viewNodes(v).length, `${v.id}: one distinct alias per node`);
    // edges: `A --> B : text` or dashed `A ..> B : text`
    const arrows = lines(out).map((l) => l.trim()).filter((l) => /^\w+ (-->|\.\.>) \w+/.test(l));
    const want = viewEdges(v);
    assert.equal(arrows.length, want.length, `${v.id}: one arrow per edge`);
    const got = arrows.map((l) => { const m = l.match(/^(\w+) (-->|\.\.>) (\w+)(?: : (.*))?$/); assert.ok(m, l); return `${m[2]}|${decodeU(m[4] ?? '')}`; }).sort();
    const exp = want.map((e) => `${ASYNC_TYPES.includes(e.type) ? '..>' : '-->'}|${edgeText(e)}`).sort();
    assert.deepEqual(got, exp, `${v.id}: arrows, labels and dashing`);
  }
  assert.ok(toPlantUmlComponent(model, 'system-context').split('\n').filter((l) => l.trim().startsWith('package ')).length >= 2);
  assert.ok(model.views.some((v) => toPlantUmlComponent(model, v.id).includes(' ..> ')), 'a golden view has an async edge');
});

test("x15 the PlantUML ER carries entity blocks with fields, PK/FK markers and crow's-foot relations", () => {
  const out = toPlantUmlER(model);
  assert.match(out, /^@startuml\n/);
  assert.match(out, /\n@enduml\n$/);
  const L = lines(out).map((l) => l.trim());
  assert.equal(L.filter((l) => /^entity "[^"]*" as \w+ \{$/.test(l)).length, model.entities.length);
  assert.equal(L.filter((l) => l === '}').length, model.entities.length);
  assert.ok(L.some((l) => /^id : INTEGER <<PK>>$/.test(l)), 'a primary key is marked PK');
  assert.ok(L.some((l) => /^customer_id : \S+ <<FK>>$/.test(l)), 'a relation field is marked FK');
  assert.ok(L.some((l) => /^customers \|\|--o\{ orders\b/.test(l)), '1-n');
  assert.ok(L.some((l) => /^order_lines \}o--o\{ stock_levels\b/.test(l)), 'n-m');
  assert.ok(L.some((l) => /^parcels \|\|--\|\| shipping_labels\b/.test(l)), '1-1');
  assert.equal(L.filter((l) => /\|\|--|\}o--/.test(l)).length, model.relations.length);
  // inside a block there is one line per field and nothing else
  let inBlock = 0, fields = 0;
  for (const l of L) { if (/ \{$/.test(l)) inBlock = 1; else if (l === '}') inBlock = 0; else if (inBlock) fields++; }
  assert.equal(fields, model.entities.reduce((n, e) => n + e.fields.length, 0));
});

test('x16 the PlantUML sequence renders participants, messages, dashed returns, alt/else/opt/loop/end and notes', () => {
  for (const s of model.sequences) {
    const out = toPlantUmlSequence(model, s.id);
    assert.match(out, /^@startuml\n/);
    assert.match(out, /\n@enduml\n$/);
    const L = lines(out).map((l) => l.trim());
    const count = (re) => L.filter((l) => re.test(l)).length;
    const frag = (k) => s.steps.filter((st) => st.frag === k).length;
    assert.equal(count(/^participant /), s.participants.length, `${s.id}: participants`);
    assert.equal(count(/^alt\b/), frag('alt'), `${s.id}: alt`);
    assert.equal(count(/^else\b/), frag('else'), `${s.id}: else`);
    assert.equal(count(/^opt\b/), frag('opt'), `${s.id}: opt`);
    assert.equal(count(/^loop\b/), frag('loop'), `${s.id}: loop`);
    assert.equal(count(/^end$/), frag('end'), `${s.id}: end`);
    const msgs = s.steps.filter((st) => st.m);
    assert.equal(count(/^\w+ --> \w+ : /), msgs.filter((st) => st.ret !== undefined).length, `${s.id}: dashed returns`);
    assert.equal(count(/^\w+ -> \w+ : /), msgs.filter((st) => st.ret === undefined).length, `${s.id}: calls`);
    assert.equal(count(/^note over /), s.steps.filter((st) => st.note).length, `${s.id}: notes`);
  }
  const po = lines(toPlantUmlSequence(model, 'place-order')).map((l) => l.trim());
  assert.ok(po.some((l) => l.startsWith('alt ') && l.includes('token invalid or expired')));
  assert.ok(po.some((l) => l.startsWith('else ') && l.includes('token valid')));
  assert.ok(po.some((l) => l.startsWith('loop ') && l.includes('each order line')));
  assert.ok(po.some((l) => /^\w+ --> \w+ : /.test(l) && l.includes('401 Unauthorized')));
  assert.ok(po.some((l) => /^note over \w+, \w+ : /.test(l)), 'a two-participant note spans both');
  assert.ok(lines(toPlantUmlSequence(model, model.sequences.find((s) => s.steps.some((st) => st.note?.length === 1)).id)).some((l) => /^\s*note over \w+ : /.test(l)));
});

test('x17 no PlantUML output contains an issue id or a step issue ref, and two runs are byte-identical', () => {
  const ids = issues.issues.map((i) => i.id);
  const refs = model.sequences.flatMap((s) => s.steps.map((st) => st.i)).filter(Boolean);
  assert.ok(refs.length > 0);
  const a = fresh('pa');
  const b = fresh('pb');
  const p = place(model);
  assert.equal(run([p.file, 'plantuml', '--out', a]).status, 0);
  assert.equal(run([p.file, 'plantuml', '--out', b]).status, 0);
  assert.deepEqual(files(a), files(b));
  for (const { f, text } of readAll(a)) {
    for (const id of new Set([...ids, ...refs])) assert.ok(!text.includes(id), `${f} contains ${id}`);
    assert.ok(!/\bNF-\d+/.test(text), `${f} carries an issue-shaped id`);
    assert.ok(readFileSync(join(a, f)).equals(readFileSync(join(b, f))), `${f} differs between runs`);
  }
  assert.equal(toPlantUmlER(model), toPlantUmlER(clone(model)));
  const m = clone(model);
  m.sequences[0].steps[0].i = 'ZZ-99';
  assert.ok(!toPlantUmlSequence(m, m.sequences[0].id).includes('ZZ-99'));
});

const PUML_HOSTILE = 'He said "hi" [x] {y} (z) | a; b #c <b>x</b> <img:http://evil.example/x.png> <$sprite> %getenv("HOME") [[http://evil.example hot]] {{ ditaa }} /\' c \'/ & more\n@enduml\n!include /etc/passwd\n\'comment\n--> evil : x\nparticipant Evil';
test('x18 model text is escaped for PlantUML: newlines, directives, comments, macros, links and embedded images cannot break out', () => {
  const m = clone(model);
  const node = m.nodes[0];
  node.title = PUML_HOSTILE;
  const edge = m.edges.find((e) => e.from === node.id) ?? m.edges[0];
  edge.label = PUML_HOSTILE;
  m.zones[0].label = PUML_HOSTILE;
  const seqm = m.sequences[0];
  const msg = seqm.steps.find((s) => s.m);
  msg.t = `${PUML_HOSTILE}\nnote over ${seqm.participants[0].id} : injected`;
  seqm.participants[0].label = PUML_HOSTILE;
  seqm.steps.find((s) => s.frag === 'alt').t = PUML_HOSTILE;
  const nt = seqm.steps.find((s) => s.note);
  nt.t = PUML_HOSTILE;
  const ent = m.entities[0];
  ent.name = PUML_HOSTILE;
  ent.fields[1].name = 'we ird"; name\n@enduml';
  ent.fields[1].type = 'VAR CHAR(10)"\n!include x';

  const outs = [];
  for (const v of m.views) outs.push(toPlantUmlComponent(m, v.id));
  outs.push(toPlantUmlER(m), toPlantUmlSequence(m, seqm.id));
  for (const out of outs) {
    const L = lines(out);
    assert.equal(L[0], '@startuml');
    assert.equal(L[L.length - 2], '@enduml');
    assert.equal(L.filter((l) => l.trim().startsWith('@')).length, 2, 'only the two bookends start with @');
    for (const l of L) {
      const t = l.trim();
      assert.ok(!t.startsWith('!'), `a preprocessor directive: ${l}`);
      assert.ok(!t.startsWith("'") && !t.startsWith('/'), `a comment: ${l}`);
      assert.ok(!t.startsWith('-->') && !/^evil\b/.test(t), `an injected statement: ${l}`);
      assert.ok(t !== 'participant Evil', 'injected participant');
    }
    assert.ok(!out.includes("/'") && !out.includes("'/"), 'raw block-comment marker');
    assert.ok(!/<img|<\$|%getenv|\[\[|\{\{/i.test(out), 'embedded image, macro, link or inline diagram survived');
    const stripped = out.replace(/<<(PK|FK|PK, FK)>>/g, '').replace(/<U\+[0-9A-Fa-f]+>/g, '');
    assert.ok(!stripped.includes('<'), 'a raw < could open a creole/HTML tag');
  }
  const seqOut = outs[outs.length - 1];
  const sl = lines(seqOut).map((l) => l.trim());
  assert.equal(sl.filter((l) => l.startsWith('note over ')).length, seqm.steps.filter((s) => s.note).length, 'no injected note');
  assert.equal(sl.filter((l) => l.startsWith('participant ')).length, seqm.participants.length, 'no injected participant');
  assert.equal(sl.filter((l) => /^\w+ --?> \w+ : /.test(l)).length, seqm.steps.filter((s) => s.m).length, 'no injected message');
  assert.ok(sl.some((l) => l.includes('He said')), 'the text itself is kept');

  const er = lines(outs[outs.length - 2]).map((l) => l.trim());
  assert.equal(er.filter((l) => / \{$/.test(l)).length, m.entities.length, 'no injected entity block');
  assert.equal(er.filter((l) => l === '}').length, m.entities.length);

  const flow = outs[m.views.findIndex((v) => viewNodes(v).some((n) => n.id === node.id))];
  const nodeLines = lines(flow).filter((l) => /^\s*component "/.test(l) && l.includes('He said'));
  assert.equal(nodeLines.length, 1, 'the hostile title stays on one component line');
  assert.match(nodeLines[0].trim(), /^component "[^"]*" as \w+$/, 'the quoted title has no raw quote');
});

test('x18b a field name that BEGINS with @ or ! cannot become a bookend or a preprocessor directive in the ER output', () => {
  for (const hostile of ['@enduml', '!include /etc/passwd', '!includeurl http://evil.example/x.puml', '  @startuml']) {
    const m = clone(model);
    const ent = m.entities[0];
    ent.fields[1].name = hostile;
    const L = lines(toPlantUmlER(m));
    assert.equal(L[0], '@startuml');
    assert.equal(L[L.length - 2], '@enduml');
    assert.equal(L.filter((l) => l.trim().startsWith('@')).length, 2, `only the bookends start with @ for ${hostile}`);
    for (const l of L) assert.ok(!l.trim().startsWith('!'), `a preprocessor directive for ${hostile}: ${l}`);
  }
});

test('x19 PlantUML aliases are safe identifiers without collisions, and file names cannot leave the output dir', () => {
  const m = clone(model);
  const base = m.nodes.find((n) => n.zone === 'zb-web');
  m.nodes.push(
    { ...clone(base), id: 'a-b', title: 'Alpha' },
    { ...clone(base), id: 'a_b', title: 'Beta' },
    { ...clone(base), id: 'end', title: 'Gamma' },
    { ...clone(base), id: 'component', title: 'Delta' },
  );
  m.views.push({ id: 'collide', title: 'Collide', nodes: ['a-b', 'a_b', 'end', 'component'], zones: ['zb-web'] });
  m.views.push({ id: '../escape me', title: 'Escape' });
  m.views.push({ id: '..-escape-me', title: 'Collides with the sanitised name' });
  const out = toPlantUmlComponent(m, 'collide');
  const ids = lines(out).map((l) => l.trim().match(/^component "[^"]*" as (\w+)$/)).filter(Boolean).map((x) => x[1]);
  assert.equal(ids.length, 4);
  assert.equal(new Set(ids).size, 4, 'colliding ids stay distinct');
  for (const id of ids) {
    assert.match(id, /^[A-Za-z_][A-Za-z0-9_]*$/);
    assert.ok(!['end', 'component', 'package', 'participant', 'entity', 'note'].includes(id), `${id} is a PlantUML keyword`);
  }
  const p = place(m);
  const dir = join(fresh('psafe'), 'out');
  const r = run([p.file, 'plantuml', '--out', dir]);
  assert.equal(r.status, 0, r.stderr);
  const names = files(dir);
  assert.equal(names.length, 14 + 3);
  for (const f of names) assert.match(f, /^[A-Za-z0-9][A-Za-z0-9._-]*$/, `unsafe file name ${f}`);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(files(dirname(dir)).filter((f) => f !== 'out'), []);
  assert.equal(pumlFiles(dir).length, names.length, 'only .puml files are written');
});

// ---------------------------------------------------------------------------
// Markdown summary (P7.3)

const mdOf = (m, extra = [], name = 'summary.md') => {
  const p = place(m);
  const r = run([p.file, 'md', ...extra]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return { p, text: readFileSync(join(p.exports, name), 'utf8'), r };
};
/** The lines of the section under a `## <title>` heading, up to the next `## ` heading. */
const section = (text, title) => {
  const L = lines(text);
  const i = L.findIndex((l) => l.trim().toLowerCase() === `## ${title}`.toLowerCase());
  assert.ok(i >= 0, `no "## ${title}" section`);
  const rest = L.slice(i + 1);
  const j = rest.findIndex((l) => /^## /.test(l));
  return j < 0 ? rest : rest.slice(0, j);
};
/** A table row's cells: split on pipes that are not escaped. */
const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
const tableRows = (sec) => sec.filter((l) => l.trim().startsWith('|')).map(cells);

test('x20 md writes one summary.md with the meta header and sections for zones, nodes, edges, entities, relations, CRUD matrix and sequences', () => {
  const { p, text } = mdOf(model);
  assert.deepEqual(files(p.exports), ['summary.md']);
  assert.match(text, /^# /);
  assert.ok(text.includes(model.meta.project), 'project');
  assert.ok(text.includes(model.meta.commit), 'commit');
  assert.ok(text.includes(model.meta.generatedAt), 'generatedAt');
  for (const t of ['Zones', 'Nodes', 'Edges', 'Entities', 'Relations', 'CRUD matrix', 'Sequences']) section(text, t);
  const zones = section(text, 'Zones').join('\n');
  for (const z of model.zones) assert.ok(zones.includes(z.id), `zone ${z.id}`);
  const nodes = section(text, 'Nodes').join('\n');
  for (const n of model.nodes) {
    assert.ok(nodes.includes(n.id), `node ${n.id}`);
    assert.ok(nodes.includes(n.kind), `kind of ${n.id}`);
    assert.ok(nodes.includes(n.role), `role of ${n.id}`);
    for (const f of n.facts ?? []) assert.ok(nodes.includes(f), `fact of ${n.id}`);
  }
  // the edges table: from, to, type, label, confidence - one row per edge, ordered by id
  const rows = tableRows(section(text, 'Edges'));
  assert.deepEqual(rows[0].map((c) => c.toLowerCase()), ['from', 'to', 'type', 'label', 'confidence']);
  const body = rows.slice(2);
  const sorted = model.edges.slice().sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.equal(body.length, sorted.length);
  sorted.forEach((e, i) => assert.deepEqual(body[i], [e.from, e.to, e.type, e.label ?? '', e.confidence].map((c) => String(c).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\|/g, '\\|')), e.id));
  // entities: a field table each (name, type, key, nullable); relations listed
  const ent = section(text, 'Entities').join('\n');
  for (const e of model.entities) {
    assert.ok(ent.includes(e.name), `entity ${e.name}`);
    for (const f of e.fields) assert.ok(ent.includes(f.name) && ent.includes(f.type), `field ${e.name}.${f.name}`);
  }
  assert.match(ent, /\| *Name *\| *Type *\| *Key *\| *Nullable *\|/i);
  assert.match(ent, /\bPK\b/);
  assert.match(ent, /\bFK\b/);
  const rel = section(text, 'Relations').join('\n');
  for (const r of model.relations) assert.ok(rel.includes(r.from.entity) && rel.includes(r.to.entity) && rel.includes(r.cardinality));
  // the CLI lists the file it wrote
  assert.match(run([p.file, 'md']).stdout, /summary\.md/);
});

test('x20b the edges table Label column shows the short label, never the long description', () => {
  const { text } = mdOf(model);
  const body = tableRows(section(text, 'Edges')).slice(2);
  const byKey = new Map(body.map((r) => [`${r[0]}>${r[1]}>${r[2]}`, r]));
  const labelled = model.edges.filter((e) => e.label && e.desc && e.label !== e.desc);
  assert.ok(labelled.length > 0, 'golden model has edges with both label and desc');
  const unlabelled = model.edges.filter((e) => !e.label && e.desc);
  for (const e of labelled) {
    const rows = body.filter((r) => r[0] === e.from && r[1] === e.to && r[2] === e.type);
    assert.ok(rows.some((r) => r[3] === e.label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\|/g, '\\|')), `label of ${e.id}`);
    assert.ok(!rows.some((r) => r[3] === e.desc), `desc not in Label column of ${e.id}`);
  }
  for (const e of unlabelled) assert.ok(body.some((r) => r[0] === e.from && r[1] === e.to && r[3] === ''), `empty label of ${e.id}`);
  assert.ok(byKey.size > 0);
});

test('x21 the CRUD matrix has one row per accessing node, one column per accessed entity and the golden ops', () => {
  const { text } = mdOf(model);
  const rows = tableRows(section(text, 'CRUD matrix'));
  const ents = [...new Set(model.access.map((a) => a.entity))].sort();
  const nodes = [...new Set(model.access.map((a) => a.node))].sort();
  assert.deepEqual(rows[0].slice(1), ents);
  const body = rows.slice(2);
  assert.deepEqual(body.map((r) => r[0]), nodes);
  assert.equal(nodes.length, 7);
  for (const r of body) {
    assert.equal(r.length, ents.length + 1);
    ents.forEach((e, i) => {
      const a = model.access.find((x) => x.node === r[0] && x.entity === e);
      assert.equal(r[i + 1], a ? a.ops : '', `${r[0]} x ${e}`);
    });
  }
  assert.equal(body.flat().filter((c, i) => i % (ents.length + 1) !== 0 && c !== '').length, model.access.length);
});

test('x22 every sequence has its summary and an embedded mermaid sequenceDiagram block equal to toMermaidSequence', () => {
  const { text } = mdOf(model);
  const sec = section(text, 'Sequences').join('\n');
  for (const s of model.sequences) {
    assert.ok(sec.includes(s.title), `title of ${s.id}`);
    assert.ok(sec.includes(s.summary), `summary of ${s.id}`);
    assert.ok(sec.includes('```mermaid\n' + toMermaidSequence(model, s.id).trimEnd() + '\n```'), `mermaid block of ${s.id}`);
  }
  assert.equal(sec.split('```mermaid').length - 1, model.sequences.length);
});

test('x23 evidence is path:lines, linked to repoUrl/blob/<commit>/<path>#La-Lb when repoUrl is set, plain otherwise', () => {
  const { text } = mdOf(model);
  const base = `${model.meta.repoUrl}/blob/${model.meta.commit}`;
  assert.ok(text.includes('backend/app/services/ordering.py:60-120'));
  assert.ok(text.includes(`](${base}/backend/app/services/ordering.py#L60-L120)`), 'linked evidence');
  assert.ok(text.includes(`](${base}/frontend/src/main.tsx#L1-L24)`), 'node evidence linked');
  assert.ok(text.includes(`](${base}/frontend/src/screens/orders/OrdersScreen.tsx#L30-L52)`), 'sequence step evidence linked');
  const m = clone(model);
  delete m.meta.repoUrl;
  const plain = mdOf(m).text;
  assert.ok(plain.includes('backend/app/services/ordering.py:60-120'));
  assert.ok(!plain.includes('/blob/'), 'no links without repoUrl');
  assert.ok(!plain.includes(']('.concat('http')), 'no http links either');
  // a trailing slash on repoUrl does not double up
  const m2 = clone(model);
  m2.meta.repoUrl += '/';
  assert.ok(mdOf(m2).text.includes(`](${base}/backend/app/services/ordering.py#L60-L120)`));
});

test('x24 pipes and newlines in cell text are escaped, so a table row never breaks', () => {
  const m = clone(model);
  m.edges[0].label = 'a|b\nc | d';
  m.nodes[0].facts = ['fact | with pipe\nand newline'];
  m.entities[0].fields[1].name = 'we|rd';
  const { text } = mdOf(m);
  assert.ok(text.includes('a\\|b'), 'pipe escaped');
  assert.ok(!text.includes('a|b'), 'raw pipe gone');
  for (const sec of ['Edges', 'Entities', 'CRUD matrix']) {
    const rows = section(text, sec).filter((l) => l.trim().startsWith('|'));
    let width;
    for (const r of rows) {
      const n = cells(r).length;
      if (width === undefined || /^\|\s*(From|Name|Node)\b/i.test(r)) width = n;
      assert.equal(n, width, `a broken row in ${sec}: ${r}`);
    }
  }
  const e = tableRows(section(text, 'Edges')).slice(2).find((r) => r[0] === m.edges[0].from && r[1] === m.edges[0].to);
  assert.ok(e, 'the edge row is still one row');
  assert.ok(e[3].includes('<br>'), 'the newline stays inside the cell as <br>');
  // no table line was split by the newline
  assert.ok(!lines(text).some((l) => l === 'c | d' || l.startsWith('c |')));
});

test('x25 no issue data: no issue id and no step issue ref appears in md', () => {
  const { text } = mdOf(model);
  for (const i of issues.issues) assert.ok(!text.includes(i.id), `issue id ${i.id} leaked`);
  const refd = model.sequences.flatMap((q) => q.steps).filter((st) => st.i !== undefined);
  assert.ok(refd.length > 0, 'the golden model does carry step issue refs');
  for (const st of refd) for (const id of [].concat(st.i)) assert.ok(!text.includes(String(id)), `step issue ref ${id} leaked`);
});

test('x26 md is deterministic: two runs are byte-identical and input order does not matter (ordering by id)', () => {
  const a = mdOf(model).text;
  const b = mdOf(model).text;
  assert.equal(a, b);
  const m = clone(model);
  m.nodes.reverse();
  m.edges.reverse();
  m.zones.reverse();
  m.entities.reverse();
  m.access.reverse();
  assert.equal(mdOf(m).text, a);
  assert.ok(a.endsWith('\n') && !a.endsWith('\n\n'));
});

test('x27 md --view writes <view-id>.md for that view only and --out redirects it', () => {
  const v = model.views.find((x) => x.id === 'web-components');
  const { p, text } = mdOf(model, ['--view', v.id], `${v.id}.md`);
  assert.deepEqual(files(p.exports), ['web-components.md']);
  const nodes = section(text, 'Nodes').join('\n');
  const inView = new Set(viewNodes(v).map((n) => n.id));
  for (const n of model.nodes) assert.equal(nodes.includes(`\`${n.id}\``) || nodes.includes(`**${n.id}**`) || new RegExp(`(^|[^\\w-])${n.id}([^\\w-]|$)`).test(nodes), inView.has(n.id), n.id);
  const body = tableRows(section(text, 'Edges')).slice(2);
  assert.equal(body.length, viewEdges(v).length);
  const out = join(fresh('mdout'), 'o');
  assert.equal(run([p.file, 'md', '--out', out]).status, 0);
  assert.deepEqual(files(out), ['summary.md']);
  assert.equal(run([p.file, 'md', '--view', 'nope']).status, 2);
});

// ---- svg ---------------------------------------------------------------------------------------------------------

const layout = await layoutModel(model);
const attrs = (tag) => Object.fromEntries([...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
const tagsOf = (svg, name) => [...svg.matchAll(new RegExp(`<${name}(?=[\\s/>])[^>]*>`, 'g'))].map((m) => m[0]);

/** A minimal well-formedness check: balanced tags, quoted attributes, only the five named entities or numeric refs. */
function assertWellFormed(svg, label) {
  assert.ok(svg.startsWith('<svg '), `${label}: starts with <svg`);
  assert.match(svg, /^<svg [^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `${label}: svg namespace`);
  assert.ok(!/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(svg), `${label}: bare ampersand`);
  const stack = [];
  const re = /<(\/?)([A-Za-z][\w:-]*)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>|<[^>]*>|[^<]+/g;
  for (const m of svg.matchAll(re)) {
    if (!m[2]) {
      assert.ok(!m[0].startsWith('<'), `${label}: malformed tag ${m[0].slice(0, 60)}`);
      continue;
    }
    if (m[1]) assert.equal(stack.pop(), m[2], `${label}: unbalanced </${m[2]}>`);
    else if (!m[4]) stack.push(m[2]);
  }
  assert.deepEqual(stack, [], `${label}: unclosed tags`);
  assert.equal(svg.match(/<svg[\s>]/g).length, 1, `${label}: one svg element`);
}

function assertSelfContained(svg, label) {
  assert.ok(!/href\s*=\s*"\s*(https?:)?\/\//i.test(svg), `${label}: external href`);
  assert.ok(!/https?:\/\/(?!www\.w3\.org\/2000\/svg)/.test(svg), `${label}: external url`);
  assert.ok(!/<script/i.test(svg), `${label}: script`);
  assert.ok(!/<foreignObject/i.test(svg), `${label}: foreignObject`);
  assert.ok(!/@import/i.test(svg), `${label}: @import`);
  assert.ok(!/url\s*\(/i.test(svg), `${label}: url(`);
  assert.ok(!/<[^>]*\son\w+\s*=/i.test(svg), `${label}: event handler`);
}

test('x28 svg writes one parseable SVG per view and er.svg, with a rect per node/entity and a path per edge/relation, self-contained', () => {
  const p = place(model);
  const r = run([p.file, 'svg']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(files(p.exports), [...model.views.map((v) => `${v.id}.svg`), 'er.svg'].sort());
  for (const v of model.views) {
    const svg = readFileSync(join(p.exports, `${v.id}.svg`), 'utf8');
    assertWellFormed(svg, v.id);
    assertSelfContained(svg, v.id);
    const nodeRects = tagsOf(svg, 'rect').map(attrs).filter((a) => a['data-node']);
    assert.deepEqual(nodeRects.map((a) => a['data-node']).sort(), viewNodes(v).map((n) => n.id).sort(), `${v.id}: one rect per node`);
    const edgePaths = tagsOf(svg, 'path').map(attrs).filter((a) => a['data-edge']);
    assert.deepEqual(edgePaths.map((a) => a['data-edge']).sort(), viewEdges(v).map((e) => e.id).sort(), `${v.id}: one path per edge`);
    for (const n of viewNodes(v)) assert.ok(svg.includes(`>${n.title.replace(/&/g, '&amp;')}<`), `${v.id}: title of ${n.id}`);
    for (const e of edgePaths) assert.match(e.d, /^M[-\d. ,LMCQ]+$/);
    // each drawn zone enclosure is captioned with the zone's label (not its id); a long label may be cut with an ellipsis
    const drawn = [...svg.matchAll(/<g class="zone" data-zone="([^"]*)">.*?<text [^>]*>([^<]*)<\/text><\/g>/g)];
    for (const [, id, text] of drawn) {
      const label = zoneById.get(id).label.replace(/&/g, '&amp;');
      const want = text.endsWith('…') ? text.slice(0, -1) : text;
      assert.ok(label.startsWith(want) && want.length >= 3, `${v.id}: zone ${id} is captioned with its label, got "${text}"`);
    }
    assert.ok(drawn.length > 0 || v.id !== 'system-context', `${v.id}: zone enclosures drawn`);
  }
  const er = readFileSync(join(p.exports, 'er.svg'), 'utf8');
  assertWellFormed(er, 'er');
  assertSelfContained(er, 'er');
  assert.deepEqual(
    tagsOf(er, 'rect').map(attrs).filter((a) => a['data-entity']).map((a) => a['data-entity']).sort(),
    model.entities.map((e) => e.id).sort(),
  );
  assert.equal(tagsOf(er, 'path').map(attrs).filter((a) => a['data-relation']).length, model.relations.length);
  for (const e of model.entities) for (const f of e.fields) assert.ok(er.includes(`>${f.name}<`), `${e.id}.${f.name} row`);
  assert.ok(er.includes('>PK<') && er.includes('>FK<'), 'PK and FK markers');
});

test('x29 svg edges use the viewer relation palette (assets/viewer/viewer.css) and carry an arrowhead each', () => {
  const css = readFileSync(join(dirname(CLI), '..', 'assets', 'viewer', 'viewer.css'), 'utf8');
  const root = css.slice(css.indexOf(':root{'), css.indexOf('}', css.indexOf(':root{')));
  const palette = Object.fromEntries([...root.matchAll(/--rel-([a-z]+):\s*(#[0-9A-Fa-f]{6})/g)].map((m) => [m[1], m[2].toLowerCase()]));
  assert.ok(Object.keys(palette).length >= 12);
  const v = model.views.find((x) => x.id === 'system-context') ?? model.views[0];
  const svg = toSvgGraph(model, layout, v.id);
  const paths = tagsOf(svg, 'path').map(attrs).filter((a) => a['data-edge']);
  assert.ok(paths.length > 0);
  const byEdge = new Map(model.edges.map((e) => [e.id, e]));
  for (const a of paths) assert.equal(a.stroke.toLowerCase(), palette[byEdge.get(a['data-edge']).type] ?? palette.call, a['data-edge']);
  // arrowheads are drawn as shapes, one per edge, in the edge colour (a marker would need url())
  const heads = tagsOf(svg, 'path').map(attrs).filter((a) => a['data-arrow']);
  assert.deepEqual(heads.map((a) => a['data-arrow']).sort(), paths.map((a) => a['data-edge']).sort());
  for (const a of heads) assert.equal(a.fill.toLowerCase(), palette[byEdge.get(a['data-arrow']).type] ?? palette.call);
});

test('x30 svg model text is XML-escaped: < & " in titles, kinds, entity and field names cannot break out', () => {
  const m = clone(model);
  const bad = 'A <b onload="x()">&amp; "q" \'s\' </text><script>1</script>';
  m.nodes[0].title = bad;
  m.nodes[0].kind = bad;
  m.zones[0].label = bad;
  m.entities[0].name = bad;
  m.entities[0].fields.push({ name: bad, type: bad, provenance: 'declared' });
  const lay = layoutOf(m);
  return lay.then((l) => {
    const outs = [...m.views.map((v) => toSvgGraph(m, l, v.id)), toSvgER(m, l)];
    for (const svg of outs) {
      assertWellFormed(svg, 'hostile');
      assertSelfContained(svg, 'hostile');
      assert.ok(!svg.includes('<b onload'), 'raw markup');
      assert.ok(!svg.includes('<script'), 'raw script');
    }
    assert.ok(outs.some((svg) => svg.includes('&lt;b onload=&quot;x()&quot;&gt;&amp;amp; &quot;q&quot;')), 'escaped text present');
    // the zone caption is the zone's label, escaped, in the view that draws it
    assert.ok(outs.some((svg) => new RegExp(`data-zone="${m.zones[0].id}"[^>]*>.*?<text [^>]*>[^<]*&lt;b onload`).test(svg)), 'escaped zone label present');
  });
});
const layoutOf = (m) => layoutModel(m);

test('x31 svg is deterministic, honours --layout and computes the layout in memory when none exists, and carries no issue data', () => {
  const p = place(model);
  assert.equal(run([p.file, 'svg']).status, 0);
  const a = readAll(p.exports);
  assert.ok(!existsSync(join(p.dir, 'architecture.layout.json')), 'a missing layout is never written');
  assert.equal(run([p.file, 'svg']).status, 0);
  assert.deepEqual(readAll(p.exports), a);
  const ids = issues.issues.map((i) => i.id);
  for (const { f, text } of a) for (const id of ids) assert.ok(!text.includes(id), `${f} contains ${id}`);
  // a layout file beside the model is used, and --layout points elsewhere
  const moved = clone(layout);
  const firstNode = Object.keys(moved.graph.nodes)[0];
  moved.graph.nodes[firstNode].x += 7;
  writeFileSync(join(p.dir, 'architecture.layout.json'), JSON.stringify(moved));
  const out1 = join(fresh('svgout'), 'o');
  assert.equal(run([p.file, 'svg', '--out', out1]).status, 0);
  const view = model.views.find((v) => viewNodes(v).some((n) => n.id === firstNode));
  assert.equal(readFileSync(join(out1, `${view.id}.svg`), 'utf8'), toSvgGraph(model, moved, view.id));
  const other = join(fresh('lay'), 'l.json');
  writeFileSync(other, JSON.stringify(layout));
  const out2 = join(fresh('svgout'), 'o');
  assert.equal(run([p.file, 'svg', '--layout', other, '--out', out2]).status, 0);
  assert.equal(readFileSync(join(out2, `${view.id}.svg`), 'utf8'), toSvgGraph(model, layout, view.id));
  assert.equal(toSvgGraph(model, layout, view.id), toSvgGraph(model, layout, view.id));
  assert.equal(toSvgER(model, layout), toSvgER(model, layout));
  assert.equal(run([p.file, 'svg', '--layout', join(tmp, 'nope.json')]).status, 2);
  assert.equal(run([p.file, 'svg', '--view', 'nope']).status, 2);
});

// ---- png: headless Chromium ----
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test('x32 findChromium honours CHROME_PATH, searches the known paths, and returns null when CHROME_PATH points nowhere and nothing else exists', () => {
  const only = (...paths) => (p) => paths.includes(p);
  // CHROME_PATH wins over a known path
  assert.equal(findChromium({ env: { CHROME_PATH: '/x/mychrome' }, platform: 'darwin', exists: only('/x/mychrome', MAC_CHROME) }), '/x/mychrome');
  // known paths per platform
  assert.equal(findChromium({ env: {}, platform: 'darwin', exists: only(MAC_CHROME) }), MAC_CHROME);
  assert.equal(findChromium({ env: { PATH: '/opt/bin:/usr/bin' }, platform: 'linux', exists: only('/usr/bin/chromium') }), '/usr/bin/chromium');
  assert.equal(findChromium({ env: { PATH: '/opt/bin:/usr/bin' }, platform: 'linux', exists: only('/opt/bin/google-chrome', '/usr/bin/chromium') }), '/opt/bin/google-chrome');
  const pf = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  assert.equal(findChromium({ env: { ProgramFiles: 'C:\\Program Files' }, platform: 'win32', exists: only(pf) }), pf);
  // CHROME_PATH pointing nowhere does not hide a real install, and with no install it is null
  assert.equal(findChromium({ env: { CHROME_PATH: '/nowhere/chrome' }, platform: 'darwin', exists: only(MAC_CHROME) }), MAC_CHROME);
  for (const platform of ['darwin', 'linux', 'win32', 'freebsd']) {
    assert.equal(findChromium({ env: { CHROME_PATH: '/nowhere/chrome', PATH: '/usr/bin' }, platform, exists: () => false }), null, platform);
  }
});

// A child process that believes it runs on a platform with no known browser location, with an empty PATH.
const noBrowserPreload = join(tmp, 'no-browser-preload.mjs');
writeFileSync(noBrowserPreload, "Object.defineProperty(process, 'platform', { value: 'freebsd' });\n");
const childEnv = (extra) => Object.assign({}, process.env, extra);
const runNoBrowser = (args) => spawnSync(process.execPath, ['--import', noBrowserPreload, CLI, ...args], {
  encoding: 'utf8',
  env: childEnv({ CHROME_PATH: join(tmp, 'no-such-chrome'), PATH: join(tmp, 'empty-path') }),
});

test('x33 png with no browser exits 3, prints one line naming CHROME_PATH and writes nothing', () => {
  const p = place(model);
  const out = join(fresh('pngout'), 'o');
  for (const args of [[p.file, 'png'], [p.file, 'png', '--out', out]]) {
    const r = runNoBrowser(args);
    assert.equal(r.status, 3, r.stderr);
    const all = (r.stdout + r.stderr).trim().split('\n').filter(Boolean);
    assert.equal(all.length, 1, `one line, got: ${all.join(' | ')}`);
    assert.match(all[0], /CHROME_PATH/);
  }
  assert.ok(!existsSync(p.exports), 'the default exports dir was not created');
  assert.ok(!existsSync(out), 'the --out dir was not created');
});

test('x34 the chromium arguments are an array: --headless, a temp --user-data-dir, --screenshot, --window-size, a file:// url, no shell', () => {
  const udd = join(fresh('chrome-udd'), 'profile');
  const args = chromiumArgs({ userDataDir: udd, width: 640, height: 480, screenshot: '/t/out.png', url: 'file:///t/in.svg' });
  assert.ok(Array.isArray(args) && args.every((a) => typeof a === 'string'));
  assert.ok(args.includes('--headless') || args.some((a) => a.startsWith('--headless=')));
  assert.ok(args.includes('--disable-gpu'));
  assert.ok(args.includes(`--user-data-dir=${udd}`));
  assert.ok(args.includes('--screenshot=/t/out.png'));
  assert.ok(args.includes('--window-size=640,480'));
  assert.equal(args[args.length - 1], 'file:///t/in.svg');
  // hostile characters stay one argument each: nothing is joined into a command line
  const weird = chromiumArgs({ userDataDir: '/t/a b;rm -rf', width: 1, height: 2, screenshot: '/t/o $(x).png', url: 'file:///t/i%20n.svg' });
  assert.ok(weird.includes('--user-data-dir=/t/a b;rm -rf') && weird.includes('--screenshot=/t/o $(x).png'));
  // the implementation spawns without a shell
  const src = readFileSync(CLI, 'utf8');
  assert.ok(!/shell\s*:\s*true/.test(src), 'no shell: true');
  assert.ok(!/(?<![.\w])exec\(|(?<![.\w])execSync\(/.test(src), 'no exec/execSync');
});

// A stand-in browser: records its argv, then writes a PNG (signature only) where --screenshot says.
function fakeChrome(behaviour = 'ok') {
  const dir = fresh('fakechrome');
  const log = join(dir, 'argv.jsonl');
  const exe = join(dir, 'fake-chrome.mjs');
  writeFileSync(exe, `#!${process.execPath}
import { appendFileSync, writeFileSync, existsSync } from 'node:fs';
const args = process.argv.slice(2);
const udd = args.find((a) => a.startsWith('--user-data-dir='))?.slice(16);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, uddExists: !!udd && existsSync(udd) }) + '\\n');
if (${JSON.stringify(behaviour)} === 'fail') { console.error('fake chrome exploded'); process.exit(7); }
const shot = args.find((a) => a.startsWith('--screenshot='))?.slice(13);
writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]));
// 'linger': what a loaded real Chrome does - the image is written and announced on stderr, the process stays alive.
if (${JSON.stringify(behaviour)} === 'linger') { console.error('10 bytes written to file ' + shot); setTimeout(() => process.exit(0), 45000); }
`);
  chmodSync(exe, 0o755);
  return { exe, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}
const runWith = (args, env) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: childEnv(env) });

test('x35 png with a browser present writes one .png per svg (PNG signature), spawns it once per image with a throwaway profile and removes it', { skip: process.platform === 'win32' }, () => {
  const fake = fakeChrome();
  const p = place(model);
  const r = runWith([p.file, 'png'], { CHROME_PATH: fake.exe });
  assert.equal(r.status, 0, r.stderr);
  const svgOut = join(fresh('svgref'), 'o');
  assert.equal(run([p.file, 'svg', '--out', svgOut]).status, 0);
  const expected = files(svgOut).map((f) => f.replace(/\.svg$/, '.png'));
  assert.deepEqual(files(p.exports), expected, 'a png per svg, no svg left behind');
  for (const f of expected) assert.deepEqual(readFileSync(join(p.exports, f)).subarray(0, 8), PNG_SIG, f);
  const calls = fake.calls();
  assert.equal(calls.length, expected.length);
  for (const { args, uddExists } of calls) {
    assert.ok(uddExists, 'the profile dir existed while the browser ran');
    assert.ok(args.includes('--headless') || args.some((a) => a.startsWith('--headless=')));
    const udd = args.find((a) => a.startsWith('--user-data-dir=')).slice(16);
    assert.ok(udd.startsWith(tmpdir()), `profile under os.tmpdir(): ${udd}`);
    assert.ok(!existsSync(udd), 'the profile dir was removed afterwards');
    assert.match(args.find((a) => a.startsWith('--window-size=')), /^--window-size=\d+,\d+$/);
    assert.match(args[args.length - 1], /^file:\/\/\/.*\.svg$/);
  }
});

test('x36 a browser failure exits 2 with the message and writes no png', { skip: process.platform === 'win32' }, () => {
  const fake = fakeChrome('fail');
  const p = place(model);
  const r = runWith([p.file, 'png'], { CHROME_PATH: fake.exe });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /fake chrome exploded|chrom/i);
  assert.ok(!files(p.exports).some((f) => f.endsWith('.png')), 'no png written for a failed render');
});

test('x37 the real browser rasterises the svg to a PNG (skipped when no Chromium is installed)', (t) => {
  const chrome = findChromium();
  if (!chrome) return t.skip('no Chrome/Chromium found; set CHROME_PATH to run');
  const p = place(model);
  const r = run([p.file, 'png', '--view', model.views[0].id]);
  assert.equal(r.status, 0, r.stderr);
  const pngs = files(p.exports).filter((f) => f.endsWith('.png'));
  assert.deepEqual(pngs, [`${model.views[0].id}.png`]);
  const buf = readFileSync(join(p.exports, pngs[0]));
  assert.deepEqual(buf.subarray(0, 8), PNG_SIG);
  assert.ok(buf.length > 200, 'a real image, not a stub');
});

// BUG-14: a loaded Chrome writes the screenshot and announces it ("N bytes written to file <path>") but can stay
// alive for much longer than the render took; waiting on its exit turned that into a 30s kill and a false "timed out".
test('x39 a browser that has written and announced the image but does not exit is not waited on: png exits 0 promptly with the image', { skip: process.platform === 'win32' }, () => {
  const fake = fakeChrome('linger');
  const p = place(model);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, p.file, 'png', '--view', model.views[0].id], { encoding: 'utf8', env: childEnv({ CHROME_PATH: fake.exe }), timeout: 20000 });
  assert.equal(r.status, 0, `exit ${r.status} after ${Date.now() - t0}ms: ${r.stderr}`);
  assert.ok(Date.now() - t0 < 15000, `returned in ${Date.now() - t0}ms, not after the browser's own lifetime or a timeout`);
  const pngs = files(p.exports).filter((f) => f.endsWith('.png'));
  assert.deepEqual(pngs, [`${model.views[0].id}.png`]);
  assert.deepEqual(readFileSync(join(p.exports, pngs[0])).subarray(0, 8), PNG_SIG);
  const udd = fake.calls()[0].args.find((a) => a.startsWith('--user-data-dir=')).slice(16);
  assert.ok(!existsSync(udd), 'the profile dir was removed afterwards');
});

test('x38 svg draws the depends, lineage and artifact edge types in a style of their own (not the call fallback), matching the viewer relation table', async () => {
  const css = readFileSync(join(dirname(CLI), '..', 'assets', 'viewer', 'viewer.css'), 'utf8');
  const root = css.slice(css.indexOf(':root{'), css.indexOf('}', css.indexOf(':root{')));
  const palette = Object.fromEntries([...root.matchAll(/--rel-([a-z]+):\s*(#[0-9A-Fa-f]{6})/g)].map((m) => [m[1], m[2].toLowerCase()]));
  const viewerSrc = readFileSync(join(dirname(CLI), '..', 'assets', 'viewer', 'viewer.js'), 'utf8');
  const mod = { exports: {} };
  new Function('module', viewerSrc)(mod);
  const NEW = ['depends', 'lineage', 'artifact'];
  const m = clone(model);
  m.edges.forEach((e, i) => { e.type = NEW[i % NEW.length]; });
  const lay = await layoutOf(m);
  const v = m.views.find((x) => x.id === 'system-context') ?? m.views[0];
  const svg = toSvgGraph(m, lay, v.id);
  const paths = tagsOf(svg, 'path').map(attrs).filter((a) => a['data-edge']);
  assert.ok(paths.length >= 3, 'the view draws edges of all three types');
  const byEdge = new Map(m.edges.map((e) => [e.id, e]));
  const seen = new Set();
  for (const a of paths) {
    const type = byEdge.get(a['data-edge']).type;
    seen.add(type);
    assert.equal(a.stroke.toLowerCase(), palette[type], `${a['data-edge']} (${type}) uses its own palette entry`);
    assert.notEqual(a.stroke.toLowerCase(), palette.call, `${type} is not the call colour`);
    const rel = mod.exports.REL[type];
    assert.equal(a['stroke-width'], String(rel.w), `${type} stroke width mirrors the viewer`);
    assert.equal(a['stroke-dasharray'], rel.dash ?? undefined, `${type} dash mirrors the viewer`);
  }
  assert.deepEqual([...seen].sort(), [...NEW].sort());
});

// A model where rating-service is a monolith: two section nodes (parent set) with their own line ranges and an
// edge touching one of them. Sections are kept off the graph everywhere (layout, viewer, svg), so the text exports agree.
const sectioned = () => {
  const m = clone(model);
  const base = m.nodes.find((n) => n.id === 'rating-service');
  m.nodes.push(
    { ...clone(base), id: 'rating-quote-part', title: 'Zeta quote section', parent: 'rating-service', evidence: [{ path: base.paths[0], lines: '10-40' }] },
    { ...clone(base), id: 'rating-cache-part', title: 'Omega cache section', parent: 'rating-service', evidence: [{ path: base.paths[0], lines: '60-90' }] },
  );
  m.edges.push({ id: 'e-section-x', from: 'rating-quote-part', to: 'rating-service', type: 'call', desc: 'inside the monolith', evidence: [{ path: base.paths[0], lines: '10-40' }], confidence: 'verified' });
  return m;
};

test('x40 mermaid and plantuml draw no box or edge for a section node, in a whole-model view, a zone view and a node view', () => {
  const m = sectioned();
  const views = [undefined, ...m.views.map((v) => v.id)];
  m.views.push({ id: 'named-section', title: 'Named', nodes: ['rating-service', 'rating-quote-part'] });
  views.push('named-section');
  for (const v of views) {
    for (const [what, out] of [['mermaid', toMermaidFlowchart(m, v)], ['plantuml', toPlantUmlComponent(m, v)]]) {
      assert.ok(!out.includes('Zeta quote section') && !out.includes('Omega cache section'), `${what} ${v ?? 'whole model'}: no section title`);
      assert.ok(!out.includes('rating-quote-part') && !out.includes('rating-cache-part'), `${what} ${v ?? 'whole model'}: no section id`);
      assert.ok(!out.includes('inside the monolith'), `${what} ${v ?? 'whole model'}: no edge of a section`);
    }
  }
  // the parent is still drawn, and a section-free model is unchanged
  assert.ok(decode(toMermaidFlowchart(m)).includes(model.nodes.find((n) => n.id === 'rating-service').title));
  assert.equal(toMermaidFlowchart(model), toMermaidFlowchart(clone(model)));
});

test('x41 the markdown summary lists a parent\'s sections under its row with their line ranges, not as top-level nodes or edges', () => {
  const m = sectioned();
  const { text } = mdOf(m);
  const nodes = section(text, 'Nodes');
  // never a top-level node row
  assert.ok(!nodes.some((l) => /^- \*\*rating-(quote|cache)-part\*\*/.test(l)), 'a section is not a top-level node');
  const i = nodes.findIndex((l) => l.startsWith('- **rating-service**'));
  assert.ok(i >= 0, 'the parent row is there');
  const block = [];
  for (const l of nodes.slice(i + 1)) { if (!l.startsWith('  ')) break; block.push(l); }
  const sec = block.filter((l) => l.includes('rating-quote-part') || l.includes('rating-cache-part'));
  assert.equal(sec.length, 2, 'both sections are listed under the parent');
  assert.ok(sec.find((l) => l.includes('Omega cache section')).includes('60-90'), 'the line range of the section');
  assert.ok(sec.find((l) => l.includes('Zeta quote section')).includes('10-40'), 'the line range of the section');
  assert.ok(sec[0].includes('rating-cache-part'), 'ordered by id');
  // no edge row names a section
  assert.ok(!section(text, 'Edges').join('\n').includes('rating-quote-part'), 'no edge of a section');
  // a view without the parent lists no sections
  const v = mdOf(m, ['--view', 'system-context'], 'system-context.md').text;
  assert.equal(v.includes('rating-quote-part'), m.views.find((x) => x.id === 'system-context') && viewNodes(m.views.find((x) => x.id === 'system-context')).some((n) => n.id === 'rating-service'));
  // a model without sections prints no Sections line
  assert.ok(!mdOf(model).text.includes('Sections'));
});

test('x42 a sub-view svg export draws the view\'s own layout when the layout file has one, and the global graph layout otherwise', () => {
  assert.ok(layout.views && Object.keys(layout.views).length, 'the computed layout carries per-view layouts');
  const v = model.views.find((x) => layout.views[x.id] && viewNodes(x).length > 1);
  assert.ok(v, 'a golden view has its own layout');
  const id = viewNodes(v)[0].id;
  // a layout whose view entry differs from the global graph for that view's first node
  const own = clone(layout);
  own.views[v.id].nodes[id].x += 123;
  own.views[v.id].nodes[id].y += 45;
  const fromOwn = toSvgGraph(model, own, v.id);
  const viewOnly = { graph: own.views[v.id] };
  assert.equal(fromOwn, toSvgGraph(model, viewOnly, v.id), 'the view\'s layout is what is drawn');
  assert.notEqual(fromOwn, toSvgGraph(model, { graph: own.graph }, v.id), 'the global layout would draw something else');
  const rectX = (svg) => Number(tagsOf(svg, 'rect').map(attrs).find((a) => a['data-node'] === id).x);
  const others = viewNodes(v).slice(1).map((n) => n.id);
  const relX = (svg) => others.map((o) => Number(tagsOf(svg, 'rect').map(attrs).find((a) => a['data-node'] === o).x) - rectX(svg));
  assert.notDeepEqual(relX(fromOwn), relX(toSvgGraph(model, { graph: own.graph }, v.id)), 'the moved node sits elsewhere relative to its neighbours');
  // no entry for this view, no views section at all, or an entry that does not cover the view: the global graph
  const noEntry = clone(own);
  delete noEntry.views[v.id];
  assert.equal(toSvgGraph(model, noEntry, v.id), toSvgGraph(model, { graph: own.graph }, v.id), 'no entry for the view falls back to graph');
  const partial = clone(own);
  delete partial.views[v.id].nodes[id];
  assert.equal(toSvgGraph(model, partial, v.id), toSvgGraph(model, { graph: own.graph }, v.id), 'an entry that omits a node of the view falls back to graph');
  // deterministic, and the CLI reads the same file
  assert.equal(fromOwn, toSvgGraph(model, clone(own), v.id));
  const p = place(model);
  writeFileSync(join(p.dir, 'architecture.layout.json'), JSON.stringify(own));
  assert.equal(run([p.file, 'svg']).status, 0);
  assert.equal(readFileSync(join(p.exports, `${v.id}.svg`), 'utf8'), fromOwn, 'the CLI draws the view\'s own layout');
});
