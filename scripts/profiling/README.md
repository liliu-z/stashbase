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

`profile:compare` shows each metric's median across runs and its min–max
range, per `case` when a scenario records several. It marks a metric
`unstable` when the coefficient of variation across runs is above 10%. With
two labels it adds a verdict for timings and memory (metrics ending in `Ms` or
`Mb`): **regression** when the second label's median is more than 20% worse
and the two ranges do not overlap, **improvement** the other way round, and
otherwise **no measurable change**. An unstable metric, or one with fewer than
two runs per label, gets no verdict: re-run it on a quiet machine rather than
compare it. The last line lists the regressions.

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

For the first-scan measurement, run these commands in the baseline and fixed
checkouts respectively:

```sh
node --import tsx --import ./server/__tests__/isolated-home.ts scripts/profiling/project-sync.mjs --label before --runs 0
pnpm profile:project-sync --label after --runs 0
```

The scenario uses the real loopback `/api/sync` route in an isolated profile.
Since the index daemon was removed (2026-12-10) a sync is Node discovery only,
so no Python process starts. Runs from before that change measured MFS
publication too; compare them only as a before/after pair.
The default fixture has 1,200 files with equal numbers of Markdown, TXT, HTML,
PDF, DOCX, and PNG sources. PDF, DOCX, and PNG have precomputed AppData text,
so the timings cover reconcile rather than conversion.

With `--runs 0`, keyword search (`/api/keyword-search`, one query per section)
verifies every fixture source under its original path. The
`cold-keyword-verification` record includes the number of searchable sources and
elapsed time for the initial sync plus all verification queries.

Omit `--runs 0` in both commands to measure one `first-scan` pass followed by
two rounds with a single request and four concurrent requests. Each warm case
edits one Markdown file. `--files`, `--runs`, and `--requests` override the
workload. Compare rows with the same `case` in
`profiling.nosync/project-sync/results.jsonl`.
Rows report first and last response latency, the actual reconcile count
(counted from scans of the project root) and the folder's source count.

On Windows 11 (Ryzen 5 5600H, 8 GB) with the default fixture, the first scan
took 741 ms, a four-request burst ran one reconcile, and keyword search found
all 1,200 sources.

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
keyword search, prepared reads, host responsiveness and memory over 50
open-licence research papers. It is the baseline for the MFS removal series:
run it before and after each change to preparation or keyword search and
compare both the timings and the results.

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
   - generated Markdown notes: 300 in the default `ordinary` variant, 10,000
     with `--variant large`, which measures the cost of scanning many
     direct-text files.
2. **Preparation**, once per invocation: starts the host, opens the project and
   waits until every PDF and the Word document is prepared or has failed,
   through the real scheduler and extractor. As soon as the first paper is
   prepared, it runs the query set once, **during preparation**, and records
   each query's time and file count, or its error, and whether preparation was
   still running when the queries ended. A failed search there is recorded and
   reported, but does not stop the run.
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
   as run 1. A query the host answers with an error is kept in the snapshot
   with that error and fails the known answers, but the run goes on and
   records everything else; its repeat search is skipped.
5. Records **responsiveness** and **memory**. A probe loaded into the host
   (`host-probe.mjs`, no product code) measures the event-loop delay (p50, p99,
   maximum) and utilisation of each phase: preparation, opening the prepared
   project, first search, repeat search, reads and freshness. Delays include
   the 10 ms sampling interval, so an idle loop reads about 10 ms, or about
   15.6 ms on Windows, whose timers tick every 15.6 ms; a 200 ms stall reads
   about 215 ms. Memory of the host and its child processes, with Python
   processes (extractors; the MFS daemon too in runs before 2026-12-10)
   counted separately, is taken
   after startup, after preparation, with the prepared project open and idle,
   and after the searches, together with the host's peak.

The command exits with an error when a source fails to prepare, a known answer
is wrong, or runs disagree.

**Output**

