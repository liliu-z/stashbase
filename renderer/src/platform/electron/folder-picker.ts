import type { ErrorReporter } from '@/platform/error-reporting';
import {
  type ProjectDroppedFolderFailure,
  type ProjectDroppedFolderResponse,
  type ProjectFolderDialogFailure,
  type ProjectFolderDialogRequest,
  type ProjectFolderDialogResponse,
} from '@/protocols/electron/project';

export interface ProjectBridge {
  chooseFolder(request?: Partial<ProjectFolderDialogRequest>): Promise<ProjectFolderDialogResponse>;
  pathForFile?(file: File): string | null;
  resolveDroppedFolder(file: File): Promise<ProjectDroppedFolderResponse>;
}

export type ProjectFolderPickerResult =
  | { status: 'selected'; folderPath: string }
  | { status: 'cancelled' }
  | { status: 'failed'; failure: ProjectFolderDialogFailure['failure'] };

export type ProjectDroppedFolderResult =
  | { status: 'selected'; folderPath: string }
  | { status: 'failed'; failure: ProjectDroppedFolderFailure['failure'] };

export interface ProjectFolderPickerPort {
  chooseFolder(request?: Partial<ProjectFolderDialogRequest>): Promise<ProjectFolderPickerResult>;
  resolveDroppedFolder(file: File): Promise<ProjectDroppedFolderResult>;
}

export function mapFolderSelection(
  response: ProjectFolderDialogResponse,
): ProjectFolderPickerResult {
  if (!response.ok) return { status: 'failed', failure: response.failure };
  if (response.folderPath === null) return { status: 'cancelled' };
  return { status: 'selected', folderPath: response.folderPath };
}

export function mapDroppedFolder(
  response: ProjectDroppedFolderResponse,
): ProjectDroppedFolderResult {
  if (!response.ok) return { status: 'failed', failure: response.failure };
  return { status: 'selected', folderPath: response.folderPath };
}

export function createFolderPicker(
  bridge: ProjectBridge,
  reportError?: ErrorReporter,
): ProjectFolderPickerPort {
  return {
    async chooseFolder(request) {
      try {
        const result = mapFolderSelection(await bridge.chooseFolder(request));
        if (result.status === 'failed')
          reportError?.(new Error(`Folder picker failed: ${result.failure.kind}`), 'folder-picker');
        return result;
      } catch (error) {
        reportError?.(error, 'folder-picker');
        throw error;
      }
    },
    async resolveDroppedFolder(file) {
      try {
        const result = mapDroppedFolder(await bridge.resolveDroppedFolder(file));
        if (
          result.status === 'failed' &&
          result.failure.kind !== 'not-directory' &&
          result.failure.kind !== 'invalid-request'
        ) {
          reportError?.(
            new Error(`Dropped folder failed: ${result.failure.kind}`),
            'folder-picker',
          );
        }
        return result;
      } catch (error) {
        reportError?.(error, 'folder-picker');
        throw error;
      }
    },
  };
}
