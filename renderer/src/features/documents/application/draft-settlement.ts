/**
 * Settling the open drafts that a rename, a deletion, a close, or a release
 * has to deal with before it can proceed.
 *
 * These four share one rule: the work in an open editor is never dropped to
 * make an operation succeed. A mutation saves the affected drafts first and
 * holds them locked until it knows its outcome; a close saves the draft or,
 * when there is nothing to save it to, asks the reader instead of quietly
 * refusing. The open set owns which tabs exist, so nothing here decides that
 * on its own: it either settles the work or hands the reader the choice.
 */
import type { StoreApi } from 'zustand/vanilla';

import type { DocumentRuntime } from '@/features/documents/application/document-runtime';
import {
  isDocumentDirty,
  sourceIdentity,
  type DocumentScope,
} from '@/features/documents/domain/document';
import {
  clearDocumentCloseDecision,
  closeDocumentTab,
  openDocumentTab,
  requestDocumentClose,
  type DocumentTabsState,
} from '@/features/documents/domain/tabs';

import type { DocumentQueryScope, DocumentSourcePort } from './ports';

/** What settling a draft needs from the open set it runs inside. */
export interface DraftSettlementContext {
  createQueries: (scope: DocumentScope) => DocumentQueryScope;
  /** Whether the open set has been disposed. Read again after every await. */
  disposed: () => boolean;
  /** The open documents by tab id, as the open set holds them. */
  documents: Map<string, DocumentRuntime>;
  folderPath: string;
  history: { rename(folderPath: string, from: string, to: string): void };
  keep(tabId: string): boolean;
  navigation: { activate(tabId: string | null): void };
  retireChild(tabId: string): void;
  /** A closed tab may still have an HTML form owning its shared data. */
  releaseChild(tabId: string): void;
  /** Refuses the completions of tabs transitions started before this one. */
  retireOperations(): void;
  saveDocuments(documents: Iterable<DocumentRuntime>): Promise<boolean>;
  sourceIds: Map<string, string>;
  store: StoreApi<DocumentTabsState>;
  /** Paths whose last mutation never reported an outcome. */
  uncertainMutations: Set<string>;
}

/** Maximum convergence passes while concurrent edits keep arriving during a multi-document save. */
const MAX_SETTLEMENT_PASSES = 8;

function collectDocumentGroup(documents: Iterable<DocumentRuntime>): DocumentRuntime[] {
  const ordered: DocumentRuntime[] = [];
  const seen = new Set<DocumentRuntime>();
  const add = (doc: DocumentRuntime | null | undefined) => {
    if (!doc || doc.signal.aborted || seen.has(doc)) return;
    seen.add(doc);
    ordered.push(doc);
    const shared = doc.htmlData?.store.getState().document;
    if (shared) add(shared);
  };
  for (const doc of documents) add(doc);
  return ordered;
}

function findUnsettledDocument(documents: readonly DocumentRuntime[]): DocumentRuntime | null {
  for (const doc of documents) {
    if (doc.signal.aborted) continue;
    const editor = doc.store.getState().editor;
    if (!editor) continue;
    if (
      isDocumentDirty(editor) ||
      editor.save.kind === 'conflict' ||
      editor.save.kind === 'merging' ||
      editor.save.kind === 'detached'
    ) {
      return doc;
    }
  }
  return null;
}

function revealDocument(
  context: Pick<DraftSettlementContext, 'store' | 'navigation'>,
  document: DocumentRuntime,
): void {
  const target = document.htmlData?.store.getState().document ?? document;
  context.store.setState((state) =>
    openDocumentTab(state, { id: target.scope.id, source: target.scope.source }, false),
  );
  context.navigation.activate(target.scope.id);
}

export interface SaveOpenDocumentsOptions {
  /** Hold all open documents read-only once the final stability check succeeds. */
  lockOnSuccess?: boolean;
  setReleaseLocked?: (locked: boolean) => void;
  onDetached?: (document: DocumentRuntime) => false;
  disposed?: () => boolean;
  hasUncertainMutations?: () => boolean;
}

/**
 * Save every document in `documents` (including bound shared JSON drafts) and
 * re-verify that the entire group is clean before returning `true`.
 *
 * A single pass over `[A, B]` is not enough: editing `A` while `B` is awaiting
 * its save leaves `A` dirty when the loop ends. Re-settling held edits and
 * checking the whole group closes that race and refuses release if edits never
 * stabilize.
 */
