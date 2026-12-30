/** App-composed dialogs (Quick Open, Developer Tools, Settings with Publish section). */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useState, type ReactNode } from 'react';

import { useWindowCommand } from '@/app/composition/commands/use-window-command';
import type { SettingsCommand } from '@/app/composition/commands/use-workspace-commands';
import { useDependencies } from '@/app/composition/dependency-context';
import type { ProjectPublishState } from '@/app/composition/project/use-project-publish';
import type { DocumentTabsRuntime } from '@/features/documents/public';
import { PublishDialog, PublishedSettingsPanel, publishText } from '@/features/publish/public';
import { DeveloperTools, Settings } from '@/features/settings/public';
import { useSoftwareUpdate } from '@/features/updates/public';
import { type WorkspaceRuntime } from '@/features/workspace/public';

import { WorkspaceQuickOpen } from './workspace-quick-open';

function isDeveloperShortcut(event: KeyboardEvent): boolean {
  return (
    import.meta.env.DEV &&
    (event.metaKey || event.ctrlKey) &&
    event.altKey &&
    event.shiftKey &&
    event.code === 'KeyD'
  );
}

/** Quick open and Settings, bound to their ports above the workspace. */
export function WorkspaceDialogs({
  documents,
  projectPublish,
  quickOpen,
  revisionPreview,
  settings,
  renderUpdatePreview,
  workspace,
}: {
  documents: DocumentTabsRuntime | null;
  projectPublish?: ProjectPublishState | undefined;
  quickOpen: { close(): void; open: boolean };
  revisionPreview?: ReactNode;
  settings: SettingsCommand;
  renderUpdatePreview?: (onClose: () => void) => ReactNode;
  workspace: WorkspaceRuntime | null;
}) {
  const dependencies = useDependencies();
  const queryClient = useQueryClient();
  const softwareUpdate = useSoftwareUpdate(dependencies.updates);
  const [developerOpen, setDeveloperOpen] = useState(false);
  const closeSettings = settings.close;
  useWindowCommand(
    isDeveloperShortcut,
    useCallback(() => {
      closeSettings();
      setDeveloperOpen(true);
    }, [closeSettings]),
  );
  const publishApi = dependencies.publish;
  const accountGeneration = projectPublish?.accountGeneration;
  const showPublishSection = Boolean(
    publishApi &&
    accountGeneration !== undefined &&
    (projectPublish?.available || settings.section === 'publish'),
  );
  return (
    <>
      {projectPublish?.dialogProps && <PublishDialog {...projectPublish.dialogProps} />}
      {workspace && documents && (
        <WorkspaceQuickOpen
          documents={documents}
          onClose={quickOpen.close}
          open={quickOpen.open}
          workspace={workspace}
        />
      )}
      {import.meta.env.DEV && (
        <DeveloperTools
          agentRuntimeApi={dependencies.settings.agentRuntimeApi}
          onClose={() => setDeveloperOpen(false)}
          open={developerOpen}
          updatePreview={renderUpdatePreview?.(() => setDeveloperOpen(false))}
        />
      )}
      <Settings
        notifications={dependencies.notifications}
        publishSection={
          showPublishSection && publishApi && accountGeneration !== undefined
            ? {
                label: publishText('Published pages'),
                content: (
                  <PublishedSettingsPanel
                    api={publishApi}
                    generation={accountGeneration}
                    onCopyLink={() =>
                      dependencies.recordUsage({
                        event: 'project_publish_action',
                        surface: 'settings',
                        action: 'copy_link',
                      })
                    }
                    onOpenExternal={(href) => {
                      dependencies.recordUsage({
                        event: 'project_publish_action',
                        surface: 'settings',
                        action: 'open_browser',
                      });
                      void dependencies.documents.openExternal(href);
                    }}
                    onRefresh={() => {
                      void queryClient.invalidateQueries({ queryKey: ['publish'] });
                    }}
                  />
                ),
              }
            : undefined
        }
        agentRuntimeApi={dependencies.settings.agentRuntimeApi}
        appearanceApi={dependencies.settings.appearanceApi}
        systemTextApi={dependencies.settings.systemTextApi}
        telemetryApi={dependencies.settings.telemetryApi}
        mcpAccessApi={dependencies.settings.mcpAccessApi}
        onClose={settings.close}
        onOpenExternal={(href) => void dependencies.documents.openExternal(href)}
        onSectionChange={settings.onSectionChange}
        open={settings.open}
        revisionPreview={revisionPreview}
        section={settings.section}
        signInBrowser={dependencies.signInBrowser}
        softwareUpdate={dependencies.updates ? softwareUpdate : null}
        voiceModelApi={dependencies.settings.voiceModelApi}
      />
    </>
  );
}
