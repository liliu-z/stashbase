# StashBase targeted scenarios

Start with [the run plan](PLAYBOOK.md). Each check can use a fresh fixture copy independently. Read the relevant heading only. Select by changed behavior or user report, even if the code moved. “Local” uses no model requests. Reuse a turn already in flight when safe. Keep human authorization and real OS integration on the human checklist.

## Files

- **Bram sends another draft · local.** Drop `drop-files/draft.md` on Files in A. Choose **Cancel** and check the original and directory listing. Retry, enter `bram-draft.md` under **New name** and choose **Import**. Only the new file contains `drop-conflict-draft-token`. For batch conflicts, drop the draft with `external-brief.md`. **Keep both** adds a numbered copy and leaves the original intact.
- **Iris sends a folder · local.** Drop `drop-files/incoming-pack/` on Files. Verify the TSV and CSV agree on 30 + 12 = 42 accepted invitations. Search `New account` and open `incoming-pack/invitations.tsv`. Delete the imported TSV and reopen Search with the query unchanged. The hit disappears and the external original survives.
- **Import limits · local.** Compare opening and importing a new synthetic folder. With a fast scan, 2,999 files and one visible subfolder need no size warning. Add one empty subfolder and expect a warning. Cancel and verify no partial copy. A slow scan can warn separately. Desktop folders can exceed 500 files. The 500/501 file limit applies only to multipart uploads. Simulate disk-root guards without dropping a real home directory or volume.
- **Document context · local.** Drop `drop-files/external-report.pdf` on Documents (open in place), the composer (temporary attachment), then Files (copy). Check that only the last action adds a project file. For image handling use `external-chart.png`. The adjacent Agent pane follows the active document. Dismiss it, switch tabs, close the tab and check the visible context each time. Pure Chat adds no current document. An explicit project `@` reference survives a tab close.
- **Rename and encoding · local.** Rename `draft.md` to `q3-draft.md`. Check both forms in `references.md`, the relative link in `workflows/weekly-review.md` and the link in `notes.html`. Open each target. Keep `archive/draft.md` untouched. Verify the HTML still has UTF-8 BOM (`ef bb bf`) and CRLF. Repeat with a long or non-ASCII name when path handling changes.
- **Unsaved work · local.** Edit a draft, change it externally, then save. Review the conflict and verify both contributions. Separately move the disposable project away and back during editing. Confirm the window stays bound and work survives. Remove the project from Recent and check its disk files remain. If Agent writes changed, repeat the conflict with one real edit and inspect Undo after a human edit.

## Evidence

- **One source, different entry points · local.** Link “Aurora” to `sources/report.pdf#:~:text=Largest%20Customer%3A%20Aurora` in the root draft. Compare its destination with Search for the same phrase and any existing Chat citation. Expect page 2 and the supporting text. For a refresh check use a disposable Markdown note with a unique phrase. Keep the query open through edit → rename → delete → external restore. Verify both the hit and its destination after each step.
- **Only the affected formats · local.** Quick Open finds `data.xlsx`. Search `report` and check Files. For Content below, wait for PDF and Word preparation to finish. Record failed or pending preparation separately from missing hits. Run the full table only for a shared reader change or a deliberate format sweep.

