/**
 * Thin onboarding wrapper over `createStarterProject` so onboarding reuses
 * the standard multi-module project assembly (`<dir>/`, root `AGENTS.md` with
 * `@<dir>/AGENTS.md` links, shared `context/me.md`, and chained `workflows/setup.md`).
 */
import fs from 'node:fs';
import {
  isValidOnboardingModuleId,
  type OnboardingTemplateSelectionWire,
  type OnboardingWorkspaceSeedWire,
} from '../shared/protocols/http/onboarding.ts';
import type { ProjectCreateErrorCode } from '../shared/protocols/http/project.ts';
import { OnboardingWorkspaceCreateError } from './onboarding-error.ts';
import {
  createStarterProject,
  StarterProjectError,
  type StarterProjectDeps,
} from './project-starter.ts';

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

const REMOVED_ONBOARDING_MODULE_IDS = new Set<string>([
  'software-architect',
  'seo-article-writer',
  'linkedin-ghostwriter',
  'cartoon-explainer-video',
  'llm-wiki-for-papers',
  'paper-tracker-for-industry',
  'resume-builder',
  'workout-tracker',
]);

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

const STARTER_ERROR_CODE_MAP: Readonly<
  Record<ProjectCreateErrorCode, Exclude<OnboardingWorkspaceCreateError['code'], 'OUTCOME_UNKNOWN'>>
> = {
  DESTINATION_EXISTS: 'DESTINATION_EXISTS',
  INVALID_FOLDER_NAME: 'INVALID_FOLDER_NAME',
  INVALID_LOCATION: 'INVALID_LOCATION',
  UNKNOWN_MODULE: 'UNKNOWN_MODULE',
  MODULE_CONFLICT: 'MODULE_CONFLICT',
  MODULE_DOWNLOAD_FAILED: 'MODULE_DOWNLOAD_FAILED',
  CREATE_CANCELLED: 'IMPORT_CANCELLED',
  CREATE_INCOMPLETE: 'IMPORT_INCOMPLETE',
  CREATE_FAILED: 'LOCAL_IMPORT_FAILED',
};

function mapStarterError(err: StarterProjectError): OnboardingWorkspaceCreateError {
  return new OnboardingWorkspaceCreateError(
    err.message,
    STARTER_ERROR_CODE_MAP[err.code],
    err.status,
    {
      cause: err,
      ...(err.destination ? { destination: err.destination } : {}),
      ...(err.retainedPath ? { retainedPath: err.retainedPath } : {}),
    },
  );
}

export async function cancelAllOnboardingWorkspaceCreates(): Promise<number> {
  const active = [...activeCreations];
  for (const op of active) op.controller.abort(abortError());
  await Promise.allSettled(active.map((op) => op.completion));
  return active.length;
}

export async function createOnboardingWorkspace(
  input: CreateOnboardingWorkspaceInput,
  deps?: StarterProjectDeps,
): Promise<CreateOnboardingWorkspaceResult> {
  const rawName = typeof input.workspaceName === 'string' ? input.workspaceName.trim() : '';
  let location: string | undefined;
  if (input.location !== undefined && input.location !== null && input.location !== '') {
    if (typeof input.location !== 'string' || !input.location.trim()) {
      throw new OnboardingWorkspaceCreateError('Choose an existing folder location.', 'INVALID_LOCATION', 400);
    }
    location = input.location;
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
    if (controller.signal.aborted) throw cancelled();
    const sanitizedTemplates = input.templates.filter((template) =>
      deps
        ? !REMOVED_ONBOARDING_MODULE_IDS.has(template.id)
        : isValidOnboardingModuleId(template.id),
    );
    const created = await createStarterProject(
      {
        name: rawName,
        location,
        modules: sanitizedTemplates.map((template) => template.id),
        seed: input.seed,
        signal: controller.signal,
      },
      deps,
    );

    const inputNameById = new Map(
      sanitizedTemplates.map((template) => [template.id, template.name]),
    );
    const copiedTemplates = created.installedModules.map((mod) => ({
      id: mod.id,
      name: inputNameById.get(mod.id) ?? mod.name,
      relativePath: mod.dir,
    }));
    const entries = await fs.promises.readdir(created.path);
    const rootFiles = [...entries].sort();

    return {
      path: created.path,
      workspaceName: rawName,
      copiedTemplates,
      rootFiles,
    };
  } catch (err: unknown) {
    if (err instanceof OnboardingWorkspaceCreateError) throw err;
    if (err instanceof StarterProjectError) throw mapStarterError(err);
    if (controller.signal.aborted || isAbortError(err)) throw cancelled();
    throw new OnboardingWorkspaceCreateError(
      'Failed to save or register the new workspace.',
      'LOCAL_IMPORT_FAILED',
      500,
      { cause: err },
    );
  } finally {
    input.signal?.removeEventListener('abort', relayAbort);
    activeCreations.delete(active);
    active.complete();
  }
}
