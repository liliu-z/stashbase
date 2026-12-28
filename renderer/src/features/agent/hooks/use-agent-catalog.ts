import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import type { AgentCatalogPort } from '@/features/agent/application/ports';
import { AGENT_ORDER, type Agent, type AgentCatalog } from '@/features/agent/domain/agent-catalog';
import { RENDERER_POLLING_INTERVALS } from '@/shared/domain/polling-intervals';

const AGENT_CATALOG_QUERY_KEY = ['agent', 'catalog'] as const;
const PREPARATION_POLL_MS = RENDERER_POLLING_INTERVALS.agentCatalogPreparationMs;

export interface AgentCatalogView {
  readonly agents: Agent[];
  readonly error: boolean;
  readonly loading: boolean;
  readonly readyAgents: Agent[];
  readonly refresh: () => void;
  readonly publishReady: (agent: Agent, signal: AbortSignal) => Promise<void>;
}

export function useAgentCatalog(
  port: AgentCatalogPort,
  {
    accountSignedIn,
    settingsOpen,
  }: {
    accountSignedIn?: boolean | undefined;
    settingsOpen?: boolean | undefined;
  } = {},
): AgentCatalogView {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: AGENT_CATALOG_QUERY_KEY,
    queryFn: ({ signal }) => port.listAgents(signal, 'chat'),
    retry: false,
    staleTime: 10_000,
    // Readiness is usable while optional metadata is still loading. Stop once
    // the host has finished both, or leave a failed read for the composer's Retry.
    refetchInterval: ({ state }) =>
      state.status !== 'error' &&
      (state.data?.metadataPending === true ||
        state.data?.agents.some((agent) => agent.preparation !== undefined))
        ? PREPARATION_POLL_MS
        : false,
  });
  const agents = useMemo(
    () =>
      AGENT_ORDER.map((id) => query.data?.agents.find((agent) => agent.id === id)).filter(
        (agent) => agent !== undefined,
      ),
    [query.data],
  );
  const readyAgents = useMemo(() => agents.filter((agent) => agent.ready), [agents]);

  const { refetch } = query;
  const refresh = useCallback(() => {
    void refetch();
  }, [refetch]);

  const publishReady = useCallback(
    async (agent: Agent, signal: AbortSignal) => {
      // A read started before setup completed cannot replace its ready result.
      await queryClient.cancelQueries({ queryKey: AGENT_CATALOG_QUERY_KEY });
      signal.throwIfAborted();
      queryClient.setQueryData<AgentCatalog>(AGENT_CATALOG_QUERY_KEY, (current) => ({
        ...current,
        agents: [...(current?.agents.filter((entry) => entry.id !== agent.id) ?? []), agent],
      }));
    },
    [queryClient],
  );

  useEffect(() => {
    if (accountSignedIn !== undefined) refresh();
  }, [accountSignedIn, refresh]);
  // Settings signs agents in and out, installs and updates them, and the chat
  // stays mounted beneath it; read readiness again once it closes.
  const settingsWereOpen = useRef(false);
  useEffect(() => {
    if (settingsOpen) settingsWereOpen.current = true;
    else if (settingsWereOpen.current) {
      settingsWereOpen.current = false;
      refresh();
    }
  }, [settingsOpen, refresh]);

  return {
    agents,
    error: query.isError,
    loading: query.isLoading,
    readyAgents,
    refresh,
    publishReady,
  };
}
