/** Project-scoped Sync preview, recovery, history and device controls. */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useEffectEvent, useState } from 'react';

import { Button } from '@/components/ui/button';
import type { ShareTarget } from '@/features/settings/application/share-ports';
import type {
  SyncAction,
  SyncQuotaDimension,
  SyncPreview,
  SyncStatusView,
  SyncUsage,
  SyncSettingsPort,
} from '@/features/settings/application/sync-ports';
import { SyncRequestError } from '@/features/settings/application/sync-ports';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

import { SettingsGroup, SettingsList, SettingsPane, SettingsRow } from './rows';
import { ShareOwnerPanel } from './share-owner-panel';
import { SyncAgentPanel } from './sync-agent-panel';
import {
  requiresReviewedTransfer,
  localShareWarning,
  SyncBatchReview,
  SyncPendingDetails,
} from './sync-batch-review';
import { syncText as t, syncReason, syncStatusLabel } from './sync-copy';
import { SyncHistoryPanel } from './sync-history-panel';
import { SyncPublishReview } from './sync-publish-review';
import { SyncRecoveryReview } from './sync-recovery-review';
import {
  quotaDimensions,
  quotaOverage,
  syncBytes as bytes,
  SyncUsageRows,
  RefusedUsage,
  SyncDiagnostics,
} from './sync-usage';

