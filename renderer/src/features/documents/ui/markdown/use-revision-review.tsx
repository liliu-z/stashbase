/**
 * The Markdown surface's half of an inline revision review: it opens the
 * review the document runtime holds, reports the pending count back, and
 * renders the header bar while one is open.
 *
 * The runtime drives this rather than the component deciding for itself, so
 * the developer harness and a turn review reach the editor through one
 * entry. A rebuilt editor holds no review, so a review the document still has
 * is reopened on the new one.
 */
import type { CrepeBuilder } from '@milkdown/crepe/builder';
import { useCallback, useEffect, useRef, type ReactNode } from 'react';

import { splitLeadingYamlFrontmatter } from '@/features/documents/domain/markdown';
import type { DocumentRevision } from '@/features/documents/domain/revision';

import { MarkdownReviewBar } from './review-bar';
import { attachRevisionReview, type RevisionSurface } from './revision-adapter';

/** What the surface needs from the document runtime, and what it reports back
 *  to it. One bundle rather than separate props, so the surface between the
 *  runtime and the editor is named in one place. */
export interface RevisionBinding {
  /** How many changes the diff plugin still has pending, reported upward from
   *  the one place that knows. */
  onPending(reviewId: string, pending: number): void;
  /** The review to open, driven from the document runtime so the developer
   *  harness and a turn review reach the editor through one entry. */
  state: DocumentRevision;
}

export interface RevisionReviewBinding {
  /** True while a review holds the document, which is also what stops a
   *  background reconcile replacing the text that review describes. */
  active: boolean;
  /** True while a turn review is open. It runs the plugin in reverse, so the
   *  turn's own text is what the plugin marks as a deletion, and the surface
   *  swaps the two colours back. */
  reversed: boolean;
  /** Registers the review plugins on a freshly built editor, before it is
   *  created. Answers the release to run when that editor goes away. Stable
   *  across renders, so the effect that builds the editor can depend on it
   *  without rebuilding one. */
  attach(editor: CrepeBuilder): () => void;
  bar: ReactNode;
}

export function useRevisionReview({
  creationState,
  locked,
  onRestoreBefore,
  onReviewBefore,
  revision,
}: {
  creationState: 'creating' | 'failed' | 'ready';
  /** True when the underlying document cannot be persisted right now, distinct
   *  from Reading mode which only locks freehand typing. */
  locked: boolean;
  /** Restores the exact pre-turn body when Undo all is pressed with no
   *  individual changes kept, avoiding serializer reformatting. */
  onRestoreBefore?(beforeBody: string, clearReview: () => void): boolean;
  /** Supplies the pre-turn body while a review is open so individual Undo
   *  clicks can also keep original block Markdown. */
  onReviewBefore?(beforeBody: string | null): void;
  revision: RevisionBinding;
}): RevisionReviewBinding {
  const surfaceRef = useRef<RevisionSurface | null>(null);
  const openIdRef = useRef<string | null>(null);
  const beforeBodyRef = useRef<string | null>(null);
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  // Held in refs so a caller building a fresh bundle every render does not
  // rebuild the editor or restart the review it holds.
  const reportRef = useRef(revision.onPending);
  reportRef.current = revision.onPending;
  const restoreRef = useRef(onRestoreBefore);
  restoreRef.current = onRestoreBefore;
  const reviewBeforeRef = useRef(onReviewBefore);
  reviewBeforeRef.current = onReviewBefore;
  const state = revision.state;

  const attach = useCallback((editor: CrepeBuilder) => {
    openIdRef.current = null;
    beforeBodyRef.current = null;
    const surface = attachRevisionReview(
      editor,
      (pending) => {
        const reviewId = openIdRef.current;
        if (reviewId !== null) reportRef.current(reviewId, pending);
      },
      () => !lockedRef.current,
    );
    surfaceRef.current = surface;
    return () => {
      if (surfaceRef.current !== surface) return;
      surfaceRef.current = null;
    };
  }, []);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || creationState !== 'ready') return;
    surface.syncWritable();
  }, [creationState, locked]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || creationState !== 'ready') return;
    if (state.kind === 'idle') {
      if (openIdRef.current === null) return;
      openIdRef.current = null;
      beforeBodyRef.current = null;
      surface.clear();
      return;
    }
    if (openIdRef.current === state.review.id) return;
    openIdRef.current = state.review.id;
    const beforeBody = splitLeadingYamlFrontmatter(state.review.before).body;
    beforeBodyRef.current = beforeBody;
    reviewBeforeRef.current?.(beforeBody);
    surface.start(beforeBody);
  }, [creationState, state]);

  const undoAll = () => {
    if (lockedRef.current) return;
    const surface = surfaceRef.current;
    if (!surface) return;
    const beforeBody = beforeBodyRef.current;
    if (
      beforeBody !== null &&
      !surface.hasKeptChanges() &&
      restoreRef.current?.(beforeBody, () => surface.clear())
    ) {
      return;
    }
    surface.undoAll();
  };

  return {
    active: state.kind !== 'idle',
    attach,
    bar:
      state.kind === 'reviewing' ? (
        <MarkdownReviewBar
          onUndoAll={undoAll}
          onKeepAll={() => surfaceRef.current?.clear()}
          pending={state.pending}
          undoDisabled={locked}
        />
      ) : null,
    reversed: state.kind !== 'idle',
  };
}
