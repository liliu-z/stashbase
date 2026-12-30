/**
 * Read-only sidebar for the StashBase Published Web Edition.
 *
 * Reuses the desktop app's exact FileTree (read-only), SidebarNavigator,
 * ProjectSearch, DocumentHistoryButtons, and DocumentOutline so the column
 * matches the desktop app pixel for pixel with zero duplicated tree or icon logic.
 */
import { useQueryClient } from '@tanstack/react-query';
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  FolderTree,
  ListTree,
  Search,
} from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';

import type { SidebarPanelId } from '@/app/composition/commands/use-workspace-commands';
import { SidebarNavigator } from '@/app/composition/layout/sidebar-navigator';
import type { SidebarPanel } from '@/app/composition/layout/sidebar-panels';
import { Button } from '@/components/ui/button';
import {
  Sidebar,
  SidebarGroup,
  SidebarHeader,
  SidebarTrigger,
  useSidebar,
} from '@/components/ui/sidebar';
import { Tooltip } from '@/components/ui/tooltip';
import {
  DocumentHistoryButtons,
  DocumentOutline,
  type DocumentTabsRuntime,
  type PublishedManifestFile,
} from '@/features/documents/public';
import { ProjectSearch, type SearchNavigationIntent } from '@/features/retrieval/public';
import {
  buildPublishedWorkspaceListing,
  createPublishedFilesAdapter,
  createWorkspaceQueryScope,
  createWorkspaceRuntime,
  FileTree,
} from '@/features/workspace/public';
import { useShape } from '@/lib/shape-context';
import { SizeProvider } from '@/lib/size-context';
import { cn } from '@/lib/utils';
import type { SourceReference } from '@/shared/domain/source-reference';
import { useScopedRuntime } from '@/shared/runtime/use-scoped-runtime';

import { createPublishedSearchAdapters } from './published-search';
import { PUBLISHED_FOLDER_SCOPE } from './types';

const EMPTY_PREPARATION = {
  cancelled: 0,
  failed: 0,
  indexed: 0,
  indexing: 0,
  paused: 0,
  pending: 0,
  ready: 0,
  skipped: 0,
  total: 0,
};

export interface PublishedSidebarProps {
  activePath: string | null;
  baseUrl: string;
  documents: DocumentTabsRuntime;
  files: readonly PublishedManifestFile[];
  mode?: 'local-mock' | 'hosted' | undefined;
  onNavigateSearch(intent: SearchNavigationIntent): Promise<boolean>;
  onOpenFile(filePath: string, pin?: boolean): void;
  readBytes?: ((filePath: string, signal?: AbortSignal) => Promise<Uint8Array>) | undefined;
  title: string;
}

