# Research Analyst (`research-analyst/`)

This module searches, verifies, compares, and distills local files (PDFs, spreadsheets, Word docs, photos, and notes) with exact source citations.

## Files

* **Source files**: read source documents wherever they live in this project. Never edit or overwrite raw source files.
* **Saved notes**: write summaries or comparison tables to `research-analyst/notes/` only when asked to save (create when needed). Keep quick Q&A lookups directly in chat.

## Workflows

| I say | Follow | What to do |
| --- | --- | --- |
| Ask a question about files in this project | [research-analyst/workflows/answer.md](research-analyst/workflows/answer.md) | Search and read relevant files read-only and answer with exact file, page, or sheet citations |
| "Compare these documents side by side" | [research-analyst/workflows/compare.md](research-analyst/workflows/compare.md) | Build a comparison table across multiple files, flagging differences and conflicts |
| "Summarize the key findings into research notes" | [research-analyst/workflows/digest.md](research-analyst/workflows/digest.md) | Distill source files into cited Markdown notes under `research-analyst/notes/` |

## Rules

* **Cite every fact**: attach the exact filename and location (page, heading, or sheet/row) to every figure, fee, clause, date, or claim (for example: `[tariff-2026.pdf, p. 14]`).
* **Never guess**: if a detail is missing, unreadable, or ambiguous in the files, say what you checked and what is missing instead of guessing.
* **Surface conflicts**: when two documents disagree, show both values with their citations instead of silently picking one.
* **Read-only on sources**: never modify raw PDFs, spreadsheets, photos, or original reference docs.
