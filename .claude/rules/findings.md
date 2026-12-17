# Every finding is logged, addressed and fixed

A finding is anything that is wrong or could be better: a phase-review or code-review finding, a red gate, a flaky
test, an executor's side note ("for a later task", "residual", "not covered", "known flaky"), a gap in a fix, a
scope slip, or something noticed while doing other work. A finding never exists only in chat or in a summary.

1. **Log it when it is found.** File it in the audit manifest before moving on: `/audit:bug add` with severity,
   description, repro, expected and actual (generic wording - this repo is public), or let the phase drive's triage
   hold it when it came from a review.
2. **Address it.** Turn it into a fix task (`/audit:bug fix <id>`, or `--answer fix` in a phase triage) and drive the
   task to done. `carry`, `leave` and "remaining gap" are not resolutions. Closing as `not_a_bug` needs an
   investigation that shows the behaviour is correct, written into the close reason.
3. **Fix it.** The fix is done when its gate is green and the bug reads `fixed` with its commit.
4. **Owner decisions, high risk only.** When a fix is high risk (severity high, task risk high, or a change to a
   released behaviour, the model schema or a public interface) and needs the owner's call, ask with AskUserQuestion:
   state the issue on its own, give 2-4 options with their trade-offs, put the recommended option first. Low and
   medium findings are decided and fixed without asking.
5. **Cosmetic findings are batched** (owner decision 2026-12-17). A low finding that changes no behaviour and no
   assertion - a stale or garbled comment, a test title, wording, a doc line - is still logged with an id, but it
   does not get a fix task of its own: it joins the phase's one open cleanup task ("Cleanup: cosmetic findings of
   <phase>", gate-only), created the first time one turns up and run before phase sign-off. Anything that changes a
   test's assertions, a bound, timing or behaviour is not cosmetic and keeps its own fix task.
6. **Before reporting done**, list every finding raised in the task, review or phase with its bug or task id and its
   status. Any finding without an id is not done.

The procedure is in the `finding-closure` skill.
