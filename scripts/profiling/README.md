# Profiling

These scripts measure isolated StashBase runtimes so you can compare two
versions of the code. Renderer scenarios drive a window through the Chrome
DevTools Protocol, either the development renderer or the production build
(`budgets`); host scenarios use the native runtime directly. Each scenario measures one user task. Run a scenario
before and after a change, then compare the two labels.

Results and CPU profiles go to `profiling.nosync/<scenario>/`, which Git ignores.

## First-send feedback

`pnpm profile:first-send --label before --runs 2` measures Send-to-own-message
paint in the mounted development Chat workspace. The isolated fixture uses a
ready catalog and controlled session ports with immediate and one-second startup;
it never starts a native Agent or calls a model. Each run records `ownMessageMs`
and `wireMs` under `cases.0` and `cases.1000`, verifies a single wire send, and
saves one screenshot of the delayed-startup case per label. The delayed case
should show a pending bubble before the wire send; actual provider startup,
production-build timings and first reply latency are outside this scenario.
Compare with `pnpm profile:compare first-send --labels before,after`.

## Workflow

1. Run the scenario on the current code:
   `pnpm profile:editing --label after`.
2. Get the baseline: `git stash`, run with `--label before`, then
   `git stash pop`. Check `git stash list` first, so you pop your own stash.
   Each run restarts the host, so server changes are included.
3. Compare: `pnpm profile:compare editing --labels before,after`.
4. To find where the time goes, add `--cpu-profile`. It prints the busiest
   functions and their heaviest caller chains, and saves a `.cpuprofile` file
   that opens in Chrome DevTools (Performance → Load profile). Summarize the file
   again with `node scripts/profiling/cpu-profile.mjs <file> --callers <function>`.
   CPU profiling slows the renderer, so compare profiled runs only with other
   profiled runs.

Run at least two runs per label (`--runs`, default 2) and report ranges. Most
scenarios use React's development build, so their absolute times are inflated:
compare ratios between labels. Only `budgets` measures the production build
against fixed limits.

To profile an older commit, use a worktree. It needs `node_modules`,
`renderer/node_modules` and `python/.venv.nosync`, so symlink them from the
main checkout. Copy `scripts/profiling/` in if it is missing at that commit.
pnpm rejects symlinked dependencies, so start Vite yourself with
`pnpm --config.verify-deps-before-run=false dev:web`. The harness reuses a Vite
that is already running on :5173. That also means a Vite left running from
another checkout serves the wrong renderer, so stop it first.

## Large mixed-project sync

Set up the workspace dependencies and Python runtime in each checkout. Use the
same version of `scripts/profiling/project-sync.mjs` for both runs. Copy it from
the fixed checkout into any baseline with an older scenario, even when that
baseline already has a `profile:project-sync` command.

For the empty-index measurement, run these commands in the baseline and fixed
checkouts respectively:

```sh
node --import tsx --import ./server/__tests__/isolated-home.ts scripts/profiling/project-sync.mjs --label before --runs 0
pnpm profile:project-sync --label after --runs 0
```

The scenario uses the real loopback `/api/sync` route and the live Python daemon in
an isolated profile. It loads the daemon source from the checkout even if a
local frozen build is present.
The default fixture has 1,200 files with equal numbers of Markdown, TXT, HTML,
PDF, DOCX, and PNG sources. PDF, DOCX, and PNG have precomputed AppData text,
so the timings cover reconcile rather than conversion. Keyword indexing runs
locally without an embedding key.

With `--runs 0`, keyword search verifies every fixture source under its original
path. The `cold-keyword-verification` record includes the number of searchable
sources and elapsed time for the initial sync plus all verification queries.

Omit `--runs 0` in both commands to measure one empty-index pass followed by
two rounds with a single request and four concurrent requests. Each warm case
edits one Markdown file. `--files`, `--runs`, and `--requests` override the
workload. Compare rows with the same `case` in
`profiling.nosync/project-sync/results.jsonl`.
Burst rows report first and last response latency, the actual reconcile count,
and each caller's number of changes. Phase timings sum bind, source inventory,
index inventory, and projection calls across the scans. The first single
request immediately follows the initial index build and can still pay for
background index work, so compare bursts separately from that measurement.

## Link planning for a project move