`profiling.nosync/pdf-search/results.jsonl` holds one `preparation` record
(host startup, time to the first prepared paper and to all prepared sources,
failed and empty counts, the search during preparation, its event-loop delay,
memory) and one `search` record per run (first, median and p95 time per query;
read median and p95; freshness; event-loop delay per phase; memory). Each
record includes the environment timings depend on: CPU, memory, Node and
Python versions, AC power, and on Windows whether Defender real-time
protection is on. Compare timings only between runs on the same machine and
environment. The `large` variant writes to `profiling.nosync/pdf-search-large/`
instead, so the two sizes are never compared with each other; pass
`--variant large` to `--diff` as well.

- Timings: `pnpm profile:compare pdf-search --labels before,after`
  (`pdf-search-large` for the large variant). Preparation runs once per
  command, so a verdict on preparation metrics needs at least two commands
  per label.
- Results: `pnpm profile:pdf-search --diff before,after` lists every missing or
  extra file, changed match (page, line, highlight ranges), changed count or
  truncation, and changed prepared text.

A snapshot difference is not automatically a regression, but the change that
introduces it must explain it. A known-answer failure is always a defect.

**Reference ranges** (Windows 11, Ryzen 5 5600H, 8 GB, on AC power, Defender
on, `4260bee4` with MFS. Each variant ran twice: once with five search runs
and once with one, so two preparations and six search runs per variant. Both
commands of a variant produced identical snapshots, and the ordinary
snapshots match the earlier `b889ef7f` baseline.)

| Metric | Ordinary (300 notes) | Large (10,000 notes) |
|---|---|---|
| Host startup | 3.3–9.2 s | 3.3–19.5 s |
| Preparation of 54 sources, first paper / all | 52–60 s / 1,003–1,008 s, 0 failed | 58–61 s / 1,130–1,233 s, 0 failed |
| Search during preparation (first paper prepared), per query | 0.03–2.5 s, 0 errors | 11 of 14 queries fail with `WaitTimeout` after 35 s; `the`, `network` and the type filter answer in 6.1–7.6 s |
| Project open (folder open until preparation is idle) | 9.8–10.6 s | 132–137 s |
| Search that stops at the 500-match limit early (`the`, `network`), median | 220–371 ms | 244–431 ms |
| Search that reaches the limit late (`Theorem`), median | 2.98–3.02 s | fails with `WaitTimeout` after 35 s |
| Search that reads every file (rare word, phrase, no match, fixtures), median | 4.11–4.35 s | fails with `WaitTimeout` after 35 s |
| Type-filtered search, median | 2.99–3.02 s | 3.16–3.19 s |
| Prepared read, median | 5.0–5.6 ms | 5.3–7.6 ms |
| Freshness, note saved through the editor | 4.2–4.5 s (about one full search) | not found |
| Freshness, note written straight to disk | not found within 30 s | not found |
| Event-loop delay, worst p99 / worst max in any phase | 22.2 ms / 68 ms | 23.3 ms / 72 ms, plus one 237 ms pause in one run's first search |
| Event-loop utilization | under 0.1; 0.34–0.39 during reads | under 0.1; 0.32–0.43 during reads |
| Memory before the project opens | one host process, no Python | one host process, no Python |
| Memory after open, idle (host + Python) | 438–444 MB (224–227 + 206–210) | 450–456 MB (175–182 + 264–268) |

Event-loop delays include the timer interval: an idle loop reads about 15.6 ms
on Windows. In the large project, every search except `the`, `network` and the
type filter fails, so those known answers fail too: this is the current
behavior the baseline records, not a scenario error.

The image-only fixtures are queued before the papers, so the first paper waits
for their OCR. These ranges were measured before rich extraction worked in
folders whose path contains a space, as this machine's does: most page batches
logged "pymupdf4llm rich extraction unavailable" and used the text and OCR
fallback, so preparation time and results reflect that path.

**Options**

