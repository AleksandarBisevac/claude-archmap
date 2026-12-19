# architecture-map evals

Five evals for the `architecture-map` skill, in the format of the `skill-creator` plugin (`evals.json`:
`skill_name`, and per eval an `id`, `prompt`, `expected_output` and checkable `expectations`). They follow
`docs/design.md`, section 10.

| Eval | Repository | What it checks |
| --- | --- | --- |
| 1 | A (FastAPI, React, DuckDB) | build: model validates, every node has evidence, at least 3 sequences, entities carry observed fields (or `meta.sources` records the skip), key components present |
| 2 | A | the same build with `--issues`: clean HTML has no issue ids, recall of at least 60 percent of high and medium reference issues |
| 3 | A, in a temporary git worktree | update after a new route and a new column: only affected nodes change, pins survive, `meta.commit` advances, tokens far below a full build |
| 4 | B (Hono, Drizzle monorepo) | Drizzle entities with declared fields and FKs, BullMQ edges async, each app a container |
| 5 | C (Next, Drizzle admin API) | smaller second-round build check |

## Repositories are never written into the tracked files

This repository is public. The eval prompts name no repository, path or client: they say "the repository whose
location is in the environment variable ...". Point three variables at local checkouts before you run anything:

```sh
export ARCHMAP_EVAL_REPO_A=<checkout of the FastAPI + React + DuckDB repository>
export ARCHMAP_EVAL_REPO_B=<checkout of the Hono + Drizzle monorepo>
export ARCHMAP_EVAL_REPO_C=<checkout of the Next + Drizzle admin API repository>
```

Eval 1 and 2 need `ARCHMAP_EVAL_REPO_A`, eval 3 also uses A (in a worktree), eval 4 needs `ARCHMAP_EVAL_REPO_B`, and
eval 5 needs `ARCHMAP_EVAL_REPO_C`. Install the `duckdb` CLI (or a Python `duckdb` module) to exercise the observed
fields of eval 1; without it the eval expects `meta.sources` to record the skipped introspection.

The key-component checklists and the issue ground truth stay in `.private/reference/` of the archmap checkout and are
referenced by path relative to `.private` only. They are not tracked.

## Workspace

Run directories live outside this repository, under `.claude/archmap/evals/` in your home directory
(`<home>/.claude/archmap/evals/`), one directory per iteration (`iteration-1/`, `iteration-2/`, ...) with an
`eval-<id>/with_skill/` and `eval-<id>/without_skill/` inside. Eval 3 puts its temporary worktree there too.
Issues files and internal HTML are never written inside an analysed repository.

## Running with skill-creator

1. Install `skill-creator` from the official plugin marketplace and the `archmap` plugin.
2. Export the three variables above in the shell that starts Claude Code.
3. Ask skill-creator to run the evals of `skills/architecture-map/evals/evals.json`. For every eval it spawns two
   runs in the same turn: **with-skill** (the skill is available) and **without-skill** (the baseline, no skill), each
   into its own `eval-<id>/` directory of the workspace above. Capture the tokens and duration of each run as it
   finishes.
4. Grade each run against its `expectations` (skill-creator's grader agent, or by script for the objective ones:
   `validate.mjs`, `grep` of the clean HTML for issue ids, `diffmap.mjs`, `git rev-parse HEAD` against `meta.commit`).
5. Aggregate into `benchmark.json` and review as the owner in the viewer:

   ```sh
   python3 <skill-creator>/eval-viewer/generate_review.py <workspace>/iteration-1 --skill-name architecture-map --benchmark <workspace>/iteration-1/benchmark.json
   ```

   Add `--static <out>.html` when no browser can be opened. Leave feedback per run in the viewer; the next iteration
   reads it.
6. Comparing the balanced and max profiles on eval 1 (`--profile max` against the default) through the token ledger
   is how the profiles would be priced against each other. That run was not measured: the max run was stopped before
   it finished, so this README makes no claim that balanced is cheaper than max. The cost claim rests on the
   with-skill against no-skill table below.

The phase is done when evals 1 to 5 have run with and without the skill and the owner has reviewed them, issue recall
is at least 60 percent, and the trigger description has been optimised with skill-creator's `run_loop`. The
balanced-versus-max comparison is not part of what was measured; it stays open for a later eval round.

## Cost of a build: before and after the script-driven flow

