/**
 * Create a new local workspace from onboarding and safely copy zero or more
 * existing Templates modules into `modules/<folder>/` using staged atomic
 * publication.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  OnboardingTemplateSelectionWire,
  OnboardingWorkspaceSeedWire,
} from '../shared/protocols/http/onboarding.ts';
import { filesystemPath } from './filesystem-path.ts';
import {
  assertProjectFolderAvailableAsync,
  getFolderHome,
  registerProjectFolderAsync,
  validateFolderName,
} from './folder.ts';
import { acquireProjectModules, ModuleAcquisitionError } from './module-archive.ts';
import { OnboardingWorkspaceCreateError, type OnboardingStage } from './onboarding-error.ts';
import { composeWorkspace, type ComposeModuleInput } from './workspace-composer.ts';
import { logger } from './log.ts';

const log = logger('workspace-onboarding');

export interface OnboardingWorkspaceDeps {
  folderHome(): string;
  assertAvailable(abs: string): void | Promise<void>;
  acquireModules(
    moduleIds: readonly string[],
    stagingRoot: string,
    signal: AbortSignal,
  ): Promise<
    Array<{
      id: string;
      stagedDir: string;
      description?: string;
      setupWorkflow?: string | undefined;
      dashboard?: string | undefined;
    }>
  >;
  register(target: string, signal?: AbortSignal): Promise<void> | void;
}

const productionOnboardingWorkspaceDeps: OnboardingWorkspaceDeps = {
  folderHome: getFolderHome,
  assertAvailable: assertProjectFolderAvailableAsync,
  acquireModules: async (moduleIds, stagingRoot, signal) => {
    const acquired = await acquireProjectModules(moduleIds, stagingRoot, signal);
    return acquired.map((item) => ({
      id: item.manifest.id,
      stagedDir: item.stagedDir,
      description: item.manifest.description,
      setupWorkflow: item.manifest.setup,
      dashboard: item.manifest.dashboard,
    }));
  },
  register: (target) => registerProjectFolderAsync(target),
};

export interface CreateOnboardingWorkspaceInput {
  workspaceName: unknown;
  location?: unknown;
  templates: readonly OnboardingTemplateSelectionWire[];
  seed?: OnboardingWorkspaceSeedWire | undefined;
  signal?: AbortSignal;
}

interface CopiedOnboardingTemplate {
  id: string;
  name: string;
  relativePath: string;
}

export interface CreateOnboardingWorkspaceResult {
  path: string;
  workspaceName: string;
  copiedTemplates: CopiedOnboardingTemplate[];
  rootFiles: string[];
}

interface ActiveCreation {
  controller: AbortController;
  completion: Promise<void>;
  complete(): void;
}

const activeCreations = new Set<ActiveCreation>();

function abortError(): Error {
  const err = new Error('Workspace creation cancelled');
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function cancelled(): OnboardingWorkspaceCreateError {
  return new OnboardingWorkspaceCreateError('Workspace creation was cancelled.', 'IMPORT_CANCELLED', 499);
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw cancelled();
}

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await fs.promises.lstat(candidate);
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw err;
  }
}

function isDestinationCollision(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'EEXIST' || code === 'ENOTEMPTY';
}

function destinationExists(folderName: string): OnboardingWorkspaceCreateError {
  return new OnboardingWorkspaceCreateError(
    `A folder named "${folderName}" already exists in that location.`,
    'DESTINATION_EXISTS',
    409,
  );
}

async function resolveCopyLocation(rawLocation: unknown, folderHome: () => string): Promise<string> {
  const home = filesystemPath.absolute(folderHome());
  if (rawLocation === undefined || rawLocation === null || rawLocation === '') {
    await fs.promises.mkdir(home, { recursive: true });
    return home;
  }
  if (typeof rawLocation !== 'string' || !rawLocation.trim()) {
    throw new OnboardingWorkspaceCreateError('Choose an existing folder location.', 'INVALID_LOCATION', 400);
  }
  const trimmed = rawLocation.trim();
  if (!filesystemPath.isAbsolute(trimmed)) {
    throw new OnboardingWorkspaceCreateError('Choose an existing folder location.', 'INVALID_LOCATION', 400);
  }
  const resolved = filesystemPath.absolute(trimmed);
  if (resolved === home) {
    await fs.promises.mkdir(home, { recursive: true });
  }
  const stat = await fs.promises.stat(resolved).catch(() => null);
  if (!stat?.isDirectory()) {
    throw new OnboardingWorkspaceCreateError('That location is no longer available.', 'INVALID_LOCATION', 400);
  }
  return resolved;
}

async function copyDirIntact(src: string, dst: string, signal: AbortSignal): Promise<void> {
  throwIfCancelled(signal);
  await fs.promises.mkdir(dst, { recursive: true });
  const entries = await fs.promises.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    throwIfCancelled(signal);
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isSymbolicLink()) {
      throw new OnboardingWorkspaceCreateError(
        `Module contains unsupported symlink "${entry.name}".`,
        'INVALID_ARCHIVE',
        400,
        { stage: 'inspection' },
      );
    }
    if (entry.isDirectory()) {
      await copyDirIntact(from, to, signal);
    } else if (entry.isFile()) {
      await fs.promises.copyFile(from, to);
    }
  }
}

async function publishWorkspace(
  stagedWorkspace: string,
  target: string,
  signal: AbortSignal,
  register: () => Promise<void> | void,
): Promise<void> {
  throwIfCancelled(signal);
  let moved = false;
  try {
    await fs.promises.rename(stagedWorkspace, target);
    moved = true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err;
    await copyDirIntact(stagedWorkspace, target, signal);
    moved = true;
  }
  try {
    await register();
  } catch (err: unknown) {
    if (moved) {
      await fs.promises.rm(target, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }
}

/** Derive a unique, portable subfolder name for a template when multiple
 *  templates are copied into the same workspace, avoiding filename collisions. */
