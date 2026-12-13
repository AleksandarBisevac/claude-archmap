// A node:test reporter that prints the "house" line format the audit drive reads:
//
//   PASS <name>                          one line per passing case
//   FAIL <name>                          one line per failing case, then its failure detail
//                                        (message or diff, expected/actual, first tests/ frame)
//                                        as indented lines no reader takes for a case
//   ALL PASS: P/N cases passed           the last line when nothing failed
//   SELFTEST FAILED: P/N cases passed    the last line when something did
//
// No built-in node --test reporter (default, tap, spec, dot, junit) prints a tally
// or per-case labels the audit's runner readers understand, so a run under any of
// them records red-first "could-not-prove" and no case ids. Run the suite as
//
//   node --test --test-reporter=./tests/audit-reporter.mjs
//
// The exit code is node's own: a failing test still makes the process exit 1.
// Zero dependencies; --test-reporter needs Node 18.15+.
//
// Counting rules (one decision, applied to every event):
//   - A case is a test that ran its own code: a LEAF test (no subtests) counts one
//     case, passing or failing. Case titles lead with their id (`c1 ...`), which
//     the audit reads as the case id.
//   - A CONTAINER (a test with subtests, or a describe suite) is not a case by
//     itself, because a failing subtest makes its parent fail too and counting
//     both would report one defect twice. The exception: a container that fails
//     with no failing subtest under it (its own assertion, a hook, a suite-level
//     error) is one FAIL case, since its failure would otherwise vanish.
//   - SKIPPED and TODO tests (either outcome node reports for them) count as
//     neither pass nor fail: they print `SKIP <name>` (a line the audit does not
//     read) and stay out of both sides of the tally. A todo test that throws
//     does not fail node's run and does not fail here.
//   - A test file that cannot load is reported by node as a failing test named
//     for the file; it counts as one FAIL case like any leaf.
//   - Output a test writes to stdout/stderr is not echoed: a case that prints a
//     `PASS ...` or `FAIL ...` line of its own must not be read as a case.
//   - Events are tracked per test file, so files running in parallel do not mix
//     their nesting.

import { inspect } from 'node:util';
import { sep } from 'node:path';

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// Everything a red run needs to be diagnosed from its log alone, as indented lines
// under the FAIL line: the full message (a deepEqual's diff is in it), expected and
// actual when the message carries no diff of its own, and the first stack frame from
// tests/. Every line is indented, so none can be read as a PASS/FAIL case line or as
// a tally; a line that would still look like one to a reader that allows leading
// whitespace (jest's `FAIL`, vitest's `×`) gets a `| ` mark. Capped, so one huge diff
// cannot drown the log.
const MAX_LINES = 60;
const MAX_WIDTH = 400;
const LOOKS_LIKE_RESULT = /^(?:PASS|FAIL|SKIP|ALL PASS|SELFTEST FAILED|[×✖✔✓✗])/;

function show(v) {
  try { return oneLine(inspect(v, { depth: 4, breakLength: Infinity })); } catch { return String(v); }
}

function frame(stack) {
  const frames = String(stack ?? '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('at '));
  const own = frames.find((l) => /[\\/]tests[\\/]/.test(l))
    ?? frames.find((l) => !/\(?node:/.test(l));
  if (!own) return '';
  const cwd = process.cwd() + sep;
  return own.split(`file://${cwd}`).join('').split(cwd).join('');
}

function reason(error) {
  const cause = error && (error.cause ?? error);
  if (cause === undefined || cause === null) return '';
  const obj = typeof cause === 'object';
  const msg = String((obj ? cause.message : cause) ?? cause).replace(/\r/g, '');
  const lines = msg.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  if (obj && 'expected' in cause && 'actual' in cause && lines.length < 2) {
    lines.push(`expected: ${show(cause.expected)}`, `actual: ${show(cause.actual)}`);
  }
  const at = obj ? frame(cause.stack) : '';
  if (at) lines.push(at);
  const shown = lines.slice(0, MAX_LINES);
  if (lines.length > MAX_LINES) shown.push(`... ${lines.length - MAX_LINES} more lines`);
  return shown.map((l) => {
    const t = l.length > MAX_WIDTH ? `${l.slice(0, MAX_WIDTH)}...` : l;
    return `  ${LOOKS_LIKE_RESULT.test(t.trim()) ? '| ' : ''}${t}\n`;
  }).join('');
}

export default async function* auditReporter(source) {
  let pass = 0;
  let fail = 0;
  // file -> nesting -> { failed } of the tests finished at that depth since their
  // parent finished. Children are reported before their parent.
  const pending = new Map();

  for await (const ev of source) {
    if (ev.type !== 'test:pass' && ev.type !== 'test:fail') continue;
    const d = ev.data;
    const name = oneLine(d.name);
    const level = d.nesting ?? 0;
    const file = d.file ?? '';
    if (!pending.has(file)) pending.set(file, new Map());
    const byLevel = pending.get(file);

    const kids = byLevel.get(level + 1);
    byLevel.delete(level + 1);
    const failed = ev.type === 'test:fail';
    const skipped = d.skip !== undefined && d.skip !== false || d.todo !== undefined && d.todo !== false;
    const container = d.details?.type === 'suite' || kids !== undefined;

    // The parent's own state, for ITS parent to read. A skipped or todo test never
    // fails its parent's accounting.
    const own = byLevel.get(level) ?? { failed: false };
    if (failed && !skipped) own.failed = true;
    byLevel.set(level, own);

    if (skipped) {
      yield `SKIP ${name}\n`;
    } else if (!container) {
      if (failed) { fail++; yield `FAIL ${name}\n${reason(d.details?.error)}`; }
      else { pass++; yield `PASS ${name}\n`; }
    } else if (failed && !kids?.failed) {
      fail++;
      yield `FAIL ${name}\n${reason(d.details?.error)}`;
    }
  }

  const total = pass + fail;
  yield fail
    ? `SELFTEST FAILED: ${pass}/${total} cases passed\n`
    : `ALL PASS: ${pass}/${total} cases passed\n`;
}
