# StashBase Modules

Modules are pluggable, self-contained writing and research capabilities that users can combine when creating a new StashBase project: select none for a clean starter project, one for a focused workspace, or several to assemble a tailored project.

Contributing a module is the easiest way to become a StashBase contributor: modules are ordinary Markdown workflows, context templates, and optional local HTML dashboards, with no Electron or TypeScript changes required.

## How Modules Fit Into a Project

When a user creates a project with one or more modules, StashBase builds a shared project shell at the root and places each module in its own top-level folder:

```text
my-project/
├── AGENTS.md           # Shared project rules (starter placeholders until set up)
└── linkedin-ghostwriter/ # Self-contained module folder at root
    ├── AGENTS.md       # Automatically scanned and loaded at session start
    ├── .shortcuts.json # Module prompt shortcuts (hidden by default)
    └── ...             # Optional module-specific files created as needed
```

- **Two-tier context:** Shared background and reference notes live in `context/` at the project root (created on demand when first saved). Module-specific rules, audience, and material live inside `<dir>/` and take precedence for that module's work.
- **Pure user files:** `module.json` and `cover.png` are used for Templates display and assembly only; they are not copied into the user's project.

## Shared Starter Shell (`modules/_base/`)

The default starter file for every newly created project (`AGENTS.md`, plus optional shared shortcuts or empty directories in `base.json`) lives in `modules/_base/` and is published alongside modules in `modules.json`. Merging updates to `modules/_base/` updates new projects automatically without an app release, while offline project creation falls back to the built-in copy. `context/` and `workflows/` are created on demand when the first file is saved there.

Supported placeholders inside `modules/_base/` text files:

- `{{PROJECT_NAME}}`: the new project's folder name

## Module Structure

Each module lives at `modules/<id>/`:

| File | Required | Purpose |
|---|---|---|
| `module.json` | Yes | Manifest describing the module for Templates and project assembly |
| `AGENTS.md` | Yes | Agent rules and workflow routing for this module |
| `cover.png` (or `.webp`/`.jpg`) | Recommended | 16:9 Templates cover image (≤ 512 KB, not copied to user projects) |
| `index.html` | Optional | Interactive HTML entry page |
| Additional `.md`/data folders | Optional | Ordinary Markdown files or subfolders when a module needs them |

### Path Convention Inside `<dir>/AGENTS.md`

StashBase scans top-level `<dir>/AGENTS.md` files at session start and loads them alongside root project instructions across all runtimes. Because modules stay completely self-contained (deleting `<dir>/` removes the module's instructions and shortcuts with zero residue), keep every path unambiguous across all runtimes:

- Write module paths with the module folder prefix: `<dir>/past-posts/`, `<dir>/plan.md`.
- Reference shared project context at the project root: `context/` (never assuming it is pre-populated).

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

`author` (your preferred display name) is shown quietly in the top-right corner of the template card and at the bottom of the template detail page's **About** section (linked to the optional public `https://` `authorUrl`). Official StashBase modules omit them.

## Guidelines for Pull Requests

1. **Stay atomic and composable:** Focus on one reusable capability (e.g., drafting posts, tracking papers, reviewing proposals) rather than a monolithic profession bundle. Open an issue first if you want to check scope before writing.
2. **Respect the two-tier context model:** Keep module-specific notes inside `<dir>/` and treat root `context/` as optional shared context (never assume it is pre-populated).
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

Optional shared workspace shortcuts from `_base/base.json` (empty by default) are written to the new project's root `.shortcuts.json` when non-empty. Each module's `shortcuts` (up to 30 entries) are written into its own `<dir>/.shortcuts.json` during both new-project creation and adding a template to an existing project, so deleting a module folder removes its shortcuts cleanly without touching the project root. StashBase merges root and top-level module `.shortcuts.json` files when loading shortcuts and routes edits/deletes back to the owning file. Keep hidden files out of module directories. Supply entries such as `{"label":"Post ideas","prompt":"What should I post?"}`. Both `id` and `prompt` are optional. A missing prompt follows the label. Omit `shortcuts` to use `quickPrompts` (long prompts keep their full text behind a shortened label). Use `"shortcuts":[]` to opt out.
