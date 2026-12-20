# Workflow: Record ADR & Review Architecture

Document key technical decisions and audit module boundaries for coupling or over-engineering.

## Steps

1. **For a new decision (ADR)**:
   * Write `software-architect/decisions/ADR-NNN-<slug>.md` with: Context, Options Considered, Decision, and Consequences.
   * Add the ADR summary to `software-architect/assets/architecture.json`.
2. **For an architecture review**:
   * Inspect `software-architect/specs/` and any referenced code/files in the workspace.
   * Check for duplicated rules, leaky abstractions, circular dependencies, and unclear failure recovery.
   * Present concrete simplifications before suggesting new layers.
3. **Link changed files** in your reply.