Measured with `scripts/cost-profile.mjs` on the `stream-json` transcript of a headless run, at list prices, on the
same evals and the same repositories. Iteration 1 let the orchestrating session hold every fragment and the whole
model in its context; iteration 2 runs the build through `scripts/pipeline.mjs` (plan, finish, render, issues),
explorers write their fragment to a file and reply in three lines, and merge.mjs computes entities, relations,
cross-area edges and zones. The baseline is the same prompt without the skill, on the same orchestrator model.

| Eval | Iteration 1, with skill | Iteration 2, with skill | Baseline, no skill | Orchestrator turns | Result |
| --- | --- | --- | --- | --- | --- |
| 1 (build) | 13.78 USD | 1.16 USD | 1.55 USD | 11 | 7/7 expectations |
| 2 (build, issues) | 9.71 USD | 2.02 USD | 2.29 USD | 17 | first run 7/7; reruns 6/7; issue recall over three runs 0.67, 0.53, 0.53 (mean 0.58) |
| 3 (update) | 6.40 USD | 1.89 USD | 1.00 USD | 29 | 8/8 expectations; baseline 0/8 |
| 4 (monorepo build) | 12.55 USD | 1.57 USD | 1.82 USD | 11 | 8/8 expectations |
| 5 (build) | 9.53 USD | 1.65 USD | 2.96 USD | 13 | 7/7 expectations; baseline 0/7 |

