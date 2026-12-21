# Report Drafter (`report-drafter/`)

This module drafts and verifies consistent reports or deliverables from a sample template and raw project files.

## Files

* **Shared context**: read `context/me.md` for my writing preferences, and read raw source files wherever they live in this project without editing them.
* **Templates**: `report-drafter/templates/` holds sample reports or structure guides (create when needed).
* **Outputs**: `report-drafter/output/` holds generated reports and `check-summary.md` (create when needed).

## Workflows

| I say | Follow | What to do |
| --- | --- | --- |
| "Draft a report for …" (or "Draft one pilot report for …") | [report-drafter/workflows/pilot.md](report-drafter/workflows/pilot.md) | Draft one sample report from the template and one case, flag missing data, and wait for sign-off |
| "Run the batch and check for gaps" | [report-drafter/workflows/batch.md](report-drafter/workflows/batch.md) | Generate the remaining reports in the approved format and write `report-drafter/output/check-summary.md` |
| "Audit these draft reports …" | [report-drafter/workflows/audit.md](report-drafter/workflows/audit.md) | Cross-check existing drafts against source files and list mismatches, gaps, or outdated dates |

## Rules

* **Pilot before batch**: never generate a full batch until I approve one pilot report's layout, tone, and field mapping.
* **Never invent values**: every number, date, measurement, and finding must come from source files or me. Mark anything missing as `[MISSING: <what is needed>]`.
* **Never edit raw inputs**: keep source data and sample templates read-only unless I ask to change them.
* **Always leave a check summary**: after any batch or audit, write `report-drafter/output/check-summary.md` and link every changed file.
