# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The committed map of this repository is rebuilt with `/archmap:build --profile max` at commit `8b60510`: 114 nodes, 119 edges, 6 entities, 7 sequences and 10 views. It names its project archmap and links its evidence to the source on GitHub (BUG-145-1t1, BUG-146-1t1, BUG-147-1t1).

### Fixed

- A query of a database's own catalogue (`sqlite_master`, `information_schema`, `pg_catalog` and the like) is no longer mapped as a table of the project: the merge makes no entity and no access row from it (BUG-154-n05).
- `finish` has the orchestrator send a thin explorer area (a reported tool-call count under the minimum, or a node without an edge and without a `No edge: <why>` reason) to its explorer once more per build, naming it in `next` and printing its call in `agents` before the synthesizer's; `skills/architecture-map/SKILL.md` steps 3 and 4 tell the orchestrator to read `next` and `agents`, dispatch those calls in one message and run `finish` again with those areas' `--usage` pairs (BUG-153-n05, BUG-165-n05).
- `plan --update` on a model built with another area partition no longer briefs every area when no file changed: the previous areas are carried over and the update goes straight to finish and render; with changed files only the areas owning them are briefed, and merge keeps the sequences and views the synthesizer did not rewrite (BUG-156-n05).

## [1.4.0] - 2026-12-17

### Added

- A file index, `docs/architecture/architecture.files.json` (schema `schema/archmap-files.schema.json`): the tracked files of the model's `meta.commit` with sizes and line counts, written deterministically by `scripts/fileindex.mjs` from git, never by an agent, and committed beside the model. It is a sidecar: the model schema does not change for it and no agent writes it. Above 5000 listed rows, directories that no node owns and no evidence cites collapse first into summary rows that record their counts.
- `pipeline.mjs` builds and updates write the index; `validate.mjs --files` and `render.mjs` check it (schema, ordering, counts and a commit equal to `meta.commit`) and render embeds it; `/archmap:render` writes it for a map built before it existed.
- The viewer's Explorer: a docked panel left of the graph, open by default, with an ARIA folding tree and Folder, Component and Flow lenses, coverage marks (read by an explorer, owned but not read, not mapped), cross-highlighting with the graph, file and folder detail, a Show files action on a component, file search and `#file=<path>` deep links. A map without an index still renders, with a tree derived from the model.
- The committed map of this repository carries its file index, and `docs/architecture/archmap.html` is re-rendered with it; the map itself is unchanged: 51 nodes, 41 edges, 1 entity, 4 sequences and 6 views.

### Changed

- The explorer agent brief (`agents/archmap-explorer.md`) states the evidence lines format (BUG-70-ng0) and spells out its tool-call budget and what counts as a tool call, and the merge records an explorer fragment below that budget, or with a node no edge touches, as a `thin-fragment` row in `meta.sources` (an additive row type, listed in the model-schema reference; older models stay valid) (BUG-72-ng0).

### Fixed

