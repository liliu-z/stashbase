# StashBase Modules

Modules are pluggable, self-contained writing and research capabilities that users can combine when creating a new StashBase project—select none for a clean starter project, one for a focused workspace, or several to assemble a tailored project.

Contributing a module is the easiest way to become a StashBase contributor: modules are ordinary Markdown workflows, context templates, and optional local HTML dashboards—no Electron or TypeScript changes required.

## How Modules Fit Into a Project

When a user creates a project with one or more modules, StashBase builds a shared project shell at the root and places each module in its own top-level folder:

```text
my-project/
├── AGENTS.md           # Shared project rules
├── CLAUDE.md           # `@AGENTS.md`
├── README.md           # Project Guide
├── context/            # Shared across all modules (me.md + any reference notes)
├── workflows/
│   └── setup.md        # Shared setup flow
└── linkedin-ghostwriter/ # Self-contained module folder at root
    ├── AGENTS.md       # Automatically scanned and loaded at session start
    ├── .shortcuts.json # Module prompt shortcuts (hidden by default)
    ├── context/        # Module-specific context
    ├── workflows/      # Module-specific workflows
    └── ...
```

- **Two-tier context:** Shared background and general style belong in the project's top-level `context/me.md` (and any other reference notes in `context/`). Module-specific rules, audience, and material live inside `<dir>/context/` and take precedence for that module's work.
- **Pure user files:** `module.json` and `cover.png` are used for Templates display and assembly only—they are not copied into the user's project.

## Shared Starter Shell (`modules/_base/`)

The default files for every newly created project (`AGENTS.md`, `CLAUDE.md`, `README.md`, `context/me.md`, `workflows/setup.md`, and any optional empty directories listed in `base.json`) live in `modules/_base/` and are published alongside modules in `modules.json`. Merging updates to `modules/_base/` updates new projects automatically without an app release, while offline project creation falls back to the built-in copy.

Supported placeholders inside `modules/_base/` text files:

- `{{PROJECT_NAME}}` — the new project's folder name

## Module Structure

Each module lives at `modules/<id>/`:

| File | Required | Purpose |
|---|---|---|
| `module.json` | Yes | Manifest describing the module for Templates and project assembly |
| `AGENTS.md` | Yes | Agent rules and workflow routing for this module |
| `cover.png` (or `.webp`/`.jpg`) | Recommended | 16:9 Templates cover image (≤ 512 KB, not copied to user projects) |
| `workflows/setup.md` | Optional | Module-specific setup questions (skip general identity already in `context/me.md`) |
| `index.html` | Optional | Interactive HTML entry page |
| `context/`, `workflows/`, etc. | Optional | Ordinary Markdown folders for this module's work |

### Path Convention Inside `<dir>/AGENTS.md`

StashBase scans top-level `<dir>/AGENTS.md` files at session start and loads them alongside root project instructions across all runtimes. Because modules stay completely self-contained (deleting `<dir>/` removes the module's instructions and shortcuts with zero residue), keep every path unambiguous across all runtimes:

- Write module paths with the module folder prefix: `<dir>/workflows/setup.md`, `<dir>/context/strategy.md`.
- Reference shared project context at the project root: `context/me.md` and `context/`.

### `module.json` Schema

```json
{
  "id": "linkedin-ghostwriter",
  "name": "LinkedIn Ghostwriter",
  "category": "writing",
  "description": "Turn work notes and ideas into LinkedIn posts that sound like you.",
  "about": "Plain text introduction. Blank lines separate paragraphs and numbered steps.",
  "dir": "linkedin-ghostwriter",
  "author": "Your Name",
  "authorUrl": "https://github.com/your-handle",
  "setup": "workflows/setup.md",
  "quickPrompts": [
    "What should I post?",
    "Write a LinkedIn post about …"
  ],
  "schedules": []
}
```

`author` (your preferred display name) and `authorUrl` (an optional public `https://` profile or site link) are shown quietly at the bottom of the template detail page's **About** section—never on the Templates shelf cards. Official StashBase modules omit them.

## Guidelines for Pull Requests

1. **Stay atomic and composable:** Focus on one reusable capability (e.g., drafting posts, tracking papers, reviewing proposals) rather than a monolithic profession bundle. Open an issue first if you want to check scope before writing.
2. **Respect the two-tier context model:** Never re-ask the user's general identity if `context/me.md` already has it; store module-specific rules inside `<dir>/context/`.
3. **Keep files lightweight:**
   - Allowed files: `.md`, `.txt`, `.html`, `.css`, `.js`, `.json`, `.svg`, `.csv`, `.tsv`, `.yaml`, `.yml`, plus one cover image (`cover.png` / `cover.webp` / `cover.jpg` ≤ 512 KB).
   - No hidden files (no `.gitkeep`), no symlinks, no binaries/PDFs/videos, and total module size ≤ 1 MB.
   - `dir` must not collide with reserved root names (`context`, `workflows`, `AGENTS.md`, `CLAUDE.md`, `README.md`, `index.html`).
4. **Scheduled tasks start off:** Any optional `schedules` declared in `module.json` are merged into the project's `.schedules.json` switched off by default.

## Validate and Test Locally

```bash
# Validate all modules against the schema and guardrails
pnpm check:modules

# Run StashBase locally pointing Templates & Create Project at your local modules/
STASHBASE_LOCAL_MODULES_DIR="$PWD/modules" pnpm dev
```

### Prompt shortcuts

Shared workspace shortcuts from `_base/base.json` (such as `Set me up`) are written to the new project's root `.shortcuts.json`. Each module's `shortcuts` (up to 30 entries) are written into its own `<dir>/.shortcuts.json` during both new-project creation and adding a template to an existing project, so deleting a module folder removes its shortcuts cleanly without touching the project root. StashBase merges root and top-level module `.shortcuts.json` files when loading shortcuts and routes edits/deletes back to the owning file. Keep shared workspace prompts in `_base/base.json` and put only module-specific shortcuts in each module. Keep hidden files out of module directories. Supply entries such as `{"label":"Post ideas","prompt":"What should I post?"}`. Both `id` and `prompt` are optional. A missing prompt follows the label. Omit `shortcuts` to use `quickPrompts` (long prompts keep their full text behind a shortened label). Use `"shortcuts":[]` to opt out.
