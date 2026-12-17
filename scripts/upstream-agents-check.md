# Upstream Agent CLI Compatibility Audit

Routine compatibility check for the three bring-your-own external Agent CLIs (`claude`, `codex`, `antigravity`). Release notes rarely document internal tool renames, argument schema shifts, installer header changes, or auth-status wording tweaks, so this runbook verifies StashBase's actual integration surface directly against the latest installed CLIs.

## When to Run

- Before a StashBase release or whenever an upstream CLI ships a new minor/major version.
- On a recurring local or scheduled audit cadence (e.g. weekly) to detect breaking upstream changes before users hit them.

## Quick Run (Account-Free)

```bash
pnpm verify:upstream-agents
```

Flags:

- `--only=claude,codex,antigravity` — audit a subset of runtimes.
- `--skip-network` — run offline checks only (skip release feeds, installer URLs, and npm SDK lookup).
- `--live` — also run a 1-turn live tool canary on signed-in runtimes (uses the cheapest model and low effort in a disposable temp folder).
- `--json` — emit machine-readable JSON for scheduled jobs or diffing.

## What the Audit Verifies

1. **Release feeds & installed version drift** — fetches `AGENT_RELEASE_FEEDS` for Claude, Codex, and Antigravity and confirms the feed format still parses and whether the local CLI is behind `latest`.
2. **Official installers** — fetches `install.sh` and `install.ps1` (read-only), validates POSIX shell syntax (`bash -n` / `sh -n`), and checks StashBase's PowerShell wrapper contract.
3. **Protocol handshake & capabilities** — runs `smokeNativeAgentProtocol` plus:
   - **Antigravity:** live `agy acp` `initialize` → `session/new` → `session/close` (`protocolVersion`, `systemPrompt.append`, `configOptions`, `models`, `availableModes`).
   - **Codex:** live `codex app-server --listen stdio://` JSON-RPC 2.0 `initialize` (and `model/list` when signed in).
   - **Claude (account-free):** compares installed `@anthropic-ai/claude-agent-sdk` against npm `latest`, and runs the **real installed `claude` CLI** against a local fake Anthropic Messages SSE gateway (`ANTHROPIC_BASE_URL`) with StashBase's real `PreToolUse` guards and `canUseTool`, verifying `.git/HEAD` denial, `.stashbase/state.json` denial, `.env` read confirmation, ordinary `Write`, and clean turn settlement with zero account or API cost.
4. **Auth status parsing** — runs `claude auth status`, `codex login status`, and `agy usage --output-format json` and verifies StashBase classifies the output cleanly (`signed-in` or `signed-out`, never `unknown`).
5. **Optional `--live` canary** — exercises a 1-turn live run on signed-in runtimes in a disposable temp project (workspace write, `.env` permission card, `.git/HEAD` protection).

## Follow-Up When a Newer Version Appears

1. Update the local CLI (`claude update`, `codex` installer, or `agy update`) and re-run `pnpm verify:upstream-agents` (plus `--live` for signed-in runtimes).
2. If `claude-sdk-npm` reports a newer `@anthropic-ai/claude-agent-sdk`, inspect the diff in `sdk.d.ts` and `sdk-tools.d.ts` for new/renamed native tools, `PermissionMode` values, hook schemas, or elicitation control requests.
3. For any `FAIL`, capture the failing check name, installed CLI version, and raw wire difference, then fix the corresponding adapter and extend its unit test before release.