- An explorer evidence entry with a comma list of lines no longer fails the whole build at merge: it is split into separate entries, or that evidence alone is dropped with a recorded reason (BUG-70-ng0).
- A build over an untracked earlier map no longer carries forward sequences and views the new synthesis did not produce (BUG-71-ng0), and a locked sequence or view is never overwritten by the synthesizer (BUG-76-ng0).
- Folder groups are labelled by the path that sets them apart, not all by their first segment (BUG-73-ng0).
- Grouped views: aggregated group lines get their own tracks and their count badges no longer overlap (BUG-74-ng0, BUG-77-ng0, BUG-80-ng0); open-group states of a hub-shaped map draw no crowded lines or badges (BUG-84-ng0, BUG-87-ng0, BUG-112-ng0); a tighter row-gap growth cap never makes a state taller (BUG-82-ng0, BUG-131-ng0); the drawing choice uses one crowding measure (BUG-94-ng0, BUG-99-ng0); grouped layout of a large map is fast again (BUG-81-ng0, BUG-93-ng0, BUG-113-ng0).
- The viewer's group-reveal zoom fits the available canvas, with the Explorer docked (BUG-121-ng0, BUG-128-ng0, BUG-133-ng0), and the folded figure keeps its margin (BUG-114-ng0, BUG-122-ng0, BUG-134-ng0).
- The file-index keep rule and cited-path collection have one implementation shared by the pipeline and the CLI (BUG-75-ng0).
- Test suite: layout and viewer tests made deterministic and cheaper, their bounds and titles corrected, and a check that the committed layout is current (BUG-86-ng0, BUG-90-ng0, BUG-91-ng0, BUG-96-ng0, BUG-98-ng0, BUG-100-ng0 to BUG-108-ng0, BUG-115-ng0 to BUG-118-ng0, BUG-120-ng0, BUG-124-ng0 to BUG-126-ng0, BUG-129-ng0, BUG-130-ng0, BUG-132-ng0, BUG-135-ng0, BUG-136-ng0); on a CI runner the layout tests' CPU-time bounds are reported rather than asserted, since they measure the machine (BUG-141).

## [1.3.3] - 2026-12-16

### Added

- Zoom and pan on every figure: Ctrl/Cmd+wheel and pinch (Safari gestures included) zoom at the cursor, dragging pans past a 4px threshold, and the `+`, `-`, `0`, `1` and `f` keys step the zoom, show 100% and fit; a plain wheel still scrolls the page. The zoom row floats in the canvas corner over a band reserved for it (BUG-71, BUG-85-7q7, BUG-88-7q7).
- A selection, search hit, pinned path, opened group or sequence step is revealed in the canvas by the least scroll, and each view keeps its own camera (BUG-72).
- A print stylesheet: controls are hidden and a drawing prints whole, fitted to the page and never larger than its natural size (BUG-73, BUG-86-7q7).
- Roving focus in graph and ER figures: one tab stop, arrow keys, Home, End and Escape, with the keys stated in the ER panel (BUG-80, BUG-91-7q7, BUG-96-7q7).

### Changed

- Figures are drawn at a standard size: one layout unit is one CSS pixel at 100%. A figure opens at the smaller of 100% and fit, with a legibility floor, and Fit covers both axes and is capped at 100%, so a small drawing is no longer magnified (BUG-70, BUG-77).
- The canvas has a viewport-relative height, so the diagram starts above the fold; the path finder and help sit behind toggles, and the view tabs and section nav are single scrollable rows with edge fades (BUG-75, BUG-76).
- The ER layout packs its components within an aspect bound, hub components included, instead of one tall strip (BUG-74, BUG-87-7q7, BUG-93-7q7).
- A seeded per-view layout that leaves a small view mostly empty is re-compacted. As a noted trade-off, a cheap area estimate decides whether to re-compact, so a seeded zone between about two and three times its compact area keeps its seeded box, in return for no fresh ELK run per graph and view on every update (BUG-78, BUG-98-7q7).

### Fixed

- Small figure text and two low-contrast light-theme zone colours: every SVG text rule is at least 11px (BUG-79).
- Count badges sit clear of box edges, and lines clear of an open group's frame title (BUG-81).
- The canvas edge shade darkens in the dark theme instead of glowing light (BUG-84-7q7).
- Opening the map at a section hash, and jumping to a finding card, land below the sticky nav instead of under it (BUG-89-7q7, BUG-94-7q7).
- A zone box fits its label in ELK-laid views, and widening a seeded zone never overlaps a neighbouring zone (BUG-90-7q7, BUG-95-7q7).
- Sequence participant titles are centred, and the opening position considers both axes (BUG-77).
- The wide ER layout bisects its wrap factors on the assumption that the aspect ratio rises with the factor; where that does not hold and the bisection ends out of bounds, the remaining factors are swept, so an in-bounds layout is never missed (BUG-99-7q7).
- The committed map is unchanged: 51 nodes, 41 edges, 1 entity, 4 sequences and 6 views; its viewer, `docs/architecture/archmap.html`, is re-rendered with the BF9 changes.

