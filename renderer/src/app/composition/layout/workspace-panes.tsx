/**
 * The Agent beside the open document.
 *
 * Both panes are bound to their ports here — the Agent to its catalog and
 * scope outline, the document to every viewer transport and to preparation —
 * so the split row itself only owns the seam between them.
 */

import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import type {
  SettingsCommand,
  SidebarMode,
} from '@/app/composition/commands/use-workspace-commands';
import { useDependencies } from '@/app/composition/dependency-context';
import { refreshFolder } from '@/app/composition/folder/refresh-folder';
import type { DocumentSources } from '@/app/composition/folder/use-document-sources';
import { useExternalFiles } from '@/app/composition/folder/use-external-files';
import {
  AgentWorkspace,
  useReferencedPassages,
  type AgentWorkspaceRuntime,
} from '@/features/agent/public';
import {
  DocumentDropZone,
  DocumentWorkspace,
  NewTabPage,
  type DocumentSelection,
  type DocumentTabsRuntime,
  type HtmlVideoExport,
  type NewTab,
} from '@/features/documents/public';
import { type FolderIndexStatus } from '@/features/preparation/public';
import {
  LocalComponentRecovery,
  AppearanceMenu,
  useAccountView,
  useAgentCreditOffer,
} from '@/features/settings/public';
import type { WorkspaceRuntime, WorkspaceSessionController } from '@/features/workspace/public';
import { isExternalSource } from '@/shared/domain/external-source';
import type { PassageLocation } from '@/shared/domain/passage';
import type { SourceReference } from '@/shared/domain/source-reference';

import { AgentDocumentWorkspace } from './agent-document-workspace';

export interface WorkspacePanesProps {
  chatPaneOpen: boolean;
  agent: { runtime: AgentWorkspaceRuntime };
  documents: DocumentTabsRuntime | null;
  /** The sidebar mode. In Chats the Agent has the whole card and no name
   *  row of its own; in Documents it docks beside the open document. */
  mode: SidebarMode;
  /** The strip's New tab; its page covers the document slot while it is
   *  selected. */
  newTab: NewTab;
  /** Binds a document selection to the chat beside it. */
  onAskAgent(selection: DocumentSelection): void;
  /** What the New tab's page starts: a draft beside the tree's selection. */
  onCreateDraft(): void;
  onCreateInteractiveNote(): void;
  onPrepare(source: SourceReference): void;
  onReprocess(source: SourceReference): void;
  /** Opens what an Agent turn changed in one file as a review inside it. */
  onReviewTurnChange(request: { source: SourceReference; turnId: string }): void;
  /** Shows a project-relative folder in Files, from the document's breadcrumb. */
  onRevealFolder(folder: string): void;
  onShowDocuments(): void;
  session: WorkspaceSessionController;
  settings: SettingsCommand;
  sources: DocumentSources;
  status: FolderIndexStatus | null;
  workspace: WorkspaceRuntime | null;
}

