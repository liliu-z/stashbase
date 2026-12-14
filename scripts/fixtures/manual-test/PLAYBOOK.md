# StashBase Manual Verification Playbook (P0 / P1 / P2)

Structured around StashBase's core user promise:
**P0** verifies the daily writing loop (~2–3 min), **P1** selects only the tracks affected by the current change (every P1 track can start independently right after reset), and **P2** covers low-frequency or environment-specific checks. Priorities promote dynamically — for example, a cold-start login change promotes clean Onboarding / Sign-In to P0 for that release.

## 1. Choose the Right Environment Reset

Never edit files under `template/` directly. The three commands serve distinct purposes:

| Command | Purpose | App state (logins, Recent projects, models) |
|---|---|---|
| `./scripts/fixtures/manual-test/reset.sh` | Reset fixture files for daily P0 / P1 runs | Preserved (reuses dev logins & registered projects) |
| `pnpm dev:fresh` | Clean factory install experience (Onboarding, cold-start sign-in, speech on-demand) | Wiped (`test/dev-fresh/`; never touches real `$HOME`) |
| `pnpm dev:fresh -- --keep` | Relaunch isolated profile (login reuse, session history, window restore) | Preserved inside `test/dev-fresh/` |

`reset.sh` populates `test/manual-test-run/` (gitignored) and refuses to overwrite any non-empty directory missing its `.stashbase-manual-test-workspace` sentinel.

## 2. Fixture Design (Maple Studio vs. Cedar Labs)

All playbook instructions stay **outside** the project folders so neither search nor Agent context is polluted. Both projects share common filenames (`draft.md`, `sources/metrics.csv`) with distinct company facts so cross-project leaks and same-name confusion surface immediately:

| Ground-Truth Fact | `project-a` (Maple Studio) | `project-b` (Cedar Labs) | `project-a/archive/draft.md` (Stale Q2) |
|---|---:|---:|---:|
| Company | **Maple Studio** | **Cedar Labs** | Maple Studio |
| Active Users | **1,240** | **8,760** | 1,000 |
| QoQ Growth | **24%** | **12%** | 15% |
| Largest Customer | **Aurora** (420 seats) | **Summit** (1,150 seats) | Northwind |

Contents of `test/manual-test-run/` (or `test/dev-fresh/workspace/`):
- `project-a/` — Primary quarterly review workspace (`draft.md`, `references.md`, `notes.html` [UTF-8 BOM + CRLF + inline bold], `sources/report.pdf` [2-page text PDF], `sources/scanned.pdf` [1-page OCR PDF], `sources/interview.docx` [Word doc with table], `sources/data.xlsx` [2 sheets + formula], `sources/metrics.csv`, `assets/chart.png` [OCR chart], `workflows/weekly-review.md`, `archive/draft.md`).
- `project-b/` — Secondary project (`draft.md`, `sources/metrics.csv`, `overview.md`).
- `drop-files/` — External drag-and-drop & conflict pack (`external-brief.md`, `external-report.pdf`, `external-chart.png`, same-name conflict `draft.md`, and subfolder `incoming-pack/`).

> **Natural multi-source Agent prompt** (exercises search, PDF/DOCX/XLSX/HTML reading, same-name disambiguation, and citation in one turn):
> *"Using the business report, customer interview, and data tables in this project, update the Executive Summary in `draft.md` with Maple Studio's Q3 active users, QoQ growth, and largest customer, and cite the source files."*

---

## P0 · Core Writing Promise (~2–3 min — run every time)

*One continuous user journey. Note: on a brand-new profile (`pnpm dev:fresh`), register `project-b` once via **Open Folder** before verifying dropdown switching in Step 6.*

| Step | Action | Pass Criteria |
|---|---|---|
| 1 | Open `project-a` | File tree renders cleanly; `draft.md` opens and is editable |
| 2 | Add a unique line to `draft.md` (e.g. a timestamped sentence not present elsewhere) and save | Saves cleanly with no conflict banner |
| 3 | Ask the Agent in **Chat** to update the Executive Summary in `draft.md` from project materials (prompt above) | Facts match Maple Studio (`1,240`, `24%`, `Aurora` — never Q2 `1,000`/`Northwind` or Cedar Labs); edits `draft.md`, not `archive/draft.md` |
| 4 | Inspect the consolidated **Turn Changes** card → open **Review** → click **Undo** once | Agent edits revert cleanly while your Step 2 manual line remains intact |
| 5 | Open **Search** and search the unique text you added in Step 2 | Exactly 1 match in `draft.md`; clicking jumps to the exact line |
| 6 | Open `project-b` (register once if fresh, then switch via sidebar dropdown) and view `project-b/draft.md`, then switch back to `project-a` | Opens directly (never Welcome); Cedar Labs content (`8,760` / `Summit`), Chat history, and permissions stay isolated |
| 7 | Quit (`Cmd+Q`) and relaunch StashBase (use `pnpm dev:fresh -- --keep` in isolated runs) | Projects, saved edits, and Agent conversation history restore cleanly |

