# archmap

**Architecture maps your agent cannot make up: every component, relation and table cites `file:line`; one offline HTML file, refreshed from git diffs.**

[Live demo](https://aleksandarbisevac.github.io/claude-archmap/) · [Install](#install-and-quickstart) · [How it works](docs/design.md) · [Changelog](CHANGELOG.md)

[![CI](https://github.com/AleksandarBisevac/claude-archmap/actions/workflows/ci.yml/badge.svg)](https://github.com/AleksandarBisevac/claude-archmap/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/AleksandarBisevac/claude-archmap)](https://github.com/AleksandarBisevac/claude-archmap/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node 18 or later, zero npm dependencies](https://img.shields.io/badge/node-%3E%3D18%20%C2%B7%20zero%20deps-brightgreen)](#requirements)

<a href="https://aleksandarbisevac.github.io/claude-archmap/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/graph-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/media/graph-light.png">
    <img src="docs/media/graph-light.png" alt="The architecture graph of the archmap repository itself in the archmap viewer: components grouped into zones and joined by typed, colour-coded arrows.">
  </picture>
</a>

archmap is a Claude Code plugin. Agents read the code and write one model of the architecture; tested scripts merge,
validate, lay out and draw it. The picture is the map of this repository, built by archmap.

## Install and quickstart

In Claude Code:

```
/plugin marketplace add AleksandarBisevac/claude-plugins
/plugin install archmap@quality-gates
```

Then, in the repository you want mapped:

```
/archmap:build
```

It writes four files to `docs/architecture/`, ready to commit: the viewer `archmap.html` (open it in a browser), the
model `architecture.model.json`, the layout `architecture.layout.json` and the file index `architecture.files.json`.

On the default `balanced` profile, the measured builds of three private repositories cost 1.16 to 1.65 USD at list
prices ([Cost](#cost)). After code changes, `/archmap:update` re-analyses only the areas git says changed.

## What you get

- **A graph with evidence.** Components in zones, joined by typed relations. Each one links to the lines that show it,
  and a relation that was inferred is drawn differently from one that was read in code.

  <img src="docs/media/graph-light.png" width="420" alt="The architecture graph: components in zones for services, data, platform and external systems, with a legend of relation types.">

- **An ER diagram.** Tables with fields, keys and relations from ORM models, migrations and DDL, each field marked as
  declared, observed or inferred.

  <img src="docs/media/er.png" width="420" alt="The ER diagram of the sample bookshop app: seven tables with their fields, primary and foreign keys, and the relations between them.">

- **Sequences played on the graph.** Step through a request or a job and see each message light up its two components.

  <img src="docs/media/sequence.png" width="420" alt="A sequence playing on the graph: step 2 of 9, with two components lit, the rest dimmed, and Prev, Play and Next buttons.">

- **CRUD and lineage.** Which component creates, reads, updates or deletes which table, and the path to a table
  through the code.

  <img src="docs/media/data.png" width="420" alt="The CRUD matrix of the sample bookshop app: three repository components against seven tables, with the evidence of the selected cell."> <img src="docs/media/lineage.png" width="420" alt="The lineage of the orders table on the graph: the routes, services and repository that lead to the database are lit.">

- **An Explorer.** The repository tree beside the graph, with a coverage mark on each file; pick a file to see the
  component that owns it.

  <img src="docs/media/explorer.png" width="420" alt="The Explorer docked left of the graph: the repository tree with owners and coverage marks, and the component that owns the selected file highlighted.">

## Why archmap

archmap keeps one model that links the components, the tables they read and write, the ER diagram and the sequences, so
each view is the same evidence seen from another side.

The table compares features only. The rows are from prior-art research of 2026-10-28
([docs/design.md, section 14](docs/design.md#14-prior-art-research-results-2026-10-28)), which read the READMEs and
listing pages of each project; the last two are from the [benchmark](skills/architecture-map/evals/BENCHMARK.md) of
2026-11-01 and 2026-11-02, which records that neither tool produced an issues layer. Projects change, so check theirs
before you choose. `n/s` is "not stated in the source", `n/a` is "does not apply".

| Tool | ER fields/PK/FK | Sequences | Evidence | Issues overlay | Incremental | Stable layout |
| --- | --- | --- | --- | --- | --- | --- |
| **archmap** | yes, from ORM models, migrations, DDL and read-only introspection | yes, played on the graph | file and lines on every node and edge | yes, opt-in and kept apart from the clean map | yes, from git diffs, with a staleness hook | previous positions kept, nodes can be pinned |
| [Archify](https://github.com/tt-a1i/archify) | yes (by hand) | yes | pinned commit, on request | no | chat edits, `compare` | agent-chosen |
| [Understand-Anything](https://github.com/Egonex-AI/Understand-Anything) | no | guided tours | partial | diff overlay | yes (fingerprints, post-commit hook) | n/s |
| [graphify](https://github.com/Graphify-Labs/graphify) | reads SQL, no ER | no | file + line | no | `--update`, hooks | no (force layout) |
| code-modernization `/modernize-map` | no | flow walkthrough | file per node | 3–7 observations | no | n/s |
| [arch-lens](https://github.com/cognitive-fab/arch-lens) | no | yes | paths verified against a pinned commit | rules only | `check`/`review --base` | deterministic lanes |
| [draw-c4-skill](https://github.com/ShibaInu0817/draw-c4-skill) | no | flow player | instructed | no | manual | keep coords, park new nodes |
| [codemap-skill](https://github.com/Asixa/codemap-skill) | no | no | findings file:line | health score per module, colour mode | `check` + `update` | n/s |
| [knossos](https://github.com/AraneaDev/knossos) | no | routes | file:line + confidence on every relation | issues tab | watcher | n/s |
| [diagram-codebase](https://github.com/ompug/diagram-codebase) | ERD | sequence | file, line range, symbol on every node and edge | no | `--update` | hash-keyed |
| [DB Schema Spy](https://github.com/petrovicistefan/claude-code-plugins/tree/main/db-schema-spy) | yes, from Prisma/Drizzle/TypeORM/Django/Rails + read-only DB | n/a | no | schema smells as a list | no | n/a |
| [dobrinov/schema](https://github.com/dobrinov/schema) | yes (dumps/DDL only) | n/a | n/a | n/a | ref diff | several layouts |
| [oh-my-mermaid](https://github.com/oh-my-mermaid/oh-my-mermaid) | n/s | on one of three repositories | paths in element descriptions | no | n/s | n/s |
| [cc-codemaps](https://github.com/STRML/cc-codemaps) | tables and fields, as text | numbered steps, as text | file or folder per component | no | n/s | no diagram |

## What it adds

### Commands

Each row is the `description` and `argument-hint` of the command's file in `commands/`.

| Command | Arguments | What it does |
| --- | --- | --- |
| `/archmap:build` | `[--issues] [--profile max\|balanced\|economy] [--db dsn] [--scope path] [--repo-url url] [--publish]` | Build the evidence-backed architecture map of this repository - model, layout and a self-contained offline HTML viewer in docs/architecture/. |
| `/archmap:check` | none | Check whether the architecture map is behind HEAD. Script only, no analysis and no model run; exit 0 when fresh, 1 when stale. |
| `/archmap:export` | `mermaid\|plantuml\|svg\|png\|md [--view v]` | Export the architecture model as Mermaid, PlantUML, SVG, PNG or Markdown files, with no analysis and no model run. Exports are clean, with no issues. |
| `/archmap:issues` | `[--import-audit] [--profile max\|balanced\|economy]` | Review the architecture map for architecture-level issues, optionally importing open audit findings; the overlay is written outside the repository. |
| `/archmap:render` | `[--internal\|--shared]` | Re-render the architecture map HTML from the existing model, with no analysis and no model run. Default is the clean build in docs/architecture/. |
| `/archmap:update` | `[--issues] [--profile max\|balanced\|economy] [--since sha]` | Refresh the architecture map after code changes - re-analyses only the areas git says changed, keeps locked nodes, notes and pinned positions. |

`build`, `update` and `issues` run agents; `check`, `export` and `render` run scripts and start no agent. The profile
sets the models of the agents: `balanced` (the default) runs the explorers and the synthesizer on Sonnet and the issues
reviewer on Opus; `max` runs all of them on Opus; `economy` runs the explorers on Haiku and the other two on Sonnet.

### Agents, skill and hook

- **Three agents**: `archmap-explorer` maps one area of the code, several in parallel; `archmap-synthesizer` writes the
  sequences and the views; `archmap-reviewer` looks for architecture-level issues, only when you ask for them.
- **One skill**, `architecture-map`: the build and update procedure. Claude can also start it when you ask for an
  architecture map in your own words.
- **One SessionStart hook**, `scripts/staleness.mjs`: it compares the map's commit with `HEAD`, prints one line when the
  map is behind and nothing otherwise. It never starts a build.
- No MCP server and no background process.

**Always-on token cost:** about 970 tokens in every session, for the names and descriptions of the skill, the commands
and the agents. That is the estimate `claude plugin details archmap` printed for plugin version 1.4.0 with Claude
Code 2.1.352; the [evals README](skills/architecture-map/evals/README.md#always-on-token-cost) records it per
component. The hook adds only its one line, and only when the map is behind.

## Cost

List prices of headless runs on the balanced profile, each figure from a tracked cost profile:

| Run | With the skill | Same prompt, no skill | Orchestrator turns |
| --- | --- | --- | --- |
| Build: evals 1, 4 and 5 | 1.16 to 1.65 USD | 1.55 to 2.96 USD | 11 to 13 |
| Build with `--issues`: eval 2, three runs | 2.40 to 2.61 USD | 2.29 USD | 12 to 14 |
| Update of this repository's map: three runs | 0.80 to 1.16 USD | - | 7 to 11 |

The no-skill runs are a rough reference, not a like-for-like one: they produce a different output. One of the three
update runs (1.16 USD) left 18 of its 47 nodes without an edge and was not committed; the caveat is in
[the evals README](skills/architecture-map/evals/README.md#what-a-build-costs). The `max` profile
costs more: the committed map of this repository took 4.49 USD. Every run, with its caveats, its evidence file and how
it was measured, is in [the evals README](skills/architecture-map/evals/README.md#what-a-build-costs).

The 1.0.0 build was also run once on the same three repositories beside three other mapping plugins for Claude Code:
[the benchmark report](skills/architecture-map/evals/BENCHMARK.md) has the cost, duration, turns and scores.

## Privacy

**What stays on your machine.** The scripts read your files and git, and make no network request: the prescan, merge,
validation, layout, render, export and the SessionStart hook all run locally in Node. There is no telemetry. The map is
written to `docs/architecture/`, and the issues overlay to `<home>/.claude/archmap/<repo-slug>/`, outside the
repository. SQLite and DuckDB files found in the repository are opened locally and read-only, for their schema and never
their rows. `archmap.html` loads nothing from the network; its evidence links open your code host when you click one.

**What is sent to the model.** `/archmap:build`, `/archmap:update` and `/archmap:issues` run agents, and agents send
code to the model: the source, configuration and schema excerpts they read go to the model provider your Claude Code
uses, as in any Claude Code session. archmap does not redact what an agent reads. To keep files out, narrow the build
with `--scope` or deny them in your Claude Code permission settings.

**What `--db` connects to.** Only the database named by the DSN you pass, with a client you already have. It reads
`information_schema` (tables, columns, keys) and never rows, and the skill tells Claude not to print or store the DSN.
The DSN is part of the command you type, so the model sees it, and it also sees the table and column names that come
back: use read-only credentials. Without `--db`, no remote database is contacted.

**What `--publish` uploads.** The rendered HTML map, as a Claude artifact in your account, and only when the session has
the Artifact tool. The page holds component, table and field names, descriptions, flows and the list of file paths, not
the contents of your files. It is the clean map without issues, unless you ask for the issues build, which is then the
shared version. Without `--publish`, nothing is uploaded.

## Requirements

- Claude Code, and Node.js 18 or later. There are no npm dependencies and no install step.
- Optional: the `sqlite3` or `duckdb` command line tool to read the schema of a database file, and a headless Chromium
  for PNG export.

### The vendored ELK bundle

`assets/viewer/elk.bundled.js` (1.6 MB) is the one third-party file, and it is minified. It is an unmodified copy of
[elkjs](https://github.com/kieler/elkjs) 0.12.0, the Eclipse Layout Kernel, used under EPL-2.0.

- **Why it is vendored:** the layout runs on your machine at build time, so the plugin needs no `npm install`, fetches
  no code, and gives the same layout from the same version everywhere.
- **Why it is minified:** that is the form the elkjs package ships, copied byte for byte, so it can be checked against it.
- **Where it runs:** in Node, from `scripts/layout/elk.mjs`. It is not embedded in `archmap.html`.

[assets/viewer/ELK-NOTICE.md](assets/viewer/ELK-NOTICE.md) has the source package, the SHA-256 and the license notice.
The other large files in this repository are tests, evals, the example map and development records; the commands, agents
and hook do not use them.

## What a build delivers

<details>
<summary>The model, the file index, the viewer, the issues overlay and the map of this repository, in detail</summary>

One model, `docs/architecture/architecture.model.json`, checked against `schema/archmap-model.schema.json`:

- **nodes**: the components (browser apps, services, data stores, external systems, platforms) at C4 levels 1 to 3,
  each with `file:line` evidence. Beyond application code a build also maps four kinds of non-code parts: compose
  services (from Dockerfiles and compose files), pipelines and jobs (GitHub Actions and Azure Pipelines), IaC
  resources (Terraform and Bicep) and dbt models and sources, with their tests and lineage; they carry the same
  evidence, confidence and provenance as every other node;
- **edges**: typed calls, reads, writes and messages between them, each with evidence and a confidence of
  `verified`, `inferred` or `external`, so what was read in code is kept apart from what was inferred;
- **entities**: tables, views, collections and datasets with their fields, keys and per-field provenance
  (`declared` from ORM models, migrations or DDL, `observed` from read-only introspection of a file database,
  `inferred` from queries in code);
- **relations** between entities with cardinality, and **access**: which component creates, reads, updates or
  deletes which entity, the CRUD matrix and the data lineage;
- **sequences**: step-through request and job flows, which a sequence whose participants name graph nodes can also
  play on the architecture graph (Play on graph: previous, next, play and the arrow keys light each message's two
  components and the relation between them and dim the rest);
- **views**: the application graph and the deployment and trust-boundary views.

Beside the model, a build writes a file index, `docs/architecture/architecture.files.json`, checked against
`schema/archmap-files.schema.json`. It is a sidecar, not part of the model: the tracked files of the model's commit
with their sizes and line counts, written by a script from git and never by an agent, so it adds no tokens and no
model-schema change. It is deterministic (the same commit gives the same bytes) and committed with the model. Above
5000 listed rows, folders that no component owns and no evidence cites collapse first, largest first, into summary
rows that record their file, byte and line counts, so a large repository stays bounded and nothing is dropped silently.

The viewer, `docs/architecture/archmap.html`, is one self-contained file that works offline: the application graph
with responsibility zones, the ER diagram, the sequence diagrams, the CRUD matrix and lineage, search and a path
finder, every element linked to its evidence. A figure opens at its true size (100% at most, never stretched), and you
move around it with zoom and pan: Ctrl/Cmd and the wheel, or a pinch, zooms at the cursor; dragging pans; `+` and `-`
step the zoom, `0` is 100% and `1` or `f` fits the whole drawing; the arrow keys move between boxes. A plain wheel
still scrolls the page, and a drawing prints at its natural size. The layout is computed at build time and stored in
`docs/architecture/architecture.layout.json`, so nodes keep their place from one build to the next and can be pinned.

The viewer also carries an **Explorer**: a docked panel left of the graph, open by default (folded to a rail on a
narrow window), with the file index as a folding tree. It has three lenses: Folder (the repository tree), Component
(zone, then component, then its files) and Flow (one group per sequence, with the files its steps cite). Each file
and folder carries a coverage mark: read by an explorer, owned by a component but not read, or not mapped. Picking a
row shows the file or folder in the detail area and highlights the components that own it in the graph; picking a
component offers Show files, which filters the tree to the files it owns. Search finds files as well as components,
and `#file=<path>` in the address opens that row. A map without an index still renders: the tree is then derived from
the model's globs and evidence, and is marked as derived from the model. `/archmap:render` writes the index first for a
map built before the Explorer existed.

The issues overlay is opt-in (`--issues`, or `/archmap:issues` later): a reviewer agent looks for architecture-level
issues anchored to nodes, edges, entities or sequence steps. The overlay and the HTML that shows it are written to
`<home>/.claude/archmap/<repo-slug>/`, outside the repository, so they never enter the committed build; the committed
`archmap.html` carries no issue.

After code changes, `/archmap:update` re-analyses only the areas whose files git says changed and keeps locked nodes,
notes and pinned positions. A SessionStart staleness hook prints one line when the model is behind HEAD (and nothing
otherwise), and `/archmap:check` gives the same answer as an exit code for CI.

This repository carries its own map, built by its own skill (max profile, without `--issues`): it was
built with `/archmap:build` at commit `8b60510`, after the 1.4.0 release; its agents' output was then merged once more,
by script, with the fix of BUG-154-n05, which removed one false entity. Its evidence links to the cited lines on GitHub.
Open [docs/architecture/archmap.html](docs/architecture/archmap.html) for the viewer, beside its model and layout in
`docs/architecture/`. The model has these counts, as its build report lists them; it passed `validate.mjs --repo`. The
figures are those of the committed-map row of the self-build table in
[the evals README](skills/architecture-map/evals/README.md). From that commit on, the SessionStart staleness hook reports
in this repository whenever the map falls behind HEAD, which is the hook working as designed.

| Nodes | Edges | Entities | Sequences | Views |
| --- | --- | --- | --- | --- |
| 114 | 119 | 6 | 7 | 10 |

</details>

## Running without `/plugin install`

<details>
<summary>Drive the pipeline by hand, in a cloud session or a headless container</summary>

Where `/plugin install` is unavailable (a cloud claude.ai/code session, a headless container), clone the plugin and
drive the pipeline yourself from the repository you want mapped. The orchestrating session does what `/archmap:build`
does, with the same scripts:

```
git clone <url of this repository> <clone>
node <clone>/scripts/pipeline.mjs plan . [--scope <path>] [--profile max|balanced|economy] [--issues]
```

`plan` prints one explorer brief per area (`<work>/briefs/<area>.md`) and the work directory. Dispatch each brief as a
general-purpose agent, all in one message, telling it to follow `<clone>/agents/archmap-explorer.md` and to read its
brief. Then, copying each agent's tokens and duration off its completion line, and the count on its `tool calls:` reply
line after a `#`:

```
node <clone>/scripts/pipeline.mjs finish --work <work> --usage <area>=<tokens>@<duration>#<tool calls> ...
```

`finish` merges and validates the fragments and prints the synthesizer brief. Dispatch it alone as one general-purpose
agent told to follow `<clone>/agents/archmap-synthesizer.md`, then:

```
node <clone>/scripts/pipeline.mjs render --work <work> --usage synthesizer=<tokens>@<duration>
```

`render` writes the model, the layout and the HTML to `docs/architecture/`. To refresh an existing map, run `plan` with
`--update [--since <sha>]` and continue the same way; when it lists no brief, go straight to `render`. The steps and
their exit codes are described at the top of `scripts/pipeline.mjs` and in the skill's build and update flows.

</details>

For local development, from a clone of this repository:

```
/plugin marketplace add <path to your clone>
/plugin install archmap@archmap-dev
```

## Status and roadmap

Released: version 1.4.0. Beyond the 1.0.0 application map, 1.1 adds compose services, pipelines and jobs, IaC resources
and dbt models and sources, with the flow player, and 1.4 adds the Explorer; see the [CHANGELOG](CHANGELOG.md).
All six commands are covered by the test suite, and the build, update and issues flows by five evals on three private
repositories plus builds of this repository. What comes next is in the [roadmap](docs/roadmap.md).

## License

[MIT](LICENSE). The vendored elkjs is EPL-2.0; its [notice](assets/viewer/ELK-NOTICE.md) ships next to it.
