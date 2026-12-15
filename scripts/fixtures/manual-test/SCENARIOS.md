# StashBase targeted scenarios

Start with [the run plan](PLAYBOOK.md). Each check can use a fresh fixture copy independently. Read the relevant heading only. Select by changed behavior or user report, even if the code moved. “Local” uses no model requests. Reuse a turn already in flight when safe. Keep human authorization and real OS integration on the human checklist.

## Files

- **Iris sends a folder · local · J02/J05.** Preview `drop-files/external-brief.md` in Documents. Drop Bram's same-name `draft.md` on Files. Cancel and compare the original and directory listing. Retry and keep both under distinct names. Drop `incoming-pack/` on Files. Verify the nested TSV and CSV agree on 30 + 12 = 42 invitations. Search for `New account`, open the hit, delete the imported TSV and reopen Search without editing the query. No stale hit. The source export survives. If the build cannot offer cancellation or folder import, report that gap explicitly.
- **Import limits · local · J02.** Use a synthetic tree around the changed boundary (e.g. 500/501 files or 3,000/3,001 visible entries). Count files and directories separately. Try mixed files and folders, then cancel. Verify no overwrite, partial copy, silent omission or unexpected second root. Exercise disk-root guards with a simulated path at the guard boundary. Never drop a real home directory or volume.
- **Document context · local · J03/J06.** Compare the same file dropped onto Files (copy), Documents (open in place) and the composer (attach). The adjacent Agent pane follows the active document. Dismiss it, switch tabs, close the tab and check the visible context each time. Pure Chat adds no current document. An explicit project `@` reference survives a tab close.
- **Rename and encoding · local · J03.** Rename `draft.md` to `q3-draft.md`. Check both forms in `references.md`, the relative link in `workflows/weekly-review.md` and the link in `notes.html`. Open each target. Keep `archive/draft.md` untouched. Verify the HTML still has UTF-8 BOM (`ef bb bf`) and CRLF. Repeat with a long or non-ASCII name when path handling changes.
- **Unsaved work · local · J02/J03.** Edit a draft, change it externally, then save. Review the conflict and verify both contributions. Separately move the disposable project away and back during editing. Confirm the window stays bound and work survives. Remove the project from Recent and check its disk files remain. If Agent writes changed, repeat the conflict with one real edit and inspect Undo after a human edit.

## Evidence

- **One source, different entry points · local · J03/J05/J08.** Link “Aurora” to `sources/report.pdf#:~:text=Largest%20Customer%3A%20Aurora` in the root draft. Compare its destination with Search for the same phrase and any existing Chat citation. Expect page 2 and the supporting text. For source changes, keep the query open through edit → rename → delete → external restore. Verify both the hit and its destination after each step.
- **Only the affected formats · local · J03/J04/J05.** Quick Open finds `data.xlsx`. Search Files for `report`. Check Content below. Run the full table only for a shared reader change or a deliberate format sweep.

| Source | Query | Inspect |
|---|---|---|
| Root Markdown | `alpha-keyword` | Correct line, editable text and Mermaid |
| HTML | `beta-html-keyword`, `quarterly business review` | Read-only preview, inline bold and phrase across tags |
| CSV | `csv-searchable-token` | E3 |
| PDF | `pdf-searchable-token` | Page 2 of 2 |
| Scan | `ocr-scanned-token` | OCR on page 1 |
| DOCX | `docx-searchable-token` | Intact table and interview |
| XLSX | `xlsx-searchable-token`, `roadmap-searchable-token` | Metrics and Roadmap row 2, Metrics C4 shows 240 |
| Image | `chart-ocr-token` | Reprocess `assets/chart.png` explicitly, then check the hit |

- **Tool parity · local · J08.** For the affected source, compare the UI destination with `search_project` and `read_file(offset)`. Verify raw source lines for text/HTML, extracted lines plus `pdfPage` for PDF or `sheet` and `sheetRow` for XLSX. Image OCR is searchable even when direct image reading is unsupported.

## Conversation