## [1.3.2] - 2026-12-15

### Added

- Per-view layouts: `architecture.layout.json` takes an optional `views` key with one layout per view id, and a view without one falls back to the global layout; a pin in a view's own layout is honoured in that view. The SVG export reads the same per-view layouts as the viewer (BUG-51, BUG-60).
- Edge aggregation: `aggregateEdges` folds the edges between the same two ends into one line, styled honestly as verified, inferred or mixed, and groups by the folder of the nodes' paths, not by the drawn zone, so a single-zone frontend folds too (BUG-52, BUG-61).
- A dense view is grouped by the folder of its nodes' paths: groups open collapsed, one group is open at a time, and the boxes of a group are packed in rows. Lighter lines are hidden behind a "Show all N relations" control, so the grouped trust view reads at first sight (BUG-52, BUG-66).
- A figure panel is up to 80vw wide, a CSS-grid panel with a left dock slot, and opens fitted on the densest window (BUG-53).
- A node's `notes` and `locked` are shown in its detail panel, and the viewer has a coverage and sources section (BUG-55, BUG-56).
- tsconfig and jsconfig path aliases, with `extends` and project references, are resolved for import edges; the `include` and `exclude` globs of a config are bounded in length and matched by a linear walk, not a regular expression, so a hostile pattern cannot stall the scan (BUG-59, BUG-63).
- One shared file-to-owner resolver, `scripts/lib/owner.mjs`, used wherever a file path is mapped to its node (BUG-58).

### Changed

- Overview lines are routed clear of the boxes and fan into hubs through fan-in ports, and the hub groups sit in the middle of the grouped overview, so it reads without crossings through unrelated nodes, detours or overlapping count badges (BUG-67, BUG-69).
- Merge downgrades an agent edge whose evidence is not at the caller's use site, so it is no longer shown as verified; the use-site check accepts a file owned by a deeper child of the caller, never one owned by the callee, and the model schema reference states the downgrade (BUG-54, BUG-62).
- Skipped files are counted by reason: binary, oversize, lockfile, minified and source-map files each have a count; the note that the comment-only evidence check did not run, because there is no repository to read, adds a reason line and is not counted as a skipped file (BUG-57, BUG-64).
- The design notes describe the grouped overview, the per-view layouts and the figure panel (BUG-68).

### Fixed

- Headless Chrome launches pass `--use-mock-keychain`, so the browser uses a mock keychain instead of the system one (BUG-65).
- The committed map is the one updated at the 1.1.0 head with `/archmap:update`, unchanged: 51 nodes, 41 edges, 1 entity, 4 sequences and 6 views; its layout, `docs/architecture/architecture.layout.json`, now carries one layout per view, and its viewer, `docs/architecture/archmap.html`, is re-rendered with the BF8 changes.

## [1.3.1] - 2026-12-14

### Fixed

- An import edge into a browser-side store node (an RTK Query cache, a redux slice or browser storage) is typed `call`, not `sql`: the computed import typing gives `sql` only to a store in the data zone, or one with no zone, so existing backend output is unchanged (BUG-47).
- The final report no longer calls the audit records under `docs/audit` test data: they are named as audit records on their own line, and the test data line counts only the other left-out files (BUG-48).
- A fragment edge whose two ends resolve to the same node is dropped instead of kept as a self-loop, and counted in `skipped` with the reason (BUG-49).
- The audit record count and the test data count of the report come from uncapped totals that prescan records, so they add up to the skipped file count when the capped directory list cuts rows (BUG-50).
- The committed map is the one updated at the 1.1.0 head with `/archmap:update`, unchanged: 51 nodes, 41 edges, 1 entity, 4 sequences and 6 views; the map and its viewer, `docs/architecture/archmap.html`, are unchanged from 1.3.0.

