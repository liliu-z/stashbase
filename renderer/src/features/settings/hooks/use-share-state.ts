import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef } from 'react';

import type {
  ShareOwnerState,
  SharePort,
  ShareTarget,
} from '@/features/settings/application/share-ports';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

function shareQueryKey(target: ShareTarget) {
  return ['settings', 'share', target.accountGeneration, target.project, target.root, target.scope];
}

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
    return { available: true, stale: true, account: '' };
  }
}

export function useShareState(port: SharePort, target: ShareTarget) {
  const client = useQueryClient();
  const key = shareQueryKey(target);
  const fetchState = async (signal: AbortSignal) => {
    const next = await checkShare(port, target, signal);
    if (!next.stale || next.status || next.pending) return next;
    const prior = client.getQueryData<ShareOwnerState>(key);
    return prior?.available && prior.status ? { ...prior, stale: true } : next;
  };
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => fetchState(signal),
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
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
    void client.invalidateQueries({ queryKey: ['file-sync', 'share-exposure'] });
    return next;
  };
  return { state: query.data, loading: query.isPending || query.isFetching, update };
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
