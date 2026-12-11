import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import type { GalleryPort } from '@/features/gallery/application/ports';
import { enrichedFromSnapshot, type GalleryEntry } from '@/features/gallery/domain/entry';
import { GALLERY_SNAPSHOT } from '@/features/gallery/domain/snapshot';

const GALLERY_QUERY_KEY = ['gallery', 'index'] as const;
const GALLERY_STALE_MS = 2 * 60_000;

export interface GalleryView {
  entries: readonly GalleryEntry[];
  bundled: boolean;
  refresh(): void;
  recovery: { pending: boolean; retry(): void } | null;
}

/**
 * The freshest module catalog this window can offer.
 *
 * Paint the bundled catalog until a publication is available. Successful data
 * stays fresh for two minutes so newly merged modules appear without restarting
 * StashBase; failure remains retryable on reconnect or entry.
 */
export function useGallery(port: Pick<GalleryPort, 'loadIndex'>): GalleryView {
  const query = useQuery({
    gcTime: Infinity,
    queryFn: async ({ signal }) => {
      const index = await port.loadIndex(signal);
      if (index === null) throw new Error('The Gallery catalog is unavailable.');
      return index;
    },
    queryKey: GALLERY_QUERY_KEY,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: GALLERY_STALE_MS,
  });

  const { data, dataUpdatedAt, isError, isFetching, isPaused, refetch } = query;
  const entries = useMemo(
    () =>
      data?.modules.map((entry) => enrichedFromSnapshot(entry, GALLERY_SNAPSHOT)) ??
      GALLERY_SNAPSHOT,
    [data],
  );
  const refresh = useCallback(() => {
    if (isError || isPaused || Date.now() - dataUpdatedAt >= GALLERY_STALE_MS) {
      void refetch();
    }
  }, [dataUpdatedAt, isError, isPaused, refetch]);
  return {
    entries,
    bundled: data === undefined,
    refresh,
    recovery:
      isError || isPaused
        ? {
            pending: isFetching || isPaused,
            retry: () => {
              void refetch();
            },
          }
        : null,
  };
}
