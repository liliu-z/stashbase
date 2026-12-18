/**
 * Find controller for structured PPTX slide previews.
 * Uses CSS custom highlights over live DOM prose and supports jumping directly
 * to a slide number from project keyword search hits.
 */
import type {
  DocumentFindController,
  FindMatchInfo,
  FindOptions,
  LocateTargetResult,
} from '@/features/documents/application/navigation-runtime';
import type { DocumentSearchTarget } from '@/features/documents/domain/location';
import {
  createMarkdownFindController,
  type DisposableDocumentFindController,
} from '@/features/documents/ui/markdown/find-controller';

function isPptxContentRange(range: Range): boolean {
  const node = range.startContainer;
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return !element?.closest('[data-pptx-chrome="true"]');
}

function slideNumberOfElement(element: Element | null): number | null {
  const section = element?.closest<HTMLElement>('[data-slide-number]');
  if (!section) return null;
  const value = Number(section.dataset.slideNumber);
  return Number.isInteger(value) && value > 0 ? value : null;
}

export function createPptxFindController(
  root: HTMLElement,
  scroller: HTMLElement,
): DisposableDocumentFindController {
  const base = createMarkdownFindController(root, scroller, isPptxContentRange);

  const locateOnSlide = (target: DocumentSearchTarget): LocateTargetResult => {
    const slideNumber = target.slide;
    if (!slideNumber) {
      return base.locateTarget
        ? (base.locateTarget(target) as LocateTargetResult)
        : (base.setQuery(target.query, target) as LocateTargetResult);
    }
    const section = root.querySelector<HTMLElement>(`[data-slide-number="${slideNumber}"]`);
    if (!section) return { current: 0, located: false, total: 0 };

    const info = base.setQuery(target.query, target) as FindMatchInfo;
    if (info.total === 0) {
      section.scrollIntoView({ block: 'start' });
      return { current: 0, located: true, total: 0 };
    }

    // Walk through matches until we hit the requested occurrence within `slideNumber`.
    const wanted = Math.max(0, target.pageOccurrenceIndex ?? 0);
    let seenOnSlide = 0;
    const total = info.total;
    const findSlideOfCurrent = (): number | null => {
      const env = root.ownerDocument.defaultView as
        | (Window & {
            CSS?: { highlights?: Map<string, Iterable<Range>> };
          })
        | null;
      const activeHighlight = env?.CSS?.highlights?.get('stashbase-document-find-current');
      if (!activeHighlight) return null;
      for (const range of activeHighlight) {
        const node = range.startContainer;
        const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
        return slideNumberOfElement(el);
      }
      return null;
    };

    let currentInfo = info;
    for (let step = 0; step < total; step += 1) {
      if (step > 0) currentInfo = base.next() as FindMatchInfo;
      if (findSlideOfCurrent() === slideNumber) {
        if (seenOnSlide === wanted) {
          return { ...currentInfo, located: true };
        }
        seenOnSlide += 1;
      }
    }

    section.scrollIntoView({ block: 'start' });
    return { ...currentInfo, located: true };
  };

  const restoreQuery = base.restoreQuery;
  const controller: DocumentFindController & { dispose(): void } = {
    close: () => base.close(),
    dispose: () => base.dispose(),
    locateTarget: (target) => locateOnSlide(target),
    next: () => base.next(),
    previous: () => base.previous(),
    ...(restoreQuery
      ? { restoreQuery: (query: string, options: FindOptions) => restoreQuery(query, options) }
      : {}),
    setQuery: (query: string, options: FindOptions) => base.setQuery(query, options),
  };
  return controller;
}
