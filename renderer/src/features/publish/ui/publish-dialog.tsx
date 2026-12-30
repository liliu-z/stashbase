/** Controlled modal workflow for publishing an open project (review, upload progress, live link, unpublish). */
import { Check, Copy, ExternalLink, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useEffectEvent, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Tooltip } from '@/components/ui/tooltip';
import {
  PublishRequestError,
  type PublishPort,
  type PublishPreviewView,
  type PublishQuotaDimension,
  type PublishStatusView,
} from '@/features/publish/application/ports';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

import {
  isPlaceholderPublishUrl,
  isPrivatePreviewUrl,
  publishBytes,
  publishQuotaDimensions,
  publishReason,
  publishText as t,
} from './publish-copy';

type ViewMode = 'overview' | 'review' | 'confirm-unpublish';

export interface PublishDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  root: string;
  api: PublishPort;
  status: PublishStatusView;
  signedIn: boolean;
  hasDirtyDrafts(): boolean;
  onCopyLink?: (() => void) | undefined;
  onFlushDrafts(): Promise<boolean>;
  onRefresh(checkChanges?: boolean): void;
  onOpenExternal(href: string): void;
  onOpenAccount(): void;
  onOpenManage(): void;
}

export function PublishDialog(props: PublishDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {props.open ? <PublishDialogContent {...props} /> : null}
    </Dialog>
  );
}

