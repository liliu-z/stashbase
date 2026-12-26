/**
 * Display ordering and account-requirement notes shared by the Chat provider
 * surfaces and Settings → Agents. Kept in `shared/domain` so neither feature
 * imports the other.
 */
import type { AgentId } from './agent-id';

export type ExternalAgentId = Exclude<AgentId, 'stashbase'>;

/** External agents in connection priority order: free-to-start first. */
export const EXTERNAL_AGENT_ORDER: readonly ExternalAgentId[] = ['antigravity', 'claude', 'codex'];

export function isExternalAgentId(id: AgentId): id is ExternalAgentId {
  return id !== 'stashbase';
}

/** Short requirement label shown before an external agent is ready. */
export function agentPlanHint(id: AgentId): string | null {
  switch (id) {
    case 'antigravity':
      return 'Google’s Gemini agent · Free with a Google account';
    case 'claude':
      return 'Requires a paid Claude plan';
    case 'codex':
      return 'Requires a paid ChatGPT plan';
    case 'stashbase':
      return null;
  }
}

/** Short recognizable brand name for the collapsed "Connect an agent…" menu subtitle. */
export function agentConnectName(id: ExternalAgentId): string {
  switch (id) {
    case 'antigravity':
      return 'Gemini';
    case 'claude':
      return 'Claude';
    case 'codex':
      return 'ChatGPT';
  }
}

/** Sentence-form requirement note appended to access/connect dialog copy. */
export function agentPlanSentence(id: AgentId): string | null {
  switch (id) {
    case 'antigravity':
      return 'Google’s Gemini agent — free with a Google account.';
    case 'claude':
      return 'Requires a paid Claude plan.';
    case 'codex':
      return 'Requires a paid ChatGPT plan.';
    case 'stashbase':
      return null;
  }
}

/** Recovery guidance when a user hits a paid subscription wall on a native agent. */
export function agentPaidPlanFallback(id: AgentId): string | null {
  switch (id) {
    case 'claude':
      return 'No paid Claude plan? Use StashBase Agent or Antigravity (free with a Google account), or connect free Claude Desktop via MCP.';
    case 'codex':
      return 'No paid ChatGPT plan? Use StashBase Agent or Antigravity (free with a Google account).';
    case 'antigravity':
    case 'stashbase':
      return null;
  }
}
