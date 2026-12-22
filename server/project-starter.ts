/**
 * Creates a brand-new local project folder from the shared starter template
 * (`modules/_base/` fetched live from `modules.json`, falling back seamlessly
 * to the built-in starter when offline), optionally assembled with one or more
 * pluggable modules laid out directly at the project root.
 *
 * Existing folders are never modified or overwritten: creation fails closed
 * with `DESTINATION_EXISTS` when the target path already exists.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SHORTCUTS_FILE_NAME, SHORTCUT_LIMITS, type ShortcutDraftWire } from '../shared/protocols/http/prompt-shortcuts.ts';
import { SCHEDULE_FILE_NAME, SCHEDULED_TASK_LIMITS } from '../shared/protocols/http/scheduled-tasks.ts';
import { parseShortcutsFile, shortcutIdFromLabel } from './prompt-shortcuts.ts';
import { parseScheduleFile } from './scheduled-tasks.ts';
import {
  moduleDirIssue,
  type ModuleManifest,
} from '../shared/module-manifest.ts';
import type {
  ProjectAddModuleErrorCode,
  ProjectCreateErrorCode,
} from '../shared/protocols/http/project.ts';
import type { ProjectCreateSeedWire } from '../shared/protocols/http/onboarding.ts';
import { rememberCopyLocation } from './app-config.ts';
import { resolveWritableUnderAsync } from './file-paths.ts';
import { saveTextFileContent } from './file-save.ts';
import { filesystemPath } from './filesystem-path.ts';
import {
  assertProjectFolderAvailableAsync,
  getFolderHome,
  registerProjectFolderAsync,
  runWithFolderRoot,
  validateFolderName,
} from './folder.ts';
import {
  copyPublishedFile,
  createPublishedDirectory,
  ensurePublishedDirectoryPath,
  publishedPathExists,
  rollbackPublishedEntry,
  writePublishedFile,
  type PublishedEntry,
} from './import-publication.ts';
import { errorMessage, logger } from './log.ts';
import {
  acquireBaseTemplate,
  acquireProjectModules,
  ModuleAcquisitionError,
  type StagedBaseTemplate,
  type StagedProjectModule,
} from './module-archive.ts';
import { withProjectPathLock } from './project-path-lock.ts';
import { syncFolderNow } from './state.ts';
import { readTextSnapshotAsync } from './text-file-transaction.ts';
import { noteTreeChanged } from './watcher.ts';

const log = logger('project-starter');

const TEMPLATE_TEXT_EXTS = new Set(['.md', '.txt', '.html', '.json', '.yaml', '.yml']);

export class StarterProjectError extends Error {
  readonly code: ProjectCreateErrorCode;
  readonly status: number;
  readonly destination?: { directory: boolean; path: string };
  readonly retainedPath?: string;

  constructor(
    message: string,
    code: ProjectCreateErrorCode,
    status: number,
    destination?: { directory: boolean; path: string },
    retainedPath?: string,
  ) {
    super(message);
    this.name = 'StarterProjectError';
    this.code = code;
    this.status = status;
    if (destination) this.destination = destination;
    if (retainedPath) this.retainedPath = retainedPath;
  }
}

export class AddProjectModuleError extends Error {
  readonly code: ProjectAddModuleErrorCode;
  readonly status: number;
  readonly retainedPath?: string;

  constructor(
    message: string,
    code: ProjectAddModuleErrorCode,
    status: number,
    retainedPath?: string,
  ) {
    super(message);
    this.name = 'AddProjectModuleError';
    this.code = code;
    this.status = status;
    if (retainedPath) this.retainedPath = retainedPath;
  }
}

export interface AddProjectModuleDeps {
  acquireModules(
    moduleIds: readonly string[],
    stagingRoot: string,
    signal: AbortSignal,
  ): Promise<StagedProjectModule[]>;
  noteTreeChanged(): void;
  syncFolder(abs: string): Promise<unknown>;
}

const productionAddModuleDeps: AddProjectModuleDeps = {
  acquireModules: acquireProjectModules,
  noteTreeChanged,
  syncFolder: (abs) => syncFolderNow(abs, { reason: 'add_template', fresh: true }),
};

export interface StarterProjectDeps {
  acquireBaseTemplate(
    stagingRoot: string,
    signal: AbortSignal,
  ): Promise<StagedBaseTemplate | null>;
  acquireModules(
    moduleIds: readonly string[],
    stagingRoot: string,
    signal: AbortSignal,
  ): Promise<StagedProjectModule[]>;
  assertAvailable(abs: string): void | Promise<void>;
  folderHome(): string;
  noteTreeChanged(): void;
  register(abs: string): void | Promise<void>;
  rememberLocation(parentAbs: string): void;
  syncFolder(abs: string): Promise<unknown>;
}

const productionDeps: StarterProjectDeps = {
  acquireBaseTemplate,
  acquireModules: acquireProjectModules,
  assertAvailable: assertProjectFolderAvailableAsync,
  folderHome: getFolderHome,
  noteTreeChanged,
  register: registerProjectFolderAsync,
  rememberLocation: rememberCopyLocation,
  syncFolder: (abs) => syncFolderNow(abs, { reason: 'create_project', fresh: true }),
};

function renderAgentsModuleBullet(mod: ModuleManifest): string {
  return `* **${mod.name}** — ${mod.description} @${mod.dir}/AGENTS.md`;
}

function renderAgentsModulesSection(modules: readonly ModuleManifest[]): string {
  if (modules.length === 0) return '';
  return `
## Modules

Each module below lives in its own folder with its own \`AGENTS.md\`. If a module's file is not already expanded in context, read it when my request relates to that module. Shared background lives in [context/me.md](context/me.md) and \`context/\`; module-specific context and rules live inside each module's folder and take precedence for that module's work.

${modules.map(renderAgentsModuleBullet).join('\n')}
`;
}

function renderReadmeModuleEntry(mod: ModuleManifest): string {
  const entryLink = `[${mod.dir}/AGENTS.md](${mod.dir}/AGENTS.md)`;
  const prompts = mod.quickPrompts?.length
    ? `\n  Try saying: ${mod.quickPrompts.map((p) => `\`"${p}"\``).join(' · ')}`
    : '';
  return `* **${mod.name}** (\`${mod.dir}/\`) — ${mod.description}\n  Guide: ${entryLink}${prompts}`;
}

function renderReadmeModulesSection(modules: readonly ModuleManifest[]): string {
  if (modules.length === 0) return '';
  return `
## Modules in this project

${modules.map(renderReadmeModuleEntry).join('\n\n')}
`;
}

function renderModuleSetupBullet(mod: ModuleManifest): string {
  return `* **${mod.name}**: [${mod.dir}/${mod.setup}](../${mod.dir}/${mod.setup})`;
}

function renderModuleSetupSection(modules: readonly ModuleManifest[]): string {
  const setupModules = modules.filter((mod) => Boolean(mod.setup));
  if (setupModules.length === 0) return '';
  return `
## Set up installed modules

After saving your shared context above, walk through each installed module's setup flow in order, skipping anything already answered in [me.md](../context/me.md):

${setupModules.map(renderModuleSetupBullet).join('\n')}
`;
}

function buildSeedBackgroundLines(seed?: ProjectCreateSeedWire): string[] {
  if (!seed) return [];
  const seen = new Set<string>();
  const focusLabels: string[] = [];
  for (const raw of seed.focusAreas) {
    const label = raw.replace(/\s+/g, ' ').trim();
    if (label && !seen.has(label)) {
      seen.add(label);
      focusLabels.push(label);
    }
  }
  const note = seed.note.replace(/\s+/g, ' ').trim();

  const lines: string[] = [];
  if (focusLabels.length > 0) lines.push(`- Focus: ${focusLabels.join(', ')}`);
  if (note) lines.push(`- Notes: ${note}`);
  return lines;
}

function seedMeMarkdown(raw: string, seed?: ProjectCreateSeedWire): string {
  const lines = buildSeedBackgroundLines(seed);
  if (lines.length === 0) return raw;
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const block = `${lines.join(eol)}${eol}`;
  const match = /^## Background\r?\n/m.exec(raw);
  if (!match) {
    const trimmed = raw.trimEnd();
    return `${trimmed}${eol}${eol}## Background${eol}${eol}${block}`;
  }
  const insertAt = match.index + match[0].length;
  const after = raw.slice(insertAt);
  const trailingBlank = after.startsWith('\n') || after.startsWith('\r\n') ? '' : eol;
  return `${raw.slice(0, insertAt)}${eol}${block}${trailingBlank}${after}`;
}

function isStandaloneWelcomeCard(modules: readonly ModuleManifest[]): boolean {
  return modules.length === 1 && modules[0]?.placement === 'welcome-card';
}

function renderFeaturedReadmeMd(
  projectName: string,
  mod: ModuleManifest,
  hasIndexHtml: boolean,
): string {
  const lines: string[] = [`# ${projectName}`, '', mod.description];
  if (hasIndexHtml) {
    lines.push('', 'Open [index.html](index.html) to preview and customize directly.');
  }
  if (mod.quickPrompts?.length) {
    lines.push('', '## Try in chat', '');
    for (const [index, prompt] of mod.quickPrompts.entries()) {
      lines.push(`${index + 1}. **"${prompt}"**`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function renderBaseTemplateText(
  relativePath: string,
  raw: string,
  projectName: string,
  modules: readonly ModuleManifest[],
  seed?: ProjectCreateSeedWire,
): string {
  const normalized = relativePath.replace(/\\/g, '/');
  if (normalized === 'context/me.md') {
    return seedMeMarkdown(raw, seed);
  }
  const agentsModules = renderAgentsModulesSection(modules);
  const readmeModules = renderReadmeModulesSection(modules);
  const moduleSetup = renderModuleSetupSection(modules);
  const modulesValue = normalized === 'AGENTS.md' ? agentsModules : readmeModules;

  let rendered = raw
    .replaceAll('{{PROJECT_NAME}}', projectName)
    .replaceAll('{{MODULES_SECTION}}', modulesValue)
    .replaceAll('{{MODULE_SETUP_SECTION}}', moduleSetup);

  // If a published `_base/AGENTS.md` omitted the placeholder, still ensure
  // selected modules are `@`-linked so module assembly never silently breaks.
  if (normalized === 'AGENTS.md' && agentsModules && !raw.includes('{{MODULES_SECTION}}')) {
    rendered = `${rendered.trimEnd()}\n${agentsModules}`;
  }
  return rendered.replace(/\n{3,}/g, '\n\n');
}

function starterAgentsMd(projectName: string, modules: readonly ModuleManifest[] = []): string {
  const raw = `# Agent Guide

**{{PROJECT_NAME}}** is my workspace. You are my assistant here: help me get my work done and keep this workspace organized.

## How we talk

Talk to me like a person, not a formal report. Be direct, natural, and concise, and reply in the language I write in.

## Workflows

When I give you a task, check \`workflows/\` first and follow any matching workflow.

| I say | Follow | What to do |
| --- | --- | --- |
| Set me up | [workflows/setup.md](workflows/setup.md) | Ask about my goal and background, tailor this workspace's files and structure, and save each answer as we go |
| Share background, preferences, or project facts | [Keeping this workspace](#keeping-this-workspace) | Save it right away and link what changed |

## Keeping this workspace

You keep these files organized and up to date. Do not ask me to edit them by hand. Save each update in the same turn, and end your reply with one short line and a clickable link for every changed file (for example: \`Updated [me.md](context/me.md)\`).

* **About me and my preferences**: save in [me.md](context/me.md) under the matching heading.
* **Standing instructions**: add explicit ongoing rules to [My standing instructions](#my-standing-instructions) below without deleting existing rules.
* **Project notes and reference facts**: save as focused Markdown files directly in \`context/\` (for example \`context/product-notes.md\`), and update them in place as things change.
* **No guessing**: record only what I tell you or what is in these files. When answering from project files, cite the file name and say if something is missing. Ask before overwriting conflicting notes.
{{MODULES_SECTION}}
## My standing instructions

<!-- Add only explicit rules from me that apply going forward. Keep general background and style habits in context/me.md. -->
`;
  return renderBaseTemplateText('AGENTS.md', raw, projectName, modules);
}

const STARTER_CLAUDE_MD = '@AGENTS.md\n';

const STARTER_ME_MD = `# About Me

Say **"Set me up"** in chat to fill this in together, or edit it anytime.

## Background

## Preferences

## Avoid
`;

function starterSetupMd(modules: readonly ModuleManifest[] = []): string {
  const raw = `# Set Me Up

Tailor this workspace to my goal. Ask **one short question at a time**, and skip anything I already answered.

## Questions

1. **Start with the goal:** Ask what I created this project for and what I want to get done here.
2. **Ask only necessary follow-ups** based on my goal (1 to 3 short questions, one per turn):
   * Who I am or my relevant background for this work, if not clear yet.
   * Any important constraints, audience, tone, language, or things to avoid.
   * Stop as soon as you have enough to be helpful.

## Save as we go

Save each answer in the same turn before asking the next question:

* Save background, preferences, and things to avoid in [me.md](../context/me.md).
* Put explicit ongoing rules in [AGENTS.md](../AGENTS.md#my-standing-instructions).
* Save concrete project facts in \`context/\` (one short file per topic).
* If my goal calls for a clear folder or repeatable workflow, set it up cleanly and note it in [AGENTS.md](../AGENTS.md#workflows).
* Ask before replacing anything that conflicts with existing notes.
* End your reply with the next question and a clickable link for each changed file.
{{MODULE_SETUP_SECTION}}
## Wrap up

Once setup is saved, say you are ready and ask what I want to work on first. When I mention a task I do repeatedly, offer to save a workflow for it in \`workflows/\` and add it to [AGENTS.md](../AGENTS.md#workflows).
`;
  return renderBaseTemplateText('workflows/setup.md', raw, '', modules);
}

function starterReadmeMd(projectName: string, modules: readonly ModuleManifest[] = []): string {
  const raw = `# {{PROJECT_NAME}}

## Start here

1. Drop any files you want to work with into this folder and start chatting—or pick a shortcut below the input box.
2. Say **"Set me up"** anytime if you want your agent to ask a few quick questions and save your background in [context/me.md](context/me.md).
{{MODULES_SECTION}}
## Files in this project

* **[AGENTS.md](AGENTS.md)**: Rules your agent follows here (\`CLAUDE.md\` points here too).
* **[context/me.md](context/me.md)**: About you, your preferences, and things to avoid.
* **[workflows/setup.md](workflows/setup.md)**: The setup steps for "Set me up". Put reusable workflows in \`workflows/\`.
`;
  return renderBaseTemplateText('README.md', raw, projectName, modules);
}

const DEFAULT_BASE_SHORTCUTS: readonly ShortcutDraftWire[] = [
  { id: 'set-me-up', label: 'Set me up' },
];

function truncateShortcutLabel(prompt: string): string {
  if (prompt.length <= SHORTCUT_LIMITS.label) return prompt.trim();
  let end = SHORTCUT_LIMITS.label;
  // Never split a UTF-16 surrogate pair at the label boundary.
  const last = prompt.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return prompt.slice(0, end).trim();
}

function moduleShortcutDrafts(mod: ModuleManifest): ShortcutDraftWire[] {
  return (
    mod.shortcuts ??
    (mod.quickPrompts ?? []).map((prompt) => {
      const label = truncateShortcutLabel(prompt);
      return {
        label,
        ...(label !== prompt ? { prompt } : {}),
      };
    })
  );
}

function buildMergedShortcutsJson(
  baseShortcuts: readonly ShortcutDraftWire[],
  modules: readonly ModuleManifest[],
): string | null {
  const moduleDrafts = modules.flatMap<ShortcutDraftWire>(moduleShortcutDrafts);
  const drafts = [...moduleDrafts, ...baseShortcuts].slice(0, SHORTCUT_LIMITS.shortcuts);
  if (!drafts.length) return null;
  const reserved = new Set(drafts.flatMap(item => item.id ? [item.id] : []));
  const used = new Set<string>();
  const shortcuts = drafts.map(item => {
    const id = item.id && !used.has(item.id) ? item.id : shortcutIdFromLabel(item.label, reserved);
    used.add(id);
    reserved.add(id);
    return { ...item, id };
  });
  return JSON.stringify({ shortcuts }, null, 2) + '\n';
}

function buildMergedSchedulesJson(
  modules: readonly ModuleManifest[],
  options?: { standaloneRoot?: boolean },
): string | null {
  const standaloneRoot = options?.standaloneRoot ?? false;
  const tasks: Array<{
    id: string;
    name: string;
    time: string;
    prompt: string;
    files?: string[];
  }> = [];
  for (const mod of modules) {
    for (const schedule of mod.schedules ?? []) {
      tasks.push({
        id: `${mod.id}-${schedule.id}`,
        name: schedule.name,
        time: schedule.time,
        prompt: schedule.prompt,
        ...(schedule.files?.length
          ? { files: schedule.files.map((rel) => (standaloneRoot ? rel : `${mod.dir}/${rel}`)) }
          : {}),
      });
    }
  }
  if (tasks.length === 0) return null;
  return `${JSON.stringify({ tasks }, null, 2)}\n`;
}

async function collectStagedLowerPaths(
  dir: string,
  rel = '',
  files = new Set<string>(),
  dirs = new Map<string, string>(),
): Promise<{ files: Set<string>; dirs: Map<string, string> }> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
    const lower = nextRel.toLowerCase();
    if (entry.isDirectory()) {
      dirs.set(lower, nextRel);
      await collectStagedLowerPaths(path.join(dir, entry.name), nextRel, files, dirs);
    } else if (entry.isFile()) {
      files.add(lower);
    }
  }
  return { files, dirs };
}

function destinationReplaced(name: string, target: string): StarterProjectError {
  return new StarterProjectError(
    `A folder named "${name}" already exists at that location.`,
    'DESTINATION_EXISTS',
    409,
    { directory: true, path: target },
  );
}

function ancestorChain(
  root: PublishedEntry,
  relDir: string,
  dirMap: Map<string, PublishedEntry>,
): PublishedEntry[] {
  const chain: PublishedEntry[] = [root];
  const parts = relDir.split('/').filter(Boolean);
  let prefix = '';
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part;
    const entry = dirMap.get(prefix);
    if (entry) chain.push(entry);
  }
  return chain;
}

async function copyStagedTreeExclusively(
  sourceDir: string,
  root: PublishedEntry,
  dirMap: Map<string, PublishedEntry>,
  targetRelDir: string,
  onReplaced: () => Error,
  onCancelled: () => Error,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    throw onCancelled();
  }
  const parent = targetRelDir
    ? await ensurePublishedDirectoryPath(root, targetRelDir, dirMap, [], onReplaced)
    : root;
  const entries = await fs.promises.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (signal.aborted) {
      throw onCancelled();
    }
    const src = path.join(sourceDir, entry.name);
    const nextRel = targetRelDir ? `${targetRelDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await copyStagedTreeExclusively(src, root, dirMap, nextRel, onReplaced, onCancelled, signal);
    } else if (entry.isFile()) {
      await copyPublishedFile(
        src,
        path.join(parent.path, entry.name),
        parent,
        ancestorChain(root, targetRelDir, dirMap),
        onReplaced,
      );
    }
  }
}

async function writeStagedBaseTemplate(
  base: StagedBaseTemplate,
  root: PublishedEntry,
  dirMap: Map<string, PublishedEntry>,
  projectName: string,
  manifests: readonly ModuleManifest[],
  seed: ProjectCreateSeedWire | undefined,
  signal: AbortSignal,
  rel = '',
): Promise<void> {
  if (signal.aborted) {
    throw new StarterProjectError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
  }
  const onReplaced = () => destinationReplaced(projectName, root.path);
  const current = rel ? path.join(base.stagedDir, rel) : base.stagedDir;
  const entries = await fs.promises.readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    if (signal.aborted) {
      throw new StarterProjectError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
    }
    const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
    const src = path.join(current, entry.name);
    if (entry.isDirectory()) {
      await ensurePublishedDirectoryPath(root, entryRel, dirMap, [], onReplaced);
      await writeStagedBaseTemplate(base, root, dirMap, projectName, manifests, seed, signal, entryRel);
    } else if (entry.isFile()) {
      const parent = rel
        ? await ensurePublishedDirectoryPath(root, rel, dirMap, [], onReplaced)
        : root;
      const dst = path.join(parent.path, entry.name);
      const chain = ancestorChain(root, rel, dirMap);
      if (TEMPLATE_TEXT_EXTS.has(path.extname(entry.name).toLowerCase())) {
        const raw = await fs.promises.readFile(src, 'utf8');
        const rendered = renderBaseTemplateText(entryRel, raw, projectName, manifests, seed);
        await writePublishedFile(dst, rendered, parent, chain, onReplaced);
      } else {
        await copyPublishedFile(src, dst, parent, chain, onReplaced);
      }
    }
  }
  if (!rel) {
    for (const emptyDir of base.manifest.emptyDirs ?? []) {
      await ensurePublishedDirectoryPath(root, emptyDir, dirMap, [], onReplaced);
    }
  }
}

export async function createStarterProject(
  input: {
    location?: string | undefined;
    modules?: readonly string[] | undefined;
    name: string;
    seed?: ProjectCreateSeedWire | undefined;
    signal?: AbortSignal | undefined;
  },
  deps: StarterProjectDeps = productionDeps,
): Promise<{ path: string; modules: readonly string[] }> {
  const signal = input.signal ?? new AbortController().signal;
  const trimmed = input.name.trim();
  const nameIssue = validateFolderName(trimmed);
  if (nameIssue) {
    throw new StarterProjectError(`Invalid project name: ${nameIssue}`, 'INVALID_FOLDER_NAME', 400);
  }

  const moduleIds = Array.from(new Set((input.modules ?? []).map((id) => id.trim()).filter(Boolean)));

  const defaultHome = filesystemPath.absolute(deps.folderHome());
  let parent: string;
  if (input.location && input.location.trim()) {
    const rawLocation = input.location.trim();
    if (!filesystemPath.isAbsolute(rawLocation)) {
      throw new StarterProjectError('Choose an existing folder location.', 'INVALID_LOCATION', 400);
    }
    parent = filesystemPath.absolute(rawLocation);
    if (parent === defaultHome) {
      await fs.promises.mkdir(defaultHome, { recursive: true });
    }
    const stat = await fs.promises.stat(parent).catch(() => null);
    if (!stat?.isDirectory()) {
      throw new StarterProjectError('That location is no longer available.', 'INVALID_LOCATION', 400);
    }
  } else {
    parent = defaultHome;
    await fs.promises.mkdir(defaultHome, { recursive: true });
  }

  const target = filesystemPath.join(parent, trimmed);
  await deps.assertAvailable(target);

  // Check existence before downloading any templates so conflicts fail fast.
  const existingBefore = await fs.promises.stat(target).catch(() => null);
  if (existingBefore) {
    throw new StarterProjectError(
      `A folder named "${trimmed}" already exists at that location.`,
      'DESTINATION_EXISTS',
      409,
      { directory: existingBefore.isDirectory(), path: target },
    );
  }

  let stagingRoot: string | null = null;
  let stagedBase: StagedBaseTemplate | null = null;
  let stagedModules: StagedProjectModule[] = [];
  try {
    stagingRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'stashbase-modules-'));
    const batch = new AbortController();
    const forwardAbort = () => batch.abort(signal.reason);
    if (signal.aborted) batch.abort(signal.reason);
    else signal.addEventListener('abort', forwardAbort, { once: true });
    let firstAcquireError: unknown = null;
    const noteAcquireFailure = (err: unknown) => {
      if (!firstAcquireError) firstAcquireError = err;
      if (!batch.signal.aborted) batch.abort(err);
    };
    try {
      const basePromise = Promise.resolve()
        .then(() => deps.acquireBaseTemplate(stagingRoot!, batch.signal))
        .catch((err: unknown) => {
          noteAcquireFailure(err);
          throw err;
        });
      const modulesPromise = (
        moduleIds.length > 0
          ? Promise.resolve().then(() => deps.acquireModules(moduleIds, stagingRoot!, batch.signal))
          : Promise.resolve([] as StagedProjectModule[])
      ).catch((err: unknown) => {
        noteAcquireFailure(err);
        throw err;
      });
      const [baseSettled, modulesSettled] = await Promise.allSettled([basePromise, modulesPromise]);
      if (signal.aborted) {
        throw new StarterProjectError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
      }
      if (firstAcquireError) throw firstAcquireError;
      if (baseSettled.status === 'rejected') throw baseSettled.reason;
      if (modulesSettled.status === 'rejected') throw modulesSettled.reason;
      stagedBase = baseSettled.value;
      stagedModules = modulesSettled.value;
    } catch (err: unknown) {
      if (err instanceof StarterProjectError) throw err;
      if (err instanceof ModuleAcquisitionError) {
        throw new StarterProjectError(err.message, err.code, err.status);
      }
      throw new StarterProjectError(
        `Could not download the selected modules: ${errorMessage(err)}`,
        'MODULE_DOWNLOAD_FAILED',
        502,
      );
    } finally {
      signal.removeEventListener('abort', forwardAbort);
    }

    const usedDirs = new Set<string>();
    for (const mod of stagedModules) {
      const dirIssue = moduleDirIssue(mod.manifest.dir);
      if (dirIssue) {
        throw new StarterProjectError(
          `Module "${mod.manifest.id}" cannot use folder "${mod.manifest.dir}": ${dirIssue}`,
          'MODULE_CONFLICT',
          400,
        );
      }
      const key = mod.manifest.dir.toLowerCase();
      if (usedDirs.has(key)) {
        throw new StarterProjectError(
          `Selected modules both use the folder "${mod.manifest.dir}".`,
          'MODULE_CONFLICT',
          400,
        );
      }
      usedDirs.add(key);
    }

    if (signal.aborted) {
      throw new StarterProjectError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
    }

    const onReplaced = () => destinationReplaced(trimmed, target);
    let root: PublishedEntry;
    try {
      root = await createPublishedDirectory(target, undefined, [], onReplaced);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        const existing = await fs.promises.stat(target).catch(() => null);
        throw new StarterProjectError(
          `A folder named "${trimmed}" already exists at that location.`,
          'DESTINATION_EXISTS',
          409,
          { directory: existing?.isDirectory() ?? false, path: target },
        );
      }
      throw new StarterProjectError(
        `Could not create the project folder: ${errorMessage(err)}`,
        'CREATE_FAILED',
        500,
      );
    }

    const dirMap = new Map<string, PublishedEntry>();
    try {
      const manifests = stagedModules.map((mod) => mod.manifest);
      const standaloneWelcome = isStandaloneWelcomeCard(manifests);
      const onCreateCancelled = () =>
        new StarterProjectError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);

      if (standaloneWelcome) {
        const mod = stagedModules[0]!;
        const stagedPaths = await collectStagedLowerPaths(mod.stagedDir);
        await copyStagedTreeExclusively(
          mod.stagedDir,
          root,
          dirMap,
          '',
          onReplaced,
          onCreateCancelled,
          signal,
        );
        if (!stagedPaths.files.has('claude.md') && !stagedPaths.dirs.has('claude.md')) {
          await writePublishedFile(path.join(root.path, 'CLAUDE.md'), STARTER_CLAUDE_MD, root, [root], onReplaced);
        }
        if (!stagedPaths.files.has('readme.md') && !stagedPaths.dirs.has('readme.md')) {
          await writePublishedFile(
            path.join(root.path, 'README.md'),
            renderFeaturedReadmeMd(trimmed, mod.manifest, stagedPaths.files.has('index.html')),
            root,
            [root],
            onReplaced,
          );
        }
        if (
          !stagedPaths.files.has('context') &&
          !stagedPaths.files.has('context/me.md') &&
          !stagedPaths.dirs.has('context/me.md')
        ) {
          const contextDirName = stagedPaths.dirs.get('context') ?? 'context';
          const contextDir = await ensurePublishedDirectoryPath(root, contextDirName, dirMap, [], onReplaced);
          let rawMe = STARTER_ME_MD;
          if (stagedBase) {
            const baseMePath = path.join(stagedBase.stagedDir, 'context', 'me.md');
            const baseMe = await fs.promises.readFile(baseMePath, 'utf8').catch(() => null);
            if (baseMe !== null) rawMe = baseMe;
          }
          await writePublishedFile(
            path.join(contextDir.path, 'me.md'),
            seedMeMarkdown(rawMe, input.seed),
            contextDir,
            [root, contextDir],
            onReplaced,
          );
        }
      } else if (stagedBase) {
        await writeStagedBaseTemplate(stagedBase, root, dirMap, trimmed, manifests, input.seed, signal);
      } else {
        const workflowsDir = await ensurePublishedDirectoryPath(root, 'workflows', dirMap, [], onReplaced);
        const contextDir = await ensurePublishedDirectoryPath(root, 'context', dirMap, [], onReplaced);
        await writePublishedFile(path.join(root.path, 'AGENTS.md'), starterAgentsMd(trimmed, manifests), root, [root], onReplaced);
        await writePublishedFile(path.join(root.path, 'CLAUDE.md'), STARTER_CLAUDE_MD, root, [root], onReplaced);
        await writePublishedFile(path.join(root.path, 'README.md'), starterReadmeMd(trimmed, manifests), root, [root], onReplaced);
        await writePublishedFile(
          path.join(contextDir.path, 'me.md'),
          seedMeMarkdown(STARTER_ME_MD, input.seed),
          contextDir,
          [root, contextDir],
          onReplaced,
        );
        await writePublishedFile(path.join(workflowsDir.path, 'setup.md'), starterSetupMd(manifests), workflowsDir, [root, workflowsDir], onReplaced);
      }

      const baseShortcuts = standaloneWelcome
        ? []
        : (stagedBase?.manifest.shortcuts ?? DEFAULT_BASE_SHORTCUTS);
      const shortcutsJson = buildMergedShortcutsJson(baseShortcuts, manifests);
      if (shortcutsJson) {
        await writePublishedFile(path.join(root.path, SHORTCUTS_FILE_NAME), shortcutsJson, root, [root], onReplaced);
      }

      const schedulesJson = buildMergedSchedulesJson(manifests, { standaloneRoot: standaloneWelcome });
      if (schedulesJson) {
        await writePublishedFile(path.join(root.path, '.schedules.json'), schedulesJson, root, [root], onReplaced);
      }

      if (!standaloneWelcome) {
        for (const mod of stagedModules) {
          await copyStagedTreeExclusively(
            mod.stagedDir,
            root,
            dirMap,
            mod.manifest.dir,
            onReplaced,
            onCreateCancelled,
            signal,
          );
        }
      }

      if (signal.aborted) {
        throw new StarterProjectError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
      }

      await deps.register(target);
    } catch (err: unknown) {
      await rollbackPublishedEntry(root);
      if (await publishedPathExists(target)) {
        throw new StarterProjectError(
          'Some files were kept after project creation failed.',
          'CREATE_INCOMPLETE',
          500,
          undefined,
          target,
        );
      }
      if (err instanceof StarterProjectError) throw err;
      throw new StarterProjectError(
        `Could not create the project folder: ${errorMessage(err)}`,
        'CREATE_FAILED',
        500,
      );
    }
  } finally {
    if (stagingRoot) {
      await fs.promises.rm(stagingRoot, { force: true, recursive: true }).catch(() => {});
    }
  }

  try {
    deps.rememberLocation(parent);
  } catch {
    /* Location memory is best effort. */
  }
  deps.noteTreeChanged();
  void Promise.resolve()
    .then(() => deps.syncFolder(target))
    .catch((err: unknown) => log.warn(`createStarterProject: background sync failed for ${target}:`, err));

  return { path: target, modules: moduleIds };
}

