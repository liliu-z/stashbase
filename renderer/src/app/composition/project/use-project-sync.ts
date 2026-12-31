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
  useShareState,
  latestShareEvidence,
  shareAvailability,
  type SyncSettingsPort,
} from '@/features/settings/public';
import type { ProjectSyncRows, ProjectSyncSurface } from '@/features/workspace/public';
import type { TelemetryEvent } from '@/protocols/http/telemetry';
import { RENDERER_POLLING_INTERVALS } from '@/shared/domain/polling-intervals';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

function syncTriggerReason(
  binding: { status?: string | undefined; reason?: string | undefined } | null | undefined,
  pendingPublication: unknown,
): 'quota' | 'retrieve_only' | 'auth' | 'attention' | 'normal' {
  if (binding?.reason === 'quota') return 'quota';
  if (binding?.reason === 'retrieve-only') return 'retrieve_only';
  if (binding?.reason === 'auth') return 'auth';
  if (binding?.status === 'needs-attention' || binding?.status === 'offline' || pendingPublication)
    return 'attention';
  return 'normal';
}

export interface ProjectSyncDisconnectDialog {
  root: string;
  pending: boolean;
  failure: string | null;
  confirm(): void;
  cancel(): void;
}

export interface ProjectSyncRemoveDialog {
  root: string;
  project: string;
  accountGeneration: string | null;
  close(): void;
}

