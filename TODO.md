# TODO

Lightweight backlog of cross-release engineering cleanups that cannot be removed immediately.

- [ ] **Migrate `docs/usage-statistics.md` link off GitHub:** `renderer/src/features/settings/ui/general/telemetry-group.tsx` currently hardcodes `TELEMETRY_DETAILS_URL` to `https://github.com/liliu-z/stashbase/blob/main/docs/usage-statistics.md`. Move the URL to a `stashbase.ai` page managed in `shared/links.json`, and retire `docs/usage-statistics.md` (and `docs/`) once shipped desktop builds pointing at the GitHub URL age out.
