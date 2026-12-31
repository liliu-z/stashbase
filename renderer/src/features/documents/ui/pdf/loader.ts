import { getDocument, PDFWorker } from 'pdfjs-dist';

import '@/lib/local/pdfjs-compat';
import PdfWorkerPort from '@/lib/local/pdfjs-worker?worker';

import type { PdfLoadTask } from './use-pdf-document';

export function openPdfDocument(url: string): PdfLoadTask {
  const port = new PdfWorkerPort();
  const worker = PDFWorker.create({ port });
  const resolvedUrl = new URL(url, globalThis.location?.href ?? 'http://localhost');
  const rawBase = import.meta.env.BASE_URL || '/';
  const normalizedBase = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
  const assetBase = new URL(`${normalizedBase}pdfjs-assets/`, resolvedUrl).href;
  const task = getDocument({
    cMapPacked: true,
    cMapUrl: `${assetBase}cmaps/`,
    disableFontFace: true,
    standardFontDataUrl: `${assetBase}standard_fonts/`,
    url,
    useWorkerFetch: true,
    wasmUrl: `${assetBase}wasm/`,
    worker,
  });
  let destroyed = false;
  return {
    async destroy() {
      if (destroyed) return;
      destroyed = true;
      // swallowed: the load was abandoned, so a failed teardown has no reader.
      await task.destroy().catch(() => undefined);
      worker.destroy();
      port.terminate();
    },
    promise: task.promise,
  };
}
