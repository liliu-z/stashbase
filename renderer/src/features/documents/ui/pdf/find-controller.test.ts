import type { PDFDocumentProxy } from 'pdfjs-dist';
import { describe, expect, it, vi } from 'vite-plus/test';

import { createPdfFindController, foldPdfText } from './find-controller';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function pdfProxy(
  pages: Record<number, Array<{ str: string; y: number }>>,
  options?: { numPages?: number; pageLoader?: (pageNumber: number) => Promise<never> },
) {
  const numPages = options?.numPages ?? Math.max(...Object.keys(pages).map(Number));
  const getPage = vi.fn(async (pageNumber: number) => {
    if (options?.pageLoader) return options.pageLoader(pageNumber);
    const items = (pages[pageNumber] ?? []).map((entry) => ({
      str: entry.str,
      transform: [1, 0, 0, 1, 0, entry.y],
    }));
    return {
      cleanup: vi.fn(),
      getTextContent: async () => ({ items }),
      getViewport: () => ({ height: 800, width: 600 }),
    };
  });
  return {
    document: { getPage, numPages } as unknown as PDFDocumentProxy,
    getPage,
  };
}

describe('PDF Find text matching', () => {
  it('folds common PDF punctuation and spacing variants', () => {
    expect(foldPdfText('“Plan”\u00a0—\u200bready')).toBe('"Plan" - ready');
  });

  it('locates a match on pdfPage even when earlier scanned pages shift global occurrenceIndex', async () => {
    const onMatch = vi.fn();
    const onLocateStart = vi.fn();
    // Page 1 is scanned/textless (OCR hit in Search, invisible in PDF.js),
    // Page 3 repeats the phrase in TOC, Page 22 holds the target section twice.
    const { document, getPage } = pdfProxy(
      {
        1: [],
        3: [{ str: 'PART 2 - Complete Viva Preparation', y: 700 }],
        22: [
          { str: 'PART 2 - Complete Viva Preparation', y: 600 },
          { str: 'Additional Complete Viva Questions', y: 200 },
        ],
      },
      { numPages: 22 },
    );
    const controller = createPdfFindController(document, onMatch, onLocateStart);

    const firstBodyHit = await controller.locateTarget?.({
      caseSensitive: false,
      line: 250,
      occurrenceIndex: 2,
      pageOccurrenceIndex: 0,
      pdfPage: 22,
      query: 'complete viva',
      wholeWord: false,
    });

    expect(onLocateStart).toHaveBeenCalledOnce();
    expect(getPage).toHaveBeenCalledTimes(1);
    expect(getPage).toHaveBeenCalledWith(22);
    expect(firstBodyHit).toEqual({ current: 1, located: true, total: 2 });
    expect(onMatch).toHaveBeenLastCalledWith({ page: 22, yRatio: 0.25 }, expect.any(Function));

    const secondBodyHit = await controller.locateTarget?.({
      caseSensitive: false,
      line: 290,
      occurrenceIndex: 3,
      pageOccurrenceIndex: 1,
      pdfPage: 22,
      query: 'complete viva',
      wholeWord: false,
    });

    expect(secondBodyHit).toEqual({ current: 2, located: true, total: 2 });
    expect(onMatch).toHaveBeenLastCalledWith({ page: 22, yRatio: 0.75 }, expect.any(Function));

    controller.dispose();
  });

  it('opens the page without choosing another occurrence when the selected one is missing', async () => {
    const onMatch = vi.fn();
    const { document } = pdfProxy({
      1: [{ str: 'Only match on page one', y: 400 }],
    });
    const controller = createPdfFindController(document, onMatch);

    const result = await controller.locateTarget?.({
      caseSensitive: false,
      line: 18,
      occurrenceIndex: 5,
      pageOccurrenceIndex: 3,
      pdfPage: 1,
      query: 'match',
      wholeWord: false,
    });

    expect(result).toEqual({ current: 0, located: true, total: 0 });
    expect(onMatch).toHaveBeenCalledExactlyOnceWith({ page: 1, yRatio: 0 }, expect.any(Function));

    controller.dispose();
  });

  it('opens a valid scanned/OCR page without reporting a missing source', async () => {
    const onMatch = vi.fn();
    const onLocateStart = vi.fn();
    const { document } = pdfProxy({
      1: [],
      2: [{ str: 'Normal intro text', y: 700 }],
      3: [],
    });
    const controller = createPdfFindController(document, onMatch, onLocateStart);

    const result = await controller.locateTarget?.({
      caseSensitive: false,
      line: 40,
      occurrenceIndex: 0,
      pageOccurrenceIndex: 0,
      pdfPage: 3,
      query: 'scanned keyword',
      wholeWord: false,
    });

    expect(onLocateStart).toHaveBeenCalledOnce();
    expect(onMatch).toHaveBeenCalledExactlyOnceWith({ page: 3, yRatio: 0 }, expect.any(Function));
    expect(result).toEqual({ current: 0, located: true, total: 0 });

    controller.dispose();
  });

  it('rejects out-of-range or non-positive pdfPage targets cleanly', async () => {
    const onMatch = vi.fn();
    const onLocateStart = vi.fn();
    const { document, getPage } = pdfProxy({ 1: [], 2: [] });
    const controller = createPdfFindController(document, onMatch, onLocateStart);

    expect(
      await controller.locateTarget?.({
        caseSensitive: false,
        line: 10,
        occurrenceIndex: 0,
        pageOccurrenceIndex: 0,
        pdfPage: 3,
        query: 'complete viva',
        wholeWord: false,
      }),
    ).toEqual({ current: 0, located: false, total: 0 });

    expect(
      await controller.locateTarget?.({
        caseSensitive: false,
        line: 10,
        occurrenceIndex: 0,
        pdfPage: 0,
        query: 'complete viva',
        wholeWord: false,
      }),
    ).toEqual({ current: 0, located: false, total: 0 });

    expect(getPage).not.toHaveBeenCalled();
    expect(onLocateStart).not.toHaveBeenCalled();
    expect(onMatch).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('drops the text-position refinement when a newer search supersedes an in-flight scan', async () => {
    const gate = deferred<never>();
    const onMatch = vi.fn();
    const { document } = pdfProxy(
      { 1: [{ str: 'target phrase', y: 400 }], 2: [{ str: 'target phrase', y: 600 }] },
      {
        numPages: 2,
        pageLoader: async (pageNumber) => {
          if (pageNumber === 1) return gate.promise;
          return {
            cleanup: vi.fn(),
            getTextContent: async () => ({
              items: [{ str: 'target phrase', transform: [1, 0, 0, 1, 0, 600] }],
            }),
            getViewport: () => ({ height: 800, width: 600 }),
          } as never;
        },
      },
    );
    const controller = createPdfFindController(document, onMatch);

    const stale = controller.locateTarget?.({
      caseSensitive: false,
      line: 5,
      occurrenceIndex: 0,
      pageOccurrenceIndex: 0,
      pdfPage: 1,
      query: 'target phrase',
      wholeWord: false,
    });
    const newer = await controller.locateTarget?.({
      caseSensitive: false,
      line: 25,
      occurrenceIndex: 1,
      pageOccurrenceIndex: 0,
      pdfPage: 2,
      query: 'target phrase',
      wholeWord: false,
    });

    gate.resolve({
      cleanup: vi.fn(),
      getTextContent: async () => ({
        items: [{ str: 'target phrase', transform: [1, 0, 0, 1, 0, 400] }],
      }),
      getViewport: () => ({ height: 800, width: 600 }),
    } as never);

    expect(await stale).toEqual({ current: 0, total: 0 });
    expect(newer).toEqual({ current: 1, located: true, total: 1 });
    expect(onMatch.mock.calls.map(([match]) => match)).toEqual([
      { page: 1, yRatio: 0 },
      { page: 2, yRatio: 0 },
      { page: 2, yRatio: 0.25 },
    ]);

    controller.dispose();
  });

  it('falls back to document-wide Find when a target carries no pdfPage', async () => {
    const onMatch = vi.fn();
    const { document } = pdfProxy({
      1: [{ str: 'alpha first', y: 700 }],
      2: [{ str: 'alpha second', y: 400 }],
    });
    const controller = createPdfFindController(document, onMatch);

    expect(
      await controller.locateTarget?.({
        caseSensitive: false,
        occurrenceIndex: 1,
        query: 'alpha',
        wholeWord: false,
      }),
    ).toEqual({ current: 2, located: true, total: 2 });
    expect(onMatch).toHaveBeenCalledWith({ page: 2, yRatio: 0.5 }, expect.any(Function));

    onMatch.mockClear();
    expect(
      await controller.locateTarget?.({
        caseSensitive: false,
        occurrenceIndex: 4,
        query: 'alpha',
        wholeWord: false,
      }),
    ).toEqual({ current: 0, located: false, total: 2 });
    expect(onMatch).not.toHaveBeenCalled();

    controller.dispose();
  });
});
