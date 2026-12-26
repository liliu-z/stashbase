/** Trailing controls in the Agent composer: provider, permission mode, and thinking/model. */
import type { AgentSessionRuntime } from '@/features/agent/application/session-runtime';
import type { AgentWorkspaceRuntime } from '@/features/agent/application/workspace-runtime';
import { offersRuntimeUpdate, type Agent } from '@/features/agent/domain/agent-catalog';
import type { AgentSessionState } from '@/features/agent/domain/session';
import type { AgentCatalogView } from '@/features/agent/hooks/use-agent-catalog';
import type { AgentRuntimeUpdateView } from '@/features/agent/hooks/use-agent-runtime-update';

import { AgentPermissionMode } from './permission-mode';
import { AgentProviderControl } from './provider';
import { AgentThinkingControl } from './thinking';

type ComposerControlSession = Pick<
  AgentSessionState,
  | 'accessMode'
  | 'activeModel'
  | 'connection'
  | 'delivery'
  | 'draftLocked'
  | 'effort'
  | 'model'
  | 'models'
> & {
  canChangeAgent: boolean;
  hasConversation: boolean;
};

export function AgentComposerControls({
  active,
  busy,
  catalog,
  creditLabel,
  onConnectAgent,
  preferencesUnavailable,
  readyAgent,
  reconnecting,
  runtime,
  runtimeUpdate,
  selectedAgent,
  state,
}: {
  active: AgentSessionRuntime;
  busy: boolean;
  catalog: AgentCatalogView;
  creditLabel?: string | undefined;
  onConnectAgent?: (() => void) | undefined;
  preferencesUnavailable: boolean;
  readyAgent: Agent | null;
  reconnecting: boolean;
  runtime: AgentWorkspaceRuntime;
  runtimeUpdate: AgentRuntimeUpdateView;
  selectedAgent: Agent;
  state: ComposerControlSession;
}) {
  const agents = catalog.agents.some((agent) => agent.id === selectedAgent.id)
    ? catalog.agents
    : [selectedAgent, ...catalog.agents];
  return (
    <>
      <AgentProviderControl
        activeAgent={selectedAgent}
        agents={agents}
        creditLabel={creditLabel}
        disabled={busy || reconnecting || runtimeUpdate.busy || preferencesUnavailable}
        onAgentChange={(agent) => void runtime.chooseAgent(agent)}
        onConnectAgent={onConnectAgent}
        startsNewChat={!state.canChangeAgent}
      />
      {readyAgent && readyAgent.abilities.modes.length > 0 && (
        <AgentPermissionMode
          busy={busy}
          disabled={
            reconnecting ||
            (busy &&
              (state.accessMode === 'turbo' || !readyAgent.abilities.modes.includes('turbo')))
          }
          mode={state.accessMode}
          modes={readyAgent.abilities.modes}
          onChange={active.setAccessMode}
        />
      )}
      {readyAgent && (
        <AgentThinkingControl
          activeAgent={readyAgent}
          onEffortChange={active.setEffort}
          onModelChange={active.setModel}
          // Opening the control rereads the runtime list for a newly found release.
          onRequestCatalog={() => {
            active.start();
            catalog.refresh();
          }}
          runtimeUpdate={offersRuntimeUpdate(readyAgent, runtimeUpdate) ? runtimeUpdate : undefined}
          state={{
            ...state,
            activeTurn: busy || reconnecting || preferencesUnavailable,
          }}
        />
      )}
    </>
  );
}
