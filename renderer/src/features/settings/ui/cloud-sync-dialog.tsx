/** Focused confirmation dialog for enabling Cloud Sync on a local project. */
import { useCallback, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Dialog, DialogFooter } from '@/components/ui/dialog';
import {
  SyncRequestError,
  type SyncPreview,
  type SyncQuotaDimension,
  type SyncSettingsPort,
  type SyncStatusView,
} from '@/features/settings/application/sync-ports';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

import type { CloudSyncActionInput } from './settings-types';
import { ShareExposureReview } from './share-exposure-review';
import { syncText as t } from './sync-copy';
import {
  SyncDialogFrame,
  SyncDialogRetryFooter,
  syncFailureMessage,
  syncFolderName,
  useDeferredSyncLoad,
} from './sync-dialog-shell';
import { publishedProjectDetail } from './sync-publish-review';
import { quotaDimensions, quotaOverage, syncBytes } from './sync-usage';

export interface CloudSyncDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  root: string;
  api: SyncSettingsPort;
  accountGeneration: string | null | undefined;
  targetGeneration: string | null | undefined;
  onOpenAccount(): void;
  onOpenManage(): void;
  onOpenSettings(): void;
  onRefresh(): void;
  onRecordAction?: ((input: CloudSyncActionInput) => void) | undefined;
}

export function CloudSyncDialog(props: CloudSyncDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {props.open ? (
        <CloudSyncDialogContent key={`${props.root}:${props.targetGeneration ?? ''}`} {...props} />
      ) : null}
    </Dialog>
  );
}

