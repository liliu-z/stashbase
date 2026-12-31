import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createDocumentRuntime } from '@/features/documents/application/document-runtime';
import {
  createDocumentNavigationRuntime,
  SEARCH_NOTICES,
} from '@/features/documents/application/navigation-runtime';
import type { DocumentAsset } from '@/features/documents/application/ports';
import type { DocumentSelection } from '@/features/documents/domain/selection';
import { documentQueryScope } from '@/test/fakes/documents';

const loaderHarness = vi.hoisted(() => ({
  /** Rejects the next open, so the failure panel can be asserted. */
  failure: null as string | null,
  loads: 0,
  numPages: 3,
  pageTexts: {} as Record<number, Array<{ str: string; y: number }>>,
  beforeText: null as ((pageNumber: number) => Promise<void> | undefined) | null,
}));

vi.mock('./loader', () => ({
  openPdfDocument: () => {
    loaderHarness.loads += 1;
    const document = {
      destroy: async () => undefined,
      getPage: async (pageNumber: number) => ({
        cleanup: () => undefined,
        getTextContent: async () => {
          await loaderHarness.beforeText?.(pageNumber);
          return {
            items: (loaderHarness.pageTexts[pageNumber] ?? []).map((entry) => ({
              str: entry.str,
              transform: [1, 0, 0, 1, 0, entry.y],
            })),
          };
        },
        getViewport: () => ({ height: 792, width: 612 }),
      }),
      numPages: loaderHarness.numPages,
    };
    return {
      destroy: async () => undefined,
      promise: loaderHarness.failure
        ? Promise.reject(new Error(loaderHarness.failure))
        : Promise.resolve(document),
    };
  },
}));

// The page canvas needs a real pdf.js render pipeline; the viewer's own
// behaviour is the toolbar, the page marker, and the remembered page.
vi.mock('./page', () => ({
  PdfPage: ({ pageNumber }: { pageNumber: number }) => (
    <div aria-label={`Page ${pageNumber}`} data-page={pageNumber} role="group">
      <div className="stashbase-pdf-text-layer">
        <span>{`Page ${pageNumber} selectable text`}</span>
      </div>
    </div>
  ),
}));

const { PdfDocument } = await import('./document');

const runtimes: ReturnType<typeof createDocumentRuntime>[] = [];
const navigations: ReturnType<typeof createDocumentNavigationRuntime>[] = [];

afterEach(() => {
  cleanup();
  loaderHarness.failure = null;
  loaderHarness.loads = 0;
  loaderHarness.numPages = 3;
  loaderHarness.pageTexts = {};
  loaderHarness.beforeText = null;
  for (const runtime of runtimes.splice(0)) runtime.dispose();
  for (const navigation of navigations.splice(0)) navigation.dispose();
});

const resource: DocumentAsset = { kind: 'source', url: 'blob:paper', version: 'v1' };

function renderPdf(
  pdfPage = 1,
  beforeClaim?: (navigation: ReturnType<typeof createDocumentNavigationRuntime>) => void,
  onAskAgent?: (selection: DocumentSelection) => void,
) {
  const source = { folderPath: '/project/notes', path: 'paper.pdf' };
  const runtime = createDocumentRuntime({
    activeFolderPath: '/project/notes',
    generation: 1,
    id: 'tab-1',
    queries: documentQueryScope(),
    source,
  });
  runtimes.push(runtime);
  runtime.setPdfPage(pdfPage);
  const navigation = createDocumentNavigationRuntime('tab-1');
  navigations.push(navigation);
  beforeClaim?.(navigation);
  render(
    <PdfDocument
      name="paper.pdf"
      navigation={navigation}
      onAskAgent={onAskAgent}
      resource={resource}
      runtime={runtime}
    />,
  );
  return { navigation, runtime };
}

