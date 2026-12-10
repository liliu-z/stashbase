/** Shared permission mode choices across conversations and Settings. */
export type AgentAccessMode = 'auto' | 'turbo';

export function isAgentAccessMode(value: string): value is AgentAccessMode {
  return value === 'auto' || value === 'turbo';
}
