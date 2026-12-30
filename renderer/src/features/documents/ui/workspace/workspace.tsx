/** Compose retained document sessions, navigation feedback, and the active viewer. */
import { useState, type ReactNode } from 'react';
import { useStore } from 'zustand';

import type { DocumentUsageEvent } from '@/features/documents/application/document-runtime-contract';
import { SEARCH_NOTICES } from '@/features/documents/application/navigation-runtime';
import type {
  DelimitedTablePort,
  DocumentAssetPort,
  DocumentExportPort,
  DocumentSourcePort,
  DocxPreviewPort,
  GenericFilePreviewPort,
  MediaTranscriptPort,
  PptxPreviewPort,
  SubscribeDocumentInput,
} from '@/features/documents/application/ports';
import type { DocumentTabsRuntime } from '@/features/documents/application/tabs-runtime';
import { sourceName } from '@/features/documents/domain/document';
import {
  documentTextFormat,
  documentViewerFormat,
} from '@/features/documents/domain/document-format';
import { retainDocumentTabIds } from '@/features/documents/domain/retained-tabs';
import type { DocumentSelection } from '@/features/documents/domain/selection';
import { useDocumentTabs } from '@/features/documents/hooks/use-document-tabs';
import { DocumentHeaderSlotProvider } from '@/features/documents/ui/header-slot';
import { DocumentSource } from '@/features/documents/ui/source/document';
import { documentViewerEntry } from '@/features/documents/ui/source/registry';
import type {
  DocumentNavigationTarget,
  DocumentViewerRegistry,
  HtmlVideoExport,
  PreparationSlotFormat,
  PreparedOnOpenFormat,
} from '@/features/documents/ui/source/viewer';
import type { SourceReference } from '@/shared/domain/source-reference';
import { FloatingNotice, FloatingNotices, NoticeStrip } from '@/shared/ui/notice';

import { DocumentBreadcrumb } from './breadcrumb';
import { DiscardDraftDialog } from './discard-draft-dialog';
import { DocumentFind } from './find';
import { DocumentReadingSurface } from './reading-surface';

const ignoreNavigation = () => undefined;
const rejectExternalNavigation = async () => false;
const fallbackPptxPreviewApi: PptxPreviewPort = {
  load: async (source) => ({
    kind: 'invalid-pptx',
    name: source.path,
    message: 'Presentation preview is unavailable.',
  }),
  mediaUrl: () => '',
};

const fallbackMediaTranscriptApi: MediaTranscriptPort = {
  load: async () => ({ status: 'unsupported' }),
  start: async () => ({ status: 'unsupported' }),
  cancel: async () => undefined,
  downloadModel: async () => ({
    phase: 'unsupported',
    downloadedBytes: 0,
    totalBytes: 0,
    error: null,
  }),
  saveAsMarkdown: async () => {
    throw new Error('Saving transcript as Markdown is unavailable.');
  },
};

