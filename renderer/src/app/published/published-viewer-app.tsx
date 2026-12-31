/**
 * Read-only StashBase Web Edition for published project snapshots.
 *
 * Reuses the desktop app's own DocumentWorkspace, DocumentTabs, AppearanceMenu,
 * SidebarProvider, and AgentDocumentWorkspace split panes over a read-only
 * manifest + raw-blob adapter, paired with a visitor sign-in gated Chat pane.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { AgentDocumentWorkspace } from '@/app/composition/layout/agent-document-workspace';
import { Button } from '@/components/ui/button';
import { SidebarInset, SidebarProvider, SidebarTrigger, useSidebar } from '@/components/ui/sidebar';
import { Tooltip } from '@/components/ui/tooltip';
import {
  createDocumentQueryScope,
  createDocumentTabsRuntime,
  createPublishedDocumentAdapters,
  DocumentHistoryButtons,
  DocumentTabs,
  DocumentWorkspace,
  fetchPublishedWithRetry,
  prepareDocument,
  useActiveDocumentSource,
  type DocumentNavigationTarget,
  type DocumentSelection,
  type DocumentTabsRuntime,
  type PublishedManifestFile,
} from '@/features/documents/public';
import type { SearchNavigationIntent } from '@/features/retrieval/public';
import { AppearanceMenu } from '@/features/settings/public';
import { AGENT_PANE_WIDTH } from '@/features/workspace/public';
import { useIcon } from '@/lib/icon-context';
import { SizeProvider } from '@/lib/size-context';
import { AGENT_ICONS } from '@/shared/brand/agent-icons';
import { formatPassageLocationBadge } from '@/shared/domain/passage';
import type { SourceReference } from '@/shared/domain/source-reference';
import { useScopedRuntime } from '@/shared/runtime/use-scoped-runtime';

import '@/app/shell.css';

import { createPublishedAppearanceAdapter } from './published-appearance';
import { PublishedChatPane } from './published-chat-pane';
import { PublishedSidebar } from './published-sidebar';
import { downloadPublishedZipInBrowser } from './published-zip';
import {
  PUBLISHED_FOLDER_SCOPE,
  PUBLISHED_READONLY_ACTIVE_SCOPE,
  type PublishedManifest,
} from './types';

const STASHBASE_HOME_URL = 'https://stashbase.ai';
const StashBaseIcon = AGENT_ICONS.stashbase;

function isHiddenPath(filePath: string): boolean {
  return filePath.split('/').some((part) => part.startsWith('.'));
}

function pickDefaultFile(files: readonly PublishedManifestFile[]): PublishedManifestFile | null {
  const visible = files.filter((file) => !isHiddenPath(file.path));
  if (visible.length === 0) return null;
  const byLower = new Map(visible.map((file) => [file.path.toLowerCase(), file]));
  for (const name of ['index.html', 'index.htm', 'readme.md', 'index.md']) {
    const match = byLower.get(name);
    if (match) return match;
  }
  const mdFiles = visible
    .filter((file) => /\.(md|markdown)$/iu.test(file.path))
    .toSorted((a, b) => {
      const depthDiff = a.path.split('/').length - b.path.split('/').length;
      return depthDiff !== 0
        ? depthDiff
        : a.path.localeCompare(b.path, undefined, { numeric: true });
    });
  return mdFiles[0] ?? visible[0] ?? null;
}

function sourceFor(filePath: string): SourceReference {
  return { folderPath: PUBLISHED_FOLDER_SCOPE, path: filePath };
}

interface PublishedTitlebarProps {
  chatPaneOpen: boolean;
  downloadingZip: boolean;
  documents: DocumentTabsRuntime;
  onDownloadZip(): void;
  onToggleChatPane(): void;
}

function PublishedTitlebar({
  chatPaneOpen,
  downloadingZip,
  documents,
  onDownloadZip,
  onToggleChatPane,
}: PublishedTitlebarProps) {
  const PanelRight = useIcon('panel-right');
  const { isMobile, open } = useSidebar();
  const showsTrigger = isMobile || !open;
  const chatPaneLabel = chatPaneOpen ? 'Hide chat panel' : 'Show chat panel';

  return (
    <header className="relative flex h-11 shrink-0 items-center border-b border-border px-2">
      <div className="flex items-center">
        {showsTrigger && (
          <SizeProvider size="compact">
            <SidebarTrigger aria-label="Show files sidebar" />
            <DocumentHistoryButtons runtime={documents} />
          </SizeProvider>
        )}
      </div>

      <div className="relative flex min-w-0 flex-1 pr-2">
        <div className="isolate flex min-w-0 flex-1">
          <DocumentTabs className="max-w-full" runtime={documents} />
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Tooltip content="Download project (.zip)" side="bottom">
          <Button
            aria-label="Download project (.zip)"
            disabled={downloadingZip}
            loading={downloadingZip}
            size="icon-compact"
            variant="ghost"
            onClick={onDownloadZip}
          >
            <Download aria-hidden="true" />
          </Button>
        </Tooltip>
        <Tooltip
          content="StashBase for Desktop — Where your agent can search and work with your files."
          side="bottom"
        >
          <Button
            leadingIcon={StashBaseIcon}
            size="compact"
            variant="tertiary"
            onClick={() => {
              window.open(STASHBASE_HOME_URL, '_blank', 'noopener,noreferrer');
            }}
          >
            Download App
          </Button>
        </Tooltip>
        <Tooltip content={chatPaneLabel} side="bottom">
          <Button
            aria-expanded={chatPaneOpen}
            aria-label={chatPaneLabel}
            size="icon-compact"
            variant="ghost"
            onClick={onToggleChatPane}
          >
            <PanelRight aria-hidden="true" />
          </Button>
        </Tooltip>
      </div>
    </header>
  );
}

function PublishedWorkspaceLoaded({
  baseUrl,
  manifest,
}: {
  baseUrl: string;
  manifest: PublishedManifest;
}) {
  const queryClient = useQueryClient();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(248);
  const [chatPaneOpen, setChatPaneOpen] = useState(true);
  const [chatPaneWidth, setChatPaneWidth] = useState<number>(AGENT_PANE_WIDTH.default);
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [pendingQuestion, setPendingQuestion] = useState<{ id: number; text: string } | null>(null);
  const nextQuestionId = useRef(1);
  const nextTabId = useRef(1);

  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const releaseKey = manifest.updatedAt ?? `r${manifest.number ?? 1}`;
  const zipUrl = `${normalizedBase}/__download.zip`;
  const fileSet = useMemo(() => new Set(manifest.files.map((file) => file.path)), [manifest.files]);
  const appearanceApi = useMemo(() => createPublishedAppearanceAdapter(), []);
  const adapters = useMemo(
    () => createPublishedDocumentAdapters(normalizedBase, manifest.files, releaseKey),
    [manifest.files, normalizedBase, releaseKey],
  );

  const documents = useScopedRuntime(
    `${normalizedBase}\u0000${releaseKey}`,
    () =>
      createDocumentTabsRuntime({
        api: adapters.source,
        prepare: (scope) => prepareDocument(queryClient, adapters, scope),
        createId: () => `pub-doc-${nextTabId.current++}`,
        createQueries: (source) => createDocumentQueryScope(queryClient, source),
        // Intentionally differs from PUBLISHED_FOLDER_SCOPE so every file opens read-only.
        folderPath: PUBLISHED_READONLY_ACTIVE_SCOPE,
        generation: 1,
      }),
    (runtime) => runtime.dispose(),
  );

  // Open ?file=... or default landing file once the scoped runtime is live.
  useEffect(() => {
    if (!documents) return;
    const params = new URLSearchParams(window.location.search);
    const requested = params.get('file')?.normalize('NFC') ?? null;
    const initial =
      requested && fileSet.has(requested)
        ? (manifest.files.find((file) => file.path === requested) ?? null)
        : pickDefaultFile(manifest.files);
    if (initial) {
      void documents.open(sourceFor(initial.path), { preview: false });
    }
  }, [documents, fileSet, manifest.files]);

  const activeSource = useActiveDocumentSource(documents);
  const activePath = activeSource?.path ?? null;

  // Keep ?file=... synced to the active tab for shareable deep links.
  useEffect(() => {
    if (!documents) return;
    const url = new URL(window.location.href);
    if (activePath) url.searchParams.set('file', activePath);
    else url.searchParams.delete('file');
    window.history.replaceState(null, '', url.toString());
    document.title = activePath
      ? `${activePath.split('/').pop() ?? activePath} · ${manifest.title}`
      : `${manifest.title} · StashBase`;
  }, [activePath, documents, manifest.title]);

  const openFile = useCallback(
    (filePath: string, pin = false) => {
      if (!documents || !fileSet.has(filePath)) return;
      void documents.open(sourceFor(filePath), { preview: !pin });
    },
    [documents, fileSet],
  );

  const handleNavigate = useCallback(
    (target: DocumentNavigationTarget) => {
      if (!documents) return;
      const normalized = target.source.path.replace(/^\/+/, '').normalize('NFC');
      if (!fileSet.has(normalized)) return;
      void documents.open(sourceFor(normalized), {
        ...(target.anchor ? { anchor: target.anchor } : {}),
        ...(target.phrase ? { phrase: target.phrase } : {}),
        preview: false,
      });
    },
    [documents, fileSet],
  );

  const handleNavigateSearch = useCallback(
    async (intent: SearchNavigationIntent) => {
      if (!documents) return false;
      const targetPath = intent.source.path.replace(/^\/+/, '').normalize('NFC');
      if (!fileSet.has(targetPath)) return false;
      const phrase = intent.type === 'open-search-source' ? intent.target.query : undefined;
      await documents.open(sourceFor(targetPath), {
        ...(phrase ? { phrase } : {}),
        preview: false,
      });
      return true;
    },
    [documents, fileSet],
  );

  const handleOpenExternal = useCallback(async (href: string) => {
    window.open(href, '_blank', 'noopener,noreferrer');
    return true;
  }, []);

  const handleAskSelection = useCallback((selection: DocumentSelection) => {
    const quote = selection.markdown.trim();
    if (!quote) return;
    const badge = formatPassageLocationBadge(selection.location);
    const where = badge ? `${selection.source.path} (${badge})` : selection.source.path;
    setChatPaneOpen(true);
    setPendingQuestion({
      id: nextQuestionId.current++,
      text: `Explain this passage from ${where}:\n\n> ${quote.slice(0, 400)}`,
    });
  }, []);

  const noopReveal = useCallback(async () => undefined, []);
  const renderReadingControl = useCallback(
    () => <AppearanceMenu appearanceApi={appearanceApi} />,
    [appearanceApi],
  );

  const handleDownloadZip = useCallback(() => {
    if (manifest.mode === 'local-mock') {
      const link = document.createElement('a');
      link.href = zipUrl;
      link.download = '';
      link.click();
      return;
    }
    if (downloadingZip) return;
    setDownloadingZip(true);
    void downloadPublishedZipInBrowser(normalizedBase, manifest.title, manifest.files, {
      readBytes: adapters.readBytes,
    })
      .catch(() => {
        window.alert('Download incomplete. Reload the page and try again.');
      })
      .finally(() => setDownloadingZip(false));
  }, [
    adapters.readBytes,
    downloadingZip,
    manifest.files,
    manifest.mode,
    manifest.title,
    normalizedBase,
    zipUrl,
  ]);

  if (!documents) return null;

  return (
    <SidebarProvider
      className="workspace-shell h-svh min-h-0 overflow-hidden bg-surface-1"
      open={sidebarOpen}
      persist={false}
      width={`${sidebarWidth}px`}
      onOpenChange={setSidebarOpen}
      onWidthChange={(width) => {
        const parsed = Number.parseFloat(width);
        if (Number.isFinite(parsed)) setSidebarWidth(parsed);
      }}
    >
      <PublishedSidebar
        activePath={activePath}
        baseUrl={normalizedBase}
        documents={documents}
        files={manifest.files}
        mode={manifest.mode}
        readBytes={adapters.readBytes}
        title={manifest.title}
        onNavigateSearch={handleNavigateSearch}
        onOpenFile={openFile}
      />

      <SidebarInset className="min-h-0 overflow-hidden">
        <PublishedTitlebar
          chatPaneOpen={chatPaneOpen}
          documents={documents}
          downloadingZip={downloadingZip}
          onDownloadZip={handleDownloadZip}
          onToggleChatPane={() => setChatPaneOpen((open) => !open)}
        />

        <section aria-label="Published workspace" className="relative min-h-0 flex-1">
          <AgentDocumentWorkspace
            agent={
              <PublishedChatPane
                activePath={activePath}
                baseUrl={normalizedBase}
                chatEnabled={manifest.chatEnabled === true}
                files={manifest.files}
                pendingQuestion={pendingQuestion}
                readBytes={adapters.readBytes}
                title={manifest.title}
                onOpenFile={(filePath) => openFile(filePath, true)}
              />
            }
            chatPaneOpen={chatPaneOpen}
            document={
              <DocumentWorkspace
                assetApi={adapters.asset}
                docxPreviewApi={adapters.docxPreview}
                genericPreviewApi={adapters.genericPreview}
                hideReadOnlyBanner
                mediaTranscriptApi={adapters.mediaTranscript}
                pptxPreviewApi={adapters.pptxPreview}
                renderReadingControl={renderReadingControl}
                revealLabel="Published snapshot"
                runtime={documents}
                sourceApi={adapters.source}
                tableApi={adapters.table}
                onAskAgent={handleAskSelection}
                onNavigate={handleNavigate}
                onOpenExternal={handleOpenExternal}
                onReveal={noopReveal}
              />
            }
            paneWidth={chatPaneWidth}
            runtime={documents}
            onPaneWidthChange={setChatPaneWidth}
          />
        </section>
      </SidebarInset>
    </SidebarProvider>
  );
}

export function PublishedViewerApp({ baseUrl }: { baseUrl: string }) {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const manifest = useQuery<PublishedManifest>({
    queryKey: ['published', 'manifest', normalizedBase],
    queryFn: async ({ signal }) => {
      const response = await fetchPublishedWithRetry(`${normalizedBase}/__manifest.json`, {
        signal,
      });
      if (!response.ok) throw new Error('manifest-failed');
      return (await response.json()) as PublishedManifest;
    },
    retry: false,
  });

  if (manifest.isPending) {
    return (
      <div className="flex h-svh items-center justify-center bg-surface-1 text-caption text-muted-foreground">
        Loading published project…
      </div>
    );
  }

  if (manifest.isError || !manifest.data) {
    return (
      <div className="flex h-svh flex-col items-center justify-center gap-2 bg-surface-1 px-6 text-center">
        <p className="m-0 text-body font-medium text-foreground">Published page unavailable</p>
        <p className="m-0 text-caption text-muted-foreground">
          This link may have been unpublished or is no longer reachable.
        </p>
      </div>
    );
  }

  return <PublishedWorkspaceLoaded baseUrl={normalizedBase} manifest={manifest.data} />;
}
