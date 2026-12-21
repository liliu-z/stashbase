# StashBase

**Stop re-explaining your work to AI.**
A local-first desktop workspace that makes real project folders—PDFs, Office
docs, spreadsheets, slides, and Markdown—directly searchable and editable by
Claude, Codex, Antigravity, and other agents.

[![Website](assets/readme/badge-website.svg)](https://stashbase.ai)
[![Latest release](assets/readme/badge-release.svg)](https://github.com/liliu-z/stashbase/releases/latest)
[![License: Apache 2.0](assets/readme/badge-license.svg)](LICENSE)
[![Discord](assets/readme/badge-discord.svg)](https://discord.gg/zsRZH4PTq9)

[![CI tests](https://github.com/liliu-z/stashbase/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/liliu-z/stashbase/actions/workflows/ci.yml)
[![Upstream compatibility audit](https://github.com/liliu-z/stashbase/actions/workflows/upstream-audit.yml/badge.svg?branch=main)](https://github.com/liliu-z/stashbase/actions/workflows/upstream-audit.yml)
[![Templates CDN](https://github.com/liliu-z/stashbase/actions/workflows/modules-publish.yml/badge.svg?branch=main)](https://github.com/liliu-z/stashbase/actions/workflows/modules-publish.yml)

Coding agents work well on plain-text repos, but break down on everyday project
folders full of PDFs, Word docs, spreadsheets, and slide decks that cannot be
grepped directly—while web chat apps lock files and context inside one vendor's
uploads and hidden memory.

StashBase is a free, open-source desktop host that prepares non-searchable local
files for agents, runs direct local keyword search across a project, and lets
you work with **Claude**, **Codex**, **Antigravity**, or the built-in
**StashBase Agent** side by side over the same ordinary folder.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/product-preview-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="assets/readme/product-preview.png" />
  <img alt="StashBase desktop workspace showing a local project folder, AGENTS.md instructions, and multiple AI agents" src="assets/readme/product-preview.png" />
</picture>

## What StashBase Solves

- **Local preparation for non-searchable formats.** Extracts text on demand from
  PDFs (with local OCR for scanned pages), `.docx`, `.xlsx`/`.ods`, and `.pptx`
  into a content-addressed local Markdown cache—so agents can search and read
  them via `search_project` and `read_file` without modifying originals or
  re-running OCR after renames.
- **Direct local search, no index daemon.** Runs bounded keyword grep across
  source files and prepared text inside one project scope (with per-file match
  quotas and PDF line-wrap tolerance)—no embeddings, no index to rebuild, and
  no account or API key required.
- **Project-scoped safety and inline diff review.** Enforces SHA-256 versioned
  atomic writes, realpath confinement (blocking writes to `.git`/`.stashbase`
  across runtimes and MCP), and turn-level Markdown diff tracking so you can
  `Keep` or `Undo` edits inline in `Review`.

```text
Local folder (PDF, DOCX, XLSX, PPTX, Markdown, AGENTS.md)
  │
  ▼
Electron UI ──► Local Node Server
                  ├─ On-demand preparation (PDF/OCR, DOCX, spreadsheets, PPTX) + direct grep
                  ├─ Native agent runtimes (Claude Code / Codex / Antigravity / StashBase Agent)
                  ├─ Project-scoped MCP server (HTTP + stdio) & versioned file transactions
                  └─ Side-by-side document viewer, editor & inline Markdown diff review
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for runtime ownership and module
boundaries, or [Compare tools →](https://stashbase.ai/compare/) for how
StashBase fits alongside ChatGPT/Claude Projects, NotebookLM, Cursor, and
Obsidian.

## How to Start

Start either way—no migration required:

- **Create a new project** — StashBase creates a clean local folder with agent
  rules, context, and workflows, which you can customize in chat or extend with
  optional templates:

  ```text
  my-project/
  ├── AGENTS.md        # How your agent works
  ├── context/         # About your work, notes, and reference files
  ├── workflows/       # Reusable workflows
  ├── client-ops/      # Optional template module
  └── reports/         # Optional template module
  ```

- **Open an existing folder** — Already have a client folder, research library,
  or Obsidian vault on your computer? Open it directly without moving or
  converting files.

### Install

**macOS 12+ (Apple Silicon and Intel)** and **Windows 10+ (x64)** are the
primary platforms. **Linux x86_64** (Debian 12+ / Ubuntu 22.04+) is
community-supported. On Intel Macs, local search and PDF/image text extraction
require macOS 15+; older supported systems can still open projects and edit
files. Agent runtime requirements may vary.

On macOS, install with Homebrew:

```bash
brew install --cask liliu-z/stashbase/stashbase
```

Or download from [stashbase.ai/download](https://stashbase.ai/download/) / [GitHub Releases](https://github.com/liliu-z/stashbase/releases/latest):

| Platform | Download |
|---|---|
| macOS Apple Silicon | `StashBase-*-mac-arm64.dmg` |
| macOS Intel | `StashBase-*-mac-x64.dmg` |
| Windows x64 | [Microsoft Store](https://apps.microsoft.com/detail/9n1z6tb2h2p5) (Recommended, signed MSIX) or `StashBase-*-win-x64.exe` |
| Linux x86_64 | `StashBase-*-linux-amd64.deb` or `.AppImage` |

### First Run

1. **Create a project or open a folder.** Start fresh, open an existing local
   folder, or add one or more modular [Templates](https://stashbase.ai/templates/).
2. **Choose an agent.** Connect **Claude** (Claude Code), **Codex**, or
   **Antigravity** using your existing provider account. No agent set up yet?
   Sign in to use the built-in **StashBase Agent** with free monthly credits
   ([Plus and Pro](https://stashbase.ai/pricing/) add more).
3. **Work beside your files.** Ask your agent to search local documents, cite
   passages, draft updates, or save reusable steps into `workflows/`.
4. **Review edits inline.** After a turn, Chat shows **Changed in this turn**.
   Click **Review** on any edited Markdown file to **Keep** or **Undo** each
   change inside the prose.

## Templates & Documentation

- **[Templates](https://stashbase.ai/templates/)** — Modular starter folders you
  can add to any project:
  - [Client Coordinator](https://stashbase.ai/templates/client-coordinator/) — Track client decisions, open actions, meeting briefs, and weekly updates.
  - [Report Drafter](https://stashbase.ai/templates/report-drafter/) — Draft and verify consistent reports from templates and raw project files.
  - [Research Analyst](https://stashbase.ai/templates/research-analyst/) — Distill PDFs, spreadsheets, and docs into cited notes and comparison tables.
  - [LinkedIn Ghostwriter](https://stashbase.ai/templates/linkedin-posts/) — Turn work notes and rough ideas into LinkedIn posts in your own voice.
- **[Docs](https://stashbase.ai/docs/)** — Guides on
  [Workspaces & Wiki Pages](https://stashbase.ai/docs/workspaces/),
  [Search & Supported Files](https://stashbase.ai/docs/search/),
  [Agents](https://stashbase.ai/docs/agents/), and
  [Local-First Privacy](https://stashbase.ai/docs/local-first/).
- **[Tutorials](https://stashbase.ai/tutorials/)** — Step-by-step workflow
  walkthroughs.

## Your Files and Your Data

Your documents stay in local project folders. Removing a project from StashBase
doesn't delete its files. Browsing, editing, previews, and local keyword search
work without an account or API key. PDF/DOCX extraction, OCR, and spreadsheet/slide
parsing run locally, with optional PDF/OCR components downloaded on first use.
Source PDFs, Word documents (`.docx`), spreadsheets (`.xlsx`, `.ods`), and
presentations (`.pptx`) remain read-only.

Agent conversations send your prompts and relevant context to model services.
Claude, Codex, and Antigravity use your provider accounts; StashBase Agent
connects through StashBase's hosted model gateway, which calls Anthropic
directly for Claude models (default: Claude Haiku 5.5) and uses OpenRouter for
other hosted models.

Packaged builds and source runs share usage statistics and error diagnostics by
default, excluding document and conversation content. You can turn this off in
`Settings → General → Privacy`. See [Usage statistics](docs/usage-statistics.md)
for details.

## Connect External Agents (MCP)

Agents in the built-in Chat connect to StashBase's tools automatically.

To use an external MCP client (such as Claude Desktop), keep StashBase running
and copy the connection configuration from
`Settings → Advanced → External apps (MCP)` into that client. It can read,
search, and edit supported files in the project you explicitly authorize.
([Claude Desktop MCP setup →](https://stashbase.ai/docs/claude-desktop/))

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

StashBase is also an experiment in human-directed, AI-first development.
Humans own product direction and trust decisions; AI helps connect design,
implementation, review, and verification.

Small focused PRs are preferred. Open an issue before larger changes so scope
and direction can be discussed first.

- [Contributing guide](CONTRIBUTING.md): local setup and development.
- [Architecture](ARCHITECTURE.md): ownership, module boundaries, and invariants.
- [Testing](TESTING.md): validation gates, focused suites, and acceptance checks.
- [Code review](REVIEW.md): review methodology and output contract.

## Feedback

[Report an issue](https://github.com/liliu-z/stashbase/issues) or
[join the Discord community](https://discord.gg/zsRZH4PTq9) for support and discussion.

## About

StashBase is an independent open-source project built by
[Bing Wu](https://www.linkedin.com/in/bingwu-cmu/) and
[Li Liu](https://www.linkedin.com/in/cmuliliu/).

Licensed under [Apache 2.0](LICENSE).
