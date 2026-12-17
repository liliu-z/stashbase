import { AgentSessionError, type AgentPreferencesPort } from '@/features/agent/application/ports';
import { agentScopeKey } from '@/features/agent/domain/session';
import type { HttpClient } from '@/platform/http/client';
import { fetchAgentPreferencesWire, putAgentPreferencesWire } from '@/platform/http/endpoints';
import { projectAgentPreferenceSchema } from '@/protocols/http/agent-preferences';

const PREFERENCES_OPTIONS = { error: AgentSessionError } as const;

export function createAgentPreferencesAdapter(client: HttpClient): AgentPreferencesPort {
  return {
    load: (signal) => fetchAgentPreferencesWire(client, PREFERENCES_OPTIONS, signal),
    async save(scope, agent, signal, change = {}) {
      await putAgentPreferencesWire(
        client,
        PREFERENCES_OPTIONS,
        {
          scope: agentScopeKey(scope),
          agent,
          ...(change.model === undefined ? {} : { model: change.model }),
          ...(change.effort === undefined ? {} : { effort: change.effort }),
          ...(change.accessMode === undefined ? {} : { accessMode: change.accessMode }),
        },
        signal,
        projectAgentPreferenceSchema,
      );
    },
  };
}
