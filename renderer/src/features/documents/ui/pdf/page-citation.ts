/**
 * Builds a structured citation for one PDF page: extracts bounded text from
 * PDF.js and rasterizes a bounded visual snapshot so scanned pages, charts,
 * tables, and diagrams travel cleanly into Chat across all Agent runtimes.
 */
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';

import { PASSAGE_QUOTE_LIMIT } from '@/shared/domain/passage';

const SNAPSHOT_MAX_EDGE = 1440;
const SNAPSHOT_MAX_PIXELS = 1_600_000;
const SNAPSHOT_BASE_SCALE = 1.75;

export interface PdfPageCitationPayload {
  markdown: string;
  attachment?: File | undefined;
}

function truncateToLimit(text: string, limit = PASSAGE_QUOTE_LIMIT): string {
  if (text.length <= limit) return text;
  const slice = text.slice(0, Math.max(1, limit - 1));
  const boundary = slice.lastIndexOf(' ');
  const head = boundary > limit * 0.75 ? slice.slice(0, boundary) : slice;
  return `${head.trimEnd()}…`;
}

function sanitizeStem(fileName: string): string {
  const withoutExt = fileName.replace(/\.pdf$/iu, '');
  const safe = withoutExt
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 64);
  return safe || 'page';
}

async function extractPageText(page: PDFPageProxy): Promise<string> {
  const content = await page.getTextContent();
  let text = '';
  for (const item of content.items) {
    if (!('str' in item)) continue;
    const chunk = item.str;
    if (text && chunk && !/[\s\n]$/u.test(text) && !/^\s/u.test(chunk)) {
      text += ' ';
    }
    text += chunk;
    if (item.hasEOL) text += '\n';
  }
  return text
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

async function renderPageSnapshot(
  page: PDFPageProxy,
  pageNumber: number,
  fileName: string,
): Promise<File | undefined> {
  if (typeof globalThis.document === 'undefined') return undefined;
  const base = page.getViewport({ scale: 1 });
  if (base.width <= 0 || base.height <= 0) return undefined;
  const scale = Math.min(
    SNAPSHOT_BASE_SCALE,
    SNAPSHOT_MAX_EDGE / Math.max(base.width, base.height),
    Math.sqrt(SNAPSHOT_MAX_PIXELS / (base.width * base.height)),
  );
  const viewport = page.getViewport({ scale: Math.max(0.25, scale) });
  const canvas = globalThis.document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  let renderTask: ReturnType<PDFPageProxy['render']> | null = null;
  try {
    const context = canvas.getContext('2d');
    if (!context) return undefined;
    renderTask = page.render({ canvas, viewport });
    await renderTask.promise;
    const blob = await new Promise<Blob | null>((resolve) => {
      if (typeof canvas.toBlob !== 'function') {
        resolve(null);
        return;
      }
      canvas.toBlob((value) => resolve(value), 'image/png');
    });
    if (!blob || blob.size === 0) return undefined;
    return new File([blob], `${sanitizeStem(fileName)}-p${pageNumber}.png`, {
      type: 'image/png',
    });
  } catch {
    renderTask?.cancel();
    return undefined;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function buildPdfPageCitation(
  pdf: PDFDocumentProxy,
  pageNumber: number,
  fileName: string,
): Promise<PdfPageCitationPayload> {
  let page: PDFPageProxy | null = null;
  try {
    page = await pdf.getPage(pageNumber);
    const [rawText, attachment] = await Promise.all([
      extractPageText(page).catch(() => ''),
      renderPageSnapshot(page, pageNumber, fileName),
    ]);
    const markdown = rawText
      ? truncateToLimit(rawText)
      : attachment
        ? `Page ${pageNumber} (scanned or visual page; see attached page image).`
        : `Page ${pageNumber} (no selectable text layer).`;
    return {
      markdown,
      ...(attachment ? { attachment } : {}),
    };
  } finally {
    page?.cleanup();
  }
}