> **Release promotion (when Login / Onboarding changed):** In `pnpm dev:fresh`, also verify cold-start Sign-In screen → **Continue without signing in** → open a second project (must not re-prompt during the same launch) → sign in / complete first Agent reply → relaunch with `pnpm dev:fresh -- --keep` to confirm returning-user reuse.

---

## P1 · Change-Driven Verification (pick only tracks touched by this change)

*Every row is self-contained and runnable immediately after `reset.sh` (or `pnpm dev:fresh` where noted).*

| Changed Area | Independent Checks & Pass Criteria |
|---|---|
| **Login & Account** (`J01`, `J12`) | **Cancel mid-send:** type a prompt + attach `assets/chart.png` → click **Send** → trigger sign-in → **Cancel**; draft text and attachment remain intact. **Skip sign-in:** in `pnpm dev:fresh`, click **Continue without signing in** → open `project-a` and `project-b` → use local editor/search; sign-in modal must not re-appear during the same launch. **Reuse:** complete sign-in and relaunch via `pnpm dev:fresh -- --keep`. |
| **Agent & Sessions** (`J06`, `J07`) | **Switch Agent with draft:** type a prompt + attach a file → switch Agent runtime; draft and context stay intact. **Queue + Draft:** while running, queue message `A`, type unsent draft `B`, click **Send now** on `A`; `B` is neither cleared nor sent. **Stop recovery:** click **Stop** while a message is queued, then send a new manual message; the paused queue must not auto-run. **Permissions & UI:** verify 3-action approval card (**Reject / Allow / Never ask (Turbo)**), mid-run Turbo toggle, clarification prompt remaining answerable, and **Ask Agent** on selected prose in `draft.md`. **History:** complete a turn → relaunch → continue the same thread with intact history and project scope. |
| **Concurrent Edits & File Ops** (`J02`, `J03`) | **Human + Agent same file:** leave unsaved edits in `draft.md` while the Agent edits `draft.md`; confirm no silent overwrite. **Rename cascade:** rename `draft.md` → `q3-draft.md` and confirm Markdown links update in `references.md` (`./draft.md`, `draft.md`) and `workflows/weekly-review.md` (`../draft.md`), plus HTML `<a href="./draft.md">` updates in `notes.html` (while `archive/draft.md` stays untouched). **Delete & external conflict:** delete a file; edit a file externally and verify save-conflict comparison. **Drag-and-drop (`drop-files/`):** drop onto **Files** (copies), **Documents** (opens without attaching to Chat), **Chat** (attaches without copying); drop `drop-files/draft.md` onto `project-a` **Files** to test same-name conflict/cancel; drop `drop-files/incoming-pack/` to test folder copy. |
| **Keyword Search & Freshness** (`J05`, `J08`) | **Multi-format search in `project-a`:** `Cmd+P` finds `data.xlsx`; **Search** shows both **Files** (`report`) and **Content** across all formats: MD (`alpha-keyword`), HTML (`beta-html-keyword` and tag-spanning phrase `quarterly business review`), CSV (`csv-searchable-token`), PDF (`pdf-searchable-token` jumps directly to Page 2), scanned OCR PDF (`ocr-scanned-token`), DOCX (`docx-searchable-token`), XLSX (`xlsx-searchable-token` in `Metrics` Row 2, `roadmap-searchable-token` in `Roadmap` Row 2), and image OCR (`chart-ocr-token` after explicitly triggering **Reprocess** on `assets/chart.png`). **Freshness:** search a term → edit/add it → rename file → delete file → search again; old hits disappear and new hits appear immediately. **Agent tool alignment (`search_project` + `read_file`):** MD/HTML/CSV `startLine` matches source line; PDF reports `pdfPage` + extracted Markdown `startLine`; XLSX reports `sheet` + `sheetRow` (worksheet row) AND `startLine` aligned with `read_file(offset)`! |
| **Editor, Encoding & Formats** (`J03`, `J04`) | Edit `draft.md` and verify Mermaid renders. Preview `notes.html` (inline bold + links; read-only preview in Documents); after rewriting `notes.html` via rename cascade or Agent/MCP `edit_file`, verify **UTF-8 BOM (`ef bb bf`) and CRLF (`\r\n`) are preserved** on disk. Preview `sources/data.xlsx` (both `Metrics` with saved formula cell `C4` and `Roadmap`), `sources/metrics.csv`, `sources/report.pdf` (2 pages), `sources/scanned.pdf`, `sources/interview.docx` (table intact), and `assets/chart.png`. |
| **Project Management & Isolation** (`J02`) | **Same-name isolation:** open `project-a/draft.md` and `project-b/draft.md` (and both `sources/metrics.csv`) in separate windows; ask the Agent in each window for active users and largest customer — zero cross-project bleed. **Folder unavailable:** while editing `draft.md`, temporarily rename/move the `project-a` directory, then restore it; unsaved draft survives and editing resumes. **Remove project:** clears local state while leaving disk files untouched. |
| **Scheduled Tasks** (`J14`) | Create a task referencing `@workflows/weekly-review.md` and `@draft.md`, click **Save & enable**. **Run now** runs headlessly in Node (**Running** locks duplicate clicks, no hidden window, opens finished Chat). **Run now → Stop** cancels cleanly. Rename `draft.md` → `draft-v2.md` and verify `.schedules.json` updates. **Real timed trigger:** schedule 1–2 min ahead, close the project window while keeping StashBase running, wait for trigger — executes headlessly once. |
| **Gallery** (`J13`) | Create a project from a Gallery module → open and edit a file → create a second project from the same module → verify both copies stay completely independent. |
| **External MCP** (`J08`) | Connect an external MCP client using the live Settings token; run `search_project`, `read_file`, and `edit_file` on `project-a`; confirm Bearer auth, project-scope enforcement (`PROJECT_PATH_OUTSIDE`), protected-path rules, and `baseVersion` conflict protection match desktop behavior. |
| **Voice Input** (`J11`) | In `pnpm dev:fresh`, confirm the 731 MB model does **not** download at startup; clicking the mic prompts `Enable offline dictation · 731 MB`. With a ready model: type existing draft text in composer → start recording → cancel or switch session → original draft is preserved and transcription does not land in the wrong session. |