export interface DocumentWorkspaceProps {
  /** False while Chat mode or the New tab page covers the retained documents. */
  active?: boolean;
  /** Suppress the cross-project read-only banner when the entire workspace is read-only. */
  hideReadOnlyBanner?: boolean | undefined;
  recordUsage?: ((event: DocumentUsageEvent) => void) | undefined;
  onInputActivity?: SubscribeDocumentInput | undefined;
  assetApi: DocumentAssetPort;
  docxPreviewApi: DocxPreviewPort;
  exportApi?: DocumentExportPort | undefined;
  genericPreviewApi: GenericFilePreviewPort;
  mediaTranscriptApi?: MediaTranscriptPort | undefined;
  pptxPreviewApi?: PptxPreviewPort | undefined;
  /** Binds a selected Markdown passage to the Agent beside the document. */
  onAskAgent?: ((selection: DocumentSelection) => void) | undefined;
  referencedPassages?: readonly DocumentSelection[] | undefined;
  onNavigate?: ((target: DocumentNavigationTarget) => void) | undefined;
  onOpenExternal?: ((href: string) => Promise<boolean>) | undefined;
  onSaveHtmlExport?:
    | ((source: SourceReference, file: HtmlVideoExport) => Promise<string | null>)
    | undefined;
  /** Fired once when a DOCX or media document mounts so preparation can be
   *  queued at interactive priority. Fire-and-forget. */
  onOpenPrepared?: ((source: SourceReference, format: PreparedOnOpenFormat) => void) | undefined;
  onReveal(source: SourceReference, signal: AbortSignal): Promise<void>;
  /** The Files tree's project and how to show one of its folders there, for
   *  the breadcrumb's folder buttons. Only a document from that project gets
   *  them: another project's folder path would select a namesake in this
   *  tree. Absent, the breadcrumb only reads. */
  folderReveal?: { folderPath: string; reveal(folder: string): void } | undefined;
  /** Composes a preparation status row above PDF, image, and DOCX viewers. */
  renderPreparation?:
    | ((source: SourceReference, format: PreparationSlotFormat) => ReactNode)
    | undefined;
  renderReadingControl?: (() => ReactNode) | undefined;
  revealLabel: string;
  runtime: DocumentTabsRuntime;
  sourceApi: DocumentSourcePort;
  tableApi: DelimitedTablePort;
  /** Overridable so a test can register a viewer of its own. */
  viewers?: DocumentViewerRegistry | undefined;
}