export function useProjectSync(
  api: SyncSettingsPort | undefined,
  settings: SettingsCommand,
  activeRoot?: string | null,
  recordUsage?: (event: TelemetryEvent) => void,
) {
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
    networkMode: 'always',
    refetchInterval: (query) =>
      query.state.data?.available === false ? false : RENDERER_POLLING_INTERVALS.syncStatusMs,
    retry: false,
  });
  const active = summaries.data?.projects.find((project) => project.root === activeRoot);
  const activeBinding = active?.binding;
  const activeShare = useShareState(
    api?.share,
    {
      accountGeneration: generation ?? '',
      project: activeBinding?.project ?? '',
      root: active?.root,
      scope: active?.scope,
    },
    Boolean(
      typeof generation === 'string' &&
      summaries.data?.sharingAvailable &&
      summaries.data.accountGeneration === generation &&
      activeBinding?.project &&
      !activeBinding.foreign,
    ),
  );
  const current = useRef(generation);
  current.current = generation;
  const signalFor = useRequestSignals();
  const inFlight = useRef(new Map<string, AbortSignal>());
  const failed = useRef(new Map<string, string>());
  const [, update] = useState(0);
  const [disconnectTarget, setDisconnectTarget] = useState<{
    root: string;
    scope: string;
    accountGeneration: string | null;
  } | null>(null);
  const [disconnectFailure, setDisconnectFailure] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{
    root: string;
    project: string;
    accountGeneration: string | null;
  } | null>(null);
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
    return {
      rows: undefined,
      generation,
      available: false,
      disconnectDialog: undefined,
      removeDialog: undefined,
    };
  }
  const removeDialog: ProjectSyncRemoveDialog | undefined =
    removeTarget && removeTarget.accountGeneration === generation
      ? {
          root: removeTarget.root,
          project: removeTarget.project,
          accountGeneration: removeTarget.accountGeneration,
          close: () => setRemoveTarget(null),
        }
      : undefined;
  const activeDisconnectTarget =
    disconnectTarget && disconnectTarget.accountGeneration === generation ? disconnectTarget : null;
  const disconnectPending = activeDisconnectTarget
    ? inFlight.current.has(activeDisconnectTarget.root)
    : false;
  const disconnectDialog: ProjectSyncDisconnectDialog | undefined = activeDisconnectTarget
    ? {
        root: activeDisconnectTarget.root,
        pending: disconnectPending,
        failure: disconnectFailure,
        cancel: () => {
          if (inFlight.current.has(activeDisconnectTarget.root)) return;
          setDisconnectTarget(null);
          setDisconnectFailure(null);
        },
        confirm: () => {
          const target = activeDisconnectTarget;
          if (current.current !== target.accountGeneration || inFlight.current.has(target.root))
            return;
          const signal = signalFor(target.root);
          inFlight.current.set(target.root, signal);
          setDisconnectFailure(null);
          update((n) => n + 1);
          void api
            .mutate(target.root, target.scope, { action: 'disconnect' }, signal)
            .then(() => {
              if (signal.aborted || current.current !== target.accountGeneration) return;
              setDisconnectTarget(null);
            })
            .catch((cause) => {
              if (signal.aborted || current.current !== target.accountGeneration) return;
              const code = cause instanceof Error ? cause.message : 'local-error';
              setDisconnectFailure(
                syncReason(code, true) ?? t('Unable to change Sync. Review settings.'),
              );
            })
            .finally(() => {
              if (inFlight.current.get(target.root) === signal) {
                inFlight.current.delete(target.root);
                update((n) => n + 1);
              }
              if (!signal.aborted) {
                void client.invalidateQueries({ queryKey: ['file-sync', 'projects'] });
                void client.invalidateQueries({
                  queryKey: ['settings', 'file-sync', target.root],
                });
              }
            });
        },
      }
    : undefined;
  const rows: ProjectSyncRows = new Map(
    summaries.data.projects.map((project) => {
      const binding = project.binding;
      const key = project.scope;
      const pending = inFlight.current.has(project.root);
      const open = (
        mode?: 'publish' | 'connect' | 'share' | 'resume' | 'refresh',
        surface: ProjectSyncSurface = 'sidebar',
      ) => {
        if (current.current === generation) {
          recordUsage?.({
            event: 'cloud_sync_action',
            surface,
            action: 'panel_opened',
            ...(mode ? { initial_mode: mode } : {}),
            trigger_reason: syncTriggerReason(binding, project.pendingPublication),
          });
          settings.openProjectSync?.({
            root: project.root,
            accountGeneration: generation,
            ...(mode ? { mode } : {}),
            ...(binding?.project && (mode === 'share' || mode === 'resume' || mode === 'refresh')
              ? { project: binding.project }
              : {}),
          });
        }
      };
      const run = (action: 'resume' | 'pause' | 'refresh') => {
        if (current.current !== generation || inFlight.current.has(project.root)) return;
        const signal = signalFor(project.root);
        inFlight.current.set(project.root, signal);
        update((n) => n + 1);
        failed.current.delete(project.root);
        const execute = async () => {
          if (action === 'refresh' && canManageShare) {
            const detail = await api.status(project.root, signal);
            signal.throwIfAborted();
            if (
              current.current !== generation ||
              detail.accountGeneration !== generation ||
              detail.scope !== key ||
              detail.binding?.project !== binding?.project
            )
              throw new Error('scope-changed');
            if (
              detail.binding?.share?.available !== false &&
              (detail.binding?.status === 'offline' ||
                detail.binding?.status === 'needs-attention' ||
                detail.binding?.pending ||
                detail.binding?.shareCandidates?.count)
            ) {
              open('refresh');
              return;
            }
          }
          await api.mutate(project.root, key, { action }, signal);
        };
        void execute()
          .catch((cause) => {
            if (signal.aborted || current.current !== generation) return;
            if (
              (action === 'resume' || action === 'refresh') &&
              supportsShare &&
              cause instanceof Error &&
              cause.message === 'transfer_review_required'
            )
              open(action);
            else failed.current.set(project.root, key);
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
      const supportsShare = Boolean(
        typeof generation === 'string' &&
        summaries.data?.sharingAvailable &&
        api.share &&
        binding?.project &&
        !binding.foreign,
      );
      const share =
        project.root === activeRoot
          ? latestShareEvidence(activeShare.state, binding?.share)
          : binding?.share;
      const canManageShare = supportsShare && share?.available !== false;
      const canCreateLink = Boolean(
        share?.status?.actions.enable &&
        !share.stale &&
        !share.pending &&
        share.status.availability !== 'paused' &&
        share.status.availability !== 'suspended',
      );
      const showShareEntry =
        canManageShare &&
        (canCreateLink ||
          !share?.status ||
          share.stale ||
          share.pending ||
          share.status.grant === 'active');
      const shareDescription =
        canManageShare &&
        (share?.pending ||
          share?.stale ||
          share?.status?.grant === 'active' ||
          (project.root === activeRoot && !share?.status))
          ? [
              t(
                share?.stale || share?.pending || !share?.status
                  ? 'Sharing status unknown'
                  : 'Anyone with the link · View only',
              ),
              (share?.stale || share?.pending) &&
                share?.status &&
                t('Last known state') +
                  ' · ' +
                  t(
                    share.status.grant === 'active'
                      ? 'Anyone with the link · View only'
                      : 'Private',
                  ),
              shareAvailability(share),
              share?.checkedAt &&
                t('Last checked') + ' ' + new Date(share.checkedAt).toLocaleString(),
            ]
              .filter(Boolean)
              .join(' · ')
          : undefined;
      const canChange = Boolean(binding && !binding.foreign && account?.signedIn);
      const toggle =
        canChange && binding
          ? {
              label: t(
                binding.status === 'paused' ? 'Resume on this device' : 'Pause on this device',
              ),
              run: () =>
                binding.status === 'paused' && canManageShare
                  ? open('resume')
                  : run(binding.status === 'paused' ? 'resume' : 'pause'),
            }
          : undefined;
      const status = binding?.status ?? (project.pendingPublication ? 'needs-attention' : null);
      const reason =
        project.pendingPublication && !binding
          ? t('Previous setup needs review')
          : syncReason(binding?.reason);
      const quota = quotaDimensions(binding?.exceeded);
      const retryAt = binding?.retryAt
        ? t('Try again after') + ' ' + new Date(binding.retryAt).toLocaleString()
        : undefined;
      const statusSummary =
        status === 'syncing' && binding?.progress
          ? t('Syncing') +
            ` · ${binding.progress.filesTransferred.toLocaleString()} / ${binding.progress.totalFiles.toLocaleString()} ${t('files')}`
          : status
            ? syncStatusLabel(status)
            : undefined;
      const description = [
        statusSummary ?? t('Local only'),
        failed.current.get(project.root) === key
          ? t('Unable to change Sync. Review settings.')
          : (reason ?? (status === 'offline' ? t('Waiting for connection') : null)),
        quota,
        shareDescription,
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
          ...(statusSummary ? { statusLabel: statusSummary } : {}),
          description,
          settingsLabel: t('Sync settings'),
          ...(status === 'needs-attention' ? { manageLabel: t('Review pending work') } : {}),
          ...(showShareEntry
            ? {
                shareLabel: t(canCreateLink ? 'Share' : 'Manage sharing'),
                ...(shareDescription ? { shareDescription } : {}),
              }
            : {}),
          actionsLabel: t('Cloud Sync'),
          backLabel: t('Back to projects'),
          ...(binding ? {} : { canEnable: true }),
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
          ...(binding
            ? {
                disconnect:
                  !binding.foreign && binding.project && api.unpublishReview && api.unpublish
                    ? {
                        label: t('Turn off Sync'),
                        run: () => {
                          if (current.current !== generation || !binding.project) return;
                          setRemoveTarget({
                            root: project.root,
                            project: binding.project,
                            accountGeneration: generation,
                          });
                        },
                      }
                    : {
                        label: t('Disconnect this folder'),
                        run: () => {
                          if (current.current !== generation) return;
                          setDisconnectFailure(null);
                          setDisconnectTarget({
                            root: project.root,
                            scope: key,
                            accountGeneration: generation,
                          });
                        },
                      },
              }
            : {}),
          pending,
          open,
        },
      ] as const;
    }),
  );
  return { rows, generation, available: true, disconnectDialog, removeDialog };
}
