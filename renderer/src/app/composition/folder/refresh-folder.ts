import type { QueryClient } from '@tanstack/react-query';

import { refreshScheduledTasks } from '@/features/agent/public';
import { refreshDocumentSources } from '@/features/documents/public';
import { refreshFolderStatus } from '@/features/preparation/public';
import { refreshFolderSearch } from '@/features/retrieval/public';
import { refreshFolderListing } from '@/features/workspace/public';
import type { SourceReference } from '@/shared/domain/source-reference';

/** What a refresh has to re-read. A folder's listing, its preparation status,
 *  its keyword search, its scheduled tasks, and its open documents are owned by
 *  different features, so the caller names what changed rather than the query
 *  keys behind it. */
export interface FolderRefreshTargets {
  /** Reload the open documents behind these sources. */
  readonly documents?: readonly SourceReference[] | undefined;
  /** Reload open documents located inside these folder-relative prefixes. */
  readonly documentPrefixes?: readonly string[] | undefined;
  /** Re-read the folder's file listing. */
  readonly listing: boolean;
  /** Re-read the folder's scheduled tasks (for example after renames/deletes). */
  readonly scheduledTasks?: boolean | undefined;
  /** Re-read active keyword searches for this folder. */
  readonly search?: boolean | undefined;
  /** Re-read the folder's preparation status. */
  readonly status: boolean;
}

/**
 * The one way anything asks for a folder's cached views to be re-read.
 *
 * Each feature owns the invalidation of its own keys; this composes them, so
 * "the tree changed" is stated once here instead of being spelled out as a
 * query key at every place that notices a change.
 */
export function refreshFolder(
  queryClient: QueryClient,
  folderPath: string,
  targets: FolderRefreshTargets,
): void {
  if (targets.listing) void refreshFolderListing(queryClient, folderPath);
  if (targets.status) void refreshFolderStatus(queryClient, folderPath);
  if (targets.search) void refreshFolderSearch(queryClient, folderPath);
  if (targets.scheduledTasks) void refreshScheduledTasks(queryClient, folderPath);
  if (targets.documents || targets.documentPrefixes?.length) {
    refreshDocumentSources(
      queryClient,
      targets.documents ?? [],
      targets.documentPrefixes?.map((prefix) => ({ folderPath, prefix })),
    );
  }
}
