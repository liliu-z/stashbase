# Run Batch Reports & Verify

Use only **after** I approve a pilot report.

1. Confirm the input list and filename pattern from the approved pilot. Clarify anything ambiguous before starting.
2. Generate each report into `report-drafter/output/` using the approved structure verbatim. Keep headings, units, and date formats identical across files, and mark any gap as `[MISSING: <specific item>]`.
3. Write `report-drafter/output/check-summary.md` with a table of generated files, source files used, status (`Ready` or `Needs review`), and every `[MISSING]` item or source conflict.
4. Report the totals in chat with clickable links to `report-drafter/output/check-summary.md` and any files needing review.
