/**
 * State for the Chat "Connect an agent…" dialog: runs host-owned installation
 * and browser sign-in in place, switches the chat on success, and surfaces
 * targeted fallback guidance if sign-in is cancelled or fails.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { AgentSetupRefused, connectAgent } from '@/features/agent/application/connect-agent';
import { agentAccessFailure } from '@/features/agent/application/failure-messages';
import type { AgentCatalogPort } from '@/features/agent/application/ports';
import type { AgentWorkspaceRuntime } from '@/features/agent/application/workspace-runtime';
import {
  agentIsInstalled,
  type Agent,
  type AgentPreparation,
} from '@/features/agent/domain/agent-catalog';
import { EXTERNAL_AGENT_ORDER, type ExternalAgentId } from '@/shared/domain/agent-plan';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

export interface ConnectAgentFailure {
  readonly agent: ExternalAgentId;
  readonly text: string;
  readonly resetProvider: boolean;
}

export function useConnectAgent({
  runtime,
  agents,
  catalog,
  onRefresh,
  onReady,
}: {
  runtime: AgentWorkspaceRuntime;
  agents: readonly Agent[];
  catalog: AgentCatalogPort;
  onRefresh(): void;
  onReady(agent: Agent, signal: AbortSignal): Promise<void>;
}) {
  const requestSignal = useRequestSignals<'dialog' | 'attempt' | 'stop'>();
  const [open, setOpen] = useState(false);
  const [connecting, setConnecting] = useState<ExternalAgentId | null>(null);
  const [stopping, setStopping] = useState(false);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [preparation, setPreparation] = useState<AgentPreparation | null>(null);
  const [stoppedAgent, setStoppedAgent] = useState<ExternalAgentId | null>(null);
  const [failure, setFailure] = useState<ConnectAgentFailure | null>(null);

  const live = useRef({
    connecting: null as ExternalAgentId | null,
    stopping: false,
    preparation: null as AgentPreparation | null,
    catalog,
    onRefresh,
  });
  live.current.catalog = catalog;
  live.current.onRefresh = onRefresh;

  const setLivePreparation = useCallback((next: AgentPreparation | null) => {
    live.current.preparation = next;
    setPreparation(next);
  }, []);

  const stopBackendSignIn = useCallback(
    (agent: ExternalAgentId, onSettled?: () => void) => {
      const signInAttemptId = live.current.preparation?.signInAttempt?.id;
      const stopSignal = requestSignal('stop');
      const stopRequest = signInAttemptId
        ? live.current.catalog.prepareAgent(agent, 'stop', stopSignal, { signInAttemptId })
        : live.current.catalog.prepareAgent(agent, 'stop', stopSignal);
      const done = () => {
        live.current.onRefresh();
        onSettled?.();
      };
      void stopRequest.then(done, done);
    },
    [requestSignal],
  );

  const close = useCallback(() => {
    const active = live.current.connecting;
    const activePreparation = live.current.preparation;
    const wasStopping = live.current.stopping;
    requestSignal('dialog');
    requestSignal('attempt');
    live.current.connecting = null;
    live.current.stopping = false;
    setOpen(false);
    setConnecting(null);
    setStopping(false);
    setStartedAt(null);
    setStoppedAgent(null);
    setFailure(null);
    setLivePreparation(null);
    if (active && !wasStopping && activePreparation?.step === 'sign-in') {
      stopBackendSignIn(active);
    }
  }, [requestSignal, setLivePreparation, stopBackendSignIn]);

  useEffect(() => {
    return () => {
      requestSignal('dialog');
      requestSignal('attempt');
      requestSignal('stop');
    };
  }, [requestSignal]);

  const openDialog = useCallback(() => {
    setStoppedAgent(null);
    setFailure(null);
    setOpen(true);
    live.current.onRefresh();
  }, []);

  const connect = useCallback(
    async (id: ExternalAgentId) => {
      if (live.current.connecting || live.current.stopping) return;
      const dialogSignal = requestSignal('dialog');
      const attemptSignal = requestSignal('attempt');
      const signal = AbortSignal.any([dialogSignal, attemptSignal]);
      const entry = agents.find((candidate) => candidate.id === id);
      const shouldResetProvider =
        (failure?.agent === id && failure.resetProvider) ||
        entry?.setupFailure?.retryAction === 'reset-provider';

      live.current.connecting = id;
      setConnecting(id);
      setStoppedAgent(null);
      setFailure(null);
      setStartedAt(Date.now());
      setLivePreparation(null);

      try {
        const connected = await connectAgent(live.current.catalog, id, entry, signal, {
          ...(shouldResetProvider ? { resetProvider: true as const } : {}),
          onStep: (step) => {
            if (live.current.connecting === id && !signal.aborted) setLivePreparation(step);
          },
        });
        signal.throwIfAborted();
        await onReady(connected, signal);
        signal.throwIfAborted();
        live.current.onRefresh();
        await runtime.chooseAgent(id, 'access');
        if (signal.aborted || live.current.connecting !== id) return;
        live.current.connecting = null;
        setConnecting(null);
        setStartedAt(null);
        setLivePreparation(null);
        setOpen(false);
      } catch (error) {
        if (signal.aborted) return;
        live.current.connecting = null;
        setConnecting(null);
        setStartedAt(null);
        setLivePreparation(null);
        setFailure({
          agent: id,
          text: agentAccessFailure(error),
          resetProvider:
            error instanceof AgentSetupRefused && error.setup?.retryAction === 'reset-provider',
        });
        if (error instanceof AgentSetupRefused) live.current.onRefresh();
      }
    },
    [agents, failure, onReady, requestSignal, runtime, setLivePreparation],
  );

  const stopWaiting = useCallback(() => {
    const active = live.current.connecting;
    if (!active || live.current.stopping) return;
    requestSignal('attempt');
    live.current.stopping = true;
    setStopping(true);
    setStartedAt(null);
    const activePreparation = live.current.preparation;
    setLivePreparation(null);
    const settle = () => {
      live.current.stopping = false;
      if (live.current.connecting !== active) return;
      live.current.connecting = null;
      setConnecting(null);
      setStopping(false);
      setStoppedAgent(active);
    };
    if (activePreparation?.step === 'sign-in') {
      stopBackendSignIn(active, settle);
    } else {
      settle();
    }
  }, [requestSignal, setLivePreparation, stopBackendSignIn]);

  const candidates = EXTERNAL_AGENT_ORDER.map((id) =>
    agents.find((agent) => agent.id === id),
  ).filter((agent): agent is Agent =>
    Boolean(
      agent &&
      (!agentIsInstalled(agent) ||
        agent.id === connecting ||
        agent.id === stoppedAgent ||
        agent.id === failure?.agent),
    ),
  );

  return {
    open,
    candidates,
    connecting,
    stopping,
    startedAt,
    preparation,
    stoppedAgent,
    failure,
    openDialog,
    close,
    connect,
    stopWaiting,
  };
}
