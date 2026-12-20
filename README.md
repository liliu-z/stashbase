# StashBase

**Stop re-explaining your work to AI.**

[![Website](assets/readme/badge-website.svg)](https://stashbase.ai)
[![Latest release](assets/readme/badge-release.svg)](https://github.com/liliu-z/stashbase/releases/latest)
[![License: Apache 2.0](assets/readme/badge-license.svg)](LICENSE)
[![Discord](assets/readme/badge-discord.svg)](https://discord.gg/zsRZH4PTq9)

[![CI tests](https://github.com/liliu-z/stashbase/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/liliu-z/stashbase/actions/workflows/ci.yml)
[![Upstream compatibility audit](https://github.com/liliu-z/stashbase/actions/workflows/upstream-audit.yml/badge.svg?branch=main)](https://github.com/liliu-z/stashbase/actions/workflows/upstream-audit.yml)
[![Templates CDN](https://github.com/liliu-z/stashbase/actions/workflows/modules-publish.yml/badge.svg?branch=main)](https://github.com/liliu-z/stashbase/actions/workflows/modules-publish.yml)

StashBase is a free, open-source desktop workspace for recurring work. Keep your
instructions, templates, and past work in local files, and reuse them with
Claude, Codex, Antigravity, or StashBase Agent for LinkedIn posts, client
updates, and more.

- **See and control your context.** Keep your instructions, templates, and past
  work in ordinary local files you can review and edit, shared across Claude,
  Codex, Antigravity, and StashBase Agent.
- **Let your agent handle the upkeep.** Ask your agent to draft, update project
  notes, and organize material directly in your folder. Open `Review` on any
  edited Markdown document to `Keep` or `Undo` each change inline.
- **Build up resources you can reuse.** Save reusable instructions, slide decks,
  explainer videos, and project dashboards as templates so your agent builds on
  the layout and style you already have instead of starting from scratch.

## Product Preview

https://github.com/user-attachments/assets/ca53d973-4c6f-422d-98af-5cb1da82537e

Follow the step-by-step walkthrough: [How to Build in Public on LinkedIn](https://stashbase.ai/blog/build-in-public-on-linkedin/) · [All Tutorials →](https://stashbase.ai/tutorials/)

## Get Started

**macOS 12+ (Apple Silicon and Intel)** and **Windows 10+ (x64)** are the primary
platforms. Linux x86_64 Debian 12+ / Ubuntu 22.04+ is community-supported.
On Intel Macs, local search and PDF/image text extraction require macOS 15+;
older supported systems can still open projects and edit files. Agent runtime
requirements may vary.

On macOS, install with Homebrew:

```bash
brew install --cask liliu-z/stashbase/stashbase
```

Or [download the latest release](https://github.com/liliu-z/stashbase/releases/latest):

| Platform | Download |
|---|---|
| macOS Apple Silicon | `StashBase-*-mac-arm64.dmg` |
| macOS Intel | `StashBase-*-mac-x64.dmg` |
| Windows x64 | `StashBase-*-win-x64.exe` |
| Linux x86_64 | `StashBase-*-linux-amd64.deb` or `.AppImage` |

### Start a Project

1. **Open a folder or copy a template.** Open an existing local folder, create
   an empty project, or copy a template from [Templates](https://stashbase.ai/templates/).
2. **Choose an agent.** Select Claude, Codex, or Antigravity and complete setup
   with your existing provider account. If you can't use any of them, the
   built-in **StashBase Agent** is available as a fallback. Sign in to StashBase
   for free monthly credits; [Plus and Pro](https://stashbase.ai/pricing/) add more.
3. **Work in Chat.** Ask your agent to draft a LinkedIn post, client update, or
   other recurring piece from your project context, or update your notes when
   details change.
4. **Review edits inline.** Open `Review` on any edited Markdown document to
   `Keep` or `Undo` each change.

Switch between `Chat` and `Documents` to browse your file tree and edit files
directly. Both views share the same project and keep unfinished work when you
switch.

## Tutorials & Templates

- **[Tutorials](https://stashbase.ai/tutorials/)** — Step-by-step walkthroughs
  for real workflows in StashBase, starting with
  [Build in Public on LinkedIn](https://stashbase.ai/blog/build-in-public-on-linkedin/).
- **[Templates](https://stashbase.ai/templates/)** — Explore project templates you
  can combine into StashBase, including
  [LinkedIn Ghostwriter](https://stashbase.ai/templates/linkedin-posts/),
  [Client Coordinator](https://stashbase.ai/templates/client-coordinator/),
  [Report Drafter](https://stashbase.ai/templates/report-drafter/),
  and [Research Analyst](https://stashbase.ai/templates/research-analyst/).

## Your Files and Your Data

Your documents stay in local project folders. Removing a project from StashBase
doesn't delete its files. Browsing, editing, previews, and keyword search work
without an account. PDF and Word text extraction and OCR run locally, with required
components downloaded on first use.

Agent conversations send your prompts and relevant context to model services.
Claude, Codex, and Antigravity use your provider accounts; the StashBase Agent connects
through StashBase's hosted model gateway, which calls Anthropic directly for
Claude models (default: Claude Haiku 5.5) and uses OpenRouter for other hosted models.

Packaged builds and source runs share usage statistics and error diagnostics by default, excluding document
and conversation content. You can turn this off in
`Settings → General → Privacy`. See [Usage statistics](docs/usage-statistics.md) for details.

## Connect External Agents

Agents in the built-in Chat connect to StashBase's tools automatically.

To use an external MCP client, keep StashBase running and copy the connection
configuration from `Settings → Advanced → External apps (MCP)` into that
client. It can read, search, and edit supported files in the project you select.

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
