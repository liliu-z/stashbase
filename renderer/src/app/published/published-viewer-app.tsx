/**
 * Read-only StashBase Web Edition for published project snapshots.
 *
 * Reuses the desktop app's own DocumentWorkspace, DocumentTabs, AppearanceMenu,
 * SidebarProvider, and AgentDocumentWorkspace split panes over a read-only
 * manifest + raw-blob adapter, paired with a visitor sign-in gated Chat pane.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Download, Link2, Maximize2, Minimize2 } from 'lucide-react';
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
import type { SourceReference } from '@/shared/domain/source-reference';
import { useScopedRuntime } from '@/shared/runtime/use-scoped-runtime';

import '@/app/shell.css';

import { createPublishedAppearanceAdapter } from './published-appearance';
import { PublishedChatPane } from './published-chat-pane';
import { PublishedSidebar } from './published-sidebar';
import {
  PUBLISHED_FOLDER_SCOPE,
  PUBLISHED_READONLY_ACTIVE_SCOPE,
  type PublishedManifest,
} from './types';

function pickDefaultFile(files: readonly PublishedManifestFile[]): PublishedManifestFile | null {
  if (files.length === 0) return null;
  const byLower = new Map(files.map((file) => [file.path.toLowerCase(), file]));
  for (const name of ['readme.md', 'index.md', 'index.html', 'index.htm']) {
    const match = byLower.get(name);
    if (match) return match;
  }
  const mdFiles = files
    .filter((file) => /\.(md|markdown)$/iu.test(file.path))
    .toSorted((a, b) => {
      const depthDiff = a.path.split('/').length - b.path.split('/').length;
      return depthDiff !== 0 ? depthDiff : a.path.localeCompare(b.path, undefined, { numeric: true });
    });
  return mdFiles[0] ?? files[0] ?? null;
}

function sourceFor(filePath: string): SourceReference {
  return { folderPath: PUBLISHED_FOLDER_SCOPE, path: filePath };
}

function isHtmlPath(filePath: string | null): boolean {
  return filePath !== null && /\.(html|htm)$/iu.test(filePath);
}

interface PublishedTitlebarProps {
  activePath: string | null;
  chatPaneOpen: boolean;
  documents: DocumentTabsRuntime;
  fullscreen: boolean;
  onToggleChatPane(): void;
  onToggleFullscreen(): void;
  zipUrl: string;
}

function PublishedTitlebar({
  activePath,
  chatPaneOpen,
  documents,
  fullscreen,
  onToggleChatPane,
  onToggleFullscreen,
  zipUrl,
}: PublishedTitlebarProps) {
  const PanelRight = useIcon('panel-right');
  const { isMobile, open } = useSidebar();
  const showsTrigger = isMobile || !open;
  const [copied, setCopied] = useState(false);
  const chatPaneLabel = chatPaneOpen ? 'Hide chat panel' : 'Show chat panel';
  const htmlActive = isHtmlPath(activePath);

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* Clipboard unavailable in restricted contexts. */
    }
  };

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
        {htmlActive && (
          <Tooltip content={fullscreen ? 'Exit fullscreen' : 'Fullscreen preview'} side="bottom">
            <Button
              leadingIcon={fullscreen ? Minimize2 : Maximize2}
              size="compact"
              variant="ghost"
              onClick={onToggleFullscreen}
            >
              {fullscreen ? 'Exit' : 'Fullscreen'}
            </Button>
          </Tooltip>
        )}
        <Tooltip content={copied ? 'Copied link' : 'Copy link to current file'} side="bottom">
          <Button
            leadingIcon={copied ? Check : Link2}
            size="compact"
            variant="ghost"
            onClick={() => void copyLink()}
          >
            {copied ? 'Copied' : 'Copy link'}
          </Button>
        </Tooltip>
        <Tooltip content="Download entire project (.zip)" side="bottom">
          <Button
            leadingIcon={Download}
            size="compact"
            variant="ghost"
            onClick={() => {
              const link = document.createElement('a');
              link.href = zipUrl;
              link.download = '';
              link.click();
            }}
          >
            Download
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
  const [fullscreen, setFullscreen] = useState(false);
  const [pendingQuestion, setPendingQuestion] = useState<{ id: number; text: string } | null>(null);
  const nextQuestionId = useRef(1);
  const nextTabId = useRef(1);

  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const zipUrl = `${normalizedBase}/__download.zip`;
  const fileSet = useMemo(() => new Set(manifest.files.map((file) => file.path)), [manifest.files]);
  const appearanceApi = useMemo(() => createPublishedAppearanceAdapter(), []);
  const adapters = useMemo(
    () => createPublishedDocumentAdapters(normalizedBase, manifest.files),
    [manifest.files, normalizedBase],
  );

  const documents = useScopedRuntime(
    `${normalizedBase}\u0000${manifest.updatedAt}`,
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
        ? manifest.files.find((file) => file.path === requested) ?? null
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

  // Esc exits HTML fullscreen mode.
  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullscreen]);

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
    setChatPaneOpen(true);
    setPendingQuestion({
      id: nextQuestionId.current++,
      text: `Explain this passage from ${selection.source.path}:\n\n> ${quote.slice(0, 400)}`,
    });
  }, []);

  const noopReveal = useCallback(async () => undefined, []);
  const renderReadingControl = useCallback(
    () => <AppearanceMenu appearanceApi={appearanceApi} />,
    [appearanceApi],
  );

  const htmlFullscreen = fullscreen && isHtmlPath(activePath);
  if (!documents) return null;

  return (
    <>
      <SidebarProvider
        className="workspace-shell h-svh min-h-0 overflow-hidden bg-surface-1"
        open={htmlFullscreen ? false : sidebarOpen}
        persist={false}
        width={`${sidebarWidth}px`}
        onOpenChange={setSidebarOpen}
        onWidthChange={(width) => {
          const parsed = Number.parseFloat(width);
          if (Number.isFinite(parsed)) setSidebarWidth(parsed);
        }}
      >
        {!htmlFullscreen && (
          <PublishedSidebar
            activePath={activePath}
            baseUrl={normalizedBase}
            documents={documents}
            files={manifest.files}
            title={manifest.title}
            updatedAt={manifest.updatedAt}
            onNavigateSearch={handleNavigateSearch}
            onOpenFile={openFile}
          />
        )}

        <SidebarInset className="min-h-0 overflow-hidden">
          {!htmlFullscreen && (
            <PublishedTitlebar
              activePath={activePath}
              chatPaneOpen={chatPaneOpen}
              documents={documents}
              fullscreen={fullscreen}
              zipUrl={zipUrl}
              onToggleChatPane={() => setChatPaneOpen((open) => !open)}
              onToggleFullscreen={() => setFullscreen((value) => !value)}
            />
          )}

          <section aria-label="Published workspace" className="relative min-h-0 flex-1">
            <AgentDocumentWorkspace
              agent={
                <PublishedChatPane
                  activePath={activePath}
                  baseUrl={normalizedBase}
                  files={manifest.files}
                  mode={manifest.mode}
                  pendingQuestion={pendingQuestion}
                  title={manifest.title}
                  onOpenFile={(filePath) => openFile(filePath, true)}
                />
              }
              chatPaneOpen={!htmlFullscreen && chatPaneOpen}
              document={
                <DocumentWorkspace
                  assetApi={adapters.asset}
                  docxPreviewApi={adapters.docxPreview}
                  genericPreviewApi={adapters.genericPreview}
                  hideReadOnlyBanner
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

      {htmlFullscreen && (
        <div className="fixed top-3 right-3 z-50">
          <Button
            leadingIcon={Minimize2}
            size="compact"
            variant="secondary"
            onClick={() => setFullscreen(false)}
          >
            Exit fullscreen
          </Button>
        </div>
      )}
    </>
  );
}

export function PublishedViewerApp({ baseUrl }: { baseUrl: string }) {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const manifest = useQuery<PublishedManifest>({
    queryKey: ['published', 'manifest', normalizedBase],
    queryFn: async ({ signal }) => {
      const response = await fetch(`${normalizedBase}/__manifest.json`, { signal });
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