describe('PDF document viewer', () => {
  it('names the file while the document is still opening', () => {
    renderPdf();
    expect(screen.getByText('Loading paper.pdf')).not.toBeNull();
  });

  it('reports why a PDF could not be opened and reopens it on retry', async () => {
    loaderHarness.failure = 'The PDF is encrypted.';
    renderPdf();

    // PDF.js says why in developer terms; the reader gets one sentence.
    expect((await screen.findByRole('alert')).textContent).toBe('The PDF could not be opened.');
    expect(screen.getByText('Could not open paper.pdf')).not.toBeNull();

    loaderHarness.failure = null;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('region', { name: 'paper.pdf pages' });
    expect(loaderHarness.loads).toBe(2);
  });

  it('renders one page per document page with the total beside the current one', async () => {
    await renderPdf().runtime;
    await screen.findByRole('region', { name: 'paper.pdf pages' });

    expect(screen.getAllByRole('group', { name: /^Page \d+$/u })).toHaveLength(3);
    expect(screen.getByLabelText('of 3 pages').textContent).toBe('/ 3');
    expect(screen.getByRole('group', { name: 'Zoom controls' })).not.toBeNull();
  });

  it('restores the page the document runtime remembers', async () => {
    const { runtime } = renderPdf(2);
    await screen.findByRole('region', { name: 'paper.pdf pages' });

    await waitFor(() => expect(runtime.store.getState().pdfPage).toBe(2));
  });

  it('claims Find for its tab once the document is open', async () => {
    const { navigation } = renderPdf();
    await screen.findByRole('region', { name: 'paper.pdf pages' });

    await waitFor(() => expect(navigation.store.getState().find.available).toBe(true));
  });

  it('opens the target page before its text is ready or the saved reading position is restored', async () => {
    loaderHarness.numPages = 22;
    loaderHarness.pageTexts = {
      1: [],
      3: [{ str: 'PART 2 - Complete Viva Preparation', y: 700 }],
      22: [{ str: 'PART 2 - Complete Viva Preparation', y: 500 }],
    };
    let releaseText!: () => void;
    const pendingText = new Promise<void>((resolve) => {
      releaseText = resolve;
    });
    loaderHarness.beforeText = (pageNumber) => (pageNumber === 22 ? pendingText : undefined);

    const { navigation, runtime } = renderPdf(5, (nav) => {
      nav.requestSearch('tab-1', {
        caseSensitive: false,
        line: 250,
        occurrenceIndex: 2,
        pageOccurrenceIndex: 0,
        pdfPage: 22,
        query: 'complete viva',
        wholeWord: false,
      });
    });

    try {
      await screen.findByRole('region', { name: 'paper.pdf pages' });
      await waitFor(() => expect(runtime.store.getState().pdfPage).toBe(22));
      expect(navigation.store.getState().searchNotice).toBe(SEARCH_NOTICES.match.locating);
    } finally {
      await act(async () => releaseText());
    }
    expect(navigation.store.getState().searchNotice).toBeNull();
    expect(navigation.store.getState().find).toMatchObject({ current: 1, total: 1 });
  });

  it('stays on a scanned OCR page match without showing a missing-source notice', async () => {
    loaderHarness.numPages = 4;
    loaderHarness.pageTexts = {
      1: [{ str: 'Intro text', y: 700 }],
      2: [{ str: 'Contents', y: 700 }],
      3: [],
      4: [{ str: 'Appendix', y: 700 }],
    };

    const { navigation, runtime } = renderPdf(1, (nav) => {
      nav.requestSearch('tab-1', {
        caseSensitive: false,
        line: 42,
        occurrenceIndex: 0,
        pageOccurrenceIndex: 0,
        pdfPage: 3,
        query: 'scanned receipt token',
        wholeWord: false,
      });
    });

    await screen.findByRole('region', { name: 'paper.pdf pages' });
    await waitFor(() => expect(runtime.store.getState().pdfPage).toBe(3));
    expect(navigation.store.getState().searchNotice).toBeNull();
    expect(navigation.store.getState().find).toMatchObject({ current: 0, total: 0 });
  });

  it('reports missing when the requested pdfPage exceeds the loaded document page count', async () => {
    loaderHarness.numPages = 3;
    const { navigation, runtime } = renderPdf(2, (nav) => {
      nav.requestSearch('tab-1', {
        caseSensitive: false,
        line: 400,
        occurrenceIndex: 0,
        pageOccurrenceIndex: 0,
        pdfPage: 22,
        query: 'complete viva',
        wholeWord: false,
      });
    });

    await screen.findByRole('region', { name: 'paper.pdf pages' });
    await waitFor(() =>
      expect(navigation.store.getState().searchNotice).toBe(SEARCH_NOTICES.match.missing),
    );
    expect(runtime.store.getState().pdfPage).toBe(2);
  });

  it('discards a queued page jump when a newer target is invalid', async () => {
    loaderHarness.pageTexts = { 2: [{ str: 'variance', y: 500 }] };
    const { navigation, runtime } = renderPdf();
    await screen.findByRole('region', { name: 'paper.pdf pages' });
    const target = {
      caseSensitive: false,
      occurrenceIndex: 0,
      pageOccurrenceIndex: 0,
      query: 'variance',
      wholeWord: false,
    };

    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    try {
      await act(async () => navigation.requestSearch('tab-1', { ...target, pdfPage: 2 }));
      expect(navigation.store.getState().find.current).toBe(1);
      expect(runtime.store.getState().pdfPage).toBe(1);

      await act(async () => navigation.requestSearch('tab-1', { ...target, pdfPage: 99 }));
      expect(navigation.store.getState().searchNotice).toBe(SEARCH_NOTICES.match.missing);
      act(() => vi.advanceTimersToNextFrame());
      expect(runtime.store.getState().pdfPage).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('navigates an already-open PDF tab to another hit and preserves the page on scroll', async () => {
    loaderHarness.numPages = 4;
    loaderHarness.pageTexts = {
      1: [{ str: 'Summary', y: 700 }],
      3: [
        { str: 'First variance', y: 650 },
        { str: 'Second variance near bottom', y: 80 },
      ],
    };

    const { navigation, runtime } = renderPdf(1);
    const region = await screen.findByRole('region', { name: 'paper.pdf pages' });
    await waitFor(() => expect(navigation.store.getState().find.available).toBe(true));

    // Give the page boxes non-zero geometry so scroll positioning and tracking execute realistically.
    Object.defineProperty(region, 'clientHeight', { configurable: true, value: 800 });
    Object.defineProperty(region, 'scrollHeight', { configurable: true, value: 4200 });
    const pageEls = Array.from(region.querySelectorAll<HTMLElement>('[data-page]'));
    pageEls.forEach((el, index) => {
      Object.defineProperty(el, 'offsetTop', { configurable: true, value: index * 1020 });
      Object.defineProperty(el, 'offsetHeight', { configurable: true, value: 1000 });
    });

    let lastScrollTop = 0;
    vi.spyOn(region, 'scrollTo').mockImplementation((options?: ScrollToOptions | number) => {
      if (options && typeof options === 'object' && typeof options.top === 'number') {
        lastScrollTop = options.top;
        region.scrollTop = options.top;
        region.dispatchEvent(new Event('scroll'));
      }
    });

    act(() => {
      navigation.requestSearch('tab-1', {
        caseSensitive: false,
        line: 85,
        occurrenceIndex: 2,
        pageOccurrenceIndex: 1,
        pdfPage: 3,
        query: 'variance',
        wholeWord: false,
      });
    });

    await waitFor(() => expect(runtime.store.getState().pdfPage).toBe(3));
    expect(navigation.store.getState().find).toMatchObject({ current: 2, total: 2 });
    expect(lastScrollTop).toBeGreaterThan(2040);

    // Firing the resulting browser scroll event at that scrollTop must keep page 3 intact.
    fireEvent.scroll(region);
    await waitFor(() => expect(runtime.store.getState().pdfPage).toBe(3));
    expect(screen.getByRole('button', { name: 'Page number' }).textContent).toBe('3');

    // Subsequent manual scrolling must still update the current page after the effect rebinds.
    region.scrollTop = 3100;
    fireEvent.scroll(region);
    await waitFor(() => expect(runtime.store.getState().pdfPage).toBe(4));
    expect(screen.getByRole('button', { name: 'Page number' }).textContent).toBe('4');
  });

  it('cites the current PDF page (text-bearing and scanned) and selected text-layer passages with page numbers', async () => {
    loaderHarness.numPages = 3;
    loaderHarness.pageTexts = {
      1: [],
      2: [{ str: 'Quarterly operating margin reached 24%.', y: 600 }],
      3: [],
    };
    const onAskAgent = vi.fn();
    renderPdf(2, undefined, onAskAgent);

    await screen.findByRole('region', { name: 'paper.pdf pages' });

    // One-click Cite page for current text-bearing page 2.
    fireEvent.click(screen.getByRole('button', { name: 'Cite page 2' }));
    await waitFor(() =>
      expect(onAskAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          location: { pdfPage: 2 },
          markdown: 'Quarterly operating margin reached 24%.',
          source: { folderPath: '/project/notes', path: 'paper.pdf' },
        }),
      ),
    );

    // Highlight text in page 3's text layer and send it via Ask agent popover.
    const page3Span = screen.getByText('Page 3 selectable text').firstChild as Text;
    const range = document.createRange();
    range.selectNodeContents(page3Span);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    await act(async () => {
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Ask agent' }));
    expect(onAskAgent).toHaveBeenLastCalledWith({
      location: { pdfPage: 3 },
      markdown: 'Page 3 selectable text',
      source: { folderPath: '/project/notes', path: 'paper.pdf' },
    });
  });

  it('cites a scanned PDF page with no text layer in one click', async () => {
    loaderHarness.numPages = 2;
    loaderHarness.pageTexts = { 1: [] };
    const onAskAgent = vi.fn();
    renderPdf(1, undefined, onAskAgent);

    await screen.findByRole('region', { name: 'paper.pdf pages' });
    fireEvent.click(screen.getByRole('button', { name: 'Cite page 1' }));

    await waitFor(() =>
      expect(onAskAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          location: { pdfPage: 1 },
          markdown: expect.stringContaining('Page 1'),
          source: { folderPath: '/project/notes', path: 'paper.pdf' },
        }),
      ),
    );
  });
});