## [1.3.0] - 2026-12-14

### Added

- Mongoose collections: the node-backend extractor reads `new Schema({...})` bound to `model(Name, schema)` and writes one collection entity per model with its declared top-level fields and evidence. A schema exported from one file and bound in another file's `model(...)` call is read too, and a field whose type is not known by design (nested and array fields) is written with no type. A `ref` to another model makes a relation, and a collection row that merges into an explorer entity of the same name takes the declared kind `collection` and an implicit `_id` key, so the relation is kept (BUG-37, BUG-42, BUG-43, BUG-44, BUG-45).
- Express routers held in a class field: `this.router = express.Router()` with `this.router.<verb>(path, ...)` calls gives one route row per call, with method, path and evidence, like the `const router` form (BUG-36).

### Changed

- The area partition opens the dominant source directory: while the largest code unit holds more than half of the code files (and at least 30 of them), it is split into its subdirectories (a dominant directory with fewer than 30 files stays one area by design: one explorer covers it, and the area ids of smaller single-app repos do not change), so `src/` and then `src/features/` give one area per feature directory instead of one monolith area. Tooling and docs directories (a top-level dot-directory such as `.claude`, `.github` or `.husky`, `docs` or `doc`, and `tests`, `test`, `__tests__` or `e2e` at any level the partition opens) never count toward that check and share one `tooling` bucket, which is merged first when the area count is over the cap, before any two code areas merge. **Area ids of an existing map change** (for example `src` becomes `src-auth`, `src-billing`, ...). `plan --update` on a model built with the old partition briefs every area once, reports it under `partitionChanged` and in its findings, and rebuilds over `--previous` without `--areas`, so no node is dropped and `locked`, `notes` and layout `pinned` survive (BUG-41).
- The prescan inventory leaves the audit plugin state under `docs/audit/**` out and lists it under `skipped` with its reason, as `diffmap` already does, so a docs area of several hundred journal and evidence files no longer takes an explorer slot (BUG-35).
- An area carries the stacks detected from the root manifest, not only those of its own files, so the area that holds the code of a single-app repo gets its stack reference in its brief instead of `stacks: none recognised` (BUG-39).
- A tooling dot-directory (such as `.claude` or `.github`) no longer adds a stack to the repository: one helper script in it does not list `python` for a TypeScript frontend (BUG-40).

### Fixed

- A static asset URL (an image file extension) and a self URL (`localhost`) held in a constant are no longer reported as external clients, and a client name found in several files is listed once in the brief (BUG-38).
- The committed map is the one updated at the 1.1.0 head with `/archmap:update`, unchanged: 51 nodes, 41 edges, 1 entity, 4 sequences and 6 views; the map and its viewer, `docs/architecture/archmap.html`, are unchanged from 1.2.0.

## [1.2.0] - 2026-12-13

### Added

- A zero-dependency `node:test` reporter, `tests/audit-reporter.mjs`, that prints the house format (`PASS`/`FAIL`/`SKIP <name>` and a last `ALL PASS` or `SELFTEST FAILED` tally line), so the audit red-first proof can read the suite's output. It is now the gate and CI command: `node --test --test-reporter=./tests/audit-reporter.mjs` (BUG-18).
- A monolith marker: a node whose only path is one large file (1500 lines or more, or one the explorer reports as not read in full) gets a `monolith` row in `meta.sources`. The viewer draws the node with a dashed outline and a `monolith` tag, and its detail panel says the inner structure is not mapped. The explorer brief asks for a `not read in full` line in `skipped.reasons` for such a file. Additive: the marker is a `meta.sources` row and adds no node field of its own; the one schema addition of this release is the optional node key `parent` of the section nodes below (BUG-17).
- Section nodes for a monolith file: under the balanced and max profiles the explorer maps up to 12 logical sections (functions, classes, screens, route groups) of a file it did not read in full, or of 1500+ lines, as nodes of kind `section` with the new optional node key `parent` and the section's line range as evidence. The merge keeps them under their parent through build and update, drops a section whose parent is missing or is a section, the monolith row counts them (`sections`), they are drawn in no view (a view that names a section id gets its parent's id instead, recorded as a `normalisation` row in `meta.sources`), and the viewer lists them in the parent's detail panel with a link back. Additive: a model without `parent` is unchanged (BUG-22-p5e, BUG-32-p5e).
- A refused finish leaves a record: when `pipeline.mjs finish` stops at merge or validate it writes `finish-error.json` in the work directory (`step`, `exit`, `findings`, `command`), cleared by a fresh `plan` and by the next finish that reaches merge (BUG-11, BUG-20-p5e).

