import type { ReactNode } from 'react';

import type {
  AgentRuntimePort,
  AppearancePort,
  McpAccessPort,
  SystemTextPort,
} from '@/features/settings/application/ports';
import type { TelemetryPort, VoiceModelPort } from '@/features/settings/application/ports';
import type { AgentSignInBrowserActions } from '@/shared/domain/agent-sign-in';
import type { NotificationPreferencesPort } from '@/shared/domain/notifications';
import type { SoftwareUpdateRow } from '@/shared/domain/software-update';

/** Every section the Settings shell registers, in nav order. A section id
 *  that is not one of these cannot be registered — the mistake fails to
 *  typecheck instead of quietly rendering an empty pane. */
const SETTINGS_SECTION_IDS = [
  'account',
  'sync',
  'publish',
  'editor',
  'agents',
  'notifications',
  'general',
  'advanced',
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

export type SettingsTarget = SettingsSectionId | 'mcp';

export interface CloudSyncActionInput {
  action:
    | 'panel_opened'
    | 'setup_cancelled'
    | 'transfer_review_cancelled'
    | 'unpublish_cancelled'
    | 'history_opened'
    | 'restore_cancelled'
    | 'upgrade_clicked'
    | 'manage_clicked'
    | 'sign_in_clicked'
    | 'share_review_cancelled';
  initial_mode?: 'publish' | 'connect' | 'share' | 'resume' | 'refresh' | undefined;
  trigger_reason?: 'quota' | 'retrieve_only' | 'auth' | 'attention' | 'normal' | undefined;
}

export interface SettingsProps {
  sync?:
    | {
        api: import('@/features/settings/application/sync-ports').SyncSettingsPort;
        root?: string | undefined;
        registeredApi?:
          | import('@/features/settings/application/sync-ports').SyncSettingsPort
          | undefined;
        available?: boolean | undefined;
        initialProject?: string | undefined;
        initialMode?: 'publish' | 'connect' | 'share' | 'resume' | 'refresh' | undefined;
        onOpenProject?:
          | ((root: string, project?: string, mode?: 'share' | 'resume') => void)
          | undefined;
        targetGeneration?: string | null | undefined;
        accountGeneration?: string | null | undefined;
        accountScoped?: boolean | undefined;
        explicit?: boolean | undefined;
        onAgentReference?: ((root: string, reference: string, path: string) => boolean) | undefined;
        onRecordAction?: ((input: CloudSyncActionInput) => void) | undefined;
      }
    | undefined;
  publishSection?: { label: string; content: ReactNode } | undefined;
  voiceModelApi?: VoiceModelPort | undefined;
  /** Optional app-composed development surfaces; absent in production. */
  revisionPreview?: ReactNode;
  telemetryApi?: TelemetryPort;
  agentRuntimeApi: AgentRuntimePort;
  notifications?: NotificationPreferencesPort | undefined;
  appearanceApi?: AppearancePort;
  systemTextApi?: SystemTextPort;
  mcpAccessApi?: McpAccessPort;
  onClose: () => void;
  onOpenExternal?: (href: string) => void;
  signInBrowser?: AgentSignInBrowserActions | undefined;
  onSectionChange: (id: SettingsSectionId) => void;
  open: boolean;
  /** The section the app asked for. */
  section: SettingsTarget;
  /** How this build keeps itself current, filled in by whoever owns updating.
   *  Null or absent where the build has no updater, and then General says
   *  nothing about updates at all. */
  softwareUpdate?: SoftwareUpdateRow | null;
}
