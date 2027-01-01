/**
 * The Files tree owns row visibility, gestures, and focus after mutations.
 * Adjacent file-tree modules own row rendering, group animation, keyboard
 * navigation, focus, drop targeting, and clipboard actions.
 */
import { AnimatePresence, useReducedMotionConfig } from 'framer-motion';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { FilesError, type FilesPort } from '@/features/workspace/application/ports';
import type { WorkspaceRuntime } from '@/features/workspace/application/runtime';
import type { TreeRow, WorkspaceEntry, WorkspaceListing } from '@/features/workspace/domain/tree';
import type { WorkspaceScope } from '@/features/workspace/domain/workspace';
import {
  useFileOperations,
  type TreeOpenOptions,
} from '@/features/workspace/hooks/use-file-operations';
import { useFiles } from '@/features/workspace/hooks/use-files';
import { useLazyDirectoryLoader } from '@/features/workspace/hooks/use-lazy-directory-loader';
import { useReveal } from '@/features/workspace/hooks/use-reveal';
import { useTree } from '@/features/workspace/hooks/use-tree';
import { useShape } from '@/lib/shape-context';
import { useProximityHover } from '@/lib/use-proximity-hover';
import { useTouchPrimary } from '@/lib/use-touch-primary';
import type { SourceReference } from '@/shared/domain/source-reference';

import { DeleteEntryDialog } from './delete-entry-dialog';
import type { FileImportAction } from './file-import';
import { useTreeClipboard } from './file-tree-clipboard';
import { useTreeDraft } from './file-tree-draft';
import { dropRegion, useTreeDrop } from './file-tree-drop';
import {
  tabStopPath,
  useProximityRowRegistration,
  useSettledRowFocus,
  useTreeRowFocus,
} from './file-tree-focus';
import { treeGestures } from './file-tree-gestures';
import { TreeGroup, TreeHighlights } from './file-tree-group';
import { FileTreeMenu, fileTreeMenuTarget, useFileTreeMenu } from './file-tree-menu';
import {
  hoverRect,
  itemKey,
  nestTreeItems,
  renderedPathKey as pathKeyOf,
  rowAtTarget,
  treeItems,
  type RenderNode,
  type TreeItem,
} from './file-tree-model';
import { DraftNameRow, RenameNameRow } from './file-tree-naming';
import { useTreePage } from './file-tree-page';
import { FileTreeRow, type FileTreeRowMarker } from './file-tree-rows';
import { useTreeSpaceContextMenu } from './file-tree-space-menu';
import { FileTreeLoading, FileTreeStatusFooter, FileTreeUnavailable } from './file-tree-status';

const EMPTY_LISTING: WorkspaceListing = {
  files: [],
  folderName: '',
  folders: [],
  showHiddenFiles: false,
};
export type { FileTreeRowMarker };

export interface FileTreeProps {
  api: FilesPort;
  /** Import from the menu, and desktop files dropped onto a folder. */
  importFiles?: FileImportAction | undefined;
  /** Called after a create, rename, move, or delete succeeds so sibling
   *  features can invalidate project-scoped caches. */
  onFilesChanged?: (() => void) | undefined;
  /** Opens a source. A click browses, which opens a preview; a double click,
   *  and a file the tree just created, ask for a tab that stays. */
  onOpenSource?: ((source: SourceReference, options?: TreeOpenOptions) => void) | undefined;
  /** The Workbench-wide hidden-entry visibility, offered on the tree's own
   *  space. Absent when the window has no folder to list. */
  hiddenFiles?: { readonly disabled: boolean; readonly shown: boolean; toggle(): void } | undefined;
  /** Offered when initial listing takes unusually long, so the reader can pick
   *  a smaller project folder instead of waiting on a slow scan. */
  onChooseAnotherFolder?: (() => void) | undefined;
  onSlowLoadingNotice?: (() => void) | undefined;
  onReprocess?: ((source: SourceReference) => void) | undefined;
  onScopeLost?: ((scope: WorkspaceScope) => void) | undefined;
  /** Settles the open documents under an entry before it is renamed or
   *  deleted: saves and closes them and answers their sources, or null when
   *  a save failed and the entry must stay put. */
  mutateSources?:
    | ((entry: WorkspaceEntry, operation: () => Promise<string | null>) => Promise<boolean>)
    | undefined;
  /** Disables mutations, drag-and-drop, and context menus for read-only snapshots. */
  readOnly?: boolean | undefined;
  revealLabel: string;
  /** Keyed by folder-relative file path. */
  rowMarkers?: Readonly<Record<string, FileTreeRowMarker>> | undefined;
  runtime: WorkspaceRuntime;
}

