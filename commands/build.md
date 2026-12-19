---
description: Build the evidence-backed architecture map of this repository - model, layout and a self-contained offline HTML viewer in docs/architecture/.
argument-hint: "[--issues] [--profile max|balanced|economy] [--db dsn] [--scope path] [--repo-url url] [--publish]"
allowed-tools: Read, Grep, Glob, Bash, Agent, Write, Edit
---

Use the `architecture-map` skill and follow its build flow for this repository, passing the arguments through
unchanged: `$ARGUMENTS`

The skill holds the whole procedure, the evidence rules and the token rules. Do not improvise a different flow here:
the build is the driver `node "${CLAUDE_PLUGIN_ROOT}/scripts/pipeline.mjs"` (plan, finish, render) with one foreground
dispatch message after plan and one after finish (finish may first return calls for thin areas once: dispatch
those, run finish again, then dispatch its last call). Never poll, ScheduleWakeup or Monitor during the build.
