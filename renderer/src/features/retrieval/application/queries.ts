import type { ExactSearchRequest } from '@/features/retrieval/domain/exact-search';

/** Every retrieval query hangs off `all`, so cancelling it stops whatever a
 *  search has in flight. */
export const retrievalQueryKeys = {
  all: ['retrieval'] as const,
  exact: (request: ExactSearchRequest): readonly unknown[] => [
    ...retrievalQueryKeys.all,
    'exact',
    request.folderPath ?? null,
    request.query,
    request.caseSensitive,
    request.wholeWord,
  ],
};
