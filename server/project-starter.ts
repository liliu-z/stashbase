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
import {
  moduleDirIssue,
  type ModuleManifest,
} from '../shared/module-manifest.ts';
import type { ProjectCreateErrorCode } from '../shared/protocols/http/project.ts';
import { rememberCopyLocation } from './app-config.ts';
import { filesystemPath } from './filesystem-path.ts';
import {
  assertProjectFolderAvailableAsync,
  getFolderHome,
  registerProjectFolderAsync,
  validateFolderName,
} from './folder.ts';
import { errorMessage, logger } from './log.ts';
import {
  acquireBaseTemplate,
  acquireProjectModules,
  ModuleAcquisitionError,
  type StagedBaseTemplate,
  type StagedProjectModule,
} from './module-archive.ts';
import { syncFolderNow } from './state.ts';
import { noteTreeChanged } from './watcher.ts';

const log = logger('project-starter');

const TEMPLATE_TEXT_EXTS = new Set(['.md', '.txt', '.html', '.json', '.yaml', '.yml']);

export class StarterProjectError extends Error {
  readonly code: ProjectCreateErrorCode;
  readonly status: number;
  readonly destination?: { directory: boolean; path: string };

  constructor(
    message: string,
    code: ProjectCreateErrorCode,
    status: number,
    destination?: { directory: boolean; path: string },
  ) {
    super(message);
    this.name = 'StarterProjectError';
    this.code = code;
    this.status = status;
    if (destination) this.destination = destination;
  }
}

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

function renderAgentsModulesSection(modules: readonly ModuleManifest[]): string {
  if (modules.length === 0) return '';
  return `
## Modules

Each module below lives in its own folder with its own \`AGENTS.md\`. If a module's file is not already expanded in context, read it when my request relates to that module. Shared background lives in [context/profile.md](context/profile.md) and \`context/work/\`; module-specific context and rules live inside each module's folder and take precedence for that module's work.

${modules
  .map((mod) => `* **${mod.name}** — ${mod.description} @${mod.dir}/AGENTS.md`)
  .join('\n')}
`;
}

function renderReadmeModulesSection(modules: readonly ModuleManifest[]): string {
  if (modules.length === 0) return '';
  return `
## Modules in this project

${modules
  .map((mod) => {
    const entryLink = mod.dashboard
      ? `[${mod.dir}/${mod.dashboard}](${mod.dir}/${mod.dashboard}) · [${mod.dir}/AGENTS.md](${mod.dir}/AGENTS.md)`
      : `[${mod.dir}/AGENTS.md](${mod.dir}/AGENTS.md)`;
    const prompts = mod.quickPrompts?.length
      ? `\n  Try saying: ${mod.quickPrompts.map((p) => `\`"${p}"\``).join(' · ')}`
      : '';
    return `* **${mod.name}** (\`${mod.dir}/\`) — ${mod.description}\n  Guide: ${entryLink}${prompts}`;
  })
  .join('\n\n')}
`;
}

function renderModuleSetupSection(modules: readonly ModuleManifest[]): string {
  const setupModules = modules.filter((mod) => Boolean(mod.setup));
  if (setupModules.length === 0) return '';
  return `
## Set up installed modules

After saving the shared profile above, walk through each installed module's setup flow in order, skipping anything already answered in [profile.md](../context/profile.md):

${setupModules
  .map((mod) => `* **${mod.name}**: [${mod.dir}/${mod.setup}](../${mod.dir}/${mod.setup})`)
  .join('\n')}