---

## P2 · Low-Frequency & Environment Checks (when touched or periodic release regression)

- [ ] **Desktop notifications**: Open **Settings → Notifications** and confirm **Off / Only when needed / All** behave as expected.
- [ ] **Per-project permission isolation**: Set composer permission in `project-a` to **Turbo** and confirm `project-b` keeps its own setting.
- [ ] **Antigravity `modelProvider` conflict & sign-in fallback**: In `pnpm dev:fresh -- --keep`, write `{"modelProvider":"gemini"}` into `test/dev-fresh/home/.gemini/antigravity-cli/settings.json`; confirm startup does not silently rewrite it, clicking **Switch to Google sign-in** (or **Switch to Google** in **Settings → Agents**) removes only `"modelProvider"`, and the waiting card exposes **Open sign-in page**.
- [ ] **Packaged installer & updates**: Run [`release-checklists/ui-sanity.md`](../../../release-checklists/ui-sanity.md) on release candidate packages (signing, Gatekeeper/SmartScreen, N → N+1 update with unsaved edits, OS permissions).

---

## Exploratory Testing — 3 Minutes (per release)

Before signing off a release, the reviewing AI (or engineer) inspects the release diff and picks **2–3 unscripted scenarios** not listed above, prioritizing:

1. **Mid-flight mind changes** (cancel, switch project/session, close window halfway through an operation).
2. **Feature combinations** (chaining two independent features back-to-back, or feeding one feature's output into the next).
3. **Human + Agent contention** (concurrent edits or renames on the same file).
4. **Same-name collisions** (identical filenames across projects or subdirectories).
5. **Transient failures** (folder moved, network dropped, runtime restarted mid-action).

Record only concrete bugs and minimal reproduction evidence. Graduate high-consequence or recurring regressions into permanent automated tests rather than bloating this manual checklist.
