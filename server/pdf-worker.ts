/**
 * Pure-JS PDF text-layer extraction worker (`pdfjs-dist`), used as a fallback
 * when the native Python/PyMuPDF extractor cannot start or is blocked by OS
 * application control policies (e.g. Windows 11 Smart App Control / WDAC).
 *
 * Runs inside a dedicated Node `Worker` thread so PDF parsing never blocks the
 * main server event loop and can be terminated cleanly on timeout or cancel.
 * Extracts native text layers only; scanned image-only pages without embedded
 * text are skipped rather than OCR'd.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';

/** pdfjs-dist v5 evaluates `new DOMMatrix()` at module load for canvas rendering
 *  even when only extracting text layers. Install minimal stubs before loading
 *  pdfjs in this Node worker so text extraction never requires `@napi-rs/canvas`. */
function ensurePdfjsNodeGlobals(): void {
  const globals = globalThis as Record<string, unknown>;
  if (!globals.DOMMatrix) {
    globals.DOMMatrix = class DOMMatrixStub {
      a = 1;
      b = 0;
      c = 0;
      d = 1;
      e = 0;
      f = 0;
      constructor(init?: number[] | Float32Array | Float64Array) {
        if (init && init.length >= 6) {
          this.a = Number(init[0]);
          this.b = Number(init[1]);
          this.c = Number(init[2]);
          this.d = Number(init[3]);
          this.e = Number(init[4]);
          this.f = Number(init[5]);
        }
      }
      scale(sx = 1, sy = sx): DOMMatrixStub {
        return new DOMMatrixStub([this.a * sx, this.b * sx, this.c * sy, this.d * sy, this.e, this.f]);
      }
      translate(tx = 0, ty = 0): DOMMatrixStub {
        return new DOMMatrixStub([
          this.a,
          this.b,
          this.c,
          this.d,
          this.e + this.a * tx + this.c * ty,
          this.f + this.b * tx + this.d * ty,
        ]);
      }
    };
  }
  if (!globals.ImageData) {
    globals.ImageData = class ImageDataStub {
      width: number;
      height: number;
      data: Uint8ClampedArray;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        this.data = new Uint8ClampedArray(width * height * 4);
      }
    };
  }
  if (!globals.Path2D) {
    globals.Path2D = class Path2DStub {};
  }
}

export interface PdfWorkerInput {
  pdfPath: string;
  /** Optional pre-verified PDF bytes to parse directly instead of re-reading `pdfPath`. */
  pdfBytes?: Uint8Array;
  cMapUrl?: string;
  standardFontDataUrl?: string;
}

export type PdfWorkerMessage =
  | { type: 'progress'; currentPage: number; totalPages: number }
  | { type: 'result'; ok: true; markdown: string; hasText: boolean; pageCount: number }
  | { type: 'result'; ok: false; error: string; errorName?: string };

interface PdfTextItemLike {
  str: string;
  hasEOL?: boolean;
  transform?: number[];
  width?: number;
  height?: number;
}

function isPdfTextItem(item: unknown): item is PdfTextItemLike {
  return typeof item === 'object' && item !== null && typeof (item as { str?: unknown }).str === 'string';
}