Run `node --import tsx --import ./server/__tests__/isolated-home.ts scripts/profiling/project-move.mjs --label before`
and repeat with `--label after`. The planner reads 2,400 Markdown and HTML files
and verifies every affected link. Each run reports `planningMs` in
`profiling.nosync/project-move/results.jsonl`. Use the same `--files` and
`--runs` in both checkouts. Publication and indexing are outside this measurement.

## What the harness guarantees

`harness.mjs` sets up the following:

- **Isolation.** The host and Electron get a private `HOME`, `XDG_DATA_HOME`,
  `XDG_CONFIG_HOME` and Electron user-data directory. The real project
  registry, settings, session and index are never touched. Telemetry is off.
- **Renderer.** `renderer: "dev"` (the default) serves the renderer from
  Vite. `renderer: "build"` loads the production bundle in `dist/renderer`
  over `app://renderer`, as a packaged app does; `buildRenderer()` builds it.
- **Host ownership.** By default the harness starts the host before Electron.
  `ownHost: true` lets Electron start it, as a normal launch does, so a
  measurement from launch includes host startup.
- **Ports.** The host runs on :8190 and DevTools on :9333, so a normal
  `pnpm dev` on :8090 can keep running. If either port is busy, the harness
  stops with an error. Vite on :5173 is shared.
- **Startup.**
  - The host runs with the same Node as the script, not a version-manager shim.
  - `ELECTRON_RUN_AS_NODE` is removed.
  - The Electron boundary is rebuilt before launch.
- **Focus.** The window keeps page focus through `Page.bringToFront` and focus
  emulation. Without it, a window on a hidden workspace receives no synthesized
  keystrokes.
- **Project open.** `openProject` opens the project through `/api/projects/open`
  and reloads the window. Without the reload, the window stays on Welcome.
- **Relaunch.** `fresh: false` keeps the profile from an earlier launch, so
  the window restores its last project. `rootPids` lists the app's process
  group leaders (never Vite) for process-tree memory.
- **Teardown.** Every child runs in its own process group and is stopped when
  the scenario ends, including when it fails. Logs stay in
  `profiling.nosync/<scenario>/logs/`.

Fixtures are generated fresh for every invocation (`fixtures.mjs`). They live
outside hidden directories and outside `/tmp`, because projects inside hidden
directories index no files and the Recent list hides `/tmp` projects.

## Scenario: budgets

`pnpm profile:budgets --label after --runs 3` measures the performance budgets
against the production renderer. Run it before and after any change aimed at
speed or memory. It builds `dist/renderer` first and prints each budget with
its range and whether the worst run is within the limit. `--skip-build` reuses
the current build and records the revision the runner last built it from, or
`unknown` for a bundle built another way. The limits are the `BUDGETS` table
at the top of `budgets.mjs`. They are informational: nothing gates on them
until the thresholds are agreed.

The runner supports Linux and macOS. Windows is unsupported: process-tree
memory reads `ps`, and child processes are stopped by process group.

**Setup**

- The project has 1,000 notes in 20 folders, `big.md` (124 KB, about 2,300
  editor paragraphs) and `small.md` (3 lines).
- A priming launch opens and indexes the project and saves that profile.
  Each run restores the documents and that profile, then launches Electron,
  which starts its own host and reopens the project with no documents open.
  Every fixture file keeps one fixed modification time, so the restored
  project matches the primed index and no resync overlaps the measurements.
- The host's `server.log` stays in the isolated profile, under
  `profile/data/stashbase/logs/`, as for every launch with
  `STASHBASE_LOCAL_DATA_ROOT` set. Each run restores the profile first, so
  only the last run's log is kept.

| Budget | Measured as |
|---|---|
| Cold start | Electron launch → the restored project's tree shows its files. Includes host startup. |
| Startup JS | Minified size of every script parsed at that moment. |
| Folder expand | Click on a collapsed folder → its first child row on screen, before any document opens. |
| Open small / 120 KB file | Tree click → the editor shows the file's marker sentence. |
| Switch tab | Tab click → the other kept document is visible again. |
| Idle long tasks | Long tasks during 10 s with `big.md` in front. |
| Idle memory | PSS summed over the whole process tree after the idle period (RSS outside Linux), grouped into Electron, host, Python and agents. |
| Typing p99 | 150 keys at 60 ms in `big.md` and then the chat box; `beforeinput` → next frame → next task. |

Timed actions report `visibleMs`, when the result is first on screen, and
`settledMs`, which also runs to the end of any long task starting within the
following 2 s. The budget uses `settledMs`, because a freeze right after the
first paint is part of the action.

