# Client Coordinator (`client-ops/`)

This module tracks client decisions, open action items, meeting recaps, and weekly status updates.

## Files

* **Shared context**: read `context/me.md` for my tone and preferences, plus recent project deliverables (such as `reports/output/` or `research/notes/`) when preparing updates.
* **Living tracker**: `client-ops/tracker.md` holds active actions, agreed decisions, and open risks (create on first use; group by client if there are multiple).
* **Notes & updates**: `client-ops/notes/YYYY-MM-DD-<topic>.md` for dated recaps; `client-ops/updates/YYYY-MM-DD-update.md` for weekly updates.

## Workflows

| I say | Follow | What to do |
| --- | --- | --- |
| "Log these meeting notes" (or paste call notes / emails) | [client-ops/workflows/log-notes.md](client-ops/workflows/log-notes.md) | Save a dated recap in `client-ops/notes/` and update `client-ops/tracker.md` in place |
| "Prep a brief for my next client call" | [client-ops/workflows/prep-call.md](client-ops/workflows/prep-call.md) | Pull open actions, recent decisions, and open questions into a one-page call brief |
| "Draft this week's client status update" | [client-ops/workflows/status-update.md](client-ops/workflows/status-update.md) | Draft a send-ready update grounded in real progress and save to `client-ops/updates/` |

## Rules

* **Never invent commitments**: record only decisions, owners, and dates stated in the notes or by me. Mark missing ones as `[owner TBD]` or `[date TBD]`.
* **Keep the tracker current**: update completed actions and changed decisions in `client-ops/tracker.md` instead of piling up stale lists.
* **Ground every update**: base status updates strictly on `client-ops/tracker.md`, saved notes, and real deliverables. Never invent progress or hide blockers.
* **Link every change**: end replies that create or update files with one short line and a clickable link per file.