- **Draft and access · local · J06/J07.** Type a prompt, attach a sample, switch sessions and back, then switch Agent before sending. Check text and supported attachments. Switch A to Turbo and verify B retains its own mode. Restore the original setting. For sign-in cancellation use the human first-use checklist.
- **While a reply is running · reuse a turn · J06/J07.** Queue “When did the renewal close?”, type “Draft a question for Iris about the breakdown.” and choose **Send now** on the queued item. Switch documents before dispatch. Only the queued item goes out, with its original target. In a separate Stop case, send a new message and verify the paused queue stays paused. Check the owning conversation after relaunch.
- **Approval or selection · real turn · J06/J07.** Select prose and use **Ask Agent**. On an approval-requiring action in the sample project, check Reject, Allow and Never ask (Turbo). Exercise the changed decision, then verify the next action, permissions and follow-up questions. Restore settings.
- **Train Wi-Fi · controlled connection first · J06.** Interrupt a test stream before output, then separately after a write. Verify retry/status, preserved work, one write and a usable next send without relaunch. For heartbeats with no progress check Stop. Hand real network transitions to the human tester. Record the failure point and any manual retry.

## Clients

- **Sanne needs public copy · one real turn · J02/J10.** Open B in a separate project beside A. Check both same-name drafts and monthly exports. Send only the following in B.

> Write the first two sentences of our October newsletter in English. Use the latest active user count and one practical detail from `overview.md`. Follow `publication.json`. Give me just the copy in chat.

Expect 8,760 and the Thursday walkthrough. Reject private growth rates, customer names, seat counts or Maple details. No file changes. For a scope change compare with the Maple result or ask each client for its own private figures separately. Cedar's internal controls are 12%, Summit and 1,150 seats.

- **Bram needs proof · real turns only for affected evidence · J04/J10.** Ask when the renewal was signed (scan, 28 September 2026) or check the Q1 baseline (chart, 820). For missing evidence move the interview outside a fresh sample before opening it. Ask for the exact customer quote. Flag fabrication. Restore and retry in a new chat. Keep accepted invitations, active users and seats distinct.

## Schedules

- **Stale mentions · local · J14.** In a disposable task reference `@workflows/weekly-review.md` and end a sentence with `@draft.md.` Compare with a space after the reference. Rename the draft and recreate its old path with a different marker. Reopen the task. Verify the stored file list and prompt agree, with no obsolete or duplicate mention. Keep punctuation, ordinary prose and `@draft.md.bak` intact.
- **Execution · real runs · J14.** Pick only the affected branch. Use a harmless sample-only task. **Save & enable → Run now** starts once, locks duplicate clicks and opens the finished chat. **Run now → Stop** ends as stopped. For clock changes schedule 1–2 minutes ahead, close the project window and leave the app running. Verify one headless run and the right file marker. Disable and remove the task even after failure.

## Occasional

Pick an affected case or sample one on a periodic review. Leave the others skipped.

- **Gallery · local · J13.** Create two projects from the same module and edit one. The other and the source remain independent.
- **Wiki · one real turn · J12.** Prepare a request for a single linked page. Verify that composing it changes nothing. Send explicitly, open a source link from the new page and confirm the original files have not moved.
- **Voice · J06.** In a clean test profile verify the 731 MB model waits for explicit consent. With a ready model, start with existing text, record, then cancel or switch sessions. Preserve text and prevent transcription leaking into another chat. Real microphone permission and download belong to the human tester.
- **External MCP · J08.** With a test client already authorized through Settings, check Bearer authentication, search, read and edit on disposable data. Verify project boundaries, protected paths and stale `baseVersion` conflicts. Keep tokens out of reports.
- **Antigravity · J01.** In a disposable Dev Fresh profile, use `test/dev-fresh/home/.gemini/antigravity-cli/settings.json` to seed a `modelProvider` value of `gemini` alongside another setting. Startup leaves both intact. **Switch to Google sign-in** removes only the conflicting key and exposes **Open sign-in page**. Hand actual authorization to the human tester.
