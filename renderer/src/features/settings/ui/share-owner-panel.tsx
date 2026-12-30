/** Reviewed creation, replacement, clipboard copy, and revocation of an owner link. */
import { Folder, Link } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import type {
  ShareFile,
  SharePort,
  ShareReview,
  ShareTarget,
} from '@/features/settings/application/share-ports';
import {
  expectedSharingGeneration,
  shareFingerprint,
  useShareLifetime,
  useShareState,
} from '@/features/settings/hooks/use-share-state';
import { writeToClipboard } from '@/shared/ui/clipboard';

import { SettingsGroup, SettingsList, SettingsRow } from './rows';
import { SHARE_CONSENT, shareAvailability, shareCheckedLabel, shareStateLabel } from './share-copy';
import { syncText as t } from './sync-copy';
import { TransferUsage, syncBytes } from './sync-usage';

export function ShareOwnerPanel({
  port,
  target,
  name,
  localWarning,
  localCandidates,
  updateNow,
  reviewBlocked = false,
  showTransfer = true,
}: {
  port: SharePort;
  target: ShareTarget;
  name: string;
  localWarning?: string | undefined;
  localCandidates?: { count: number; paths: string[] } | undefined;
  updateNow?: (() => Promise<boolean>) | undefined;
  reviewBlocked?: boolean | undefined;
  showTransfer?: boolean | undefined;
}) {
  const [review, setReview] = useState<ShareReview>();
  const [reviewedName, setReviewedName] = useState<string>();
  const [pageNumber, setPageNumber] = useState(1);
  const [mode, setMode] = useState<'enable' | 'replace'>();
  const [stopReview, setStopReview] = useState<string>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [original, setOriginal] = useState<{ path: string; text: string | null }>();
  const { state, loading, update } = useShareState(port, target);
  const lifetime = useShareLifetime(target);
  const status = state?.status;
  const known = status && !state?.stale;
  const active = status?.grant === 'active';
  const unsupportedScope = active && status?.scopeVersion !== 1;
  const linksAvailable = status?.availability !== 'paused' && status?.availability !== 'suspended';
  const pending = state?.pending;
  const run = async (
    work: (guard: ReturnType<typeof lifetime>) => Promise<void>,
    failure = 'Unable to manage sharing. Check the current status and try again.',
  ) => {
    if (busy) return;
    const guard = lifetime();
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await work(guard);
      guard.check();
    } catch {
      if (!guard.signal.aborted) setError(t(failure));
    } finally {
      if (!guard.signal.aborted) setBusy(false);
    }
  };
  const clearReview = () => {
    setReview(undefined);
    setPageNumber(1);
    setMode(undefined);
    setOriginal(undefined);
  };
  const loadReview = async (decision: 'enable' | 'replace', guard: ReturnType<typeof lifetime>) => {
    clearReview();
    const next = await port.review(target, guard.signal);
    guard.check();
    setMode(decision);
    setReviewedName(next.name);
    setReview(next);
  };
  const startReview = (decision: 'enable' | 'replace') =>
    void run(async (guard) => {
      await loadReview(decision, guard);
    });
  const nextPage = () =>
    void run(async (guard) => {
      if (!review?.nextCursor) return;
      let next: ShareReview;
      try {
        next = await port.review(target, guard.signal, {
          reviewId: review.reviewId,
          cursor: review.nextCursor,
        });
      } catch {
        guard.check();
        if (mode) await loadReview(mode, guard);
        setError(t('The reviewed files or sharing changed. Review again.'));
        return;
      }
      guard.check();
      if (
        next.reviewId !== review.reviewId ||
        next.generation !== review.generation ||
        next.syncEpoch !== review.syncEpoch ||
        next.headSeq !== review.headSeq ||
        next.scopeVersion !== review.scopeVersion
      ) {
        if (mode) await loadReview(mode, guard);
        setError(t('The reviewed files or sharing changed. Review again.'));
        return;
      }
      setOriginal(undefined);
      setReview(next);
      setPageNumber((page) => page + 1);
    }, 'The reviewed files or sharing changed. Review again.');
  const readOriginal = (file: ShareFile) =>
    void run(async (guard) => {
      if (!review) return;
      setOriginal(undefined);
      try {
        const result = await port.read(target, review.reviewId, file, guard.signal);
        guard.check();
        setOriginal({ path: file.path, text: result.text });
      } catch {
        guard.check();
        if (mode) await loadReview(mode, guard);
        setError(t('Unable to open the reviewed cloud original. Review again.'));
      }
    }, 'Unable to open the reviewed cloud original. Review again.');
  const create = () =>
    void run(async (guard) => {
      if (
        reviewBlocked ||
        !linksAvailable ||
        !mode ||
        !review ||
        review.scopeVersion !== 1 ||
        review.includedCount === 0
      )
        return;
      const latest = await update(guard.signal);
      guard.check();
      if (
        latest.stale ||
        latest.pending ||
        latest.status?.availability === 'paused' ||
        latest.status?.availability === 'suspended' ||
        !latest.status?.actions[mode] ||
        latest.status.generation !== review.generation
      ) {
        clearReview();
        if (latest.status?.actions[mode] && !latest.stale && !latest.pending)
          await loadReview(mode, guard);
        setError(t('The reviewed files or sharing changed. Review again.'));
        return;
      }
      let committed: string | undefined;
      try {
        // The opaque link is intentionally discarded. The user explicitly copies later.
        const result = await port.create(target, mode, review.reviewId, guard.signal);
        guard.check();
        committed = result.generation;
      } catch {
        guard.check();
      }
      clearReview();
      const current = await update(guard.signal);
      guard.check();
      if (current.stale || current.pending || committed === undefined) {
        setError(t('Sharing result uncertain. Recheck before trying again.'));
      } else if (current.status?.generation !== committed || current.status.grant !== 'active') {
        setError(t('Sharing changed. Review the current status and confirm again.'));
      } else {
        setMessage(t('Link ready. Copy it to share your knowledge base.'));
      }
    });
  const copy = () =>
    void run(async (guard) => {
      const before = await update(guard.signal);
      guard.check();
      if (
        before.stale ||
        before.pending ||
        before.status?.availability === 'paused' ||
        before.status?.availability === 'suspended' ||
        !before.status?.actions.copy ||
        before.status.scopeVersion !== 1 ||
        shareFingerprint(before) !== shareFingerprint(state)
      ) {
        setError(t('Sharing changed. Review the current status before copying.'));
        return;
      }
      const result = await port.copy(target, before.status.generation, guard.signal);
      guard.check();
      const after = await update(guard.signal);
      guard.check();
      if (
        after.stale ||
        after.pending ||
        after.status?.availability === 'paused' ||
        after.status?.availability === 'suspended' ||
        !after.status?.actions.copy ||
        after.status.scopeVersion !== 1 ||
        result.generation !== after.status.generation ||
        shareFingerprint(before) !== shareFingerprint(after)
      ) {
        setError(t('Sharing changed. Review the current status before copying.'));
        return;
      }
      await writeToClipboard(result.url);
      guard.check();
      setMessage(t('Library link copied.'));
    }, 'Unable to copy the link. Recheck the status and try again.');
  const stop = () =>
    void run(async (guard) => {
      if (stopReview === undefined) return;
      const latest = await update(guard.signal);
      guard.check();
      const generation = expectedSharingGeneration(latest);
      if (latest.available === false || generation !== stopReview) {
        setStopReview(undefined);
        setError(t('Sharing changed. Review the current status and confirm again.'));
        return;
      }
      try {
        await port.stop(target, stopReview, guard.signal);
        guard.check();
      } catch {
        guard.check();
        setError(t('Sharing may still be active.'));
      }
      setStopReview(undefined);
      clearReview();
      const confirmed = await update(guard.signal);
      guard.check();
      if (confirmed.stale || confirmed.pending || confirmed.status?.grant !== 'private')
        setError(t('Sharing may still be active.'));
    }, 'Sharing may still be active.');
  if (state?.available === false)
    return (
      <p role="status" className="text-caption text-muted-foreground">
        {t('Sharing controls unavailable')}
      </p>
    );
  return (
    <SettingsGroup
      title={t(
        known && status.actions.enable && linksAvailable
          ? 'Share knowledge base'
          : 'Manage sharing',
      )}
    >
      <SettingsList>
        <SettingsRow
          title={
            <span className="flex items-center gap-1.5 wrap-anywhere">
              <Link aria-hidden className="size-3.5" />
              {review?.name ?? reviewedName ?? name}
            </span>
          }
          detail={[shareStateLabel(state), shareAvailability(state), shareCheckedLabel(state)]
            .filter(Boolean)
            .join(' · ')}
        >
          {state?.account && (
            <p className="text-caption wrap-anywhere text-muted-foreground">{state.account}</p>
          )}
          {state?.stale && status && (
            <p className="text-caption text-muted-foreground">
              {t('Last known state')} · {t(active ? 'Anyone with the link · View only' : 'Private')}
            </p>
          )}
          {unsupportedScope && (
            <p role="status" className="text-caption text-muted-foreground">
              {t(
                'This link uses a newer sharing format scope. Additional cloud files may be visible. Stop sharing or update the app to manage the link.',
              )}
            </p>
          )}
          {known &&
            active &&
            linksAvailable &&
            !unsupportedScope &&
            !status.actions.copy &&
            !status.actions.replace && (
              <p className="text-caption text-muted-foreground">
                {t('Link actions are currently disabled. You can still stop sharing.')}
              </p>
            )}
          {localWarning && (
            <p className="mt-1 text-caption text-muted-foreground">{localWarning}</p>
          )}
          {localCandidates && localCandidates.count > 0 && (
            <div className="mt-1 text-caption text-muted-foreground">
              <p>{t('Sample of eligible local files. Other changes may sync later.')}</p>
              <ul className="max-h-24 overflow-auto">
                {localCandidates.paths.map((path) => (
                  <li className="wrap-anywhere" key={path}>
                    {path}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {reviewBlocked && (
            <p className="mt-1 text-caption text-muted-foreground">
              {t('Review the current cloud files again after synchronization.')}
            </p>
          )}
          {pending && (
            <p role="status" className="text-caption text-muted-foreground">
              {t(
                pending.action === 'stop'
                  ? 'Sharing may still be active.'
                  : 'Sharing result uncertain. Recheck before trying again.',
              )}
            </p>
          )}
          {known && showTransfer && (active || !status.actions.enable) && (
            <TransferUsage usage={status.usage} />
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              disabled={busy || loading}
              variant="secondary"
              onClick={() =>
                void run(async (guard) => {
                  await update(guard.signal);
                })
              }
            >
              {t('Recheck sharing')}
            </Button>
            {known && linksAvailable && status.actions.enable && !pending && !review && (
              <Button
                disabled={busy || loading || reviewBlocked}
                onClick={() => startReview('enable')}
              >
                {t('Review files and create link')}
              </Button>
            )}
            {known &&
              linksAvailable &&
              status.scopeVersion === 1 &&
              status.actions.copy &&
              !pending && (
                <Button disabled={busy || loading} variant="secondary" onClick={copy}>
                  {t('Copy library link')}
                </Button>
              )}
            {known &&
              linksAvailable &&
              status.scopeVersion === 1 &&
              status.actions.replace &&
              !pending &&
              !review && (
                <Button
                  disabled={busy || loading || reviewBlocked}
                  variant="secondary"
                  onClick={() => startReview('replace')}
                >
                  {t('Replace link')}
                </Button>
              )}
            {((status?.actions.stop && (active || status.actions.enable || state?.stale)) ||
              pending) &&
              stopReview === undefined && (
                <Button
                  disabled={busy || loading}
                  variant="secondary"
                  onClick={() => {
                    clearReview();
                    setStopReview(expectedSharingGeneration(state));
                  }}
                >
                  {t(active ? 'Stop sharing' : 'Cancel pending sharing')}
                </Button>
              )}
          </div>
          {error && (
            <p role="alert" className="mt-2 text-caption text-muted-foreground">
              {error}
            </p>
          )}
          {message && (
            <p role="status" className="mt-2 text-caption text-muted-foreground">
              {message}
            </p>
          )}
        </SettingsRow>
        {stopReview !== undefined && (
          <SettingsRow
            title={t(active ? 'Confirm Stop sharing' : 'Cancel pending sharing')}
            detail={t(
              'Existing links will stop working. Content already copied by readers cannot be recalled.',
            )}
          >
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy} variant="secondary" onClick={() => setStopReview(undefined)}>
                {t('Cancel')}
              </Button>
              <Button disabled={busy} onClick={stop}>
                {t('Confirm Stop')}
              </Button>
            </div>
          </SettingsRow>
        )}
        {review && mode && (
          <SettingsRow
            title={<span className="wrap-anywhere">{review.name}</span>}
            detail={review.account}
          >
            <p className="text-body">
              {review.includedCount.toLocaleString()} {t('files')} ·{' '}
              {review.folderCount.toLocaleString()} {t('folders')} ·{' '}
              {review.excludedCount.toLocaleString()} {t('excluded')}
            </p>
            <p className="mt-2 text-caption text-muted-foreground">
              {t('Current committed cloud files. Other devices may have unsynced changes.')}
            </p>
            {updateNow && (
              <Button
                className="mt-2"
                disabled={busy || reviewBlocked}
                variant="secondary"
                onClick={() =>
                  void run(async (guard) => {
                    clearReview();
                    const updated = await updateNow();
                    guard.check();
                    setMessage(
                      t(
                        updated
                          ? 'Update requested. Review the current cloud files again after synchronization.'
                          : 'Review the current cloud files again before sharing.',
                      ),
                    );
                  })
                }
              >
                {t('Update now and review again')}
              </Button>
            )}
            <details className="mt-2 text-caption">
              <summary className="cursor-pointer">
                {t('Review files')} ({review.included.length})
              </summary>
              <ReviewFileTree files={review.included} busy={busy} onRead={readOriginal} />
            </details>
            {original && (
              <section aria-label={original.path} className="mt-2 min-w-0 border border-border p-2">
                <p className="text-caption font-medium wrap-anywhere">{original.path}</p>
                <pre className="mt-2 max-h-72 overflow-auto text-caption wrap-anywhere whitespace-pre-wrap select-text">
                  {original.text ?? t('Cloud original text unavailable')}
                </pre>
                <Button size="compact" variant="secondary" onClick={() => setOriginal(undefined)}>
                  {t('Close preview')}
                </Button>
              </section>
            )}
            <details className="mt-2 text-caption">
              <summary className="cursor-pointer">
                {t('Review exclusions')} ({review.excluded.length})
              </summary>
              <ul className="mt-1 max-h-44 space-y-1 overflow-auto">
                {review.excluded.map((file) => (
                  <li key={file.path} className="wrap-anywhere">
                    {file.path} · {t('share exclusion ' + file.reason)}
                  </li>
                ))}
              </ul>
            </details>
            <div className="mt-2 flex flex-wrap gap-2">
              {pageNumber > 1 && (
                <Button disabled={busy} variant="secondary" onClick={() => startReview(mode)}>
                  {t('Review from first page')}
                </Button>
              )}
              {review.nextCursor && (
                <Button disabled={busy} variant="secondary" onClick={nextPage}>
                  {t('Next page')}
                </Button>
              )}
            </div>
            <p className="mt-2 text-caption text-muted-foreground">
              {t('Page')} {pageNumber.toLocaleString()}
            </p>
            <p className="mt-2 text-caption text-muted-foreground">
              {t(
                'Eligible Markdown and text files up to 1 MB are shared. Agent instructions and generated Sync conflict and recovery copies are excluded. Review confidential content and use a dedicated project for public files.',
              )}
            </p>
            <p className="mt-3 text-body">{t(SHARE_CONSENT)}</p>
            {mode === 'replace' && (
              <p className="mt-1 text-caption text-muted-foreground">
                {t('Replacing this link breaks all previous links.')}
              </p>
            )}
            {review.scopeVersion !== 1 && (
              <p role="status" className="mt-1 text-caption text-muted-foreground">
                {t('This sharing format scope requires an updated app.')}
              </p>
            )}
            {review.includedCount === 0 && (
              <p role="status" className="mt-1 text-caption text-muted-foreground">
                {t('No eligible cloud files to share.')}
              </p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button disabled={busy} variant="secondary" onClick={clearReview}>
                {t('Cancel')}
              </Button>
              <Button
                disabled={
                  busy ||
                  reviewBlocked ||
                  loading ||
                  !known ||
                  !linksAvailable ||
                  !status.actions[mode] ||
                  Boolean(pending) ||
                  review.includedCount === 0 ||
                  review.scopeVersion !== 1
                }
                onClick={create}
              >
                {t(mode === 'enable' ? 'Create link' : 'Confirm replacement')}
              </Button>
            </div>
          </SettingsRow>
        )}
      </SettingsList>
    </SettingsGroup>
  );
}

/** Folder-relative inventory for the current pinned page. */
function ReviewFileTree({
  files,
  busy,
  onRead,
}: {
  files: ShareFile[];
  busy: boolean;
  onRead(file: ShareFile): void;
}) {
  const folders = new Map<string, ShareFile[]>();
  for (const file of files) {
    const parent = file.path.slice(0, Math.max(0, file.path.lastIndexOf('/')));
    const siblings = folders.get(parent) ?? [];
    siblings.push(file);
    folders.set(parent, siblings);
  }
  return (
    <ul className="mt-1 max-h-56 space-y-2 overflow-auto">
      {Array.from(folders, ([path, items]) => (
        <li key={path}>
          {path && (
            <span className="flex items-center gap-1.5 font-medium wrap-anywhere">
              <Folder aria-hidden className="size-3.5 shrink-0" />
              {path}
            </span>
          )}
          <ul className={path ? 'ml-3 border-l border-border pl-2' : ''}>
            {items.map((file) => (
              <li
                key={file.path}
                className="flex flex-wrap items-center justify-between gap-1 border-b border-border py-1"
              >
                <span className="min-w-0 wrap-anywhere">
                  {file.path.split('/').at(-1)} · {syncBytes(file.size)}
                </span>
                <Button
                  size="compact"
                  disabled={busy}
                  variant="secondary"
                  aria-label={t('Open cloud original') + ' · ' + file.path}
                  onClick={() => onRead(file)}
                >
                  {t('Open cloud original')}
                </Button>
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}
