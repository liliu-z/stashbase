/** Focused confirmation dialog that removes a project from Cloud and converts it back to local-only. */
import { useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Dialog, DialogFooter } from '@/components/ui/dialog';
import {
  SyncRequestError,
  type SyncSettingsPort,
  type SyncUnpublishReview,
} from '@/features/settings/application/sync-ports';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

import type { CloudSyncActionInput } from './settings-types';
import { syncText as t } from './sync-copy';
import {
  SyncDialogFrame,
  SyncDialogRetryFooter,
  syncFailureMessage,
  syncFolderName,
  useDeferredSyncLoad,
} from './sync-dialog-shell';

export interface CloudSyncRemoveDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  root: string;
  project: string;
  api: SyncSettingsPort;
  accountGeneration: string | null | undefined;
  targetGeneration: string | null | undefined;
  onRefresh(): void;
  onRecordAction?: ((input: CloudSyncActionInput) => void) | undefined;
}

export function CloudSyncRemoveDialog(props: CloudSyncRemoveDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {props.open ? (
        <CloudSyncRemoveDialogContent
          key={`${props.root}:${props.project}:${props.targetGeneration ?? ''}`}
          {...props}
        />
      ) : null}
    </Dialog>
  );
}

function CloudSyncRemoveDialogContent({
  onOpenChange,
  root,
  project,
  api,
  accountGeneration,
  targetGeneration,
  onRefresh,
  onRecordAction,
}: CloudSyncRemoveDialogProps) {
  const shape = useShape();
  const request = useRequestSignals();
  const folderName = syncFolderName(root);
  const accountMatches = targetGeneration === accountGeneration;

  const [review, setReview] = useState<SyncUnpublishReview | null>(null);
  const [loading, setLoading] = useState(accountMatches);
  const [submitting, setSubmitting] = useState(false);
  const [acknowledge, setAcknowledge] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pausedScopeRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    if (!accountMatches || accountGeneration === undefined) return;
    if (!api.unpublishReview) {
      setError(t('Sync failed.'));
      setLoading(false);
      return;
    }
    const signal = request('review');
    setLoading(true);
    setError(null);
    setAcknowledge(false);
    try {
      const status = await api.status(root, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      if (signal.aborted) return;
      if (
        !status.available ||
        status.accountGeneration !== accountGeneration ||
        !status.scope ||
        !status.binding ||
        status.binding.foreign ||
        status.binding.project !== project
      ) {
        setReview(null);
        setError(t('Project or account changed. Reopen Cloud Sync.'));
        return;
      }
      if (status.binding.status !== 'paused') {
        await api.mutate(
          root,
          status.scope,
          { action: 'pause' },
          AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        );
        if (signal.aborted) return;
        pausedScopeRef.current = status.scope;
      }
      const next = await api.unpublishReview(
        accountGeneration,
        project,
        AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      );
      if (signal.aborted) return;
      setReview(next);
    } catch (cause) {
      if (signal.aborted) return;
      setError(syncFailureMessage(cause, 'Unable to check synced projects. Try again online.'));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [accountGeneration, accountMatches, api, project, request, root]);

  useDeferredSyncLoad(accountMatches, load);

  const resumeIfPausedByDialog = useCallback(() => {
    const scope = pausedScopeRef.current;
    pausedScopeRef.current = null;
    if (!scope) return;
    void api
      .mutate(root, scope, { action: 'resume' }, AbortSignal.timeout(15_000))
      .catch(() => undefined) // swallowed: best-effort resume when review dialog is dismissed
      .finally(() => onRefresh());
  }, [api, onRefresh, root]);

  // If the dialog closes via Escape/backdrop without confirming, resume sync if we paused it.
  useEffect(() => () => resumeIfPausedByDialog(), [resumeIfPausedByDialog]);

  const cancel = () => {
    if (submitting) return;
    if (review) onRecordAction?.({ action: 'unpublish_cancelled' });
    resumeIfPausedByDialog();
    onOpenChange(false);
  };

  const confirm = async () => {
    if (!review || !api.unpublish || accountGeneration === undefined) return;
    const signal = request('unpublish');
    setSubmitting(true);
    setError(null);
    try {
      await api.unpublish(
        accountGeneration,
        review.project.id,
        review.reviewId,
        acknowledge,
        AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      );
      if (signal.aborted) return;
      pausedScopeRef.current = null;
      onRefresh();
      onOpenChange(false);
    } catch (cause) {
      if (signal.aborted) return;
      setError(syncFailureMessage(cause));
      if (cause instanceof SyncRequestError && cause.code === 'sync_precondition_failed') {
        setReview(null);
      }
      onRefresh();
    } finally {
      if (!signal.aborted) setSubmitting(false);
    }
  };

  const lossPossible = review !== null && review.unverifiedCount !== 0;

  return (
    <SyncDialogFrame
      initialFocus="first"
      title={t('Turn off Cloud Sync?')}
      description={`${folderName} ${t('will become a local-only project. Its cloud copy will be removed on all devices, freeing your Cloud Sync quota. Local files stay untouched.')}`}
      root={root}
      error={error}
    >
      {!accountMatches ? (
        <>
          <p className="text-caption text-muted-foreground">
            {t('Project or account changed. Reopen Cloud Sync.')}
          </p>
          <DialogFooter>
            <Button variant="tertiary" onClick={() => onOpenChange(false)}>
              {t('Close')}
            </Button>
          </DialogFooter>
        </>
      ) : loading ? (
        <>
          <p role="status" className="text-caption text-muted-foreground">
            {t('Checking local files before removing from Cloud…')}
          </p>
          <DialogFooter>
            <Button variant="tertiary" onClick={cancel}>
              {t('Cancel')}
            </Button>
          </DialogFooter>
        </>
      ) : review ? (
        <>
          <div
            className={cn(
              'flex flex-col gap-1.5 border border-border bg-surface-1 px-3 py-2.5 text-caption',
              shape.item,
            )}
          >
            {review.unverifiedCount === 0 ? (
              <p className="text-foreground">
                {t(
                  'All cloud files are verified in this folder. Local files stay untouched, and your Cloud Sync quota will be freed.',
                )}
              </p>
            ) : (
              <>
                <p className="font-medium text-foreground">
                  {review.unverifiedCount === null
                    ? t('Could not verify every cloud file in this folder.')
                    : `${review.unverifiedCount.toLocaleString()} ${t('cloud files could not be verified in this folder.')}`}
                </p>
                <p className="text-muted-foreground">
                  {t(
                    'Local files stay untouched, but any cloud-only files or un-downloaded changes on other devices will be removed.',
                  )}
                </p>
                {review.sampleUnverifiedPaths && review.sampleUnverifiedPaths.length > 0 && (
                  <details className="text-muted-foreground">
                    <summary className="cursor-pointer select-none">
                      {t('View unverified files')}
                    </summary>
                    <ul className="mt-1 max-h-32 space-y-0.5 overflow-auto">
                      {review.sampleUnverifiedPaths.map((filePath) => (
                        <li key={filePath} className="break-all">
                          {filePath}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </>
            )}
          </div>

          {lossPossible && (
            <label className="flex items-start gap-2 text-caption text-foreground">
              <input
                type="checkbox"
                checked={acknowledge}
                disabled={submitting}
                onChange={(event) => setAcknowledge(event.target.checked)}
              />
              {t('I understand cloud-only files may be removed and want to turn off Cloud Sync.')}
            </label>
          )}

          <DialogFooter>
            <Button variant="tertiary" disabled={submitting} onClick={cancel}>
              {t('Cancel')}
            </Button>
            <Button
              disabled={submitting || (lossPossible && !acknowledge)}
              loading={submitting}
              onClick={() => void confirm()}
            >
              {t('Turn off Sync')}
            </Button>
          </DialogFooter>
        </>
      ) : (
        <SyncDialogRetryFooter onCancel={cancel} onRetry={() => void load()} />
      )}
    </SyncDialogFrame>
  );
}