### Changed

- `/archmap:update` carries a node of an affected area that the explorer left out when none of its `paths` matches a changed file, and records a `carried-unconfirmed` row in `meta.sources` for it; a node the explorer re-emits still takes the explorer's version. Before, such a node was removed (BUG-12).
- A cross-area edge addressed to an area on its `to` end goes to the node of that area that owns its evidence file, as the `from` end already did; a cited file of the source node itself, or one outside the target area, keeps the area hub (BUG-15).

### Fixed

- The PNG export no longer times out when a loaded headless Chrome writes the image but does not exit: it is finished when Chrome reports the image written, then the browser is stopped, and the 60 second limit applies to producing the image (BUG-14).
- Switching the view with the pointer parked on a node no longer leaves the whole graph faded: the focus state is cleared when the view is redrawn. A small drawing after Fit is by design (BUG-16).
- A finish that was refused by validate no longer leaves `finish.json`, so `render` stops with "run pipeline.mjs finish" instead of drawing a model that validate refused (BUG-20-p5e).
- The test suite is safe to run concurrently: no test writes to a shared path, and a case runs two suites side by side to keep it so (BUG-13).
- The monolith marker is styled by `viewer.css` (`.node.monolith`, `.mono-tag`, `.d-mono`) like the other node states, not by SVG attributes set in the script; the look is unchanged (BUG-21-p5e).
- An explorer brief keeps its stack reference line under a long install or work-dir path: the line names the references directory once and the files by name, and it is the last thing a brief over the cap gives up, not the first (BUG-24-p5e).
- A link in the viewer shows a visible hover: the anchor's own box takes a tint of the theme accent (light and dark), where the old rule only recoloured an underline that the evidence chips and issue links do not draw (BUG-29-p5e).
- The committed map is the one updated at the 1.1.0 head with `/archmap:update`, unchanged: 51 nodes, 41 edges, 1 entity, 4 sequences and 6 views; its viewer, `docs/architecture/archmap.html`, is re-rendered with the BF4 changes.

## [1.1.1] - 2026-12-12

### Added

- README: a section on running the pipeline without `/plugin install` (a cloud session or a headless container): clone the plugin, run `scripts/pipeline.mjs` `plan`, `finish` and `render`, and dispatch each explorer and synthesizer brief as a general-purpose agent told to follow `agents/archmap-explorer.md` or `agents/archmap-synthesizer.md`.

### Changed

- Inferred edges are drawn fainter, dashed and ending in an open (hollow) arrowhead for every relation type in the graph view, with a legend key, so they read as inferred beside verified ones (BUG-10).

### Fixed

- `/archmap:update` no longer aborts at finish when a carried view or sequence names a node the update removed: the reference is pruned and a dropped-ref row records it (BUG-6).
- An access row that names its entity by table name, or an entity declared by extracts, now resolves once the entities are final, so it is kept instead of dropped (BUG-7).
- A cross-area edge whose `from` endpoint is addressed to an area now goes to the node that owns its evidence file, not the area hub (BUG-8).
- A synthesizer step missing a field the code can fill in, such as an `end` fragment without `t`, is completed with a normalisation row instead of being dropped; the synthesizer brief shows `{"frag":"end"}` (BUG-9).
- The committed map is the one updated at the 1.1.0 head with `/archmap:update`, unchanged: 51 nodes, 41 edges, 1 entity, 4 sequences and 6 views; its viewer, `docs/architecture/archmap.html`, is re-rendered with the BF3 changes.

