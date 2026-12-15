import { useQuery, useQueryClient } from '@tanstack/react-query';

import type { ShortcutsPort } from '@/features/agent/application/ports';
import type { ShortcutDraft } from '@/features/agent/domain/prompt-shortcuts';
import { isScopeLostError } from '@/shared/domain/feature-error';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

export function usePromptShortcuts(
  port: ShortcutsPort,
  folder: string,
  generation: number,
  visible: boolean,
) {
  const client = useQueryClient();
  const signalFor = useRequestSignals();
  const queryKey = ['agent', 'prompt-shortcuts', folder, generation] as const;
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => port.read(folder, signal),
    enabled: visible,
    staleTime: 0,
    refetchOnMount: 'always',
    retry: false,
    refetchInterval: (current) =>
      visible && !isScopeLostError(current.state.error) ? 3000 : false,
  });
  async function change(version: string | null, draft: ShortcutDraft | string) {
    const signal = signalFor('write');
    const result =
      typeof draft === 'string'
        ? await port.remove(folder, version, draft, signal)
        : await port.save(folder, version, draft, signal);
    if (signal.aborted) return;
    await client.cancelQueries({ queryKey });
    if (!signal.aborted) client.setQueryData(queryKey, result);
  }
  return { query, change };
}