The iteration-1 cells of evals 1, 2 and 4 are 13.78, 9.71 and 12.55 USD, where the private log, the P10 phase
description and the first version of this table quote 13.84, 9.79 and 12.79 USD. The cells are re-derived from the
tracked profiles at the current rate table, in which the Sonnet 5.5 cache-read price was halved in P8.8 (0.20 to 0.10
USD per million tokens, the pricing page's 0.05x input), applied to the Sonnet explorers' cache reads of those runs;
the Opus-only baselines did not move.

The eval 2 row shows its first run: the cost, the turns and the first grade are that run's
(`evidence/iteration-2/2-with-skill-1.json`), and only the result cell carries all three runs: the recall cell lists
the values of the first run, rerun 1 and rerun 2, in that order, each from `score-recall.mjs` on that run's issues
overlay (the table "Eval 2, run by run" below gives every figure with the run and the evidence file it comes from). Eval 3 is an update: the session builds the map of repository A and then updates it after a
new route and a new column, so its 29 turns cover two flows and the 12-turn target of a single build does not apply
to it, and eval 5 took 13 turns, one over the target. The iteration-1 figures of evals 3 and 5 come from their iteration-1 transcripts by the same script. The
no-skill baselines of evals 3 and 5 score 0 because their expectations are archmap-shaped (the validate script, the
model file, the viewer), so their cost column is therefore not a like-for-like comparison.

Eval 2 was run six times, on two versions of the reviewer. Three runs were on the final P8 code: the first run (the row
above) and two reruns, after the P8.5 and P8.8 changes. The first run exceeded the 12-turn target with 17 turns because the `--issues` flow adds two steps (the
reviewer dispatch and the issues step) and the session spent five turns reading script sources to learn where the
overlay goes when the caller wants it outside the repository and how to print and copy the ledger. SKILL.md now names
both in its build flow (audit task P10.19), and the reruns confirm the five source-reading turns are gone: they took
11 and 13 orchestrator turns (11 meets the target, 13 is one over it), 2.05 and 1.80 USD, and a context of at most
69.6 K tokens, against 17 turns and 2.02 USD. Evals 1 and 4 stay within the target, and the orchestrator's context
never exceeds 72 K tokens in evals 1, 2 and 4. Rerun 1 is the profile `evidence/iteration-2/2-with-skill-2.json` and
rerun 2 is `evidence/iteration-2/2-with-skill-3.json`.

Issue recall over the three eval 2 runs on the P8 reviewer is 0.67 (10 matched), 0.53 (8 matched) and 0.53 (8 matched),
a mean of 0.58, so two of the three runs and the mean were below the 60 percent threshold; each rerun graded 6/7, and the
expectation it failed is the recall one. Four medium reference issues, one each in performance, security, reliability
and design, were missed in all three runs. The reviewer returned 14 issues in the first run and 12 in each rerun.

P11.1 changed the reviewer: every pattern of the issues catalogue now names the targeted reads the reviewer must make
(the entry point's exception handlers, writes to the process environment, the loop around a bulk pull, the client's
readiness call), and a readiness and loading-state pattern was added. P11.2 ran eval 2 three more times on that
reviewer, one run at a time (P11.2 run 1 to 3 below). All three P11.2 runs reach a recall of 0.93 (14 of 15 high and
medium reference issues matched), above the 0.60 threshold, and each graded 7/7. Each misses one issue, a different one
in each run (by category reliability, reliability and security), so none of the four issues missed in all three first
runs is missed in every P11.2 run. The orchestrator took 12, 13 and 14 turns (12 meets the 12-turn target, the other
two are one and two over it) at 2.58, 2.40 and 2.61 USD, under the 5 USD target and under twice the 2.29 USD baseline.
The reviewer returned 18 issues in each of these runs, in 13 to 19 reviewer turns, and the runs cost about 0.6 USD more
on average than the P8 ones (mean 2.53 against 1.96 USD).

Eval 2, run by run. The recall comes from `score-recall.mjs` on the issues overlay of the run against the reference
issues (private, like the transcripts); the other figures are from the evidence profile in the row. The missed column
counts the missed high and medium reference issues by category. The P11.2 runs sit under `iteration-2/` because the
workspace they ran in is its `iteration-2`.

| Run | Reviewer | Evidence | Orchestrator turns | Cost | Max context | Recall | Missed (by category) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| first run | P8 | `evidence/iteration-2/2-with-skill-1.json` | 17 | 2.02 USD | 71.7 K | 0.67 | security 2 (one high), performance 1, reliability 1, design 1 |
| rerun 1 | P8 | `evidence/iteration-2/2-with-skill-2.json` | 11 | 2.05 USD | 68.5 K | 0.53 | security 3, reliability 2, performance 1, design 1 |
| rerun 2 | P8 | `evidence/iteration-2/2-with-skill-3.json` | 13 | 1.80 USD | 69.6 K | 0.53 | security 2, reliability 2, performance 2, design 1 |
| P11.2 run 1 | P11.1 | `evidence/iteration-2/2-with-skill-4.json` | 12 | 2.58 USD | 68.9 K | 0.93 | reliability |
| P11.2 run 2 | P11.1 | `evidence/iteration-2/2-with-skill-5.json` | 13 | 2.40 USD | 69.4 K | 0.93 | reliability |
| P11.2 run 3 | P11.1 | `evidence/iteration-2/2-with-skill-6.json` | 14 | 2.61 USD | 69.4 K | 0.93 | security |

The self-build is a build of this repository itself, without `--issues`, run the way eval 1 is run, and the table
below has one row per run of it. Runs 1 to 6 are on the balanced profile and run 7 is on the max profile; runs 3, 5
and 6 are updates of the previous map (run 2, run 4 and run 5) with `/archmap:update`. It is the one run whose whole output is public: the repository, its model and the profile of its
transcript can all be shared, which the repositories of the evals cannot. The cost, turns, context and model figures are
from the evidence profile of each row (the model split is its `byModel` block: the Opus orchestrator, and the Sonnet
explorers and synthesizer; run 7 is all Opus, so its Sonnet cell is `-`); the map counts are those of the `architecture.model.json` the run built, as its build
report lists them, and the models of runs 1 to 5 and of run 7 passed `validate.mjs` with `--repo`, exit 0.

- **Run 1** built commit `2faa6de`, before the P8.5 and P8.9 skip of fixture directories; its model is private and not
  tracked, so the two fixture figures below cannot be re-run from this repository. They are the output of this one command
  on that run's `architecture.model.json` (`<model>`), which printed `32/63 15/16` (nodes, then entities):

  ```sh
  node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")),f=(a)=>a.filter(x=>x.evidence?.length&&x.evidence.every(e=>e.path.startsWith("tests/fixtures/"))).length;console.log(f(m.nodes)+"/"+m.nodes.length,f(m.entities)+"/"+m.entities.length)' <model>
  ```

- **Run 2** built commit `8174e41`, the head of this branch after P11.5, and was the committed map until run 3 updated
  it. The drop from 63 to 30 nodes is the P8.5 and P8.9 skip of fixture directories: in the run 1 model, 32 of the 63
  nodes and 15 of the 16 entities cite only files under `tests/fixtures/` (the command above), which prescan now skips
  as test data.
- **Run 3** is `/archmap:update` of the run 2 map at commit `63d7495`, the head of this branch after P9.6, and was the
  committed map until run 4 replaced it. The update re-analysed only the areas whose files changed since `8174e41` and
  carried the rest over, so the map grew from 30 to 34 nodes and from 18 to 23 edges, and its synthesizer rewrote two of
  the four sequences. Its orchestrator's median context was 47.3 K tokens, against 46.4 K in run 2. It carried one known
  build error, tracked as BUG-5-6o1 and fixed in BF2.1, which the update carried over from run 2.
- **Run 4** is a fresh `/archmap:build` (balanced, without `--issues`) at commit `ddbd0be`, the commit of the BF2.1 fix
  of BUG-5-6o1, with the fixed plugin, and was the committed map until run 5 updated it: its model, layout and clean
  viewer were committed unchanged from the run, and the model passed `validate.mjs --repo`. The SessionStart hook edge, whose evidence is `hooks/hooks.json`, now targets the staleness
  node, the one whose paths include `scripts/staleness.mjs`. The run took 258 seconds and exited 0.
- **Run 5** is `/archmap:update` (balanced, without `--issues`) of the run 4 map at commit `549c3c3`, the head of this
  branch after P14.1, the 1.1.0 version bump. It ran headlessly with the orchestrator pinned to Opus, on a detached
  clone of this repository at that commit, with a clone at the same head as the plugin directory, and was the
  committed map until run 7 replaced it; the model passed `validate.mjs --repo`, exit 0. The update took 107 changed files since the run 4
  commit into account and carried 14 nodes and 10 edges over unchanged, so the map grew from 43 to 51 nodes and from 25
  to 41 edges, while the entity, the four sequences and the six views kept their counts; it shows the pipeline of
  `.github/workflows/ci.yml`, as the workflow node `misc-ci` and its job `misc-ci-test`. Its orchestrator's median
  context was 43.7 K tokens, against 55.2 K in run 4.
- **Run 6** is `/archmap:update` (balanced, without `--issues`) of the run 5 map at commit `8b60510`, after the 1.4.0
  release. It ran headlessly on a clone of this repository, like run 5. The area names had changed since run 5, so it
  re-explored every area. Its explorers stopped early and left 18 of the 47 nodes without an edge, which is tracked as
  BUG-153-n05, so its map was not committed and is not in this repository: its counts below are from its build report.
  Since that fix the explorer follows the imports and callers of each node before it writes, and `pipeline.mjs finish`
  has the explorers of thin areas sent again, once. No run in this table was made with it.
- **Run 7** is a fresh `/archmap:build --profile max` (without `--issues`) at the same commit `8b60510`, run the same way,
  and is the committed map: its model, layout, file index and clean viewer are
  `docs/architecture/architecture.model.json`, `docs/architecture/architecture.layout.json`,
  `docs/architecture/architecture.files.json` and `docs/architecture/archmap.html` at the repository root. The
  run built seven entities, one of them false: `sqlite_master`, SQLite's own catalogue, which the build driver queries to
  introspect a database file (BUG-154-n05). With that inference fixed in `scripts/merge.mjs`, the fragments and the
  synthesizer output of the run went through `pipeline.mjs finish` and `render` again, with no new agent run: that entity
  and its one access row are gone, every other element is the run's, and the row below has the counts of the committed
  model. Before runs 6 and 7 the previous model in the clone was given the project name `archmap` and the repository
  URL, as `pipeline.mjs` had no option for the URL then (`plan --repo-url` now sets it); the merge carried the URL into
  the new model, so its evidence links to GitHub. Against run 5 the map grew from 51 to 114 nodes and from 41 to 119 edges, by both the code added since 1.1.0
  and the deeper profile. It shows the jobs of `.github/workflows/ci.yml` as the nodes `ci-test` and `ci-test-test`. The run took 280 seconds and exited 0.
  Its schema explorer left `schema-files`, `schema-model` and `schema-theme` without an edge, though `scripts/merge.mjs`,
  `scripts/validate.mjs` and `scripts/render.mjs` read the schemas: it took those callers for another area's. The
  explorer now has to emit such an edge (`from: "area:<id>"`, cited at the caller's line). The committed model is the
  output of this run and is not edited by hand, so the edges come with the next build.

| Build | Evidence | Cost | Orchestrator turns | Orchestrator max context | Opus | Sonnet | Nodes | Edges | Entities | Sequences | Views |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| self-build run 1 (balanced, no issues) | `evidence/iteration-2/self-with-skill-1.json` | 1.11 USD | 12 | 58.4 K | 12 turns, 0.50 USD | 51 turns, 0.62 USD | 63 | 28 | 16 | 4 | 5 |
| self-build run 2 (balanced, no issues) | `evidence/iteration-2/self-with-skill-2.json` | 1.00 USD | 10 | 57.6 K | 10 turns, 0.44 USD | 49 turns, 0.56 USD | 30 | 18 | 1 | 4 | 5 |
| self-build run 3 (update, balanced, no issues) | `evidence/iteration-2/self-with-skill-3.json` | 0.80 USD | 11 | 54.6 K | 11 turns, 0.41 USD | 35 turns, 0.39 USD | 34 | 23 | 1 | 4 | 5 |
| self-build run 4 (balanced, no issues) | `evidence/iteration-2/self-with-skill-4.json` | 1.65 USD | 16 | 72.6 K | 16 turns, 0.71 USD | 90 turns, 0.94 USD | 43 | 25 | 1 | 4 | 6 |
| self-build run 5 (update, balanced, no issues) | `evidence/iteration-3/self-with-skill-5.json` | 0.92 USD | 11 | 50.4 K | 11 turns, 0.39 USD | 44 turns, 0.53 USD | 51 | 41 | 1 | 4 | 6 |
| self-build run 6 (update, balanced, no issues) | `evidence/iteration-3/self-with-skill-6.json` | 1.16 USD | 7 | 66.1 K | 7 turns, 0.43 USD | 53 turns, 0.72 USD | 47 | 27 | 1 | 4 | 8 |
| self-build run 7 (max, no issues), the committed map | `evidence/iteration-3/self-with-skill-7.json` | 4.49 USD | 7 | 64.6 K | 62 turns, 4.49 USD | - | 114 | 119 | 6 | 7 | 10 |
| mixed-platform build (balanced, no issues) | `evidence/iteration-3/mixed-with-skill-1.json` | 0.50 USD | 9 | 45.1 K | 9 turns, 0.31 USD | 26 turns, 0.19 USD | 18 | 14 | 1 | 3 | 6 |

The last row of the table is not a self-build: it is one build of the `tests/fixtures/repos/mixed-platform` fixture
(a small Node API, a compose file, a GitHub Actions workflow, a Terraform module and a dbt project), run the same way
(`/archmap:build`, balanced profile, without `--issues`, the orchestrator on Opus, the Sonnet explorers and
synthesizer). The plugin ran from a clone at commit `784ecfd`. Its cost, turns, context and model figures are from
`evidence/iteration-3/mixed-with-skill-1.json`. The model the run built is not tracked (only the profile is), so the
node, edge, entity, sequence and view counts are the orchestrator's reading of that run, not a figure any tracked file
backs, and nothing re-derives them. The fixture's end-to-end case `e6`
in `tests/e2e.test.mjs` covers the no-LLM chain over the same repository (prescan, merge, validate, layout, render,
byte-identical on a second run); this row is its one LLM build.

Where the money goes in iteration 2, in percent of each run's cost. The figures are shares of the result-event total
(the per-model figure in the table above); the per-agent rows come from the stream, whose output counts are a lower
bound, so the output the stream under-counts is not attributed to any agent and is its own column.

| Eval | Explorers | Orchestrator | Synthesizer | Reviewer | Not attributed (stream output under-count) |
| --- | --- | --- | --- | --- | --- |
| 1 | 38.4 | 28.2 | 5.9 | - | 27.4 |
| 2 | 16.8 | 20.5 | 3.6 | 23.5 | 35.6 |
| 4 | 41.8 | 25.1 | 8.2 | - | 24.8 |

Eval 2 adds the reviewer on the larger model (23 percent of its run). The ten rounds that led here are in the private results log; each round's root causes became a fix task of the
audit plan (P10.6 to P10.15).

### How each number was produced

Every cost, turn and context figure above is the output of one command on the `stream-json` transcript of the run
(the transcripts stay in the private workspace, they are not tracked):

```sh
node scripts/cost-profile.mjs <stream.jsonl> --json --basename
```

The profile is saved as it printed, one file per run, under `evidence/<iteration>/<eval>-<configuration>-<run>.json`
in this directory, named by eval number and configuration only. `--basename` records the transcript by its base name,
so a profile carries no directory of the machine that ran it. The cost is the profile's `total.costUsd` rounded to two
decimals, at the list prices of the rate table dated 2026-10-31 (the `rates` block of each file); a price change moves
every figure, so the table is re-derived whenever the date moves. The turns and the context are the `orchestrator`
row of `byAgent`: its `turns`, and its `maxContext` in tokens (cache read + cache write + input of the largest turn).
Two rules decide what a figure is. The per-model figure, and so the cost, is the last `result` event's `modelUsage`,
which is cumulative for the session; the per-agent output is the stream's lower bound, because the stream counts
output at emission time. Where the stream's input and cache sums differ from that result event (iteration 1 of eval 4,
iteration 2 of eval 3: `reconciliation.matchesModelUsage` is false in their files), the cost is still the result
event's. `tests/evals.test.mjs` (e19) reads this section and the cost table and fails when a cell, a turn count or the
stated maximum context differs from the file it names.

| Eval | Evidence, iteration 1 | Evidence, iteration 2 | Evidence, baseline | Evidence, other baseline runs |
| --- | --- | --- | --- | --- |
| 1 | `evidence/iteration-1/1-with-skill-1.json` | `evidence/iteration-2/1-with-skill-1.json` | `evidence/iteration-2/1-without-skill-1.json` | `evidence/iteration-1/1-without-skill-1.json` |
| 2 | `evidence/iteration-1/2-with-skill-1.json` | `evidence/iteration-2/2-with-skill-1.json` (first run), `evidence/iteration-2/2-with-skill-2.json` and `evidence/iteration-2/2-with-skill-3.json` (reruns) | `evidence/iteration-1/2-without-skill-1.json` | - |
| 3 | `evidence/iteration-1/3-with-skill-1.json` | `evidence/iteration-2/3-with-skill-1.json` | `evidence/iteration-2/3-without-skill-1.json` | `evidence/iteration-1/3-without-skill-1.json` |
| 4 | `evidence/iteration-1/4-with-skill-1.json` | `evidence/iteration-2/4-with-skill-1.json` | `evidence/iteration-1/4-without-skill-1.json` | - |
| 5 | `evidence/iteration-1/5-with-skill-1.json` | `evidence/iteration-2/5-with-skill-1.json` | `evidence/iteration-2/5-without-skill-1.json` | `evidence/iteration-1/5-without-skill-1.json` |

The baseline column takes the iteration-2 baseline run where there is one (evals 1, 3 and 5) and the iteration-1
baseline for evals 2 and 4, which were not rerun; the other baseline run of each eval is tracked beside it. The profiles
of the builds of this repository by its own skill are `evidence/iteration-2/self-with-skill-1.json` (run 1),
`evidence/iteration-2/self-with-skill-2.json` (run 2), `evidence/iteration-2/self-with-skill-3.json` (run 3, the
update), `evidence/iteration-2/self-with-skill-4.json` (run 4), `evidence/iteration-3/self-with-skill-5.json` (run 5,
the update of run 4), `evidence/iteration-3/self-with-skill-6.json` (run 6, the update of run 5) and
`evidence/iteration-3/self-with-skill-7.json` (run 7, the max build that is the committed map). The three P11.2
runs are `evidence/iteration-2/2-with-skill-4.json` to `evidence/iteration-2/2-with-skill-6.json`, named in the eval 2
run-by-run table, and e19 reads that table and the self-build rows against these files too.

## What a build costs

The table of every eval, self-build and fixture build in one place; the top-level README keeps a three-row summary of it.

Cost at list prices of a headless run of each eval, with the skill and without it (the baseline: the same prompt on
the same orchestrator model with no skill). "Before" is the same eval in iteration 1, when the orchestrating session
held every fragment and the whole model in its own context; the other columns are iteration 2, the script-driven
flow, where `scripts/pipeline.mjs` runs every scripted step and the explorers write their fragments to files. The
turns and the context are those of the orchestrating session. Each file in the Evidence column is under
`skills/architecture-map/evals/evidence/`. Evals 1 to 5 ran on three private repositories; the self-build rows are the
builds of this repository and the updates of its map, the runs whose whole output can be shared. The
mixed-platform row is one build of the `tests/fixtures/repos/mixed-platform` fixture (a small Node API, a compose file,
a GitHub Actions workflow, a Terraform module and a dbt project), which is public too.

| Eval | With skill | Baseline, no skill | Orchestrator turns | Orchestrator max context | Before: iteration 1, with skill | Result | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 (build) | 1.16 USD | 1.55 USD | 11 | 62.9 K | 13.78 USD, 38 turns, 278.9 K | 7/7 expectations | with skill `iteration-2/1-with-skill-1.json`; baseline `iteration-2/1-without-skill-1.json`; before `iteration-1/1-with-skill-1.json` |
| 2 (build with `--issues`), current reviewer, three runs | 2.40 to 2.61 USD | 2.29 USD | 12 to 14 | 68.9 to 69.4 K | 9.71 USD, 45 turns, 262.9 K | 7/7 in each run; issue recall 0.93 in each run | with skill `iteration-2/2-with-skill-4.json`, `iteration-2/2-with-skill-5.json`, `iteration-2/2-with-skill-6.json`; baseline `iteration-1/2-without-skill-1.json`; before `iteration-1/2-with-skill-1.json` |
| 3 (build, then update) | 1.89 USD | 1.00 USD | 29 | 94.5 K | 6.40 USD, 46 turns, 193.6 K | 8/8 expectations; baseline 0/8 | with skill `iteration-2/3-with-skill-1.json`; baseline `iteration-2/3-without-skill-1.json`; before `iteration-1/3-with-skill-1.json` |
| 4 (monorepo build) | 1.57 USD | 1.82 USD | 11 | 67.7 K | 12.55 USD, 67 turns, 267.4 K | 8/8 expectations | with skill `iteration-2/4-with-skill-1.json`; baseline `iteration-1/4-without-skill-1.json`; before `iteration-1/4-with-skill-1.json` |
| 5 (build) | 1.65 USD | 2.96 USD | 13 | 75.7 K | 9.53 USD, 47 turns, 271.4 K | 7/7 expectations; baseline 0/7 | with skill `iteration-2/5-with-skill-1.json`; baseline `iteration-2/5-without-skill-1.json`; before `iteration-1/5-with-skill-1.json` |
| self-build (balanced, no issues) | 1.00 USD | - | 10 | 57.6 K | - | model validates | with skill `iteration-2/self-with-skill-2.json` |
| self-build update (balanced, no issues) | 0.80 USD | - | 11 | 54.6 K | - | model validates | with skill `iteration-2/self-with-skill-3.json` |
| self-build (balanced, no issues) | 1.65 USD | - | 16 | 72.6 K | - | model validates | with skill `iteration-2/self-with-skill-4.json` |
| self-build update (balanced, no issues) | 0.92 USD | - | 11 | 50.4 K | - | model validates | with skill `iteration-3/self-with-skill-5.json` |
| self-build update (balanced, no issues) | 1.16 USD | - | 7 | 66.1 K | - | 18 of 47 nodes without an edge, not committed | with skill `iteration-3/self-with-skill-6.json` |
| self-build (max, no issues), the committed map | 4.49 USD | - | 7 | 64.6 K | - | model validates | with skill `iteration-3/self-with-skill-7.json` |
| mixed-platform build (balanced, no issues) | 0.50 USD | - | 9 | 45.1 K | - | model validates | with skill `iteration-3/mixed-with-skill-1.json` |

Read the table with these caveats, which [the section above](#cost-of-a-build-before-and-after-the-script-driven-flow)
states in full:

- **Eval 3 is two flows.** The session builds the map and then updates it after a new route and a new column, so its
  29 turns cover a build and an update, and the 12-turn target of a single build does not apply to it.
- **The baselines of evals 3 and 5 are not like for like.** Their expectations are archmap-shaped (the validate
  script, the model file, the viewer), so the no-skill runs score 0 and their cost buys a different, ungraded output.
- **Eval 2 recall depends on the reviewer.** The row is the three runs on the current reviewer, each matching 14 of
  15 high and medium reference issues. The three earlier runs, on the reviewer before its catalogue named the reads
  it must make, reached 0.67, 0.53 and 0.53 (mean 0.58, below the 0.60 threshold) at 1.80 to 2.05 USD; their figures
  are in the run-by-run table above.
- **The baselines of evals 2 and 4 are iteration-1 runs**, as they were not rerun; the iteration-1 baselines of the
  other evals are tracked beside the iteration-2 ones.
- Eval 5 took 13 turns and eval 2 up to 14, one and two over the 12-turn target of a build.
- **The committed map is a fresh build, not an update.** It is the `/archmap:build --profile max` of commit `8b60510`
  (run 7, the last `self-build` row): it cost 4.49 USD in 7 orchestrator turns, with every agent on Opus, against
  1.16 USD for the balanced update of the same commit (run 6), which left 18 of its 47 nodes without an edge.
- **An update against its build.** Run 5 is the `/archmap:update` of the build made at commit `ddbd0be` (the run 4 row, the third `self-build` row, 1.65 USD in 16 orchestrator turns), run at `549c3c3`:
  it cost 0.92 USD in 11 orchestrator turns, and its orchestrator's median context was 43.7 K tokens,
  against 55.2 K for the build. The earlier update row (run 3) is the same comparison one build earlier:
  `/archmap:update` re-analysed only the areas whose files changed between the build at `8174e41` and `63d7495`,
  so it cost 0.80 USD against the build's 1.00 USD; its orchestrator's median
  context was 47.3 K tokens, against 46.4 K for the build.

## How these numbers were measured

- **Cost, turns and context.** Every run was a headless `claude -p` session whose `stream-json` transcript was
  profiled with `node scripts/cost-profile.mjs <stream.jsonl> --json --basename`. The cost is the profile's
  `total.costUsd` at the list prices of the rate table dated 2026-10-31 (the `rates` block of each file), taken
  from the session's last `result` event; the turns and the context are the orchestrator row of `byAgent`, the
  context being the largest turn's cache read + cache write + input. The profiles are tracked under
  `skills/architecture-map/evals/evidence/`, one file per run; the transcripts themselves stay private.
- **Results.** Each run was graded against the `expectations` of its eval in
  `skills/architecture-map/evals/evals.json`, by script where the expectation is objective (`validate.mjs`, a search
  of the clean HTML for issue ids, `diffmap.mjs`, `meta.commit` against `git rev-parse HEAD`).
- **Issue recall.** `skills/architecture-map/evals/score-recall.mjs` scores the run's issues overlay against the
  private reference issues: a reference issue of high or medium severity counts as recalled when a produced issue
  has its category and its anchor or one of its keywords.
- **Tests.** `node --test`, from the repository root, runs more than 400 test cases over the scripts, the schema, the
  viewer, the commands and the skill, with no npm dependency.
- **The checks behind this table.** `tests/readme.test.mjs` fails when a figure of the table above differs from the
  profile its row cites, when the summary in the top-level README differs from this table, or when a row of the
  top-level README's command table differs from its file in `commands/`; `tests/evals.test.mjs` checks the figures of
  the section "Cost of a build: before and after the script-driven flow".

## Always-on token cost

What the installed plugin adds to every session before anything is run: the names and descriptions of its skill,
commands and agents. The figures are the estimates `claude --plugin-dir <clone> plugin details archmap` printed on
2026-12-18 for plugin version 1.4.0 with Claude Code 2.1.352: 972 tokens in total, and per component, rounded by the
command:

| Component | Always-on tokens |
| --- | --- |
| `architecture-map` | 310 |
| `archmap-explorer` | 120 |
| `archmap-synthesizer` | 120 |
| `archmap-reviewer` | 110 |
| `build` | 50 |
| `check` | 50 |
| `export` | 60 |
| `issues` | 50 |
| `render` | 50 |
| `update` | 50 |

The command counts the SessionStart hook as no model context; the one line the hook prints when the map is behind is
not in the figure.

## Benchmark against other plugins

The 1.0.0 build was run once on each of the three repositories beside three other mapping plugins for Claude Code,
on the same task prompt, with the same headless session and the same orchestrator model.
[BENCHMARK.md](BENCHMARK.md) reports the cost, duration, turns, context, expectations passed and rubric of every
cell, and this plugin's issue recall. The method is [benchmark/PROTOCOL.md](benchmark/PROTOCOL.md), and the choice
of the other plugins, with their versions and install commands, is [benchmark/CANDIDATES.md](benchmark/CANDIDATES.md).
Its profiles are tracked under `evidence/benchmark/`, separate from the evals profiles above, and
`tests/benchmark.test.mjs` checks every figure of the report against them.
