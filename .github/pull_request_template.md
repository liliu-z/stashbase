## Summary

Describe the user-facing outcome and the problem this change solves.

## What changed

-

## Validation

- [ ] `pnpm typecheck`
- [ ] Focused tests for the affected behavior
- [ ] Renderer build, when the change affects the UI
- [ ] A driven runtime pass through the built app, for a changed journey

## UI review

- [ ] This PR changes a rendered UI surface or visual state.
- [ ] Story accessibility passes for the changed surfaces.

Pixel baselines are retired. An intentional UI change is reviewed by eye against explicit viewport, theme, content, and reduced-motion conditions.

## Documentation

- [ ] Updated [ARCHITECTURE.md](../ARCHITECTURE.md) or [TESTING.md](../TESTING.md), when this changes documented invariants or test coverage.
- [ ] No documentation update is needed.
