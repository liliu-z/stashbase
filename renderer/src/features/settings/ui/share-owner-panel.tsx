/** Reviewed creation, replacement, clipboard copy, and revocation of an owner link. */
import { Link } from 'lucide-react';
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
import {
  allowedShareScopes,
  shareScopeAllowed,
  shareScopeName,
  type ShareScope,
  shareAvailability,
  shareCheckedLabel,
  shareStateLabel,
} from './share-copy';
import { ShareLinkReview } from './share-link-review';
import { syncText as t } from './sync-copy';
import { TransferUsage } from './sync-usage';

export function ShareOwnerPanel({
  port,
  target,
  name,
  localWarning,
  localCandidates,
  updateNow,
  reviewBlocked = false,
  showTransfer = true,
  onCancelReview,
}: {
  port: SharePort;
  target: ShareTarget;
  name: string;
  localWarning?: string | undefined;
  localCandidates?: { count: number; paths: string[] } | undefined;
  updateNow?: (() => Promise<boolean>) | undefined;
  reviewBlocked?: boolean | undefined;
  showTransfer?: boolean | undefined;
  onCancelReview?: (() => void) | undefined;
}) {
  const [review, setReview] = useState<ShareReview>();
  const [reviewedName, setReviewedName] = useState<string>();
  const [pageNumber, setPageNumber] = useState(1);
  const [mode, setMode] = useState<'enable' | 'replace'>();
  const [chosenScope, setChosenScope] = useState<ShareScope>();
  const [requestedScope, setRequestedScope] = useState<ShareScope>();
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
  const unsupportedScope = active && !shareScopeAllowed(status, status?.scopeVersion);
  const scopeOptions = allowedShareScopes(status);
  const selectedScope =
    chosenScope ?? scopeOptions.find((scope) => scope === (status?.scopeVersion ?? 1));
  const selectedScopeAllowed = shareScopeAllowed(status, selectedScope);
  const canSelectScope =
    (status?.allowedScopes !== undefined && scopeOptions.length > 1) ||
    (chosenScope !== undefined && !selectedScopeAllowed && scopeOptions.length > 0);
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
    setRequestedScope(undefined);
    setOriginal(undefined);
  };
  const loadReview = async (
    decision: 'enable' | 'replace',
    guard: ReturnType<typeof lifetime>,
    scope?: ShareScope,
  ) => {
    clearReview();
    const next =
      scope === undefined
        ? await port.review(target, guard.signal)
        : await port.review(target, guard.signal, { scopeVersion: scope });
    guard.check();
    if (scope !== undefined && next.scopeVersion !== scope)
      throw new Error('share_precondition_failed');
    setMode(decision);
    setRequestedScope(scope);
    setReviewedName(next.name);
    setReview(next);
  };
  const startReview = (decision: 'enable' | 'replace') =>
    void run(async (guard) => {
      await loadReview(decision, guard, status?.allowedScopes ? selectedScope : undefined);
    });
  const nextPage = () =>
    void run(async (guard) => {
      if (!review?.nextCursor) return;
      let next: ShareReview;
      try {
        next = await port.review(target, guard.signal, {
          reviewId: review.reviewId,
          cursor: review.nextCursor,
          ...(requestedScope !== undefined ? { scopeVersion: requestedScope } : {}),
        });
      } catch {
        guard.check();
        if (mode) await loadReview(mode, guard, requestedScope);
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
        if (mode) await loadReview(mode, guard, requestedScope);
        setError(t('The reviewed files or sharing changed. Review again.'));
        return;
      }
      setOriginal(undefined);
      setReview(next);
      setPageNumber((page) => page + 1);
    }, 'The reviewed files or sharing changed. Review again.');
  const readOriginal = (file: ShareFile) =>
    void run(async (guard) => {
      if (!review || file.kind === 'image' || file.kind === 'pdf') return;
      setOriginal(undefined);
      try {
        const result = await port.read(target, review.reviewId, file, guard.signal);
        guard.check();
        setOriginal({ path: file.path, text: result.text });
      } catch {
        guard.check();
        if (mode) await loadReview(mode, guard, requestedScope);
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
        !shareScopeAllowed(status, review.scopeVersion) ||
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
        !shareScopeAllowed(latest.status, review.scopeVersion) ||
        latest.status.generation !== review.generation
      ) {
        clearReview();
        if (
          latest.status?.actions[mode] &&
          !latest.stale &&
          !latest.pending &&
          shareScopeAllowed(latest.status, review.scopeVersion)
        )
          await loadReview(mode, guard, requestedScope);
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
      } else if (
        current.status?.generation !== committed ||
        current.status.grant !== 'active' ||
        current.status.scopeVersion !== review.scopeVersion
      ) {
        setError(t('Sharing changed. Review the current status and confirm again.'));
      } else {
        setChosenScope(undefined);
        const copyAvailable =
          current.status.actions.copy &&
          shareScopeAllowed(current.status, current.status.scopeVersion) &&
          current.status.availability !== 'paused' &&
          current.status.availability !== 'suspended';
        setMessage(
          t(
            copyAvailable
              ? 'Link ready. Copy it to share your knowledge base.'
              : 'Sharing is active. Link copying is currently unavailable.',
          ),
        );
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
        !shareScopeAllowed(before.status, before.status.scopeVersion) ||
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
        !shareScopeAllowed(after.status, after.status.scopeVersion) ||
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
          {active && (
            <p className="text-caption text-muted-foreground">
              {t('Approved file types')} · {shareScopeName(status.scopeVersion)}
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
          {localCandidates && active && status.scopeVersion !== 1 && (
            <p className="text-caption text-muted-foreground">
              {t('This sample covers text only. Additional media may become visible when synced.')}
            </p>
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
          {known &&
            canSelectScope &&
            linksAvailable &&
            !pending &&
            !review &&
            (status.actions.enable || (status.actions.replace && !unsupportedScope)) && (
              <label className="mt-2 flex flex-col gap-1 text-caption text-muted-foreground">
                {t(active ? 'File types for replacement link' : 'File types for new link')}
                <select
                  className="h-8 border border-border bg-background px-2 text-body text-foreground"
                  value={selectedScopeAllowed ? selectedScope : ''}
                  disabled={busy || loading || reviewBlocked}
                  onChange={(event) =>
                    setChosenScope(
                      scopeOptions.find((scope) => String(scope) === event.target.value),
                    )
                  }
                >
                  {!selectedScopeAllowed && (
                    <option value="" disabled>
                      {t('Select file types')}
                    </option>
                  )}
                  {scopeOptions.map((scope) => (
                    <option key={scope} value={scope}>
                      {shareScopeName(scope)}
                    </option>
                  ))}
                </select>
              </label>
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
                disabled={busy || loading || reviewBlocked || !selectedScopeAllowed}
                onClick={() => startReview('enable')}
              >
                {t('Review files and create link')}
              </Button>
            )}
            {known && linksAvailable && !unsupportedScope && status.actions.copy && !pending && (
              <Button disabled={busy || loading} variant="secondary" onClick={copy}>
                {t('Copy library link')}
              </Button>
            )}
            {known &&
              linksAvailable &&
              !unsupportedScope &&
              status.actions.replace &&
              !pending &&
              !review && (
                <Button
                  disabled={busy || loading || reviewBlocked || !selectedScopeAllowed}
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
          <ShareLinkReview
            review={review}
            mode={mode}
            currentScope={
              status?.generation === review.generation ? status.scopeVersion : undefined
            }
            pageNumber={pageNumber}
            original={original}
            busy={busy}
            reviewBlocked={reviewBlocked}
            scopeUnavailable={!shareScopeAllowed(status, review.scopeVersion)}
            confirmDisabled={
              busy ||
              reviewBlocked ||
              loading ||
              !known ||
              !linksAvailable ||
              !status.actions[mode] ||
              Boolean(pending) ||
              review.includedCount === 0 ||
              !shareScopeAllowed(status, review.scopeVersion)
            }
            onUpdateNow={
              updateNow
                ? () =>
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
                : undefined
            }
            onRead={readOriginal}
            onCloseOriginal={() => setOriginal(undefined)}
            onFirstPage={() => void run((guard) => loadReview(mode, guard, requestedScope))}
            onNextPage={nextPage}
            onCancel={() => {
              onCancelReview?.();
              clearReview();
            }}
            onConfirm={create}
          />
        )}
      </SettingsList>
    </SettingsGroup>
  );
}