/** Appends a block to the end of an existing `## Heading` section (right before
 *  the next `## ` heading or EOF), preserving clean Markdown spacing. */
function appendToMarkdownSection(
  content: string,
  headingPattern: RegExp,
  addition: string,
  separator: '\n' | '\n\n',
): string | null {
  const match = headingPattern.exec(content);
  if (!match) return null;
  const afterHeading = match.index + match[0].length;
  const rest = content.slice(afterHeading);
  const nextHeading = /\n## [^\n]*/u.exec(rest);
  const sectionEnd = nextHeading ? afterHeading + nextHeading.index : content.length;
  const before = content.slice(0, sectionEnd).trimEnd();
  const after = content.slice(sectionEnd).replace(/^\n+/, '');
  return after ? `${before}${separator}${addition}\n\n${after}` : `${before}${separator}${addition}\n`;
}

/** Inserts a whole `## ...` section directly before an anchor heading. */
function insertBeforeMarkdownHeading(
  content: string,
  anchorPattern: RegExp,
  section: string,
): string | null {
  const match = anchorPattern.exec(content);
  if (!match) return null;
  const before = content.slice(0, match.index).trimEnd();
  const after = content.slice(match.index);
  const normalized = section.trim();
  return before ? `${before}\n\n${normalized}\n\n${after}` : `${normalized}\n\n${after}`;
}

