# Workflow: Design System Architecture

Turn product requirements into clear module boundaries, interfaces, and data flows.

## Steps

1. **Check context**: Read `software-architect/context/system.md` and existing files in `software-architect/specs/`.
2. **Propose clean boundaries**:
   * Identify cohesive modules and single owners for each piece of state.
   * Define interfaces between modules explicitly (inputs, outputs, error cases).
   * Flag any unnecessary layers or premature abstractions.
3. **Write or update the spec** in `software-architect/specs/<system-or-feature>.md`.
4. **Update the dashboard data**: Update `software-architect/assets/architecture.json` with the current modules, dependencies, and status.
5. **Link changed files** in your reply.
