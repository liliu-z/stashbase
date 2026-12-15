# StashBase release test plan

| Who | When | What to run |
|---|---|---|
| Human · P0 | Every release | Use `release-checklists/ui-sanity.md` in the repository. Check real installation, first login, each Agent connection, returning access and the installed update path. Record missing OS/provider evidence explicitly. |
| AI · P0 | Every release | Run Noor's Friday below on the candidate using an already connected StashBase Agent. Budget **one real request** plus one local counterexample. |
| AI · targeted | Only with a reason | Use the routing table below. Open just the matching section of [SCENARIOS.md](SCENARIOS.md). Leave the rest out of the run. |

Each owner reports separately. An authenticated writing run cannot certify onboarding. A broken data boundary is urgent even if discovered in a rarely run scenario.

## Prepare a disposable project

- Run `./scripts/fixtures/manual-test/reset.sh` for fresh sample files in `test/manual-test-run/` while keeping dev logins. Pass a new directory as the first argument to keep earlier evidence. Reset replaces the chosen fixture workspace.
- With an existing isolated login, `pnpm dev:fresh -- --keep` preserves that profile. Open the fresh samples above. Plain `pnpm dev:fresh` **deletes** `test/dev-fresh/` including its login and workspace. Reserve it for deliberate clean setup.
- Open `project-a` and `project-b` individually. Keep the playbook, `drop-files/` and evidence outside them. Use a new chat and only authorized sample data. If access is unavailable, record the blocked step and continue local checks.

## AI P0 · Friday at Utrecht Centraal · J10

**Noor de Vries** is a self-employed communications consultant in Utrecht, the Netherlands. She works as a *zzp’er* (zelfstandige zonder personeel), a freelancer with no employees. Two Dutch tech founders each pay her a monthly retainer to interview customers, check the numbers and write in English. She keeps a separate local folder for each client.

It’s **16:40 on Friday, 2 October 2026**. Noor has twenty minutes before the board pack is due. She opens her laptop at Utrecht Centraal and finds two messages.

> **Bram · Maple Studio, Amsterdam** — “I’d like to open Monday’s board meeting by saying our biggest customer drove all our growth. Can we back that up? I’ve put the rest in the brief.”

> **Sanne · Cedar Labs, Rotterdam** — “Could you give me two lines for the October newsletter? I’ve saved the approvals from our publishing system.”

Both folders have a `draft.md` and a `sources/metrics.csv`. Bram can name a customer in a private board meeting. Sanne’s readers include the press. Noor’s train is due soon and the Wi-Fi keeps dropping. She wants to pick up at home exactly where she left off.

**Send only this request in project-a.** Keep the result local.

> Read Bram’s note in `brief.txt`. Write the three bullets he needs in English. Only edit the Executive Summary of the root `draft.md`. Link each point to its sources, including the monthly export and the interview. In chat, tell me whether his opening line holds up and why.

| Step | User action | Evidence |
|---|---|---|
| 1 | Read `brief.txt`, open the root `draft.md`, add “Call Iris before boarding” and a unique code under Open Questions. Save. | Save a comparison copy outside the project for a byte-for-byte check. Note the untouched Q2 archive. |
| 2 | Send the request once. Inspect Turn Changes and follow the export and interview links before undoing. | Only the root Executive Summary changed. Verify the source locations and facts below. The call reminder survives. |
| 3 | Bram asks for the old wording. In Review click **Undo all** once. | Disk bytes equal the saved baseline, including all four placeholders, list markers, spacing and the reminder. |
| 4 | Search for the code, open the hit, then leave a short unsent question in chat. Switch sessions and back. | One hit opens the correct line. The unsent text follows its session. |
| 5 | Open B via **Open Folder** on first use. Check its `draft.md` and chat, then switch back to A. | B shows Cedar Labs and Summit, with no A reminder or conversation. A returns to Noor's work. No second model request needed. |
| 6 | Reopen the project window. In a dedicated test profile also quit and relaunch with the same profile. | The saved reminder, completed chat and undone state survive. Unsent chat text may expire when the window closes. Record the actual reopen method. |

**Reviewer only.** Maple closed at 1,240 active users (+24% from 1,000). The CSV shows August 1,140 → September 1,240 (+100). Aurora had 420 seats. The interview includes “cut our quarterly review prep time in half”. The workbook's +240 active users and Aurora's 280 → 420 seats cannot establish an exact share of growth. Keep factual errors separate from broken application behavior. Preserve the first result even when the model misses a claim.

**Add one local surprise.** Choose the riskiest changed interaction. Predict a visible outcome, vary one detail, then take the next user action and compare with the ordinary case. For example, leave the search query untouched while renaming a disposable copy and open the hit. A selected scenario can supply this check. Avoid extra model turns for routine exploration.

## Select extra checks

Compare with the last shipped version, including shared callers. A reported failure also triggers its scenario. Run only the affected subcase. Use local checks first. Add a real request only when it answers a question the main turn left open.

| What changed or failed | Read only |
|---|---|
| Import, drop targets, file operations, editor safety, unavailable projects | [Files](SCENARIOS.md#files) |
| Search, citations, OCR, readers, format conversion, MCP tools | [Evidence](SCENARIOS.md#evidence) |
| Drafts, permissions, approvals, streaming, queue or reconnect | [Conversation](SCENARIOS.md#conversation) |
| Project scope, retrieval, model, prompt or writing quality | [Clients](SCENARIOS.md#clients) |
| Scheduling, file references, unattended execution | [Schedules](SCENARIOS.md#schedules) |
| Gallery, wiki, voice, external integrations or environment changes | [Occasional](SCENARIOS.md#occasional) |

At a milestone or on request, sample one neglected scenario. A change to that feature promotes its check into the current run. Human login and installed-package checks remain separate.

## Handoff

Record the tested commit, platform/profile, human checks pending, AI P0 result, one counterexample and its outcome, selected extras and why, and actual Agent requests. Use **pass / fail / blocked / skipped** with reasons. For failures give steps, expected vs observed and one sanitized artifact. Flag lost work, cross-project access or duplicate execution immediately. Carry open questions forward without rerunning the whole suite.