function mergeModuleIntoAgentsMd(content: string, mod: ModuleManifest): string {
  if (content.includes(`@${mod.dir}/AGENTS.md`)) return content;
  const bullet = renderAgentsModuleBullet(mod);
  const inExistingSection = appendToMarkdownSection(content, /^## Modules[ \t]*$/m, bullet, '\n');
  if (inExistingSection !== null) return inExistingSection;
  const section = renderAgentsModulesSection([mod]);
  const beforeStanding = insertBeforeMarkdownHeading(
    content,
    /^## My standing instructions[ \t]*$/m,
    section,
  );
  if (beforeStanding !== null) return beforeStanding;
  const trimmed = content.trimEnd();
  return trimmed ? `${trimmed}\n\n${section.trim()}\n` : `${section.trim()}\n`;
}

function minimalAgentsMd(mod: ModuleManifest): string {
  return `# Agent Guide

## Modules

Each module below lives in its own folder with its own \`AGENTS.md\`. If a module's file is not already expanded in context, read it when my request relates to that module.

${renderAgentsModuleBullet(mod)}
`;
}

function mergeModuleIntoReadmeMd(content: string, mod: ModuleManifest): string {
  if (content.includes(`${mod.dir}/AGENTS.md`)) return content;
  const entry = renderReadmeModuleEntry(mod);
  const inExistingSection = appendToMarkdownSection(
    content,
    /^## Modules in this project[ \t]*$/m,
    entry,
    '\n\n',
  );
  if (inExistingSection !== null) return inExistingSection;
  const beforeFiles = insertBeforeMarkdownHeading(
    content,
    /^## Files in this project[ \t]*$/m,
    renderReadmeModulesSection([mod]),
  );
  return beforeFiles ?? content;
}

function mergeModuleIntoSetupMd(content: string, mod: ModuleManifest): string {
  if (!mod.setup) return content;
  if (content.includes(`${mod.dir}/${mod.setup}`)) return content;
  const bullet = renderModuleSetupBullet(mod);
  const inExistingSection = appendToMarkdownSection(
    content,
    /^## Set up installed modules[ \t]*$/m,
    bullet,
    '\n',
  );
  if (inExistingSection !== null) return inExistingSection;
  const beforeWrapUp = insertBeforeMarkdownHeading(
    content,
    /^## Wrap up[ \t]*$/m,
    renderModuleSetupSection([mod]),
  );
  return beforeWrapUp ?? content;
}

function mergeModuleIntoShortcutsJson(
  existingContent: string | null,
  mod: ModuleManifest,
): string | null {
  const drafts = moduleShortcutDrafts(mod);
  if (drafts.length === 0) return null;
  if (existingContent === null) {
    return buildMergedShortcutsJson([], [mod]);
  }
  const parsed = parseShortcutsFile(existingContent);
  if (parsed.problem !== null) return null;
  const usedIds = new Set(parsed.shortcuts.map((item) => item.id));
  const existingKeys = new Set(parsed.shortcuts.map((item) => `${item.label}\0${item.prompt}`));
  const entries = [...parsed.entries];
  let added = 0;
  for (const draft of drafts) {
    if (entries.length >= SHORTCUT_LIMITS.shortcuts) break;
    const effectivePrompt = draft.prompt ?? draft.label;
    const key = `${draft.label}\0${effectivePrompt}`;
    if (existingKeys.has(key)) continue;
    const id = draft.id && !usedIds.has(draft.id) ? draft.id : shortcutIdFromLabel(draft.label, usedIds);
    usedIds.add(id);
    existingKeys.add(key);
    entries.push({ ...draft, id });
    added += 1;
  }
  if (added === 0) return null;
  return `${JSON.stringify({ ...parsed.root, shortcuts: entries }, null, 2)}\n`;
}

function mergeModuleIntoSchedulesJson(
  existingContent: string | null,
  mod: ModuleManifest,
): string | null {
  if (!mod.schedules?.length) return null;
  if (existingContent === null) {
    return buildMergedSchedulesJson([mod]);
  }
  const parsed = parseScheduleFile(existingContent);
  if (parsed.problem !== null) return null;
  const usedIds = new Set(parsed.tasks.map((task) => task.id));
  const entries = [...parsed.entries];
  let added = 0;
  for (const schedule of mod.schedules) {
    if (entries.length >= SCHEDULED_TASK_LIMITS.tasks) break;
    const id = `${mod.id}-${schedule.id}`;
    if (usedIds.has(id)) continue;
    usedIds.add(id);
    entries.push({
      id,
      name: schedule.name,
      time: schedule.time,
      prompt: schedule.prompt,
      ...(schedule.files?.length ? { files: schedule.files.map((rel) => `${mod.dir}/${rel}`) } : {}),
    });
    added += 1;
  }
  if (added === 0) return null;
  return `${JSON.stringify({ ...parsed.root, tasks: entries }, null, 2)}\n`;
}

async function hasConflictingRootEntry(folderRoot: string, dirName: string): Promise<boolean> {
  const direct = await fs.promises.lstat(path.join(folderRoot, dirName)).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  });
  if (direct) return true;
  const entries = await fs.promises.readdir(folderRoot).catch(() => []);
  const lowered = dirName.toLowerCase();
  return entries.some((name) => name.toLowerCase() === lowered);
}