**Limits of the measurement**

- The profile is signed out, so the StashBase Agent never starts or pre-warms
  OpenCode, and agent memory is not counted. Agent process startup is covered
  by the Default session scenario.
- The host runs from source through `tsx`, so cold start includes TypeScript
  loading that a packaged app does not do.

**Reference ranges** (Linux x64, `ef80f7bd`, 2 runs)

| Budget | Limit | Measured |
|---|---|---|
| Open small file | 50 ms | 496–509 ms |
| Open 120 KB file | 200 ms | 2,485–2,705 ms |
| Switch to small / 120 KB tab | 50 ms | 510–526 / 545–551 ms |
| Folder expand | 16 ms | 74–91 ms |
| Idle long tasks, 10 s | 0 | 0–1 |
| Typing p99, editor / chat | 16 ms | 29–35 / 22–24 ms |
| Cold start | 1,000 ms | 2,477–2,585 ms |
| Idle memory (PSS) | 600 MB | 955–959 MB (Electron 489, host 293, Python 177) |
| Startup JS | 350 KB | 2,317 KB |

## Scenario: editing

`editing.mjs` measures typing in a long Markdown document. Use it for changes
to the Markdown editor, document runtime, saving, file tree, outline or
workspace session.

**Setup**

- The project has 300 short notes plus `big.md`, which is 124 KB and 2,305
  editor paragraphs of headings, prose with inline marks, and `-` lists.
- Before measuring, the scenario waits for the first keyword index of the
  project to finish.
- Each run restores `big.md`, reloads the window, opens the document from the
  tree, and puts the caret in the middle paragraph.
- It then types 61 characters at 80 ms intervals (about 12 per second) and
  waits 10 seconds for the held edit, autosave and refreshes.

| Metric | Meaning |
|---|---|
| `latencyMs.p50`, `p90`, `max` | `beforeinput` → next animation frame → next task: roughly when the frame showing the character is committed. |
| `longTasks.count`, `totalMs` | Main-thread tasks over 50 ms. `startAndDurationMs` places each one relative to the start of typing. |
| `treeReloads` | `GET /api/files` requests: full project-tree reloads. |
| `saves` | `PUT` or `POST` to `/api/files/*`. |
| `sessionFileEvents` | Filesystem events on `workspace-session.json` (several per write). |
| `savedFileChangedLines` | `git diff --numstat` of the saved file against the original. Typing changes one line; anything more means the save rewrote unedited Markdown. |
| `indexSettled` | Whether the first index finished. If false, saves were not followed by indexing as they are in normal use. |

**Reference ranges** (Linux, development build, 2 runs each)

| | Before PR #222 (`34a55dce`) | After (`1bb6b57f`) |
|---|---|---|
| Latency p50 | 194–274 ms | 22–24 ms |
| Latency p90 | 290–1,388 ms | 30–33 ms |
| Long tasks | 71–84 (19–46 s) | 4–5 (0.5–0.7 s) |
| Tree reloads | 3–6 | 0 |
| Saves | 6–15 | 1 |
| Saved-file diff | +2,882 −1,729 | +1 −1 |

## Scenario: Default session startup

`pnpm profile:default-session --label after --runs 3` measures the real pinned
OpenCode process, MCP readiness, and native chat creation. Use `--checkout
/path/to/baseline` to measure another checkout with its own runtime code and
available dependencies/build output. Compare with
`pnpm profile:compare default-session --labels before,after`.

The headless scenario isolates Settings and app data, supplies local catalog
fixtures, and makes no external model requests. Each pair starts cold, ends a
turn, waits five seconds to represent reading the answer, then starts another
chat. The idle interval is excluded from startup latency. Renderer development
build overhead does not apply to this scenario.

| Metric | Before (`73aaa4c1`) | After (2.16 Crew changes) |
|---|---|---|
| `coldMs` | 1,160–1,406 ms | 1,123–1,508 ms |
| `nextChatMs` | 1,115–2,792 ms | 14–16 ms |

Reference ranges are three runs per label on the same macOS arm64 machine.
The baseline worktree had unchanged source and untracked dependency/build
symlinks, hence its raw revision label includes `+dirty`. These measurements
exclude real catalog network latency, model generation, and UI rendering.
An expired or incompatible spare still requires cold startup.

## Scenario: PDF raster memory

