/**
 * Floating "Ask agent" action pill anchored to a reader's text selection inside
 * read-only document viewers (PDF, DOCX, PPTX, and future viewers).
 *
 * Works across both light DOM and open ShadowRoot trees (such as paginated
 * DOCX sheets), clamps within the viewer pane, flips below the selection near
 * the top edge, and stays quiet while dragging or scrolling.
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

import type { DocumentSelection } from '@/features/documents/domain/selection';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { PASSAGE_QUOTE_LIMIT, type PassageLocation } from '@/shared/domain/passage';
import type { SourceReference } from '@/shared/domain/source-reference';
import { clamp } from '@/shared/utils/clamp';

export interface SelectionAskPopoverProps {
  /** Selectable content root (light DOM or inside an open ShadowRoot). */
  container: HTMLElement | null;
  /** Positioned ancestor inside which the floating pill is rendered and clamped. */
  viewerRef: RefObject<HTMLElement | null>;
  /** Optional scroll container whose scroll events dismiss stale placement. */
  scrollerRef?: RefObject<HTMLElement | null> | undefined;
  /** Source bound to the emitted DocumentSelection. */
  source: SourceReference;
  /** Absent when no Agent sits beside the document; renders nothing. */
  onAskAgent?: ((selection: DocumentSelection) => void) | undefined;
  /** Return false to ignore a selection (e.g. inside viewer chrome). */
  acceptRange?: ((range: Range) => boolean) | undefined;
  /** Extract structured location metadata (page, slide, section) for the range. */
  extractLocation?: ((range: Range) => PassageLocation | undefined) | undefined;
  /** Normalize selected text before sending (e.g. cleaning PDF soft wraps). */
  formatText?: ((raw: string, range: Range) => string) | undefined;
}

interface FloatingSelection {
  left: number;
  placement: 'above' | 'below';
  top: number;
  text: string;
  location?: PassageLocation | undefined;
  tooLong: boolean;
}

type ShadowSelectionHost = ShadowRoot & {
  getSelection?: () => Selection | null;
};

type ComposedSelection = Selection & {
  getComposedRanges?: (options?: { shadowRoots?: ShadowRoot[] }) => StaticRange[];
};

const POPOVER_GAP = 8;
const POPOVER_HEIGHT = 32;
const EDGE_PADDING = 56;

function resolveSelectionInContainer(container: HTMLElement): {
  range: Range;
  text: string;
} | null {
  const doc = container.ownerDocument;
  const root = container.getRootNode();
  const docSelection = doc.getSelection();

  if (root instanceof ShadowRoot) {
    const shadowSelection = (root as ShadowSelectionHost).getSelection?.() ?? null;
    if (shadowSelection && !shadowSelection.isCollapsed && shadowSelection.rangeCount > 0) {
      const range = shadowSelection.getRangeAt(0);
      if (container.contains(range.startContainer) && container.contains(range.endContainer)) {
        const text = shadowSelection.toString() || range.toString();
        return { range, text };
      }
    }

    const composed = (docSelection as ComposedSelection | null)?.getComposedRanges?.({
      shadowRoots: [root],
    });
    const first = composed?.[0];
    if (
      first &&
      !first.collapsed &&
      container.contains(first.startContainer) &&
      container.contains(first.endContainer)
    ) {
      const range = doc.createRange();
      range.setStart(first.startContainer, first.startOffset);
      range.setEnd(first.endContainer, first.endOffset);
      const text = shadowSelection?.toString() || range.toString();
      return { range, text };
    }
  }

  if (!docSelection || docSelection.isCollapsed || docSelection.rangeCount === 0) return null;
  const range = docSelection.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
    return null;
  }
  const text = docSelection.toString() || range.toString();
  return { range, text };
}

function selectionRect(range: Range): DOMRect | null {
  const rect = range.getBoundingClientRect();
  if (rect.width > 0 || rect.height > 0) return rect;
  const rects = range.getClientRects();
  for (let i = 0; i < rects.length; i += 1) {
    const candidate = rects[i];
    if (candidate && (candidate.width > 0 || candidate.height > 0)) return candidate;
  }
  return null;
}

function clearSelection(container: HTMLElement): void {
  const doc = container.ownerDocument;
  const root = container.getRootNode();
  if (root instanceof ShadowRoot) {
    (root as ShadowSelectionHost).getSelection?.()?.removeAllRanges();
  }
  doc.getSelection()?.removeAllRanges();
}

