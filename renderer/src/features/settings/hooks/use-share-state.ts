/** Scoped owner-sharing evidence, refresh cadence, and command lifetime. */
import { focusManager, onlineManager, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef } from 'react';

import type {
  ShareOwnerState,
  SharePort,
  ShareTarget,
} from '@/features/settings/application/share-ports';
import { RENDERER_POLLING_INTERVALS } from '@/shared/domain/polling-intervals';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';
import { useWindowActivity } from '@/shared/runtime/use-window-focus';

function shareQueryKey(target: ShareTarget) {
  return ['settings', 'share', target.accountGeneration, target.project, target.root, target.scope];
}

/** Matches the scoped confirmation fingerprint validated by Node. */
export function shareFingerprint(state: ShareOwnerState | undefined): string {
  if (!state || state.stale || !state.status || state.pending) {
    if (state?.available === false) return 'unavailable';
    return [
      'unknown',
      state?.status?.generation,
      state?.pending?.action,
      state?.pending?.generation,
    ].join(':');
  }
  return [state.status.grant, state.status.generation, state.status.scopeVersion].join(':');
}

export function expectedSharingGeneration(state: ShareOwnerState | undefined): string | undefined {
  const current = state?.status?.generation;
  const pending = state?.pending?.generation;
  if (current === undefined) return pending;
  if (pending === undefined) return current;
  return BigInt(pending) > BigInt(current) ? pending : current;
}

async function checkShare(
  port: SharePort,
  target: ShareTarget,
  signal: AbortSignal,
): Promise<ShareOwnerState> {
  try {
    return await port.status(target, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
  } catch {
    signal.throwIfAborted();
    // Sharing is independent of local writes. An unsuccessful check cannot establish privacy.
    return { available: true, stale: true, account: '', observedAt: new Date().toISOString() };
  }
}

export function latestShareEvidence(
  first: ShareOwnerState | undefined,
  second: ShareOwnerState | undefined,
) {
  if (!first || !second) return first ?? second;
  const current = expectedSharingGeneration(first);
  const other = expectedSharingGeneration(second);
  if (current !== undefined && other !== undefined && current !== other)
    return BigInt(current) > BigInt(other) ? first : second;
  return (second.observedAt ?? second.checkedAt ?? '') >=
    (first.observedAt ?? first.checkedAt ?? '')
    ? second
    : first;
}

const ACTIVE_INTERVAL = RENDERER_POLLING_INTERVALS.shareActiveMs;
const IDLE_INTERVAL = RENDERER_POLLING_INTERVALS.shareIdleMs;

export function useShareState(port: SharePort | undefined, target: ShareTarget, enabled = true) {
  const client = useQueryClient();
  const key = shareQueryKey(target);
  const lastActivity = useRef(Date.now());
  useWindowActivity(
    () => {
      const wasIdle = Date.now() - lastActivity.current >= IDLE_INTERVAL;
      lastActivity.current = Date.now();
      if (wasIdle && client.getQueryData<ShareOwnerState>(key)?.available !== false)
        void client.invalidateQueries({ queryKey: key, exact: true });
    },
    Boolean(port && enabled),
  );
  const fetchState = async (signal: AbortSignal) => {
    if (!port) return { available: false, account: '' };
    const next = await checkShare(port, target, signal);
    const prior = client.getQueryData<ShareOwnerState>(key);
    if (next.stale && !next.status && !next.pending && prior?.available && prior.status)
      return { ...prior, stale: true, observedAt: next.observedAt };
    return latestShareEvidence(prior, next) ?? next;
  };
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => fetchState(signal),
    enabled: Boolean(port && enabled),
    networkMode: 'always',
    refetchInterval: (request) =>
      request.state.data?.available === false
        ? false
        : focusManager.isFocused() &&
            onlineManager.isOnline() &&
            Date.now() - lastActivity.current < IDLE_INTERVAL
          ? ACTIVE_INTERVAL
          : IDLE_INTERVAL,
    refetchIntervalInBackground: true,
    refetchOnMount: 'always',
    refetchOnReconnect: 'always',
    refetchOnWindowFocus: 'always',
    retry: false,
  });
  const update = async (signal: AbortSignal) => {
    // Keep a background GET from superseding this explicitly reviewed result.
    await client.cancelQueries({ queryKey: key, exact: true });
    signal.throwIfAborted();
    const next = await fetchState(signal);
    signal.throwIfAborted();
    client.setQueryData(key, next);
    void client.invalidateQueries({ queryKey: ['file-sync', 'projects'] });
    return next;
  };
  const state = query.data;
  const expired = state?.checkedAt && Date.now() - Date.parse(state.checkedAt) > IDLE_INTERVAL;
  return {
    state: expired ? { ...state, stale: true } : state,
    loading: query.isPending && query.isFetching,
    update,
  };
}

/** Commands that could expose a link must lose their authority synchronously with their view. */
export function useShareLifetime(target: ShareTarget) {
  const identity = JSON.stringify(shareQueryKey(target));
  const current = useRef(identity);
  current.current = identity;
  const signalFor = useRequestSignals();
  const lifetime = useRef<AbortSignal | null>(null);
  useLayoutEffect(() => {
    lifetime.current = signalFor('lifetime');
    return () => {
      signalFor('lifetime');
    };
  }, [identity, signalFor]);
  return () => {
    const signal = lifetime.current ?? AbortSignal.abort();
    return {
      signal,
      check() {
        signal.throwIfAborted();
        if (current.current !== identity) throw new Error('scope-changed');
      },
    };
  };
}
