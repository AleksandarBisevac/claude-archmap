import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const text = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const read = (p) => JSON.parse(text(p));

// The `## [x.y.z] - YYYY-MM-DD` headings of a Keep a Changelog file, newest first as written.
const versionHeadings = (changelog) =>
  [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\](?: - (\d{4}-\d{2}-\d{2}))?\s*$/gm)].map((m) => ({ version: m[1], date: m[2] }));

test('plugin manifest names the plugin archmap with a semver version', () => {
  const plugin = read('.claude-plugin/plugin.json');
  assert.equal(plugin.name, 'archmap');
  assert.match(plugin.version, /^\d+\.\d+\.\d+$/);
});

test('mf3 the newest CHANGELOG version heading equals plugin.json\'s version, is dated, and sits below an Unreleased heading that holds only change entries', () => {
  const changelog = text('CHANGELOG.md');
  const headings = versionHeadings(changelog);
  assert.ok(headings.length > 0, 'CHANGELOG.md has at least one "## [x.y.z] - YYYY-MM-DD" version heading');
  const [newest] = headings;
  assert.equal(newest.version, read('.claude-plugin/plugin.json').version, 'the newest CHANGELOG version is the version plugin.json carries');
  assert.match(newest.date ?? '', /^\d{4}-\d{2}-\d{2}$/, `the ${newest.version} heading carries its release date`);
  const unreleased = changelog.indexOf('## [Unreleased]');
  const first = changelog.indexOf(`## [${newest.version}]`);
  assert.ok(unreleased >= 0 && unreleased < first, 'the Unreleased heading sits above the newest version');
  // After a release the Unreleased section collects the next entries (Keep a Changelog): `###` kinds and list items only.
  const pending = changelog.slice(unreleased + '## [Unreleased]'.length, first).split('\n').filter((l) => l.trim() !== '');
  for (const l of pending) assert.match(l, /^(### \S|- \S|\s+\S)/, `the Unreleased section holds only change entries: "${l}"`);
});

test('mf4 the CHANGELOG version check fails on a heading that differs from the plugin version and passes on a matching pair', () => {
  const doc = (v) => `# Changelog\n\n## [Unreleased]\n\n## [${v}] - 2026-11-01\n\n### Added\n- x\n\n## [0.0.1] - 2026-01-01\n`;
  assert.deepEqual(versionHeadings(doc('1.0.0')).map((h) => h.version), ['1.0.0', '0.0.1'], 'headings are read newest first');
  assert.equal(versionHeadings(doc('1.0.0'))[0].version, '1.0.0', 'the pair 1.0.0/1.0.0 matches');
  assert.notEqual(versionHeadings(doc('0.9.0'))[0].version, '1.0.0', 'a 0.9.0 heading does not match 1.0.0');
  assert.deepEqual(versionHeadings('## [Unreleased]\n\n### Added\n- x\n'), [], 'an Unreleased-only changelog has no version heading');
});

test('dev marketplace lists archmap from the repo root', () => {
  const market = read('.claude-plugin/marketplace.json');
  const entry = market.plugins.find((p) => p.name === 'archmap');
  assert.ok(entry);
  assert.equal(entry.source, './');
});

// The comparisons the release-entry cases make, as pure functions so a case can prove they bite on a bad pair.
const sameText = (a, b) => a === b;
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const preRelease = (s) => /pre-?release/i.test(s);

const devEntry = () => read('.claude-plugin/marketplace.json').plugins.find((p) => p.name === 'archmap');
const releaseEntry = () => read('docs/release/marketplace-entry.json');

test('mf5 the release entry has the published shape, its description equals the dev marketplace\'s and neither says pre-release', () => {
  const entry = releaseEntry();
  assert.equal(entry.name, 'archmap');
  assert.deepEqual(entry.source, { source: 'github', repo: 'AleksandarBisevac/claude-archmap' });
  assert.equal(entry.category, 'documentation');
  assert.equal(entry.strict, true);
  assert.equal(entry.homepage, read('.claude-plugin/plugin.json').homepage);
  assert.equal(typeof entry.description, 'string');
  assert.ok(entry.description.length > 0, 'the release entry has a description');
  assert.ok(sameText(entry.description, devEntry().description), 'the release entry description equals the dev marketplace description word for word');
  assert.ok(!preRelease(entry.description), 'the release entry description carries no pre-release note');
  assert.ok(!preRelease(devEntry().description), 'the dev marketplace description carries no pre-release note');
});

test('mf6 the release entry\'s tags equal plugin.json\'s keywords, crud-matrix included', () => {
  const { keywords } = read('.claude-plugin/plugin.json');
  const { tags } = releaseEntry();
  assert.ok(Array.isArray(tags));
  assert.ok(tags.includes('crud-matrix'), 'crud-matrix is a tag');
  assert.ok(sameList(tags, keywords), 'the tags equal the keywords, in order');
});

test('mf7 the release-entry comparisons fail on a differing description, a differing tag list and a pre-release note', () => {
  assert.ok(sameText('a b', 'a b'));
  assert.ok(!sameText('a b', 'a  b'), 'a one-space difference is a difference');
  assert.ok(!sameText('Maps architecture.', 'Maps architecture. Pre-release.'), 'a trailing note is a difference');
  assert.ok(sameList(['a', 'b'], ['a', 'b']));
  assert.ok(!sameList(['a'], ['a', 'crud-matrix']), 'a missing tag is a difference');
  assert.ok(!sameList(['a', 'b'], ['a', 'c']), 'a different tag is a difference');
  assert.ok(preRelease('Maps architecture. Pre-release: 0.9.0.'));
  assert.ok(preRelease('a prerelease build'));
  assert.ok(!preRelease('The first release.'));
});

// The non-blank lines of the `## [Unreleased]` section (up to the newest version heading), or null when the section is absent or not above a version heading.
const unreleasedLines = (changelog) => {
  const start = changelog.indexOf('## [Unreleased]');
  const first = versionHeadings(changelog)[0];
  const end = first ? changelog.indexOf(`## [${first.version}]`) : -1;
  if (start < 0 || end < start) return null;
  return changelog.slice(start + '## [Unreleased]'.length, end).split('\n').filter((l) => l.trim() !== '');
};
const entryShape = (l) => /^(### \S|- \S|\s+\S)/.test(l);
// The stable shape of the Unreleased section: present above the newest version entry, every line well formed; never which entries it holds, or whether it holds any.
const unreleasedShapeOk = (changelog) => {
  const lines = unreleasedLines(changelog);
  return lines !== null && lines.every(entryShape);
};

// The self-build counts the 1.0.0 entry states for the committed map, read from the entry and from the model.
const countsIn = (entry) => {
  const m = entry.match(/(\d+) nodes, (\d+) edges, (\d+) entit(?:y|ies), (\d+) sequences and (\d+) views/);
  return m && m.slice(1).map(Number);
};

test('mf9 the CHANGELOG 1.0.0 and 1.1.0 entries record the counts of the map they shipped with, and the newest entry that states map counts (Unreleased, else the newest version) the counts of the committed map', () => {
  const changelog = text('CHANGELOG.md');
  const entry = (heading) => {
    const start = changelog.indexOf(heading);
    assert.ok(start >= 0, `CHANGELOG.md has a ${heading} entry`);
    const next = changelog.indexOf('\n## [', start + 1);
    return changelog.slice(start, next < 0 ? undefined : next);
  };
  // 1.0.0 shipped with the map updated at 63d7495, 1.1.0 with the map updated at the 1.1.0 head; released entries are records
  assert.deepEqual(countsIn(entry('## [1.0.0]')), [34, 23, 1, 4, 5], 'the 1.0.0 entry states the counts of the map it shipped with');
  assert.deepEqual(countsIn(entry('## [1.1.0]')), [51, 41, 1, 4, 6], 'the 1.1.0 entry keeps the counts of the map it shipped with');
  assert.match(entry('## [1.1.0]'), /updated at the 1\.1\.0 head with `\/archmap:update`, which adds the pipeline of `\.github\/workflows\/ci\.yml`/, 'the 1.1.0 entry keeps its map sentence');
  assert.deepEqual(countsIn(entry('## [1.4.0]')), [51, 41, 1, 4, 6], 'the 1.4.0 entry keeps the counts of the map it shipped with');
  // The Unreleased section collects the next entries; only its shape is pinned here (mf8 checks the check itself), never its content or emptiness
  assert.ok(unreleasedShapeOk(changelog), 'the CHANGELOG has a well-formed Unreleased section above its newest version entry');
  const newest = versionHeadings(changelog)[0];
  assert.equal(newest.version, read('.claude-plugin/plugin.json').version, 'the newest CHANGELOG version entry is the version plugin.json carries');
  // a map rebuilt after a release is recorded under Unreleased; the released entry keeps the counts it shipped with
  const stated = countsIn(entry('## [Unreleased]')) ?? countsIn(entry(`## [${newest.version}]`));
  assert.ok(stated, 'Unreleased or the newest version entry states "N nodes, N edges, N entity, N sequences and N views"');
  const model = read('docs/architecture/architecture.model.json');
  const actual = [model.nodes, model.edges, model.entities, model.sequences, model.views].map((a) => a.length);
  assert.deepEqual(stated, actual, 'the counts in the newest entry that states them equal the committed model');
  const selfRow = text('skills/architecture-map/evals/README.md').split('\n').find((l) => /^\| self-build run \d \([^|]*\), the committed map \|/.test(l));
  assert.ok(selfRow, 'the evals README has a committed-map self-build row');
  assert.deepEqual(selfRow.split('|').slice(-6, -1).map((c) => Number(c.trim())), stated, 'the counts in the newest entry that states them equal the committed-map row of the evals README');
  assert.deepEqual(countsIn('30 nodes, 18 edges, 1 entity, 4 sequences and 5 views'), [30, 18, 1, 4, 5], 'the reader parses a stale entry, which then differs from the model');
});

test('mf8 BF3-R1 the Unreleased check pins the section\'s shape, not its content: an emptied section and any entries pass, a missing section or a prose line does not', () => {
  const doc = (body) => `# Changelog\n\n## [Unreleased]\n${body}\n## [1.1.0] - 2026-12-01\n\n### Added\n- x\n`;
  assert.deepEqual(unreleasedLines(doc('')), [], 'a section emptied into a release is still well-formed');
  const named = unreleasedLines(doc('\n### Fixed\n- something unrelated to BUG-6 to BUG-10\n'));
  assert.ok(named.every(entryShape), 'entries that name no BUG-n or /plugin install pass the shape check');
  assert.ok(!unreleasedLines(doc('\nfree prose\n')).every(entryShape), 'a prose line fails the shape check');
  assert.equal(unreleasedLines('# Changelog\n\n## [1.1.0] - 2026-12-01\n'), null, 'a changelog with no Unreleased section is reported as such');
  const real = unreleasedLines(text('CHANGELOG.md'));
  assert.ok(real && real.every(entryShape), 'the committed CHANGELOG\'s Unreleased section is well-formed');
  // the assertion mf9 makes: accepts an empty section and one with entries, rejects a missing section and a prose line
  assert.ok(unreleasedShapeOk(doc('')), 'the shape assertion accepts an empty Unreleased section');
  assert.ok(unreleasedShapeOk(doc('\n### Fixed\n- an entry\n')), 'the shape assertion accepts an Unreleased section with entries');
  assert.ok(!unreleasedShapeOk('# Changelog\n\n## [1.1.0] - 2026-12-01\n'), 'the shape assertion rejects a changelog with no Unreleased section');
  assert.ok(!unreleasedShapeOk(doc('\nfree prose\n')), 'the shape assertion rejects a malformed line');
  assert.ok(unreleasedShapeOk(text('CHANGELOG.md')), 'the shape assertion accepts the committed CHANGELOG');
});

// The id is the word a failure line starts with; a second test carrying it makes that line ambiguous.
const testIds = (source) => [...source.matchAll(/^test\('([a-z]+\d+)\s/gm)].map((m) => m[1]);
const duplicated = (ids) => [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];

test('mf10 P15-R1 every id in tests/manifest.test.mjs is carried by one test, and the duplicate finder reports a repeated id', () => {
  const ids = testIds(text('tests/manifest.test.mjs'));
  assert.ok(ids.length >= 8, 'the finder reads the ids of the suite');
  assert.deepEqual(duplicated(ids), [], 'no id is carried by two tests');
  assert.deepEqual(duplicated(testIds("test('a1 x', () => {});\ntest('b2 y', () => {});\ntest('a1 z', () => {});\n")), ['a1'], 'a repeated id is found');
});

// The Unreleased heading sits above the given release heading; says nothing about what lies between them (mf9 owns the shape).
const unreleasedAbove = (changelog, releaseHeading) => {
  const unreleased = changelog.indexOf('## [Unreleased]');
  const release = changelog.indexOf(releaseHeading);
  return unreleased >= 0 && release >= 0 && unreleased < release;
};

test('mf11 P17.1 the CHANGELOG keeps a dated ## [1.3.0] - 2026-12-14 record below the ## [Unreleased] heading, naming every BF6 bug, above the 1.2.0 record', () => {
  const changelog = text('CHANGELOG.md');
  // 1.3.0 is a released record: it is no longer the newest entry, and plugin.json is no longer pinned to it (mf13 pins the current release)
  const headings = versionHeadings(changelog);
  const at = headings.findIndex((h) => h.version === '1.3.0');
  assert.ok(at >= 0, 'the CHANGELOG keeps a 1.3.0 entry');
  const [released130, previous, older] = headings.slice(at);
  assert.deepEqual(released130, { version: '1.3.0', date: '2026-12-14' }, 'the 1.3.0 entry is dated 2026-12-14');
  assert.deepEqual(previous, { version: '1.2.0', date: '2026-12-13' }, '1.2.0 is the entry below it, its date unchanged');
  assert.equal(older.version, '1.1.1', '1.1.1 is the entry below 1.2.0');
  // only the order is pinned: the Unreleased section collects later entries, so its content and emptiness are not (mf9 checks its shape)
  assert.ok(unreleasedAbove(changelog, '## [1.3.0]'), 'the Unreleased heading sits above the 1.3.0 entry');
  const section = (heading) => {
    const at = changelog.indexOf(heading);
    return changelog.slice(at, changelog.indexOf('\n## [', at + 1));
  };
  const released = section('## [1.3.0]');
  for (let n = 35; n <= 45; n += 1) assert.match(released, new RegExp(`\\bBUG-${n}\\b`), `the 1.3.0 entry has a line for BUG-${n}`);
  assert.match(released, /Area ids of an existing map change/, 'the 1.3.0 entry documents that the partition change alters area ids');
  // 1.2.0 is now a released record: its content checks stay, the "1.2.0 is the newest entry" checks of P16.1 are dropped (1.3.0 replaced them)
  const body = section('## [1.2.0]');
  assert.match(body, /monolith/i, 'the 1.2.0 entry holds the monolith marker');
  assert.match(body, /finish-error\.json/, 'the 1.2.0 entry holds the finish-error record');
  assert.match(body, /audit-reporter\.mjs/, 'the 1.2.0 entry holds the house test reporter');
  const sectionBullet = body.split('\n').find((line) => /^- Section nodes/.test(line)) || '';
  assert.match(sectionBullet, /normalisation/, 'the section-nodes bullet says a view naming a section is normalised, with a `normalisation` row (BUG-32-p5e)');
  assert.match(sectionBullet, /parent/i, 'the section-nodes bullet says the view gets the parent instead');
  assert.ok(!/no node field and no schema change/.test(changelog), 'no entry claims "no node field and no schema change", which section nodes made untrue');
});

test('mf12 P17-R1 the 1.3.0 order check does not pin an empty Unreleased section: entries under it pass, a missing or misplaced heading does not', () => {
  const doc = (body) => `# Changelog\n\n## [Unreleased]\n${body}\n## [1.3.0] - 2026-12-14\n\n### Added\n- x\n`;
  assert.ok(unreleasedAbove(doc(''), '## [1.3.0]'), 'an empty Unreleased section passes');
  assert.ok(unreleasedAbove(doc('\n### Fixed\n- a later fix entry\n'), '## [1.3.0]'), 'an Unreleased section with entries passes');
  assert.ok(!unreleasedAbove('# Changelog\n\n## [1.3.0] - 2026-12-14\n', '## [1.3.0]'), 'a changelog with no Unreleased heading fails');
  assert.ok(!unreleasedAbove('# Changelog\n\n## [1.3.0] - 2026-12-14\n\n## [Unreleased]\n', '## [1.3.0]'), 'an Unreleased heading below the release fails');
  // the committed changelog passes whatever the Unreleased section holds, and mf11 carries no emptiness assertion
  assert.ok(unreleasedAbove(text('CHANGELOG.md'), '## [1.3.0]'), 'the committed CHANGELOG has Unreleased above 1.3.0');
  const mf11 = text('tests/manifest.test.mjs').split("test('mf11 ")[1].split("test('mf12 ")[0];
  assert.ok(!/is empty|\.trim\(\), ''/.test(mf11), 'mf11 no longer asserts the Unreleased section is empty');
});

test('mf13 P18.1 the CHANGELOG keeps a dated ## [1.3.1] - 2026-12-14 record below the ## [Unreleased] heading, naming BUG-47 to BUG-50, above the 1.3.0 record', () => {
  // 1.3.1 is a released record: it is no longer the newest entry, and plugin.json and the README are no longer pinned to it (mf14 pins the current release)
  const changelog = text('CHANGELOG.md');
  const headings = versionHeadings(changelog);
  const at131 = headings.findIndex((h) => h.version === '1.3.1');
  assert.ok(at131 >= 0, 'the CHANGELOG keeps a 1.3.1 entry');
  assert.deepEqual(headings[at131], { version: '1.3.1', date: '2026-12-14' }, 'the 1.3.1 entry is dated 2026-12-14');
  assert.deepEqual(headings[at131 + 1], { version: '1.3.0', date: '2026-12-14' }, '1.3.0 is the entry below it, its date unchanged');
  // only the order is pinned: the Unreleased section collects later entries, so its content and emptiness are not (mf9 checks its shape)
  assert.ok(unreleasedAbove(changelog, '## [1.3.1]'), 'the Unreleased heading sits above the 1.3.1 entry');
  const at = changelog.indexOf('## [1.3.1]');
  const released = changelog.slice(at, changelog.indexOf('\n## [', at + 1));
  for (let n = 47; n <= 50; n += 1) assert.match(released, new RegExp(`\\bBUG-${n}\\b`), `the 1.3.1 entry has a line for BUG-${n}`);
});

test('mf14 P19.1 the CHANGELOG keeps a dated ## [1.3.2] - 2026-12-15 record naming the BF8 fixes (BUG-51 to BUG-69) above the 1.3.1 entry', () => {
  // 1.3.2 is a released record: it is no longer the newest entry, and plugin.json and the README are no longer pinned to it (mf16 pins the current release)
  const changelog = text('CHANGELOG.md');
  const headings = versionHeadings(changelog);
  const at132 = headings.findIndex((h) => h.version === '1.3.2');
  assert.ok(at132 >= 0, 'the CHANGELOG keeps a 1.3.2 entry');
  assert.deepEqual(headings[at132], { version: '1.3.2', date: '2026-12-15' }, 'the 1.3.2 entry is dated 2026-12-15');
  assert.deepEqual(headings[at132 + 1], { version: '1.3.1', date: '2026-12-14' }, '1.3.1 is the entry below it, its date unchanged');
  assert.ok(unreleasedAbove(changelog, '## [1.3.2]'), 'the Unreleased heading sits above the 1.3.2 entry');
  // only the order is pinned: the Unreleased section collects later entries, so its content and emptiness are not (mf9 checks its shape)
  const at = changelog.indexOf('## [1.3.2]');
  const released = changelog.slice(at, changelog.indexOf('\n## [', at + 1));
  for (let n = 51; n <= 69; n += 1) assert.match(released, new RegExp(`\\bBUG-${n}\\b`), `the 1.3.2 entry has a line for BUG-${n}`);
});

test('mf16 P21.1 the CHANGELOG keeps a dated ## [1.3.3] - 2026-12-16 record naming the BF9 fixes above the 1.3.2 entry', () => {
  // 1.3.3 is a released record: plugin.json and the README are pinned to the current release by mf17
  const changelog = text('CHANGELOG.md');
  const headings = versionHeadings(changelog);
  const at133 = headings.findIndex((h) => h.version === '1.3.3');
  assert.ok(at133 >= 0, 'the CHANGELOG keeps a 1.3.3 entry');
  assert.deepEqual(headings[at133], { version: '1.3.3', date: '2026-12-16' }, 'the 1.3.3 entry is dated 2026-12-16');
  assert.deepEqual(headings[at133 + 1], { version: '1.3.2', date: '2026-12-15' }, '1.3.2 is the entry below it, its date unchanged');
  const at = changelog.indexOf('## [1.3.3]');
  const released = changelog.slice(at, changelog.indexOf('\n## [', at + 1));
  for (const id of ['BUG-70', 'BUG-71', 'BUG-72', 'BUG-73', 'BUG-74', 'BUG-75', 'BUG-76', 'BUG-77', 'BUG-78', 'BUG-79', 'BUG-80', 'BUG-81',
    'BUG-84-7q7', 'BUG-85-7q7', 'BUG-86-7q7', 'BUG-87-7q7', 'BUG-88-7q7', 'BUG-89-7q7', 'BUG-90-7q7', 'BUG-91-7q7', 'BUG-93-7q7', 'BUG-94-7q7',
    'BUG-95-7q7', 'BUG-96-7q7', 'BUG-98-7q7', 'BUG-99-7q7']) {
    assert.match(released, new RegExp(`\\b${id}\\b`), `the 1.3.3 entry has a line for ${id}`);
  }
});

test('mf17 plugin.json is at 1.4.0 and the CHANGELOG has a dated ## [1.4.0] - 2026-12-17 entry with the Explorer and the P20 fixes above the 1.3.3 entry', () => {
  assert.equal(read('.claude-plugin/plugin.json').version, '1.4.0', 'plugin.json carries 1.4.0');
  const changelog = text('CHANGELOG.md');
  const [newest, previous] = versionHeadings(changelog);
  assert.deepEqual(newest, { version: '1.4.0', date: '2026-12-17' }, 'the newest CHANGELOG entry is 1.4.0, dated 2026-12-17');
  assert.deepEqual(previous, { version: '1.3.3', date: '2026-12-16' }, '1.3.3 is the entry below it, its date unchanged');
  assert.ok(unreleasedAbove(changelog, '## [1.4.0]'), 'the Unreleased heading sits above the 1.4.0 entry');
  const at = changelog.indexOf('## [1.4.0]');
  const released = changelog.slice(at, changelog.indexOf('\n## [', at + 1));
  assert.match(released, /Explorer/, 'the 1.4.0 entry names the Explorer');
  assert.match(released, /thin-fragment/, 'the 1.4.0 entry names the additive thin-fragment row');
  for (const n of [70, 71, 72, 73, 74, 76, 77, 84, 99, 131, 133]) assert.match(released, new RegExp(`\\bBUG-${n}-ng0\\b`), `the 1.4.0 entry has a line for BUG-${n}-ng0`);
  assert.match(text('README.md'), /version 1\.4\.0\b/, 'the README status line names version 1.4.0');
});

test('mf15 P19-R1 the 1.3.2 release check does not pin an empty Unreleased section: entries under it pass the order check, and mf14 carries no emptiness assertion', () => {
  const doc = (body) => `# Changelog\n\n## [Unreleased]\n${body}\n## [1.3.2] - 2026-12-15\n\n### Fixed\n- x\n`;
  assert.ok(unreleasedAbove(doc('\n### Added\n- a first post-release entry\n'), '## [1.3.2]'), 'an Unreleased section holding a later entry passes the order check');
  assert.ok(unreleasedAbove(doc(''), '## [1.3.2]'), 'an empty Unreleased section passes the order check');
  const mf14 = text('tests/manifest.test.mjs').split("test('mf14 ")[1].split("test('mf15 ")[0];
  assert.ok(!/is empty|\.trim\(\), ''|Unreleased left empty/.test(mf14), 'mf14 no longer asserts the Unreleased section is empty');
  assert.match(mf14, /unreleasedAbove\(changelog, '## \[1\.3\.2\]'\)/, 'mf14 keeps the Unreleased-above-1.3.2 order check');
  assert.match(mf14, /BUG-\$\{n\}/, 'mf14 keeps the BUG-51..69 check');
});
