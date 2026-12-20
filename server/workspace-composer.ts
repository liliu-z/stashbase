/**
 * Deterministic workspace composer that merges downloaded Gallery templates
 * under `modules/<folder>/` into a single unified StashBase workspace with
 * shared root instructions, profile, unified setup, and an HTML hub.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  isSafeModuleRelativePath,
  moduleManifestSchema,
  ONBOARDING_GOAL_LABELS,
  ONBOARDING_INTEREST_LABELS,
  stashbaseModulesManifestSchema,
  type ModuleManifestWire,
  type OnboardingWorkspaceSeedWire,
  type StashbaseInstalledModuleWire,
} from '../shared/protocols/http/onboarding.ts';
import { OnboardingWorkspaceCreateError } from './onboarding-error.ts';
import {
  escapeHtml,
  STARTER_CLAUDE_MD,
  STARTER_COPY_PROMPT_SCRIPT,
  STARTER_HOW_WE_TALK_SECTION,
  STARTER_INDEX_STYLE,
  STARTER_KEEPING_MY_FILES_SECTION,
  STARTER_PROFILE_MD,
  STARTER_SETUP_MD,
  STARTER_STANDING_INSTRUCTIONS_COMMENT,
  STARTER_STANDING_INSTRUCTIONS_HEADING,
  starterAgentsMd,
  starterIndexHtml,
} from './onboarding-starter.ts';

export interface ComposeModuleInput {
  id: string;
  name: string;
  folder: string;
  repo: string;
  description?: string | undefined;
  setupWorkflow?: string | null | undefined;
  dashboard?: string | null | undefined;
}

export interface ComposeWorkspaceOptions {
  workspaceName?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface ComposeWorkspaceResult {
  rootFiles: string[];
  modules: StashbaseInstalledModuleWire[];
}

const MODULES_MANIFEST_FILE = 'stashbase.modules.json';
const MODULE_MANIFEST_FILE = 'stashbase-module.json';

function compositionError(message: string, cause?: unknown): OnboardingWorkspaceCreateError {
  return new OnboardingWorkspaceCreateError(message, 'INVALID_ARCHIVE', 400, {
    ...(cause !== undefined ? { cause } : {}),
    stage: 'composition',
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw new OnboardingWorkspaceCreateError('Workspace creation was cancelled.', 'IMPORT_CANCELLED', 499, {
    stage: 'composition',
  });
}

async function lstatOrNull(target: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(target);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function assertSingleFolderName(folder: string): void {
  if (!folder || folder === '.' || folder === '..' || /[/\\\0]/.test(folder)) {
    throw compositionError(`Invalid module folder name "${folder}".`);
  }
}

async function assertNoSymlinkedPath(baseDir: string, relativePath: string): Promise<fs.Stats | null> {
  if (!isSafeModuleRelativePath(relativePath)) {
    throw compositionError(`Unsafe module path "${relativePath}".`);
  }
  const baseReal = await fs.promises.realpath(baseDir);
  const resolved = path.resolve(baseDir, ...relativePath.split('/'));
  const relCheck = path.relative(baseDir, resolved);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw compositionError(`Module path "${relativePath}" escapes the module folder.`);
  }

  let cursor = baseDir;
  const segments = relativePath.split('/');
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    const stat = await lstatOrNull(cursor);
    if (!stat) return null;
    if (stat.isSymbolicLink()) {
      throw compositionError(`Module path "${relativePath}" cannot reference a symlink.`);
    }
    const real = await fs.promises.realpath(cursor);
    const realRel = path.relative(baseReal, real);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw compositionError(`Module path "${relativePath}" resolves outside the module folder.`);
    }
    if (i < segments.length - 1 && !stat.isDirectory()) {
      throw compositionError(`Module path "${relativePath}" traverses a non-directory entry.`);
    }
    if (i === segments.length - 1) return stat;
  }
  return null;
}

async function readRegularFileIfSafe(
  moduleDir: string,
  relativePath: string,
): Promise<string | null> {
  const stat = await assertNoSymlinkedPath(moduleDir, relativePath);
  if (!stat || !stat.isFile()) return null;
  return await fs.promises.readFile(path.join(moduleDir, ...relativePath.split('/')), 'utf8');
}

function extractMarkdownSummary(markdown: string): {
  heading: string | null;
  firstParagraph: string | null;
} {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let heading: string | null = null;
  const paragraphLines: string[] = [];
  let inCodeFence = false;
  let inComment = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('```')) {
      inCodeFence = !inCodeFence;
      if (paragraphLines.length > 0) break;
      continue;
    }
    if (inCodeFence) continue;

    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    if (line.startsWith('<!--')) {
      if (!line.includes('-->')) inComment = true;
      continue;
    }

    const headingMatch = /^#\s+(.+)$/.exec(line);
    if (headingMatch && !heading) {
      heading = headingMatch[1]!.trim();
      continue;
    }

    if (!line) {
      if (paragraphLines.length > 0) break;
      continue;
    }

    if (
      line.startsWith('#') ||
      line.startsWith('|') ||
      line === '---' ||
      line === '***' ||
      /^[-*]\s+/.test(line) ||
      /^\d+\.\s+/.test(line)
    ) {
      if (paragraphLines.length > 0) break;
      continue;
    }

    paragraphLines.push(line);
  }

  return {
    heading,
    firstParagraph: paragraphLines.length > 0 ? paragraphLines.join(' ').slice(0, 500) : null,
  };
}

function humanizeWorkflowFilename(filename: string): string {
  const stem = filename.replace(/\.md$/i, '').replace(/[-_]+/g, ' ').trim();
  if (!stem) return 'Workflow';
  return stem.charAt(0).toUpperCase() + stem.slice(1);
}

async function resolveModuleMetadata(
  root: string,
  mod: ComposeModuleInput,
): Promise<StashbaseInstalledModuleWire> {
  assertSingleFolderName(mod.folder);
  const moduleDir = path.join(root, 'modules', mod.folder);
  const dirStat = await lstatOrNull(moduleDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw compositionError(`Module directory "modules/${mod.folder}" is missing or invalid.`);
  }

  const manifestStat = await assertNoSymlinkedPath(moduleDir, MODULE_MANIFEST_FILE);
  let parsedManifest: ModuleManifestWire | null = null;
  if (manifestStat) {
    if (!manifestStat.isFile()) {
      throw compositionError(`"${MODULE_MANIFEST_FILE}" in modules/${mod.folder} must be a file.`);
    }
    let rawJson: unknown;
    try {
      const rawText = await fs.promises.readFile(path.join(moduleDir, MODULE_MANIFEST_FILE), 'utf8');
      rawJson = JSON.parse(rawText);
    } catch (err: unknown) {
      throw compositionError(`Invalid JSON in modules/${mod.folder}/${MODULE_MANIFEST_FILE}.`, err);
    }
    const validated = moduleManifestSchema.safeParse(rawJson);
    if (!validated.success) {
      throw compositionError(`Invalid module manifest in modules/${mod.folder}/${MODULE_MANIFEST_FILE}.`);
    }
    parsedManifest = validated.data;

    // Verify all declared manifest paths stay inside the module folder and contain no symlinks.
    const pathsToCheck: Array<string | null | undefined> = [
      parsedManifest.guide,
      parsedManifest.setupWorkflow,
      parsedManifest.dashboard,
      ...(parsedManifest.workflows?.map((entry) => entry.path) ?? []),
    ];
    for (const candidate of pathsToCheck) {
      if (candidate) await assertNoSymlinkedPath(moduleDir, candidate);
    }
  }

  const agentsText = await readRegularFileIfSafe(moduleDir, 'AGENTS.md');
  const agentsSummary = agentsText ? extractMarkdownSummary(agentsText) : { heading: null, firstParagraph: null };
  const readmeStat = agentsText ? null : await assertNoSymlinkedPath(moduleDir, 'README.md');
  const indexStat = await assertNoSymlinkedPath(moduleDir, 'index.html');

  // Derive workflows by convention from `workflows/*.md` when not specified by manifest.
  const derivedWorkflows: Array<{ when: string; path: string }> = [];
  let derivedSetupWorkflow: string | null = null;
  const workflowsDirStat = await assertNoSymlinkedPath(moduleDir, 'workflows');
  if (workflowsDirStat?.isDirectory()) {
    const entries = await fs.promises.readdir(path.join(moduleDir, 'workflows'), {
      withFileTypes: true,
    });
    const mdFiles = entries
      .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && /\.md$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    for (const filename of mdFiles) {
      const rel = `workflows/${filename}`;
      const content = await readRegularFileIfSafe(moduleDir, rel);
      if (content === null) continue;
      if (filename.toLowerCase() === 'setup.md') {
        derivedSetupWorkflow = rel;
        continue;
      }
      const { heading } = extractMarkdownSummary(content);
      derivedWorkflows.push({
        when: (heading ?? humanizeWorkflowFilename(filename)).slice(0, 200),
        path: rel,
      });
    }
  }

  const guide =
    parsedManifest?.guide !== undefined
      ? parsedManifest.guide
      : agentsText !== null
        ? 'AGENTS.md'
        : readmeStat?.isFile()
          ? 'README.md'
          : null;

  for (const fallbackCandidate of [mod.setupWorkflow, mod.dashboard]) {
    if (fallbackCandidate) await assertNoSymlinkedPath(moduleDir, fallbackCandidate);
  }

  const dashboard =
    parsedManifest?.dashboard !== undefined
      ? parsedManifest.dashboard
      : indexStat?.isFile()
        ? 'index.html'
        : mod.dashboard ?? null;

  const setupWorkflow =
    parsedManifest?.setupWorkflow !== undefined
      ? parsedManifest.setupWorkflow
      : derivedSetupWorkflow ?? mod.setupWorkflow ?? null;

  const workflows = parsedManifest?.workflows ?? derivedWorkflows;

  const name = parsedManifest?.name ?? (mod.name.trim() || agentsSummary.heading || mod.folder);
  const description = (
    parsedManifest?.description ??
    agentsSummary.firstParagraph ??
    mod.description ??
    ''
  )
    .trim()
    .slice(0, 500);

  return {
    id: parsedManifest?.id ?? mod.id,
    name: name.slice(0, 200),
    folder: mod.folder,
    repo: mod.repo,
    description,
    guide,
    setupWorkflow,
    workflows,
    dashboard,
  };
}

function formatSeedFacts(seed?: OnboardingWorkspaceSeedWire): {
  interestsLine: string | null;
  goalsLine: string | null;
  noteLine: string | null;
} {
  if (!seed) return { interestsLine: null, goalsLine: null, noteLine: null };

  const interestLabels = seed.interests
    .filter((id) => id !== 'other')
    .map((id) => ONBOARDING_INTEREST_LABELS[id])
    .filter(Boolean);
  const note = seed.otherInterest.trim();
  const goalLabels = seed.goals.map((id) => ONBOARDING_GOAL_LABELS[id]).filter(Boolean);

  return {
    interestsLine: interestLabels.length > 0 ? interestLabels.join(', ') : null,
    goalsLine: goalLabels.length > 0 ? goalLabels.join(', ') : null,
    noteLine: note ? note : null,
  };
}

function buildSeedProfileMd(seed?: OnboardingWorkspaceSeedWire): string {
  const { interestsLine, goalsLine, noteLine } = formatSeedFacts(seed);
  if (!interestsLine && !goalsLine && !noteLine) {
    return STARTER_PROFILE_MD;
  }
  const lines: string[] = [];
  if (interestsLine) lines.push(`- Interested in: ${interestsLine}`);
  if (goalsLine) lines.push(`- Goals: ${goalsLine}`);
  if (noteLine) lines.push(`- Focus note: ${noteLine}`);

  return `# Profile

Who I am and how I like to work. Say **"Set me up"** in Chat to fill this in together, or edit it anytime.

## Background

${lines.join('\n')}

## Working & writing style

## Avoid
`;
}

function extractStandingInstructionsBody(existingAgentsMd: string | null): string {
  if (!existingAgentsMd) {
    return `\n${STARTER_STANDING_INSTRUCTIONS_COMMENT}\n`;
  }
  const normalized = existingAgentsMd.replace(/\r\n/g, '\n');
  const headingIndex = normalized.indexOf(STARTER_STANDING_INSTRUCTIONS_HEADING);
  if (headingIndex < 0) {
    return `\n${STARTER_STANDING_INSTRUCTIONS_COMMENT}\n`;
  }
  const afterHeading = normalized.slice(headingIndex + STARTER_STANDING_INSTRUCTIONS_HEADING.length);
  const nextSectionMatch = /\n##\s+/.exec(afterHeading);
  const body = nextSectionMatch ? afterHeading.slice(0, nextSectionMatch.index) : afterHeading;
  if (!body.trim()) {
    return `\n${STARTER_STANDING_INSTRUCTIONS_COMMENT}\n`;
  }
  return body.endsWith('\n') ? body : `${body}\n`;
}

const WHO_THIS_WORKSPACE_HEADING = '### Who this workspace is for';

function extractExistingWorkspaceForSection(existingAgentsMd: string | null): string | null {
  if (!existingAgentsMd) return null;
  const normalized = existingAgentsMd.replace(/\r\n/g, '\n');
  const headingIndex = normalized.indexOf(WHO_THIS_WORKSPACE_HEADING);
  if (headingIndex < 0) return null;
  const afterHeading = normalized.slice(headingIndex + WHO_THIS_WORKSPACE_HEADING.length);
  const nextSectionMatch = /\n##\s+/.exec(afterHeading);
  const body = (nextSectionMatch ? afterHeading.slice(0, nextSectionMatch.index) : afterHeading).trim();
  return body ? `${WHO_THIS_WORKSPACE_HEADING}\n\n${body}` : null;
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function encodeRelativeHref(relPath: string): string {
  return relPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function buildWorkspaceForLine(
  workspaceName: string,
  seed?: OnboardingWorkspaceSeedWire,
  existingWorkspaceForSection?: string | null,
): string {
  const { interestsLine, goalsLine, noteLine } = formatSeedFacts(seed);
  const intro = `This workspace (**${workspaceName}**) is my local workspace for recurring work. Keep my background, notes, and past work organized here so I don't have to re-explain things across chats.`;
  if (!interestsLine && !goalsLine && !noteLine) {
    return existingWorkspaceForSection ? `${intro}\n\n${existingWorkspaceForSection}` : intro;
  }

  const facts: string[] = [];
  if (interestsLine) facts.push(`- Interested in: ${interestsLine}`);
  if (goalsLine) facts.push(`- Goals: ${goalsLine}`);
  if (noteLine) facts.push(`- Focus note: ${noteLine}`);
  return `${intro}\n\n${WHO_THIS_WORKSPACE_HEADING}\n\n${facts.join('\n')}`;
}

function buildRootAgentsMd(
  workspaceName: string,
  modules: readonly StashbaseInstalledModuleWire[],
  seed: OnboardingWorkspaceSeedWire | undefined,
  standingInstructionsBody: string,
  existingWorkspaceForSection: string | null,
): string {
  if (modules.length === 0) {
    const base = starterAgentsMd(workspaceName);
    const { interestsLine, goalsLine, noteLine } = formatSeedFacts(seed);
    let updated = base;
    if (interestsLine || goalsLine || noteLine || existingWorkspaceForSection) {
      const introLine = `This project (**${workspaceName}**) is my local workspace for recurring work. Keep my background, notes, and past work organized here so I don't have to re-explain things across chats.`;
      updated = updated.replace(
        introLine,
        buildWorkspaceForLine(workspaceName, seed, existingWorkspaceForSection),
      );
    }
    const headingIdx = updated.indexOf(STARTER_STANDING_INSTRUCTIONS_HEADING);
    if (headingIdx >= 0) {
      const prefix = updated.slice(0, headingIdx + STARTER_STANDING_INSTRUCTIONS_HEADING.length);
      return `${prefix}\n${standingInstructionsBody.replace(/^\n+/, '\n')}`;
    }
    return updated;
  }

  const moduleRows = modules
    .map((mod) => {
      const folderCell = `\`modules/${mod.folder}/\``;
      const workflowSummary =
        mod.workflows && mod.workflows.length > 0
          ? mod.workflows.map((entry) => entry.when).join('; ')
          : mod.description || 'Tasks matching this module';
      const guideCell = mod.guide
        ? `[${mod.guide}](modules/${encodeRelativeHref(mod.folder)}/${encodeRelativeHref(mod.guide)})`
        : folderCell;
      return `| ${escapeMarkdownCell(mod.name)} | ${folderCell} | ${escapeMarkdownCell(workflowSummary)} | ${guideCell} |`;
    })
    .join('\n');

  const bodyLead = standingInstructionsBody.startsWith('\n')
    ? standingInstructionsBody
    : `\n${standingInstructionsBody}`;

  return `# Agent Guide

${buildWorkspaceForLine(workspaceName, seed, existingWorkspaceForSection)}

${STARTER_HOW_WE_TALK_SECTION}

## Modules

This workspace combines modular templates under \`modules/\`. Each module keeps its own instructions and domain state while sharing one root profile.

| Module | Folder | Use it when | Guide |
| --- | --- | --- | --- |
${moduleRows}

## Module rules

1. When a task matches a module, read \`modules/<folder>/AGENTS.md\` first and treat that module folder as the root for its relative links and files.
2. Shared facts about the user (background, voice, things to avoid) are recorded ONCE in root \`context/profile.md\`. Module-specific facts stay in that module's own \`context/\`.
3. When running a module's "Set me up", skip any question already answered in root \`context/profile.md\`.
4. Root "My standing instructions" override module instructions.
5. Cross-module tasks may READ across modules but only WRITE inside the owning module (or root for shared profile).
6. Replies link edited files with workspace-root-relative paths.

## How we work

When I give you a task, check if it matches a module above (or a root workflow in \`workflows/\`) and follow its guide.

| I say | Read first | You do |
| --- | --- | --- |
| Set me up | [workflows/setup.md](workflows/setup.md) | Ask shared questions one at a time, save each answer to root \`context/profile.md\`, then offer each module's setup |
| Tell you about myself, my work, or preferences | [Record what I tell you](#record-what-i-tell-you) | Save shared facts to root \`context/\` or my standing instructions right away and link what changed |
| Share past work or examples | \`past-work/\` | Save them intact and note writing or working habits in [profile.md](context/profile.md) |
| Ask to customize this hub or build a dashboard | [index.html](index.html) | Update or replace \`index.html\` to fit how I use this workspace |

Whatever we're doing, record lasting context I share as in [Record what I tell you](#record-what-i-tell-you).

${STARTER_KEEPING_MY_FILES_SECTION}

### Workspace hub

\`index.html\` is a local hub linking to the installed modules and shared workspace files. Leave it as-is unless I ask to update it.

${STARTER_STANDING_INSTRUCTIONS_HEADING}
${bodyLead}`;
}

function buildRootSetupMd(modules: readonly StashbaseInstalledModuleWire[]): string {
  if (modules.length === 0) return STARTER_SETUP_MD;

  const moduleList = modules
    .map((mod) => {
      const target = mod.setupWorkflow ?? mod.guide;
      const link = target
        ? `[${target}](../modules/${encodeRelativeHref(mod.folder)}/${encodeRelativeHref(target)})`
        : `\`../modules/${mod.folder}/\``;
      return `* **${mod.name}** (\`modules/${mod.folder}/\`): follow ${link} and **skip any question already answered in [profile.md](../context/profile.md)**.`;
    })
    .join('\n');

  return `# Set Me Up

Help me tailor this unified workspace to my recurring work. Ask **one short question at a time**, and skip anything my message or saved [profile.md](../context/profile.md) already answers.

## 1. Shared profile questions

Ask these one at a time (skipping anything already filled in):

1. **What are you using this workspace for?** A sentence or two about your recurring work or main focus is enough.
2. **How do you like to work and communicate?** For example: tone, voice, language, level of detail, or anything to avoid. If I'm unsure, use the general rules in [AGENTS.md](../AGENTS.md) and learn from my work later.

### Save each answer before asking the next question

After **each** answer, save everything it gives you in the same turn; don't wait for the remaining questions.

* Update [profile.md](../context/profile.md) with my background, working/writing style, and anything to avoid under the matching headings.
* Put explicit instructions that should apply going forward in the **My standing instructions** section of [AGENTS.md](../AGENTS.md#my-standing-instructions). Preserve the general rules and existing instructions.
* Record concrete project or topic facts in \`context/work/\`, one file per topic or project.
* If an answer conflicts with existing notes, save the non-conflicting parts and ask before replacing the conflict.
* Ask the next question in your reply, then end with one short line and a clickable link (workspace-root-relative) for every changed file.

## 2. Invite past work

After saving the shared profile answers, ask: **Do you have 2–3 examples of past work, notes, or references you'd like me to learn from? You can paste them here or drop files into \`past-work/\`—or skip this for now.**

If I share examples, save each one in \`past-work/\` preserving its original text, note useful style or structural habits in [profile.md](../context/profile.md), and link the saved files.

## 3. Module setups

Once the shared profile is ready, offer to run setup for each installed module (one module at a time, skipping any question already answered in [profile.md](../context/profile.md)):

${moduleList}

When finished, tell me setup is ready and ask what I'd like to work on first.
`;
}

function buildRootIndexHtml(
  workspaceName: string,
  modules: readonly StashbaseInstalledModuleWire[],
): string {
  if (modules.length === 0) return starterIndexHtml(workspaceName);

  const safeName = escapeHtml(workspaceName);
  const moduleCards = modules
    .map((mod) => {
      const safeModName = escapeHtml(mod.name);
      const safeFolder = escapeHtml(`modules/${mod.folder}/`);
      const safeDesc = escapeHtml(mod.description || 'Modular workspace component.');
      const guideHref = mod.guide
        ? `modules/${encodeRelativeHref(mod.folder)}/${encodeRelativeHref(mod.guide)}`
        : null;
      const dashboardHref = mod.dashboard
        ? `modules/${encodeRelativeHref(mod.folder)}/${encodeRelativeHref(mod.dashboard)}`
        : null;

      const links: string[] = [];
      if (guideHref) {
        links.push(
          `<a class="module-link" href="${escapeHtml(guideHref)}">Open guide (${escapeHtml(mod.guide!)})</a>`,
        );
      }
      if (dashboardHref) {
        links.push(
          `<a class="module-link module-link-primary" href="${escapeHtml(dashboardHref)}">Open dashboard</a>`,
        );
      }

      return `        <article class="file-card module-card">
          <div class="file-top">
            <span class="module-title">${safeModName}</span>
            <span class="pill pill-blue">Module</span>
          </div>
          <div class="file-path">${safeFolder}</div>
          <p class="file-desc">${safeDesc}</p>
          ${links.length > 0 ? `<div class="module-links">${links.join('\n            ')}</div>` : ''}
        </article>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeName} — Workspace Hub</title>
<style>
${STARTER_INDEX_STYLE}
  .module-title {
    font-size: 15px;
    font-weight: 600;
    color: var(--text);
  }
  .module-links {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 6px;
  }
  .module-link {
    display: inline-flex;
    align-items: center;
    padding: 4px 10px;
    border-radius: 7px;
    background: var(--surface);
    box-shadow: var(--shadow);
    font-size: 12.5px;
    font-weight: 500;
    transition: background-color 140ms ease;
  }
  .module-link:hover {
    background: var(--hover);
  }
  .module-link-primary {
    background: var(--accent-pill-bg);
    color: var(--accent-pill-fg);
  }
</style>
</head>
<body>
  <div class="banner" aria-hidden="true"></div>
  <main class="page">
    <header class="hero">
      <div class="badge-row">
        <span class="badge-dot" aria-hidden="true"></span>
        <span>StashBase Modular Workspace</span>
      </div>
      <h1>${safeName}</h1>
      <p class="lead">One unified workspace combining ${modules.length} ${modules.length === 1 ? 'module' : 'modules'} with a shared profile and standing rules.</p>
    </header>

    <section class="callout" aria-label="Quick start">
      <div class="callout-copy">
        <p class="callout-title">Start by saying “Set me up” in Chat</p>
        <p class="callout-detail">Your agent will capture your shared profile once in <code>context/profile.md</code>, then offer each module&apos;s setup without repeating answered questions.</p>
      </div>
      <button type="button" class="prompt-chip" id="copy-prompt" aria-label="Copy Set me up prompt">
        <span>“Set me up”</span>
        <span class="hint" id="copy-status">Copy</span>
      </button>
    </section>

    <section class="section" aria-label="Installed modules">
      <div class="section-head">
        <h2>Installed modules</h2>
      </div>
      <div class="files-grid">
${moduleCards}
      </div>
    </section>

    <section class="section" aria-label="Shared workspace files">
      <div class="section-head">
        <h2>Shared workspace files</h2>
      </div>
      <div class="files-grid">
        <a class="file-card" href="AGENTS.md">
          <div class="file-top">
            <span class="file-path">AGENTS.md</span>
            <span class="pill pill-blue">Guide</span>
          </div>
          <p class="file-desc">Module routing rules, shared file conventions, and your standing instructions. <code>CLAUDE.md</code> points here too.</p>
        </a>
        <a class="file-card" href="workflows/setup.md">
          <div class="file-top">
            <span class="file-path">workflows/setup.md</span>
            <span class="pill pill-lavender">Workflow</span>
          </div>
          <p class="file-desc">Unified onboarding setup across your shared profile and installed modules.</p>
        </a>
        <a class="file-card" href="context/profile.md">
          <div class="file-top">
            <span class="file-path">context/profile.md</span>
            <span class="pill pill-green">Shared Profile</span>
          </div>
          <p class="file-desc">Your background, voice, and things to avoid—recorded once and shared by every module.</p>
        </a>
        <a class="file-card" href="stashbase.modules.json">
          <div class="file-top">
            <span class="file-path">stashbase.modules.json</span>
            <span class="pill pill-amber">Registry</span>
          </div>
          <p class="file-desc">Installed module registry used to keep this workspace hub and routing guide in sync.</p>
        </a>
      </div>
    </section>

    <footer class="foot">
      This hub (<code>index.html</code>) works offline and opens natively in StashBase—edit it directly or ask your agent to customize it anytime.
    </footer>
  </main>

  ${STARTER_COPY_PROMPT_SCRIPT}
</body>
</html>
`;
}

/**
 * Compose (or idempotently regenerate) a unified modular workspace at `root`.
 *
 * - Reads each module under `modules/<folder>/` without modifying module files.
 * - Writes `stashbase.modules.json` and regenerates root `AGENTS.md`, `CLAUDE.md`,
 *   `workflows/setup.md`, and `index.html` from `stashbase.modules.json`.
 * - Preserves existing `## My standing instructions`, `context/profile.md`,
 *   `context/work/`, and `past-work/` on re-run.
 */
