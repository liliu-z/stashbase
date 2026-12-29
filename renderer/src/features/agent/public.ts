export { createAgentCatalogAdapter } from './infrastructure/catalog-api';
export { createAgentContextAdapter } from './infrastructure/context-api';
export { createAgentSessionAdapter } from './infrastructure/session-api';
export { createSpeechAdapter } from './infrastructure/speech-api';
export type { VoiceTypingPorts } from './application/speech-port';
export { VoiceReleaseBarrier } from './ui/voice-release-barrier';
export { AgentChats, AgentWorkspace } from './ui/workspace-lazy';
export { ShortcutGrid } from './ui/composer/prompt-shortcuts';
export { AgentMarkdown } from './ui/transcript/markdown';
export { ChatNavButtons } from './ui/chat-nav-buttons';
export { ChatTitle } from './ui/chat-title';
export { askAbout } from './application/ask-about';
export { useAgentWorkspaceRuntime } from './hooks/use-agent-workspace-runtime';
export type { AgentCatalogPort, AgentContextPort, AgentSessionPort } from './application/ports';
export type { AgentFilesChanged } from './application/session-runtime';
export type { AgentScopeEnvironment } from './domain/context';
export type { AgentScope } from './domain/session';
export type { AgentWorkspaceRuntime } from './application/workspace-runtime';

export { createAgentPreferencesAdapter } from './infrastructure/agent-preferences-api';
export type { AgentPreferencesPort } from './application/ports';

export {
  focusAgentRequest,
  pendingAgentRequests,
  subscribeAgentAttention,
} from './application/attention';

export { attentionId } from './domain/attention';

export { observeAgentOutcomes } from './application/outcome-notifications';
export { subscribeDesktopSessions, focusDesktopSession } from './application/desktop-sessions';

export { createScheduledTasksAdapter } from './infrastructure/scheduled-tasks-api';
export { createShortcutsAdapter } from './infrastructure/prompt-shortcuts-api';
export type { ShortcutsPort, ScheduledTasksPort } from './application/ports';
export { refreshPromptShortcuts } from './hooks/use-prompt-shortcuts';
export { refreshScheduledTasks } from './hooks/use-scheduled-tasks';

export { useReferencedPassages } from './hooks/use-referenced-passages';
