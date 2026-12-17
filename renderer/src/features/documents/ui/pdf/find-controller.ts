/** Owns PDF.js document Find scanning and page-scoped search-target location. */
import type { PDFDocumentProxy } from 'pdfjs-dist';

import type {
  DocumentFindController,
  FindMatchInfo,
  FindOptions,
  LocateTargetResult,
} from '@/features/documents/application/navigation-runtime';
import { findTextMatches } from '@/features/documents/domain/find-text';
import type { DocumentSearchTarget } from '@/features/documents/domain/location';
import { clamp } from '@/shared/utils/clamp';

export interface PdfFindMatch {
  page: number;
  yRatio: number;
}

export function foldPdfText(value: string): string {
  return value
    .replace(/[‐-―−]/gu, '-')
    .replace(/[‘’]/gu, "'")
    .replace(/[“”]/gu, '"')
    .replace(/[\u00a0\u200b]/gu, ' ');
}

async function scanPage(
  document: PDFDocumentProxy,
  pageNumber: number,
  query: string,
  options: FindOptions,
): Promise<PdfFindMatch[]> {
  let page: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | null = null;
  try {
    page = await document.getPage(pageNumber);
    const content = await page.getTextContent();
    const items = content.items.filter(
      (item): item is Extract<(typeof content.items)[number], { str: string }> => 'str' in item,
    );
    const starts: Array<{ offset: number; y: number }> = [];
    let text = '';
    for (const item of items) {
      if (text && !/\s$/u.test(text) && !/^\s/u.test(item.str)) text += ' ';
      starts.push({ offset: text.length, y: Number(item.transform[5] ?? 0) });
      text += item.str.replace(/\s+/gu, ' ');
    }
    const viewport = page.getViewport({ scale: 1 });
    const matched = findTextMatches(foldPdfText(text), foldPdfText(query).trim(), options);
    const matches: PdfFindMatch[] = [];
    for (const { from: offset } of matched) {
      let item: (typeof starts)[number] | undefined;
      for (const candidate of starts) {
        if (candidate.offset > offset) break;
        item = candidate;
      }
      const yRatio = item ? clamp(1 - item.y / viewport.height, 0, 1) : 0;
      matches.push({ page: pageNumber, yRatio });
    }
    return matches;
  } catch {
    // A damaged page does not make the rest of the document unsearchable.
    return [];
  } finally {
    page?.cleanup();
  }
}

async function scanDocument(
  document: PDFDocumentProxy,
  query: string,
  options: FindOptions,
  cancelled: () => boolean,
): Promise<PdfFindMatch[]> {
  const matches: PdfFindMatch[] = [];
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    if (cancelled()) return [];
    const pageMatches = await scanPage(document, pageNumber, query, options);
    if (cancelled()) return [];
    matches.push(...pageMatches);
  }
  return matches;
}

/** Coordinates PDF.js document Find and direct search-target page navigation. */
export function createPdfFindController(
  document: PDFDocumentProxy,
  onScroll: (match: PdfFindMatch, isCurrent: () => boolean) => void,
  onLocateStart?: () => void,
): DocumentFindController & { dispose(): void } {
  let disposed = false;
  let generation = 0;
  let matches: PdfFindMatch[] = [];
  let current = -1;
  const isCurrent = (request: number) => !disposed && request === generation;
  const scroll = (match: PdfFindMatch, request: number) =>
    onScroll(match, () => isCurrent(request));
  const report = (): FindMatchInfo => ({
    current: current < 0 ? 0 : current + 1,
    total: matches.length,
  });
  const rebuild = async (query: string, options: FindOptions, select: boolean) => {
    const request = ++generation;
    const found = await scanDocument(document, query, options, () => !isCurrent(request));
    if (!isCurrent(request)) return { current: 0, total: 0 };
    matches = found;
    current = matches.length > 0 ? 0 : -1;
    const first = matches[current];
    if (select && first) scroll(first, request);
    return report();
  };
  const locateTarget = async (target: DocumentSearchTarget): Promise<LocateTargetResult> => {
    const request = ++generation;

    if (target.pdfPage !== undefined) {
      if (
        !Number.isSafeInteger(target.pdfPage) ||
        target.pdfPage < 1 ||
        target.pdfPage > document.numPages
      ) {
        matches = [];
        current = -1;
        return { current: 0, located: false, total: 0 };
      }

      onLocateStart?.();
      scroll({ page: target.pdfPage, yRatio: 0 }, request);
      const pageMatches = await scanPage(document, target.pdfPage, target.query, target);
      if (!isCurrent(request)) return { current: 0, total: 0 };

      const index = target.pageOccurrenceIndex ?? 0;
      const selected = Number.isSafeInteger(index) ? pageMatches[index] : undefined;
      if (!selected) {
        // Prepared text may contain occurrences the PDF text layer cannot locate.
        matches = [];
        current = -1;
        return { current: 0, located: true, total: 0 };
      }

      matches = pageMatches;
      current = index;
      scroll(selected, request);
      return { current: index + 1, located: true, total: pageMatches.length };
    }

    const found = await scanDocument(document, target.query, target, () => !isCurrent(request));
    if (!isCurrent(request)) return { current: 0, total: 0 };

    matches = found;
    if (found.length > 0 && target.occurrenceIndex >= 0 && target.occurrenceIndex < found.length) {
      onLocateStart?.();
      current = target.occurrenceIndex;
      const selected = found[current];
      if (selected) scroll(selected, request);
      return { current: current + 1, located: true, total: found.length };
    }

    current = -1;
    return { current: 0, located: false, total: found.length };
  };
  const step = (direction: 1 | -1) => {
    if (matches.length === 0) return report();
    current = (current + direction + matches.length) % matches.length;
    const active = matches[current];
    if (active) scroll(active, generation);
    return report();
  };
  return {
    close() {
      generation += 1;
      matches = [];
      current = -1;
    },
    dispose() {
      disposed = true;
      generation += 1;
      matches = [];
    },
    locateTarget,
    next: () => step(1),
    previous: () => step(-1),
    restoreQuery: (query, options) => rebuild(query, options, false),
    setQuery: (query, options) => rebuild(query, options, true),
  };
}
