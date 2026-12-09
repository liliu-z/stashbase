/**
 * The workspace window's composition root. It owns no behaviour of its own:
 * it publishes the adapter record, calls one binder per capability, and
 * decides which of their results each region of the layout is handed. A rule
 * that belongs to a feature belongs in that feature, and a rule about the
 * window belongs in a hook under `./composition`.
 */
import { useEffect, useState } from 'react';

import {
  askAbout,
  useAgentWorkspaceRuntime,
  useScheduledRunReceiver,
  VoiceReleaseBarrier,
} from '@/features/agent/public';
import {
  RevisionPreview,
  useDocumentCommands,
  useDocumentSaveBarrier,
  useNewTab,
  useRevisionPreview,
  type DocumentSelection,
} from '@/features/documents/public';
import { useFolderStatus } from '@/features/preparation/public';
import {
  AccountProvider,
  TitlebarAccountControls,
  useSearchKeyConfigured,
} from '@/features/settings/public';
import { UpdatePreview, useUpdateNotice, useUpdatePreview } from '@/features/updates/public';
import {
  ProjectWelcome,
  useProjectEntry,
  useProjectEntryReceiver,
  FolderScopeDialog,
  ImportGitHubDialog,
  useFiles,
  useHiddenFiles,
  useProject,
  useWorkspace,
  useWorkspaceSession,
} from '@/features/workspace/public';

import { usePreparationCommands } from './composition/commands/use-preparation-commands';
import { useWorkspaceCommands } from './composition/commands/use-workspace-commands';
import { DependencyProvider, useDependencies } from './composition/dependency-context';
import { useAgentEnvironment } from './composition/folder/use-agent-environment';
import { useDocumentSources } from './composition/folder/use-document-sources';
import { useDocumentWorkspace } from './composition/folder/use-document-workspace';
import { useFolderReadiness } from './composition/folder/use-folder-readiness';
import { useFolderRefresh } from './composition/folder/use-folder-refresh';
import { useTreeFollowsDocument } from './composition/folder/use-tree-follows-document';
import { useTurnReview } from './composition/folder/use-turn-review';
import { useGalleryShop } from './composition/gallery/use-gallery-shop';
import { useTabMenuActions } from './composition/layout/use-tab-menu-actions';
import { WorkspaceDialogs } from './composition/layout/workspace-dialogs';
import { WorkspaceLayout } from './composition/layout/workspace-layout';
import { workspaceNoticeSlots } from './composition/layout/workspace-notice-slots';
import { WorkspacePanes } from './composition/layout/workspace-panes';
import { WorkspaceSidebar } from './composition/layout/workspace-sidebar';
import { WorkspaceTitlebar } from './composition/layout/workspace-titlebar';
import { useAgentNotifications } from './composition/use-agent-notifications';
import { useAgentUsage } from './composition/use-agent-usage';
import { useAppearanceSurface } from './composition/use-appearance-surface';
import { useDesktopUsage } from './composition/use-desktop-usage';
import type { AppDependencies } from './dependencies';
import { ShellBoundary } from './shell-boundary';

/** The window's root: it publishes the adapter record and nothing else. Every
 *  binder below reads what it needs from that one mechanism, so no component
 *  is handed a port it only passes on. The boundary between them contains a
 *  failure in the window's composition, leaving the dependency record and the
 *  providers above it mounted. */
export function App({ dependencies }: { dependencies: AppDependencies }) {
  return (
    <DependencyProvider dependencies={dependencies}>
      <ShellBoundary>
        <WorkspaceWindow />
      </ShellBoundary>
    </DependencyProvider>
  );
}

/** Binds window capabilities and hands their results to each region.
 *  Behaviour belongs in composition hooks and feature owners. */