`pnpm profile:pdf-memory --label after --runs 2` opens a generated twelve-page
vector PDF in isolated Electron, emulates DPR 2, zooms to 300%, then scrolls to
page ten. Use it for PDF raster allocation and disposal changes. The script
retains the first detached canvas long enough to measure explicit release
without depending on garbage collection. No user document is read.

Reference ranges on macOS arm64, two runs per label, baseline `24026773`:

| Metric | Before | After raster cap and disposal |
|---|---|---|
| First-page backing bytes | 69,797,376–69,797,376 | 16,768,800–16,768,800 |
| Detached first-page backing bytes | 69,797,376–69,797,376 | 0–0 |
| CSS page dimensions | 1836 × 2376 px | 1836 × 2376 px |

This measures canvas dimensions × four bytes, not total renderer/GPU RSS or PDF
image-decoder allocations. It does not reproduce the reported low-memory Windows
OOM/GPU crash, establish a driver fault, or measure arbitrary complex documents.

## Scenario: project availability

`pnpm profile:project-availability --label after --runs 2` measures
healthy registered-project lookup and scheduled-task enumeration while another
project's storage is slow. The headless scenario requires the isolated-home
preload, creates disposable project files, and makes no provider requests.

On macOS arm64 (2026-11-03), two baseline runs left the healthy lookup pending
through a 400 ms hold on the unrelated directory; after isolation it returned
in 0.3–6.7 ms while that hold remained. With a three-second delay injected into
each slow-directory stat, list latency fell from 12,047–12,306 ms to
2,001–2,002 ms. The healthy task returned alongside a problem for the slow
project. These are controlled coupling/deadline measurements, not real disk
benchmarks or proof of the reported Windows timeout's cause. The schedule
regressions separately cover stored switches and synchronous path comparisons.

## Scenario: PDF search

`pnpm profile:pdf-search --label before --download` measures PDF preparation,
keyword search and prepared reads over 50 open-licence research papers. It is
the baseline for the MFS removal series: run it before and after each change
to preparation or keyword search and compare both the timings and the results.

The scenario starts the real host headless (no Electron), so it also runs on
Windows. Settings, app data and the project registry are isolated; no
provider, account or embedding key is involved. It needs the PDF extractor's
dependencies, including OCR: run `pnpm setup:python-extract` once. Without
them, papers whose pages need OCR fail to prepare and the run fails.

**Corpus**

- `pdf-papers.json` lists 50 arXiv papers pinned to exact versions, all CC BY
  or CC0: computer science, physics, mathematics, biology, economics and
  statistics; 5 to 91 pages; mathematics, tables and accented author names.
- The PDFs (about 118 MB) are not committed. `--download` fetches the missing
  ones into `profiling.nosync/pdf-search/corpus/`, one request every 3.5
  seconds as arXiv asks, retrying `429`/`503` responses. An interrupted
  download resumes. `--corpus <path>` uses an existing copy instead. Every
  file is checked against its pinned SHA-256.

**What it does**

1. Builds a project with one fixed modification time:
   - the 50 papers under `papers/`;
   - under `fixtures/`, three image-only PDFs (the first two pages of three
     papers rendered as images with PyMuPDF, so preparation must use OCR); an
     HTML file whose body text must match while its markup, style and script
     must not; and a Word document whose body text must match;
   - 300 generated Markdown notes (`--notes`).
2. **Preparation**, once per invocation: starts the host, opens the project and
   waits until every PDF and the Word document is prepared or has failed,
   through the real scheduler and extractor. As soon as the first paper is
   prepared, it runs the query set once, **during preparation**, and records
   each query's time and file count and whether preparation was still running
   when the queries ended.