export function allocateTemplateSubfolderName(
  preferredName: string,
  fallbackId: string,
  usedLowerNames: Set<string>,
): string {
  const cleaned = preferredName
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  const baseCandidate =
    validateFolderName(cleaned) === null
      ? cleaned
      : validateFolderName(fallbackId) === null
        ? fallbackId
        : 'template';

  let candidate = baseCandidate.slice(0, 64);
  let suffix = 2;
  while (usedLowerNames.has(candidate.toLowerCase())) {
    const tag = `-${suffix}`;
    candidate = `${baseCandidate.slice(0, 64 - tag.length)}${tag}`;
    suffix += 1;
  }
  usedLowerNames.add(candidate.toLowerCase());
  return candidate;
}

export async function cancelAllOnboardingWorkspaceCreates(): Promise<number> {
  const active = [...activeCreations];
  for (const op of active) op.controller.abort(abortError());
  await Promise.allSettled(active.map((op) => op.completion));
  return active.length;
}

export async function createOnboardingWorkspace(
  input: CreateOnboardingWorkspaceInput,
  deps: OnboardingWorkspaceDeps = productionOnboardingWorkspaceDeps,
): Promise<CreateOnboardingWorkspaceResult> {
  const rawName = typeof input.workspaceName === 'string' ? input.workspaceName.trim() : '';
  const nameProblem = validateFolderName(rawName);
  if (nameProblem) {
    throw new OnboardingWorkspaceCreateError(nameProblem, 'INVALID_FOLDER_NAME', 400);
  }

  const controller = new AbortController();
  let complete!: () => void;
  const completion = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const active: ActiveCreation = { controller, completion, complete };
  const relayAbort = () => controller.abort(input.signal?.reason ?? abortError());
  if (input.signal?.aborted) relayAbort();
  else input.signal?.addEventListener('abort', relayAbort, { once: true });

  activeCreations.add(active);
  try {
    return await runCreate(
      rawName,
      input.location,
      input.templates,
      input.seed,
      controller.signal,
      deps,
    );
  } finally {
    input.signal?.removeEventListener('abort', relayAbort);
    activeCreations.delete(active);
    active.complete();
  }
}

