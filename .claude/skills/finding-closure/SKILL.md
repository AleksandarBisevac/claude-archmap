---
name: finding-closure
description: Close the loop on every finding in this repo - log it in the audit manifest, turn it into a fix task, drive the fix to done, and ask the owner only for high-risk decisions. Use whenever a review, gate, test run, executor report or your own reading turns up something wrong or improvable, at every phase sign-off and triage, and before telling the user a task, phase or release is done.
when_to_use: A phase review returns findings; a gate goes red or a test is flaky; an executor reports a residual, side note, scope slip or "for a later task"; you notice a bug or improvement while working; the user asks "is it fixed?", "anything else?", or "what did you notice?"; before any final summary of work.
---

# finding-closure

The rule (`.claude/rules/findings.md`) says what must happen to a finding; this skill is how. Nothing here replaces the
audit commands - every write goes through them.

## 1. Collect

Gather every finding raised since the last closure pass: review findings (the drive's `triage` lists them with ids),
red gates and flaky tests, executor reports (look for "residual", "not covered", "for a later task", "known flaky",
"scope slip", "could-not-prove"), and your own observations. Give each a one-line statement.

## 2. Log

For each finding without an id:

- From a phase review in triage: it already has an id (`<phase>-R<n>`); go to step 3.
- Otherwise file it: `/audit:bug add "<title>" --severity low|med|high --description ... --repro ... --expected ...
  --actual ... --files ...`. Wording is generic: no client or private-project names (public repo; see the
  archmap-review skill's denylist). A suspected cause is said to be suspected.

## 3. Decide who decides

- **High risk** (severity high, task risk high, or it changes a released behaviour, the model schema, a public
  interface or the committed map) **and** the fix has a real choice in it: ask the owner with AskUserQuestion before
  materializing. One question per finding, standalone: what is wrong, what it affects, 2-4 options with trade-offs,
  recommended first. Record the answer in the bug's notes (`/audit:task note`) or the fix task's description.
- **Everything else:** decide yourself and go on. Do not ask about low or medium findings.

## 4. Fix

- Review findings in a triage: `--answer fix --fix <ids>`. Never `carry` or `leave`.
- Bugs: `/audit:bug fix <id>` (into the running phase, else the open BF phase, else a new BF phase), then drive it
  with `/audit:phase <id>` or `/audit:run <task>`.
- Cosmetic low findings (comments, test titles, wording, doc lines - no behaviour, assertion, bound or timing change):
  log them, then add their bug ids to the phase's single "Cleanup: cosmetic findings of <phase>" task (gate-only;
  create it with `/audit:task add` the first time, widen it with `/audit:task scope ... --files +...` and a note
  naming each bug). Run it before phase sign-off; its commit closes all of them as `fixed`.
- Closing without a code change is allowed only as `not_a_bug` with the investigation in the reason, or `wontfix`
  after the owner chose it in step 3.

## 5. Report

End with a table: finding, id, status (fixed with commit / in progress with task id / owner decision pending).
Every finding raised must appear with an id. If one has none, go back to step 2.
