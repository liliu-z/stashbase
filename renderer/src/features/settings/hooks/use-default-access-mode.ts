import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { settingsFailure } from '@/features/settings/application/failure-messages';
import type { AgentRuntimePort } from '@/features/settings/application/ports';
import {
  agentDefaultAccessModeQuery,
  settingsQueryKeys,
} from '@/features/settings/application/queries';
import type { AgentAccessMode } from '@/shared/domain/agent-access';
import type { FailureView } from '@/shared/domain/feature-error';

export interface DefaultAccessModeViewModel {
  readonly available: boolean;
  readonly mode: AgentAccessMode | null;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly failure: FailureView | null;
  change(mode: AgentAccessMode): void;
}

export function useDefaultAccessMode(port: AgentRuntimePort): DefaultAccessModeViewModel {
  const client = useQueryClient();
  const available = Boolean(port.getDefaultAccessMode && port.setDefaultAccessMode);
  const query = useQuery({
    ...agentDefaultAccessModeQuery(port),
    enabled: available,
  });
  const update = useMutation({
    mutationFn: async (mode: AgentAccessMode) => {
      if (!port.setDefaultAccessMode) return mode;
      return port.setDefaultAccessMode(mode, AbortSignal.timeout(30_000));
    },
    onSuccess: (mode) => {
      client.setQueryData(settingsQueryKeys.agentDefaultAccessMode, mode);
    },
  });
  return {
    available,
    mode: query.data ?? null,
    loading: available && query.isPending,
    saving: update.isPending,
    failure: query.isError
      ? settingsFailure(query.error)
      : update.isError
        ? settingsFailure(update.error)
        : null,
    change: (mode) => {
      if (mode === query.data || update.isPending) return;
      update.mutate(mode);
    },
  };
}