export function SelectionAskPopover({
  acceptRange,
  container,
  extractLocation,
  formatText,
  onAskAgent,
  scrollerRef,
  source,
  viewerRef,
}: SelectionAskPopoverProps) {
  const shape = useShape();
  const [floating, setFloating] = useState<FloatingSelection | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const pointerDownRef = useRef(false);
  const latestRef = useRef({ acceptRange, extractLocation, formatText, onAskAgent, source });
  latestRef.current = { acceptRange, extractLocation, formatText, onAskAgent, source };

  const syncSelection = useCallback(() => {
    if (!container || !latestRef.current.onAskAgent) {
      setFloating(null);
      return;
    }
    const viewer = viewerRef.current;
    if (!viewer) {
      setFloating(null);
      return;
    }
    const resolved = resolveSelectionInContainer(container);
    if (!resolved) {
      setFloating(null);
      return;
    }
    const { range, text: rawText } = resolved;
    if (latestRef.current.acceptRange && !latestRef.current.acceptRange(range)) {
      setFloating(null);
      return;
    }
    const formatted = (
      latestRef.current.formatText ? latestRef.current.formatText(rawText, range) : rawText
    ).trim();
    if (!formatted) {
      setFloating(null);
      return;
    }
    const rect = selectionRect(range);
    const viewerRect = viewer.getBoundingClientRect();
    if (!rect || (viewerRect.width === 0 && viewerRect.height === 0)) {
      // Fallback placement when layout geometry is unavailable (e.g. headless DOM tests).
      setFloating({
        left: Math.max(EDGE_PADDING, viewerRect.width / 2),
        location: latestRef.current.extractLocation?.(range),
        placement: 'above',
        text: formatted,
        tooLong: formatted.length > PASSAGE_QUOTE_LIMIT,
        top: POPOVER_HEIGHT + POPOVER_GAP,
      });
      return;
    }
    // Hide if selection has scrolled completely outside the visible viewer pane.
    if (rect.bottom < viewerRect.top || rect.top > viewerRect.bottom) {
      setFloating(null);
      return;
    }
    const center = rect.left + rect.width / 2 - viewerRect.left;
    const minLeft = Math.min(EDGE_PADDING, viewerRect.width / 2);
    const maxLeft = Math.max(minLeft, viewerRect.width - EDGE_PADDING);
    const left = clamp(center, minLeft, maxLeft);
    const topAbove = rect.top - viewerRect.top - POPOVER_GAP;
    const placeBelow = topAbove < POPOVER_HEIGHT + POPOVER_GAP;
    const top = placeBelow
      ? clamp(
          rect.bottom - viewerRect.top + POPOVER_GAP,
          POPOVER_GAP,
          viewerRect.height - POPOVER_GAP,
        )
      : topAbove;
    setFloating({
      left,
      location: latestRef.current.extractLocation?.(range),
      placement: placeBelow ? 'below' : 'above',
      text: formatted,
      tooLong: formatted.length > PASSAGE_QUOTE_LIMIT,
      top,
    });
  }, [container, viewerRef]);

  useEffect(() => {
    if (!container || !onAskAgent) return;
    const doc = container.ownerDocument;
    const scroller = scrollerRef?.current ?? null;
    let frame = 0;

    const scheduleSync = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        syncSelection();
      });
    };

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      pointerDownRef.current = true;
      setFloating(null);
    };

    const onPointerUp = () => {
      const wasDown = pointerDownRef.current;
      pointerDownRef.current = false;
      if (wasDown) scheduleSync();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFloating(null);
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Escape') return;
      if (event.shiftKey || event.key === 'a' || event.key === 'A') {
        scheduleSync();
      }
    };

    const onSelectionChange = () => {
      if (pointerDownRef.current) return;
      scheduleSync();
    };

    const onScroll = () => setFloating(null);

    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('pointerup', onPointerUp, true);
    doc.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('keyup', onKeyUp, true);
    doc.addEventListener('selectionchange', onSelectionChange);
    scroller?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('pointerup', onPointerUp, true);
      doc.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('keyup', onKeyUp, true);
      doc.removeEventListener('selectionchange', onSelectionChange);
      scroller?.removeEventListener('scroll', onScroll);
    };
  }, [container, onAskAgent, scrollerRef, syncSelection]);

  if (!container || !floating || !onAskAgent) return null;

  return (
    <div
      aria-label="Selection actions"
      className={cn(
        'pointer-events-auto absolute z-30 flex items-center border border-border bg-surface-1 p-1 shadow-surface-3',
        shape.chip,
      )}
      ref={popoverRef}
      role="group"
      style={{
        left: `${floating.left}px`,
        top: `${floating.top}px`,
        transform: floating.placement === 'above' ? 'translate(-50%, -100%)' : 'translate(-50%, 0)',
      }}
    >
      {floating.tooLong ? (
        <span
          className="px-2 py-0.5 text-ui-12 whitespace-nowrap text-muted-foreground"
          role="status"
        >
          Selection too long
        </span>
      ) : (
        <button
          className={cn(
            'cursor-pointer px-2 py-0.5 text-ui-12 font-medium whitespace-nowrap text-foreground transition-colors duration-fast outline-none hover:bg-hover',
            shape.chip,
            focusRing(),
          )}
          onClick={() => {
            const { onAskAgent: ask, source: currentSource } = latestRef.current;
            ask?.({
              ...(floating.location ? { location: floating.location } : {}),
              markdown: floating.text,
              source: currentSource,
            });
            setFloating(null);
            if (container) clearSelection(container);
          }}
          onPointerDown={(event) => {
            event.preventDefault();
          }}
          type="button"
        >
          Ask agent
        </button>
      )}
    </div>
  );
}