function WorkspaceWindow() {
  const [chatPaneOpen, setChatPaneOpen] = useState(true);
  const dependencies = useDependencies();
  const { documents: docs, workspace: workspaceDeps } = dependencies;
  const tabMenu = useTabMenuActions(dependencies);
  useAppearanceSurface(dependencies.settings.appearanceApi, dependencies.settings.setAppearance);
  const { project: projectApi, session: sessionApi } = workspaceDeps.adapters;
  const session = useWorkspaceSession(projectApi, sessionApi);
  const project = useProject(projectApi).data ?? null;
  const workspace = useWorkspace(workspaceDeps.adapters.project, session);
  const listing = useFiles(workspace, workspaceDeps.adapters.files).data;
  const documents = useDocumentWorkspace(
    workspace,
    session,
    listing,
    docs.adapters.source,
    docs.createId,
    docs.adapters,
    dependencies.recordUsage,
  );
  useDocumentSaveBarrier(documents, docs.adapters.windowLifecycle);
  const newTab = useNewTab(documents);
  const sources = useDocumentSources(workspaceDeps.adapters, workspace, documents);
  // The tree's selection is the document in front of the reader, not the
  // last row that was clicked, so a tab switch, a reused preview, or the last
  // tab closing all show in the sidebar.
  useTreeFollowsDocument(workspace, documents);

  const activeFolder = project?.activeFolder ?? null;
  const selectedPath = activeFolder?.path ?? null;
  const folderPath = workspace?.scope.folder.path ?? null;
  const status = useFolderStatus(dependencies.preparation.statusApi, folderPath).data ?? null;
  // Search by meaning exists only once the reader's own key is on. The
  // window reads that once, and every folder's readiness is projected through
  // it, so no folder shows the mode before the key is there.
  const searchKey = useSearchKeyConfigured(dependencies.settings.embedderApi);
  const folder = useFolderReadiness(listing, status, searchKey);
  // The visibility the listing on screen was built with, so the menu and the
  // rows beside it can never disagree.
  const hiddenFiles = useHiddenFiles(
    workspaceDeps.adapters.preferences,
    listing?.showHiddenFiles ?? false,
    folderPath,
  );
  const preparation = usePreparationCommands(dependencies.preparation.controlApi);
  const refresh = useFolderRefresh({
    folderPath,
    reprocessSource: preparation.reprocess,
    syncFolder: preparation.sync,
    treeVersion: status?.treeVersion,
  });

  const recordAgentUsage = useAgentUsage(dependencies.recordUsage);
  const runtime = useAgentWorkspaceRuntime({
    context: dependencies.agent.context,
    recordUsage: recordAgentUsage,
    createId: docs.createId,
    folderPath: selectedPath,
    onFilesChanged: refresh.onAgentFilesChanged,
    session: dependencies.agent.session,
    ...(dependencies.agent.preferences ? { preferences: dependencies.agent.preferences } : {}),
    subscribeFolderRemoved: workspaceDeps.adapters.lifecycle.onFolderRemoved,
    ...(dependencies.agent.voice ? { voice: dependencies.agent.voice } : {}),
  });

  // Requested turn reviews open in Documents; one that does not open floats a notice.
  const revisions = useTurnReview({
    documents,
    sourceApi: docs.adapters.source,
    turnChangesApi: docs.adapters.turnChanges,
    workspace,
  });

  const chrome = useWorkspaceCommands({
    documents,
    hostFailure: sources.hostFailure,
    project,
    preparation,
    revisions,
    session,
    tabMenu,
    workspace,
  });

  useAgentNotifications(runtime, dependencies.notifications, () => {
    chrome.settings.close();
    chrome.quickOpen.close();
    chrome.navigator.selectMode('chats');
  });

  useDesktopUsage(
    dependencies.recordUsage,
    activeFolder ? (chrome.navigator.mode === 'documents' ? 'documents' : 'chat') : 'welcome',
    dependencies.onInputActivity,
  );

  const agent = useAgentEnvironment(
    listing,
    status,
    documents,
    folderPath,
    selectedPath,
    chrome.navigator.mode === 'documents' && !newTab.open,
  );
  useEffect(() => runtime.setScopeEnvironment(agent.environment), [agent.environment, runtime]);
  // Asking about a selection brings the chat beside the document into view
  // and binds the passage there; the save is started so what the Agent reads
  // from disk is what the reader selected.
  const askAgent = (selection: DocumentSelection) => {
    void documents?.flush();
    setChatPaneOpen(true);
    askAbout(runtime, selection.source, selection.markdown);
  };

  useDocumentCommands(documents?.navigation ?? null, documents, {
    enabled: chrome.navigator.mode === 'documents',
    newTab,
  });

  const entry = useProjectEntry(
    dependencies.project.folderPicker,
    workspaceDeps.adapters.lifecycle,
    workspaceDeps.adapters.githubImport,
    workspaceDeps.adapters.project,
    ({ outcome, warningKind }) => {
      dependencies.recordUsage({
        event: 'project_folder_scope',
        stage: 'dialog',
        outcome,
        warning_kind:
          warningKind === 'broad-root'
            ? 'broad_root'
            : warningKind === 'large-folder'
              ? 'large_folder'
              : 'slow_folder',
      });
    },
  );
  useProjectEntryReceiver(
    workspaceDeps.adapters.project,
    workspaceDeps.adapters.lifecycle,
    documents ? folderPath : null,
  );
  // A scheduled run starts its chat here once this window's project is the
  // one main entered it into, as entry acknowledges.
  useScheduledRunReceiver({
    catalog: dependencies.agent.catalog,
    folderPath: documents ? folderPath : null,
    runs: dependencies.agent.scheduledRuns,
    runtime,
    tasks: dependencies.agent.scheduledTasks,
  });
  const gallery = useGalleryShop(
    dependencies.gallery,
    entry.copy,
    entry.isPending,
    activeFolder?.path ?? null,
  );
  const updateNotice = useUpdateNotice(dependencies.updates);
  const updatePreview = useUpdatePreview(import.meta.env.DEV);
  const notices = workspaceNoticeSlots({
    hasActiveFolder: activeFolder !== null,
    notices: chrome.notices,
    preview: updatePreview.notice !== null,
    update: updatePreview.notice ?? updateNotice,
  });
  const revisionPreview = useRevisionPreview(import.meta.env.DEV, documents);
  const openFilesPanel = (after: () => void) => {
    session.runtime.setSidebarOpen(true);
    chrome.navigator.select('files');
    after();
  };
  const newDraft = () => openFilesPanel(() => workspace?.requestCreate('draft'));
  const revealFolder = (treeFolder: string) =>
    openFilesPanel(() => workspace?.revealPath(treeFolder));
  const newInteractiveNote = () =>
    openFilesPanel(() => workspace?.requestCreate('interactive-note'));

  return (
    // One account for the window: the sidebar's footer row, the composer's
    // runtime picker, and Settings all read the same open sign-in rather than
    // each starting one of their own.
    <AccountProvider
      openExternal={dependencies.documents.openExternal}
      port={dependencies.settings.accountApi}
    >
      <VoiceReleaseBarrier
        runtime={runtime}
        subscribe={docs.adapters.windowLifecycle.onPrepareContextRelease}
        visible={Boolean(folderPath) && (chrome.navigator.mode === 'chats' || chatPaneOpen)}
      />
      <WorkspaceLayout
        dialogs={
          <>
            {gallery.surfaces}
            <ImportGitHubDialog
              import={entry.importDialog.request}
              onClose={entry.importDialog.close}
              open={entry.importDialog.open}
            />
            <FolderScopeDialog
              dialog={entry.folderWarningDialog}
              homeDirectory={project?.homeDirectory ?? ''}
            />
            <WorkspaceDialogs
              documents={documents}
              quickOpen={chrome.quickOpen}
              revisionPreview={
                import.meta.env.DEV ? (
                  <RevisionPreview
                    onStart={revisionPreview.start}
                    refusal={revisionPreview.refusal}
                  />
                ) : null
              }
              settings={chrome.settings}
              renderUpdatePreview={(closeDeveloper) =>
                import.meta.env.DEV ? (
                  <UpdatePreview
                    active={updatePreview.notice !== null}
                    onShow={(previewStatus) => {
                      updatePreview.show(previewStatus);
                      closeDeveloper();
                      if (activeFolder !== null) session.runtime.setSidebarOpen(true);
                      chrome.settings.close();
                    }}
                    onStop={updatePreview.stop}
                  />
                ) : null
              }
              workspace={workspace}
            />
          </>
        }
        hasActiveFolder={activeFolder !== null}
        floatingNotices={notices.floating}
        notices={notices.strip}
        panes={
          <WorkspacePanes
            chatPaneOpen={chatPaneOpen}
            agent={{ runtime }}
            documents={documents}
            workspace={workspace}
            mode={chrome.navigator.mode}
            onAskAgent={askAgent}
            newTab={newTab}
            onCreateDraft={newDraft}
            onCreateInteractiveNote={newInteractiveNote}
            onPrepare={preparation.prepare}
            onReprocess={refresh.reprocess}
            onRevealFolder={revealFolder}
            onReviewTurnChange={revisions.reviewTurnChange}
            onShowDocuments={() => chrome.navigator.selectMode('documents')}
            session={session}
            settings={chrome.settings}
            sources={sources}
            status={status}
          />
        }
        session={session}
        sidebar={
          <WorkspaceSidebar
            activeFolder={activeFolder}
            agent={{ runtime, scope: agent.scope }}
            documents={documents}
            folder={{
              ...folder,
              hiddenFiles: listing
                ? {
                    disabled: hiddenFiles.pending,
                    shown: hiddenFiles.showHiddenFiles,
                    toggle: hiddenFiles.toggle,
                  }
                : null,
            }}
            navigator={chrome.navigator}
            notices={notices.corner}
            onBrowseGallery={gallery.browse}
            onChooseAnotherFolder={() => {
              dependencies.recordUsage({
                event: 'project_folder_scope',
                stage: 'loading',
                outcome: 'switch_folder',
              });
              entry.open();
            }}
            onReprocess={refresh.reprocess}
            onSlowLoadingNotice={() =>
              dependencies.recordUsage({
                event: 'project_folder_scope',
                stage: 'loading',
                outcome: 'slow_notice_shown',
              })
            }
            projectEntry={entry}
            settings={chrome.settings}
            sources={sources}
            workspace={workspace}
          />
        }
        started={chrome.started}
        titlebar={
          <WorkspaceTitlebar
            agent={runtime}
            chatPaneOpen={chatPaneOpen}
            newTab={newTab}
            onToggleChatPane={() => setChatPaneOpen((open) => !open)}
            sidebarNotices={notices.cornerShown}
            tabMenu={tabMenu.actions}
            documents={documents}
            hasActiveFolder={activeFolder !== null}
            mode={chrome.navigator.mode}
            welcomeActions={
              session.status.kind === 'restoring' ? undefined : (
                <TitlebarAccountControls
                  agentRuntimeApi={dependencies.settings.agentRuntimeApi}
                  onOpenAccount={() => chrome.settings.openSettings('account')}
                  onOpenSettings={() => chrome.settings.openSettings()}
                />
              )
            }
          />
        }
        welcome={
          <ProjectWelcome
            {...dependencies.project}
            gallery={gallery.band}
            entry={entry}
            isRestoringSession={session.status.kind === 'restoring'}
            revealLabel={dependencies.workspace.revealLabel}
          />
        }
      />
    </AccountProvider>
  );
}
