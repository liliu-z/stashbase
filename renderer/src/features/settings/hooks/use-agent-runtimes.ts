/**
 * The Agents panel's state and commands.
 *
 * Preparation is per-runtime, so everything about it is keyed by agent id: the
 * abort lane a command runs in, whether that command is still open, and the
 * sentence its refusal reads as. Installing Claude therefore neither
 * aborts an install of Codex already running nor overwrites the failure Codex
 * left on its own row — both of which a single lane and a single mutation's
 * `variables` could not keep apart.
 */

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';

import { settingsFailure } from '@/features/settings/application/failure-messages';
import type { AgentRuntimePort } from '@/features/settings/application/ports';
import { settingsQueryKeys, agentCatalogQuery } from '@/features/settings/application/queries';
import type {
  AgentCatalog,
  AgentDebugControls,
  AgentDebugPatch,
  AgentRuntime,
} from '@/features/settings/domain/agent-catalog';
import { pollWhileBusy, useSettingsCommand } from '@/features/settings/hooks/use-settings-command';
import type { AgentId } from '@/shared/domain/agent-id';
import type { FailureView } from '@/shared/domain/feature-error';
import { RENDERER_POLLING_INTERVALS } from '@/shared/domain/polling-intervals';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

/** The commands a reader can aim at one runtime. Each opens a lane of its own
 *  per agent id, so two rows never share an abort. */
type RuntimeCommand = 'install' | 'login' | 'stop' | 'update';

/** One command in flight, or one that refused, for a single runtime. */
interface RuntimeCommandState {
  /** The command still open for this runtime, or null when none is. */
  readonly running: RuntimeCommand | null;
  /** What the last command left behind, or null when it did not refuse. */
  readonly refusal: { readonly command: RuntimeCommand; readonly failure: FailureView } | null;
}

type RuntimeCommands = Partial<Record<AgentId, RuntimeCommandState>>;

const IDLE: RuntimeCommandState = { refusal: null, running: null };

const CATALOG_POLL_MS = RENDERER_POLLING_INTERVALS.agentCatalogPreparationMs;

interface AgentCatalogView {
  readonly runtimes: readonly AgentRuntime[];
  /** Development-only controls, when the server reports them enabled. */
  readonly debug: AgentDebugControls | null;
  readonly failed: boolean;
  readonly failure: FailureView | null;
  readonly loading: boolean;
}

export interface AgentRuntimesViewModel {
  readonly catalog: AgentCatalogView;
  /** A debug write is open. */
  readonly debugBusy: boolean;
  readonly debugFailure: FailureView | null;
  /** This runtime has a command of its own in flight. */
  busy(id: AgentId): boolean;
  /** The failure left on this runtime's row by its last preparation command. */
  failure(id: AgentId): FailureView | null;
  install(id: AgentId): void;
  login(id: AgentId, enterprise?: true): void;
  /** Clears Antigravity's API-key `"modelProvider"` setting and starts Google sign-in. */
  resetProvider(id: AgentId): void;
  /** Stops waiting on a browser sign-in; the service retires the runtime's
   *  login and leaves it signed out, so Sign in is offered again. */
  stop(id: AgentId, signInAttemptId?: string): void;
  /** Updates through the provider's official updater or installer. */
  update(id: AgentId): void;
  refreshCatalog(): void;
  updateDebug(patch: AgentDebugPatch): void;
}