function CloudSyncDialogContent({
  onOpenChange,
  root,
  api,
  accountGeneration,
  targetGeneration,
  onOpenAccount,
  onOpenManage,
  onOpenSettings,
  onRefresh,
  onRecordAction,
}: CloudSyncDialogProps) {
  const shape = useShape();
  const request = useRequestSignals();
  const folderName = syncFolderName(root);
  const accountMatches = targetGeneration === accountGeneration;

  const [status, setStatus] = useState<SyncStatusView | null>(null);
  const [preview, setPreview] = useState<SyncPreview | null>(null);
  const [loading, setLoading] = useState(accountMatches);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quotaError, setQuotaError] = useState<SyncQuotaDimension[] | null>(null);
  const [project, setProject] = useState('');
  const [newDecision, setNewDecision] = useState(false);

  const load = useCallback(async () => {
    if (!accountMatches) return;
    const signal = request('load');
    setLoading(true);
    setError(null);
    setQuotaError(null);
    try {
      const nextStatus = await api.status(
        root,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      );
      if (signal.aborted) return;
      if (!nextStatus.available || nextStatus.accountGeneration !== accountGeneration) {
        setStatus(nextStatus);
        setPreview(null);
        return;
      }
      setStatus(nextStatus);
      if (!nextStatus.account || nextStatus.binding || nextStatus.detached || !nextStatus.scope) {
        setPreview(null);
        return;
      }
      const nextPreview = await api.preview(
        root,
        nextStatus.scope,
        AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      );
      if (signal.aborted) return;
      setPreview(nextPreview);
      setProject(nextPreview.pendingPublication?.project ?? '');
      setNewDecision(false);
    } catch (cause) {
      if (signal.aborted) return;
      setError(syncFailureMessage(cause));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [accountGeneration, accountMatches, api, request, root]);

  useDeferredSyncLoad(accountMatches, load);

  const cancel = () => {
    if (preview) onRecordAction?.({ action: 'setup_cancelled' });
    onOpenChange(false);
  };

  const recoverDetached = async () => {
    if (!status?.scope) return;
    const signal = request('recover');
    setSubmitting(true);
    setError(null);
    try {
      await api.mutate(
        root,
        status.scope,
        { action: 'recover-detached' },
        AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      );
      if (signal.aborted) return;
      onRefresh();
      await load();
    } catch (cause) {
      if (signal.aborted) return;
      setError(syncFailureMessage(cause));
    } finally {
      if (!signal.aborted) setSubmitting(false);
    }
  };

  const pending = preview?.pendingPublication;
  const retrieve = preview?.usage.access === 'retrieve';
  const newPublish = !project;
  const defaultName = pending?.name ?? folderName;
  const retry = Boolean(
    pending?.canRetry && !project && pending.name === defaultName.trim() && !pending.project,
  );
  const changedIntent = Boolean(pending && !retry && project !== (pending.project ?? ''));
  const projection = preview?.projectedUsage;
  const previewExceeded = preview?.exceeded ?? (projection ? quotaOverage(projection) : []);
  const exceeded = quotaError ?? previewExceeded;
  const spareSlot =
    preview?.usage.projectLimit !== undefined &&
    preview.usage.projectCount < preview.usage.projectLimit;
  const blocked =
    Boolean(preview) &&
    newPublish &&
    exceeded.length > 0 &&
    (!retry || (spareSlot && exceeded.some((dimension) => dimension !== 'projects')));
  const chosen = preview?.projects.find((row) => row.id === project);
  const connectUnavailable = Boolean(
    project && (!chosen || (chosen.boundRoot && chosen.boundRoot !== root)),
  );
  const availableExistingProjects = preview?.projects ?? [];

  const submitEnable = async (sharingFingerprint?: string) => {
    if (!preview || !status?.scope) return;
    const signal = request('enable');
    setSubmitting(true);
    setError(null);
    setQuotaError(null);
    try {
      await api.mutate(
        root,
        status.scope,
        {
          action: 'enable',
          previewId: preview.previewId,
          selection: project ? { project } : { name: defaultName.trim() },
          ...(sharingFingerprint === undefined ? {} : { sharingFingerprint }),
          ...(changedIntent && newDecision ? { discardPending: true } : {}),
        },
        AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      );
      if (!signal.aborted) {
        onRefresh();
        onOpenChange(false);
      }
    } catch (cause) {
      if (signal.aborted) return;
      const quotaExceeded =
        cause instanceof SyncRequestError && cause.code === 'sync_quota_exceeded'
          ? cause.exceeded
          : undefined;
      setError(syncFailureMessage(cause));
      if (quotaExceeded) setQuotaError(quotaExceeded);
      // Refresh preview after a failure so retries use a fresh previewId and latest pending state.
      try {
        const refreshed = await api.preview(
          root,
          status.scope,
          AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
        );
        if (!signal.aborted) setPreview(refreshed);
      } catch {
        /* Keep the surfaced error visible. */
      }
      if (!signal.aborted) onRefresh();
    } finally {
      if (!signal.aborted) setSubmitting(false);
    }
  };

  const scopeMismatch =
    !accountMatches ||
    Boolean(status && (!status.available || status.accountGeneration !== accountGeneration));

  const title = scopeMismatch
    ? t('Cloud Sync')
    : status?.binding
      ? t('Cloud Sync')
      : status?.detached
        ? t('Saved recovery files')
        : retrieve
          ? t('Retrieve files')
          : project
            ? t('Connect existing project')
            : t('Enable Cloud Sync');

  const description = scopeMismatch
    ? t('Project or account changed. Reopen Cloud Sync.')
    : status?.binding
      ? `${folderName} · ${t('Synced')}`
      : status?.detached
        ? `${status.detached} ${t('pending snapshots retained')}`
        : status && !status.account
          ? t('Sign in to sync this project across your devices.')
          : `${t('Sync')} ${folderName} ${t('across your devices.')}`;

  const submitLabel = retrieve
    ? t('Retrieve files')
    : retry
      ? t('Retry setup')
      : project
        ? t('Connect')
        : t('Enable Sync');

  const submitDisabled =
    submitting ||
    blocked ||
    connectUnavailable ||
    (Boolean(retrieve) && !project) ||
    (newPublish && !defaultName.trim()) ||
    (changedIntent && !newDecision);

  const renderPreviewFooter = (
    verify: (confirm: (sharingFingerprint?: string) => void) => void,
    checking: boolean,
  ) => (
    <DialogFooter>
      <Button variant="tertiary" disabled={submitting} onClick={cancel}>
        {t('Cancel')}
      </Button>
      <Button
        disabled={submitDisabled || checking}
        loading={submitting}
        onClick={() => verify((sharingFingerprint) => void submitEnable(sharingFingerprint))}
      >
        {submitLabel}
      </Button>
    </DialogFooter>
  );

  const sharePort = preview?.sharingAvailable && status?.sharingAvailable ? api.share : undefined;
  const shareReviewProps =
    !retrieve && sharePort && typeof accountGeneration === 'string' && project && preview
      ? {
          port: sharePort,
          target: { accountGeneration, project },
          description: t(
            'Eligible local changes may become visible to anyone with the link when this device syncs.',
          ),
          busy: submitting,
          candidates: preview.shareCandidates,
          candidateCoverageUnknown: !preview.shareCandidates,
        }
      : null;

  return (
    <SyncDialogFrame
      initialFocus="panel"
      title={title}
      description={description}
      root={root}
      error={error}
    >
      {scopeMismatch ? (
        <DialogFooter>
          <Button variant="tertiary" onClick={() => onOpenChange(false)}>
            {t('Close')}
          </Button>
        </DialogFooter>
      ) : loading ? (
        <>
          <p role="status" className="text-caption text-muted-foreground">
            {t('Preparing project summary…')}
          </p>
          <DialogFooter>
            <Button variant="tertiary" onClick={() => onOpenChange(false)}>
              {t('Cancel')}
            </Button>
          </DialogFooter>
        </>
      ) : status && !status.account ? (
        <DialogFooter>
          <Button variant="tertiary" onClick={() => onOpenChange(false)}>
            {t('Cancel')}
          </Button>
          <Button
            onClick={() => {
              onOpenChange(false);
              onOpenAccount();
            }}
          >
            {t('Sign in')}
          </Button>
        </DialogFooter>
      ) : status?.binding ? (
        <DialogFooter>
          <Button variant="tertiary" onClick={() => onOpenChange(false)}>
            {t('Close')}
          </Button>
          <Button
            onClick={() => {
              onOpenChange(false);
              onOpenSettings();
            }}
          >
            {t('Sync settings')}
          </Button>
        </DialogFooter>
      ) : status?.detached ? (
        <>
          <p className="text-caption text-muted-foreground">
            {t('Recover copies into this local project before connecting again.')}
          </p>
          <DialogFooter>
            <Button variant="tertiary" disabled={submitting} onClick={() => onOpenChange(false)}>
              {t('Cancel')}
            </Button>
            <Button
              disabled={submitting}
              loading={submitting}
              onClick={() => void recoverDetached()}
            >
              {t('Recover local copies')}
            </Button>
          </DialogFooter>
        </>
      ) : preview ? (
        <>
          <div
            className={cn(
              'flex flex-col gap-1.5 border border-border bg-surface-1 px-3 py-2.5',
              shape.item,
            )}
          >
            <p className="text-body font-medium text-foreground tabular-nums">
              {preview.count.toLocaleString()} {t('files')} · {syncBytes(preview.bytes)}
              {!project && !retrieve ? ` · ${t('Private')}` : ''}
            </p>
            <details className="text-caption text-muted-foreground">
              <summary className="cursor-pointer select-none">
                {preview.skippedCount > 0
                  ? `${preview.skippedCount.toLocaleString()} ${t('skipped or excluded entries')}`
                  : t('Sync rules and exclusions')}
              </summary>
              <p className="mt-1.5 leading-relaxed">
                {t(
                  'AGENTS.md and CLAUDE.md are included. Hidden paths, credentials, build folders, nested projects, links, placeholders and files over 50 MB are excluded or skipped. The service can read synced files.',
                )}
              </p>
              {preview.skips.length > 0 && (
                <ul className="mt-1.5 max-h-32 space-y-0.5 overflow-auto">
                  {preview.skips.map((row) => (
                    <li key={row.path} className="break-all">
                      {row.path} · {t(row.reason)}
                    </li>
                  ))}
                </ul>
              )}
            </details>
          </div>

          <p className="text-caption text-muted-foreground">
            {t(
              retrieve
                ? 'Cloud files download to this folder. Local edits stay on this device.'
                : 'Changes sync both ways between this folder and your devices. Local files remain available offline.',
            )}
          </p>

          {pending && (
            <div
              className={cn(
                'flex flex-col gap-1.5 border border-border bg-surface-1 px-3 py-2.5 text-caption',
                shape.item,
              )}
            >
              <p className="font-medium text-foreground">{t('Previous setup needs review')}</p>
              <p className="text-muted-foreground">
                {t(
                  pending.project
                    ? 'A cloud project was identified. Connect to that exact project.'
                    : pending.canRetry
                      ? 'Retry the same reviewed cloud setup to recover its result.'
                      : 'The previous result could not be verified. Inspect synced projects before choosing a new action.',
                )}
              </p>
              <div className="mt-1 flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  size="compact"
                  disabled={submitting}
                  onClick={() => {
                    onRecordAction?.({ action: 'manage_clicked', trigger_reason: 'attention' });
                    onOpenChange(false);
                    onOpenManage();
                  }}
                >
                  {t('Manage synced projects')}
                </Button>
              </div>
              {changedIntent && (
                <label className="mt-1 flex items-start gap-2 text-caption text-foreground">
                  <input
                    type="checkbox"
                    checked={newDecision}
                    onChange={(event) => setNewDecision(event.target.checked)}
                  />
                  {t(
                    'I reviewed the account projects and am choosing a new cloud project or connection.',
                  )}
                </label>
              )}
            </div>
          )}

          {blocked && (
            <div
              className={cn(
                'flex flex-col gap-2 border border-border bg-surface-1 px-3 py-2.5 text-caption',
                shape.item,
              )}
            >
              <p className="font-medium text-foreground">
                {t('Plan limit reached')}
                {quotaDimensions(exceeded) ? ` · ${quotaDimensions(exceeded)}` : ''}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={() => {
                    onRecordAction?.({ action: 'manage_clicked', trigger_reason: 'quota' });
                    onOpenChange(false);
                    onOpenManage();
                  }}
                >
                  {t('Manage synced projects')}
                </Button>
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={() => {
                    onRecordAction?.({ action: 'upgrade_clicked', trigger_reason: 'quota' });
                    onOpenChange(false);
                    onOpenAccount();
                  }}
                >
                  {t('Upgrade')}
                </Button>
              </div>
            </div>
          )}

          {(availableExistingProjects.length > 0 || retrieve) && (
            <details
              open={Boolean(retrieve || pending?.project || project)}
              className="text-caption text-muted-foreground"
            >
              <summary className="cursor-pointer select-none">
                {t('Connect to an existing cloud project')}
              </summary>
              <select
                aria-label={t('Cloud project')}
                className={cn(
                  'mt-2 w-full border border-border bg-background px-2.5 py-1.5 text-body text-foreground',
                  shape.item,
                )}
                value={project}
                onChange={(event) => {
                  setProject(event.target.value);
                  setNewDecision(false);
                }}
              >
                <option value="" disabled={Boolean(retrieve)}>
                  {t(retrieve ? 'Select a cloud project' : 'Create a new cloud project')}
                </option>
                {availableExistingProjects.map((row) => (
                  <option
                    key={row.id}
                    value={row.id}
                    disabled={Boolean(row.boundRoot && row.boundRoot !== root)}
                  >
                    {row.name} · {publishedProjectDetail(row)}
                    {row.boundRoot && row.boundRoot !== root ? ` · ${t('Connected')}` : ''}
                  </option>
                ))}
              </select>
            </details>
          )}

          {shareReviewProps ? (
            <ShareExposureReview key={project} {...shareReviewProps}>
              {(verify, checking) => renderPreviewFooter(verify, checking)}
            </ShareExposureReview>
          ) : (
            renderPreviewFooter((confirm) => confirm(), false)
          )}
        </>
      ) : (
        <SyncDialogRetryFooter onCancel={() => onOpenChange(false)} onRetry={() => void load()} />
      )}
    </SyncDialogFrame>
  );
}