export function SyncPanel({
  root,
  api,
  status,
  refresh,
  onAgentReference,
  initialProject,
  initialMode,
  onManage,
  onUpgrade,
}: {
  root: string;
  api: SyncSettingsPort;
  status: SyncStatusView;
  refresh: () => void;
  onAgentReference?: ((root: string, reference: string, path: string) => boolean) | undefined;
  initialProject?: string | undefined;
  initialMode?: 'publish' | 'connect' | 'share' | 'resume' | 'refresh' | undefined;
  onManage: () => void;
  onUpgrade: () => void;
}) {
  const [preview, setPreview] = useState<SyncPreview | null>(null);
  const [connectOnly, setConnectOnly] = useState(
    initialMode === 'connect' || (initialMode === undefined && Boolean(initialProject)),
  );
  const [usage, setUsage] = useState<SyncUsage | null>(null);
  const [usageCheckedAt, setUsageCheckedAt] = useState<string>();
  const [refused, setRefused] = useState<SyncUsage>();
  const [quota, setQuota] = useState<SyncQuotaDimension[] | null>(null);
  const request = useRequestSignals();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const binding = status.binding;
  const sharePort = status.sharingAvailable ? api.share : undefined;
  const shareTarget: ShareTarget | undefined =
    sharePort &&
    typeof status.accountGeneration === 'string' &&
    status.scope &&
    binding?.project &&
    !binding.foreign
      ? {
          accountGeneration: status.accountGeneration,
          project: binding.project,
          root,
          scope: status.scope,
        }
      : undefined;
  const publication = useQuery({
    queryKey: ['settings', 'published-projects', status.accountGeneration],
    queryFn: ({ signal }) => {
      if (!api.publishedProjects || !shareTarget) throw new Error('scope-changed');
      return api.publishedProjects(shareTarget.accountGeneration, signal);
    },
    enabled: Boolean(shareTarget && api.publishedProjects),
    retry: false,
  });
  const cloudName = publication.data?.projects.find(
    (project) => project.id === shareTarget?.project,
  )?.name;
  const [batchAction, setBatchAction] = useState<'resume' | 'refresh' | undefined>(
    initialMode === 'resume' || initialMode === 'refresh' ? initialMode : undefined,
  );
  const localWarning = localShareWarning(binding);

  const fetchUsage = useCallback(
    (signal: AbortSignal) =>
      api.usage(root, status.scope ?? '', AbortSignal.any([signal, AbortSignal.timeout(30_000)])),
    [api, root, status.scope],
  );
  const recordUsage = useCallback((current: SyncUsage, signal: AbortSignal) => {
    if (signal.aborted) return;
    setUsage(current);
    setUsageCheckedAt(new Date().toISOString());
  }, []);
  const checkUsage = async (signal: AbortSignal) => {
    const current = await fetchUsage(signal);
    recordUsage(current, signal);
    return current;
  };
  const perform = async (work: (signal: AbortSignal) => Promise<void>) => {
    const signal = request('operation');
    setBusy(true);
    setError(null);
    setQuota(null);
    setRefused(undefined);
    try {
      await work(signal);
      if (!signal.aborted) refresh();
    } catch (cause) {
      if (signal.aborted) return;
      const code = cause instanceof Error ? cause.message : 'local-error';
      setError(syncReason(code, true) ?? t('Sync failed.'));
      if (code === 'sync_quota_exceeded') {
        if (cause instanceof SyncRequestError) setRefused(cause.projectedUsage);
        if (cause instanceof SyncRequestError && cause.exceeded?.length) setQuota(cause.exceeded);
        else {
          try {
            const current = await checkUsage(signal);
            if (signal.aborted) return;
            setQuota(quotaOverage(current, true));
          } catch {
            if (!signal.aborted) setQuota([]);
          }
        }
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  const mutate = (action: SyncAction, signal: AbortSignal) =>
    api.mutate(
      root,
      status.scope ?? '',
      action,
      AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    );
  const command = (action: SyncAction) =>
    void perform(async (signal) => {
      await mutate(action, signal);
    });
  const reviewBatch = (action: 'resume' | 'refresh') => {
    if (binding?.retrieveOnly || !shareTarget || !requiresReviewedTransfer(binding, action))
      return false;
    setBatchAction(action);
    return true;
  };
  const runTransfer = async (action: 'resume' | 'refresh', signal: AbortSignal) => {
    try {
      await mutate({ action }, signal);
      return !signal.aborted;
    } catch (cause) {
      if (
        !signal.aborted &&
        shareTarget &&
        cause instanceof Error &&
        cause.message === 'transfer_review_required'
      ) {
        setBatchAction(action);
        return false;
      }
      throw cause;
    }
  };
  const transfer = (action: 'resume' | 'refresh') => {
    if (!reviewBatch(action))
      void perform(async (signal) => {
        await runTransfer(action, signal);
      });
  };
  const updateForShareReview = async () => {
    if (reviewBatch(binding?.status === 'paused' ? 'resume' : 'refresh')) return false;
    let completed = false;
    await perform(async (signal) => {
      completed = await runTransfer('refresh', signal);
    });
    return completed;
  };
  const loadPreview = (connect: boolean) => {
    setConnectOnly(connect);
    setPreview(null);
    void perform(async (signal) => {
      const result = await api.preview(
        root,
        status.scope ?? '',
        AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      );
      if (!signal.aborted) setPreview(result);
    });
  };
  // A project-specific menu or explicit connection opens the reviewed preview once for this scope.
  const openInitialReview = useEffectEvent(() => {
    if (
      !status.binding &&
      status.account &&
      !status.detached &&
      (initialMode === 'publish' || initialMode === 'connect' || initialProject)
    ) {
      loadPreview(
        initialMode === 'connect' || (initialMode === undefined && Boolean(initialProject)),
      );
    }
  });
  useEffect(() => {
    const timer = setTimeout(() => openInitialReview(), 0);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (binding?.reason !== 'quota' || binding.exceeded?.length) return;
    const controller = new AbortController();
    const signal = controller.signal;
    void fetchUsage(signal)
      .then((current) => recordUsage(current, signal))
      .catch(() => {});
    return () => controller.abort();
  }, [binding?.reason, binding?.exceeded?.length, fetchUsage, recordUsage]);
  const submitPreview = (action: SyncAction) =>
    void perform(async (signal) => {
      try {
        await mutate(action, signal);
        if (!signal.aborted) setPreview(null);
      } catch (cause) {
        if (signal.aborted) return;
        // A create reply can be lost. Re-review the exact operation via Node.
        try {
          const result = await api.preview(
            root,
            status.scope ?? '',
            AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
          );
          if (!signal.aborted) setPreview(result);
        } catch {
          if (!signal.aborted) setPreview(null);
        }
        if (!signal.aborted) refresh();
        throw cause;
      }
    });
  return (
    <SettingsPane
      title={t('Cloud Sync') + ' · ' + (root.split(/[\\/]/).at(-1) ?? root)}
      lede={t('Sync project files across your devices and manage access.')}
    >
      <p className="text-caption break-all text-muted-foreground select-text" title={root}>
        {root}
      </p>
      {error && (
        <p role="alert" className="text-caption text-muted-foreground">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={onManage}>
          {t('Manage synced projects')}
        </Button>
      </div>
      {binding && batchAction && sharePort && shareTarget && (
        <SyncBatchReview
          action={batchAction}
          port={sharePort}
          target={shareTarget}
          api={api}
          busy={busy}
          detail={localWarning}
          cancel={() => setBatchAction(undefined)}
          confirm={(transferReviewId, sharingFingerprint) => {
            const target = shareTarget;
            const action = batchAction;
            setBatchAction(undefined);
            void perform((signal) =>
              api.mutate(
                root,
                target.scope ?? '',
                { action, transferReviewId, sharingFingerprint },
                AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
              ),
            );
          }}
        />
      )}
      {sharePort &&
        shareTarget &&
        (binding?.share?.available !== false || initialMode === 'share') && (
          <ShareOwnerPanel
            key={
              shareTarget.accountGeneration +
              ':' +
              shareTarget.project +
              ':' +
              shareTarget.scope +
              ':' +
              Boolean(batchAction)
            }
            port={sharePort}
            target={shareTarget}
            name={cloudName ?? t('Cloud project')}
            showTransfer={!usage?.shareTransfer}
            localWarning={localWarning}
            localCandidates={binding?.shareCandidates}
            reviewBlocked={busy || Boolean(batchAction)}
            updateNow={updateForShareReview}
          />
        )}
      {quota && (
        <SettingsGroup>
          <SettingsList>
            <SettingsRow
              title={t('Plan limit reached')}
              detail={quotaDimensions(quota) ?? t('Affected limit unknown')}
            >
              <RefusedUsage projection={refused} />
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={onManage}>
                  {t('Manage synced projects')}
                </Button>
                <Button variant="secondary" onClick={onUpgrade}>
                  {t('Upgrade')}
                </Button>
              </div>
            </SettingsRow>
          </SettingsList>
        </SettingsGroup>
      )}
      <SettingsGroup>
        <SettingsList>
          <SettingsRow
            title={status.account ?? t('Signed out')}
            detail={t('Sync is enabled separately for each project.')}
          />
          {!binding ? (
            <SettingsRow
              title={t('Local only')}
              detail={t('Files remain available offline. The service can read synced files.')}
            >
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={busy || !status.account || Boolean(status.detached)}
                  onClick={() => loadPreview(false)}
                  variant="secondary"
                >
                  {t('Review and enable Sync')}
                </Button>
                <Button
                  disabled={busy || !status.account || Boolean(status.detached)}
                  onClick={() => loadPreview(true)}
                  variant="secondary"
                >
                  {t('Connect existing project')}
                </Button>
              </div>
            </SettingsRow>
          ) : (
            <>
              <SettingsRow
                title={binding.progress ? t('Syncing') : syncStatusLabel(binding.status)}
                detail={[
                  syncReason(binding.reason, true),
                  binding.retrieveOnly &&
                    binding.reason !== 'retrieve-only' &&
                    syncReason('retrieve-only'),
                  quotaDimensions(binding.exceeded),
                  binding.retryAt &&
                    t('Try again after') + ' ' + new Date(binding.retryAt).toLocaleString(),
                  binding.checkedAt &&
                    t('Last checked') + ' ' + new Date(binding.checkedAt).toLocaleString(),
                ]
                  .filter(Boolean)
                  .join(' · ')}
                trail={
                  <Button
                    disabled={busy || binding.foreign}
                    variant="secondary"
                    onClick={() => transfer('refresh')}
                  >
                    {t('Update now')}
                  </Button>
                }
              />
              {binding.progress && (
                <SettingsRow
                  title={t('First transfer')}
                  detail={`${binding.progress.filesTransferred.toLocaleString()} / ${binding.progress.totalFiles.toLocaleString()} ${t('files')} · ${bytes(binding.progress.bytesTransferred)} / ${bytes(binding.progress.totalBytes)}`}
                >
                  <progress
                    aria-label={t('First transfer')}
                    className="h-2 w-full"
                    max={Math.max(1, binding.progress.totalFiles)}
                    value={Math.min(binding.progress.filesTransferred, binding.progress.totalFiles)}
                  />
                </SettingsRow>
              )}
              {binding.reason === 'quota' && (
                <SettingsRow
                  title={t('Plan limit reached')}
                  detail={
                    quotaDimensions(
                      binding.exceeded ?? (usage ? quotaOverage(usage, true) : undefined),
                    ) ?? t('Affected limit unknown')
                  }
                >
                  <RefusedUsage projection={binding.projectedUsage} />
                  <div className="flex flex-wrap gap-2">
                    <Button variant="secondary" onClick={onManage}>
                      {t('Manage synced projects')}
                    </Button>
                    <Button variant="secondary" onClick={onUpgrade}>
                      {t('Upgrade')}
                    </Button>
                  </div>
                </SettingsRow>
              )}
              <SettingsRow
                title={
                  binding.status === 'paused'
                    ? t('Resume on this device')
                    : t('Pause on this device')
                }
                detail={t('Local changes remain editable.')}
                trail={
                  <Button
                    disabled={busy || binding.foreign}
                    onClick={() =>
                      binding.status === 'paused'
                        ? transfer('resume')
                        : command({ action: 'pause' })
                    }
                    variant="secondary"
                  >
                    {binding.status === 'paused' ? t('Resume') : t('Pause')}
                  </Button>
                }
              />
              <SettingsRow
                title={t('Disconnect this folder')}
                detail={t(
                  'Keep local files. Pending snapshots remain available for local recovery.',
                )}
                trail={
                  <Button
                    disabled={busy}
                    variant="secondary"
                    onClick={() => command({ action: 'disconnect' })}
                  >
                    {t('Disconnect')}
                  </Button>
                }
              />
            </>
          )}
        </SettingsList>
      </SettingsGroup>
      {!binding && status.pendingPublication && !preview && (
        <SettingsGroup>
          <SettingsList>
            <SettingsRow
              title={t('Previous setup needs review')}
              detail={`${status.pendingPublication.name} · ${new Date(status.pendingPublication.createdAt).toLocaleString()}`}
            >
              <p className="text-caption text-muted-foreground">
                {t('Review this folder and synced projects before retrying.')}
              </p>
              {status.pendingPublication.project && (
                <p className="text-caption break-all select-text">
                  {status.pendingPublication.project}
                </p>
              )}
            </SettingsRow>
          </SettingsList>
        </SettingsGroup>
      )}
      {!binding && Boolean(status.detached) && (
        <SettingsGroup title={t('Saved recovery files')}>
          <SettingsList>
            <SettingsRow
              title={status.detached + ' ' + t('pending snapshots retained')}
              detail={t('Recover copies into this local project before connecting again.')}
              trail={
                <Button disabled={busy} onClick={() => command({ action: 'recover-detached' })}>
                  {t('Recover local copies')}
                </Button>
              }
            />
          </SettingsList>
        </SettingsGroup>
      )}
      {!binding && preview && (
        <SyncPublishReview
          key={preview.previewId}
          root={root}
          preview={preview}
          busy={busy}
          initialProject={initialProject}
          connectOnly={connectOnly}
          sharePort={preview.sharingAvailable ? sharePort : undefined}
          accountGeneration={status.accountGeneration}
          onSubmit={submitPreview}
          onCancel={() => setPreview(null)}
          onManage={onManage}
          onUpgrade={onUpgrade}
        />
      )}
      {binding && !binding.foreign && (
        <>
          <SettingsGroup title={t('Account usage')}>
            <SettingsList>
              <SettingsRow
                title={t('Usage')}
                trail={
                  <Button
                    disabled={busy}
                    variant="secondary"
                    onClick={() =>
                      void perform(async (signal) => {
                        await checkUsage(signal);
                      })
                    }
                  >
                    {t('Check usage')}
                  </Button>
                }
              />
              {usage && (
                <SyncUsageRows
                  usage={usage}
                  sharing={status.sharingAvailable}
                  {...(usageCheckedAt ? { checkedAt: usageCheckedAt } : {})}
                />
              )}
              <SettingsRow
                title={t('Remove from Cloud')}
                detail={t(
                  'Review and remove the cloud project on all devices, while keeping local files.',
                )}
                trail={
                  <Button
                    disabled={busy || !binding.project}
                    variant="secondary"
                    onClick={onManage}
                  >
                    {t('Manage')}
                  </Button>
                }
              />
            </SettingsList>
          </SettingsGroup>
          <SettingsList>
            <SyncDiagnostics status={status} />
          </SettingsList>
          <SyncPendingDetails
            skips={binding.skips}
            review={binding.deletes}
            busy={busy}
            confirm={(review) => command({ action: 'approve', review })}
          />
          {binding.recovery && (
            <SyncRecoveryReview
              recovery={binding.recovery}
              busy={busy}
              sharePort={sharePort}
              shareTarget={shareTarget}
              confirm={(sharingFingerprint) => {
                if (binding.recovery)
                  command({
                    action: 'recover',
                    reviewed: binding.recovery,
                    ...(sharingFingerprint === undefined ? {} : { sharingFingerprint }),
                  });
              }}
            />
          )}
          {onAgentReference && !binding.retrieveOnly && (
            <SyncAgentPanel
              api={api}
              root={root}
              scope={status.scope ?? ''}
              busy={busy}
              paused={binding.status === 'paused'}
              perform={perform}
              onAgentReference={onAgentReference}
            />
          )}
          <SyncHistoryPanel
            api={api}
            root={root}
            scope={status.scope ?? ''}
            busy={busy}
            paused={binding.status === 'paused' || Boolean(binding.retrieveOnly)}
            perform={perform}
            mutate={mutate}
            sharePort={sharePort}
            shareTarget={shareTarget}
          />
        </>
      )}
    </SettingsPane>
  );
}
