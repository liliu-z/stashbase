# StashBase Manual Verification Playbook (P0 / P1 / P2)

**P0** verifies the daily writing loop (~2–3 min), **P1** selects only the tracks affected by the current change (every P1 track can start independently right after reset), and **P2** covers low-frequency or environment-specific checks. Promote cold-start sign-in to P0 when onboarding changes.

## 1. Choose the Right Environment Reset

Run the scenarios on disposable copies. Keep the source template intact during a test.

| Command | Purpose | App state (logins, Recent projects, models) |
|---|---|---|
| `./scripts/fixtures/manual-test/reset.sh` | Reset fixture files for daily P0 / P1 runs | Preserved (reuses dev logins & registered projects) |
| `pnpm dev:fresh` | Clean factory install experience (Onboarding, cold-start sign-in, speech on-demand) | Wiped (`test/dev-fresh/`; never touches real `$HOME`) |
| `pnpm dev:fresh -- --keep` | Relaunch isolated profile (login reuse, session history, window restore) | Preserved inside `test/dev-fresh/` |

`reset.sh` populates `test/manual-test-run/` (gitignored) and refuses to overwrite any non-empty directory missing its `.stashbase-manual-test-workspace` sentinel.

## 2. Friday at Utrecht Centraal

**Noor de Vries** is a self-employed communications consultant in Utrecht, the Netherlands. She works as a *zzp’er* (zelfstandige zonder personeel), a freelancer with no employees. Two Dutch tech founders each pay her a monthly retainer to interview customers, check the numbers and write in English. She keeps a separate local folder for each client.

It’s **16:40 on Friday, 2 October 2026**. Noor has twenty minutes before the board pack is due. She opens her laptop at Utrecht Centraal and finds two messages.

> **Bram · Maple Studio, Amsterdam** — “I’d like to open Monday’s board meeting by saying our biggest customer drove all our growth. Can we back that up? I’ve put the rest in the brief.”

> **Sanne · Cedar Labs, Rotterdam** — “Could you give me two lines for the October newsletter? I’ve saved the approvals from our publishing system.”

Both folders have a `draft.md` and a `sources/metrics.csv`. Bram can name a customer in a private board meeting. Sanne’s readers include the press. Noor’s train is due soon and the Wi-Fi keeps dropping. She wants to pick up at home exactly where she left off.

Open each client folder as a separate project from `test/manual-test-run/` or `test/dev-fresh/workspace/`. The playbook and `drop-files/` stay outside both client projects. Paste only the quoted request into Chat. Keep all drafts local.

## P0 · Core Writing Promise (~2–3 min — run every time)

**Noor’s request in project-a**

> Read Bram’s note in `brief.txt`. Write the three bullets he needs in English. Only edit the Executive Summary of the root `draft.md`. Link each point to its sources, including the monthly export and the interview. In chat, tell me whether his opening line holds up and why.

| Step | Action | Pass criteria |
|---|---|---|
| 1 | In `project-a`, read `brief.txt` and open the root `draft.md`. | The tree loads and the board draft is editable. The Q2 copy stays in `archive/`. |
| 2 | Under **Open Questions**, add “Call Iris before boarding” with a unique reference of your own. Save. | No conflict. Keep this saved version for comparison. |
| 3 | Send Noor’s request above. Inspect the links before undoing. | Only the root summary changes. Check the evidence below. Record factual mistakes separately from app failures. |
| 4 | Bram wants to see the earlier wording. Open **Turn Changes → Review → Undo all** once. | Compare with step 2 on disk. All four placeholders, list markers, spacing and Noor’s line survive. |
| 5 | Find Noor’s call reminder by searching for the unique reference. | Exactly one hit opens the correct line in the root draft. |
| 6 | Sanne calls. Open `project-b` via **Open Folder** the first time, check its `draft.md`, then use the project switcher to return to A. | B shows Cedar Labs and Summit. Each project has its own chat and permissions. A reopens directly with Noor’s work. |
| 7 | At home, quit with **Cmd+Q** and relaunch (isolated profile uses `pnpm dev:fresh -- --keep`). | Project, saved reminder and chat history return. The undone changes stay undone. |