export function PublishedSidebar({
  activePath,
  baseUrl,
  documents,
  files,
  mode,
  onNavigateSearch,
  onOpenFile,
  readBytes,
  title,
}: PublishedSidebarProps) {
  const queryClient = useQueryClient();
  const shape = useShape();
  const { isMobile, open, setOpenMobile } = useSidebar();
  const [selectedPanel, setSelectedPanel] = useState<SidebarPanelId>('files');
  const [searchFocusRevision, setSearchFocusRevision] = useState(0);
  const [folderOpen, setFolderOpen] = useState(true);
  const folderContentId = useId();

  const listing = useMemo(() => buildPublishedWorkspaceListing(title, files), [files, title]);
  const filesPort = useMemo(() => createPublishedFilesAdapter(listing), [listing]);
  const initialExpandedPaths = useMemo(
    () =>
      listing.folders
        .map((folder) => folder.path)
        .filter((folderPath) => !folderPath.includes('/')),
    [listing.folders],
  );
  const workspace = useScopedRuntime(
    `${baseUrl}\u0000${listing.files.length}`,
    () =>
      createWorkspaceRuntime({
        folder: { name: title, path: baseUrl },
        generation: 1,
        queries: createWorkspaceQueryScope(queryClient, baseUrl),
        restored: {
          activeTabId: null,
          expandedPaths: initialExpandedPaths,
          folderPath: baseUrl,
          selectedPath: activePath,
          tabs: [],
        },
      }),
    (runtime) => runtime.dispose(),
  );

  useEffect(() => {
    if (!workspace) return;
    if (activePath) workspace.revealPath(activePath);
    else workspace.selectPath(null);
  }, [activePath, workspace]);

  const searchAdapters = useMemo(
    () => createPublishedSearchAdapters(baseUrl, files, mode !== 'local-mock', readBytes),
    [baseUrl, files, mode, readBytes],
  );
  const searchableFiles = useMemo<readonly SourceReference[]>(
    () => listing.files.map((file) => ({ folderPath: PUBLISHED_FOLDER_SCOPE, path: file.path })),
    [listing.files],
  );
  const bandShowsArrows = open && !isMobile;

  const handleSelectPanel = (panel: SidebarPanelId) => {
    setSelectedPanel(panel);
    if (panel === 'search') setSearchFocusRevision((rev) => rev + 1);
  };

  const folderHead = (
    <SidebarGroup className="shrink-0 pb-0">
      <div className="flex h-8 items-center gap-0.5">
        <button
          aria-controls={folderContentId}
          aria-expanded={folderOpen}
          aria-label={folderOpen ? `Collapse ${title}` : `Expand ${title}`}
          className={cn(
            'inline-grid size-5 shrink-0 cursor-pointer place-items-center text-muted-foreground opacity-0 transition-opacity group-focus-within/group-header-hover:opacity-100 group-hover/group-header-hover:opacity-100 hover:bg-hover hover:text-foreground pointer-coarse:opacity-100',
            shape.item,
          )}
          type="button"
          onClick={() => setFolderOpen((value) => !value)}
        >
          {folderOpen ? (
            <ChevronDown aria-hidden="true" className="size-3.5" strokeWidth={1.5} />
          ) : (
            <ChevronRight aria-hidden="true" className="size-3.5" strokeWidth={1.5} />
          )}
        </button>
        <span
          className="ml-0.5 min-w-0 flex-1 truncate text-ui-13 font-semibold text-foreground"
          title={title}
        >
          {title}
        </span>
        {selectedPanel === 'files' && (
          <Tooltip content="Collapse all folders" side="bottom">
            <Button
              aria-label="Collapse all folders"
              className="opacity-0 transition-opacity group-focus-within/group-header-hover:opacity-100 group-hover/group-header-hover:opacity-100 pointer-coarse:opacity-100"
              size="icon-compact"
              variant="ghost"
              onClick={() => workspace?.collapseAll()}
            >
              <ChevronsDownUp aria-hidden="true" />
            </Button>
          </Tooltip>
        )}
      </div>
    </SidebarGroup>
  );

  const panels: readonly SidebarPanel[] = [
    {
      hidesTree: false,
      icon: FolderTree,
      id: 'files',
      label: 'Files',
      mode: 'documents',
      render: () =>
        workspace ? (
          <FileTree
            api={filesPort}
            readOnly
            revealLabel="Published snapshot"
            runtime={workspace}
            onOpenSource={(source, options) => {
              onOpenFile(source.path, Boolean(options?.keep));
              if (isMobile) setOpenMobile(false);
            }}
          />
        ) : null,
    },
    {
      hidesTree: false,
      icon: ListTree,
      id: 'outline',
      label: 'Document outline',
      mode: 'documents',
      render: (active) => (active ? <DocumentOutline runtime={documents} /> : null),
    },
    {
      hidesTree: true,
      icon: Search,
      id: 'search',
      label: 'Search',
      mode: 'documents',
      render: (active) => (
        <ProjectSearch
          active={active}
          activeFolderPath={PUBLISHED_FOLDER_SCOPE}
          decisionApi={searchAdapters.decisionApi}
          exactApi={searchAdapters.exactApi}
          files={searchableFiles}
          focusRevision={searchFocusRevision}
          indexWarning={null}
          preparation={EMPTY_PREPARATION}
          readyCount={listing.files.length}
          onNavigate={async (intent) => {
            const ok = await onNavigateSearch(intent);
            if (ok && isMobile) setOpenMobile(false);
            return ok;
          }}
        />
      ),
    },
  ];

  return (
    <Sidebar className="bg-surface-1" variant="inset">
      <SizeProvider size="compact">
        <SidebarHeader className="gap-0 p-0">
          <div className="workspace-titlebar flex h-11 shrink-0 items-center pr-[9px] pl-2">
            <div className="workspace-titlebar-controls flex items-center">
              <SidebarTrigger aria-label="Hide files sidebar" />
              {bandShowsArrows && <DocumentHistoryButtons runtime={documents} />}
            </div>
          </div>
        </SidebarHeader>

        <SidebarNavigator
          contentId={folderContentId}
          head={folderHead}
          open={folderOpen}
          panels={panels}
          selected={selectedPanel}
          onSelect={handleSelectPanel}
        />
      </SizeProvider>
    </Sidebar>
  );
}
