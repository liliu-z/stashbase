/** Sharing state and an explicit Stop option inside existing Sync confirmations. */
import { useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import type { SharePort, ShareTarget } from '@/features/settings/application/share-ports';
import {
  expectedSharingGeneration,
  shareFingerprint,
  useShareLifetime,
  useShareState,
} from '@/features/settings/hooks/use-share-state';

import {
  shareCheckedLabel,
  shareScopeAllowed,
  shareScopeName,
  shareStateLabel,
} from './share-copy';
import { syncText as t } from './sync-copy';

/** Recheck immediately before the existing reviewed Sync action. Unknown sharing never
 * blocks a local-first decision; changed evidence asks the owner to review once more. */
export function ShareExposureReview({
  port,
  target,
  description,
  candidates,
  candidateCoverageUnknown,
  busy,
  children,
}: {
  port: SharePort;
  target: ShareTarget;
  description: string;
  candidates?: { count: number; paths: string[] } | undefined;
  candidateCoverageUnknown?: boolean | undefined;
  busy: boolean;
  children(verify: (confirm: (fingerprint: string) => void) => void, checking: boolean): ReactNode;
}) {
  const { state, loading, update } = useShareState(port, target);
  const lifetime = useShareLifetime(target);
  const [checking, setChecking] = useState(false);
  const [stopGeneration, setStopGeneration] = useState<string>();
  const [notice, setNotice] = useState('');
  const active = state?.status?.grant === 'active';
  const widerScope = active && state?.status?.scopeVersion !== 1;
  const knownMediaScope =
    widerScope && shareScopeAllowed(state?.status, state?.status?.scopeVersion);
  const generation = expectedSharingGeneration(state);
  const verify = (confirm: (fingerprint: string) => void) => {
    if (checking || busy || loading) return;
    if (state?.available === false) {
      confirm(shareFingerprint(state));
      return;
    }
    const guard = lifetime();
    const reviewed = shareFingerprint(state);
    setChecking(true);
    setNotice('');
    void update(guard.signal)
      .then((latest) => {
        guard.check();
        if (shareFingerprint(latest) === reviewed) confirm(reviewed);
        else setNotice(t('Sharing changed. Review the current status and confirm again.'));
      })
      .catch(() => {
        if (!guard.signal.aborted) setNotice(t('Sharing status unknown'));
      })
      .finally(() => {
        if (!guard.signal.aborted) setChecking(false);
      });
  };
  const stop = () => {
    if (stopGeneration === undefined || checking) return;
    const guard = lifetime();
    setChecking(true);
    setNotice('');
    void (async () => {
      try {
        const latest = await update(guard.signal);
        guard.check();
        if (expectedSharingGeneration(latest) !== stopGeneration) {
          setNotice(t('Sharing changed. Review the current status and confirm again.'));
          return;
        }
        let stopped = true;
        try {
          await port.stop(target, stopGeneration, guard.signal);
        } catch {
          stopped = false;
        }
        guard.check();
        const confirmed = await update(guard.signal);
        guard.check();
        if (
          !stopped ||
          confirmed.stale ||
          confirmed.pending ||
          confirmed.status?.grant !== 'private'
        )
          setNotice(t('Sharing may still be active.'));
      } catch {
        if (!guard.signal.aborted) setNotice(t('Sharing may still be active.'));
      } finally {
        if (!guard.signal.aborted) {
          setStopGeneration(undefined);
          setChecking(false);
        }
      }
    })();
  };
  const disabled = checking || loading || busy;
  return (
    <>
      {state?.available !== false && (
        <div className="my-2 space-y-1 border border-border p-2 text-caption">
          <p role="status" className="font-medium">
            {loading && !state ? t('Checking sharing…') : shareStateLabel(state)}
          </p>
          {(state?.stale || state?.pending) && state.status && (
            <p className="text-muted-foreground">
              {t('Last known state')} · {t(active ? 'Anyone with the link · View only' : 'Private')}
            </p>
          )}
          <p className="text-muted-foreground">{description}</p>
          {(active || !state || state.stale || state.pending) && candidates && (
            <div>
              <p className="font-medium">
                {candidates.count.toLocaleString()}{' '}
                {t(
                  widerScope
                    ? 'potentially visible local text files'
                    : 'potentially visible local files',
                )}
              </p>
              <ul className="mt-1 max-h-32 overflow-auto">
                {candidates.paths.map((path) => (
                  <li className="wrap-anywhere" key={path}>
                    {path}
                  </li>
                ))}
              </ul>
              {candidates.count > candidates.paths.length && (
                <p className="text-muted-foreground">
                  {t('Sample of eligible local files. Other changes may sync later.')}
                </p>
              )}
            </div>
          )}
          {knownMediaScope && (
            <p className="font-medium">
              {t('Approved file types')} · {shareScopeName(state?.status?.scopeVersion)}.{' '}
              {t(
                'Local review counts cover text only. Additional media may become visible when synced.',
              )}
            </p>
          )}
          {widerScope && !knownMediaScope && (
            <p className="font-medium">
              {t(
                'This link uses a newer sharing format scope. Additional cloud files may be visible.',
              )}
            </p>
          )}
          {(active || !state || state.stale || state.pending) &&
            (candidateCoverageUnknown || widerScope) && (
              <p className="font-medium">
                {t(
                  'Local sharing scope is unknown. More files may become visible when this device syncs.',
                )}
              </p>
            )}
          {shareCheckedLabel(state) && (
            <p className="text-muted-foreground">{shareCheckedLabel(state)}</p>
          )}
          {notice && <p role="alert">{notice}</p>}
          {(active || state?.pending || state?.stale) &&
            generation !== undefined &&
            (stopGeneration === undefined ? (
              <Button
                disabled={disabled}
                variant="secondary"
                size="compact"
                onClick={() => setStopGeneration(generation)}
              >
                {t('Stop sharing first')}
              </Button>
            ) : (
              <>
                <p>
                  {t(
                    'Existing links will stop working. Content already copied by readers cannot be recalled.',
                  )}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    disabled={disabled}
                    variant="secondary"
                    onClick={() => setStopGeneration(undefined)}
                  >
                    {t('Cancel')}
                  </Button>
                  <Button disabled={disabled} onClick={stop}>
                    {t('Confirm Stop')}
                  </Button>
                </div>
              </>
            ))}
        </div>
      )}
      {children(verify, disabled || stopGeneration !== undefined)}
    </>
  );
}

export function ShareUnpublishWarning({ port, target }: { port: SharePort; target: ShareTarget }) {
  const { state, loading } = useShareState(port, target);
  if (state?.available === false) return null;
  return (
    <p className="mt-2 text-caption text-muted-foreground" role="status">
      {loading && !state ? t('Checking sharing…') : shareStateLabel(state)} ·{' '}
      {t('Remove from Cloud immediately denies new reader requests for any active sharing link.')}
      {shareCheckedLabel(state) && ' · ' + shareCheckedLabel(state)}
    </p>
  );
}
