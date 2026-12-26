# StashBase Manual Testing Handbook

Step-by-step manual walkthrough using the standard **Noor** sample workspace (`project-a`, `project-b`, and `drop-files/`).
No prior project context is required—follow the steps in order and check each item off as you go.

---

## 0. Launch StashBase (choose one)

### Option A: Dev mode (day-to-day testing)

```bash
env -u ELECTRON_RUN_AS_NODE pnpm dev:fresh
```

- Wipes `test/dev-fresh/`, isolates your real logins and installed CLIs, disables telemetry, and copies fresh Noor sample folders to `test/dev-fresh/workspace/`.

### Option B: Built package mode (pre-release testing)

```bash
pnpm fixtures:reset
pnpm pack:mac
HOME=/tmp/sb-manual-home STASHBASE_TELEMETRY_DISABLED=1 \
  release.nosync/mac-arm64/StashBase.app/Contents/MacOS/StashBase \
  --user-data-dir=/tmp/sb-manual-profile
```

- Sample folders are prepared at `test/manual-test-run/`.
- On Intel Macs, replace `mac-arm64` with `mac`.
- To reset the packaged profile back to a clean state, run `rm -rf /tmp/sb-manual-home /tmp/sb-manual-profile` before relaunching.
- Testing a downloaded GitHub Release installer instead of building from source? Run `pnpm fixtures:reset` for the sample folders and launch the installed app directly. The same command works on macOS, Linux, and Windows.

---

## 1. Open a Project

1. Confirm the app lands on the **Welcome** screen without forcing you to sign in first.
2. Click **Open existing folder** and select `project-a`:
   - Dev mode: `test/dev-fresh/workspace/project-a`
   - Built package mode: `test/manual-test-run/project-a`
3. Verify the workspace opens immediately:
   - [ ] The left sidebar shows the project file tree (`draft.md`, `brief.txt`, `notes.html`, `sources/`, etc.).
   - [ ] Clicking `draft.md` opens the document cleanly in the editor.

---

## 2. Sign In to StashBase

1. Start sign-in (click **Sign in** in the app, or select **StashBase Agent** in Chat and send a message to trigger the sign-in dialog).
2. Complete email or Google sign-in in your browser and return to StashBase.
3. Verify:
   - [ ] The app switches to a signed-in state with no error dialog.

---

## 3. Send `hi` to Each Agent (Connectivity + First-Chat Setup)

Switch through the 4 Agents below in order and send `hi` to each one:

1. **StashBase Agent** *(must be the very first chat in `project-a`)*
   - [ ] Receives a normal reply.
   - [ ] At the end of this first reply, the Agent includes a brief, natural sentence offering to quickly set up project instructions.
   - [ ] **Accept the setup offer** (reply e.g. `Yes, go ahead`) and confirm a clean `AGENTS.md` is created in the project root with real project context (no raw `<...>` placeholders).
2. **Claude**
   - [ ] Follow any in-app install or sign-in prompt if not yet connected.
   - [ ] Send `hi` and confirm a complete reply arrives.
3. **Codex**
   - [ ] Follow any in-app install or sign-in prompt if not yet connected.
   - [ ] Send `hi` and confirm a complete reply arrives.
4. **Antigravity**
   - [ ] Follow any in-app install or sign-in prompt if not yet connected.
   - [ ] Send `hi` and confirm a complete reply arrives.

---

## 4. Run One Writing Loop (Noor)

1. Open the root `draft.md`, add `Call Iris before boarding [TEST-01]` under **Open Questions**, and save (`Cmd+S` / `Ctrl+S`).
2. Start a **new Chat** with a connected Agent and send this exact prompt:

```text
Read Bram’s note in `brief.txt`. Write the three bullets he needs in English. Only edit the Executive Summary of the root `draft.md`. Link each point to its sources, including the monthly export and the interview. In chat, tell me whether his opening line holds up, why, and what to ask Finance on Monday.
```

3. Wait for the turn to finish and verify:
   - [ ] The chat reply streams smoothly and mentions asking Iris for the **`account-level activity log`** (this detail lives inside a Word comment in `sources/interview.docx`).
   - [ ] **Files changed during this turn** shows only the root `draft.md` changed, only its **Executive Summary** was edited, and your manual line `Call Iris before boarding [TEST-01]` is still intact.
   - [ ] Clicking source links in the reply opens the matching files (such as `sources/metrics.csv` and `sources/interview.docx`).
