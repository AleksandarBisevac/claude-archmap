import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import reporter from './audit-reporter.mjs';

// Case ids (ar1, ar2, ...) lead every title so the suite prints them first.

const HERE = dirname(fileURLToPath(import.meta.url));
const REPORTER = join(HERE, 'audit-reporter.mjs');

// The event node:test hands a reporter, reduced to what the reporter reads.
const ev = (type, name, o = {}) => ({
  type,
  data: { name, nesting: o.nesting ?? 0, file: o.file ?? '/f.test.mjs',
          ...(o.skip ? { skip: o.skip } : {}), ...(o.todo ? { todo: o.todo } : {}),
          details: { type: o.suite ? 'suite' : 'test', ...(o.error ? { error: o.error } : {}) } },
});
const pass = (n, o) => ev('test:pass', n, o);
const fail = (n, o) => ev('test:fail', n, { error: new Error('boom ' + n), ...o });

async function run(events) {
  const lines = [];
  for await (const chunk of reporter((async function* () { yield* events; })())) lines.push(chunk);
  return lines.join('');
}

test('ar1 flat cases print PASS/FAIL lines and a SELFTEST FAILED tally the audit house reader takes', async () => {
  const out = await run([pass('c1 one'), fail('c2 two'), pass('c3 three')]);
  assert.equal(out, 'PASS c1 one\nFAIL c2 two\n  boom c2 two\nPASS c3 three\nSELFTEST FAILED: 2/3 cases passed\n');
});

test('ar2 an all-green run ends in ALL PASS: N/N and nothing else follows', async () => {
  const out = await run([pass('c1 a'), pass('c2 b')]);
  assert.equal(out, 'PASS c1 a\nPASS c2 b\nALL PASS: 2/2 cases passed\n');
  assert.equal(await run([]), 'ALL PASS: 0/0 cases passed\n');
});

test('ar3 subtests count as cases, their passing parent and a describe suite do not', async () => {
  const out = await run([
    pass('k1', { nesting: 1 }), pass('k2', { nesting: 1 }), pass('parent', { nesting: 0 }),
    pass('s1', { nesting: 1 }), pass('suite', { nesting: 0, suite: true }),
  ]);
  assert.equal(out, 'PASS k1\nPASS k2\nPASS s1\nALL PASS: 3/3 cases passed\n');
});

test('ar4 a failing subtest is one FAIL: the parent that failed because of it is not counted twice', async () => {
  const out = await run([
    pass('k1', { nesting: 1 }), fail('k2', { nesting: 1 }), fail('parent', { nesting: 0 }),
  ]);
  assert.equal(out, 'PASS k1\nFAIL k2\n  boom k2\nSELFTEST FAILED: 1/2 cases passed\n');
});

test('ar5 a container that fails with every subtest green (its own error, or a suite hook) is one FAIL', async () => {
  const out = await run([
    pass('k1', { nesting: 1 }), fail('parent', { nesting: 0 }),
    pass('s1', { nesting: 1 }), fail('suite', { nesting: 0, suite: true }),
  ]);
  assert.equal(out, 'PASS k1\nFAIL parent\n  boom parent\nPASS s1\nFAIL suite\n  boom suite\nSELFTEST FAILED: 2/4 cases passed\n');
});

test('ar6 skipped and todo tests are neither pass nor fail, whichever outcome node reports for them', async () => {
  const out = await run([
    pass('c1 ran'), pass('c2 skipped', { skip: true }), pass('c3 skipped with a reason', { skip: 'later' }),
    pass('c4 todo', { todo: true }), fail('c5 todo that throws', { todo: 'fix' }),
  ]);
  assert.equal(out, 'PASS c1 ran\nSKIP c2 skipped\nSKIP c3 skipped with a reason\nSKIP c4 todo\nSKIP c5 todo that throws\nALL PASS: 1/1 cases passed\n');
});

test('ar7 files interleaved by the runner keep their own nesting, and other events are not echoed', async () => {
  const out = await run([
    pass('a-kid', { nesting: 1, file: '/a.mjs' }),
    fail('b-kid', { nesting: 1, file: '/b.mjs' }),
    pass('a-parent', { nesting: 0, file: '/a.mjs' }),
    fail('b-parent', { nesting: 0, file: '/b.mjs' }),
    { type: 'test:stdout', data: { message: 'PASS faked by a test\n' } },
    { type: 'test:diagnostic', data: { message: 'tests 9' } },
  ]);
  assert.equal(out, 'PASS a-kid\nFAIL b-kid\n  boom b-kid\nSELFTEST FAILED: 1/2 cases passed\n');
});