## [1.1.0] - 2026-11-03

### Added

- The release benchmark, `skills/architecture-map/evals/BENCHMARK.md`: 1.0.0 against three other mapping plugins on the same prompt and repositories, every figure derived by a test from the tracked profiles.
- Four prescan extractors for the parts of a system that are not application code, each with `file:line` evidence, confidence and provenance like every other node, a fixture repository under `tests/fixtures/repos/` and a prescan test: containers (Dockerfiles and compose files: services, images, ports, volumes and the dependencies between services), pipelines (GitHub Actions and Azure Pipelines: workflows, jobs, triggers, stages and the artefacts they pass on), infrastructure as code (Terraform and Bicep: resources, modules and the references between them) and data platform projects (dbt models, sources and tests, with lineage from `ref()` and `source()` calls). They are wired into stack detection, area partitioning, the fragment merge, the taxonomy, the viewer and the exports; an area's stacks include the platform stacks detected inside it; the schema gains the edge types `depends`, `lineage` and `artifact`, additive, so every committed map still validates.
- Entity fields are read from static schema sources (ORM models, migrations, DDL) when introspection is skipped or no database file is in the checkout, with `declared` provenance; richer relations: ORM call access rows and sql edges, queue pairing, and `nodesWithoutEdges` in the synthesizer's digest.
- The flow player on the Sequences tab (Play on graph) for sequences whose participants name graph nodes, and draft sequences for HTTP responses, queues and pulls.
- A mixed-platform fixture (a Node API, a compose file, a GitHub Actions workflow, a Terraform module and a dbt project), the end-to-end case e6 over it and a tracked build cost profile, `skills/architecture-map/evals/evidence/iteration-3/mixed-with-skill-1.json`.
- The skill description and the README (What a build delivers) name the four new node kinds: compose services, pipelines and jobs, IaC resources, and dbt models and sources.

### Fixed

- BUG-5-6o1: an edge written to an area whose evidence lines name a file that exactly one node of that area owns now targets that node, not the area hub, so the SessionStart hook edge in the committed map reaches the node that holds `scripts/staleness.mjs`; the committed map is rebuilt at the fix and then updated at the 1.1.0 head with `/archmap:update`, which adds the pipeline of `.github/workflows/ci.yml`: 51 nodes, 41 edges, 1 entity, 4 sequences and 6 views.
- The three low findings of the benchmark phase re-review: P12-R5, `BENCHMARK.md` and `PROTOCOL.md` cite where the confirmation of the rubric scores is recorded instead of asserting it; P12-R6, `scripts/cost-profile.mjs` replaces a description-derived label that holds a path-like token, a quoted string or more than a few words with a redacted label, so no repository text lands in a tracked profile; P12-R7, the tracked grader is run over every benchmark cell and its agreement with the recorded grading is kept as counts in `skills/architecture-map/evals/evidence/benchmark/grader-equivalence.json`, which the report cites.
- The roadmap item v1.1 is closed on 2026-11-03 with its evidence. 1.1.0 is tagged v1.1.0 in this repository.

## [1.0.0] - 2026-11-01

The first release: a Claude Code plugin that maps a repository's architecture into one evidence-backed model,
`docs/architecture/architecture.model.json`, and renders it as a self-contained, offline HTML viewer,
`docs/architecture/archmap.html`. Agents read the code and write the model; tested scripts merge, validate, lay out
and draw it. Node.js 18 or later, no npm dependencies (elkjs is vendored).

### Added

#### Commands and the `architecture-map` skill

- Six commands. `/archmap:build` and `/archmap:update` run agents, as does `/archmap:issues`; `/archmap:check`,
  `/archmap:export` and `/archmap:render` are scripts only and spend no tokens.
