import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Case ids (r1, r2, ...) lead every title so the suite prints them first.
// The architecture-map skill's model-contract references must stay in step with
// schema/archmap-model.schema.json: every key and enum value the schema defines is named.
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const schema = JSON.parse(read('schema/archmap-model.schema.json'));
const modelSchemaMd = read('skills/architecture-map/references/model-schema.md');
const taxonomyMd = read('skills/architecture-map/references/relation-taxonomy.md');
const sequencesMd = read('skills/architecture-map/references/sequences.md');

// A name counts as documented when it appears as a whole token (not as part of a longer word).
const tokenRe = (name) =>
  new RegExp(`(?<![A-Za-z0-9_-])${name.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')}(?![A-Za-z0-9_-])`);
const missing = (text, names) => names.filter((n) => !tokenRe(n).test(text));

// Node kinds are an open string in the schema; docs/design.md section 5 lists the recommended ones.
const NODE_KINDS = ['app', 'module', 'route-group', 'service', 'store', 'queue', 'job', 'external'];

test('r1 every top-level and meta property of the schema is named in model-schema.md', () => {
  const top = Object.keys(schema.properties);
  const meta = Object.keys(schema.properties.meta.properties);
  assert.ok(top.length >= 9 && meta.length >= 7, 'schema read sanity');
  assert.deepEqual(missing(modelSchemaMd, top), [], 'top-level keys missing');
  assert.deepEqual(missing(modelSchemaMd, meta), [], 'meta keys missing');
  // User-authored fields and field provenance values are part of the contract.
  assert.deepEqual(missing(modelSchemaMd, ['locked', 'notes', 'pinned', 'declared', 'observed', 'inferred']), []);
});

test('r2 every edge type, zone kind and node kind appears in relation-taxonomy.md', () => {
  const edgeTypes = schema.$defs.edge.properties.type.enum;
  const zoneKinds = schema.$defs.zone.properties.kind.enum;
  const confidence = schema.$defs.edge.properties.confidence.enum;
  assert.equal(edgeTypes.length, 15);
  assert.deepEqual(missing(taxonomyMd, edgeTypes), [], 'edge types missing');
  assert.deepEqual(missing(taxonomyMd, zoneKinds), [], 'zone kinds missing');
  assert.deepEqual(missing(taxonomyMd, confidence), [], 'confidence values missing');
  assert.deepEqual(missing(taxonomyMd, NODE_KINDS), [], 'node kinds missing');
  assert.deepEqual(missing(taxonomyMd, ['async']), []);
});

test('r3 model-schema.md has an explorer fragment-contract section', () => {
  assert.match(modelSchemaMd, /^#{1,3} .*fragment contract/im, 'heading naming the fragment contract');
  const section = modelSchemaMd.split(/^#{1,3} .*fragment contract.*$/im)[1] ?? '';
  assert.deepEqual(missing(section, ['nodes', 'edges', 'entities', 'access', 'evidence', 'coverage', 'skipped']), []);
});

test('r4 sequences.md names every step key and frag value from the schema', () => {
  const d = schema.$defs;
  const keys = new Set([
    ...Object.keys(d.stepMessage.properties),
    ...Object.keys(d.stepFragment.properties),
    ...Object.keys(d.stepNote.properties),
  ]);
  const frags = d.stepFragment.properties.frag.enum;
  assert.deepEqual(missing(sequencesMd, [...keys]), [], 'step keys missing');
  assert.deepEqual(missing(sequencesMd, frags), [], 'frag values missing');
});

test('r5 the four platform stack references describe the edge types the taxonomy now has and no longer say it has none', () => {
  const refs = {
    containers: read('skills/architecture-map/references/stack-containers.md'),
    pipelines: read('skills/architecture-map/references/stack-pipelines.md'),
    iac: read('skills/architecture-map/references/stack-iac.md'),
    'data-platform': read('skills/architecture-map/references/stack-data-platform.md'),
  };
  const mentions = { containers: ['depends'], pipelines: ['artifact', 'depends'], iac: ['depends'], 'data-platform': ['lineage'] };
  for (const [stack, text] of Object.entries(refs)) {
    assert.doesNotMatch(text, /no relation of its own/i, `${stack}: still says the taxonomy has no relation for it`);
    assert.deepEqual(missing(text, mentions[stack]), [], `${stack}: edge types not described`);
  }
});

test('r7 the confidence part of model-schema.md describes the evidence-site downgrade: owned files, comment-only lines, the exempt edges, and where it is counted', () => {
  const part = modelSchemaMd.split(/\n\s*\n/).find((p) => /separate `confidence` scale/.test(p)) ?? '';
  assert.notEqual(part, '', 'the paragraph about the confidence scale');
  assert.match(part, /downgrad/i, 'says the merge downgrades');
  assert.match(part, /`verified`[^.]*`inferred`|`inferred`[^.]*`verified`/, 'names the verified to inferred change');
  assert.match(part, /own(s|ed)?\b[^.]*\bfrom\b|\bfrom\b[^.]*\bown(s|ed)?\b/i, 'ties the evidence to a file the from node owns');
  assert.match(part, /no node owns|owned by no node|owns no/i, 'says evidence in a file no node owns counts as outside');
  assert.match(part, /comment/i, 'names comment-only ranges');
  assert.match(part, /--repo/, 'comment check needs --repo');
  assert.match(part, /meta\.commit|`commit`/, 'comment check needs the commit');
  assert.match(part, /`static`/, 'static edges are exempt');
  assert.match(part, /introspection/, 'introspection edges are exempt');
  assert.match(part, /kept/i, 'the edge and its evidence are kept');
  assert.match(part, /`skipped`/, 'the reason and count go into the skipped row');
  assert.match(part, /explorer/i, 'the row is the area explorer row');
});

test('r6 the Nodes item of the four platform stack references says merge already makes the level-3 nodes and tells the explorer to cite the same block', () => {
  const refs = ['containers', 'pipelines', 'iac', 'data-platform'];
  for (const stack of refs) {
    const text = read(`skills/architecture-map/references/stack-${stack}.md`);
    const nodes = text.match(/^1\. \*\*Nodes\.\*\*[\s\S]*?(?=^2\. \*\*Edges)/m)?.[0] ?? '';
    assert.notEqual(nodes, '', `${stack}: no Nodes item`);
    assert.match(nodes, /merge script already makes/i, `${stack}: does not say merge already makes the nodes`);
    assert.match(nodes, /find\(\)/, `${stack}: does not name find() as the reuse`);
    assert.match(nodes, /cite/i, `${stack}: does not tell the explorer to cite the same block`);
    assert.doesNotMatch(nodes, /is not an architecture node by itself|is not fifty nodes|a group, not a node|not as nodes of their own/i, `${stack}: still tells the explorer the opposite`);
  }
});
