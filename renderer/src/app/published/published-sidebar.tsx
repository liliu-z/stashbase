/**
 * Read-only sidebar for the StashBase Published Web Edition.
 *
 * Reuses the desktop app's exact SidebarNavigator, TabsSubtle pill track,
 * ProjectSearch, FilenameLabel, compact Button tree rows, DocumentHistoryButtons,
 * and DocumentOutline so the column matches the desktop app pixel for pixel.
 */
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  FileAudio,
  FileCode2,
  FileImage,
  FileJson2,
  FileQuestion,
  FileSpreadsheet,
  FileText,
  FileType2,
  FolderTree,
  ListTree,
  Presentation,
  Search,
  type LucideIcon,
} from 'lucide-react';
import { useId, useMemo, useState } from 'react';

import type { SidebarPanelId } from '@/app/composition/commands/use-workspace-commands';
import { SidebarNavigator } from '@/app/composition/layout/sidebar-navigator';
import type { SidebarPanel } from '@/app/composition/layout/sidebar-panels';
import { Button } from '@/components/ui/button';
import {
  Sidebar,
  SidebarFooter,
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
import { useShape } from '@/lib/shape-context';
import { SizeProvider } from '@/lib/size-context';
import { cn } from '@/lib/utils';
import type { SourceReference } from '@/shared/domain/source-reference';
import { FilenameLabel } from '@/shared/ui/filename-label';

import { createPublishedSearchAdapters } from './published-search';
import { PUBLISHED_FOLDER_SCOPE } from './types';

interface TreeFolderNode {
  kind: 'folder';
  name: string;
  path: string;
  children: TreeNode[];
}

interface TreeFileNode {
  kind: 'file';
  name: string;
  path: string;
  size: number;
}

type TreeNode = TreeFolderNode | TreeFileNode;

const TREE_ROOT_INSET = 8;
const TREE_LEVEL_INDENT = 26;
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

function sortNodes(nodes: TreeNode[]): TreeNode[] {
  const sorted = nodes.toSorted((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
  for (const node of sorted) {
    if (node.kind === 'folder') node.children = sortNodes(node.children);
  }
  return sorted;
}

function buildTree(files: readonly PublishedManifestFile[]): TreeNode[] {
  const root: TreeFolderNode = { kind: 'folder', name: '', path: '', children: [] };
  for (const file of files) {
    const parts = file.path.split('/');
    let current = root;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] ?? '';
      if (i === parts.length - 1) {
        current.children.push({ kind: 'file', name: part, path: file.path, size: file.size });
      } else {
        const folderPath = parts.slice(0, i + 1).join('/');
        let folder = current.children.find(
          (node): node is TreeFolderNode => node.kind === 'folder' && node.name === part,
        );
        if (!folder) {
          folder = { kind: 'folder', name: part, path: folderPath, children: [] };
          current.children.push(folder);
        }
        current = folder;
      }
    }
  }
  return sortNodes(root.children);
}

function fileIconFor(filePath: string): LucideIcon {
  const lower = filePath.toLowerCase();
  if (/\.(md|markdown|txt|docx|srt|vtt)$/u.test(lower)) return FileText;
  if (lower.endsWith('.pdf')) return FileType2;
  if (lower.endsWith('.pptx')) return Presentation;
  if (/\.(csv|tsv|xlsx|ods)$/u.test(lower)) return FileSpreadsheet;
  if (lower.endsWith('.json')) return FileJson2;
  if (/\.(html|htm|js|ts|tsx|jsx|css|py|yaml|yml|toml|sql|xml)$/u.test(lower)) return FileCode2;
  if (/\.(png|jpg|jpeg|webp|gif|svg|avif|heic)$/u.test(lower)) return FileImage;
  if (/\.(mp3|wav|m4a|flac|ogg|opus|aac|mp4|mov|webm)$/u.test(lower)) return FileAudio;
  return FileQuestion;
}

function ancestorFolders(filePath: string | null): string[] {
  if (!filePath) return [];
  const parts = filePath.split('/');
  const result: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    result.push(parts.slice(0, i).join('/'));
  }
  return result;
}

export interface PublishedSidebarProps {
  activePath: string | null;
  baseUrl: string;
  documents: DocumentTabsRuntime;
  files: readonly PublishedManifestFile[];
  onNavigateSearch(intent: SearchNavigationIntent): Promise<boolean>;
  onOpenFile(filePath: string, pin?: boolean): void;
  title: string;
  updatedAt: string;
}

