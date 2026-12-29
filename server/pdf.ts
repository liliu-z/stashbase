/**
 * PDF → markdown conversion, driven by `python/pdf_extract.py` with a built-in
 * pure-JS (`pdfjs-dist`) worker fallback for native text layers.
 *
 * Wired from upload/sync/retry: whenever a `.pdf` needs text extraction we
 * spawn the extractor in the background. It writes derived Markdown under
 * AppData (`derived-store.ts`), never next to the user's PDF. The PDF itself
 * stays on disk as the user-facing source.
 *
 * Uses PyMuPDF (`fitz`) native text extraction per page, falling back to
 * local RapidOCR for scanned/image-only pages. If the native extractor cannot
 * start or is blocked by OS application control policies (e.g. Windows 11
 * Smart App Control / WDAC `[WinError 4551]` or persistent `EXTRACTOR_SPAWN_FAILED`),
 * a process-level breaker stops respawning the external binary and switches to
 * the built-in JS text-layer worker so text PDFs stay searchable and Agent-readable.
 */
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import { derivedNoteFor, derivedBatchesFor, derivedDir } from './derived-store.ts';
import { managedConversionExtractor } from './python-host.ts';
import { EnvironmentUnavailableConversionError, TransientConversionError, type ConversionSpec } from './conversion.ts';
import { runExtractor } from './extractor-process.ts';
import type { ConversionProgress } from './conversion-status.ts';
import type { PdfWorkerInput, PdfWorkerMessage } from './pdf-worker.ts';
import { logger } from './log.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = logger('pdf');
const PDF_CONVERSION_COST = 10_000;
const PDF_COMPLETE_MARKER = '<!-- stashbase-pdf-conversion: complete -->';
const PDF_JS_INACTIVITY_TIMEOUT_MS = RUNTIME_BUDGETS.preparation.pdfJsInactivityTimeoutMs;
const PDF_JS_TOTAL_TIMEOUT_MS = RUNTIME_BUDGETS.preparation.pdfJsTotalTimeoutMs;
/** PDFs at or above 5 MiB are typically image-heavy or large scanned documents;
 *  push them into a deferred cost tier so lightweight/text PDFs finish first. */
const LARGE_PDF_DEFER_BYTES = RUNTIME_BUDGETS.preparation.largePdfDeferBytes;
const LARGE_PDF_COST_OFFSET = 1_000_000_000;
const WINDOWS_LONG_PATH_THRESHOLD = 248;
const WINDOWS_OUT_PATH_THRESHOLD = 200;

/** Prepend the Win32 extended-length prefix (`\\?\` or `\\?\UNC\`) for long
 *  Windows paths so child extractors (Python / PyMuPDF) can open user PDFs
 *  at or above MAX_PATH (260) even when the OS registry `LongPathsEnabled` is 0. */
export function toWindowsLongPath(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
  threshold = WINDOWS_LONG_PATH_THRESHOLD,
): string {
  if (platform !== 'win32') return filePath;
  if (!filePath || filePath.startsWith('\\\\?\\') || filePath.startsWith('\\\\.\\')) return filePath;
  const normalized = path.win32.resolve(filePath);
  if (normalized.length < threshold) return filePath;
  if (normalized.startsWith('\\\\')) {
    return `\\\\?\\UNC\\${normalized.slice(2)}`;
  }
  if (/^[A-Za-z]:\\/.test(normalized)) {
    return `\\\\?\\${normalized}`;
  }
  return filePath;
}

interface NativePdfExtractorBreaker {
  reason: string;
  message: string;
}

/** Process-wide breaker tripped when the external Python/PyMuPDF binary is
 *  blocked by OS policy or fails to spawn. Prevents repeated 5-attempt spawn
 *  retries across hundreds of queued PDFs and routes text extraction to the
 *  built-in JS worker instead. */
let nativePdfExtractorUnavailable: NativePdfExtractorBreaker | null = null;

export function isNativePdfExtractorFallbackActive(): boolean {
  return nativePdfExtractorUnavailable !== null;
}

class PdfFallbackWorkerRuntimeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PdfFallbackWorkerRuntimeError';
  }
}