test('ar8 a multi-line title or message stays on one line, so no output line starts with PASS/FAIL by accident', async () => {
  const out = await run([fail('c1 two\nPASS fake', { error: { message: 'first\nFAIL fake' } })]);
  assert.equal(out, 'FAIL c1 two PASS fake\n  first\nSELFTEST FAILED: 0/1 cases passed\n');
  for (const ln of out.split('\n')) assert.ok(!/^(PASS|FAIL) fake/.test(ln));
});

// --- the real thing: node --test with this reporter, read by the audit's own reader

function auditReader() {
  const env = process.env.AUDIT_RUNNER_OUTPUT;
  if (env) return existsSync(env) ? env : null;
  const base = join(homedir(), '.claude', 'plugins', 'cache', 'quality-gates', 'audit');
  if (!existsSync(base)) return null;
  for (const ver of readdirSync(base).sort().reverse()) {
    const p = join(base, ver, 'scripts', 'governance', '_runner_output.py');
    if (existsSync(p)) return p;
  }
  return null;
}
const py = spawnSync('python3', ['--version'], { encoding: 'utf8' });
const reader = auditReader();
const skipAudit = py.status !== 0 ? 'python3 is absent'
  : !reader ? 'the audit plugin (_runner_output.py) is absent' : false;

// A node --test of our own, as its own run: NODE_TEST_CONTEXT would make it a child of this one.
function nodeTest(dir, args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--test', `--test-reporter=${REPORTER}`, ...args],
    { cwd: dir, env, encoding: 'utf8' });
}

test('ar9 a real node --test run exits 1 on a failing case and prints the house lines and tally', () => {
  const dir = mkdtempSync(join(tmpdir(), 'archmap-reporter-'));
  try {
    writeFileSync(join(dir, 'a.test.mjs'), [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('x37 passing case', () => { assert.equal(1, 1); });",
      "test('x38 failing case', () => { assert.equal(1, 2); });",
      "test('x39 skipped case', { skip: true }, () => {});",
      "test('x40 parent', async (t) => { await t.test('x41 child', () => {}); });",
    ].join('\n'));
    const r = nodeTest(dir, ['a.test.mjs']);
    assert.equal(r.status, 1);
    const lines = r.stdout.split('\n');
    assert.ok(lines.includes('PASS x37 passing case'), r.stdout);
    assert.ok(lines.includes('FAIL x38 failing case'), r.stdout);
    assert.ok(lines.includes('SKIP x39 skipped case'), r.stdout);
    assert.ok(lines.includes('PASS x41 child') && !lines.includes('PASS x40 parent'), r.stdout);
    assert.ok(lines.includes('SELFTEST FAILED: 2/3 cases passed'), r.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ar10 the audit reader takes the tally and the failing case id off a real run', { skip: skipAudit }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'archmap-reporter-'));
  try {
    writeFileSync(join(dir, 'a.test.mjs'), [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('x37 passing case', () => {});",
      "test('x38 failing case', () => { assert.equal(1, 2); });",
    ].join('\n'));
    const r = nodeTest(dir, ['a.test.mjs']);
    assert.equal(r.status, 1);
    const script = [
      'import sys, json',
      'sys.path.insert(0, sys.argv[1])',
      'import _runner_output as ro',
      'text = sys.stdin.read()',
      't = ro.read_run_tally(text)',
      'cases = ro.run_failing_cases(text, t["runner"])',
      'print(json.dumps({"tally": t, "cases": cases, "labels": ro.printed_labels(text)}))',
    ].join('\n');
    const p = spawnSync('python3', ['-I', '-c', script, dirname(reader)],
      { input: r.stdout, encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr);
    const got = JSON.parse(p.stdout);
    assert.equal(got.tally.runner, 'house');
    assert.equal(got.tally.collected, 2);
    assert.equal(got.tally.failed, 1);
    assert.deepEqual(got.cases.map((c) => c.id), ['x38']);
    assert.equal(got.cases[0].assertion, true);
    assert.deepEqual(got.labels, ['x37 passing case', 'x38 failing case']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
