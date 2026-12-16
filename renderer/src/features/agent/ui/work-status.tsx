/** Connection, interrupted-turn recovery, and readiness notices above the composer. */
import { useEffect, type ReactNode } from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

import { Button } from '@/components/ui/button';
import type { AgentSessionRuntime } from '@/features/agent/application/session-runtime';
import { agentSessionIsBusy } from '@/features/agent/domain/session';
import type { AgentRuntimeUpdateView } from '@/features/agent/hooks/use-agent-runtime-update';

import {
  AgentConnectionNotice,
  connectionNeedsRepair,
  connectionNotice,
} from './connection-notice';
import { RuntimeSignInRecovery } from './runtime-update-notes';

/** Recovery actions for an uncertain or failed turn stay above the composer. */
export function AgentWorkStatus({
  session,
  alternative,
  onOpenSettings,
  onUpdateApp,
  onRefresh,
  runtimeUpdate,
}: {
  session: AgentSessionRuntime;
  alternative?: ReactNode;
  onOpenSettings(): void;
  onUpdateApp(): void;
  onRefresh(): void;
  runtimeUpdate?: AgentRuntimeUpdateView | undefined;
}) {
  const { authFailureId, busy, connection, delivery, needsRepair } = useStore(
    session.store,
    useShallow((state) => {
      const authErrorId = state.transcript.findLast(
        (block) => block.kind === 'error' && block.failure === 'auth-expired',
      )?.id;
      const lastError = state.transcript.findLast((block) => block.kind === 'error');
      const repairable = Boolean(
        lastError?.kind === 'error' &&
        lastError.failure &&
        !['network', 'rate-limit', 'model-changed', 'auth-expired', 'app-outdated'].includes(
          lastError.failure,
        ),
      );
      return {
        authFailureId: authErrorId,
        busy: agentSessionIsBusy(state),
        connection: state.connection,
        delivery: state.delivery,
        needsRepair: repairable,
      };
    }),
  );
  const connectionNeedsSignIn =
    (connection.kind === 'failed' || connection.kind === 'closed') &&
    connection.failure === 'auth-expired';
  useEffect(() => {
    // The host invalidates readiness on a provider refusal. Read that answer
    // immediately so the next send goes through the existing sign-in gate.
    if (authFailureId || connectionNeedsSignIn) onRefresh();
  }, [authFailureId, connectionNeedsSignIn, onRefresh]);
  const notice = connectionNotice(connection);
  const interruption =
    connection.kind === 'closed' || connection.kind === 'failed'
      ? connection.message?.trim()
      : undefined;
  const unknown = delivery === 'unknown';
  const repair = needsRepair && delivery === 'failed';
  return (
    <>
      {connection.kind === 'reconnecting' && connection.turn !== undefined && (
        <div
          className="mx-auto w-full max-w-[46rem] px-5 pb-2 text-caption text-muted-foreground"
          role="status"
        >
          Reconnecting…
        </div>
      )}
      {(unknown || repair) && (
        <div className="mx-auto flex w-full max-w-[46rem] flex-wrap items-center gap-2 px-5 pb-2 text-caption text-muted-foreground">
          {unknown && (
            <>
              <span role="status">Outcome unknown</span>
              <span className="min-w-0 wrap-anywhere">
                {interruption || 'The connection was interrupted.'}
              </span>
              <span>
                Review the chat before sending again; file changes may already have happened.
              </span>
              <Button size="compact" variant="tertiary" onClick={session.reconnect}>
                Reconnect and review
              </Button>
              {connection.kind === 'live' && !busy && (
                <Button size="compact" variant="tertiary" onClick={session.confirmOutcome}>
                  Reviewed, continue
                </Button>
              )}
            </>
          )}
          {repair && (
            <Button size="compact" variant="tertiary" onClick={onOpenSettings}>
              Open agent settings
            </Button>
          )}
        </div>
      )}
      {notice && (!unknown || connectionNeedsRepair(connection)) && (
        <AgentConnectionNotice
          connection={connection}
          onReconnect={session.reconnect}
          onSignIn={onOpenSettings}
          onUpdateApp={onUpdateApp}
          runtimeUpdate={runtimeUpdate}
        />
      )}
      {notice && alternative && (
        <div className="mx-auto w-full max-w-[46rem] px-5 pb-2">{alternative}</div>
      )}
      {runtimeUpdate && <RuntimeSignInRecovery runtimeUpdate={runtimeUpdate} />}
    </>
  );
}

/** Catalog and preference failures retain the operation that can reload them.
 *  A preference failure comes first: it blocks sending even with a catalog. */
export function AgentReadinessNotice({
  catalog,
  preferencesFailure,
  onReloadPreferences,
}: {
  catalog: { error: boolean; loading: boolean; refresh(): void };
  preferencesFailure: string | null;
  onReloadPreferences(): void;
}) {
  const message =
    preferencesFailure ??
    (catalog.error
      ? 'Agent runtime status is unavailable.'
      : catalog.loading
        ? 'Checking agents…'
        : null);
  if (!message) return null;
  const onRetry = preferencesFailure
    ? onReloadPreferences
    : catalog.error
      ? catalog.refresh
      : undefined;
  return (
    <div className="mx-auto flex w-full max-w-[46rem] items-start gap-2 px-4 pb-3 text-caption text-muted-foreground">
      <span className="min-w-0 flex-1 wrap-anywhere">{message}</span>
      {onRetry && (
        <Button className="shrink-0" variant="tertiary" size="compact" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}
