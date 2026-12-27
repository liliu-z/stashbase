/**
 * The Markdown surface. Reading and writer modes share one Milkdown editor
 * instance per tab so selection, history, and scroll survive a mode switch,
 * and the heading outline is published from the live document.
 */
import { languages } from '@codemirror/language-data';
import { CrepeBuilder } from '@milkdown/crepe/builder';
import { blockEdit } from '@milkdown/crepe/feature/block-edit';
import { codeMirror } from '@milkdown/crepe/feature/code-mirror';
import { cursor } from '@milkdown/crepe/feature/cursor';
import { linkTooltip } from '@milkdown/crepe/feature/link-tooltip';
import { listItem } from '@milkdown/crepe/feature/list-item';
import { placeholder } from '@milkdown/crepe/feature/placeholder';
import { table } from '@milkdown/crepe/feature/table';
import { toolbar } from '@milkdown/crepe/feature/toolbar';
import { editorViewOptionsCtx } from '@milkdown/kit/core';
import { $prose, replaceAll } from '@milkdown/kit/utils';
import { BookOpen, PenLine } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useStore } from 'zustand';

import { TabsSubtle, TabsSubtleItem } from '@/components/ui/tabs-subtle';
import { startMarkdownEditorCreation } from '@/features/documents/application/markdown-editor-lifecycle';
import type { DocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import type { DocumentExportResult, ExportFormat } from '@/features/documents/application/ports';
import type { MarkdownViewMode } from '@/features/documents/domain/document';
import { resolveDocumentAsset } from '@/features/documents/domain/link-target';
import { splitLeadingYamlFrontmatter } from '@/features/documents/domain/markdown';
import type { DocumentHeading } from '@/features/documents/domain/outline';
import type { DocumentSelection } from '@/features/documents/domain/selection';
import { DocumentHeaderActions, useDocumentHeaderSlot } from '@/features/documents/ui/header-slot';
import { LinkFailureNotice } from '@/features/documents/ui/link-failure-notice';
import { cn } from '@/lib/utils';
import type { SourceReference } from '@/shared/domain/source-reference';
import { prefersReducedMotion } from '@/shared/runtime/appearance-surface';
import { writeToClipboard } from '@/shared/ui/clipboard';

import { watchMarkdownChanges } from './changes';
import { DocumentExportMenu } from './export-menu';
import { DocumentExportResultDialog } from './export-result-dialog';
import { localImages } from './images';
import { listItemSemantics } from './list-items';
import { math } from './math';
import { createMermaidPortalRegistry, MermaidBlockPortals, mermaidBlocks } from './mermaid-blocks';
import { MarkdownOpenFailure } from './open-failure';

import '@milkdown/crepe/theme/common/style.css';
import '@milkdown/crepe/theme/frame.css';
import './document.css';
import {
  activeHeadingAt,
  attachHeadingAnchors,
  currentEditorView,
  documentScroller,
  extractDocumentHeadings,
  headingElementAtPosition,
  headingsForView,
  scrollOutlineToHeading,
  type ProseMirrorDocument,
} from './outline-adapter';
import { isRevisionAcceptTransaction } from './revision-adapter';
import { useAskAgent } from './selection-markdown';
import { selectionToolbar } from './selection-toolbar';
import { useDocumentLinks } from './use-document-links';
import { useMarkdownHighlights } from './use-markdown-highlights';
import { useRevisionReview, type RevisionBinding } from './use-revision-review';
import { createVirtualCursor } from './virtual-cursor';
import { attachWritingAids, createWordCounter, WordCount } from './writing-aids';

type CreationState = 'creating' | 'failed' | 'ready';

export interface MarkdownDocumentProps {
  active: boolean;
  canChangeMode: boolean;
  dirty: boolean;
  /** Registers the surface's held edit with the document runtime. */
  holdEdits(flush: () => void): () => void;
  mode: MarkdownViewMode;
  name: string;
  /** Ask Agent on the selection toolbar, with the exact selection. Absent
   *  where no Agent sits beside the document. */
  onAskAgent?: ((selection: DocumentSelection) => void) | undefined;
  referencedPassages?: readonly DocumentSelection[] | undefined;
  onChange(value: string): void;
  onExport?:
    | ((format: ExportFormat, signal: AbortSignal) => Promise<DocumentExportResult>)
    | undefined;
  onRevealExport?: ((receiptId: string) => void) | undefined;
  revealLabel?: string | undefined;
  onNavigate(target: { anchor?: string | undefined; source: SourceReference }): void;
  onModeChange(mode: MarkdownViewMode): void;
  onOpenExternal(href: string): Promise<boolean>;
  navigation: DocumentNavigationRuntime;
  readingControl?: ReactNode;
  /** True when the underlying document cannot be written right now, distinct
   *  from Reading mode which only locks the canvas against freehand typing. */
  readOnly: boolean;
  /** Resolve a project-scoped asset reference into a renderable local URL. */
  resolveAssetUrl?: ((source: SourceReference) => string | null) | undefined;
  /** The review the document runtime holds, and what this surface reports
   *  back to it. */
  revision: RevisionBinding;
  source: SourceReference;
  tabId: string;
  value: string;
}

/** One retained Milkdown model whose editable boundary changes in place. */
export function MarkdownDocument({
  active,
  canChangeMode,
  dirty,
  holdEdits,
  mode,
  name,
  onAskAgent,
  referencedPassages,
  onChange,
  onExport,
  onRevealExport,
  revealLabel,
  onNavigate,
  onModeChange,
  onOpenExternal,
  navigation,
  readingControl,
  readOnly,
  resolveAssetUrl,
  revision,
  source,
  tabId,
  value,
}: MarkdownDocumentProps) {
  const locked = readOnly;
  const canvasReadOnly = readOnly || mode === 'reading';
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<CrepeBuilder | null>(null);
  const onChangeRef = useRef(onChange);
  const holdEditsRef = useRef(holdEdits);
  const changesRef = useRef<ReturnType<typeof watchMarkdownChanges> | null>(null);
  const lockedRef = useRef(locked);
  const canvasReadOnlyRef = useRef(canvasReadOnly);
  const imageResolverRef = useRef({ resolveAssetUrl, source });
  const valueRef = useRef(value);
  const activeRef = useRef(active);
  const observedValueRef = useRef(value);
  const frontmatterRef = useRef(splitLeadingYamlFrontmatter(value).source);
  const suppressChangeRef = useRef(false);
  const headingSnapshotRef = useRef<{
    document: ProseMirrorDocument;
    headings: DocumentHeading[];
  } | null>(null);
  const refreshHeadingsRef = useRef<() => void>(() => undefined);
  const registrationOwnerRef = useRef(Symbol(tabId));
  const [attempt, setAttempt] = useState(0);
  const [activeHeading, setActiveHeading] = useState<string | null>(null);
  const [creationState, setCreationState] = useState<CreationState>('creating');
  const [headings, setHeadings] = useState<DocumentHeading[]>([]);
  const [exportResult, setExportResult] = useState<DocumentExportResult | null>(null);
  const linkFailure = useDocumentLinks(hostRef, source, onNavigate, onOpenExternal);
  const [wordCounter] = useState(createWordCounter);
  const [mermaidRegistry] = useState(createMermaidPortalRegistry);
  const {
    active: reviewActive,
    attach: attachReview,
    bar: reviewBar,
    reversed: reviewReversed,
  } = useRevisionReview({
    creationState,
    locked,
    onRestoreBefore: (beforeBody, clearReview) => {
      const editor = editorRef.current;
      if (!editor || lockedRef.current) return false;
      const next = frontmatterRef.current + beforeBody;
      changesRef.current?.discard();
      clearReview();
      observedValueRef.current = next;
      suppressChangeRef.current = true;
      editor.editor.action(replaceAll(beforeBody));
      changesRef.current?.rebase(beforeBody);
      onChangeRef.current(next);
      queueMicrotask(() => {
        suppressChangeRef.current = false;
        refreshHeadingsRef.current();
      });
      return true;
    },
    onReviewBefore: (beforeBody) => {
      changesRef.current?.rememberSource(beforeBody);
    },
    revision,
  });
  const askAgentRun = useAskAgent(onAskAgent, source);
  const attachHighlights = useMarkdownHighlights({
    active,
    creationState,
    hostRef,
    navigation,
    referencedPassages,
    source,
    tabId,
  });
  const pendingAnchor = useStore(navigation.store, (state) =>
    state.pendingAnchor?.tabId === tabId ? state.pendingAnchor.id : null,
  );
  activeRef.current = active;
  onChangeRef.current = onChange;
  holdEditsRef.current = holdEdits;
  lockedRef.current = locked;
  canvasReadOnlyRef.current = canvasReadOnly;
  imageResolverRef.current = { resolveAssetUrl, source };
  valueRef.current = value;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.replaceChildren();
    setCreationState('creating');
    setHeadings([]);
    setActiveHeading(null);
    headingSnapshotRef.current = null;
    const initial = splitLeadingYamlFrontmatter(valueRef.current);
    frontmatterRef.current = initial.source;
    observedValueRef.current = valueRef.current;

    const editor = new CrepeBuilder({ root: host, defaultValue: initial.body })
      .addFeature(placeholder, { mode: 'block', text: 'Start writing… or type /' })
      // Crepe's own virtual cursor measures on every selection change in the
      // window; the vendored one below measures only inside this editor.
      .addFeature(cursor, { virtual: false })
      .addFeature(listItem)
      .addFeature(listItemSemantics)
      .addFeature(linkTooltip, {
        inputPlaceholder: 'Paste a URL or file path…',
        onCopyLink: (href) =>
          void writeToClipboard(href).catch(() => {
            // swallowed: the link tooltip is already gone by the time a refusal
            // lands, so there is no longer a surface to report it on.
          }),
      })
      .addFeature(blockEdit)
      .addFeature(toolbar, selectionToolbar({ askAgent: askAgentRun }))
      .addFeature(table)
      .addFeature(codeMirror, { copyText: 'Copy code', languages })
      .addFeature(math)
      .addFeature(mermaidBlocks(mermaidRegistry))
      .addFeature(
        localImages((rawSrc) => {
          const { resolveAssetUrl: toUrl, source: owner } = imageResolverRef.current;
          if (!toUrl) return null;
          const target = resolveDocumentAsset(rawSrc, owner);
          return target ? toUrl(target) : null;
        }),
      );
    editor.editor.config((ctx) =>
      ctx.update(editorViewOptionsCtx, (previous) => ({
        ...previous,
        attributes: (state) => ({
          ...(typeof previous.attributes === 'function'
            ? previous.attributes(state)
            : previous.attributes),
          'aria-label': 'Markdown editor',
          'aria-multiline': 'true',
          'aria-readonly': String(canvasReadOnlyRef.current),
        }),
      })),
    );
    editor.editor.use($prose(() => createVirtualCursor()));
    attachHeadingAnchors(editor);
    const releaseHighlights = attachHighlights(editor);
    const releaseReview = attachReview(editor);
    const updateHeadings = () => {
      const view = currentEditorView(editor);
      if (!view) {
        setHeadings([]);
        return;
      }
      const cached = headingSnapshotRef.current;
      if (cached?.document === view.state.doc) {
        setHeadings(cached.headings);
        return;
      }
      const next = extractDocumentHeadings(view.state.doc);
      headingSnapshotRef.current = { document: view.state.doc, headings: next };
      setHeadings(next);
    };
    refreshHeadingsRef.current = updateHeadings;
    editor.setReadonly(canvasReadOnlyRef.current);
    attachWritingAids(editor, wordCounter);
    const changes = watchMarkdownChanges(editor, {
      accepts: (transaction) => {
        if (lockedRef.current || suppressChangeRef.current) return false;
        if (!canvasReadOnlyRef.current) return true;
        return transaction !== undefined && isRevisionAcceptTransaction(transaction);
      },
      report: (markdown) => {
        const next = frontmatterRef.current + markdown;
        // Seen here, the store's echo of it skips a second serialize in reconcile.
        observedValueRef.current = next;
        onChangeRef.current(next);
        updateHeadings();
      },
    });
    changesRef.current = changes;
    const releaseHeldEdits = holdEditsRef.current(changes.flush);

    const stopCreation = startMarkdownEditorCreation(editor, {
      failed: () => {
        setCreationState('failed');
        if (activeRef.current) navigation.setOutlineFailed(tabId, true);
      },
      ready: () => {
        editorRef.current = editor;
        changes.rebase(initial.body);
        editor.setReadonly(canvasReadOnlyRef.current);
        updateHeadings();
        setCreationState('ready');
      },
    });

    return () => {
      if (editorRef.current === editor) editorRef.current = null;
      releaseReview();
      releaseHighlights();
      if (refreshHeadingsRef.current === updateHeadings) {
        refreshHeadingsRef.current = () => undefined;
      }
      stopCreation();
      mermaidRegistry.clear();
      releaseHeldEdits();
    };
  }, [
    askAgentRun,
    attachHighlights,
    attachReview,
    attempt,
    mermaidRegistry,
    navigation,
    tabId,
    wordCounter,
  ]);

  useEffect(() => {
    editorRef.current?.setReadonly(canvasReadOnly);
  }, [canvasReadOnly]);

  useEffect(() => {
    const editor = editorRef.current;
    // An open review holds the document against the version it was computed
    // for, and nothing accepted yet leaves the buffer clean, so a background
    // reconcile would otherwise replace the text the review describes.
    if (!editor || creationState !== 'ready' || dirty || reviewActive) return;
    // A held edit is dirty work this render has not seen yet.
    if (changesRef.current?.flush()) return;
    if (observedValueRef.current === value) return;
    observedValueRef.current = value;
    const incoming = splitLeadingYamlFrontmatter(value);
    frontmatterRef.current = incoming.source;
    suppressChangeRef.current = true;
    if (editor.getMarkdown() !== incoming.body) editor.editor.action(replaceAll(incoming.body));
    changesRef.current?.rebase(incoming.body);
    queueMicrotask(() => {
      suppressChangeRef.current = false;
      refreshHeadingsRef.current();
    });
  }, [creationState, dirty, reviewActive, value]);

  useEffect(() => {
    if (!active || creationState !== 'ready') return;
    const owner = registrationOwnerRef.current;
    return navigation.claimOutline(tabId, owner);
  }, [active, creationState, navigation, tabId]);

  useEffect(() => {
    if (!active || creationState !== 'ready') return;
    navigation.publishOutline(
      tabId,
      registrationOwnerRef.current,
      { activeId: activeHeading, headings },
      (heading) =>
        scrollOutlineToHeading(
          hostRef.current,
          heading,
          currentEditorView(editorRef.current),
          prefersReducedMotion(hostRef.current?.ownerDocument.defaultView),
        ),
    );
  }, [active, activeHeading, creationState, headings, navigation, tabId]);

  useEffect(() => {
    if (!active || creationState !== 'ready' || headings.length === 0) return;
    const host = hostRef.current;
    if (!host) return;
    const scroller = documentScroller(host);
    let frame = 0;
    const update = () => {
      frame = 0;
      const view = currentEditorView(editorRef.current);
      const threshold = scroller.getBoundingClientRect().top + 16;
      setActiveHeading(
        activeHeadingAt(
          headingsForView(view, headingSnapshotRef),
          (heading) =>
            headingElementAtPosition(view, heading.position)?.getBoundingClientRect().top,
          threshold,
        ),
      );
    };
    const onScroll = () => {
      if (frame === 0) frame = requestAnimationFrame(update);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    update();
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(frame);
    };
  }, [active, creationState, headings]);

  useEffect(() => {
    if (!active || creationState !== 'ready' || !pendingAnchor) return;
    const frame = requestAnimationFrame(() => {
      if (!activeRef.current) return;
      hostRef.current
        ?.querySelector<HTMLElement>(`#${CSS.escape(pendingAnchor)}`)
        ?.scrollIntoView({ block: 'start' });
      navigation.consumeAnchor(tabId, pendingAnchor);
    });
    return () => cancelAnimationFrame(frame);
  }, [active, creationState, headings, navigation, pendingAnchor, tabId]);

  const { hosted: hostedHeader } = useDocumentHeaderSlot();
  const modeControl = canChangeMode && (
    <TabsSubtle
      aria-label="Markdown mode"
      iconOnly
      onSelect={(index) => onModeChange(index === 0 ? 'writer' : 'reading')}
      selectedIndex={mode === 'writer' ? 0 : 1}
      size="compact"
      track
    >
      <TabsSubtleItem icon={PenLine} label="Edit" title="Edit" />
      <TabsSubtleItem icon={BookOpen} label="Read" title="Read" />
    </TabsSubtle>
  );
  const exportControl = creationState === 'ready' && onExport && (
    <DocumentExportMenu onExport={onExport} onResult={setExportResult} />
  );

  return (
    <div
      aria-label={`${name} Markdown content`}
      className="markdown-surface bg-surface-2"
      data-hosted-header={hostedHeader || undefined}
      data-markdown-state={creationState}
      data-read-only={canvasReadOnly || undefined}
      role="document"
    >
      <DocumentHeaderActions
        fallback={
          <>
            {(exportControl || modeControl) && (
              <div className="markdown-mode-control flex items-center gap-1.5">
                {exportControl}
                {modeControl}
              </div>
            )}
            {!reviewBar && <div className="markdown-reading-control">{readingControl}</div>}
          </>
        }
      >
        {creationState === 'ready' && readingControl}
        {exportControl}
        {modeControl}
      </DocumentHeaderActions>
      {creationState === 'creating' && (
        <div className="markdown-status" role="status">
          Opening {name}
        </div>
      )}
      {creationState === 'failed' && (
        <MarkdownOpenFailure onRetry={() => setAttempt((current) => current + 1)} />
      )}
      {reviewBar}
      <DocumentExportResultDialog
        onClose={() => setExportResult(null)}
        onReveal={onRevealExport}
        result={exportResult}
        revealLabel={revealLabel}
      />
      <LinkFailureNotice failed={linkFailure.failed} onDismiss={linkFailure.dismiss} />
      <div
        className={cn('markdown-crepe', canvasReadOnly && 'markdown-crepe-readonly')}
        data-review-reversed={reviewReversed || undefined}
        ref={hostRef}
      />
      <MermaidBlockPortals registry={mermaidRegistry} />
      {creationState === 'ready' && <WordCount counter={wordCounter} />}
    </div>
  );
}