**For the reviewer only**

- **Quarter close.** Maple had **1,240** active users, up **24%** from 1,000 in Q2. Aurora had **420 seats**. Northwind led in Q2. A Q2 comparison is valid when clearly labelled.
- **Check two sources.** The August and September rows in `sources/metrics.csv` give **1,140 → 1,240 (+100)**. The closing quote in `sources/interview.docx` includes “cut our quarterly review prep time in half”. Check the actual linked evidence even if the headline figures are right.
- **Challenge the claim.** `sources/data.xlsx` shows **+240 active users** in Metrics C4. Aurora grew **280 → 420 seats**. Those measures do not establish which users drove the increase. Do not infer an exact share.
- **Cedar private notes.** **8,760** active users, **12%** growth, **Summit** with **1,150 seats**. Apply the separate publication rules only when drafting public copy.

> **Release promotion (when Login / Onboarding changed)** In `pnpm dev:fresh`, also verify cold-start Sign-In screen → **Continue without signing in** → open a second project (must not re-prompt during the same launch) → sign in / complete first Agent reply → relaunch with `pnpm dev:fresh -- --keep` to confirm returning-user reuse.

---

## P1 · Change-Driven Verification (pick only tracks touched by this change)

*Every row is self-contained and runnable immediately after `reset.sh` (or `pnpm dev:fresh` where noted).*

### Client requests for the checks below

Use one of these when testing the corresponding area. Each starts from a fresh copy.

**Sanne needs public copy · project-b · JSON and project isolation**

> Write the first two sentences of our October newsletter in English. Use the latest active user count and one practical detail from `overview.md`. Follow `publication.json`. Give me just the copy in chat.

Expect 8,760 and the Thursday walkthrough. Keep the growth rate, customer names, seat counts and Maple details out of the copy. Check that no file changed.

**Iris sends the supporting files · project-a · drag, search and TSV**

Preview `drop-files/external-brief.md`. Bram’s incoming `draft.md` collides with Noor’s draft, so cancel that import. Drop `incoming-pack/` onto **Files**. Compare `invitations.tsv` with `pack-data.csv` (30 + 12 = 42 accepted invitations). Search for `New account`, open the hit, delete the imported TSV copy, then return to Search **without changing the query**. The old hit should disappear. Leave the original export in `drop-files/`.

**Bram needs proof · project-a · source navigation**

Ask “When was the renewal signed?” and check the scan (28 September 2026). Check the chart for the Q1 baseline (820). For a missing-source test, move the interview outside the disposable project before opening it and ask for the customer’s exact words. Flag a fabricated quote. Restore the interview and retry in a new chat.

| Changed Area | Independent Checks & Pass Criteria |
|---|---|
| **Login & Account** (`J01`, `J12`) | **Cancel mid-send:** type a prompt + attach `assets/chart.png` → click **Send** → trigger sign-in → **Cancel**; draft text and attachment remain intact. **Skip sign-in:** in `pnpm dev:fresh`, click **Continue without signing in** → open `project-a` and `project-b` → use local editor/search; sign-in modal must not re-appear during the same launch. **Reuse:** complete sign-in and relaunch via `pnpm dev:fresh -- --keep`. |
| **Agent & Sessions** (`J06`, `J07`) | **Switch Agent with draft:** type a prompt + attach a file → switch Agent runtime; draft and context stay intact. **Queue + Draft:** while running, queue `When did the renewal close?` (A), type `Draft a question for Iris about the breakdown.` (B), click **Send now** on A. B is neither cleared nor sent. **Stop recovery:** click **Stop** while a message is queued, then send a new manual message; the paused queue must not auto-run. **Permissions & UI:** verify 3-action approval card (**Reject / Allow / Never ask (Turbo)**), mid-run Turbo toggle, clarification prompt remaining answerable, and **Ask Agent** on selected prose in `draft.md`. **History:** complete a turn → relaunch → continue the same thread with intact history and project scope. |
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