export function PublishedSidebar({
  activePath,
  baseUrl,
  documents,
  files,
  onNavigateSearch,
  onOpenFile,
  title,
  updatedAt,
}: PublishedSidebarProps) {
  const shape = useShape();
  const { isMobile, open, setOpenMobile } = useSidebar();
  const [selectedPanel, setSelectedPanel] = useState<SidebarPanelId>('files');
  const [searchFocusRevision, setSearchFocusRevision] = useState(0);
  const [folderOpen, setFolderOpen] = useState(true);
  const folderContentId = useId();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
    const initial = new Set<string>(ancestorFolders(activePath));
    for (const file of files) {
      const slash = file.path.indexOf('/');
      if (slash > 0) initial.add(file.path.slice(0, slash));
    }
    return initial;
  });

  const tree = useMemo(() => buildTree(files), [files]);
  const searchAdapters = useMemo(() => createPublishedSearchAdapters(baseUrl), [baseUrl]);
  const searchableFiles = useMemo<readonly SourceReference[]>(
    () => files.map((file) => ({ folderPath: PUBLISHED_FOLDER_SCOPE, path: file.path })),
    [files],
  );
  const bandShowsArrows = open && !isMobile;

  const toggleFolder = (folderPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(folderPath)) next.delete(folderPath);
      else next.add(folderPath);
      return next;
    });
  };

  const handleSelectFile = (filePath: string, pin: boolean) => {
    onOpenFile(filePath, pin);
    if (isMobile) setOpenMobile(false);
  };

  const handleSelectPanel = (panel: SidebarPanelId) => {
    setSelectedPanel(panel);
    if (panel === 'search') setSearchFocusRevision((rev) => rev + 1);
  };

  const renderTree = (nodes: readonly TreeNode[], depth: number) =>
    nodes.map((node) => {
      const inset = { paddingLeft: `${TREE_ROOT_INSET + depth * TREE_LEVEL_INDENT}px` };
      if (node.kind === 'folder') {
        const isOpen = expanded.has(node.path);
        return (
          <div key={`dir:${node.path}`}>
            <Button
              aria-expanded={isOpen}
              className="w-full justify-start gap-2 text-foreground [&>span:last-child]:w-full [&>span:last-child]:min-w-0 [&>span:last-child]:justify-start [&>span:last-child>span]:min-w-0 [&>span:last-child>span]:flex-1 [&>span:last-child>span]:overflow-hidden [&>span:last-child>span]:text-left [&>span:last-child>span]:[text-box:normal] [&_svg]:stroke-[1.5]! [&_svg]:text-foreground"
              leadingIcon={isOpen ? ChevronDown : ChevronRight}
              style={inset}
              variant="ghost"
              onClick={() => toggleFolder(node.path)}
            >
              <span className="block truncate">{node.name}</span>
            </Button>
            {isOpen && renderTree(node.children, depth + 1)}
          </div>
        );
      }

      const selected = node.path === activePath;
      return (
        <Button
          key={`file:${node.path}`}
          active={selected}
          aria-current={selected ? 'page' : undefined}
          className="w-full justify-start gap-2 text-foreground [&>span:last-child]:w-full [&>span:last-child]:min-w-0 [&>span:last-child]:justify-start [&>span:last-child>span]:min-w-0 [&>span:last-child>span]:flex-1 [&>span:last-child>span]:overflow-hidden [&>span:last-child>span]:text-left [&>span:last-child>span]:[text-box:normal] [&_svg]:stroke-[1.5]! [&_svg]:text-foreground"
          leadingIcon={fileIconFor(node.path)}
          style={inset}
          title={node.path}
          variant="ghost"
          onClick={() => handleSelectFile(node.path, false)}
          onDoubleClick={() => handleSelectFile(node.path, true)}
        >
          <FilenameLabel className="block truncate" name={node.name} />
        </Button>
      );
    });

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
              onClick={() => setExpanded(new Set())}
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
      render: () => (
        <div aria-label="Project files" className="flex flex-col px-2" role="tree">
          {renderTree(tree, 0)}
        </div>
      ),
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
          readyCount={files.length}
          onNavigate={async (intent) => {
            const ok = await onNavigateSearch(intent);
            if (ok && isMobile) setOpenMobile(false);
            return ok;
          }}
        />
      ),
    },
  ];

  const formattedDate = new Date(updatedAt).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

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

        <SidebarFooter className="pt-0">
          <div className="mx-2 my-1 h-px bg-border" />
          <div className="flex flex-col gap-0.5 px-2.5 py-1.5 text-caption text-muted-foreground">
            <span>
              Published with <span className="font-medium text-foreground">StashBase</span>
            </span>
            <span>Updated {formattedDate}</span>
          </div>
        </SidebarFooter>
      </SizeProvider>
    </Sidebar>
  );
}
