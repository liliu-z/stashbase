# StashBase Manual Verification Playbook (P0 / P1 / P2)

Structured around StashBase's core user promise:
**P0** verifies the daily writing loop (~2 min), **P1** selects only the tracks affected by the current change, and **P2** covers low-frequency or environment-specific checks. Priorities promote dynamically — e.g., a login change makes clean Onboarding a P0 for that release.

## Prepare a Fresh Environment

Never edit files under `template/` directly:

- **Reuse your normal dev logins** (daily P0 / P1):
  ```bash
  ./scripts/fixtures/manual-test/reset.sh
  ```
  Creates a clean, gitignored copy at `test/manual-test-run/` (refuses to overwrite any non-empty directory that was not created by `reset.sh`).
- **Clean factory profile** (Onboarding, fresh Agent install/login, on-demand speech model — never touches your real `$HOME`):
  ```bash
  pnpm dev:fresh
  ```
  Wipes `test/dev-fresh/`, populates `test/dev-fresh/workspace/`, and launches an isolated StashBase. Relaunch with `pnpm dev:fresh -- --keep` to verify login reuse and window restore.

Fixture contents (`test/manual-test-run/` or `test/dev-fresh/workspace/`):
- `project-a/` — Primary project (`draft.md`, `notes.html`, `README.md`)
- `project-b/` — Secondary project (`overview.md`)
- `drop-files/` — External files (`report.pdf`, `data.xlsx`, `metrics.csv`, `external-brief.md`)

---

## P0 · Core Writing Promise (~2 min — run every time)

*One continuous user journey: open a project → write with the Agent → edit yourself → let the Agent edit → return later and continue.*

| Step | Action | Expected Result |
|---|---|---|
| 1 | Open `project-a` | Files appear and `draft.md` is editable |
| 2 | Edit `draft.md` and add a fresh unique token (e.g. `p0-edit-<timestamp>`, not already in any fixture file) | Saves cleanly with no conflict |
| 3 | Ask the Agent in **Chat** to read `draft.md` and expand "Section To Expand" | Agent sees your new edit and writes the expansion |
| 4 | Inspect the consolidated **Turn Changes** card, open **Review**, and **Undo** once | Your manual edit remains intact |
| 5 | Open **Search** and search that exact unique token | Finds the match specifically in `draft.md` (not another fixture file) and jumps to the line |
| 6 | Switch to `project-b` via the sidebar dropdown, then switch back to `project-a` | Opens `project-b` directly (never Welcome); projects, chats, and drafts stay isolated |
| 7 | Quit (`Cmd+Q`) and relaunch StashBase | Files, edits, and open workspace state restore cleanly |

---

## P1 · Change-Driven Verification (pick only tracks touched by this change)

*Do not run every P1 track mechanically — run P0 plus the rows matching what changed.*

| Changed Area | Manual Checks |
|---|---|
| **Agent** (`J06`, `J07`) | Queue a follow-up while running; click **Stop** (queued message pauses instead of auto-sending); verify 3-action approval card (**Reject / Allow / Never ask (Turbo)**), mid-run Turbo toggle, and clarification prompt staying answerable; test **Ask Agent** from selection |
| **File operations** (`J02`, `J03`) | Rename a linked file and verify link updates; delete a file; edit externally to verify save-conflict comparison; test 3 drag-and-drop rules (`drop-files/` → **Files** copies, **Documents** opens without attaching to Chat, **Chat** attaches context) |
| **Search** (`J05`, `J08`) | Prerequisite: drag `drop-files/report.pdf` and `drop-files/data.xlsx` into `project-a` Files first and let `report.pdf` finish preparing. Confirm `Cmd+P` finds `data.xlsx`; **Search** shows both **Files** (`report`) and **Content** (`alpha-keyword`, `pdf-searchable-token` jumping directly to page 2, `xlsx-searchable-token`, `beta-html-keyword`); verify Agent `search_project` + `read_file` line alignment |
| **Project management** (`J02`) | Multi-window switching & focusing existing windows; simulate temporary folder unavailability (unsaved drafts preserved); verify **Remove project** dialog clears local state while keeping disk files intact |
| **Scheduled tasks** (`J14`) | Create with `@draft.md` and **Save & enable**; **Run now** executes headlessly in Node (**Running** locks duplicates, no hidden window, opens finished Chat); **Run now** → **Stop** cancels cleanly; rename `draft.md` → `draft-v2.md` and verify `.schedules.json` updates |
| **Onboarding** (`J01`) | Run `pnpm dev:fresh`; install/connect chosen Agent, complete sign-in, receive a full reply, then relaunch with `pnpm dev:fresh -- --keep` to verify returning-user reuse |
| **Editor & formats** (`J03`, `J04`) | Markdown editing, Mermaid rendering in `draft.md`, `notes.html` preview, `data.xlsx` / `metrics.csv` table preview, `report.pdf` 2-page preview, image/paste handling |

---

## P2 · Low-Frequency & Environment Checks (when touched or periodic release regression)

- [ ] **On-demand speech model**: In `pnpm dev:fresh`, verify the 731 MB dictation model does not download at startup; clicking the composer microphone prompts `Enable offline dictation · 731 MB`.
- [ ] **Desktop notifications**: Open **Settings → Notifications** and confirm the 3 modes (**Off / Only when needed / All**) trigger as expected.
- [ ] **Per-project permission isolation**: Switch composer permission in `project-a` to **Turbo** and confirm `project-b` keeps its own setting.
- [ ] **Antigravity `modelProvider` conflict & sign-in fallback**: In `pnpm dev:fresh -- --keep`, write `{"modelProvider":"gemini"}` into `test/dev-fresh/home/.gemini/antigravity-cli/settings.json`; confirm startup does not silently rewrite it, clicking **Switch to Google sign-in** (or **Switch to Google** in **Settings → Agents**) removes only `"modelProvider"`, and the waiting card exposes **Open sign-in page**.
- [ ] **Packaged installer & updates**: Run [`release-checklists/ui-sanity.md`](../../../release-checklists/ui-sanity.md) on release candidate packages (signing, Gatekeeper/SmartScreen, N → N+1 update with unsaved edits, OS permissions).