export function useAgentRuntimes(port: AgentRuntimePort): AgentRuntimesViewModel {
  const queryClient = useQueryClient();
  const signalFor = useRequestSignals<`${RuntimeCommand}:${AgentId}`>();
  const [commands, setCommands] = useState<RuntimeCommands>({});
  const mountedRef = useRef(true);
  const runtimeGenRef = useRef<Partial<Record<AgentId, number>>>({});
  const debugGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const catalog = useQuery({
    ...agentCatalogQuery(port),
    refetchInterval: pollWhileBusy(
      (data: AgentCatalog) =>
        data.metadataPending === true ||
        data.runtimes.some((runtime) => runtime.preparation.kind === 'running'),
      CATALOG_POLL_MS,
    ),
  });

  const applyRuntimeResponse = useCallback(
    async (
      id: AgentId,
      generation: number,
      signal: AbortSignal,
      response: AgentCatalog,
    ): Promise<boolean> => {
      await queryClient.cancelQueries({ queryKey: settingsQueryKeys.agentCatalog });
      if (signal.aborted || !mountedRef.current || runtimeGenRef.current[id] !== generation) {
        return false;
      }
      queryClient.setQueryData<AgentCatalog>(settingsQueryKeys.agentCatalog, (current) => {
        if (!current || current.runtimes.length === 0) return response;
        const updated = response.runtimes.find((runtime) => runtime.id === id);
        if (!updated) return current;
        const exists = current.runtimes.some((runtime) => runtime.id === id);
        const runtimes = exists
          ? current.runtimes.map((runtime) => (runtime.id === id ? updated : runtime))
          : [...current.runtimes, updated];
        return {
          ...current,
          debug: response.debug ?? current.debug,
          ...(current.metadataPending || response.metadataPending ? { metadataPending: true } : {}),
          runtimes,
        };
      });
      return true;
    },
    [queryClient],
  );

  const applyDebugResponse = useCallback(
    async (
      debugGen: number,
      snapshotGens: Readonly<Partial<Record<AgentId, number>>>,
      response: AgentCatalog,
    ) => {
      await queryClient.cancelQueries({ queryKey: settingsQueryKeys.agentCatalog });
      if (!mountedRef.current || debugGenRef.current !== debugGen) return;
      queryClient.setQueryData<AgentCatalog>(settingsQueryKeys.agentCatalog, (current) => {
        if (!current || current.runtimes.length === 0) return response;
        const runtimes = response.runtimes.map((incoming) => {
          // Keep any runtime row that started a newer command while debug update was in flight.
          const moved =
            (runtimeGenRef.current[incoming.id] ?? 0) !== (snapshotGens[incoming.id] ?? 0);
          if (!moved) return incoming;
          return current.runtimes.find((existing) => existing.id === incoming.id) ?? incoming;
        });
        return { ...response, runtimes };
      });
    },
    [queryClient],
  );

  const record = useCallback(
    (id: AgentId, state: RuntimeCommandState) => setCommands((open) => ({ ...open, [id]: state })),
    [],
  );

  /**
   * Runs one command for one runtime in that runtime's own lane, and leaves
   * either the response or the refusal on that runtime alone. A command whose
   * lane was aborted or superseded by a newer command for the same runtime
   * writes nothing at all, and only updates its own runtime row in the shared
   * catalog cache so concurrent commands on other runtimes cannot regress.
   */
  const run = useCallback(
    async (
      id: AgentId,
      command: RuntimeCommand,
      call: (signal: AbortSignal) => Promise<AgentCatalog>,
    ): Promise<boolean> => {
      const signal = signalFor(`${command}:${id}`);
      const generation = (runtimeGenRef.current[id] ?? 0) + 1;
      runtimeGenRef.current[id] = generation;
      record(id, { refusal: null, running: command });
      try {
        const response = await call(signal);
        if (signal.aborted || !mountedRef.current || runtimeGenRef.current[id] !== generation) {
          return false;
        }
        const applied = await applyRuntimeResponse(id, generation, signal, response);
        if (!applied) return false;
        record(id, IDLE);
        return true;
      } catch (error) {
        if (signal.aborted || !mountedRef.current || runtimeGenRef.current[id] !== generation) {
          return false;
        }
        record(id, { refusal: { command, failure: settingsFailure(error) }, running: null });
        return false;
      }
    },
    [applyRuntimeResponse, record, signalFor],
  );

  const updateDebug = useSettingsCommand(
    'updateDebug',
    async (patch: AgentDebugPatch, signal) => {
      const debugGen = ++debugGenRef.current;
      const snapshotGens = { ...runtimeGenRef.current };
      const response = await port.updateDebug(patch, signal);
      return { debugGen, response, snapshotGens };
    },
    {
      onDone: ({ debugGen, response, snapshotGens }) =>
        applyDebugResponse(debugGen, snapshotGens, response),
    },
  );

  const stateFor = (id: AgentId | null): RuntimeCommandState =>
    (id === null ? undefined : commands[id]) ?? IDLE;

  const debug = catalog.data?.debug ?? null;

  return {
    busy: (id) => stateFor(id).running !== null,
    catalog: {
      debug,
      failed: catalog.isError,
      failure: catalog.isError ? settingsFailure(catalog.error) : null,
      loading: catalog.isLoading,
      runtimes: catalog.data?.runtimes ?? [],
    },
    debugBusy: updateDebug.busy,
    debugFailure: updateDebug.failure,
    failure: (id) => stateFor(id).refusal?.failure ?? null,
    install: (id) =>
      void run(id, 'install', (signal) => port.prepareAgent(id, 'bootstrap', signal)),
    login: (id, enterprise?: true) =>
      void run(id, 'login', (signal) =>
        enterprise
          ? port.prepareAgent(id, 'login', signal, { enterprise })
          : port.prepareAgent(id, 'login', signal),
      ),
    resetProvider: (id) =>
      void run(id, 'login', (signal) =>
        port.prepareAgent(id, 'login', signal, { resetProvider: true }),
      ),
    refreshCatalog: () => void catalog.refetch(),
    stop: (id, signInAttemptId) =>
      void run(id, 'stop', (signal) =>
        signInAttemptId
          ? port.prepareAgent(id, 'stop', signal, { signInAttemptId })
          : port.prepareAgent(id, 'stop', signal),
      ),
    update: (id) => void run(id, 'update', (signal) => port.prepareAgent(id, 'update', signal)),
    updateDebug: (patch) => updateDebug.run(patch),
  };
}
