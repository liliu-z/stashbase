/** Inserts a Cloud Sync file reference into the active StashBase Agent draft. */
import type { RefObject } from 'react';

import type { AgentWorkspaceRuntime } from '@/features/agent/public';

export function createCloudAgentReferenceHandler(
  activeFolderRef: RefObject<{ path: string } | null>,
  runtime: AgentWorkspaceRuntime,
  onInserted: () => void,
) {
  return (root: string, reference: string, path: string): boolean => {
    const target = runtime.activeSession();
    const state = target.store.getState();
    if (
      activeFolderRef.current?.path !== root ||
      state.scope.path !== root ||
      state.agent !== 'stashbase' ||
      state.draftLocked
    ) {
      return false;
    }
    target.setDraft(
      [state.draft, 'Cloud file ' + path + ' ' + reference].filter(Boolean).join('\n\n'),
    );
    onInserted();
    return true;
  };
}
