/** Read-only FilesPort backed by a published static snapshot manifest. */
import { viewerFormatOfPath } from '@/contracts/file-formats';
import type { FilesPort } from '@/features/workspace/application/ports';
import type { WorkspaceListing } from '@/features/workspace/domain/tree';

export interface PublishedFileEntry {
  readonly path: string;
  readonly size: number;
}

function isHiddenPath(filePath: string): boolean {
  return filePath.split('/').some((part) => part.startsWith('.'));
}

function rejectReadOnly(): Promise<never> {
  return Promise.reject(new Error('Published snapshots are read-only.'));
}

export function buildPublishedWorkspaceListing(
  title: string,
  files: readonly PublishedFileEntry[],
): WorkspaceListing {
  const folderSet = new Set<string>();
  const visibleFiles: WorkspaceListing['files'] = [];
  for (const file of files) {
    if (isHiddenPath(file.path)) continue;
    const parts = file.path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      folderSet.add(parts.slice(0, i).join('/'));
    }
    visibleFiles.push({
      availability: 'available',
      format: viewerFormatOfPath(file.path),
      kind: 'regular',
      path: file.path,
      size: file.size,
    });
  }
  return {
    files: visibleFiles,
    folderName: title,
    folders: Array.from(folderSet, (folderPath) => ({ kind: 'normal' as const, path: folderPath })),
    showHiddenFiles: false,
  };
}

export function createPublishedFilesAdapter(listing: WorkspaceListing): FilesPort {
  return {
    async load() {
      return listing;
    },
    async reveal() {},
    createInteractiveNote: rejectReadOnly,
    createEntry: rejectReadOnly,
    renameEntry: rejectReadOnly,
    moveEntry: rejectReadOnly,
    deleteEntry: rejectReadOnly,
  };
}