export function WorkspacePanes({
  agent,
  chatPaneOpen,
  documents,
  mode,
  newTab,
  onAskAgent,
  onCreateDraft,
  onCreateInteractiveNote,
  onPrepare,
  onReprocess,
  onRevealFolder,
  onReviewTurnChange,
  onShowDocuments,
  session,
  settings,
  sources,
  status,
  workspace,
}: WorkspacePanesProps) {
  const referencedPassages = useReferencedPassages(agent.runtime);
  const queryClient = useQueryClient();
  const dependencies = useDependencies();
  // Files dropped on Documents open in place; Files copies into the project;
  // Chat (including its composer) attaches dropped files as context.
  const externalFiles = useExternalFiles({
    documents,
    externalFiles: dependencies.documents.adapters.externalFiles,
    workspace,
  });
  const account = useAccountView();
  const creditOffer = useAgentCreditOffer(dependencies.settings.agentRuntimeApi);
  // The transcript memoizes each message on these callbacks, so they change
  // only with what they close over, never with a streamed reply.
  const { locatePassage, open: openSource } = sources;
  const documentPorts = dependencies.documents;
  const loadSourceImage = useCallback(
    async (source: SourceReference, signal: AbortSignal) => {
      if (
        !workspace ||
        (!isExternalSource(source) && source.folderPath !== workspace.scope.folder.path)
      ) {
        throw new Error('The image belongs to a different project.');
      }
      const scopeSignal = AbortSignal.any([signal, workspace.signal]);
      const asset = await documentPorts.adapters.asset.load(source, scopeSignal);
      scopeSignal.throwIfAborted();
      return asset.url;
    },
    [documentPorts, workspace],
  );
  const openExternal = useCallback(
    (href: string) => void documentPorts.openExternal(href),
    [documentPorts],
  );
  const openAgentSource = useCallback(
    (
      source: SourceReference,
      phrase: string | null,
      quoteFormat?: 'markdown',
      location?: PassageLocation,
    ) => {
      if (phrase) void locatePassage(source, phrase, quoteFormat, location);
      else openSource(source);
      onShowDocuments();
    },
    [locatePassage, onShowDocuments, openSource],
  );
  const reviewTurnChange = useCallback(
    (request: { source: SourceReference; turnId: string }) => {
      onReviewTurnChange(request);
      onShowDocuments();
    },
    [onReviewTurnChange, onShowDocuments],
  );
  const uploadPort = dependencies.workspace.adapters.upload;
  const saveHtmlExport = useCallback(
    async (source: SourceReference, file: HtmlVideoExport): Promise<string | null> => {
      if (
        !workspace ||
        isExternalSource(source) ||
        source.folderPath !== workspace.scope.folder.path
      ) {
        return null;
      }
      const captured = workspace.capture();
      const slash = source.path.lastIndexOf('/');
      const docDir = slash > 0 ? source.path.slice(0, slash) : '';
      const targetDir = file.subdir ? (docDir ? `${docDir}/${file.subdir}` : file.subdir) : docDir;
      const result = await uploadPort.upload(
        source.folderPath,
        [{ blob: new Blob([file.data], { type: file.mimeType }), name: file.filename }],
        workspace.signal,
        targetDir,
      );
      const savedPath = result.paths[0] ?? null;
      if (!savedPath) {
        throw new Error('Could not save the video.');
      }
      workspace.accept(captured, () => {
        refreshFolder(queryClient, source.folderPath, { listing: true, status: false });
        workspace.revealPath(savedPath);
      });
      return savedPath;
    },
    [queryClient, uploadPort, workspace],
  );
  return (
    <AgentDocumentWorkspace
      chatPaneOpen={chatPaneOpen}
      documentsShown={mode === 'documents'}
      newTabOpen={newTab.open}
      agent={
        <AgentWorkspace
          catalog={dependencies.agent.catalog}
          accountSignedIn={account.account?.signedIn ?? false}
          creditOffer={creditOffer}
          header={mode === 'documents'}
          shortcuts={
            workspace && dependencies.agent.shortcuts && (mode !== 'documents' || chatPaneOpen)
              ? {
                  port: dependencies.agent.shortcuts,
                  folder: workspace.scope.folder.path,
                  generation: workspace.scope.generation,
                }
              : undefined
          }
          scheduledTasks={dependencies.agent.scheduledTasks}
          onOpenAgentSettings={() => settings.openSettings('agents')}
          onOpenAppSettings={() => settings.openSettings('general')}
          onOpenMcpSettings={() => settings.openSettings('mcp')}
          onOpenExternal={openExternal}
          signInBrowser={dependencies.signInBrowser}
          loadSourceImage={loadSourceImage}
          onOpenSource={openAgentSource}
          onReprocess={onReprocess}
          onReviewTurnChange={reviewTurnChange}
          // The bundled runtime's only gate is the account, so the picker's
          // row starts the same browser sign-in the sidebar's footer row does.
          onSignIn={(signal) =>
            signal ? account.signInAndWait(signal, 'agent') : account.signIn('agent')
          }
          runtime={agent.runtime}
          settingsOpen={settings.open}
        />
      }
      onPaneWidthChange={session.runtime.setAgentPaneWidth}
      paneWidth={session.shell.agentPaneWidth}
      runtime={documents}
      document={
        documents ? (
          <DocumentDropZone notice={externalFiles.notice} onDropFiles={externalFiles.dropFiles}>
            {/* The New tab's page lies over the document rather than replacing
                  it, so the editors underneath keep their state for its close.
                  `isolate` keeps the document's own layers, such as a table row's
                  z-index, beneath the page instead of drawing through it. */}
            <div className="relative h-full">
              <div aria-hidden={newTab.open} className="isolate h-full" inert={newTab.open}>
                <DocumentWorkspace
                  active={mode === 'documents' && !newTab.open}
                  assetApi={dependencies.documents.adapters.asset}
                  docxPreviewApi={dependencies.documents.adapters.docxPreview}
                  exportApi={dependencies.documents.adapters.export}
                  genericPreviewApi={dependencies.documents.adapters.genericPreview}
                  mediaTranscriptApi={dependencies.documents.adapters.mediaTranscript}
                  pptxPreviewApi={dependencies.documents.adapters.pptxPreview}
                  recordUsage={dependencies.recordUsage}
                  onInputActivity={dependencies.onInputActivity}
                  onAskAgent={onAskAgent}
                  referencedPassages={referencedPassages}
                  onNavigate={sources.navigate}
                  onOpenExternal={dependencies.documents.openExternal}
                  onSaveHtmlExport={saveHtmlExport}
                  onOpenPrepared={(source) => {
                    if (!isExternalSource(source)) onPrepare(source);
                  }}
                  onReveal={(source, signal) =>
                    isExternalSource(source)
                      ? dependencies.documents.adapters.externalFiles.reveal(source, signal)
                      : dependencies.workspace.adapters.files.reveal(
                          source.folderPath,
                          source.path,
                          signal,
                        )
                  }
                  // Internal PDF/DOCX text extraction stays silent above the
                  // document body; only local component download recovery renders here.
                  renderPreparation={(source, format) =>
                    !isExternalSource(source) &&
                    format === 'pdf' &&
                    status?.folderPath === source.folderPath &&
                    status.pendingConversions.includes(source.path) ? (
                      <LocalComponentRecovery port={dependencies.settings.localComponentApi} />
                    ) : null
                  }
                  renderReadingControl={() => (
                    <AppearanceMenu appearanceApi={dependencies.settings.appearanceApi} />
                  )}
                  folderReveal={
                    workspace
                      ? { folderPath: workspace.scope.folder.path, reveal: onRevealFolder }
                      : undefined
                  }
                  revealLabel={dependencies.workspace.revealLabel}
                  runtime={documents}
                  sourceApi={dependencies.documents.adapters.source}
                  tableApi={dependencies.documents.adapters.table}
                />
              </div>
              {newTab.open && (
                <NewTabPage
                  className="absolute inset-0"
                  onClose={newTab.close}
                  onCreateDraft={onCreateDraft}
                  onCreateInteractiveNote={onCreateInteractiveNote}
                />
              )}
            </div>
          </DocumentDropZone>
        ) : null
      }
    />
  );
}
