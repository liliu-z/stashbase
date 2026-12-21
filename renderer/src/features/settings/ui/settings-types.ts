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
  'editor',
  'agents',
  'notifications',
  'general',
  'advanced',
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

export type SettingsTarget = SettingsSectionId | 'mcp';

export interface SettingsProps {
  voiceModelApi?: VoiceModelPort | undefined;
  /** Optional app-composed action to reopen the onboarding setup guide. */
  onOpenSetupGuide?: (() => void) | undefined;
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
