import {
  Bell,
  Bot,
  Globe,
  Type,
  UserRound,
  Settings as SettingsIcon,
  SlidersHorizontal,
} from 'lucide-react';

import { AccountPanel } from './account/account-panel';
import { AdvancedPanel } from './advanced-panel';
import { AgentRuntimesPanel } from './agents/agents-panel';
import { EditorPanel } from './appearance/editor-panel';
import { GeneralPanel } from './general/general-panel';
import { NotificationsGroup } from './general/notifications-group';
import { SettingsPane } from './rows';
import type { SettingsProps } from './settings-types';
import { SettingsShell, type SettingsSectionDef } from './shell';

export default function ManagedSettings({
  notifications,
  publishSection,
  agentRuntimeApi,
  appearanceApi,
  mcpAccessApi,
  onClose,
  onOpenExternal,
  onSectionChange,
  open,
  revisionPreview,
  section,
  signInBrowser,
  softwareUpdate = null,
  systemTextApi,
  telemetryApi,
  voiceModelApi,
}: SettingsProps) {
  const sections: SettingsSectionDef[] = [
    {
      available: true,
      icon: UserRound,
      id: 'account',
      label: 'Account',
      render: () => <AccountPanel agentRuntimeApi={agentRuntimeApi} />,
    },
    ...(publishSection
      ? ([
          {
            available: true,
            icon: Globe,
            id: 'publish',
            label: publishSection.label,
            render: () => publishSection.content,
          },
        ] as SettingsSectionDef[])
      : []),
    appearanceApi
      ? {
          available: true,
          icon: Type,
          id: 'editor',
          label: 'Editor',
          render: () => <EditorPanel appearanceApi={appearanceApi} systemTextApi={systemTextApi} />,
        }
      : { available: false, icon: Type, id: 'editor', label: 'Editor' },
    {
      available: true,
      icon: Bot,
      id: 'agents',
      label: 'Agents',
      render: () => (
        <AgentRuntimesPanel
          agentRuntimeApi={agentRuntimeApi}
          onOpenAccount={() => onSectionChange('account')}
          signInBrowser={signInBrowser}
        />
      ),
    },
    notifications
      ? {
          available: true,
          icon: Bell,
          id: 'notifications',
          label: 'Notifications',
          render: () => (
            <SettingsPane title="Notifications">
              <NotificationsGroup port={notifications} />
            </SettingsPane>
          ),
        }
      : { available: false, icon: Bell, id: 'notifications', label: 'Notifications' },
    {
      available: true,
      icon: SettingsIcon,
      id: 'general',
      label: 'General',
      render: () => (
        <GeneralPanel
          voiceModelApi={voiceModelApi}
          telemetryApi={telemetryApi}
          onOpenExternal={onOpenExternal}
          softwareUpdate={softwareUpdate}
        />
      ),
    },
    {
      available: true,
      icon: SlidersHorizontal,
      id: 'advanced',
      label: 'Advanced',
      render: () => (
        <AdvancedPanel
          key={section}
          revisionPreview={revisionPreview}
          initialPage={section === 'mcp' ? section : null}
          mcpAccessApi={mcpAccessApi}
        />
      ),
    },
  ];
  return (
    <SettingsShell
      onClose={onClose}
      onSectionChange={onSectionChange}
      open={open}
      section={section === 'mcp' ? 'advanced' : section}
      sections={sections}
    />
  );
}