/** Reconstruct readable plain text from one PDF page's pdfjs text items. */
export function formatPdfTextItems(items: readonly unknown[]): string {
  const parts: string[] = [];
  let prevY: number | null = null;
  let prevEndX: number | null = null;
  let prevFontHeight = 12;
  let endedWithWhitespace = true;
  let pendingEol = false;

  for (const raw of items) {
    if (!isPdfTextItem(raw)) continue;
    const str = raw.str;
    const transform = Array.isArray(raw.transform) && raw.transform.length >= 6 ? raw.transform : null;
    const x = transform ? Number(transform[4]) : null;
    const y = transform ? Number(transform[5]) : null;
    const rawHeight = raw.height && raw.height > 0
      ? raw.height
      : transform
        ? Math.hypot(Number(transform[2]) || 0, Number(transform[3]) || 0) || Math.abs(Number(transform[0]) || 0)
        : 0;
    const fontHeight = rawHeight > 0 ? rawHeight : prevFontHeight;

    if (str.length === 0) {
      if (raw.hasEOL) {
        parts.push('\n');
        endedWithWhitespace = true;
        pendingEol = false;
        prevEndX = null;
      }
      continue;
    }

    if (pendingEol) {
      parts.push('\n');
      endedWithWhitespace = true;
      pendingEol = false;
      prevEndX = null;
    } else if (prevY !== null && y !== null) {
      const dy = Math.abs(y - prevY);
      if (dy > fontHeight * 0.5) {
        parts.push(dy > fontHeight * 1.6 ? '\n\n' : '\n');
        endedWithWhitespace = true;
        prevEndX = null;
      } else if (
        !endedWithWhitespace
        && !/^\s/.test(str)
        && prevEndX !== null
        && x !== null
        && x - prevEndX > fontHeight * 0.15
      ) {
        parts.push(' ');
        endedWithWhitespace = true;
      }
    }

    parts.push(str);
    endedWithWhitespace = /\s$/.test(str);
    if (y !== null) prevY = y;
    prevFontHeight = fontHeight;
    if (x !== null && typeof raw.width === 'number' && Number.isFinite(raw.width)) {
      prevEndX = x + raw.width;
    } else {
      prevEndX = null;
    }
    if (raw.hasEOL) {
      pendingEol = true;
    }
  }

  return parts
    .join('')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function pdfTitleFromPath(pdfPath: string): string {
  const stem = path.parse(pdfPath).name;
  return stem.replace(/[_-]/g, ' ').trim() || path.basename(pdfPath);
}

async function run(): Promise<void> {
  ensurePdfjsNodeGlobals();
  // Register the bundled worker handler on globalThis so pdfjs-dist runs its
  // fake worker directly inside this Node worker thread without dynamically
  // importing an external `./pdf.worker.mjs` file (which does not exist once
  // esbuild bundles `dist/server/pdf-worker.mjs`).
  // @ts-expect-error -- pdfjs-dist does not ship TypeScript declarations for its worker module.
  const pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = pdfjsWorker;
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');

  const { pdfPath, pdfBytes, cMapUrl, standardFontDataUrl } = workerData as PdfWorkerInput;
  const raw = pdfBytes ?? (await fs.readFile(pdfPath));
  const data = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);

  const loadingTask = getDocument({
    data,
    ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}),
    ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: VerbosityLevel.ERRORS,
  });

  const doc = await loadingTask.promise;
  let pageCount = 0;
  let hasText = false;
  let markdown = '';
  try {
    pageCount = doc.numPages;
    const chunks: string[] = [];

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      if (pageNumber === 1 || pageNumber % 10 === 0 || pageNumber === pageCount) {
        parentPort?.postMessage({ type: 'progress', currentPage: pageNumber, totalPages: pageCount } satisfies PdfWorkerMessage);
      }
      const page = await doc.getPage(pageNumber);
      try {
        const textContent = await page.getTextContent();
        const text = formatPdfTextItems(textContent.items);
        if (text) {
          hasText = true;
          chunks.push(`<!-- stashbase-pdf-page: ${pageNumber} -->\n\n## Page ${pageNumber}\n\n${text}`);
        }
      } finally {
        page.cleanup();
      }
    }

    markdown = hasText
      ? `# ${pdfTitleFromPath(pdfPath)}\n\n${chunks.join('\n\n')}\n`
      : '';
  } finally {
    await doc.destroy().catch(() => undefined);
  }

  parentPort?.postMessage({
    type: 'result',
    ok: true,
    markdown,
    hasText,
    pageCount,
  } satisfies PdfWorkerMessage);
  parentPort?.close();
}

if (parentPort) {
  void run().catch((error: unknown) => {
    const err = error instanceof Error ? error : new Error(String(error));
    parentPort?.postMessage({
      type: 'result',
      ok: false,
      error: err.message || String(error),
      errorName: err.name,
    } satisfies PdfWorkerMessage);
    parentPort?.close();
  });
}