function resolvePdfjsAssetUrl(subdir: 'cmaps' | 'standard_fonts'): string | undefined {
  const roots = [
    ...(process.env.STASHBASE_APP_ROOT
      ? [path.join(path.resolve(process.env.STASHBASE_APP_ROOT), 'dist', 'renderer', 'pdfjs-assets')]
      : []),
    path.resolve(__dirname, '..', 'dist', 'renderer', 'pdfjs-assets'),
    path.resolve(__dirname, '..', 'renderer', 'pdfjs-assets'),
    path.resolve(__dirname, '..', 'renderer', 'node_modules', 'pdfjs-dist'),
    path.resolve(__dirname, '..', 'node_modules', 'pdfjs-dist'),
  ];
  for (const root of roots) {
    const candidate = path.join(root, subdir);
    if (existsSync(candidate)) {
      return `${candidate.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
    }
  }
  return undefined;
}

export function extractPdfTextInWorker(
  pdfAbsPath: string,
  onProgress?: (progress: ConversionProgress) => void,
  signal?: AbortSignal,
  options: { inactivityTimeoutMs?: number; totalTimeoutMs?: number } = {},
): Promise<{ markdown: string; hasText: boolean; pageCount: number }> {
  if (signal?.aborted) {
    return Promise.reject(new TransientConversionError('pdf_extract cancelled'));
  }
  const inactivityTimeoutMs = options.inactivityTimeoutMs ?? PDF_JS_INACTIVITY_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? PDF_JS_TOTAL_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    const built = import.meta.url.endsWith('.mjs');
    const workerData: PdfWorkerInput = {
      pdfPath: pdfAbsPath,
      cMapUrl: resolvePdfjsAssetUrl('cmaps'),
      standardFontDataUrl: resolvePdfjsAssetUrl('standard_fonts'),
    };
    let worker: Worker;
    try {
      worker = new Worker(
        new URL(built ? './pdf-worker.mjs' : './pdf-worker.ts', import.meta.url),
        {
          // Never inherit `--import tsx` / loader hooks into the pdfjs worker:
          // `pdf-worker.ts` uses erasable types only (supported natively by
          // Node 24+), and running tsx's `module.register()` loader thread
          // alongside pdfjs-dist causes intermittent 0xC0000005 crashes on Windows.
          execArgv: [],
          workerData,
        },
      );
    } catch (error) {
      reject(new PdfFallbackWorkerRuntimeError('Could not start built-in PDF text worker', { cause: error }));
      return;
    }

    let stopping = false;
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    let totalTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      if (totalTimer) clearTimeout(totalTimer);
      signal?.removeEventListener('abort', onAbort);
      worker.removeAllListeners();
    };

    const finish = (
      result: { value?: { markdown: string; hasText: boolean; pageCount: number }; error?: Error },
      forceTerminate = false,
    ) => {
      if (stopping) return;
      stopping = true;
      cleanup();
      const done = () => {
        if (result.error) reject(result.error);
        else resolve(result.value!);
      };
      if (forceTerminate) {
        void worker.terminate().catch(() => undefined).then(done);
        return;
      }
      // On normal completion, wait briefly for the worker to exit naturally
      // before forcing termination; terminating mid-teardown can trigger a
      // Windows Node 24 access violation (0xC0000005) under ESM loader hooks.
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(grace);
        done();
      };
      worker.once('exit', settle);
      const grace = setTimeout(() => {
        if (settled) return;
        void worker.terminate().catch(() => undefined).then(settle);
      }, 1_000);
      grace.unref?.();
    };

    const armInactivityTimer = () => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        finish({ error: new Error(`pdf_extract (js fallback) timed out after ${inactivityTimeoutMs}ms without progress`) }, true);
      }, inactivityTimeoutMs);
      inactivityTimer.unref?.();
    };

    const onAbort = () => finish({ error: new TransientConversionError('pdf_extract cancelled') }, true);
    armInactivityTimer();
    totalTimer = setTimeout(() => {
      finish({ error: new Error(`pdf_extract (js fallback) timed out after ${totalTimeoutMs}ms`) }, true);
    }, totalTimeoutMs);
    totalTimer.unref?.();

    worker.on('message', (raw: unknown) => {
      const message = raw as Partial<PdfWorkerMessage> | null;
      if (message?.type === 'progress' && typeof message.currentPage === 'number') {
        armInactivityTimer();
        onProgress?.({ phase: 'extracting', currentPage: message.currentPage });
        return;
      }
      if (message?.type === 'result') {
        if (message.ok === true && typeof message.markdown === 'string' && typeof message.hasText === 'boolean') {
          finish({
            value: {
              markdown: message.markdown,
              hasText: message.hasText,
              pageCount: typeof message.pageCount === 'number' ? message.pageCount : 0,
            },
          });
          return;
        }
        const errMessage = message.ok === false && typeof message.error === 'string'
          ? message.error
          : 'PDF text worker returned an invalid response';
        const err = new Error(`pdf_extract (js fallback): ${errMessage}`);
        if (message.ok === false && typeof message.errorName === 'string' && message.errorName) {
          err.name = message.errorName;
        }
        finish({ error: err });
      }
    });

    worker.once('error', (error) => {
      finish({ error: new PdfFallbackWorkerRuntimeError(`Built-in PDF text worker failed: ${error.message}`, { cause: error }) });
    });
    worker.once('exit', (code) => {
      if (stopping) return;
      stopping = true;
      cleanup();
      reject(new PdfFallbackWorkerRuntimeError(`Built-in PDF text worker exited before producing a result (code ${code})`));
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export function estimatePdfCostFromBytes(bytes: number): number {
  const kib = Math.max(1, Math.ceil(bytes / 1024));
  return bytes >= LARGE_PDF_DEFER_BYTES
    ? LARGE_PDF_COST_OFFSET + kib
    : PDF_CONVERSION_COST + kib;
}

function estimatePdfCost(absPath: string): number {
  try {
    return estimatePdfCostFromBytes(statSync(absPath).size);
  } catch {
    return PDF_CONVERSION_COST;
  }
}

interface ConvertResult {
  /** Absolute AppData path of the written derived Markdown. */
  notePath: string;
}

/** Derive the AppData markdown path for a given PDF. */
function derivedNotePathForPdf(pdfAbsPath: string): string {
  // Derived artifacts live in per-machine app data, NEVER in the user's
  // opened folder (see `derived-store.ts`). The PDF resume-batch scratch
  // follows `notePath` automatically (`pdf_extract.py:_resume_dir_for`).
  return derivedNoteFor(pdfAbsPath);
}

function cleanupDerivedPdf(pdfAbsPath: string): void {
  const notePath = derivedNotePathForPdf(pdfAbsPath);
  rmSync(notePath, { force: true });
  rmSync(`${notePath}.batches`, { recursive: true, force: true });
  rmSync(derivedBatchesFor(pdfAbsPath), { recursive: true, force: true });
}

function cleanupFinalPdfArtifacts(pdfAbsPath: string): void {
  rmSync(derivedNotePathForPdf(pdfAbsPath), { force: true });
}

const PDF_RUNTIME_UNAVAILABLE_MESSAGE =
  'PDF extraction runtime is unavailable or blocked. Retry the PDF/OCR component in Settings or restart StashBase; the PDF still opens, but its text cannot be searched until extraction is available.';

function isExtractorSpawnError(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === 'EXTRACTOR_SPAWN_FAILED';
}

function buildUnavailablePdfError(
  diagnostics: {
    exit_code?: number | null;
    signal?: NodeJS.Signals | null;
    stderr?: string;
    cause?: unknown;
  },
): EnvironmentUnavailableConversionError {
  return Object.assign(
    new EnvironmentUnavailableConversionError(PDF_RUNTIME_UNAVAILABLE_MESSAGE),
    diagnostics,
  );
}

async function convertPdfWithJsFallback(
  pdfAbsPath: string,
  notePath: string,
  nativeUnavailableError: EnvironmentUnavailableConversionError | null,
  onProgress?: (progress: ConversionProgress) => void,
  signal?: AbortSignal,
): Promise<ConvertResult> {
  signal?.throwIfAborted();
  if (!existsSync(pdfAbsPath)) {
    throw nativeUnavailableError
      ?? new EnvironmentUnavailableConversionError(nativePdfExtractorUnavailable?.message ?? PDF_RUNTIME_UNAVAILABLE_MESSAGE);
  }
  try {
    const result = await extractPdfTextInWorker(pdfAbsPath, onProgress, signal);
    if (signal?.aborted) throw new TransientConversionError('pdf_extract cancelled');
    if (!result.hasText || !result.markdown.trim()) {
      throw new Error(
        'PDF has no extractable text layer; OCR is unavailable because the native PDF/OCR runtime could not start.',
      );
    }
    const content = `${result.markdown.trim()}\n\n${PDF_COMPLETE_MARKER}\n`;
    writeFileSync(notePath, content, 'utf8');
    return { notePath };
  } catch (error) {
    if (signal?.aborted || error instanceof TransientConversionError) {
      throw new TransientConversionError('pdf_extract cancelled');
    }
    if (error instanceof PdfFallbackWorkerRuntimeError) {
      // Level-2 breaker: both native and JS extractors failed at the runtime
      // boundary, so let conversion.ts halt the remaining PDF queue cleanly.
      throw nativeUnavailableError ?? buildUnavailablePdfError({ cause: error });
    }
    throw error;
  }
}

/** Run the extractor on a single PDF. Resolves with paths on success;
 *  rejects with the extractor's stderr tail on failure. A signal-terminated
 *  extractor (exit code null) is transient rather than a durable failure. */
async function convertPdf(
  pdfAbsPath: string,
  onProgress?: (progress: ConversionProgress) => void,
  signal?: AbortSignal,
): Promise<ConvertResult> {
  signal?.throwIfAborted();
  const notePath = derivedNotePathForPdf(pdfAbsPath);
  mkdirSync(derivedDir(), { recursive: true });

  let nativeUnavailableError: EnvironmentUnavailableConversionError | null = null;

  if (nativePdfExtractorUnavailable === null) {
    const handleStderrLine = (line: string) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('[pdf_extract]')) {
        const message = trimmed.replace(/^\[pdf_extract\]\s*/, '');
        const started = message.match(/^batch \d+\/\d+ pages (\d+)-\d+ started$/);
        const done = message.match(/^batch \d+\/\d+ pages \d+-(\d+) done$/);
        if (started) onProgress?.({ phase: 'extracting', currentPage: Number(started[1]) });
        if (done) onProgress?.({ phase: 'extracting', currentPage: Number(done[1]) });
        log.info(`${path.basename(pdfAbsPath)}: ${message}`);
      } else if (/^(Using RapidOCR|OCR on page\.number=)/.test(trimmed)) {
        log.debug(`${path.basename(pdfAbsPath)}: ${trimmed}`);
      }
    };

    let triggerReason: string | null = null;
    try {
      const { code, signal: exitSignal, cancelled, stderrTail, stderr } = await runExtractor({
        mode: 'pdf',
        script: 'pdf_extract.py',
        args: [
          toWindowsLongPath(pdfAbsPath),
          toWindowsLongPath(notePath, process.platform, WINDOWS_OUT_PATH_THRESHOLD),
        ],
        signal,
        onStderrLine: handleStderrLine,
      });
      if (cancelled) throw new TransientConversionError('pdf_extract cancelled');
      if (code === 0) return { notePath };
      const diagnosticStderr = stderr ?? stderrTail;
      if (isUnavailablePdfExtractorError(diagnosticStderr)) {
        triggerReason = /\[WinError 4551\]|Application Control policy has blocked/i.test(diagnosticStderr)
          ? 'blocked by Windows Application Control policy (WinError 4551)'
          : 'native Python PDF runtime is unavailable or incomplete';
        nativeUnavailableError = buildUnavailablePdfError({
          exit_code: code,
          signal: exitSignal,
          stderr: diagnosticStderr,
        });
      } else {
        const message = `pdf_extract ${exitSignal ? `signal ${exitSignal}` : `exit ${code}`}: ${stderrTail || '(no stderr)'}`;
        throw Object.assign(
          code === null ? new TransientConversionError(message) : new Error(message),
          { exit_code: code, signal: exitSignal, stderr: diagnosticStderr },
        );
      }
    } catch (error) {
      if (signal?.aborted) throw new TransientConversionError('pdf_extract cancelled');
      if (!isExtractorSpawnError(error)) throw error;
      const cause = (error as { cause?: NodeJS.ErrnoException }).cause;
      triggerReason = cause?.code ? `extractor process failed to spawn (${cause.code})` : 'extractor process failed to spawn';
      nativeUnavailableError = buildUnavailablePdfError({ cause: error });
    }

    if (nativeUnavailableError && triggerReason) {
      nativePdfExtractorUnavailable = {
        reason: triggerReason,
        message: PDF_RUNTIME_UNAVAILABLE_MESSAGE,
      };
      log.warn(
        `pdf_extract: ${triggerReason}; switching to built-in JS PDF text extraction (OCR disabled for scanned PDFs)`,
        nativeUnavailableError,
      );
    }
  }

  return convertPdfWithJsFallback(pdfAbsPath, notePath, nativeUnavailableError, onProgress, signal);
}

export function isUnavailablePdfExtractorError(stderrText: string): boolean {
  return /No module named ['"][^'"]*pymupdf/i.test(stderrText)
    || (/(?:FileNotFoundError|OSError)/i.test(stderrText) && /_internal[\\/]/.test(stderrText))
    || /\[WinError 4551\]/i.test(stderrText)
    || /Application Control policy has blocked/i.test(stderrText);
}

/** Conversion spec wiring PDFs into the shared `conversion.ts` plumbing. */
export const PDF_SPEC: ConversionSpec = {
  kind: 'pdf_extract',
  extractor: managedConversionExtractor,
  lane: 'heavy',
  cost: PDF_CONVERSION_COST,
  estimateCost: estimatePdfCost,
  matches: (name) => /\.pdf$/i.test(name),
  derivedNote: (abs) => derivedNotePathForPdf(abs),
  completeMarker: { text: PDF_COMPLETE_MARKER, tailBytes: 4096 },
  interactive: true,
  convert: convertPdf,
  cleanupBeforeConvert: cleanupFinalPdfArtifacts,
  cleanupDerived: cleanupDerivedPdf,
};