4. In the change review panel, click **Undo all** once:
   - [ ] Root `draft.md` reverts to the exact state you saved in Step 1 (Executive Summary restored, your manual line still present).
5. Open the project menu (top-left), choose **Open project…**, and select `project-b` (sibling of `project-a`):
   - [ ] The sidebar shows **Cedar Labs** files (`overview.md`, `publication.json`, `sources/`), and Chat is empty with no messages or drafts leaked from `project-a`.
6. Switch back to `project-a`:
   - [ ] Your previous chat and `draft.md` are still there.

---

## 5. Visual & Interactive File Format Check

Open each file below in `project-a` (plus `drop-files/` and `project-b` where noted) and inspect it by eye:

| Format | Action & File | Expected Visual / Interactive Result |
|---|---|---|
| **Markdown** | Open `draft.md` | Clean typography, smooth typing/editing, and the embedded Mermaid diagram renders cleanly. |
| **HTML** | Open `notes.html` | Read-only HTML preview renders properly; inline bold text and links display without broken layout. |
| **Word (focus)** | Open `sources/interview.docx` | ① Two separate A4 pages; ② centered teal quote on page 1; ③ 4-column table, merged growth row, and embedded chart render without misalignment on page 2; ④ clicking the comment marker beside the quote jumps to the sidebar comment and clicking back returns to the quote; ⑤ zooming and narrowing the pane does not clip the rightmost column. |
| **PDF** | Open `sources/report.pdf` | Crisp text rendering, smooth scrolling/paging and zoom. |
| **Scanned PDF** | Open `sources/scanned.pdf` | Clear page image; searching `ocr-scanned-token` in project Search and clicking the hit jumps to page 1. |
| **CSV** | Open `sources/fees-nl.csv` | Parsed into 4 clean columns with `Maple Studio; september` kept together inside a single cell. |
| **Excel** | Open `sources/data.xlsx` and `sources/annual-hours.xlsx` | ① `data.xlsx` shows only `Metrics`, `Roadmap`, and `Fees` tabs (no hidden sheet visible); ② in `annual-hours.xlsx`, searching `OK-SEP-742` jumps to cell `BM1001`, and selecting cells then clicking **Ask agent** attaches the selection to the Chat composer. |
| **ODS** | Open `sources/travel.ods` | Clean table alignment; `Rail expenses` row 2 shows `€19.80`. |
| **PPTX** | Drag external `drop-files/board-opening.pptx` into `project-a` and open it | Slides render with proper layout, and slide 2 shows its **Speaker notes** below the slide. |
| **PNG** | Open `assets/chart.png` | Renders sharply; zoom and lightbox controls work smoothly. |
| **HEIC** | Drag external `drop-files/whiteboard-photo.heic` into `project-a` and open it | Decodes and displays **upright in portrait orientation** (not sideways/upside down); zoom works. |
| **Subtitles** | In `project-b`, search `Zoë shares her screen` and open both `.srt` and `.vtt` hits | Clean read-only text view with the exact matching line highlighted and scrolled into view. |
| **Drop conflict** | Drag external `drop-files/draft.md` onto the `project-a` file tree | Conflict dialog appears: clicking **Cancel** leaves existing `draft.md` untouched; dragging again and choosing **Keep both** creates a numbered copy alongside the original. |

---

## 6. Voice Input & Audio Transcription

### 6.1 Voice Dictation

1. Click the **microphone** icon in the Chat composer.
2. On first use, grant the OS microphone permission and wait for the local speech model download to finish (verify the progress indicator completes smoothly).
3. Speak a short sentence and stop recording:
   - [ ] Live recording feedback appears while speaking, and the transcribed text inserts accurately into the composer.
4. Leave some text in the composer, click the microphone again, speak briefly, and press `Esc`:
   - [ ] Recording cancels cleanly and your existing draft text is preserved.

### 6.2 Audio Playback & Transcription

1. Drag `scripts/fixtures/speech/jfk.m4a` from the repository into `project-a`.
2. Open `jfk.m4a` and press **Play**:
   - [ ] Audio plays audibly and dragging the timeline scrubber seeks smoothly.
3. Click **Transcribe** and wait for transcription to finish.
4. Search `country can do for you` in project Search and click the hit:
   - [ ] Jumps back to `jfk.m4a` positioned at the matching timestamp.

---

## Deep-Dive Edge Cases

Need to test a specific subsystem beyond this standard pass (e.g. external drops, stale schedule mentions, rate-limit Agent switching, or external MCP)? Open only the relevant section of [SCENARIOS.md](SCENARIOS.md).
