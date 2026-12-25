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

  const connectingRef = useRef<ExternalAgentId | null>(null);
  const stoppingRef = useRef(false);
  const preparationRef = useRef<AgentPreparation | null>(null);
  const catalogRef = useRef(catalog);
  const onRefreshRef = useRef(onRefresh);
  catalogRef.current = catalog;
  onRefreshRef.current = onRefresh;

  const updatePreparation = useCallback((next: AgentPreparation | null) => {
    preparationRef.current = next;
    setPreparation(next);
  }, []);

  const stopBackendSignIn = useCallback(
    (agent: ExternalAgentId, onSettled?: () => void) => {
      const signInAttemptId = preparationRef.current?.signInAttempt?.id;
      const stopSignal = requestSignal('stop');
      const stopRequest = signInAttemptId
        ? catalogRef.current.prepareAgent(agent, 'stop', stopSignal, { signInAttemptId })
        : catalogRef.current.prepareAgent(agent, 'stop', stopSignal);
      const done = () => {
        onRefreshRef.current();
        onSettled?.();
      };
      void stopRequest.then(done, done);
    },
    [requestSignal],
  );

  const close = useCallback(() => {
    const active = connectingRef.current;
    const activePreparation = preparationRef.current;
    const wasStopping = stoppingRef.current;
    requestSignal('dialog');
    requestSignal('attempt');
    connectingRef.current = null;
    stoppingRef.current = false;
    setOpen(false);
    setConnecting(null);
    setStopping(false);
    setStartedAt(null);
    setStoppedAgent(null);
    setFailure(null);
    updatePreparation(null);
    if (active && !wasStopping && activePreparation?.step === 'sign-in') {
      stopBackendSignIn(active);
    }
  }, [requestSignal, stopBackendSignIn, updatePreparation]);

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
    onRefreshRef.current();
  }, []);

  const connect = useCallback(
    async (id: ExternalAgentId) => {
      if (connectingRef.current || stoppingRef.current) return;
      const dialogSignal = requestSignal('dialog');
      const attemptSignal = requestSignal('attempt');
      const signal = AbortSignal.any([dialogSignal, attemptSignal]);
      const entry = agents.find((candidate) => candidate.id === id);
      const shouldResetProvider =
        (failure?.agent === id && failure.resetProvider) ||
        entry?.setupFailure?.retryAction === 'reset-provider';

      connectingRef.current = id;
      setConnecting(id);
      setStoppedAgent(null);
      setFailure(null);
      setStartedAt(Date.now());
      updatePreparation(null);

      try {
        const connected = await connectAgent(catalogRef.current, id, entry, signal, {
          ...(shouldResetProvider ? { resetProvider: true as const } : {}),
          onStep: (step) => {
            if (connectingRef.current === id && !signal.aborted) updatePreparation(step);
          },
        });
        signal.throwIfAborted();
        await onReady(connected, signal);
        signal.throwIfAborted();
        onRefreshRef.current();
        await runtime.chooseAgent(id, 'access');
        if (signal.aborted || connectingRef.current !== id) return;
        connectingRef.current = null;
        setConnecting(null);
        setStartedAt(null);
        updatePreparation(null);
        setOpen(false);
      } catch (error) {
        if (signal.aborted) return;
        connectingRef.current = null;
        setConnecting(null);
        setStartedAt(null);
        updatePreparation(null);
        setFailure({
          agent: id,
          text: agentAccessFailure(error),
          resetProvider:
            error instanceof AgentSetupRefused && error.setup?.retryAction === 'reset-provider',
        });
        if (error instanceof AgentSetupRefused) onRefreshRef.current();
      }
    },
    [agents, failure, onReady, requestSignal, runtime, updatePreparation],
  );

  const stopWaiting = useCallback(() => {
    const active = connectingRef.current;
    if (!active || stoppingRef.current) return;
    requestSignal('attempt');
    stoppingRef.current = true;
    setStopping(true);
    setStartedAt(null);
    const activePreparation = preparationRef.current;
    updatePreparation(null);
    const settle = () => {
      stoppingRef.current = false;
      if (connectingRef.current !== active) return;
      connectingRef.current = null;
      setConnecting(null);
      setStopping(false);
      setStoppedAgent(active);
    };
    if (activePreparation?.step === 'sign-in') {
      stopBackendSignIn(active, settle);
    } else {
      settle();
    }
  }, [requestSignal, stopBackendSignIn, updatePreparation]);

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
