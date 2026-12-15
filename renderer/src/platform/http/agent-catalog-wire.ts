/**
 * Shared pure wire translators for `/api/agents` catalog snapshots.
 *
 * Settings and Chat maintain separate domain models and interaction
 * lifecycles, so each feature maps its own catalog view while sharing the
 * exact wire-level bootstrap running-phase and metadata-pending rules here.
 */

import type { AgentBootstrapStatusWire, AgentsResponseWire } from '@/protocols/http/agent-runtime';

export type RunningBootstrapPhaseWire = 'installing' | 'authenticating' | 'configuring';

export interface RunningBootstrapWire {
  readonly phase: RunningBootstrapPhaseWire;
  readonly note: string | null;
  readonly signInUrl?: string;
  readonly signInAttempt?: NonNullable<AgentBootstrapStatusWire['signInAttempt']>;
}

/** Extract the active running bootstrap payload, gating `signInUrl` strictly to
 *  the `authenticating` phase so callers cannot drift on wire invariants. */
export function parseRunningBootstrapWire(
  wire: AgentBootstrapStatusWire | undefined,
): RunningBootstrapWire | null {
  if (
    !wire ||
    (wire.phase !== 'installing' && wire.phase !== 'authenticating' && wire.phase !== 'configuring')
  ) {
    return null;
  }
  return {
    phase: wire.phase,
    note: wire.message ?? null,
    ...(wire.phase === 'authenticating' && wire.signInUrl ? { signInUrl: wire.signInUrl } : {}),
    ...(wire.signInAttempt ? { signInAttempt: wire.signInAttempt } : {}),
  };
}

/** Optional sign-in link and attempt metadata carried by a running bootstrap. */
export function runningBootstrapSignIn(
  running: RunningBootstrapWire,
): Pick<RunningBootstrapWire, 'signInAttempt' | 'signInUrl'> {
  return {
    ...(running.signInUrl ? { signInUrl: running.signInUrl } : {}),
    ...(running.signInAttempt ? { signInAttempt: running.signInAttempt } : {}),
  };
}

/** True when any runtime entry in a catalog response is still resolving
 *  version or upgrade metadata in the background. */
export function hasPendingCatalogMetadata(wire: AgentsResponseWire): boolean {
  return wire.clis.some((entry) => entry.metadataPending);
}
