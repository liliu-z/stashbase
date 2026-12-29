import { useCallback, useState, type ReactNode } from 'react';

import { useWindowCommand } from '@/app/composition/commands/use-window-command';
import type { SettingsCommand } from '@/app/composition/commands/use-workspace-commands';
import { useDependencies } from '@/app/composition/dependency-context';
import type { DocumentTabsRuntime } from '@/features/documents/public';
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
  projectSync,
  onCloudAgentReference,
  quickOpen,
  revisionPreview,
  settings,
  renderUpdatePreview,
  workspace,
}: {
  documents: DocumentTabsRuntime | null;
  projectSync: { generation?: string | null | undefined; available: boolean };
  onCloudAgentReference?: (root: string, reference: string, path: string) => boolean;
  quickOpen: { close(): void; open: boolean };
  revisionPreview?: ReactNode;
  settings: SettingsCommand;
  renderUpdatePreview?: (onClose: () => void) => ReactNode;
  workspace: WorkspaceRuntime | null;
}) {
  const dependencies = useDependencies();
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
  const accountGeneration = projectSync.generation;
  const explicit = settings.projectSync;
  const activeRoot = workspace?.scope.folder.path;
  const root = explicit?.root ?? activeRoot;
  const isCurrent = Boolean(root && root === activeRoot);
  const api = isCurrent ? dependencies.settings.syncApi : dependencies.settings.registeredSyncApi;
  return (
    <>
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
        sync={
          api && (root || projectSync.available)
            ? {
                root,
                api,
                registeredApi: dependencies.settings.registeredSyncApi,
                available: projectSync.available,
                initialProject: explicit?.project,
                initialMode: explicit?.mode,
                onOpenProject: (selectedRoot, project, mode) => {
                  if (accountGeneration !== undefined)
                    settings.openProjectSync?.({
                      root: selectedRoot,
                      accountGeneration,
                      ...(project ? { project } : {}),
                      ...(mode ? { mode } : project ? { mode: 'connect' } : {}),
                    });
                },
                accountGeneration,
                accountScoped: true,
                explicit: Boolean(explicit),
                targetGeneration: explicit?.accountGeneration,
                ...(isCurrent ? { onAgentReference: onCloudAgentReference } : {}),
              }
            : undefined
        }
        notifications={dependencies.notifications}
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