`;
}

function renderBaseTemplateText(
  relativePath: string,
  raw: string,
  projectName: string,
  modules: readonly ModuleManifest[],
): string {
  const normalized = relativePath.replace(/\\/g, '/');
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

This project (**{{PROJECT_NAME}}**) is my local workspace for recurring work. Keep my background, preferences, and ongoing work notes organized here so I don't have to re-explain things across chats.

## How we talk

Talk to me like a thoughtful collaborator, not like you're writing a formal report:

* Lead with the point. Keep replies concise and clear, no unnecessary warm-up.
* Keep it natural. Don't break a short answer into heavy headings or lists when plain prose works better.
* Be direct and honest. If you disagree or see a gap, say so without flattering me.
* Ask only when you truly need my answer to move forward—or during setup, where you ask one short question at a time.
* Reply in the language I write to you in.

## How we work

When I give you a task, check if there is a matching workflow in \`workflows/\` and follow it.

| I say | Read first | You do |
| --- | --- | --- |
| Set me up | [workflows/setup.md](workflows/setup.md) | Ask about my work and preferences one question at a time and save each answer |
| Tell you about myself, my work, or preferences | [Record what I tell you](#record-what-i-tell-you) | Save it to \`context/\` or my standing instructions right away and link what changed |

Whatever we're doing, record lasting context I share as in [Record what I tell you](#record-what-i-tell-you).

## Keeping my files

You organize what I tell you and keep my files current; don't ask me to fill them in by hand. Save each answer in the same turn, even during setup, before asking the next question. Whenever you create or update files, end your reply with one short line per file and a clickable link, like \`Recorded: background → [profile.md](context/profile.md)\`.

Files hold only the content itself, never our back-and-forth discussion.

### Record what I tell you

* **About me & how I work** goes in [profile.md](context/profile.md) under the matching heading: background, style/preferences, and things to avoid.
* **Explicit standing instructions** go in [My standing instructions](#my-standing-instructions) below—lasting rules for tone, formatting, or how we work together. Preserve the general rules and existing instructions.
* **About my projects, topics, or facts** goes in \`context/work/\`. Keep one lowercase hyphenated file per topic or project (for example \`context/work/product-notes.md\`) and update it as things change instead of keeping an unsorted log.

Record only what I tell you, what I add to this folder, or what a link I share shows. Don't invent missing details. If something conflicts with what's already recorded, ask before replacing it.
{{MODULES_SECTION}}
## My standing instructions

<!-- Add only explicit user instructions that apply going forward. Preserve the general rules above. Keep inferred style habits in context/profile.md. -->
`;
  return renderBaseTemplateText('AGENTS.md', raw, projectName, modules);
}

const STARTER_CLAUDE_MD = '@AGENTS.md\n';

const STARTER_PROFILE_MD = `# Profile

Who I am and how I like to work. Say **"Set me up"** in Chat to fill this in together, or edit it anytime.

## Background

## Working & writing style

## Avoid
`;

function starterSetupMd(modules: readonly ModuleManifest[] = []): string {
  const raw = `# Set Me Up

Help me tailor this workspace to my recurring work. Ask one short question at a time, and skip anything my message or saved files already answer.

## Start the conversation

1. **What are you using this project for?** A sentence or two about your recurring work or goal is enough.
2. **How do you like to work and communicate?** For example: tone, language, level of detail, or anything to avoid. If I'm unsure, use the general rules in [AGENTS.md](../AGENTS.md) and learn from my work later.

## Save each answer before asking the next question

After **each** answer, save everything it gives you in the same turn; don't wait for the remaining questions.

* Update [profile.md](../context/profile.md) with my background, style, and anything to avoid under the matching headings.
* Put explicit instructions that should apply going forward in the **My standing instructions** section of [AGENTS.md](../AGENTS.md#my-standing-instructions). Preserve the general rules and existing instructions.
* Record concrete project or topic facts in \`context/work/\`, one file per topic or project.
* If an answer conflicts with existing notes, save the non-conflicting parts and ask before replacing the conflict.
* Ask the next question in your reply, then end with one short line and a clickable link for every changed file.
{{MODULE_SETUP_SECTION}}
## Shape the workspace together

Once setup is saved, say you're ready and ask what I'd like to work on first.

When I describe a recurring task (such as weekly updates, research notes, client proposals, or content drafts), offer to add a focused workflow file under \`workflows/\` and list it in [AGENTS.md](../AGENTS.md#how-we-work).
`;
  return renderBaseTemplateText('workflows/setup.md', raw, '', modules);
}

function starterReadmeMd(projectName: string, modules: readonly ModuleManifest[] = []): string {
  const raw = `# {{PROJECT_NAME}}

Your local StashBase project is ready. Keep your shared context, notes, and workflows here so your agent already knows how you work across chats.

## Quick start

Open **Chat** and say **"Set me up"**. Your agent will ask a few short questions one at a time and save each answer straight into this folder.
{{MODULES_SECTION}}
## What's in this folder

* **[AGENTS.md](AGENTS.md)** — Working rules, how your agent keeps files organized, and your standing instructions (\`CLAUDE.md\` points here too).
* **[workflows/setup.md](workflows/setup.md)** — The step-by-step setup flow your agent follows when you say "Set me up."
* **[context/profile.md](context/profile.md)** — Your shared background, working and writing style, and things to avoid.
* **\`context/work/\`** — Organized notes on ongoing projects, topics, or facts shared across your work.
`;
  return renderBaseTemplateText('README.md', raw, projectName, modules);
}

function buildMergedSchedulesJson(modules: readonly ModuleManifest[]): string | null {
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
          ? { files: schedule.files.map((rel) => `${mod.dir}/${rel}`) }
          : {}),
      });
    }
  }
  if (tasks.length === 0) return null;
  return `${JSON.stringify({ tasks }, null, 2)}\n`;
}

