/**
 * The workspace window's composition root. It owns no behaviour of its own:
 * it publishes the adapter record, calls one binder per capability, and
 * decides which of their results each region of the layout is handed. A rule
 * that belongs to a feature belongs in that feature, and a rule about the
 * window belongs in a hook under `./composition`.
 */
import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  askAbout,
  refreshPromptShortcuts,
  useAgentWorkspaceRuntime,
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
import {
  LargeQueuePreparationDialog,
  refreshFolderStatus,
  useFolderStatus,
} from '@/features/preparation/public';
import { AccountProvider, TitlebarAccountControls } from '@/features/settings/public';
import { UpdatePreview, useUpdateNotice, useUpdatePreview } from '@/features/updates/public';
import {
  ProjectWelcome,
  refreshFolderListing,
  useProjectEntry,
  useProjectEntryReceiver,
  FolderScopeDialog,
  CreateProjectDialog,
  useFiles,
  useHiddenFiles,
  useProject,
  useWorkspace,
  useWorkspaceSession,
  type ProjectOpenOutcome,
} from '@/features/workspace/public';

import { usePreparationCommands } from './composition/commands/use-preparation-commands';
import { useWorkspaceCommands } from './composition/commands/use-workspace-commands';
import { DependencyProvider, useDependencies } from './composition/dependency-context';
import { refreshFolder } from './composition/folder/refresh-folder';
import { useAgentEnvironment } from './composition/folder/use-agent-environment';
import { useDocumentSources } from './composition/folder/use-document-sources';
import { useDocumentWorkspace } from './composition/folder/use-document-workspace';
import { useFolderReadiness } from './composition/folder/use-folder-readiness';
import { useFolderRefresh } from './composition/folder/use-folder-refresh';
import { useTreeFollowsDocument } from './composition/folder/use-tree-follows-document';
import { useTurnReview } from './composition/folder/use-turn-review';
import { folderScopeUsage } from './composition/layout/folder-scope-usage';
import { useTabMenuActions } from './composition/layout/use-tab-menu-actions';
import { WorkspaceDialogs } from './composition/layout/workspace-dialogs';
import { WorkspaceLayout } from './composition/layout/workspace-layout';
import { workspaceNoticeSlots } from './composition/layout/workspace-notice-slots';
import { WorkspacePanes } from './composition/layout/workspace-panes';
import { WorkspaceSidebar } from './composition/layout/workspace-sidebar';
import { WorkspaceTitlebar } from './composition/layout/workspace-titlebar';
import { useOnboardingExperience } from './composition/onboarding/use-onboarding-experience';
import { useTemplatesShop } from './composition/templates/use-templates-shop';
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
        <WorkspaceAccountProvider>
          <WorkspaceWindow />
        </WorkspaceAccountProvider>
      </ShellBoundary>
    </DependencyProvider>
  );
}

