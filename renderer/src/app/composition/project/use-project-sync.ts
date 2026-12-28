/** Project chrome projects the local Sync registry and routes explicit actions. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import type { SettingsCommand } from '@/app/composition/commands/use-workspace-commands';
import {
  syncText as t,
  syncReason,
  syncStatusLabel,
  quotaDimensions,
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
    return { rows: undefined, generation, available: false };
  }
  const rows: ProjectSyncRows = new Map(
    summaries.data.projects.map((project) => {
      const binding = project.binding;
      const key = project.scope;
      const pending = inFlight.current.has(project.root);
      const open = (mode?: 'publish' | 'connect') => {
        if (current.current === generation)
          settings.openProjectSync?.({
            root: project.root,
            accountGeneration: generation,
            ...(mode ? { mode } : {}),
          });
      };
      const run = (action: 'resume' | 'pause' | 'refresh') => {
        if (current.current !== generation || inFlight.current.has(project.root)) return;
        const signal = signalFor(project.root);
        inFlight.current.set(project.root, signal);
        update((n) => n + 1);
        failed.current.delete(project.root);
        void api
          .mutate(project.root, key, { action }, signal)
          .catch(() => {
            if (!signal.aborted && current.current === generation)
              failed.current.set(project.root, key);
          })
          .finally(() => {
            if (inFlight.current.get(project.root) === signal) {
              inFlight.current.delete(project.root);
              update((n) => n + 1);
            }
            if (!signal.aborted) {
              void client.invalidateQueries({ queryKey: ['file-sync', 'projects'] });
              void client.invalidateQueries({ queryKey: ['settings', 'file-sync', project.root] });
            }
          });
      };
      const canChange = Boolean(binding && !binding.foreign && account?.signedIn);
      const toggle =
        canChange && binding
          ? {
              label: t(
                binding.status === 'paused' ? 'Resume on this device' : 'Pause on this device',
              ),
              run: () => run(binding.status === 'paused' ? 'resume' : 'pause'),
            }
          : undefined;
      const status = binding?.status ?? (project.pendingPublication ? 'needs-attention' : null);
      const reason =
        project.pendingPublication && !binding
          ? t('Previous publication needs review')
          : syncReason(binding?.reason);
      const quota = quotaDimensions(binding?.exceeded);
      const retryAt = binding?.retryAt
        ? t('Try again after') + ' ' + new Date(binding.retryAt).toLocaleString()
        : undefined;
      const description = [
        binding?.progress
          ? t('Publishing') +
            ` · ${binding.progress.filesTransferred.toLocaleString()} / ${binding.progress.totalFiles.toLocaleString()} ${t('files')}`
          : status
            ? syncStatusLabel(status)
            : t('Local only'),
        failed.current.get(project.root) === key
          ? t('Unable to change Sync. Review settings.')
          : (reason ?? (status === 'offline' ? t('Waiting for connection') : null)),
        quota,
        retryAt,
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
          settingsLabel: t('Access on Mobile'),
          ...(binding
            ? { manageLabel: t(status === 'needs-attention' ? 'Review pending work' : 'Manage') }
            : {}),
          actionsLabel: t('Access on Mobile'),
          backLabel: t('Back to projects'),
          ...(binding
            ? {}
            : {
                enableLabel: t('Review and publish'),
                connectLabel: t('Connect existing project'),
              }),
          ...(canChange && binding?.status !== 'paused'
            ? {
                refresh: {
                  label: t(
                    status === 'needs-attention' || status === 'offline' ? 'Retry' : 'Update now',
                  ),
                  run: () => run('refresh'),
                },
              }
            : {}),
          ...(toggle ? { toggle } : {}),
          pending,
          open,
        },
      ] as const;
    }),
  );
  return { rows, generation, available: true };
}