- `--keep` keeps the prepared project, profile and `host.log` under
  `profiling.nosync/pdf-search/work/` (`pdf-search-large/work/` for the large
  variant).
- `--reuse` skips preparation and searches the project a `--keep` run
  prepared. A run whose preparation did not finish, or that built a different
  set of sources or note count, is not reused. Preparation takes most of a run (about 16
  minutes on a 6-core Windows laptop), so use it when only search or reads
  changed. It writes no `preparation` record.
- `--variant ordinary|large` (default `ordinary`); `--notes` overrides the
  variant's note count (at least 1: the freshness check edits the first note).
- `--port` (default 8191).

## Scenario: office formats

`pnpm profile:office --prepare` generates a deterministic European office-format
project at `profiling.nosync/office-corpus/project/` (`office-fixtures.mjs` and
`office-corpus.mjs`). Pass `--corpus <dir>` to copy additional private samples
into `99-custom/` without committing them.

The starter corpus covers six numbered folders:

- `01-documents/`: rich `.docx` (EU diacritics, table, tracked changes, header
  and footnote), LibreOffice `.odt`, `.rtf`, and legacy OLE2 `.doc`.
- `02-spreadsheets-csv/`: `.xlsx` (formulas, currency, hidden sheet),
  LibreOffice `.ods`, legacy BIFF8 `.xls`, UTF-8 semicolon `.csv`,
  Windows-1252 semicolon `.csv`, UTF-16LE `.tsv`, and a 2,500-row `.csv`.
- `03-presentations/`: `.pptx` (slides, table, speaker notes) and LibreOffice
  `.odp`.
- `04-pdf-and-ocr/`: multilingual born-digital `.pdf`, a two-page German/French
  image-only scanned `.pdf`, and a German/French receipt `.png` (uses PyMuPDF
  when `pnpm setup:python-extract` is installed, with a minimal fallback
  otherwise).
- `05-text-email-web/`: `.eml` archive, Windows-1252 and UTF-16LE `.txt`,
  Windows-1252 `.html`, and `.json`.
- `06-edge-and-broken/`: empty `.docx`, corrupted `.xlsx` and `.pdf`, encrypted
  `.ods`, oversized 501k-cell `.xlsx`, and Office/LibreOffice lock files.

**Workflow**

- Generate the project locally: `pnpm profile:office --prepare`.
- Inspect visually in an isolated Electron window (real projects and settings
  stay untouched): `env -u ELECTRON_RUN_AS_NODE pnpm profile:office --open`
  (or open `profiling.nosync/office-corpus/project/` directly in `pnpm dev`).
- Run the headless baseline (listing, preparation, UI preview routes, Agent
  `read_file`, keyword search, timings, and memory):
  `pnpm profile:office --label before`.
- Compare snapshots before and after format changes:
  `pnpm profile:office --diff before,after` and
  `pnpm profile:compare office-corpus --labels before,after`.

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
Apple Silicon uses Metal for the direct native check. Add `--cpu` locally to
exercise both checks on CPU when the session has no Metal device. This leaves
the default CI backend unchanged. The continuous scenario reports worker RSS
as `null` if the OS restricts process sampling. Transcript, rollover and spool
assertions still run. The packaged smoke separately transcribes the recording
using the shipped libraries. Microphone permission and capture need a human check.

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
   nested ones; name timings `…Ms` and memory `…Mb` so they get a verdict.
5. Stop the app in a `finally` block.

Then add a `profile:<scenario>` script to `package.json` and a section here
covering what the scenario measures, when to use it, and reference ranges.
For host work, start the host with `hostProbeArguments` and an `'ipc'` stdio
entry, then call `readHostProbe` from the harness: it returns the event-loop
delay and utilisation since the previous call, and the host's memory.
`processTreeMemory` adds the memory of the host's child processes, such as the
Python extractors. `pdf-search.mjs` shows both. CPU profiles of the
host need `--cpu-prof`, which the harness does not add yet.