export async function saveOpenDocuments(
  context: Pick<DraftSettlementContext, 'store' | 'navigation'>,
  api: DocumentSourcePort,
  documents: Iterable<DocumentRuntime> | (() => Iterable<DocumentRuntime>),
  options: SaveOpenDocumentsOptions = {},
): Promise<boolean> {
  const select = typeof documents === 'function' ? documents : () => documents;
  const unlock = () => {
    if (options.lockOnSuccess) options.setReleaseLocked?.(false);
  };
  const refuseDetached = (detached: DocumentRuntime): false => {
    unlock();
    if (options.onDetached) return options.onDetached(detached);
    revealDocument(context, detached);
    return false;
  };

  for (let pass = 0; pass < MAX_SETTLEMENT_PASSES; pass += 1) {
    if (options.disposed?.() || options.hasUncertainMutations?.()) {
      unlock();
      return false;
    }
    const before = collectDocumentGroup(select());
    for (const doc of before) doc.settleEdits();
    const live = collectDocumentGroup(select());
    const detachedBefore = live.find(isDetachedDraft);
    if (detachedBefore) return refuseDetached(detachedBefore);

    for (const document of live) {
      if (document.signal.aborted) continue;
      if (!(await document.save(api))) {
        unlock();
        revealDocument(context, document);
        return false;
      }
    }

    if (options.disposed?.() || options.hasUncertainMutations?.()) {
      unlock();
      return false;
    }

    // Lock before the final synchronous check when confirming a release barrier
    // so no input can land between stability verification and host teardown.
    if (options.lockOnSuccess) options.setReleaseLocked?.(true);

    const after = collectDocumentGroup(select());
    for (const doc of after) doc.settleEdits();
    const detachedAfter = after.find(isDetachedDraft);
    if (detachedAfter) return refuseDetached(detachedAfter);

    const unsettled = findUnsettledDocument(after);
    if (!unsettled) return true;

    // A new edit or conflict landed while another document was saving.
    // Unlock so the next pass (or the reader, on refusal) can proceed cleanly.
    unlock();
    if (pass === MAX_SETTLEMENT_PASSES - 1) {
      revealDocument(context, unsettled);
      return false;
    }
  }

  unlock();
  return false;
}

/**
 * Runs `operation` against `path`, answering whether it completed. The
 * operation reports the new path of a rename, `null` for a deletion, and
 * `undefined` when its outcome is unknown.
 */
export async function mutateOpenSources(
  context: DraftSettlementContext,
  path: string,
  operation: () => Promise<string | null | undefined>,
): Promise<boolean> {
  const {
    createQueries,
    documents,
    folderPath,
    history,
    keep,
    navigation,
    retireChild,
    retireOperations,
    saveDocuments,
    sourceIds,
    store,
    uncertainMutations,
  } = context;
  if (context.disposed()) return false;
  if (
    [...uncertainMutations].some(
      (p) => p !== path && (p.startsWith(`${path}/`) || path.startsWith(`${p}/`)),
    )
  )
    return false;
  const affected = [...documents.values()].filter(
    (document) =>
      document.scope.source.folderPath === folderPath &&
      (document.scope.source.path === path || document.scope.source.path.startsWith(`${path}/`)),
  );
  for (const document of affected) {
    keep(document.scope.id);
    document.setMutationPending(true);
  }
  try {
    if (!(await saveDocuments(affected)) || context.disposed()) return false;
    const destination = await operation();
    if (destination === undefined) {
      uncertainMutations.add(path);
      return false;
    }
    uncertainMutations.delete(path);
    if (context.disposed()) return false;
    for (const document of affected) {
      const { id, source } = document.scope;
      if (destination === null) {
        retireChild(id);
        store.setState((state) => closeDocumentTab(state, id));
      } else {
        sourceIds.delete(sourceIdentity(source));
        document.rebind(
          { ...source, path: destination + source.path.slice(path.length) },
          createQueries,
        );
        sourceIds.set(sourceIdentity(document.scope.source), id);
      }
    }
    if (destination !== null) {
      store.setState((state) => ({
        ...state,
        tabs: state.tabs.map((tab) => ({
          ...tab,
          source: documents.get(tab.id)?.scope.source ?? tab.source,
        })),
      }));
      history.rename(folderPath, path, destination);
    }
    navigation.activate(store.getState().activeTabId);
    retireOperations();
    return true;
  } finally {
    if (!uncertainMutations.has(path))
      for (const document of affected) document.setMutationPending(false);
  }
}

/**
 * Whether this document holds work whose file is gone. Closing it would drop
 * the text and no save can settle it first, which is what separates it from an
 * ordinary dirty draft.
 */
export function isDetachedDraft(document: DocumentRuntime): boolean {
  const editor = document.store.getState().editor;
  return editor !== null && editor.save.kind === 'detached' && isDocumentDirty(editor);
}

/**
 * Drops a tab and the document behind it, then hands the next tab to
 * navigation. Nothing here settles a save: every caller has already decided
 * what happens to the work.
 */
export function dropSettledTab(
  context: DraftSettlementContext,
  tabId: string,
  discard = false,
): void {
  if (discard) context.retireChild(tabId);
  else context.releaseChild(tabId);
  context.store.setState((state) => closeDocumentTab(state, tabId));
  context.navigation.activate(context.store.getState().activeTabId);
  context.retireOperations();
}

/**
 * Refuses whatever asked to settle this tab and puts the question to the
 * reader instead, with the tab in front of them. Answers `false` so a caller
 * can return it as its own refusal.
 */
export function askAboutDraft(context: DraftSettlementContext, tabId: string): false {
  const document = context.documents.get(tabId);
  if (document)
    context.store.setState((state) =>
      openDocumentTab(state, { id: tabId, source: document.scope.source }, false),
    );
  context.store.setState((state) => requestDocumentClose(state, tabId));
  context.navigation.activate(tabId);
  return false;
}

/**
 * Closes the tab a standing question is about, dropping its draft. Retiring
 * the child aborts its reads and refuses any save still in flight, so nothing
 * lands under the closed tab.
 */
export function closeDecidedTab(context: DraftSettlementContext): boolean {
  const decision = context.store.getState().closeDecision;
  if (context.disposed() || !decision || !context.documents.has(decision.tabId)) {
    context.store.setState((state) => clearDocumentCloseDecision(state));
    return false;
  }
  dropSettledTab(context, decision.tabId, true);
  return true;
}