3. **Search and reads**, `--runs` times (default 2), each after a host restart:
   - runs each query in `pdf-search-expected.json` once (first search), then
     `--repeats` times (default 10) for the median and p95;
   - reads the prepared text of 10 papers, the three image-only PDFs and the
     Word document through `/api/project/file`, the route an agent's
     `read_file` uses, and hashes it;
   - measures **freshness**: the time from saving a note through the editor's
     save route, and from writing a new note straight to disk (as another
     editor or an agent's shell would), until keyword search returns it. No
     sync is requested; 30 seconds without a result is recorded as `null`.
     The project is restored afterwards.
   Queries go through `/api/project/keyword-search`, the Search UI's "By
   keyword" route. The type-filtered query uses `/api/project/search` in
   keyword mode, the route of MCP `search_project`.
4. Checks the known answers in `pdf-search-expected.json` and writes the exact
   results to `snapshot-<label>.json`. Every run must return the same results
   as run 1.

The command exits with an error when a source fails to prepare, a known answer
is wrong, or runs disagree.

**Without MFS**

`pnpm profile:pdf-search --label before --without-mfs` checks the MFS removal
plan's PR 1 and PR 2: with MFS unavailable, a newly added PDF can still be
discovered, prepared and read through `read_file`, and keyword search finds it
and an ordinary note. It starts the host with a daemon command that exits at
once, opens a small project, adds one paper, asks for a sync as a window focus
or an agent's reindex would, and waits up to 120 seconds for the paper's
prepared text. Then it searches by keyword for a word in the paper and one in
the note. It writes one `without-mfs` record and exits with an error when the
paper is not readable or either search misses.
Since PR 1 the paper must become readable: discovery and preparation run before
the index is bound, so only the sync's index step fails (`syncError` records
it). Since PR 2 keyword search runs in Node and finds both. Before PR 1 the
paper was never discovered. It takes under a minute when it passes and uses its
own `work-without-mfs/` folder.

**Output**

`profiling.nosync/pdf-search/results.jsonl` holds one `preparation` record
(host startup, time to the first prepared paper and to all prepared sources,
failed and empty counts, the search during preparation) and one `search` record
per run (first, median and p95 time per query; read median and p95; freshness).

- Timings: `pnpm profile:compare pdf-search --labels before,after`.
- Results: `pnpm profile:pdf-search --diff before,after` lists every missing or
  extra file, changed match (page, line, highlight ranges), changed count or
  truncation, and changed prepared text.

A snapshot difference is not automatically a regression, but the change that
introduces it must explain it. A known-answer failure is always a defect.

**Reference ranges** (Windows 11, Ryzen 5 5600H, 8 GB, `b889ef7f` with MFS,
one preparation, two search runs and a `--reuse` run, all with identical
snapshots)

| Metric | Measured |
|---|---|
| Host startup | 3.9–9.5 s |
| Preparation of 54 sources, first paper / all | 67.9 s / 1,220 s, 0 failed |
| Search during preparation (first paper prepared), per query | 0.04–2.8 s; preparation still running |
| Search that stops at the 500-match limit early (`the`, `network`), median | 243–424 ms |
| Search that reaches the limit late (`Theorem`), median | 3.26–3.41 s |
| Search that reads every file (rare word, phrase, no match, fixtures), median | 4.15–4.78 s |
| Type-filtered search, median | 3.10–3.14 s |
| Prepared read, median | 6.2–7.8 ms |
| Freshness, note saved through the editor | 4.5–4.7 s (about one full search) |
| Freshness, note written straight to disk | not found within 30 s |
| `--without-mfs` | fails: the sync returns HTTP 500 "MFS daemon exited" and the new paper is never discovered |

The image-only fixtures are queued before the papers, so the first paper waits
for their OCR. On this machine, most page batches log "pymupdf4llm rich
extraction unavailable" and use the text and OCR fallback, so preparation time
reflects that path.

**Options**

- `--keep` keeps the prepared project, profile and `host.log` under
  `profiling.nosync/pdf-search/work/`.
- `--reuse` skips preparation and searches the project a `--keep` run
  prepared. A run whose preparation did not finish, or that built a different
  set of sources or note count, is not reused. Preparation takes most of a run (about 16
  minutes on a 6-core Windows laptop), so use it when only search or reads
  changed. It writes no `preparation` record.
- `--port` (default 8191), `--notes` (default 300, at least 1: the freshness
  check edits the first note).

## Scenario: local speech

`pnpm test:speech:native --model /absolute/path/to/parakeet-unified-en-0.6b-Q8_0.gguf`
verifies the pinned checksum and transcribes the public-domain JFK sample twice
through native Parakeet buffered streaming in `transcribe-cpp` inside Electron's embedded Node. `--download` explicitly
prepares the approximately 731 MB model in `profiling.nosync/speech-model` instead.
Neither command uses agent credentials or the developer's microphone. Source CI
runs the real-model smoke and a 77-second production-service continuity check
(two rollovers plus the final tail) on both macOS architectures and Windows/Linux
x64, fitting the whole-job budget on slow Intel CPU runners. The upload window
pauses at 60 queued frames, forcing native progress before Stop even for the
shorter fixture; the five-minute final-tail deadline is unchanged.
This does not establish packaged DLL loading, signing, or OS microphone access.

