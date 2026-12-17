import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useState } from 'react';

import { useErrorReporter } from '@/shared/runtime/error-reporting';

export interface PdfLoadTask {
  destroy(): Promise<void>;
  promise: Promise<PDFDocumentProxy>;
}

export type PdfLoader = (url: string) => PdfLoadTask;

export interface PdfDocumentState {
  document: PDFDocumentProxy | null;
  error: string | null;
  loading: boolean;
  pageSize: { height: number; width: number } | null;
}

const LOADING_PDF_STATE: PdfDocumentState = {
  document: null,
  error: null,
  loading: true,
  pageSize: null,
};

export function usePdfDocument(url: string, load: PdfLoader): PdfDocumentState {
  const reportError = useErrorReporter();
  const [loaded, setLoaded] = useState<{
    load: PdfLoader;
    state: PdfDocumentState;
    url: string;
  } | null>(null);
  const state =
    loaded !== null && loaded.url === url && loaded.load === load
      ? loaded.state
      : LOADING_PDF_STATE;
  useEffect(() => {
    let cancelled = false;
    const task = load(url);
    void task.promise.then(
      async (document) => {
        if (cancelled) {
          // swallowed: the effect was cancelled, so a failed teardown has no reader.
          await document.destroy().catch(() => undefined);
          return;
        }
        let pageSize: PdfDocumentState['pageSize'] = null;
        try {
          const page = await document.getPage(1);
          const viewport = page.getViewport({ scale: 1 });
          pageSize = { height: viewport.height, width: viewport.width };
        } catch {
          // Individual pages retain their own failure surface.
        }
        if (!cancelled) {
          setLoaded({
            load,
            state: { document, error: null, loading: false, pageSize },
            url,
          });
        }
      },
      (error: unknown) => {
        if (cancelled) return;
        const name = (error as { name?: unknown })?.name;
        const status = (error as { status?: unknown })?.status;
        const expected =
          name === 'PasswordException' || name === 'MissingPDFException' || status === 404;
        if (expected) {
          reportError?.(error, 'pdf-preview', {
            severity: 'warning',
            reason: typeof name === 'string' ? name : 'http_404',
          });
        } else {
          reportError?.(error, 'pdf-preview');
        }
        // PDF.js says why in developer terms; the reader gets one sentence.
        setLoaded({
          load,
          state: {
            document: null,
            error: 'The PDF could not be opened.',
            loading: false,
            pageSize: null,
          },
          url,
        });
      },
    );
    return () => {
      cancelled = true;
      void task.destroy();
    };
  }, [load, url, reportError]);
  return state;
}
