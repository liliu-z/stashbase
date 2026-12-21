import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';

import { ShortcutsError, type ShortcutsPort } from '@/features/agent/application/ports';
import type { ProjectShortcuts, ShortcutDraft } from '@/features/agent/domain/prompt-shortcuts';
import { isScopeLostError } from '@/shared/domain/feature-error';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

const folderQueryKey = (folder: string) => ['agent', 'prompt-shortcuts', folder] as const;

/** Marks the project's cached shortcuts stale after direct `.shortcuts.json`
 *  saves so visible surfaces re-read immediately. */
export function refreshPromptShortcuts(
  queryClient: QueryClient,
  folderPath: string,
): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: folderQueryKey(folderPath) });
}

export function usePromptShortcuts(
  port: ShortcutsPort | null,
  folder: string,
  generation: number,
  visible: boolean,
) {
  const client = useQueryClient();
  const signalFor = useRequestSignals();
  const queryKey = [...folderQueryKey(folder), generation] as const;
  const active = visible && port !== null;
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => {
      if (!port) return Promise.reject(new Error('Shortcuts unavailable'));
      return port.read(folder, signal);
    },
    enabled: active,
    staleTime: 0,
    refetchOnMount: 'always',
    retry: false,
    refetchInterval: (current) => (active && !isScopeLostError(current.state.error) ? 3000 : false),
  });
  async function change(version: string | null, draft: ShortcutDraft | string) {
    if (!port) return;
    const signal = signalFor('write');
    try {
      const result =
        typeof draft === 'string'
          ? await port.remove(folder, version, draft, signal)
          : await port.save(folder, version, draft, signal);
      if (signal.aborted) return;
      await client.cancelQueries({ queryKey });
      if (!signal.aborted) client.setQueryData(queryKey, result);
    } catch (reason) {
      if (reason instanceof ShortcutsError && reason.kind === 'conflict') {
        void client.invalidateQueries({ queryKey });
      }
      throw reason;
    }
  }
  async function dismissSuggestion(suggestionId: string) {
    if (!port) return;
    const signal = signalFor(`dismiss:${suggestionId}`);
    await client.cancelQueries({ queryKey });
    client.setQueryData<ProjectShortcuts>(queryKey, (current) =>
      current
        ? {
            ...current,
            suggestions: (current.suggestions ?? []).filter((item) => item.id !== suggestionId),
          }
        : current,
    );
    try {
      const result = await port.dismissSuggestion(folder, suggestionId, signal);
      if (signal.aborted) return;
      await client.cancelQueries({ queryKey });
      if (!signal.aborted) client.setQueryData(queryKey, result);
    } catch {
      if (!signal.aborted) void client.invalidateQueries({ queryKey });
    }
  }
  return { query, change, dismissSuggestion };
}
