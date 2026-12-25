# StashBase

**Stop re-explaining your work to AI.**
Let Claude and other agents search and work with the files on your computer.

[![Website](assets/readme/badge-website.svg)](https://stashbase.ai)
[![Latest release](https://img.shields.io/github/v/release/liliu-z/stashbase?label=Release&color=0969da)](https://github.com/liliu-z/stashbase/releases/latest)
[![License: Apache 2.0](assets/readme/badge-license.svg)](LICENSE)
[![Discord](assets/readme/badge-discord.svg)](https://discord.gg/zsRZH4PTq9)

StashBase is a free, open-source desktop app that turns any local folder into a
shared workspace for your AI agents:

- **Let agents read and search your documents.** Locally extracts PDFs (with
  OCR for scanned pages) and `.docx`, parses `.xlsx`/`.ods` and `.pptx`, and
  transcribes local audio/video recordings on demand so agents can read and
  search them while leaving the original files untouched.
- **Bring your own agents.** Connect your existing **Claude**, **Codex**, or
  **Antigravity** accounts to the same folder and switch between them anytime,
  or use the built-in **StashBase Agent**.
- **View files and edits beside chat.** Preview project files next to the
  conversation, edit Markdown directly, and inspect what changed after each
  turn.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/product-preview-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="assets/readme/product-preview.png" />
  <img alt="StashBase desktop workspace showing a local project folder, AGENTS.md instructions, and multiple AI agents" src="assets/readme/product-preview.png" />
</picture>

## Get Started

Download StashBase for macOS, Windows, or Linux at
**[stashbase.ai/download](https://stashbase.ai/download/)** (or from
[GitHub Releases](https://github.com/liliu-z/stashbase/releases/latest)).

### Start a Project

1. **Create a new project or open an existing folder.** Open any existing local
   folder (such as a client folder, research library, or Obsidian vault) with
   zero migration, or create a new project with a starter `AGENTS.md` you can
   customize in chat and extend with self-contained [Templates](https://stashbase.ai/templates/)
   (folders like `context/` and `workflows/` are created on demand):

   ```text
   my-project/
   ├── AGENTS.md        # Shared project rules (customized in chat)
   ├── client-tracker/  # Optional template module
   └── document-qa/     # Optional template module
   ```

2. **Choose an agent.** Connect **Claude** (Claude Code), **Codex**, or
   **Antigravity** using your existing provider account, or sign in to use the
   built-in **StashBase Agent** (free monthly credits; [Plus and Pro](https://stashbase.ai/pricing/)
   plans available).
3. **Work beside your files.** Ask your agent to search local documents, cite
   passages, draft updates, save shared notes in `context/`, or save reusable
   steps into `workflows/`.
4. **Review edits inline.** After a turn, Chat shows **Files changed during this
   turn**. Click **Review** on any edited Markdown file to **Keep** or **Undo**
   each change inside the prose.

Wondering how StashBase compares with Claude Code CLI, Cursor, NotebookLM, or
Obsidian? See [Compare tools](https://stashbase.ai/compare/).

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/readme/architecture-light.svg" />
  <img alt="StashBase runtime architecture diagram showing Electron desktop app, local Node server, local extractors, agent runtimes, local storage, and external model services" src="assets/readme/architecture-light.svg" />
</picture>

- **Shared local Node server:** One host process serves all open Electron
  windows over local HTTP and WebSocket, manages native agent runtimes, and
  exposes project-scoped MCP over HTTP and stdio.
- **Clean project folders:** Extracted PDF/DOCX text, local media transcripts,
  and runtime state stay in app data cache, keeping your folder free of hidden
  files and original documents read-only.
- **Direct local search:** Keyword search runs directly over project files and
  prepared text with no indexing step, background index daemon, or cloud sync.

See [ARCHITECTURE.md](ARCHITECTURE.md) for runtime ownership, module
boundaries, and cross-module invariants.

## Connect External Agents (MCP)

Agents in the built-in Chat connect to StashBase's tools automatically.

To use an external MCP client (such as Claude Desktop), keep StashBase running
and copy the connection configuration from
`Settings → Advanced → External apps (MCP)` into that client. It can read,
search, and edit supported files in the project you explicitly authorize.
([Claude Desktop MCP setup →](https://stashbase.ai/docs/claude-desktop/))

## Your Files and Your Data

Your documents stay in local project folders. Removing a project from StashBase
doesn't delete its files. Browsing, editing, previews, and local keyword search
work without an account or API key. PDF/DOCX extraction, OCR, spreadsheet/slide
parsing, and on-demand audio/video transcription run locally (optional PDF/OCR
and speech/FFmpeg components download on first use), and original files stay
read-only.

Agent conversations send your prompts and relevant context to model services.
Claude, Codex, and Antigravity use your provider accounts; StashBase Agent
connects through StashBase's hosted model gateway, which calls Anthropic
directly for Claude models (default: Claude Haiku 5.5) and uses OpenRouter for
other hosted models.

Packaged builds and source runs share usage statistics and error diagnostics by
default, excluding document and conversation content. You can turn this off in
`Settings → General → Privacy`. See [Usage statistics](docs/usage-statistics.md)
for details.

## Build From Source

Install Node.js 24.11.0+, pnpm, and Python 3.13 with venv support.
See [Local Development](CONTRIBUTING.md#local-development) for platform dependencies.

```bash
git clone https://github.com/liliu-z/stashbase
cd stashbase
pnpm install
pnpm setup:python

env -u ELECTRON_RUN_AS_NODE pnpm dev
```

The launch command above uses POSIX shell syntax to clear an inherited
`ELECTRON_RUN_AS_NODE`. On Windows, clear that variable in your shell before
running `pnpm dev`.

See [Contributing](CONTRIBUTING.md) for OCR setup, testing, and release guidance.

## Contributing

[![CI tests](https://github.com/liliu-z/stashbase/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/liliu-z/stashbase/actions/workflows/ci.yml)
[![Upstream compatibility audit](https://github.com/liliu-z/stashbase/actions/workflows/upstream-audit.yml/badge.svg?branch=main)](https://github.com/liliu-z/stashbase/actions/workflows/upstream-audit.yml)
[![Templates CDN](https://github.com/liliu-z/stashbase/actions/workflows/modules-publish.yml/badge.svg?branch=main)](https://github.com/liliu-z/stashbase/actions/workflows/modules-publish.yml)

StashBase is also an experiment in human-directed, AI-first development.
Humans own product direction and trust decisions; AI helps connect design,
implementation, review, and verification.

Small focused PRs are preferred. Open an issue before larger changes so scope
and direction can be discussed first.

- [Contributing guide](CONTRIBUTING.md): local setup and development.
- [Architecture](ARCHITECTURE.md): ownership, module boundaries, and invariants.
- [Testing](TESTING.md): validation gates, focused suites, and acceptance checks.
- [Code review](REVIEW.md): review methodology and output contract.

## Support & Feedback

- **Questions and discussion:** [Join the Discord community](https://discord.gg/zsRZH4PTq9)
- **Bugs and feature requests:** [Open a GitHub issue](https://github.com/liliu-z/stashbase/issues)

## About

StashBase is an independent open-source project built by
[Bing Wu](https://www.linkedin.com/in/bingwu-cmu/) and
[Li Liu](https://www.linkedin.com/in/cmuliliu/).

Licensed under [Apache 2.0](LICENSE).
