import type { QueryClient } from '@tanstack/react-query';

import type { ExactSearchRequest } from '@/features/retrieval/domain/exact-search';

/** Every retrieval query hangs off `all`, so cancelling it stops whatever a
 *  search has in flight. */
export const retrievalQueryKeys = {
  all: ['retrieval'] as const,
  exact: (request: ExactSearchRequest): readonly unknown[] => [
    ...retrievalQueryKeys.exactFolder(request.folderPath ?? null),
    request.query,
    request.caseSensitive,
    request.wholeWord,
  ],
  exactFolder: (folderPath: string | null): readonly unknown[] => [
    ...retrievalQueryKeys.all,
    'exact',
    folderPath,
  ],
};

/** Marks keyword searches for `folderPath` stale and refetches any active one
 *  after file saves, renames, deletes, imports, or Agent writes. */
export function refreshFolderSearch(queryClient: QueryClient, folderPath: string): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: retrievalQueryKeys.exactFolder(folderPath) });
}
