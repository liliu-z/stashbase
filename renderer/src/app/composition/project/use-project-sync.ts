/** Project chrome projects the local Sync registry and routes explicit actions. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import type { SettingsCommand } from '@/app/composition/commands/use-workspace-commands';
import {
  syncText as t,
  syncReason,
  syncStatusLabel,
  useAccountView,
  type SyncSettingsPort,
} from '@/features/settings/public';
import type { ProjectSyncRows } from '@/features/workspace/public';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

export function useProjectSync(api: SyncSettingsPort | undefined, settings: SettingsCommand) {
  const { account } = useAccountView();
  const generation = account ? (account.generation ?? null) : undefined;
  const client = useQueryClient();
  const queryKey = ['file-sync', 'projects', generation];
  const summaries = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      api?.summaries?.(signal) ??
      Promise.resolve({ available: false, accountGeneration: null, projects: [] }),
    enabled: Boolean(account && api?.summaries),
    refetchInterval: (query) => (query.state.data?.available === false ? false : 3000),
    retry: false,
  });
  const current = useRef(generation);
  current.current = generation;
  const signalFor = useRequestSignals();
  const inFlight = useRef(new Map<string, AbortSignal>());
  const failed = useRef(new Map<string, string>());
  const [, update] = useState(0);
  useEffect(() => {
    const operations = inFlight.current;
    const failures = failed.current;
    return () => {
      for (const root of operations.keys()) signalFor(root);
      operations.clear();
      failures.clear();
    };
  }, [generation, signalFor]);

  if (
    !api ||
    !summaries.data?.available ||
    summaries.isError ||
    generation === undefined ||
    summaries.data.accountGeneration !== generation
  ) {
    return { rows: undefined, generation };
  }
  const rows: ProjectSyncRows = new Map(
    summaries.data.projects.map((project) => {
      const binding = project.binding;
      const key = project.scope;
      const pending = inFlight.current.has(project.root);
      const open = () => {
        if (current.current === generation)
          settings.openProjectSync?.({ root: project.root, accountGeneration: generation });
      };
      const toggle =
        binding && !binding.foreign && account?.signedIn
          ? {
              label: t(binding.status === 'paused' ? 'Resume Sync' : 'Pause Sync'),
              run: () => {
                if (current.current !== generation || inFlight.current.has(project.root)) return;
                const signal = signalFor(project.root);
                inFlight.current.set(project.root, signal);
                update((n) => n + 1);
                failed.current.delete(project.root);
                void api
                  .mutate(
                    project.root,
                    key,
                    {
                      action: binding.status === 'paused' ? 'resume' : 'pause',
                    },
                    signal,
                  )
                  .catch(() => {
                    if (!signal.aborted && current.current === generation) {
                      failed.current.set(project.root, key);
                    }
                  })
                  .finally(() => {
                    if (inFlight.current.get(project.root) === signal) {
                      inFlight.current.delete(project.root);
                      update((n) => n + 1);
                    }
                    if (!signal.aborted) {
                      void client.invalidateQueries({ queryKey: ['file-sync', 'projects'] });
                      void client.invalidateQueries({
                        queryKey: ['settings', 'file-sync', project.root],
                      });
                    }
                  });
              },
            }
          : undefined;
      const status = binding?.status ?? null;
      const reason = syncReason(binding?.reason);
      const description = [
        status ? syncStatusLabel(status) : t('Local only'),
        failed.current.get(project.root) === key
          ? t('Unable to change Sync. Review settings.')
          : (reason ?? (status === 'offline' ? t('Waiting for connection') : null)),
        binding?.checkedAt
          ? t('Last checked') + ' ' + new Date(binding.checkedAt).toLocaleString()
          : null,
      ]
        .filter(Boolean)
        .join('\n');
      return [
        project.root,
        {
          status,
          description,
          settingsLabel: t('Sync settings'),
          actionsLabel: t('Sync actions'),
          backLabel: t('Back to projects'),
          ...(binding ? {} : { enableLabel: t('Enable Sync') }),
          ...(toggle ? { toggle } : {}),
          pending,
          open,
        },
      ] as const;
    }),
  );
  return { rows, generation };
}
