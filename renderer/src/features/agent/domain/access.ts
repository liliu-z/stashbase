/** Shared mode choices. Each runtime owns its permission rules; the composer
 *  describes those differences. Native mode reports reconcile the session's
 *  selection when the runtime rejects or falls back from a requested mode. */
import type { AgentAccessMode } from '@/shared/domain/agent-access';

export type { AgentAccessMode };

/** Every mode, in the order the composer offers them. */
export const AGENT_ACCESS_MODES: readonly AgentAccessMode[] = ['auto', 'turbo'];

/** Where a session settles when its runtime cannot honor the mode it is in:
 *  Auto when the runtime offers it, else whatever comes first. A runtime that
 *  honors nothing takes no mode at all, so the current one is left alone
 *  rather than replaced with a promise nobody keeps. */
export function honoredAccessMode(
  honored: readonly AgentAccessMode[],
  current: AgentAccessMode,
): AgentAccessMode {
  if (honored.length === 0 || honored.includes(current)) return current;
  return honored.includes('auto') ? 'auto' : (honored[0] ?? current);
}