- `/archmap:build [--issues] [--profile max|balanced|economy] [--db dsn] [--scope path] [--publish]`: the build flow
  of the skill. The orchestrating session is a driver loop: `pipeline.mjs plan` prescans and partitions the repository
  into at most eight areas and prints the explorer calls, one message dispatches them, `pipeline.mjs finish` merges and
  validates and prints the synthesizer call, and `pipeline.mjs render` validates, lays out and renders. Target: at
  most 12 orchestrator turns and a context under 80 K tokens; the session reads no reference, script or agent file
  during a build.
- `/archmap:update [--issues] [--profile ...] [--since sha]`: the update flow re-analyses only the areas git says
  changed, keeps locked nodes, notes and pinned positions, keeps unchanged elements byte-identical, and re-renders only
  when nothing is affected.
- `/archmap:issues [--import-audit] [--profile ...]`: the issues flow runs the reviewer over the current model and
  optionally imports the open findings of an audit plan; the overlay is written outside the repository.
- `/archmap:check`: the staleness report as an exit code (0 fresh, 1 stale), for CI.
- `/archmap:render [--internal|--shared]`: re-render from the existing model; the clean build by default.
- `/archmap:export mermaid|plantuml|svg|png|md [--view v]`: exports from the model with no model run (see Scripts).
- The skill's references: the model contract (model schema, relation taxonomy, sequences), the discovery recipes
  (a generic recipe, three stack references and read-only schema introspection) and the architecture-level issues
  catalogue. Its trigger description was optimised against a trigger eval set.

#### Scripts

All scripts are plain Node, deterministic and offline, and none of them executes the code it scans.

- `prescan.mjs`: inventory, stack detection, area partitioning and the generic recipe, with three stack extractors:
  Python backend (FastAPI, Django, Flask; SQLAlchemy, Pydantic, Alembic), TypeScript frontend (React, Next.js,
  React Native; routers; RTK Query, React Query, Redux, Zustand; axios and fetch) and Node backend (NestJS, Express,
  Hono; Prisma, TypeORM, Drizzle; OpenAPI; BullMQ). It lists the tables that SQL in code names (skipping CTE names),
  detects file databases, finds one app per workspace in a monorepo, and skips test data: only fixture directories by
  default, with the count and the directories it skipped reported in the plan.
- `merge.mjs`: explorer fragments and the synthesizer's output into the model, preserving user-authored fields
  (locked nodes, notes, pinned positions). It computes the cross-area edges, the zones, the CRUD rows and the relations,
  makes entities from declared and inferred tables, writes the synthesizer's digest, normalises evidence it can check
  against the repository, and drops a dangling reference with a note instead of refusing the build.
- `validate.mjs`: the JSON Schema subset, referential integrity across nodes, edges, entities, sequences and views,
  and the evidence checks; with `--repo` every `file:line` must exist in the repository.
- `layout.mjs`: build-time ELK layout, persisted in `architecture.layout.json` and fed back as seeds, so only new or
  changed nodes move and pinned nodes stay.
- `render.mjs`: the clean, internal and shared builds of the viewer from one template. The clean build physically
  contains no issue; the shared build carries only the calibrated summary of a security issue.
- `diffmap.mjs`: changed files to the affected areas, nodes, dependents, entities and sequences; it ignores the map's
  own output directory and `docs/audit`.
- `staleness.mjs` and the SessionStart hook: silent when the project has no model, otherwise one line when the model
  is behind HEAD; never runs the model.
- `export.mjs`: Mermaid (flowchart, erDiagram, sequenceDiagram), PlantUML, a Markdown summary and static SVG from the
  model, and PNG when a headless Chromium is present. Exports are always clean. Exit 1 on an invalid model, 2 on usage
  or an unreadable file, 3 when PNG has no Chromium.