`pnpm profile:speech --model <path> --soak-minutes 60` repeats short native sessions
for at least an hour of equivalent sample audio and reports memory periodically.
It checks session disposal and model reuse, not one continuous hour of microphone
capture or recognition quality across arbitrary speakers. Do not run multiple
model processes alongside memory-heavy builds on a small machine. Memory and
timings from concurrent runs are not comparable performance ranges.

After building the renderer, `env -u ELECTRON_RUN_AS_NODE pnpm profile:speech-ui
--model <path>` exercises the production composer, native permission boundary,
Chromium fixture device, real host spool and worker, and final draft insertion.
The model is seeded into an isolated profile, then verified by the ordinary
model owner. It preserves a typed prefix and asserts that no message was sent.
Screenshots and private logs stay under `profiling.nosync/speech-ui`. The private
test launcher uses a parent-only signal to invoke the actual native close path and
verifies Keep working after a confirmation held longer than five seconds. The
launcher is not packaged. Software-update version metadata is not part of this
capture check. Add `--seconds 70` to check continuous capture beyond the initial
microphone permission window and across native segment boundaries.
If Chromium cannot read the fake audio file under its sandbox, or a Linux
test environment lacks usable namespaces, `--no-sandbox` applies only to this
isolated verification launch. This does not establish production-sandbox microphone
access. The scenario currently uses the POSIX profiling
harness; Windows uses the embedded-Node smoke plus native packaged acceptance.

Local Linux x64/WSL evidence includes a successful real-model smoke and complete
fixture-microphone UI flow. The production worker now uses bounded native buffered streams. `--offline`
runs the older full-attention path for comparison only. Before this integration,
two runs of
the same 11-second CPU fixture under Electron 39.8.8 produced these ranges
(inference excludes model loading):

| Mode | Inference | Peak process RSS |
|---|---|---|
| Streaming reference | 8.63–9.53 s | 1291 MiB |
| Offline batches | 1.90–2.65 s | 1296 MiB |

These observations are not latency or minimum-memory guarantees. The hour of
simulated PCM in the service test uses a controlled engine and separately
establishes bounded spool cleanup; it does not prove native inference speed.
A seventy-second fixture-device UI recording on macOS arm64 completed with the
original draft intact and no send, about 1.17 seconds after Stop. This is one
controlled-device run, not physical-microphone or cross-platform acceptance.

`pnpm profile:speech:continuous --model <path> --minutes 60` sends at least an
hour of the public-domain fixture through one production service and embedded-Node
worker job, with bounded accelerated delivery rather than real-time microphone
capture. It crosses production stream boundaries, checks the exact count of an
expected phrase and the final spoken words, and verifies consumed spool cleanup.
The command reports actual wall time, Stop completion time, peak queued frames,
and sampled native-worker RSS on POSIX. `--cpu` explicitly exercises CPU. It does
not prove physical microphones, arbitrary speech quality, or an hour of real-time
capture. The default two-minute run is a shorter boundary check. On macOS arm64
(2026-11-17), the 3,608-second fixture completed in 209.9 seconds; its full word
sequence matched 328 repetitions, sampled worker RSS stayed within 256.3–287.9
MiB after loading (last sample 277.6 MiB), and the spool peaked at 96 frames.
That hour-long result used the previous 80-frame upload window; the current
harness pauses at 60 frames. Process RSS does not measure GPU allocations.

## Adding a scenario

Write `<scenario>.mjs` beside `editing.mjs`:

1. Generate its fixture in `fixtures.mjs`.
2. Call `launchApp({ workDirectory: profilingDirectory("<scenario>") })`.
3. Drive the window through `app.window` (`evaluate`, `waitFor`, `type`,
   `reload`, `send` for raw CDP).
4. Append one JSON line per run to `results.jsonl`, with `scenario`, `label`,
   `run` and `revision`. `compare.mjs` shows any numeric field, including
   nested ones.
5. Stop the app in a `finally` block.

Then add a `profile:<scenario>` script to `package.json` and a section here
covering what the scenario measures, when to use it, and reference ranges.
Measurements of host or Python daemon work need tooling beyond renderer CDP,
such as `--cpu-prof` on the host, event-loop delay, and process memory. Add
those to the harness when the first scenario needs them.
