export {
  type AccountPort,
  type LocalComponentPort,
  type AgentRuntimePort,
  type AppearancePort,
  type McpAccessPort,
  type SystemTextPort,
  type TelemetryPort,
  type VoiceModelPort,
} from './application/ports';
export { createAccountAdapter } from './infrastructure/account-api';
export { createAgentRuntimeAdapter } from './infrastructure/agent-runtime-api';
export {
  createAppearanceAdapter,
  createLocalComponentAdapter,
  createTelemetryAdapter,
  createVoiceModelAdapter,
} from './infrastructure/general-api';
export { createMcpAccessAdapter } from './infrastructure/mcp-access-api';
export { createSystemTextAdapter } from './infrastructure/system-text';
export {
  useAccountView,
  useAgentCreditOffer,
  useRefreshAgentAllowance,
} from './hooks/account-context';
export { AccountProvider } from './ui/account/account-provider';
export { SidebarAccountRow } from './ui/account/sidebar-account-row';
export { TitlebarAccountControls } from './ui/account/titlebar-account-controls';
export { DeveloperTools, Settings } from './ui/settings';
export type { SettingsSectionId, SettingsTarget } from './ui/settings-types';
export { LocalComponentRecovery } from './ui/general/local-component-group';
export { AppearanceMenu } from './ui/appearance/appearance-menu';

export { CloudSyncDialog, type CloudSyncDialogProps } from './ui/cloud-sync-dialog';
export {
  CloudSyncRemoveDialog,
  type CloudSyncRemoveDialogProps,
} from './ui/cloud-sync-remove-dialog';
export { createSyncSettingsAdapter } from './infrastructure/sync-api';
export { syncText, syncReason, syncStatusLabel } from './ui/sync-copy';
export { quotaDimensions } from './ui/sync-usage';
export type { SyncSettingsPort } from './application/sync-ports';

export { shareAvailability } from './ui/share-copy';
export { useShareState, latestShareEvidence } from './hooks/use-share-state';