export function DocumentWorkspace({
  active = true,
  hideReadOnlyBanner = false,
  assetApi,
  docxPreviewApi,
  exportApi,
  genericPreviewApi,
  mediaTranscriptApi,
  pptxPreviewApi,
  onAskAgent,
  referencedPassages,
  onNavigate = ignoreNavigation,
  onOpenExternal = rejectExternalNavigation,
  onSaveHtmlExport,
  onOpenPrepared,
  onReveal,
  folderReveal,
  renderPreparation,
  renderReadingControl,
  revealLabel,
  recordUsage,
  onInputActivity,
  runtime,
  sourceApi,
  tableApi,
  viewers,
}: DocumentWorkspaceProps) {
  const searchNotice = useStore(runtime.navigation.store, (state) => state.searchNotice);
  const searchPurpose = useStore(runtime.navigation.store, (state) => state.searchPurpose);
  const openFailure = useStore(runtime.store, (state) => state.openFailure);
  const closeDecision = useStore(runtime.store, (state) => state.closeDecision);
  const { activeTab, activeTabId, tabs } = useDocumentTabs(runtime);
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null);
  const [retention, setRetention] = useState<{ ids: string[]; runtime: DocumentTabsRuntime }>(
    () => ({
      ids: [],
      runtime,
    }),
  );
  const retainedIds = retainDocumentTabIds(
    retention.runtime === runtime ? retention.ids : [],
    tabs,
    activeTabId,
  );
  if (
    retention.runtime !== runtime ||
    retention.ids.length !== retainedIds.length ||
    retention.ids.some((id, index) => id !== retainedIds[index])
  ) {
    setRetention({ ids: retainedIds, runtime });
  }
  if (tabs.length === 0 && !openFailure) return null;
  const activeIsRetained = activeTab ? retainedIds.includes(activeTab.id) : false;
  // A format that never claims a find controller shows no find bar at all.
  const activeFindable = activeTab
    ? documentViewerEntry(documentViewerFormat(activeTab.source.path), viewers).find
    : false;

  const renderDocument = (tabId: string, hidden: boolean) => {
    const tab = tabs.find((candidate) => candidate.id === tabId);
    const document = runtime.getDocument(tabId);
    if (!tab || !document) return null;
    return (
      // A retained tab skips rendering but keeps its layout, at the visible
      // pane's size, so returning to a long document does not lay it out again
      // from nothing the way `display: none` did.
      <div
        aria-hidden={hidden || undefined}
        aria-label={`${sourceName(tab.source)} document`}
        className={
          hidden
            ? 'pointer-events-none absolute inset-0 flex flex-col [content-visibility:hidden]'
            : 'flex min-h-0 flex-1 flex-col'
        }
        inert={hidden}
        key={tab.id}
        role="region"
      >
        <DocumentHeaderSlotProvider
          container={headerActions}
          hideReadOnlyBanner={hideReadOnlyBanner}
          isFront={!hidden}
        >
          <DocumentReadingSurface
            onInputActivity={onInputActivity}
            runtime={document}
            history={runtime.history}
            active={active && !hidden}
            onRead={() =>
              recordUsage?.({
                event: 'document_engaged',
                activity: 'read',
                format: documentViewerFormat(tab.source.path),
              })
            }
          >
            <DocumentSource
              active={active && !hidden}
              assetApi={assetApi}
              docxPreviewApi={docxPreviewApi}
              exportApi={exportApi}
              genericPreviewApi={genericPreviewApi}
              mediaTranscriptApi={mediaTranscriptApi ?? fallbackMediaTranscriptApi}
              pptxPreviewApi={pptxPreviewApi ?? fallbackPptxPreviewApi}
              navigation={runtime.navigation}
              onAskAgent={onAskAgent}
              referencedPassages={referencedPassages}
              onNavigate={onNavigate}
              onOpenExternal={onOpenExternal}
              onSaveHtmlExport={onSaveHtmlExport}
              onOpenPrepared={onOpenPrepared}
              onReveal={onReveal}
              renderPreparation={renderPreparation}
              renderReadingControl={renderReadingControl}
              revealLabel={revealLabel}
              runtime={document}
              sourceApi={sourceApi}
              tableApi={tableApi}
              viewers={viewers}
            />
          </DocumentReadingSurface>
        </DocumentHeaderSlotProvider>
      </div>
    );
  };

  return (
    <section
      aria-label="Document workspace"
      className="relative flex h-full min-h-0 flex-col bg-surface-2"
    >
      <DiscardDraftDialog
        onCancel={runtime.dismissCloseDecision}
        onConfirm={() => void runtime.closeWithoutSaving()}
        source={closeDecision?.source ?? null}
      />
      {/* Nothing opened to carry it, so it floats over the pane. */}
      {openFailure && (
        <FloatingNotices>
          <FloatingNotice
            actions={[{ label: 'Retry', onAct: () => void runtime.retryOpen() }]}
            onDismiss={runtime.dismissOpenFailure}
            role="alert"
          >
            Could not open {openFailure.source.path}. {openFailure.message}
          </FloatingNotice>
        </FloatingNotices>
      )}
      {activeTab && (
        // Matches the Chat pane's 40px header across the seam: location trail on
        // the left, the active viewer's controls on the right in the titlebar
        // toggle's column.
        <div className="relative flex h-10 shrink-0 items-center gap-3 bg-surface-2 pr-[5px] pl-4">
          <DocumentBreadcrumb
            className="min-w-0 flex-1"
            onRevealFolder={
              // The same scope rule as the tree following the document in front.
              folderReveal?.folderPath === activeTab.source.folderPath
                ? folderReveal.reveal
                : undefined
            }
            source={activeTab.source}
          />
          <div className="flex shrink-0 items-center gap-1.5" ref={setHeaderActions} />
        </div>
      )}
      {searchNotice && (
        <NoticeStrip onDismiss={runtime.navigation.dismissSearchNotice} role="status">
          {activeFindable ? searchNotice : SEARCH_NOTICES[searchPurpose].unavailable}
        </NoticeStrip>
      )}
      {retainedIds.map((tabId) => renderDocument(tabId, tabId !== activeTabId))}
      {activeTab &&
        documentTextFormat(activeTab.source.path) !== 'md' &&
        !activeIsRetained &&
        renderDocument(activeTab.id, false)}
      {activeFindable && <DocumentFind runtime={runtime.navigation} />}
    </section>
  );
}