export async function composeWorkspace(
  root: string,
  modules?: readonly ComposeModuleInput[],
  seed?: OnboardingWorkspaceSeedWire,
  options?: ComposeWorkspaceOptions,
): Promise<ComposeWorkspaceResult> {
  const signal = options?.signal;
  throwIfAborted(signal);

  const manifestPath = path.join(root, MODULES_MANIFEST_FILE);
  let inputModules: readonly ComposeModuleInput[];
  if (modules !== undefined) {
    inputModules = modules;
  } else {
    const existingManifestStat = await lstatOrNull(manifestPath);
    if (existingManifestStat) {
      if (existingManifestStat.isSymbolicLink() || !existingManifestStat.isFile()) {
        throw compositionError(`"${MODULES_MANIFEST_FILE}" must be a regular file.`);
      }
      const parsed = stashbaseModulesManifestSchema.safeParse(
        JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')),
      );
      if (!parsed.success) {
        throw compositionError(`Invalid "${MODULES_MANIFEST_FILE}".`);
      }
      inputModules = parsed.data.modules;
    } else {
      inputModules = [];
    }
  }

  const resolvedModules: StashbaseInstalledModuleWire[] = [];
  for (const mod of inputModules) {
    throwIfAborted(signal);
    resolvedModules.push(await resolveModuleMetadata(root, mod));
  }

  const manifestToWrite = stashbaseModulesManifestSchema.parse({
    version: 1,
    modules: resolvedModules,
  });

  throwIfAborted(signal);
  await fs.promises.mkdir(path.join(root, 'workflows'), { recursive: true });
  await fs.promises.mkdir(path.join(root, 'context', 'work'), { recursive: true });
  await fs.promises.mkdir(path.join(root, 'past-work'), { recursive: true });

  await fs.promises.writeFile(
    manifestPath,
    `${JSON.stringify(manifestToWrite, null, 2)}\n`,
    'utf8',
  );

  // Single source of truth: read back `stashbase.modules.json` to generate root files.
  const manifestRaw = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
  const manifest = stashbaseModulesManifestSchema.parse(manifestRaw);

  const workspaceName = options?.workspaceName?.trim() || path.basename(root) || 'My Workspace';
  const agentsPath = path.join(root, 'AGENTS.md');
  const existingAgentsStat = await lstatOrNull(agentsPath);
  const existingAgents =
    existingAgentsStat && !existingAgentsStat.isSymbolicLink() && existingAgentsStat.isFile()
      ? await fs.promises.readFile(agentsPath, 'utf8')
      : null;
  const standingInstructionsBody = extractStandingInstructionsBody(existingAgents);
  const existingWorkspaceForSection = extractExistingWorkspaceForSection(existingAgents);

  const profilePath = path.join(root, 'context', 'profile.md');
  const existingProfileStat = await lstatOrNull(profilePath);
  if (!existingProfileStat) {
    await fs.promises.writeFile(profilePath, buildSeedProfileMd(seed), 'utf8');
  }

  await fs.promises.writeFile(
    agentsPath,
    buildRootAgentsMd(
      workspaceName,
      manifest.modules,
      seed,
      standingInstructionsBody,
      existingWorkspaceForSection,
    ),
    'utf8',
  );
  await fs.promises.writeFile(path.join(root, 'CLAUDE.md'), STARTER_CLAUDE_MD, 'utf8');
  await fs.promises.writeFile(
    path.join(root, 'workflows', 'setup.md'),
    buildRootSetupMd(manifest.modules),
    'utf8',
  );
  await fs.promises.writeFile(
    path.join(root, 'index.html'),
    buildRootIndexHtml(workspaceName, manifest.modules),
    'utf8',
  );

  return {
    rootFiles: [
      'AGENTS.md',
      'CLAUDE.md',
      'context/profile.md',
      'workflows/setup.md',
      'index.html',
      MODULES_MANIFEST_FILE,
    ],
    modules: manifest.modules,
  };
}
