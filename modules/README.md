# StashBase Modules

Modules are pluggable, self-contained writing and research capabilities that users can combine when creating a new StashBase project—select none for a clean starter project, one for a focused workspace, or several to assemble a tailored project.

Contributing a module is the easiest way to become a StashBase contributor: modules are ordinary Markdown workflows, context templates, and optional local HTML dashboards—no Electron or TypeScript changes required.

## How Modules Fit Into a Project

When a user creates a project with one or more modules, StashBase builds a shared project shell at the root and places each module in its own top-level folder:

```text
my-project/
├── AGENTS.md           # Shared rules + `@<dir>/AGENTS.md` links for each module
├── CLAUDE.md           # `@AGENTS.md`
├── README.md           # Unified Project Guide (lists installed modules)
├── context/            # Shared across all modules (me.md + any reference notes)
├── workflows/
│   └── setup.md        # Shared setup, then chains each module's setup
└── linkedin-ghostwriter/ # Example module laid out directly at root
    ├── AGENTS.md
    ├── context/        # Module-specific context
    ├── workflows/      # Module-specific workflows
    └── ...
```

- **Two-tier context:** Shared background and general style belong in the project's top-level `context/me.md` (and any other reference notes in `context/`). Module-specific rules, audience, and material live inside `<dir>/context/` and take precedence for that module's work.
- **Pure user files:** `module.json` and `cover.png` are used for Templates display and assembly only—they are not copied into the user's project.

## Shared Starter Shell (`modules/_base/`) and Onboarding (`modules/onboarding.json`)

The default files for every newly created project (`AGENTS.md`, `CLAUDE.md`, `README.md`, `context/me.md`, `workflows/setup.md`, and any optional empty directories listed in `base.json`) live in `modules/_base/` and are published alongside modules in `modules.json`. Merging updates to `modules/_base/` updates new projects automatically without an app release, while offline project creation falls back to the built-in copy.

`modules/onboarding.json` defines the Step 1 focus options shown in first-run onboarding (`focusOptions`: `id`, `label`, and optional `icon`) and is published into `modules.json` under top-level `onboarding`. Each module declares which focus options it fits inside its own `module.json` (`onboarding.primary`, `onboarding.secondary`, and optional `onboarding.keywords` for note matching), so adding, renaming, or removing a module keeps onboarding recommendations in sync without client code changes.

Supported placeholders inside `modules/_base/` text files:

- `{{PROJECT_NAME}}` — the new project's folder name
- `{{MODULES_SECTION}}` — `@<dir>/AGENTS.md` links in `AGENTS.md`, or the installed modules list in `README.md`
- `{{MODULE_SETUP_SECTION}}` — chained module setup links in `workflows/setup.md`

## Module Structure

Each module lives at `modules/<id>/`:

| File | Required | Purpose |
|---|---|---|
| `module.json` | Yes | Manifest describing the module for Templates and project assembly |
| `AGENTS.md` | Yes | Agent rules and workflow routing for this module |
| `cover.png` (or `.webp`/`.jpg`) | Recommended | 16:9 Templates cover image (≤ 512 KB, not copied to user projects) |
| `workflows/setup.md` | Optional | Module-specific setup questions (skip general identity already in `context/me.md`) |
| `index.html` | Optional | Interactive HTML entry page (opens automatically at project root for standalone `welcome-card` projects) |
| `context/`, `workflows/`, etc. | Optional | Ordinary Markdown folders for this module's work |

### Path Convention Inside `<dir>/AGENTS.md`

Because root `AGENTS.md` links each module with `@<dir>/AGENTS.md`, runtimes like Claude inline `<dir>/AGENTS.md` directly into root `AGENTS.md` while other runtimes read `<dir>/AGENTS.md` on demand. To keep every path unambiguous across all runtimes:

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
  "onboarding": {
    "primary": ["social-content"],
    "secondary": [],
    "keywords": ["linkedin", "post", "ghostwriter"]
  },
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
   - Allowed files: `.md`, `.txt`, `.html`, `.css`, `.js`, `.json`, `.svg`, `.csv`, `.tsv`, `.yaml`, `.yml`, optional small audio assets (`.mp3`, `.m4a`, `.ogg` ≤ 512 KB), plus one cover image (`cover.png` / `cover.webp` / `cover.jpg` ≤ 512 KB).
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

Project creation merges shared workspace shortcuts from `_base/base.json`
(such as `Set me up`) followed by the selected modules' `shortcuts` in selection
order, up to 30 entries, into the new project's root `.shortcuts.json`. Keep
shared workspace prompts in `_base/base.json` and put only module-specific
shortcuts in each module. Keep hidden files out of module directories. Supply
entries such as `{"label":"Post ideas","prompt":"What should I post?"}`. Both
`id` and `prompt` are optional. A missing prompt follows the label. Omit
`shortcuts` to use `quickPrompts` (long prompts keep their full text behind a
shortened label). Use `"shortcuts":[]` to opt out.