- `issues.mjs`: audit import, overlay merge and the write of `issues.json` and `archmap.internal.html` under
  `<home>/.claude/archmap/<repo-slug>/`, outside the repository, with a symlink guard and a calibration lint for
  shared builds.
- `usage.mjs`: the per-phase token and duration ledger, which states what it cannot see.
- `pipeline.mjs`: the driver of build and update (`plan`, `finish`, `render`, and an `issues` step), with read-only
  introspection of file databases through the `sqlite3` or `duckdb` CLI or an isolated Python when one is present, the
  skip recorded in `meta.sources` otherwise, a private work directory and a realpath guard.
- `cost-profile.mjs`: an offline profiler of a headless session's `stream-json` transcript: cost at list prices,
  turns and the largest context per agent, with output tokens reconciled against the result event.

#### Model schema and viewer

- JSON Schemas for the model, the issues overlay and the theme. The model holds nodes at C4 levels 1 to 3, typed
  edges with a confidence of `verified`, `inferred` or `external`, entities with fields, keys and per-field provenance
  (`declared`, `observed`, `inferred`), relations with cardinality, access rows, sequences and views. Every element
  carries `file:line` evidence.
- The viewer: the application graph with responsibility zones, typed relations and a legend that toggles them; the ER
  diagram with field rows, PK and FK markers, crow's-foot cardinality and provenance styling; step-through sequence
  diagrams; the CRUD matrix with click-through between nodes and entities, and the data lineage; the deployment and
  trust-boundary views, chosen by a schema field; search and a path finder; evidence chips that link to the commit.
- A global Issues switch that hides every badge, flag, issue row and step dot.
- One self-contained HTML file that works offline, in light and dark, with fixed colour-blind-safe semantic colours
  and dash patterns, an optional theme file for fonts, chrome and accent, and a minimum legible scale at narrow widths.

#### Agents and profiles

- `archmap-explorer` reads its brief and a prescan extract, writes a capped fragment file and replies in three lines;
  explorers run in parallel, one per area.
- `archmap-synthesizer` writes only the sequences and the views, from the digest that `merge.mjs` prepares.
- `archmap-reviewer` looks for architecture-level issues (security, data, reliability, performance, design, docs),
  each anchored to a node, edge, entity or sequence step, from the model and targeted reads, and writes the issues
  file.
- `--profile` sets the agents' models: `balanced` (the default) runs the explorers and the synthesizer on Sonnet and
  the reviewer on Opus; `max` runs all of them on Opus; `economy` runs the explorers on Haiku and the other two on
  Sonnet.

#### Evals and evidence

- Five evals in the skill-creator format, run on three private repositories that no tracked file names, a trigger
  eval set, and `score-recall.mjs`, which scores an issues overlay against private reference issues.
- The cost profile of every eval run, tracked under `skills/architecture-map/evals/evidence/`, and tests that derive
  every figure of the README and the evals README from those files.
- The measured cost of a build at list prices, in the script-driven flow: 1.16 USD, 11 orchestrator turns and a
  62.9 K context for eval 1, against 13.78 USD, 38 turns and 278.9 K when the orchestrating session held every
  fragment itself; 1.00 USD, 10 turns and 57.6 K for the build of this repository. Eval 2 with `--issues` recalls
  14 of 15 high and medium reference issues (0.93) in each of three runs.

#### The map of this repository

- `docs/architecture/` carries this repository's own map, built by its own skill (balanced profile, no issues) at
  8174e41 and brought up to the release head with `/archmap:update` at 63d7495, committed as the public example:
  34 nodes, 23 edges, 1 entity, 4 sequences and 5 views, validated with `validate.mjs --repo`.

#### Repository

- The plugin manifest, a local development marketplace, the design brief (`docs/design.md`), CI, a test suite of
  more than 400 cases run with `node --test`, an anonymised golden model fixture, a visual check of the golden render,
  and a repository-wide guard that no tracked file carries a term from a private denylist.