async function runCreate(
  workspaceName: string,
  rawLocation: unknown,
  templates: readonly OnboardingTemplateSelectionWire[],
  seed: OnboardingWorkspaceSeedWire | undefined,
  signal: AbortSignal,
  deps: OnboardingWorkspaceDeps,
): Promise<CreateOnboardingWorkspaceResult> {
  throwIfCancelled(signal);
  const location = await resolveCopyLocation(rawLocation, deps.folderHome);
  throwIfCancelled(signal);
  const target = filesystemPath.join(location, workspaceName);
  await deps.assertAvailable(target);
  if (await pathExists(target)) throw destinationExists(workspaceName);

  const operationRoot = path.join(location, `.onboarding-staging-${randomUUID()}`);
  const moduleStagingRoot = path.join(operationRoot, 'modules');
  const stagedWorkspace = path.join(operationRoot, 'workspace');
  let stage: OnboardingStage = 'staging';

  try {
    await fs.promises.mkdir(operationRoot, { recursive: false, mode: 0o700 });
    await fs.promises.mkdir(moduleStagingRoot);
    await fs.promises.mkdir(stagedWorkspace);

    const copiedTemplates: CopiedOnboardingTemplate[] = [];
    const composedModules: ComposeModuleInput[] = [];
    const usedFolderNames = new Set<string>();

    if (templates.length > 0) {
      throwIfCancelled(signal);
      stage = 'download';
      const moduleIds = templates.map((template) => template.id);
      const acquiredList = await deps.acquireModules(moduleIds, moduleStagingRoot, signal);
      const acquiredById = new Map(acquiredList.map((entry) => [entry.id, entry]));

      for (const template of templates) {
        throwIfCancelled(signal);
        const acquired = acquiredById.get(template.id);
        if (!acquired) {
          throw new OnboardingWorkspaceCreateError(
            `Template "${template.name}" could not be acquired.`,
            'UNKNOWN_MODULE',
            404,
            { stage: 'download' },
          );
        }
        const folderName = allocateTemplateSubfolderName(
          template.name,
          template.dir || template.id,
          usedFolderNames,
        );
        const relativePath = `modules/${folderName}`;
        const destination = path.join(stagedWorkspace, 'modules', folderName);
        stage = 'inspection';
        await copyDirIntact(acquired.stagedDir, destination, signal);

        copiedTemplates.push({
          id: template.id,
          name: template.name,
          relativePath,
        });
        composedModules.push({
          id: template.id,
          name: template.name,
          folder: folderName,
          repo: template.sourceUrl ?? '',
          description: acquired.description,
          setupWorkflow: acquired.setupWorkflow,
          dashboard: acquired.dashboard,
        });
      }
    }

    stage = 'composition';
    throwIfCancelled(signal);
    const composed = await composeWorkspace(stagedWorkspace, composedModules, seed, {
      workspaceName,
      signal,
    });

    throwIfCancelled(signal);
    if (await pathExists(target)) throw destinationExists(workspaceName);
    try {
      stage = 'publication';
      await publishWorkspace(stagedWorkspace, target, signal, () => {
        stage = 'registration';
        return deps.register(target, signal);
      });
    } catch (err: unknown) {
      if (err instanceof OnboardingWorkspaceCreateError && err.retainedPath) throw err;
      if (signal.aborted || isAbortError(err)) throw cancelled();
      if (isDestinationCollision(err)) throw destinationExists(workspaceName);
      throw err;
    }

    return {
      path: target,
      workspaceName,
      copiedTemplates,
      rootFiles: composed.rootFiles,
    };
  } catch (err: unknown) {
    if (err instanceof OnboardingWorkspaceCreateError) {
      err.stage ??= stage;
      throw err;
    }
    if (err instanceof ModuleAcquisitionError) {
      throw new OnboardingWorkspaceCreateError(
        err.message,
        err.code === 'CREATE_CANCELLED' ? 'IMPORT_CANCELLED' : err.code,
        err.status,
        { cause: err, stage },
      );
    }
    if (signal.aborted || isAbortError(err)) throw cancelled();
    throw new OnboardingWorkspaceCreateError(
      'Failed to save or register the new workspace.',
      'LOCAL_IMPORT_FAILED',
      500,
      { cause: err, stage },
    );
  } finally {
    try {
      await fs.promises.rm(operationRoot, { recursive: true, force: true });
    } catch {
      log.warn('Onboarding workspace staging cleanup failed');
    }
  }
}
