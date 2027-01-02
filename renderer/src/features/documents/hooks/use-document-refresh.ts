import { useCallback, useEffect, useRef } from 'react';

import { isFeatureError, isScopeLostError } from '@/shared/domain/feature-error';
import { RENDERER_POLLING_INTERVALS } from '@/shared/domain/polling-intervals';
import { usePageVisible } from '@/shared/runtime/use-page-visible';
import { useWindowFocus } from '@/shared/runtime/use-window-focus';

const TERMINAL_POLL_ERROR_KINDS = new Set([
  'missing',
  'not-generic',
  'scope-lost',
  'too-large',
  'unauthorized',
  'unsupported-encoding',
]);

/** Terminal file/scope refusals repeat the exact same 4xx on every 2 s timer
 *  tick (e.g. a moved or deleted file returning 404). Pause background polling
 *  until window focus or an explicit retry recovers the file. */
function isDocumentPollPausedError(error: unknown): boolean {
  return isFeatureError(error) && TERMINAL_POLL_ERROR_KINDS.has(error.kind);
}

/** External writers do not emit the host's tree revisions. Check only the
 *  visible document, retaining the query's last usable data on failure.
 *  `prepared` says opening the document just read it, so its first
 *  activation needs no immediate check of its own. */
export function useDocumentRefresh(
  active: boolean,
  refetch: (options: { cancelRefetch: boolean }) => Promise<unknown>,
  prepared = false,
  error?: unknown,
) {
  const visible = usePageVisible();
  const refresh = useCallback(() => {
    // Focus and the timer can coincide; let a pending read finish.
    void refetch({ cancelRefetch: false });
  }, [refetch]);

  const scopeLost = isScopeLostError(error);
  const unauthorized = isFeatureError(error) && error.kind === 'unauthorized';
  const pollPaused = isDocumentPollPausedError(error);

  useWindowFocus(refresh, active && visible && !scopeLost && !unauthorized);

  const skipCheck = useRef(prepared);
  const pollPausedRef = useRef(pollPaused);
  pollPausedRef.current = pollPaused;

  useEffect(() => {
    if (!active || !visible) return;
    if (!skipCheck.current && !pollPausedRef.current) refresh();
    skipCheck.current = false;
  }, [active, refresh, visible]);

  useEffect(() => {
    if (!active || !visible || pollPaused) return;
    const timer = setInterval(refresh, RENDERER_POLLING_INTERVALS.activeDocumentMs);
    return () => clearInterval(timer);
  }, [active, pollPaused, refresh, visible]);
}
