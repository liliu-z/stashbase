/**
 * HTTP adapter for local onboarding preferences persistence and multi-template
 * workspace creation with receipt-based cancellation and recovery.
 */
import { validateFolderName } from '@/contracts/folder-name';
import {
  OnboardingError,
  OnboardingWorkspaceError,
  type OnboardingPort,
} from '@/features/onboarding/application/ports';
import type { HttpClient } from '@/platform/http/client';
import {
  onboardingPreferencesRequestSchema,
  onboardingPreferencesSchema,
  onboardingWorkspaceCreateFailureSchema,
  onboardingWorkspaceCreateRequestSchema,
  onboardingWorkspaceCreateResultSchema,
  type OnboardingWorkspaceErrorCode,
} from '@/protocols/http/onboarding';
import { copyLocationSchema } from '@/protocols/http/project';

const REFUSALS: Readonly<Record<OnboardingWorkspaceErrorCode, string>> = {
  LOCAL_IMPORT_FAILED:
    'The workspace could not be saved or registered. Check destination permissions and disk space, then try again.',
  DESTINATION_EXISTS:
    'A folder with that workspace name already exists in this location. Choose a different name or another location.',
  INVALID_ARCHIVE: 'A selected template snapshot contains invalid or unsupported files.',
  IMPORT_CANCELLED: 'Workspace creation was cancelled. You can try again.',
  IMPORT_INCOMPLETE:
    'Some files were kept after workspace creation failed. Choose a different name or inspect that folder before retrying.',
  OUTCOME_UNKNOWN:
    'The workspace creation result could not be confirmed. Check your projects before trying again.',
  INVALID_FOLDER_NAME: 'That workspace name cannot be used. Choose a different one.',
  INVALID_LOCATION: 'That location is no longer available. Choose another one.',
  UNKNOWN_MODULE: 'One of the selected templates is no longer available.',
  MODULE_DOWNLOAD_FAILED:
    'One or more selected templates could not be downloaded. Check your connection and try again.',
  MODULE_CONFLICT: 'Two selected templates cannot share the same folder name.',
};

export function createOnboardingAdapter(client: HttpClient): OnboardingPort {
  const receipts = new Map<string, string>();
  const unknown = () => new OnboardingWorkspaceError(REFUSALS.OUTCOME_UNKNOWN, 'unknown');

  return {
    async load(signal) {
      try {
        const response = await client.request({ path: '/api/onboarding', signal });
        if (response.status < 200 || response.status >= 300) return null;
        const parsed = onboardingPreferencesSchema.safeParse(response.body);
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },

    async save(update, signal) {
      const body = onboardingPreferencesRequestSchema.parse(update);
      const response = await client.request({
        path: '/api/onboarding',
        method: 'PUT',
        body,
        signal,
      });
      if (response.status < 200 || response.status >= 300) {
        throw new OnboardingError('unavailable', 'Could not save onboarding preferences.');
      }
      const parsed = onboardingPreferencesSchema.safeParse(response.body);
      if (!parsed.success) {
        throw new OnboardingError('invalid-response', 'Invalid onboarding preferences response.');
      }
      return parsed.data;
    },

    async location(signal) {
      const response = await client.request({ path: '/api/copy-location', signal });
      const parsed = copyLocationSchema.safeParse(response.body);
      if (response.status !== 200 || !parsed.success) {
        throw new OnboardingWorkspaceError('The workspace location is unavailable.', 'refused');
      }
      return parsed.data.path;
    },

    folderNameIssue: (name) => validateFolderName(name),

    async createWorkspace(input, signal) {
      const validated = onboardingWorkspaceCreateRequestSchema.parse({
        workspaceName: input.workspaceName,
        location: input.location,
        templates: input.templates.map((template) => ({
          id: template.id,
          name: template.name,
          ...(template.dir ? { dir: template.dir } : {}),
          ...(template.sourceUrl ? { sourceUrl: template.sourceUrl } : {}),
        })),
        ...(input.seed ? { seed: input.seed } : {}),
      });
      const key = JSON.stringify(validated);
      const previous = receipts.get(key);
      const id = previous ?? crypto.randomUUID();
      receipts.set(key, id);
      const receiptPath = `/api/onboarding/workspace/${id}`;
      const cancel = () => {
        void client.request({ path: receiptPath, method: 'DELETE' }).catch(() => {});
      };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        if (signal.aborted) {
          cancel();
          throw unknown();
        }
        let response;
        try {
          response = await client.request(
            previous
              ? { path: receiptPath, signal }
              : {
                  path: '/api/onboarding/workspace',
                  method: 'POST',
                  body: { ...validated, operationId: id },
                  signal,
                },
          );
        } catch {
          if (signal.aborted) throw unknown();
          try {
            response = await client.request({ path: receiptPath, signal });
          } catch {
            throw unknown();
          }
        }

        if (response.status >= 200 && response.status < 300) {
          const parsed = onboardingWorkspaceCreateResultSchema.safeParse(response.body);
          if (!parsed.success) throw unknown();
          receipts.delete(key);
          return parsed.data;
        }

        const failure = onboardingWorkspaceCreateFailureSchema.safeParse(response.body);
        if (!failure.success || !failure.data.code || failure.data.code === 'OUTCOME_UNKNOWN') {
          throw unknown();
        }
        receipts.delete(key);
        const { code, destination, retainedPath } = failure.data;
        throw new OnboardingWorkspaceError(
          code === 'DESTINATION_EXISTS' && destination?.directory === false
            ? 'A file already uses that destination. Choose a different workspace name.'
            : REFUSALS[code],
          code === 'DESTINATION_EXISTS' ? 'conflict' : retainedPath ? 'retained' : 'refused',
        );
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
  };
}
