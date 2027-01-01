/**
 * Process-local scale-mode tracking for large/slow project folders.
 *
 * Kept as a tiny leaf module so listing (`file-listing.ts`), folder reconcile
 * (`sync.ts`), rename link rewrites (`links.ts`), and runtime cleanup
 * (`state.ts`) can coordinate without forming import cycles.
 *
 * Once a folder exceeds its listing or reconcile scan budget, automatic
 * background full-tree walks stop and PDF/DOCX preparation runs strictly on
 * demand when a file is opened or read by an Agent.
 */
import { filesystemPath } from './filesystem-path.ts';

const onDemandFolders = new Set<string>();

function keyOf(folderRoot: string): string {
  return filesystemPath.identity(filesystemPath.absolute(folderRoot));
}

export function isFolderOnDemandMode(folderRoot: string): boolean {
  return onDemandFolders.has(keyOf(folderRoot));
}

export function markFolderOnDemandMode(folderRoot: string): void {
  onDemandFolders.add(keyOf(folderRoot));
}

export function clearFolderOnDemandMode(folderRoot: string): void {
  onDemandFolders.delete(keyOf(folderRoot));
}