/**
 * Adds a single pluggable template module into an existing registered project
 * folder without overwriting any existing files or directories.
 *
 * Publishes `<folderRoot>/<mod.dir>/` atomically via the publication ledger
 * (rolling back only owned entries on failure/cancellation), then merges
 * companion metadata (`AGENTS.md`, `CLAUDE.md` when absent, starter `README.md`
 * and `workflows/setup.md`, `.shortcuts.json`, and `.schedules.json`) through
 * ordinary versioned text transactions.
 */
export async function addModuleToProject(
  input: {
    folderPath: string;
    moduleId: string;
    signal?: AbortSignal | undefined;
  },
  deps: AddProjectModuleDeps = productionAddModuleDeps,
): Promise<{
  dir: string;
  moduleId: string;
  updatedFiles: string[];
}> {
  const signal = input.signal ?? new AbortController().signal;
  const folderRoot = filesystemPath.absolute(input.folderPath);
  const rootStat = await fs.promises.stat(folderRoot).catch(() => null);
  if (!rootStat?.isDirectory()) {
    throw new AddProjectModuleError('Project folder is no longer available.', 'INVALID_PROJECT', 404);
  }

  let stagingRoot: string | null = null;
  let staged: StagedProjectModule;
  try {
    stagingRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'stashbase-module-add-'));
    try {
      const modules = await deps.acquireModules([input.moduleId], stagingRoot, signal);
      if (signal.aborted) {
        throw new AddProjectModuleError('Adding template was cancelled.', 'ADD_CANCELLED', 499);
      }
      if (!modules[0]) {
        throw new AddProjectModuleError(
          `Module "${input.moduleId}" is no longer available in Templates.`,
          'UNKNOWN_MODULE',
          404,
        );
      }
      staged = modules[0];
    } catch (err: unknown) {
      if (err instanceof AddProjectModuleError) throw err;
      if (err instanceof ModuleAcquisitionError) {
        if (err.code === 'CREATE_CANCELLED') {
          throw new AddProjectModuleError('Adding template was cancelled.', 'ADD_CANCELLED', 499);
        }
        throw new AddProjectModuleError(err.message, err.code, err.status);
      }
      throw new AddProjectModuleError(
        `Could not download the selected template: ${errorMessage(err)}`,
        'MODULE_DOWNLOAD_FAILED',
        502,
      );
    }

    const { manifest } = staged;
    const dirIssue = moduleDirIssue(manifest.dir);
    if (dirIssue) {
      throw new AddProjectModuleError(
        `Template "${manifest.id}" cannot use folder "${manifest.dir}": ${dirIssue}`,
        'MODULE_CONFLICT',
        400,
      );
    }

    const targetDir = await resolveWritableUnderAsync(folderRoot, manifest.dir, 'module directory');
    const onReplaced = () =>
      new AddProjectModuleError(
        `Folder "${manifest.dir}" already exists in this project.`,
        'MODULE_ALREADY_EXISTS',
        409,
      );
    const onCancelled = () =>
      new AddProjectModuleError('Adding template was cancelled.', 'ADD_CANCELLED', 499);

    await withProjectPathLock([{ path: targetDir, kind: 'subtree' }], async () => {
      if (signal.aborted) throw onCancelled();
      await resolveWritableUnderAsync(folderRoot, manifest.dir, 'module directory');
      if (await hasConflictingRootEntry(folderRoot, manifest.dir)) {
        throw onReplaced();
      }
      let moduleRoot: PublishedEntry;
      try {
        moduleRoot = await createPublishedDirectory(targetDir, undefined, [], onReplaced);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
          throw onReplaced();
        }
        throw new AddProjectModuleError(
          `Could not create "${manifest.dir}" in this project: ${errorMessage(err)}`,
          'ADD_FAILED',
          500,
        );
      }
      const dirMap = new Map<string, PublishedEntry>();
      try {
        await copyStagedTreeExclusively(
          staged.stagedDir,
          moduleRoot,
          dirMap,
          '',
          onReplaced,
          onCancelled,
          signal,
        );
        if (signal.aborted) throw onCancelled();
      } catch (err: unknown) {
        await rollbackPublishedEntry(moduleRoot);
        if (await publishedPathExists(targetDir)) {
          throw new AddProjectModuleError(
            `Some files were kept in "${manifest.dir}" after adding the template failed.`,
            'ADD_INCOMPLETE',
            500,
            targetDir,
          );
        }
        if (err instanceof AddProjectModuleError) throw err;
        throw new AddProjectModuleError(
          `Could not copy "${manifest.name}" into this project: ${errorMessage(err)}`,
          'ADD_FAILED',
          500,
        );
      }
    });

    const updatedFiles: string[] = [];
    await runWithFolderRoot(folderRoot, async () => {
      const saveOptional = async (
        relPath: string,
        nextContent: string,
        baseVersion: string,
      ) => {
        try {
          const saved = await saveTextFileContent(relPath, nextContent, { baseVersion });
          if (saved.changed) updatedFiles.push(relPath);
        } catch (err: unknown) {
          log.warn(`addModuleToProject: could not update ${relPath} in ${folderRoot}:`, err);
        }
      };

      try {
        const agentsSnap = await readTextSnapshotAsync('AGENTS.md');
        if (!agentsSnap) {
          await saveOptional('AGENTS.md', minimalAgentsMd(manifest), 'absent');
          const claudeExists = await fs.promises
            .lstat(path.join(folderRoot, 'CLAUDE.md'))
            .then(() => true, () => false);
          if (!claudeExists) {
            await saveOptional('CLAUDE.md', STARTER_CLAUDE_MD, 'absent');
          }
        } else {
          const merged = mergeModuleIntoAgentsMd(agentsSnap.content, manifest);
          if (merged !== agentsSnap.content) {
            await saveOptional('AGENTS.md', merged, agentsSnap.version);
          }
        }
      } catch (err: unknown) {
        log.warn(`addModuleToProject: could not read AGENTS.md in ${folderRoot}:`, err);
      }

      try {
        const readmeSnap = await readTextSnapshotAsync('README.md');
        if (readmeSnap) {
          const merged = mergeModuleIntoReadmeMd(readmeSnap.content, manifest);
          if (merged !== readmeSnap.content) {
            await saveOptional('README.md', merged, readmeSnap.version);
          }
        }
      } catch (err: unknown) {
        log.warn(`addModuleToProject: could not read README.md in ${folderRoot}:`, err);
      }

      if (manifest.setup) {
        try {
          const setupSnap = await readTextSnapshotAsync('workflows/setup.md');
          if (setupSnap) {
            const merged = mergeModuleIntoSetupMd(setupSnap.content, manifest);
            if (merged !== setupSnap.content) {
              await saveOptional('workflows/setup.md', merged, setupSnap.version);
            }
          }
        } catch (err: unknown) {
          log.warn(`addModuleToProject: could not read workflows/setup.md in ${folderRoot}:`, err);
        }
      }

      try {
        const shortcutsSnap = await readTextSnapshotAsync(SHORTCUTS_FILE_NAME);
        const mergedShortcuts = mergeModuleIntoShortcutsJson(
          shortcutsSnap?.content ?? null,
          manifest,
        );
        if (mergedShortcuts !== null) {
          await saveOptional(
            SHORTCUTS_FILE_NAME,
            mergedShortcuts,
            shortcutsSnap?.version ?? 'absent',
          );
        }
      } catch (err: unknown) {
        log.warn(`addModuleToProject: could not read ${SHORTCUTS_FILE_NAME} in ${folderRoot}:`, err);
      }

      if (manifest.schedules?.length) {
        try {
          const schedulesSnap = await readTextSnapshotAsync(SCHEDULE_FILE_NAME);
          const mergedSchedules = mergeModuleIntoSchedulesJson(
            schedulesSnap?.content ?? null,
            manifest,
          );
          if (mergedSchedules !== null) {
            await saveOptional(
              SCHEDULE_FILE_NAME,
              mergedSchedules,
              schedulesSnap?.version ?? 'absent',
            );
          }
        } catch (err: unknown) {
          log.warn(`addModuleToProject: could not read ${SCHEDULE_FILE_NAME} in ${folderRoot}:`, err);
        }
      }
    });

    deps.noteTreeChanged();
    void Promise.resolve()
      .then(() => deps.syncFolder(folderRoot))
      .catch((err: unknown) => log.warn(`addModuleToProject: background sync failed for ${folderRoot}:`, err));

    return {
      dir: manifest.dir,
      moduleId: manifest.id,
      updatedFiles,
    };
  } finally {
    if (stagingRoot) {
      await fs.promises.rm(stagingRoot, { force: true, recursive: true }).catch(() => {});
    }
  }
}
