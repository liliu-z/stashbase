# Contributing

Thanks for helping improve StashBase. Small focused PRs are easiest to review.
For larger changes, open or comment on an issue first so the scope and design
direction can be discussed.

Start with [AGENTS.md](AGENTS.md) for core principles and task routing:
- [ARCHITECTURE.md](ARCHITECTURE.md) — runtime ownership, module map, and cross-module invariants
- [TESTING.md](TESTING.md) — validation gates, focused suites, isolation, onboarding, and release verification
- [REVIEW.md](REVIEW.md) — code review criteria and exploratory verification
- [RELEASE.md](RELEASE.md) — versioning, CI gating, signing, packaging, and publication

## Local Development

Install Node.js 24.11.0+, pnpm, and Python 3.13 with venv support.
On Ubuntu / Debian, also install the native build tools:

```bash
sudo apt install build-essential binutils cmake curl git nasm pkg-config xz-utils
```

```bash
git clone https://github.com/liliu-z/stashbase
cd stashbase
pnpm install
pnpm setup:python

# Build the renderer and run Electron
pnpm build:web
env -u ELECTRON_RUN_AS_NODE pnpm electron

# Development mode
env -u ELECTRON_RUN_AS_NODE pnpm dev
```

The launch commands use POSIX shell syntax to clear an inherited
`ELECTRON_RUN_AS_NODE`. On Windows, clear that variable in your shell before
running `pnpm electron` or `pnpm dev`.

`pnpm dev` rebuilds Electron's main/preload boundary before launching the desktop
and waits for both development servers. Restart it after changing Electron or
shared boundary code so the desktop uses the updated modules.

Source runs share usage statistics under the same Settings privacy switch as
packaged builds, with `app_distribution=source`. To exclude your own development
session, launch with `env -u ELECTRON_RUN_AS_NODE STASHBASE_TELEMETRY_DISABLED=1 pnpm dev`.
This process-only override leaves the saved preference unchanged.

For local PDF and image OCR extraction from this checkout, run
`pnpm setup:python-extract`. To build the independent PDF/OCR component payload,
run `pnpm build:python-sidecar`.

`pnpm count:lines` reports hand-written source lines per area, splitting the
renderer from the host processes and keeping tests and Stories out of the
production totals. It reads the working tree, requires `cloc` (`brew install cloc`),
and fails if a production file falls outside every bucket.

## Debugging

Startup verifies preparation-status storage in application data by writing and
reading back a scratch file and validating the existing status DB/file. A
failed check appears once in the desktop and in server logs; document editing
remains available. `/api/health` reports this startup snapshot under
`preparationStorage` separately from its server-identity `ok` flag. For storage
failures, check application-data permissions and disk space. Preserve damaged
state for diagnosis instead of deleting it automatically.

- Renderer logs: **View -> Toggle Developer Tools**
- Packaged-app server logs (`server.log`): `~/Library/Logs/StashBase/` on macOS,
  `%APPDATA%\StashBase\logs\` on Windows, `~/.config/StashBase/logs/` on Linux
- Useful env vars: `STASHBASE_LOG=debug`, `STASHBASE_PYTHON=/path/to/python`

With `STASHBASE_LOG=debug`, StashBase Agent logs model-catalog and native connection
times, spare-runtime readiness, and each model request's headers, first bytes,
first visible text, and elapsed time. Requests include the profile and turn id;
input/output and cache token counts appear when the gateway supplies them.
These measurements contain no prompt or generated text.

API keys are configured in Settings, not environment variables.

## Development Controls

In development builds, `Cmd/Ctrl+Alt+Shift+D` opens Developer tools for agent
setup and turn simulations and sidebar update previews. These controls are
separate from Settings; production builds do not expose the shortcut.
