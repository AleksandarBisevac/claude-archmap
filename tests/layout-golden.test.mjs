import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GROUPED_FIXTURES, STATE_FIXTURES, SNAPSHOT_DIR, snapshotPath, statesPath, snapshotText, groupStates } from './helpers/layout-fixtures.mjs';
import { layoutModel } from '../scripts/layout.mjs';

// Case ids (lg1, lg2) lead every title so the suite prints them first.
// Golden snapshots of the grouped views of scripts/layout.mjs (packing, routing, badges, drawing choice): the golden model of the
// repository has 34 nodes, below GROUP_NODES_MIN, so these fixtures are the committed output that covers the grouped code.

// The spoke and corridor fixtures are below GROUP_NODES_MIN: layoutModel draws no `groups` for them (their tests lay out a group state
// through layoutGroupState), so their <name>.layout.json pins the ungrouped layout and their <name>.states.json (lg1 below) pins the
// grouped states. The others reach the grouped code through layoutModel.
const NO_GROUPS = ['spoke', 'corridor'];

for (const [name, build] of Object.entries(GROUPED_FIXTURES)) {
  test(`lg1 ${name}: layoutModel output equals tests/fixtures/layout/${name}.layout.json byte for byte, and two runs are identical`, async () => {
    const a = snapshotText(await layoutModel(build()));
    const b = snapshotText(await layoutModel(build()));
    assert.equal(a, b, 'two runs are identical');
    const grouped = Object.values(JSON.parse(a).views).some((v) => v.groups);
    assert.equal(grouped, !NO_GROUPS.includes(name), `${name}: layoutModel ${NO_GROUPS.includes(name) ? 'draws no groups' : 'draws grouped views'}`);
    assert.equal(a, readFileSync(snapshotPath(name), 'utf8'),
      `the layout of ${name} differs from its snapshot; if the change is intended run: node tests/helpers/layout-fixtures.mjs --write`);
  });
}

for (const [name, build] of Object.entries(STATE_FIXTURES)) {
  test(`lg1 ${name}: the group states (overview and each open group) equal tests/fixtures/layout/${name}.states.json byte for byte, and two runs are identical`, async () => {
    const a = snapshotText(await groupStates(build()));
    const b = snapshotText(await groupStates(build()));
    assert.equal(a, b, 'two runs are identical');
    const states = JSON.parse(a);
    assert.ok(Object.keys(states).length > 2, `${name}: an overview and open states (${Object.keys(states).join(', ')})`);
    assert.equal(a, readFileSync(statesPath(name), 'utf8'),
      `the group states of ${name} differ from their snapshot; if the change is intended run: node tests/helpers/layout-fixtures.mjs --write`);
  });
}

test('lg1 the snapshot directory holds one snapshot per grouped fixture and nothing else', () => {
  const want = [...Object.keys(GROUPED_FIXTURES).map((n) => `${n}.layout.json`), ...Object.keys(STATE_FIXTURES).map((n) => `${n}.states.json`)].sort();
  assert.deepEqual(readdirSync(SNAPSHOT_DIR).sort(), want);
});

test('lg2 the snapshots are rewritten only by node tests/helpers/layout-fixtures.mjs --write, never by a test', () => {
  const helper = readFileSync(fileURLToPath(new URL('./helpers/layout-fixtures.mjs', import.meta.url)), 'utf8');
  // the helper writes only behind the --write command line, never on import
  const writes = [...helper.matchAll(/\bwriteFileSync\(/g)].length;
  assert.equal(writes, 2, 'two write sites in the helper (layouts, states), both behind --write');
  assert.match(helper, /if \(process\.argv\[1\] && [^\n]*=== process\.argv\[1\]\) \{[\s\S]*'--write'[\s\S]*writeFileSync\(/, 'the write sits behind the --write command line');
  const own = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.ok(!/\b(writeFileSync|appendFileSync|renameSync|copyFileSync|rmSync|unlinkSync)\(/.test(own.replace(/\/\/.*|'[^'\n]*'|`[^`\n]*`|\/(?:[^/\n\\]|\\.)+\/[a-z]*/g, '')), 'this test file calls no write function');
});