function WorkspaceAccountProvider({ children }: { children: ReactNode }) {
  const dependencies = useDependencies();
  return (
    // One account for the window: the sidebar's footer row, the composer's
    // runtime picker, Settings, and onboarding all read the same open sign-in
    // rather than each starting one of their own.
    <AccountProvider
      onSignInPrompt={(signInEntry, outcome) =>
        dependencies.recordUsage({
          event: 'account_sign_in_prompt',
          entry: signInEntry,
          outcome,
        })
      }
      openExternal={dependencies.documents.openExternal}
      port={dependencies.settings.accountApi}
    >
      {children}
    </AccountProvider>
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
  const pendingInitialDocument = useRef<{ folderPath: string; path: string } | null>(null);
  const consumeInitialDocument = useCallback((targetFolderPath: string) => {
    const pending = pendingInitialDocument.current;
    if (!pending || pending.folderPath !== targetFolderPath) return null;
    pendingInitialDocument.current = null;
    return pending.path;
  }, []);
  const documents = useDocumentWorkspace(
    workspace,
    session,
    listing,
    docs.adapters.source,
    docs.createId,
    docs.adapters,
    dependencies.recordUsage,
    consumeInitialDocument,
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
  const folder = useFolderReadiness(listing, status);
  // The visibility the listing on screen was built with, so the menu and the
  // rows beside it can never disagree.
  const hiddenFiles = useHiddenFiles(
    workspaceDeps.adapters.preferences,
    listing?.showHiddenFiles ?? false,
    folderPath,
  );
  const queryClient = useQueryClient();
  const onPolicySettled = useCallback(
    (targetFolder: string) => refreshFolderStatus(queryClient, targetFolder),
    [queryClient],
  );
  const preparation = usePreparationCommands(dependencies.preparation.controlApi, {
    onPolicySettled,
  });
  const [dismissedPauseKey, setDismissedPauseKey] = useState<string | null>(null);
  const activePause =
    status && folderPath && status.folderPath === folderPath
      ? (status.preparationPause ?? null)
      : null;
  const edgePauseKey =
    status &&
    activePause &&
    (activePause.reason === 'cache_budget' || activePause.reason === 'disk_full')
      ? `${status.folderPath}::${activePause.reason}`
      : null;
  if (folderPath && !edgePauseKey && dismissedPauseKey?.startsWith(`${folderPath}::`)) {
    setDismissedPauseKey(null);
  }
  const preparationPauseMessage =
    edgePauseKey && activePause && dismissedPauseKey !== edgePauseKey
      ? activePause.reason === 'disk_full'
        ? 'Paused document preparation: less than 1 GB of free space is left on the app data drive. Preparation resumes automatically once space is available.'
        : `Document search cache reached 2 GB (${activePause.remainingCount.toLocaleString('en-US')} remaining files will be prepared on demand when opened).`
      : null;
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
    dismissPreparationPause: edgePauseKey ? () => setDismissedPauseKey(edgePauseKey) : undefined,
    documents,
    hostFailure: sources.hostFailure,
    project,
    preparation,
    preparationPauseMessage,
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

  const scopeUsage = folderScopeUsage(dependencies.recordUsage, () => entry.open());
  const allTemplateModules = useRef<
    readonly { id: string; dir: string; dashboard?: string | null | undefined }[]
  >([]);
  const handleProjectCreated = useCallback(
    (createdFolderPath: string, moduleIds: readonly string[]) => {
      if (moduleIds.length !== 1) return;
      const selected = allTemplateModules.current.find((mod) => mod.id === moduleIds[0]);
      if (selected?.dashboard) {
        pendingInitialDocument.current = {
          folderPath: createdFolderPath,
          path: `${selected.dir}/${selected.dashboard}`,
        };
      }
    },
    [],
  );
  const onOpenExistingOutcomeRef = useRef<((outcome: ProjectOpenOutcome) => void) | undefined>(
    undefined,
  );
  const handleOpenOutcome = useCallback((outcome: ProjectOpenOutcome) => {
    onOpenExistingOutcomeRef.current?.(outcome);
  }, []);
  const entry = useProjectEntry(
    dependencies.project.folderPicker,
    workspaceDeps.adapters.lifecycle,
    workspaceDeps.adapters.createProject,
    workspaceDeps.adapters.project,
    scopeUsage.recordDialogDecision,
    handleProjectCreated,
    handleOpenOutcome,
  );
  useProjectEntryReceiver(
    workspaceDeps.adapters.project,
    workspaceDeps.adapters.lifecycle,
    documents ? folderPath : null,
  );
  const showDocuments = useCallback(() => {
    chrome.navigator.selectMode('documents');
  }, [chrome.navigator]);
  const activeFolderRef = useRef(activeFolder);
  activeFolderRef.current = activeFolder;
  const installedModuleDirs = useMemo(() => {
    if (!activeFolder || !listing) return undefined;
    const dirs = new Set<string>();
    for (const folderEntry of listing.folders) {
      if (!folderEntry.path.includes('/')) dirs.add(folderEntry.path.toLowerCase());
    }
    return dirs;
  }, [activeFolder, listing]);
  const handleAddTemplate = useCallback(
    async (mod: { readonly id: string }, signal: AbortSignal) => {
      const targetFolderPath = activeFolderRef.current?.path;
      if (!targetFolderPath) return;
      const added = await workspaceDeps.adapters.createProject.addModule(
        targetFolderPath,
        mod.id,
        signal,
      );
      if (signal.aborted || activeFolderRef.current?.path !== targetFolderPath) return;
      refreshFolder(queryClient, targetFolderPath, {
        documents: added.updatedFiles.map((filePath) => ({
          folderPath: targetFolderPath,
          path: filePath,
        })),
        listing: true,
        scheduledTasks: true,
        search: true,
        status: true,
      });
      void refreshPromptShortcuts(queryClient, targetFolderPath);
      if (added.dashboard) {
        showDocuments();
        sources.open({ folderPath: targetFolderPath, path: added.dashboard }, { keep: true });
      } else {
        workspace?.revealPath(added.dir);
      }
    },
    [queryClient, showDocuments, sources, workspace, workspaceDeps.adapters.createProject],
  );
  const handleBeforeBrowseTemplates = useCallback(() => {
    const targetFolderPath = activeFolderRef.current?.path;
    if (targetFolderPath) void refreshFolderListing(queryClient, targetFolderPath);
  }, [queryClient]);
  const templates = useTemplatesShop(
    dependencies.templates,
    (mod) => entry.createWithModules([mod.id], mod.name),
    entry.isPending,
    activeFolder?.path ?? null,
    {
      addedDirs: installedModuleDirs,
      onAddToProject: handleAddTemplate,
      onBeforeBrowse: handleBeforeBrowseTemplates,
      onOpenExternal: (href) => void dependencies.documents.openExternal(href),
    },
  );
  allTemplateModules.current = templates.allModules;
  const featuredTemplate = templates.welcomeCard;
  const onboarding = useOnboardingExperience({
    entry,
    focusOptions: templates.focusOptions,
    templates: templates.modules,
    isRestoringSession: session.status.kind === 'restoring',
    onCloseSettings: chrome.settings.close,
    onProjectCreated: handleProjectCreated,
    project: project ?? null,
  });
  onOpenExistingOutcomeRef.current = onboarding.onOpenExistingOutcome;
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
  const agentProp = useMemo(() => ({ runtime }), [runtime]);
  const newDraft = () => openFilesPanel(() => workspace?.requestCreate('draft'));
  const revealFolder = (treeFolder: string) =>
    openFilesPanel(() => workspace?.revealPath(treeFolder));
  const newInteractiveNote = () =>
    openFilesPanel(() => workspace?.requestCreate('interactive-note'));

  return (
    <>
      <VoiceReleaseBarrier
        runtime={runtime}
        subscribe={docs.adapters.windowLifecycle.onPrepareContextRelease}
        visible={Boolean(folderPath) && (chrome.navigator.mode === 'chats' || chatPaneOpen)}
      />
      <WorkspaceLayout
        dialogs={
          <>
            {templates.surfaces}
            {onboarding.modalSurface}
            <CreateProjectDialog
              onClose={entry.createDialog.close}
              open={entry.createDialog.open}
              request={entry.createDialog.request}
            />
            <FolderScopeDialog
              dialog={entry.folderWarningDialog}
              homeDirectory={project?.homeDirectory ?? ''}
            />
            <LargeQueuePreparationDialog
              onContinue={() => {
                if (folderPath) void preparation.continuePreparation(folderPath);
              }}
              onSkip={() => {
                if (folderPath) void preparation.deferPreparation(folderPath);
              }}
              open={activePause?.reason === 'large_queue'}
              pending={preparation.policyPending}
              remainingCount={activePause?.remainingCount ?? 0}
            />
            <WorkspaceDialogs
              documents={documents}
              onOpenSetupGuide={onboarding.openSetupGuide}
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
            agent={agentProp}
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
            onShowDocuments={showDocuments}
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
            onBrowseTemplates={templates.browse}
            onChooseAnotherFolder={scopeUsage.chooseAnotherFolder}
            onContinuePreparation={
              folderPath ? () => void preparation.continuePreparation(folderPath) : undefined
            }
            onReprocess={refresh.reprocess}
            onSlowLoadingNotice={scopeUsage.recordSlowLoadingNotice}
            preparationPending={preparation.policyPending}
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
            welcomeUpdate={session.status.kind === 'restoring' ? undefined : notices.titlebarUpdate}
          />
        }
        welcome={
          <ProjectWelcome
            {...dependencies.project}
            templates={templates.band}
            entry={entry}
            featuredTemplate={featuredTemplate}
            isRestoringSession={session.status.kind === 'restoring'}
            onOpenFeaturedTemplate={
              featuredTemplate
                ? () => entry.createWithModules([featuredTemplate.id], featuredTemplate.name)
                : undefined
            }
            revealLabel={dependencies.workspace.revealLabel}
          />
        }
      />
    </>
  );
}
