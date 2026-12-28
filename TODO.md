# TODO

Lightweight backlog of cross-release engineering cleanups that cannot be removed immediately.

- [ ] **Migrate `docs/usage-statistics.md` link off GitHub:** `renderer/src/features/settings/ui/general/telemetry-group.tsx` currently hardcodes `TELEMETRY_DETAILS_URL` to `https://github.com/liliu-z/stashbase/blob/main/docs/usage-statistics.md`. Move the URL to a `stashbase.ai` page managed in `shared/links.json`, and retire `docs/usage-statistics.md` (and `docs/`) once shipped desktop builds pointing at the GitHub URL age out.
- [ ] **Clean up legacy AppData `opencode/` directory after Pi stabilizes:** `server/pi-import-history.ts` imports `appDataRoot()/opencode/data/opencode/opencode.db` into `pi/sessions/` and writes `.opencode-import-complete`, leaving the legacy `opencode/` directory (typically ~150–200 MB of `home/.npm`, `config/opencode/node_modules`, `cache/`, and `data/`) intact as a rollback/re-import safety net. After ~2 stable Pi releases, add best-effort background cleanup of `appDataRoot()/opencode/` once `.opencode-import-complete` exists (and evaluate retiring the one-time importer itself).
