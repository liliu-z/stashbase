/** Compose the available Settings sections and scope project Sync to its current binding. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bell,
  Cloud,
  Bot,
  Globe,
  Type,
  UserRound,
  Settings as SettingsIcon,
  SlidersHorizontal,
} from 'lucide-react';
import { useState } from 'react';

import type { SyncStatusView } from '@/features/settings/application/sync-ports';
import { RENDERER_POLLING_INTERVALS } from '@/shared/domain/polling-intervals';

import { AccountPanel } from './account/account-panel';
import { AdvancedPanel } from './advanced-panel';
import { AgentRuntimesPanel } from './agents/agents-panel';
import { EditorPanel } from './appearance/editor-panel';
import { GeneralPanel } from './general/general-panel';
import { NotificationsGroup } from './general/notifications-group';
import { SettingsPane } from './rows';
import type { SettingsProps } from './settings-types';
import { SettingsShell, type SettingsSectionDef } from './shell';
import { syncText } from './sync-copy';
import { SyncPanel } from './sync-panel';
import { SyncPublishedPanel } from './sync-published-panel';

export default function ManagedSettings({
  notifications,
  sync,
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
  const client = useQueryClient();
  const [manageTarget, setManageTarget] = useState<string>();
  const syncTarget = `${sync?.accountGeneration}:${sync?.root}:${sync?.initialProject}:${sync?.initialMode}`;
  const manage = manageTarget === syncTarget;
  const refresh = () => {
    void syncStatus.refetch();
    void client.invalidateQueries({ queryKey: ['file-sync', 'projects'] });
    void client.invalidateQueries({ queryKey: ['settings', 'published-projects'] });
  };
  const accountMatches =
    !sync?.accountScoped ||
    (sync.accountGeneration !== undefined &&
      (!sync.explicit || sync.accountGeneration === sync.targetGeneration));
  const syncStatus = useQuery<SyncStatusView>({
    queryKey: ['settings', 'file-sync', sync?.root, sync?.accountGeneration, sync?.explicit],
    queryFn: ({ signal }) =>
      sync?.root ? sync.api.status(sync.root, signal) : Promise.resolve({ available: false }),
    enabled: open && Boolean(sync?.root) && accountMatches,
    networkMode: 'always',
    refetchInterval: (query) =>
      query.state.data?.available === false ? false : RENDERER_POLLING_INTERVALS.syncStatusMs,
  });
  const currentSync =
    accountMatches &&
    !syncStatus.isError &&
    (!sync?.accountScoped || syncStatus.data?.accountGeneration === sync?.accountGeneration)
      ? syncStatus.data
      : undefined;
  const mismatchedProject = Boolean(
    sync?.initialProject &&
    (sync.initialMode === 'resume' ||
      sync.initialMode === 'share' ||
      sync.initialMode === 'refresh') &&
    currentSync &&
    currentSync.binding?.project !== sync.initialProject,
  );
  const sections: SettingsSectionDef[] = [
    {
      available: true,
      icon: UserRound,
      id: 'account',
      label: 'Account',
      render: () => <AccountPanel agentRuntimeApi={agentRuntimeApi} />,
    },
    ...(sync && (currentSync?.available || sync.explicit || sync.available)
      ? ([
          {
            available: true,
            icon: Cloud,
            id: 'sync',
            label: syncText('Cloud Sync'),
            render: () =>
              !open ? null : accountMatches &&
                sync.accountGeneration !== undefined &&
                (sync.available || currentSync?.available) &&
                (manage || !sync.root) ? (
                <SyncPublishedPanel
                  key={syncTarget}
                  api={sync.registeredApi ?? sync.api}
                  generation={sync.accountGeneration}
                  root={sync.root}
                  onBack={sync.root ? () => setManageTarget(undefined) : undefined}
                  onOpenProject={(root, project, mode) => {
                    setManageTarget(undefined);
                    sync.onOpenProject?.(root, project, mode);
                  }}
                  onUpgrade={() => {
                    sync.onRecordAction?.({ action: 'upgrade_clicked', trigger_reason: 'normal' });
                    onSectionChange('account');
                  }}
                  onRecordAction={sync.onRecordAction}
                  refresh={refresh}
                />
              ) : currentSync?.available && sync.root && !mismatchedProject ? (
                <SyncPanel
                  key={syncTarget + ':' + currentSync.scope}
                  root={sync.root}
                  api={sync.api}
                  status={currentSync}
                  onAgentReference={sync.onAgentReference}
                  initialProject={sync.initialProject}
                  initialMode={sync.initialMode}
                  onManage={() => setManageTarget(syncTarget)}
                  onUpgrade={() => onSectionChange('account')}
                  onRecordAction={sync.onRecordAction}
                  refresh={refresh}
                />
              ) : (
                <SettingsPane
                  title={syncText('Cloud Sync')}
                  {...(sync.root ? { lede: sync.root } : {})}
                >
                  <p role="status" className="text-caption text-muted-foreground">
                    {syncText(
                      !accountMatches || syncStatus.isError || mismatchedProject
                        ? 'Project or account changed. Reopen Cloud Sync.'
                        : syncStatus.isPending || syncStatus.isFetching
                          ? 'Loading project settings…'
                          : 'Project settings unavailable',
                    )}
                  </p>
                </SettingsPane>
              ),
          },
        ] as SettingsSectionDef[])
      : []),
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
