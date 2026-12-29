# Upstream Agent CLI Compatibility Audit

Routine compatibility check for the three bring-your-own external Agent CLIs (`claude`, `codex`, `antigravity`). Release notes rarely document internal tool renames, argument schema shifts, installer header changes, or auth-status wording tweaks, so this runbook verifies StashBase's actual integration surface directly against the latest installed CLIs.

## When to Run

- Before a StashBase release or whenever an upstream CLI ships a new minor/major version.
- On a recurring local or scheduled audit cadence (e.g. weekly) to detect breaking upstream changes before users hit them.

## Quick Run (Account-Free)

```bash
pnpm verify:upstream-agents
pnpm verify:external-surfaces
```

Flags (`verify:upstream-agents`):

- `--only=claude,codex,antigravity` — audit a subset of runtimes.
- `--skip-network` — run offline checks only (skip release feeds, installer URLs, and npm SDK lookup).
- `--require-installed` — fail instead of skipping if a selected CLI binary is missing (used in `.github/workflows/upstream-audit.yml`).
- `--live` — also run a 1-turn live tool canary on signed-in runtimes (auto-selects the discovered default model in a disposable temp folder).
- `--json` — emit machine-readable JSON for scheduled jobs or diffing.

In CI, `.github/workflows/upstream-audit.yml` runs both `pnpm verify:upstream-agents --require-installed` (installing the latest official CLIs fresh on `ubuntu-latest`) and `pnpm verify:external-surfaces` daily at `23:37 UTC` (`07:37 CST`, triggered via `workflow_dispatch` by the Cloudflare Cron Worker in `scripts/cloudflare-cron/wrangler.toml`), in parallel as an advisory check during releases (without blocking release drafting on external outages), and on manual `workflow_dispatch`. When `FEISHU_UPSTREAM_AUDIT_WEBHOOK_URL` (or fallback `FEISHU_PATROL_WEBHOOK_URL`) is configured as a GitHub Actions secret, `scripts/notify-upstream-audit-feishu.mjs` posts a daily status digest (`无问题` / `有预警` / `有问题`) to Feishu.

## What `verify:upstream-agents` Verifies

1. **Release feeds & installed version drift** — fetches `AGENT_RELEASE_FEEDS` for Claude, Codex, and Antigravity, confirms the feed format still parses, fails if `--version` returns unparseable output, and reports when the local CLI is behind `latest`.
2. **Official installers** — fetches `install.sh` and `install.ps1` (read-only), validates non-HTML responses, POSIX shell syntax (`bash -n` / `sh -n`), PowerShell installer markers, and StashBase's PowerShell wrapper contract.
3. **Protocol handshake, tool-name drift, MCP & capabilities** — runs `smokeNativeAgentProtocol` plus:
   - **Claude (account-free):** compares installed `@anthropic-ai/claude-agent-sdk` against npm `latest`, runs the **real installed `claude` CLI** against a local fake Anthropic Messages SSE gateway (`ANTHROPIC_BASE_URL`) in production **Auto mapping (`acceptEdits`)** with StashBase's real `PreToolUse` guards, `canUseTool`, and a live inline stdio MCP server (`stashbase_probe`), verifying `.git/HEAD` `Write` denial, `.stashbase/state.json` `Edit` denial, `.env` read confirmation, structural `AskUserQuestion` answer round-trip, ordinary `Write`, live `mcp__stashbase_probe__ping_probe` execution through `canUseTool` (guarding against `[auto_mode_unchecked]` on custom gateways), `setPermissionMode(bypassPermissions -> acceptEdits)`, `supportedModels()` / `supportedCommands()`, `mcp__<server>__<tool>` prefixing, `session_state_changed`, and a **`claude-tool-inventory` drift check** that flags newly added approval-relevant native tool names.
   - **Codex:** verifies `codex app-server --listen stdio://` accepts StashBase's generated `[mcp_servers.*]` `config.toml` keys (`env_vars`, `default_tools_approval_mode`, `approval_mode`) in an isolated temp `CODEX_HOME`, plus JSON-RPC 2.0 `initialize`, and `model/list`, `skills/list`, `thread/list` when signed in.
   - **Antigravity:** validates `agy --help` and `agy acp --help` capability regexes (`usage`, `acp`, `login`, `logout`, `--log-file`), then runs live `agy acp` `initialize` → `session/new` (with `mcpServers`) → asserts `availableModes` contains `'default'` → `session/set_config_option(mode=default)` → checks models & effort levels → `session/close`.
   - **Codex and Antigravity tool diagnostics:** offline wire fixtures exercise native result parsing and classification of command exit codes, permission rejections, failed dynamic tools, and ACP cancellation, including legacy and current field names. These checks run even when the CLI is missing.
4. **Auth status parsing** — runs `claude auth status`, `codex login status`, and `agy usage --output-format json` in the current profile and verifies StashBase classifies the output cleanly (`signed-in` or `signed-out`, never `unknown`), plus isolated temp-home API-key probes (`ANTHROPIC_API_KEY` + `ANTHROPIC_BASE_URL` for Claude, `auth.json` `OPENAI_API_KEY` for Codex, and `modelProvider: "gemini"` with/without `GEMINI_API_KEY` for Antigravity).
5. **Optional `--live` canary** — exercises a 1-turn live run on signed-in Antigravity using the discovered default model in a disposable temp project (workspace write, `.env` permission card, `.git/HEAD` protection).

## What `verify:external-surfaces` Verifies

Account-free check of non-CLI external dependencies and internal hooks (`--skip-network`, `--json`):

1. **Offline dependency contracts** — `shared/telemetry-destination.json` format, installed `electron-updater` private hooks (`MacUpdater.nativeUpdater`, `handleUpdateDownloaded`, `httpExecutor`/`addTimeOutHandler`), and `BUNDLED_OPENCODE_VERSION` sync with `package.json`.
2. **Hosted & CDN surfaces** — `assets.stashbase.ai/modules.json` (plus `base.archive`), `api.stashbase.ai/v1/billing/plans`, `downloads.stashbase.ai/microsoft-store.json`, `SPEECH_MODEL.parts` (HTTP 206 `Range` + exact `Content-Range` & `sizeBytes`), SheetJS CDN tarball reachability, and `shared/links.json` (including Discord invite validity).

## Follow-Up When a Newer Version Appears

1. Update the local CLI (`claude update`, `codex` installer, or `agy update`) and re-run `pnpm verify:upstream-agents` (plus `--live` for signed-in runtimes).
2. If `claude-sdk-npm` reports a newer `@anthropic-ai/claude-agent-sdk`, inspect the diff in `sdk.d.ts` and `sdk-tools.d.ts` for new/renamed native tools, `PermissionMode` values, hook schemas, or elicitation control requests.
3. For any `FAIL`, capture the failing check name, installed CLI version, and raw wire difference, then fix the corresponding adapter and extend its unit test before release.