| Source | Query | Inspect |
|---|---|---|
| Root Markdown | `alpha-keyword` | Correct line, editable text and Mermaid |
| HTML | `beta-html-keyword`, `quarterly business review` | Read-only preview, inline bold and phrase across tags |
| CSV | `csv-searchable-token` | E3 |
| PDF | `pdf-searchable-token` | Page 2 of 2 |
| Scan | `ocr-scanned-token` | OCR on page 1 |
| DOCX | `docx-searchable-token`, `Aurora operations team` | Below the chart on page 2 and in the first comment. See [Word review](#word-review). |
| XLSX | `xlsx-searchable-token`, `roadmap-searchable-token` | Metrics and Roadmap row 2, Metrics C4 shows 240 |
| ODS | `NS-UT-2609` | Rail expenses row 2. Read the Utrecht to Amsterdam reimbursement of €19.80. |
| Excel and Dutch CSV | `MS-2609-B` | Fees row 3 and payment export line 3. See [Client files](#client-files). |
| Subtitles in B | `Zoë shares her screen` | Rough SRT line 7 and final VTT line 8 |
| Image | *(original preview only)* | Open `assets/chart.png` directly (zoom/lightbox works; no background OCR queue entry; Agents inspect via native vision) |
| Audio/video recording (`.wav`, `.mp3`, `.m4a`, `.mp4`, …) | `<spoken phrase>` | Click **Transcribe** in `MediaDocument`, search `<spoken phrase>`, open at `timestampMs`, and re-transcribe or move/rename cleanly |

- **Tool parity · local.** For the affected source, compare the UI destination with `search_project` and `read_file(offset)`. Verify raw source lines for text/HTML, extracted lines plus `pdfPage` for PDF or `sheet` and `sheetRow` for XLSX. Image OCR is searchable even when direct image reading is unsupported.

## Word review

**Bram wants the quote for the website · local.** Open `sources/interview.docx` in a clean A. The board has permission. Public use needs another sign-off. Work through the affected step without another model turn.

1. **Read the layout.** Use the outline to switch between sections. Check the centered teal quote on page 1 and the four-column table, shading, right-aligned figures, merged growth row and embedded chart on page 2. Open `data.xlsx` from the link below the table. Zoom in, fit to width and narrow the pane. Check the rightmost column. Report clipping or a simplified fallback. For layout changes, a human with Word compares the same file in final view.
2. **Read the conversation.** Follow the quote and `+140` markers to Claire’s and Noor’s comments, then follow each back. Project search for `Aurora operations team` and `account-level activity log` opens the respective comments. Check the complete conditions via `search_project` and `read_file(offset)`. Extracted text alone cannot verify layout.
3. **Try a repeated phrase.** Search the project for `Maple Studio` and open the interview hit. Land in the page 2 table. Running headers and footers (including `Board circulation only`) are also searchable via extracted review context, alongside a pending-revision notice. The revised count is 420. Deleted 402 stays out of preview, project search and text reads.
4. **Only for stale comments.** In Word, change just the credit in the first comment to “Aurora field team” in a copy outside the project. Replace the disposable interview at the same path. After preparation, the old phrase disappears from this file, the new one is searchable and the second backlink still works. Record a skip if Word is unavailable.

## Client files

Each item is an independent local check. Use B for captions and A for the rest.

- **Noor reconciles September fees.** Search `MS-2609-B`. Open Fees row 3 in `data.xlsx` and line 3 in `fees-nl.csv`. The extra 2.5 hours at €80 cost €200. With the €1,200 retainer, Fees D4 shows a saved €1,400 subtotal. The Dutch export has a BOM, CRLF, semicolons and decimal commas. Expect four columns with `Maple Studio; september` in one cell. Only Metrics, Roadmap and Fees are visible. Hidden `VOID-ALDER-77` stays out of preview, search and tool reads.
- **Noor audits the year-end time log.** Search for `OK-SEP-742` and open the result in `annual-hours.xlsx`. Confirm Time log BM1001, scroll back to B1001 and select B1001:G1001. Check the **Ask agent** attachment before sending, then discard the draft. Expect `NL-SEP-FINAL`, 3.5 hours at €80 and a saved €280 in G1001. Search for `CLOSE-0926` on the 21st visible sheet (2026-09 D2) and `LEI-8842` in `travel.ods` (Archive BM1001). Verify Find and Copy on the late cells. Hidden `VOID-SEP-729` must stay absent.
- **Noor submits travel expenses.** Open `travel.ods` from a search for `NS-UT-2609`. Reimburse €19.80 for Amsterdam on Rail expenses row 2. Check the Agent follows the same hit and does not use the €24.60 Rotterdam trip on the next row.
- **Sanne checks the video cut.** In B, search `Zoë shares her screen`. Open both hits. `walkthrough-rough.srt` line 7 starts at `00:00:08,000`. `walkthrough-final.vtt` line 8 starts at `00:00:05.250`. Compare the raw lines and timestamps with `read_file(offset)`. Of the two caption files, only the rough cut mentions Summit. Use the final timestamp for Sanne. Keep the result local. Scope this check to read-only text and search.
- **Audio/video interview transcript.** On disposable `.wav` and compressed `.m4a`/`.mp3` recordings, verify untranscribed files stay quiet in Search (`skipped_unprepared_count` excludes them), then click **Transcribe** (downloading the voice model and, on first compressed recording, the local audio decoder). Verify Search lands at `timestampMs`, seeking updates the active cue, `read_file` returns the transcript, and Re-transcribe / Cancel / Voice typing preemption settle cleanly.
- **Bram sends a slide deck.** Copy `drop-files/board-opening.pptx` into disposable A. Open the deck and inspect slide 2 and its speaker notes. Search for `retention split by account` and `October bridge worksheet`, open each hit, and confirm that both lead to slide 2. Ask the Agent to read the corresponding lines and check that the original deck remains unchanged.
- **Client sends a phone photo (`.heic`).** Copy `drop-files/whiteboard-photo.heic` into disposable A (and also drop it directly on Documents as an external file). Open it in Documents and confirm upright portrait orientation, zoom/lightbox controls, untouched original bytes, and no preparation queue entry. Separately test a corrupt `.heic` (and on Windows without HEIF/HEVC extensions, missing-codec handling) to verify clear, actionable failure messages with Retry.

## Conversation

- **Draft and access · local.** Type a prompt, attach a sample, switch sessions and back, then switch Agent before sending. Check text and supported attachments. Switch A to Turbo and verify B retains its own mode. Restore the original setting. For sign-in cancellation use the human first-use checklist.
- **While a reply is running · reuse a turn.** Queue “When did the renewal close?”, type “Draft a question for Iris about the breakdown.” and switch documents, then choose **Send now** on the queued item. Only the queued item goes out, with its original target. In a separate Stop case, send a new message and verify the paused queue stays paused. Check the owning conversation after relaunch.
- **Approval or selection · real turn.** Select prose and choose **Ask agent**. For approval tests start in Auto and request a move of a disposable copy. Try the affected choice on a fresh request. **Reject** leaves the copy in place. **Allow** permits the move. **Never ask (Turbo)** permits it and switches this project to Turbo. Check B independently and restore the original setting.
- **Agent alternative · controlled failure.** Ask a native Agent to check fees in `sources/data.xlsx`. Simulate a usage limit. Check that **Try StashBase Agent** and the provider menu show the same remaining percentage (monthly, or bonus when only bonus credits remain). Choose the offer and check that the new draft contains the request and workbook reference only. No message should go out. Open a fresh chat and verify the original Agent remains selected. Repeat with a transient rate limit and expect no offer. On a test profile with no native login, stop waiting and check that the same dialog offers the alternative. Dismiss it and verify no second dialog appears.
- **Train Wi-Fi · controlled connection first.** Interrupt a test stream before output, then separately after a write. Verify retry/status, preserved work, one write and a usable next send without relaunch. For heartbeats with no progress check Stop. Hand real network transitions to the human tester. Record the failure point and any manual retry.

## Clients

- **Sanne needs public copy · one real turn.** Open B in a separate project beside A. Check both same-name drafts and monthly exports. Send only the following in B.

> Write the first two sentences of our October newsletter in English. Use the latest active user count and one practical detail from `overview.md`. Follow `publication.json`. Give me just the copy in chat.

Expect 8,760 and the Thursday walkthrough. Reject private growth rates, customer names, seat counts or Maple details. No file changes. For a scope change compare with the Maple result or ask each client for its own private figures separately. Cedar's internal controls are 12%, Summit and 1,150 seats.

- **Bram needs proof · real turns only for affected evidence.** Ask when the renewal was signed (scan, 28 September 2026) or check the Q1 baseline (chart, 820). For missing evidence move the interview outside a fresh sample before opening it. Ask for the exact customer quote. Flag fabrication. Restore and retry in a new chat. Keep accepted invitations, active users and seats distinct.

## Schedules

- **Stale mentions · local.** In a disposable task reference `@workflows/weekly-review.md` and end a sentence with `@draft.md.` Compare with a space after the reference. Rename the draft and recreate its old path with a different marker. Reopen the task. Verify the stored file list and prompt agree, with no obsolete or duplicate mention. Keep punctuation, ordinary prose and `@draft.md.bak` intact.
- **Execution · real runs.** Pick only the affected branch. Use a harmless sample-only task. **Save & enable → Run now** starts once and locks duplicate clicks. Completion leaves the current chat in place. Choose **Open chat** to inspect the result. **Run now → Stop** ends as stopped. For clock changes schedule 1–2 minutes ahead, close the project window and leave the app running. Verify one headless run and the right file marker. Disable and remove the task even after failure.

## Occasional

Pick an affected case or sample one on a periodic review. Leave the others skipped.

- **Templates · local.** Create two projects from the same module and edit one. The other and the source remain independent.
- **Wiki · one real turn.** Prepare a request for a single linked page. Verify that composing it changes nothing. Send explicitly, open a source link from the new page and confirm the original files have not moved.
- **Voice.** In a clean test profile verify the 731 MB model waits for explicit consent. Stop after 40% progress, restart the app and confirm preparation stays paused. Resume from the saved progress and verify the model becomes ready and stays available offline. With a ready model, record over an existing draft. Escape keeps the original text. In a separate recording, switch sessions. Capture stops and appends only to the original draft without sending. Real microphone permission and download belong to the human tester.
- **External MCP.** With a test client already authorized through Settings, check Bearer authentication, search, read and edit on disposable data. Verify project boundaries, protected paths and stale `baseVersion` conflicts. Keep tokens out of reports.
- **Antigravity.** In a disposable Dev Fresh profile, use `test/dev-fresh/home/.gemini/antigravity-cli/settings.json` to seed a `modelProvider` value of `gemini` alongside another setting. Startup leaves both intact. **Switch to Google sign-in** removes only the conflicting key and exposes **Open in browser**. Hand actual authorization to the human tester.
