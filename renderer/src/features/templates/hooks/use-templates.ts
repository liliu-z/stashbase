import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import type { TemplatesPort } from '@/features/templates/application/ports';
import {
  enrichedFromSnapshot,
  type TemplateEntry,
  type TemplateFocusOption,
} from '@/features/templates/domain/entry';
import {
  ONBOARDING_FOCUS_SNAPSHOT,
  TEMPLATES_SNAPSHOT,
} from '@/features/templates/domain/snapshot';

const TEMPLATES_QUERY_KEY = ['templates', 'index'] as const;
const TEMPLATES_STALE_MS = 2 * 60_000;

export interface TemplatesView {
  entries: readonly TemplateEntry[];
  focusOptions: readonly TemplateFocusOption[];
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
export function useTemplates(port: Pick<TemplatesPort, 'loadIndex'>): TemplatesView {
  const query = useQuery({
    gcTime: Infinity,
    queryFn: async ({ signal }) => {
      const index = await port.loadIndex(signal);
      if (index === null) throw new Error('The Templates catalog is unavailable.');
      return index;
    },
    queryKey: TEMPLATES_QUERY_KEY,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: TEMPLATES_STALE_MS,
  });

  const { data, dataUpdatedAt, isError, isFetching, isPaused, refetch } = query;
  const entries = useMemo(
    () =>
      data?.modules.map((entry) => enrichedFromSnapshot(entry, TEMPLATES_SNAPSHOT)) ??
      TEMPLATES_SNAPSHOT,
    [data],
  );
  const focusOptions = useMemo(
    () => (data?.focusOptions?.length ? data.focusOptions : ONBOARDING_FOCUS_SNAPSHOT),
    [data],
  );
  const refresh = useCallback(() => {
    if (isError || isPaused || Date.now() - dataUpdatedAt >= TEMPLATES_STALE_MS) {
      void refetch();
    }
  }, [dataUpdatedAt, isError, isPaused, refetch]);
  return {
    entries,
    focusOptions,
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
