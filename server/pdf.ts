/**
 * PDF → markdown conversion, driven by `python/pdf_extract.py`.
 *
 * Wired from upload/sync/retry: whenever a `.pdf` needs text extraction we
 * spawn the extractor in the background. It writes derived Markdown under
 * AppData (`derived-store.ts`), never next to the user's PDF. The PDF itself
 * stays on disk as the user-facing source.
 *
 * Uses PyMuPDF (`fitz`) native text extraction per page, falling back to
 * local RapidOCR for scanned/image-only pages.
 */
import { mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { derivedNoteFor, derivedBatchesFor, derivedDir } from './derived-store.ts';
import { managedConversionExtractor } from './python-host.ts';
import { EnvironmentUnavailableConversionError, TransientConversionError, type ConversionSpec } from './conversion.ts';
import { runExtractor } from './extractor-process.ts';
import type { ConversionProgress } from './conversion-status.ts';
import { logger } from './log.ts';

const log = logger('pdf');
const PDF_CONVERSION_COST = 10_000;
/** PDFs at or above 5 MiB are typically image-heavy or large scanned documents;
 *  push them into a deferred cost tier so lightweight/text PDFs finish first. */
const LARGE_PDF_DEFER_BYTES = 5 * 1024 * 1024;
const LARGE_PDF_COST_OFFSET = 1_000_000_000;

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
  const { code, signal: exitSignal, cancelled, stderrTail, stderr } = await runExtractor({
    mode: 'pdf',
    script: 'pdf_extract.py',
    args: [pdfAbsPath, notePath],
    signal,
    onStderrLine: handleStderrLine,
  });
  if (cancelled) throw new TransientConversionError('pdf_extract cancelled');
  if (code === 0) return { notePath };
  const diagnosticStderr = stderr ?? stderrTail;
  if (isUnavailablePdfExtractorError(diagnosticStderr)) {
    throw Object.assign(new EnvironmentUnavailableConversionError(
      'PDF extraction runtime is unavailable or incomplete. Retry the PDF/OCR component in Settings or restart StashBase; the PDF still opens, but its text cannot be searched until extraction is available.',
    ), { exit_code: code, signal: exitSignal, stderr: diagnosticStderr });
  }
  const message = `pdf_extract ${exitSignal ? `signal ${exitSignal}` : `exit ${code}`}: ${stderrTail || '(no stderr)'}`;
  throw Object.assign(code === null ? new TransientConversionError(message) : new Error(message),
    { exit_code: code, signal: exitSignal, stderr: diagnosticStderr });
}

function isUnavailablePdfExtractorError(stderrText: string): boolean {
  return /No module named ['"][^'"]*pymupdf/i.test(stderrText)
    || (/(?:FileNotFoundError|OSError)/i.test(stderrText) && /_internal[\\/]/.test(stderrText));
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
  completeMarker: { text: '<!-- stashbase-pdf-conversion: complete -->', tailBytes: 4096 },
  interactive: true,
  convert: convertPdf,
  cleanupBeforeConvert: cleanupFinalPdfArtifacts,
  cleanupDerived: cleanupDerivedPdf,
};
