/**
 * Create a new local workspace from onboarding and safely copy zero or more
 * existing Gallery templates into it using staged atomic publication.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateFolderName } from '../shared/folder-name.ts';
import type {
  OnboardingTemplateSelectionWire,
  OnboardingWorkspaceSeedWire,
} from '../shared/protocols/http/onboarding.ts';
import { composeWorkspace, type ComposeModuleInput } from './workspace-composer.ts';
import {
  GitHubImportError,
  inspectStagedRepository,
  parseAndValidateGitHubUrl,
  productionGitHubImportDeps,
  resolveCopyLocation,
  type GitHubImportDeps,
} from './github-import.ts';
import type { GitHubImportStage } from './github-import-error.ts';
import { downloadGitHubSnapshot } from './github-snapshot.ts';
import { logger } from './log.ts';

const log = logger('workspace-onboarding');

export interface OnboardingWorkspaceDeps extends GitHubImportDeps {
  download: typeof downloadGitHubSnapshot;
}

const productionOnboardingWorkspaceDeps: OnboardingWorkspaceDeps = {
  ...productionGitHubImportDeps,
  download: downloadGitHubSnapshot,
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

function cancelled(): GitHubImportError {
  return new GitHubImportError('Workspace creation was cancelled.', 'IMPORT_CANCELLED', 499);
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

function destinationExists(folderName: string): GitHubImportError {
  return new GitHubImportError(
    `A folder named "${folderName}" already exists in that location.`,
    'DESTINATION_EXISTS',
    409,
  );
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
    throw new GitHubImportError(nameProblem, 'INVALID_FOLDER_NAME', 400);
  }

  const validatedTemplates = input.templates.map((template) => {
    const parsedUrl = parseAndValidateGitHubUrl(template.repo);
    if (!parsedUrl.ok) throw parsedUrl.error;
    return { ...template, parsedUrl: parsedUrl.parsed };
  });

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
      validatedTemplates,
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
  templates: ReadonlyArray<
    OnboardingTemplateSelectionWire & {
      parsedUrl: ReturnType<typeof parseAndValidateGitHubUrl> extends infer R
        ? R extends { ok: true; parsed: infer P }
          ? P
          : never
        : never;
    }
  >,
  seed: OnboardingWorkspaceSeedWire | undefined,
  signal: AbortSignal,
  deps: OnboardingWorkspaceDeps,
): Promise<CreateOnboardingWorkspaceResult> {
  throwIfCancelled(signal);
  const location = await resolveCopyLocation(rawLocation, deps.folderHome);
  throwIfCancelled(signal);
  const target = path.join(location, workspaceName);
  if (await pathExists(target)) throw destinationExists(workspaceName);

  const operationRoot = path.join(location, `.onboarding-staging-${randomUUID()}`);
  const stagedWorkspace = path.join(operationRoot, 'workspace');
  let stage: GitHubImportStage = 'staging';

  try {
    await fs.promises.mkdir(operationRoot, { recursive: false, mode: 0o700 });
    await fs.promises.mkdir(stagedWorkspace);

    const copiedTemplates: CopiedOnboardingTemplate[] = [];
    const composedModules: ComposeModuleInput[] = [];
    const usedFolderNames = new Set<string>();

    for (const template of templates) {
      throwIfCancelled(signal);
      stage = 'download';
      const folderName = allocateTemplateSubfolderName(
        template.name,
        template.parsedUrl.defaultFolderName || template.id,
        usedFolderNames,
      );
      const relativePath = `modules/${folderName}`;
      const destination = path.join(stagedWorkspace, 'modules', folderName);
      await fs.promises.mkdir(destination, { recursive: true });
      await deps.download(template.parsedUrl, destination, signal, deps.fetch);

      stage = 'inspection';
      throwIfCancelled(signal);
      await inspectStagedRepository(destination, signal);

      copiedTemplates.push({
        id: template.id,
        name: template.name,
        relativePath,
      });
      composedModules.push({
        id: template.id,
        name: template.name,
        folder: folderName,
        repo: template.repo,
      });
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
      await deps.publish(stagedWorkspace, target, signal, () => {
        stage = 'registration';
        return deps.register(target, signal);
      });
    } catch (err: unknown) {
      if (err instanceof GitHubImportError && err.retainedPath) throw err;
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
    if (err instanceof GitHubImportError) {
      err.stage ??= stage;
      throw err;
    }
    if (signal.aborted || isAbortError(err)) throw cancelled();
    throw new GitHubImportError(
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
