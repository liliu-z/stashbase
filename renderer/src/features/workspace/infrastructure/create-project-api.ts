/**
 * Starter project creation transport.
 *
 * Maps protocol error codes from `/api/projects/create` and `/api/copy-location`
 * to reader-facing copy rather than forwarding raw server prose.
 */
import { validateFolderName } from '@/contracts/folder-name';
import { ProjectImportError, type CreateProjectPort } from '@/features/workspace/application/ports';
import type { HttpClient } from '@/platform/http/client';
import {
  copyLocationSchema,
  projectCreateFailureSchema,
  projectCreateRequestSchema,
  projectCreateResponseSchema,
  type ProjectCreateErrorCode,
} from '@/protocols/http/project';

const CREATE_REFUSALS: Readonly<Record<ProjectCreateErrorCode, string>> = {
  CREATE_CANCELLED: 'Project creation was cancelled. You can try again.',
  CREATE_FAILED:
    'The project folder could not be created. Check destination permissions and disk space, then try again.',
  CREATE_INCOMPLETE:
    'Some files were kept after project creation failed. Inspect the retained folder, then choose a different name or remove it before retrying.',
  DESTINATION_EXISTS:
    'That folder already exists. Choose a different name, or open the existing folder.',
  INVALID_FOLDER_NAME: 'That folder name cannot be used. Choose a different one.',
  INVALID_LOCATION: 'That location is no longer available. Choose another one.',
  MODULE_CONFLICT:
    'Two selected modules use the same folder name. Deselect one of them and try again.',
  MODULE_DOWNLOAD_FAILED:
    'A selected module could not be downloaded. Check your connection or create the project without modules.',
  UNKNOWN_MODULE:
    'One of the selected modules is no longer in Templates. Refresh and choose another module.',
};

export function createProjectCreationAdapter(client: HttpClient): CreateProjectPort {
  return {
    async location(signal) {
      const response = await client.request({ path: '/api/copy-location', signal });
      const parsed = copyLocationSchema.safeParse(response.body);
      if (response.status !== 200 || !parsed.success)
        throw new ProjectImportError('The project destination is unavailable.', 'refused');
      return parsed.data.path;
    },
    folderNameIssue: (name) => validateFolderName(name),
    async create(folderName, location, signal, modules, seed) {
      const hasSeed =
        seed !== undefined && (seed.focusAreas.length > 0 || seed.note.trim().length > 0);
      const input = projectCreateRequestSchema.parse({
        location,
        ...(modules?.length ? { modules: [...modules] } : {}),
        name: folderName,
        ...(hasSeed
          ? {
              seed: {
                focusAreas: [...seed.focusAreas],
                note: seed.note,
              },
            }
          : {}),
      });
      let response;
      try {
        response = await client.request({
          body: input,
          method: 'POST',
          path: '/api/projects/create',
          signal,
        });
      } catch {
        throw new ProjectImportError(CREATE_REFUSALS.CREATE_FAILED, 'refused');
      }
      if (response.status >= 200 && response.status < 300) {
        const parsed = projectCreateResponseSchema.safeParse(response.body);
        if (!parsed.success) throw new ProjectImportError(CREATE_REFUSALS.CREATE_FAILED, 'refused');
        return parsed.data.path;
      }
      const failure = projectCreateFailureSchema.safeParse(response.body);
      if (!failure.success || !failure.data.code) {
        throw new ProjectImportError(CREATE_REFUSALS.CREATE_FAILED, 'refused');
      }
      const { code, destination, retainedPath } = failure.data;
      throw new ProjectImportError(
        code === 'DESTINATION_EXISTS' && destination?.directory === false
          ? 'A file already uses that destination. Choose a different folder name.'
          : CREATE_REFUSALS[code],
        code === 'DESTINATION_EXISTS' ? 'conflict' : retainedPath ? 'retained' : 'refused',
        destination ?? null,
        retainedPath ?? null,
      );
    },
  };
}
