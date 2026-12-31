/**
 * PDF viewing: pages render lazily at the current scale, the reader's page is
 * remembered on the document runtime, and Find is served by pdf.js text
 * content rather than the DOM.
 */
import { TextQuote } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { ViewerToolbar, ViewerToolbarValue } from '@/components/ui/viewer-toolbar';
import type { DocumentRuntime } from '@/features/documents/application/document-runtime';
import type { DocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';

import './document.css';
import type { DocumentAsset } from '@/features/documents/application/ports';
import type { DocumentSelection } from '@/features/documents/domain/selection';
import { DocumentZoom, MAX_SCALE, MIN_SCALE } from '@/features/documents/ui/document-zoom';
import { SelectionAskPopover } from '@/features/documents/ui/selection-ask-popover';
import { AssetStatus } from '@/features/documents/ui/source/status';
import type { PassageLocation } from '@/shared/domain/passage';
import { clamp } from '@/shared/utils/clamp';

import { createPdfFindController, type PdfFindMatch } from './find-controller';
import { openPdfDocument } from './loader';
import { PdfPage } from './page';
import { buildPdfPageCitation } from './page-citation';
import { usePdfDocument } from './use-pdf-document';

const FALLBACK_PAGE_SIZE = { height: 792, width: 612 };

function elementOfNode(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function pageNumberOfNode(node: Node): number | null {
  const page = elementOfNode(node)?.closest<HTMLElement>('[data-page]');
  const num = Number(page?.dataset.page);
  return Number.isSafeInteger(num) && num >= 1 ? num : null;
}

function acceptPdfRange(range: Range): boolean {
  return (
    elementOfNode(range.startContainer)?.closest('.stashbase-pdf-text-layer') !== null &&
    elementOfNode(range.endContainer)?.closest('.stashbase-pdf-text-layer') !== null
  );
}

function extractPdfLocation(range: Range): PassageLocation | undefined {
  const start = pageNumberOfNode(range.startContainer);
  const end = pageNumberOfNode(range.endContainer);
  const a = start ?? end;
  const b = end ?? start;
  if (a === null || b === null) return undefined;
  const first = Math.min(a, b);
  const last = Math.max(a, b);
  return last > first ? { pdfPage: first, pdfPageEnd: last } : { pdfPage: first };
}

function formatPdfSelection(raw: string): string {
  return raw
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function PdfViewer({
  name,
  navigation,
  onAskAgent,
  onRetry,
  runtime,
  url,
}: {
  name: string;
  navigation: DocumentNavigationRuntime;
  onAskAgent?: ((selection: DocumentSelection) => void) | undefined;
  onRetry(): void;
  runtime: DocumentRuntime;
  url: string;
}) {
  const pdf = usePdfDocument(url, openPdfDocument);
  const initialPage = runtime.store.getState().pdfPage;
  const viewerRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [pagesContainer, setPagesContainer] = useState<HTMLDivElement | null>(null);
  const [citingPage, setCitingPage] = useState(false);
  const citeGenRef = useRef(0);
  const owner = useRef(Symbol('pdf-find'));
  const restoredUrl = useRef<string | null>(null);
  const restoreFrame = useRef(0);
  const jumpFrame = useRef(0);
  const restoreSuppressed = useRef(false);
  const programmaticScrollTop = useRef<number | null>(null);
  const frame = useRef(0);
  const [prevScope, setPrevScope] = useState({ runtime, url });
  const [scale, setScale] = useState(1);
  const [fit, setFit] = useState(true);
  const [currentPage, setCurrentPage] = useState(initialPage);
  if (prevScope.runtime !== runtime || prevScope.url !== url) {
    setPrevScope({ runtime, url });
    setFit(true);
    setScale(1);
    setCurrentPage(runtime.store.getState().pdfPage);
    setCitingPage(false);
  }

  const pageSize = pdf.pageSize ?? FALLBACK_PAGE_SIZE;
  const fitScale = useCallback(() => {
    const width = scrollerRef.current?.clientWidth ?? 0;
    if (width <= 0) return 1;
    return clamp((width - 32) / pageSize.width, MIN_SCALE, MAX_SCALE);
  }, [pageSize.width]);

  useEffect(() => {
    citeGenRef.current += 1;
    restoredUrl.current = null;
    restoreSuppressed.current = false;
    programmaticScrollTop.current = null;
    if (restoreFrame.current) {
      cancelAnimationFrame(restoreFrame.current);
      restoreFrame.current = 0;
    }
    if (jumpFrame.current) {
      cancelAnimationFrame(jumpFrame.current);
      jumpFrame.current = 0;
    }
    return () => {
      citeGenRef.current += 1;
    };
  }, [runtime, url]);

  useEffect(() => {
    if (!fit || !pdf.document) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const update = () => setScale(fitScale());
    update();
    const observer = new ResizeObserver(update);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [fit, fitScale, pdf.document]);

  const scrollToPage = useCallback(
    (match: Pick<PdfFindMatch, 'page'> & { yRatio?: number }) => {
      const scroller = scrollerRef.current;
      const page = scroller?.querySelector<HTMLElement>(`[data-page="${match.page}"]`);
      if (!scroller || !page) return;
      const topOffset =
        match.yRatio && match.yRatio > 0
          ? page.offsetTop + page.offsetHeight * match.yRatio - scroller.clientHeight * 0.3
          : page.offsetTop - 16;
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const top = clamp(topOffset, 0, maxScroll);
      programmaticScrollTop.current = top;
      scroller.scrollTo({
        behavior: 'auto',
        top,
      });
      setCurrentPage(match.page);
      runtime.setPdfPage(match.page);
    },
    [runtime],
  );

  const suppressRestore = useCallback(() => {
    restoreSuppressed.current = true;
    restoredUrl.current = url;
    if (restoreFrame.current) {
      cancelAnimationFrame(restoreFrame.current);
      restoreFrame.current = 0;
    }
  }, [url]);

  const scheduleScroll = useCallback(
    (match: PdfFindMatch, isCurrent: () => boolean) => {
      if (jumpFrame.current) cancelAnimationFrame(jumpFrame.current);
      jumpFrame.current = requestAnimationFrame(() => {
        jumpFrame.current = 0;
        if (isCurrent()) scrollToPage(match);
      });
    },
    [scrollToPage],
  );

  useEffect(() => {
    if (!pdf.document || restoredUrl.current === url || restoreSuppressed.current) return;
    restoredUrl.current = url;
    const savedPage = runtime.store.getState().pdfPage;
    const pageCount = pdf.document.numPages;
    const restore = () => {
      restoreFrame.current = 0;
      if (restoreSuppressed.current) return;
      scrollToPage({ page: clamp(savedPage, 1, pageCount) });
    };
    restoreFrame.current = requestAnimationFrame(restore);
    return () => {
      if (restoreFrame.current) cancelAnimationFrame(restoreFrame.current);
      restoreFrame.current = 0;
    };
  }, [pdf.document, runtime, scrollToPage, url]);

  useEffect(() => {
    const document = pdf.document;
    if (!document) return;
    const controller = createPdfFindController(document, scheduleScroll, suppressRestore);
    const release = navigation.claimFind(runtime.scope.id, owner.current, controller);
    return () => {
      if (jumpFrame.current) {
        cancelAnimationFrame(jumpFrame.current);
        jumpFrame.current = 0;
      }
      release();
      controller.dispose();
    };
  }, [navigation, pdf.document, runtime.scope.id, scheduleScroll, suppressRestore]);

  const currentPageRef = useRef(currentPage);
  currentPageRef.current = currentPage;

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !pdf.document) return;
    const update = () => {
      frame.current = 0;
      if (
        programmaticScrollTop.current !== null &&
        Math.abs(scroller.scrollTop - programmaticScrollTop.current) <= 2
      ) {
        programmaticScrollTop.current = null;
        return;
      }
      programmaticScrollTop.current = null;
      const marker = scroller.scrollTop + Math.min(scroller.clientHeight * 0.35, 160);
      const pages = Array.from(scroller.querySelectorAll<HTMLElement>('[data-page]'));
      let closest = currentPageRef.current;
      let distance = Number.POSITIVE_INFINITY;
      for (const page of pages) {
        const pageNumber = Number(page.dataset.page);
        const top = page.offsetTop;
        const bottom = top + page.offsetHeight;
        const nextDistance = marker < top ? top - marker : marker > bottom ? marker - bottom : 0;
        if (Number.isSafeInteger(pageNumber) && nextDistance < distance) {
          closest = pageNumber;
          distance = nextDistance;
        }
      }
      if (closest !== currentPageRef.current) {
        currentPageRef.current = closest;
        setCurrentPage(closest);
        runtime.setPdfPage(closest);
      }
    };
    const onScroll = () => {
      if (!frame.current) frame.current = requestAnimationFrame(update);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      if (frame.current) {
        cancelAnimationFrame(frame.current);
        frame.current = 0;
      }
    };
  }, [pdf.document, runtime]);

  if (pdf.loading) return <AssetStatus name={name} />;
  if (!pdf.document || pdf.error) {
    return (
      <AssetStatus
        detail={pdf.error ?? 'The PDF may have moved, changed, or be unreadable.'}
        failed
        name={name}
        retry={onRetry}
      />
    );
  }
  const document = pdf.document;

  const jump = (value: number) => {
    const page = clamp(Math.round(value), 1, document.numPages);
    suppressRestore();
    if (jumpFrame.current) {
      cancelAnimationFrame(jumpFrame.current);
      jumpFrame.current = 0;
    }
    scrollToPage({ page });
  };
  const citeCurrentPage = async () => {
    if (!onAskAgent || citingPage) return;
    const targetPage = clamp(currentPage, 1, document.numPages);
    const generation = ++citeGenRef.current;
    setCitingPage(true);
    try {
      const payload = await buildPdfPageCitation(document, targetPage, name);
      if (citeGenRef.current !== generation) return;
      onAskAgent({
        ...(payload.attachment ? { attachments: [payload.attachment] } : {}),
        location: { pdfPage: targetPage },
        markdown: payload.markdown,
        source: runtime.scope.source,
      });
    } finally {
      if (citeGenRef.current === generation) setCitingPage(false);
    }
  };
  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-surface-2" ref={viewerRef}>
      <ViewerToolbar autoHideWithin={viewerRef} label="PDF controls">
        <div className="flex items-center gap-0.5 text-ui-12 leading-none text-muted-foreground tabular-nums">
          <ViewerToolbarValue
            align="end"
            editOnClick
            emphasis="default"
            label="Page number"
            max={document.numPages}
            min={1}
            onCommit={jump}
            style={{ width: `calc(${String(document.numPages).length}ch + 0.75rem)` }}
            title="Go to page"
            value={currentPage}
          />
          <span aria-label={`of ${document.numPages} pages`}>/ {document.numPages}</span>
        </div>
        <span aria-hidden="true" className="mx-1 h-4 w-px bg-border" />
        <DocumentZoom
          fit={fit}
          onFit={() => {
            setFit(true);
            setScale(fitScale());
          }}
          onScale={(value) => {
            setFit(false);
            setScale(value);
          }}
          scale={scale}
        />
        {onAskAgent && (
          <>
            <span aria-hidden="true" className="mx-1 h-4 w-px bg-border" />
            <Button
              aria-label={`Cite page ${currentPage}`}
              loading={citingPage}
              onClick={() => void citeCurrentPage()}
              size="compact"
              title={`Cite page ${currentPage} in Chat`}
              variant="ghost"
            >
              <TextQuote aria-hidden="true" className="mr-1 size-3.5" strokeWidth={1.6} />
              Cite page
            </Button>
          </>
        )}
      </ViewerToolbar>
      <SelectionAskPopover
        acceptRange={acceptPdfRange}
        container={pagesContainer}
        extractLocation={extractPdfLocation}
        formatText={formatPdfSelection}
        onAskAgent={onAskAgent}
        scrollerRef={scrollerRef}
        source={runtime.scope.source}
        viewerRef={viewerRef}
      />
      <div
        aria-label={`${name} pages`}
        className="min-h-0 flex-1 overflow-auto"
        data-document-scroller
        ref={scrollerRef}
        role="region"
      >
        <div
          className="flex min-w-max flex-col items-center gap-4 px-4 pb-12"
          ref={setPagesContainer}
        >
          {Array.from({ length: document.numPages }, (_, index) => (
            <PdfPage
              document={document}
              key={index + 1}
              pageNumber={index + 1}
              placeholder={pageSize}
              scale={scale}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

export function PdfDocument({
  name,
  navigation,
  onAskAgent,
  resource,
  runtime,
}: {
  name: string;
  navigation: DocumentNavigationRuntime;
  onAskAgent?: ((selection: DocumentSelection) => void) | undefined;
  resource: DocumentAsset;
  runtime: DocumentRuntime;
}) {
  const [attempt, setAttempt] = useState(0);
  return (
    <PdfViewer
      key={`${resource.version}:${attempt}`}
      name={name}
      navigation={navigation}
      onAskAgent={onAskAgent}
      onRetry={() => setAttempt((current) => current + 1)}
      runtime={runtime}
      url={resource.url}
    />
  );
}