function PublishDialogContent({
  onOpenChange,
  root,
  api,
  status,
  signedIn,
  hasDirtyDrafts,
  onCopyLink,
  onFlushDrafts,
  onRefresh,
  onOpenExternal,
  onOpenAccount,
  onOpenManage,
}: PublishDialogProps) {
  const shape = useShape();
  const request = useRequestSignals();
  const [mode, setMode] = useState<ViewMode>('overview');
  const [preview, setPreview] = useState<PublishPreviewView | null>(null);
  const [busy, setBusy] = useState(false);
  const [dirtyBlocked, setDirtyBlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quotaError, setQuotaError] = useState<PublishQuotaDimension[] | null>(null);
  const [copied, setCopied] = useState(false);

  const target = status.target ?? null;
  const targetIsPrivate = target ? isPrivatePreviewUrl(target.url) : false;
  const targetIsPlaceholder = target ? isPlaceholderPublishUrl(target.url) : false;
  const reviewIsPrivate = Boolean(
    preview?.existingPublication && isPrivatePreviewUrl(preview.existingPublication.url),
  );
  const activeJob = status.activeJob ?? null;

  const loadReview = useCallback(
    async (flushFirst: boolean) => {
      if (flushFirst) {
        const flushed = await onFlushDrafts();
        if (!flushed) {
          setDirtyBlocked(true);
          return;
        }
      } else if (hasDirtyDrafts()) {
        setDirtyBlocked(true);
        return;
      }
      setDirtyBlocked(false);
      const signal = request('preview');
      setBusy(true);
      setError(null);
      setQuotaError(null);
      try {
        const result = await api.preview(
          root,
          status.scope ?? '',
          AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
        );
        if (signal.aborted) return;
        setPreview(result);
        setMode('review');
      } catch (cause) {
        if (signal.aborted) return;
        const code = cause instanceof PublishRequestError ? cause.code : 'local-error';
        setError(publishReason(code));
        if (cause instanceof PublishRequestError && cause.exceeded?.length) {
          setQuotaError(cause.exceeded);
        }
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    },
    [api, hasDirtyDrafts, onFlushDrafts, request, root, status.scope],
  );

  const onDialogOpened = useEffectEvent(() => {
    onRefresh(true);
    if (signedIn && !target && !activeJob) {
      void loadReview(false);
    }
  });

  useEffect(() => {
    const timer = setTimeout(() => onDialogOpened(), 0);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!activeJob) return;
    const timer = setInterval(() => onRefresh(false), 500);
    return () => clearInterval(timer);
  }, [activeJob, onRefresh]);

  const executePublish = async () => {
    if (!preview) return;
    const signal = request('publish');
    setBusy(true);
    setError(null);
    setQuotaError(null);
    try {
      await api.publish(
        root,
        status.scope ?? '',
        preview.previewId,
        preview.defaultTitle,
        AbortSignal.any([signal, AbortSignal.timeout(600_000)]),
      );
      if (signal.aborted) return;
      setPreview(null);
      setMode('overview');
      onRefresh(true);
    } catch (cause) {
      if (signal.aborted) return;
      const code = cause instanceof PublishRequestError ? cause.code : 'local-error';
      setError(publishReason(code));
      if (cause instanceof PublishRequestError && cause.exceeded?.length) {
        setQuotaError(cause.exceeded);
      }
      if (
        code === 'publish_precondition_failed' ||
        code === 'idempotency_conflict' ||
        code === 'preview-expired'
      ) {
        setPreview(null);
        setMode('overview');
      }
      onRefresh(true);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const cancelPublish = async () => {
    const signal = request('cancel');
    try {
      await api.cancel(root, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      onRefresh(false);
    } catch {
      /* Cancel is best-effort; status refresh reconciles final state. */
    }
  };

  const executeUnpublish = async () => {
    const signal = request('unpublish');
    setBusy(true);
    setError(null);
    try {
      await api.unpublishProject(
        root,
        status.scope ?? '',
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      );
      if (signal.aborted) return;
      setMode('overview');
      setPreview(null);
      onRefresh(true);
    } catch (cause) {
      if (signal.aborted) return;
      const code = cause instanceof PublishRequestError ? cause.code : 'local-error';
      setError(publishReason(code));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const copyLink = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      onCopyLink?.();
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* Clipboard may be unavailable in restricted contexts. */
    }
  };

  const exceeded = preview?.exceeded ?? quotaError ?? [];
  const blockedByQuota = exceeded.length > 0;
  const progress = activeJob?.progress;
  const phaseLabel =
    progress?.phase === 'committing'
      ? t('Publishing…')
      : progress?.phase === 'uploading'
        ? t('Uploading…')
        : t('Preparing…');

  return (
      <DialogContent
        initialFocus={mode === 'confirm-unpublish' ? 'first' : 'panel'}
        width="narrow"
      >
        <DialogHeader className="pr-8">
          <DialogTitle>
            {mode === 'confirm-unpublish'
              ? t('Unpublish')
              : mode === 'review' && preview?.existingPublication
                ? t('Publish update')
                : mode === 'overview' && target && !activeJob && signedIn
                  ? t(targetIsPrivate ? 'Private preview' : 'Published')
                  : t('Publish')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'confirm-unpublish'
              ? t(
                  targetIsPrivate
                    ? 'The private preview will be removed. Local files stay untouched.'
                    : 'The public link will stop working. Local files stay untouched.',
                )
              : mode === 'overview' && target && !activeJob && signedIn
                ? targetIsPrivate
                  ? `${t('Only visible to your signed-in account.')} · ${target.fileCount.toLocaleString()} ${t('files')} · ${publishBytes(target.storageBytes)}`
                  : `${target.title} · ${target.fileCount.toLocaleString()} ${t('files')} · ${publishBytes(target.storageBytes)}`
                : t(
                    reviewIsPrivate
                      ? 'Only visible to your signed-in account.'
                      : 'Anyone with the link can view this snapshot.',
                  )}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          {error && (
            <p role="alert" className="text-caption text-destructive">
              {error}
            </p>
          )}

          {!signedIn ? (
            <>
              <p className="text-caption text-muted-foreground">
                {t('Sign in to share a read-only link for this project.')}
              </p>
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
            </>
          ) : activeJob ? (
            <>
              <p className="text-body font-medium text-foreground">{phaseLabel}</p>
              {progress && (
                <>
                  <progress
                    aria-label={t('Publishing')}
                    className="h-2 w-full"
                    max={Math.max(1, progress.totalUploads)}
                    value={Math.min(progress.filesUploaded, progress.totalUploads)}
                  />
                  <p className="text-caption text-muted-foreground">
                    {progress.filesUploaded.toLocaleString()} /{' '}
                    {progress.totalUploads.toLocaleString()} {t('files')} ·{' '}
                    {publishBytes(progress.bytesUploaded)} /{' '}
                    {publishBytes(progress.totalUploadBytes)}
                  </p>
                </>
              )}
              <DialogFooter>
                <Button variant="tertiary" onClick={() => void cancelPublish()}>
                  {t('Cancel')}
                </Button>
              </DialogFooter>
            </>
          ) : dirtyBlocked ? (
            <>
              <p className="text-body font-medium text-foreground">{t('Unsaved drafts')}</p>
              <p className="text-caption text-muted-foreground">
                {t('Save open drafts before publishing.')}
              </p>
              <DialogFooter>
                <Button variant="tertiary" onClick={() => setDirtyBlocked(false)}>
                  {t('Cancel')}
                </Button>
                <Button disabled={busy} onClick={() => void loadReview(true)}>
                  {t('Save and continue')}
                </Button>
              </DialogFooter>
            </>
          ) : mode === 'confirm-unpublish' && target ? (
            <>
              <div
                className={cn(
                  'border border-border bg-surface-1 px-3 py-2 text-caption text-muted-foreground',
                  shape.item,
                )}
              >
                <p className="truncate select-all">{target.url}</p>
              </div>
              <DialogFooter>
                <Button variant="tertiary" disabled={busy} onClick={() => setMode('overview')}>
                  {t('Cancel')}
                </Button>
                <Button
                  className="text-destructive destructive-on-accent hover:text-destructive"
                  disabled={busy}
                  leadingIcon={Trash2}
                  variant="secondary"
                  onClick={() => void executeUnpublish()}
                >
                  {t('Unpublish')}
                </Button>
              </DialogFooter>
            </>
          ) : mode === 'review' && preview ? (
            <>
              <div className="flex flex-col gap-1 text-caption text-muted-foreground">
                <p>
                  <span className="font-medium text-foreground">{preview.defaultTitle}</span> ·{' '}
                  {preview.fileCount.toLocaleString()} {t('files')} ·{' '}
                  {publishBytes(preview.totalBytes)}
                  {preview.existingPublication
                    ? ` · +${preview.diff.added} / ~${preview.diff.modified} / -${preview.diff.removed}`
                    : ''}
                </p>
                {preview.skippedCount > 0 && (
                  <details>
                    <summary className="cursor-pointer">
                      {preview.skippedCount.toLocaleString()} {t('excluded')}
                    </summary>
                    <p className="mt-1">
                      {t(
                        'Hidden files, credentials, and files over 50 MB are excluded.',
                      )}
                    </p>
                    <ul className="mt-1 max-h-36 overflow-auto">
                      {preview.skips.map((row) => (
                        <li key={row.path} className="break-all">
                          {row.path} · {t(row.reason)}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>

              {blockedByQuota && (
                <div className={cn('border border-border p-3 text-caption', shape.item)}>
                  <p className="font-medium text-decision">{t('Plan limit reached')}</p>
                  <p className="mt-1 text-muted-foreground">
                    {publishQuotaDimensions(exceeded) ?? t('Affected limit unknown')}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button
                      size="compact"
                      variant="tertiary"
                      onClick={() => {
                        onOpenChange(false);
                        onOpenManage();
                      }}
                    >
                      {t('Manage published')}
                    </Button>
                    <Button
                      size="compact"
                      variant="tertiary"
                      onClick={() => {
                        onOpenChange(false);
                        onOpenAccount();
                      }}
                    >
                      {t('Upgrade')}
                    </Button>
                  </div>
                </div>
              )}

              <DialogFooter>
                <Button
                  variant="tertiary"
                  disabled={busy}
                  onClick={() => {
                    setPreview(null);
                    setMode('overview');
                    if (!target) onOpenChange(false);
                  }}
                >
                  {t('Cancel')}
                </Button>
                <Button
                  disabled={busy || blockedByQuota || preview.fileCount === 0}
                  onClick={() => void executePublish()}
                >
                  {t(preview.existingPublication ? 'Publish update' : 'Publish')}
                </Button>
              </DialogFooter>
            </>
          ) : target ? (
            <>
              {targetIsPlaceholder ? (
                <div
                  className={cn(
                    'border border-border bg-surface-1 px-3 py-2 text-caption text-muted-foreground',
                    shape.item,
                  )}
                >
                  <p>{t('Preview link unavailable. Refresh to fetch the updated link.')}</p>
                </div>
              ) : (
                <div
                  className={cn(
                    'flex h-9 items-center gap-0.5 border border-border bg-surface-1 pr-1 pl-3',
                    shape.item,
                  )}
                >
                  <span className="min-w-0 flex-1 truncate text-caption text-foreground select-all">
                    {target.url}
                  </span>
                  {!targetIsPrivate && (
                    <Tooltip content={t(copied ? 'Copied' : 'Copy link')} side="bottom">
                      <Button
                        aria-label={t(copied ? 'Copied' : 'Copy link')}
                        size="icon-compact"
                        variant="ghost"
                        onClick={() => void copyLink(target.url)}
                      >
                        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                      </Button>
                    </Tooltip>
                  )}
                  <Tooltip content={t('Open in browser')} side="bottom">
                    <Button
                      aria-label={t('Open in browser')}
                      size="icon-compact"
                      variant="ghost"
                      onClick={() => onOpenExternal(target.url)}
                    >
                      <ExternalLink aria-hidden="true" />
                    </Button>
                  </Tooltip>
                </div>
              )}

              {target.hasUnpublishedChanges && (
                <p className="text-caption text-muted-foreground">
                  {t('Unpublished changes')}
                  {target.changedCounts
                    ? ` · +${target.changedCounts.added} / ~${target.changedCounts.modified} / -${target.changedCounts.removed}`
                    : ''}
                </p>
              )}

              <DialogFooter className="justify-between">
                <Button
                  className="-ml-3 text-muted-foreground hover:text-destructive"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setMode('confirm-unpublish')}
                >
                  {t('Unpublish')}
                </Button>
                <Button
                  variant={target.hasUnpublishedChanges ? 'primary' : 'tertiary'}
                  disabled={busy}
                  onClick={() => void loadReview(false)}
                >
                  {t('Publish update')}
                </Button>
              </DialogFooter>
            </>
          ) : busy && mode === 'overview' && !target ? (
            <p role="status" className="text-caption text-muted-foreground">
              {t('Scanning files…')}
            </p>
          ) : (
            <DialogFooter>
              <Button variant="tertiary" onClick={() => onOpenChange(false)}>
                {t('Cancel')}
              </Button>
              <Button disabled={busy} onClick={() => void loadReview(false)}>
                {t('Publish')}
              </Button>
            </DialogFooter>
          )}
        </div>
      </DialogContent>
  );
}