export function FileTree({
  api,
  hiddenFiles,
  importFiles,
  onChooseAnotherFolder,
  onFilesChanged,
  onOpenSource,
  onReprocess,
  onScopeLost,
  onSlowLoadingNotice,
  mutateSources,
  readOnly = false,
  revealLabel,
  rowMarkers,
  runtime,
}: FileTreeProps) {
  const files = useFiles(runtime, api);
  const tree = useTree(runtime, files.data ?? EMPTY_LISTING);
  useLazyDirectoryLoader(runtime, api, files.data, tree.expanded);
  const reveal = useReveal(runtime, api);
  const clipboard = useTreeClipboard(runtime.scope.folder.path);
  const operations = useFileOperations(runtime, api, {
    onFilesChanged,
    onOpenSource,
    mutateSources,
  });
  const [renameCaret, setRenameCaret] = useState<number | undefined>();
  const treeElement = useRef<HTMLDivElement>(null);
  const sectionElement = useRef<HTMLElement>(null);
  const shape = useShape();
  const reduceMotion = useReducedMotionConfig() ?? false;
  const touchPrimary = useTouchPrimary();
  const {
    activeIndex,
    handlers: proximityHandlers,
    isMeasured,
    itemRects,
    registerItem,
    sessionRef,
  } = useProximityHover(treeElement);
  const { naming } = operations;

  const page = useTreePage(runtime, tree.rows, treeElement);
  const { renderedRows } = page;
  const renderedPathKey = useMemo(() => pathKeyOf(renderedRows), [renderedRows]);
  const rowFocus = useTreeRowFocus(renderedPathKey);
  const { focus, registerRow, reset: resetRoving, setRovingPath } = rowFocus;

  useEffect(() => {
    if (files.error instanceof FilesError && files.error.kind === 'scope-lost') {
      onScopeLost?.(runtime.scope);
    }
  }, [files.error, onScopeLost, runtime]);

  useEffect(() => resetRoving(), [resetRoving, runtime.scope.generation]);

  /** Folders already expanded on the previous render, so external files
   *  returning to an already-open folder appear immediately without a
   *  collapse/expand height animation race. */
  const previouslyExpandedRef = useRef<Readonly<Record<string, true>>>({});
  const previouslyExpanded = previouslyExpandedRef.current;
  useEffect(() => {
    previouslyExpandedRef.current = tree.expanded;
  }, [tree.expanded]);

  const items = useMemo(() => treeItems(renderedRows, naming), [naming, renderedRows]);
  const nodes = useMemo(() => nestTreeItems(items), [items]);
  /** Bumped when a group finishes moving, so the proximity layer re-measures rows. */
  const [layoutRevision, setLayoutRevision] = useState(0);
  const bumpLayout = useCallback(() => setLayoutRevision((revision) => revision + 1), []);
  const tabStop = tabStopPath(renderedRows, rowFocus.rovingPath, tree.selectedPath);
  useProximityRowRegistration(treeElement, registerItem, layoutRevision, naming, renderedPathKey);

  useTreeSpaceContextMenu(sectionElement, files.status);
  const menu = useFileTreeMenu();

  const drop = useTreeDrop({
    importDrop: importFiles,
    listingKey: files.status,
    operations,
    rows: renderedRows,
    section: sectionElement,
    tree,
  });
  const dropRect = isMeasured ? dropRegion(renderedRows, itemRects, drop.target) : null;
  const activeRect = hoverRect(isMeasured, itemRects, activeIndex, renderedRows, tree.selectedPath);

  const endNaming = (returnTo: string | null) => {
    operations.cancelNaming();
    focus(returnTo);
  };

  useSettledRowFocus(
    operations.settledPath,
    operations.consumeSettledPath,
    renderedRows,
    renderedPathKey,
    focus,
  );

  useTreeDraft({
    listing: files.data,
    operations,
    renderedPathKey,
    renderedRows,
    runtime,
    select: tree.select,
    setRenameCaret,
    setRovingPath,
  });

  const gestures = treeGestures({
    focus,
    onOpenSource,
    operations,
    readOnly,
    renderedRows,
    reveal,
    runtime,
    setRenameCaret,
    setRovingPath,
    tree,
  });

  const markerOf = (row: TreeRow) =>
    row.node.type === 'file' ? rowMarkers?.[row.node.path] : undefined;
  const menuTarget = (row: TreeRow | undefined) =>
    fileTreeMenuTarget(row, row && markerOf(row), Boolean(onReprocess));
  const rowHandlersRef = useRef({ drop, gestures, menu, menuTarget });
  rowHandlersRef.current = { drop, gestures, menu, menuTarget };
  const rowCallbacks = useMemo(
    () => ({
      onActivate: (row: TreeRow) => rowHandlersRef.current.gestures.activate(row),
      onDragEnd: () => rowHandlersRef.current.drop.endDrag(),
      onDragStart: (row: TreeRow) => rowHandlersRef.current.drop.startDrag(row),
      onKeep: (row: TreeRow) => rowHandlersRef.current.gestures.keep(row),
      onKeyDown: (
        event: Parameters<typeof gestures.onKeyDown>[0],
        row: TreeRow,
        _editable: boolean,
      ) => rowHandlersRef.current.gestures.onKeyDown(event, row),
      onOpenMenu: (menuRow: TreeRow, anchor: HTMLElement) =>
        rowHandlersRef.current.menu.openRow(rowHandlersRef.current.menuTarget(menuRow), anchor),
      onRename: (row: TreeRow, caretOffset?: number) =>
        rowHandlersRef.current.gestures.beginRename(row, caretOffset),
    }),
    [],
  );

  if (files.isPending) {
    return (
      <FileTreeLoading
        onChooseAnotherFolder={onChooseAnotherFolder}
        onSlowNoticeShown={onSlowLoadingNotice}
      />
    );
  }
  if (files.isError && !files.data) {
    return <FileTreeUnavailable error={files.error} onRetry={() => void files.refetch()} />;
  }

  // The rename field already frames its own line, so only the sentence
  // travels there; the standalone notice below is where the tone decides how
  // loudly the refusal is said.
  const refusal = operations.failure;
  const namingProblem = naming ? (refusal?.message ?? null) : null;

  const renderItem = (item: TreeItem): ReactNode => {
    const commit = (name: string) => void operations.commitNaming(name);
    if (item.kind === 'draft') {
      return (
        <DraftNameRow
          depth={item.depth}
          entryKind={item.entryKind}
          onCancel={() => endNaming(item.parentPath || tabStop)}
          onCommit={commit}
          parentPath={item.parentPath}
          problem={namingProblem}
        />
      );
    }

    const { index, row } = item;
    const expanded = row.node.type === 'folder' && tree.expanded[row.node.path] === true;

    if (naming?.kind === 'rename' && naming.entry.path === row.node.path) {
      return (
        <RenameNameRow
          caretOffset={renameCaret}
          expanded={expanded}
          onCancel={() => endNaming(row.node.path)}
          onCommit={commit}
          problem={namingProblem}
          row={row}
        />
      );
    }

    return (
      <FileTreeRow
        expanded={expanded}
        folderPath={runtime.scope.folder.path}
        index={index}
        marker={markerOf(row)}
        menuOpen={menu.openPath === row.node.path}
        onActivate={rowCallbacks.onActivate}
        onDragEnd={rowCallbacks.onDragEnd}
        onDragStart={rowCallbacks.onDragStart}
        onFocus={setRovingPath}
        onKeep={rowCallbacks.onKeep}
        onKeyDown={rowCallbacks.onKeyDown}
        onOpenMenu={rowCallbacks.onOpenMenu}
        onRename={rowCallbacks.onRename}
        readOnly={readOnly}
        registerRow={registerRow}
        revealLabel={revealLabel}
        row={row}
        selected={tree.selectedPath === row.node.path}
        tabStop={tabStop === row.node.path}
      />
    );
  };

  const renderNodes = (list: RenderNode[]): ReactNode =>
    list.map((node) => {
      const folder =
        node.item.kind === 'row' && node.item.row.node.type === 'folder'
          ? node.item.row.node.path
          : null;
      return (
        <Fragment key={itemKey(node.item)}>
          {renderItem(node.item)}
          {folder !== null && (
            <AnimatePresence initial={false}>
              {node.children.length > 0 && (
                <TreeGroup
                  appear={!page.opened.includes(folder) && !previouslyExpanded[folder]}
                  childCount={node.children.length}
                  key={folder}
                  onSettle={bumpLayout}
                  reduceMotion={reduceMotion}
                >
                  {renderNodes(node.children)}
                </TreeGroup>
              )}
            </AnimatePresence>
          )}
        </Fragment>
      );
    });

  const treeBody = (
    <>
      {files.isError && (
        <FileTreeUnavailable error={files.error} onRetry={() => void files.refetch()} />
      )}
      {items.length === 0 ? (
        <p className="px-2 py-4 text-caption leading-relaxed text-muted-foreground">
          This folder has no visible files yet.
        </p>
      ) : (
        <div
          aria-label="Files"
          className="relative"
          onMouseEnter={() => {
            if (!touchPrimary) proximityHandlers.onMouseEnter();
          }}
          onMouseLeave={proximityHandlers.onMouseLeave}
          onMouseMove={(event) => {
            if (!touchPrimary) proximityHandlers.onMouseMove(event);
          }}
          ref={treeElement}
          role="tree"
          tabIndex={-1}
        >
          <TreeHighlights
            className={shape.bg}
            drop={readOnly ? null : dropRect}
            hover={activeRect}
            hoverKey={sessionRef.current}
            reduceMotion={reduceMotion}
          />

          {renderNodes(nodes)}
        </div>
      )}

      {page.more > 0 && (
        <Button className="mt-1 w-full justify-start" onClick={page.showMore} variant="ghost">
          Show {page.more} more
        </Button>
      )}
    </>
  );

  if (readOnly) {
    return (
      <section aria-label="Files" className="min-w-0 px-2 pb-2" ref={sectionElement}>
        {treeBody}
      </section>
    );
  }

  return (
    <FileTreeMenu
      actions={{
        importFiles,
        onCopyPath: clipboard.copy,
        onCreate: operations.beginCreate,
        onDelete: operations.requestDelete,
        onRename: (entry) => {
          const row = renderedRows.find((candidate) => candidate.node.path === entry.path);
          if (row) rowCallbacks.onRename(row);
        },
        hiddenFiles: hiddenFiles ?? null,
        onReprocess: (entry) =>
          onReprocess?.({ folderPath: runtime.scope.folder.path, path: entry.path }),
        onReveal: (entry) => void reveal.reveal(entry.path),
      }}
      menu={menu}
      render={
        // pt-0: the navigator's group already sets the 8px the strip floats
        // on, the same gap the Document outline's first row keeps, so the tree
        // adds none of its own and both panels start on one line.
        <section aria-label="Files" className="min-w-0 px-2 pb-2" ref={sectionElement} />
      }
      resolveTarget={(event) => menuTarget(rowAtTarget(renderedRows, event.target))}
      revealLabel={revealLabel}
    >
      {treeBody}

      <FileTreeStatusFooter
        clipboardRefused={clipboard.refused}
        importRefusals={importFiles?.refusals}
        linksSkipped={operations.linksSkipped}
        refusal={!naming && !operations.deleting ? refusal : null}
        revealError={reveal.error}
      />

      <DeleteEntryDialog
        entry={operations.deleting}
        failure={operations.deleting ? (refusal?.message ?? null) : null}
        onCancel={operations.cancelDelete}
        onConfirm={() => void operations.confirmDelete()}
        pending={operations.pending}
      />
    </FileTreeMenu>
  );
}