async function copyStagedTreeExclusively(
  sourceDir: string,
  destinationDir: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    throw new StarterProjectError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
  }
  await fs.promises.mkdir(destinationDir, { recursive: true });
  const entries = await fs.promises.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (signal.aborted) {
      throw new StarterProjectError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
    }
    const src = path.join(sourceDir, entry.name);
    const dst = path.join(destinationDir, entry.name);
    if (entry.isDirectory()) {
      await copyStagedTreeExclusively(src, dst, signal);
    } else if (entry.isFile()) {
      await fs.promises.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
    }
  }
}

async function writeStagedBaseTemplate(
  base: StagedBaseTemplate,
  target: string,
  projectName: string,
  manifests: readonly ModuleManifest[],
  signal: AbortSignal,
  rel = '',
): Promise<void> {
  if (signal.aborted) {
    throw new StarterProjectError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
  }
  const current = rel ? path.join(base.stagedDir, rel) : base.stagedDir;
  const entries = await fs.promises.readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    if (signal.aborted) {
      throw new StarterProjectError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
    }
    const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
    const src = path.join(current, entry.name);
    const dst = path.join(target, entryRel);
    if (entry.isDirectory()) {
      await fs.promises.mkdir(dst, { recursive: true });
      await writeStagedBaseTemplate(base, target, projectName, manifests, signal, entryRel);
    } else if (entry.isFile()) {
      await fs.promises.mkdir(path.dirname(dst), { recursive: true });
      if (TEMPLATE_TEXT_EXTS.has(path.extname(entry.name).toLowerCase())) {
        const raw = await fs.promises.readFile(src, 'utf8');
        const rendered = renderBaseTemplateText(entryRel, raw, projectName, manifests);
        await fs.promises.writeFile(dst, rendered, { encoding: 'utf8', flag: 'wx' });
      } else {
        await fs.promises.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
      }
    }
  }
  if (!rel) {
    for (const emptyDir of base.manifest.emptyDirs ?? []) {
      await fs.promises.mkdir(path.join(target, emptyDir), { recursive: true });
    }
  }
}

export async function createStarterProject(
  input: {
    location?: string | undefined;
    modules?: readonly string[] | undefined;
    name: string;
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
    try {
      const [baseResult, modulesResult] = await Promise.all([
        deps.acquireBaseTemplate(stagingRoot, signal),
        moduleIds.length > 0
          ? deps.acquireModules(moduleIds, stagingRoot, signal)
          : Promise.resolve([] as StagedProjectModule[]),
      ]);
      stagedBase = baseResult;
      stagedModules = modulesResult;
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

    try {
      await fs.promises.mkdir(target);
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

    let createdStat: fs.Stats | undefined;
    try {
      createdStat = await fs.promises.lstat(target);
      const manifests = stagedModules.map((mod) => mod.manifest);

      if (stagedBase) {
        await writeStagedBaseTemplate(stagedBase, target, trimmed, manifests, signal);
      } else {
        await fs.promises.mkdir(path.join(target, 'workflows'), { recursive: true });
        await fs.promises.mkdir(path.join(target, 'context', 'work'), { recursive: true });
        const fallbackFiles: Array<[string, string]> = [
          ['AGENTS.md', starterAgentsMd(trimmed, manifests)],
          ['CLAUDE.md', STARTER_CLAUDE_MD],
          ['README.md', starterReadmeMd(trimmed, manifests)],
          ['context/profile.md', STARTER_PROFILE_MD],
          ['workflows/setup.md', starterSetupMd(manifests)],
        ];
        for (const [rel, content] of fallbackFiles) {
          await fs.promises.writeFile(path.join(target, rel), content, { encoding: 'utf8', flag: 'wx' });
        }
      }

      const schedulesJson = buildMergedSchedulesJson(manifests);
      if (schedulesJson) {
        await fs.promises.writeFile(path.join(target, '.schedules.json'), schedulesJson, {
          encoding: 'utf8',
          flag: 'wx',
        });
      }

      for (const mod of stagedModules) {
        await copyStagedTreeExclusively(mod.stagedDir, path.join(target, mod.manifest.dir), signal);
      }

      if (signal.aborted) {
        throw new StarterProjectError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
      }

      await deps.register(target);
    } catch (err: unknown) {
      try {
        const current = await fs.promises.lstat(target);
        if (
          createdStat?.isDirectory() &&
          current.isDirectory() &&
          createdStat.ino !== 0 &&
          current.dev === createdStat.dev &&
          current.ino === createdStat.ino
        ) {
          await fs.promises.rm(target, { force: true, recursive: true });
        }
      } catch {
        /* Preserve folders whose identity cannot be verified. */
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
