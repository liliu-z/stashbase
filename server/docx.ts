/**
 * DOCX -> clean Markdown text extraction, driven by Mammoth in a cancellable worker.
 *
 * DOCX stays as the user-facing source file rendered directly on the client.
 * This server-side path stores a durable text-only derived Markdown file in
 * AppData (`derived.nosync/`) for keyword search and Agent `read_file` under
 * the original `.docx` path. Embedded images are omitted so derived output
 * stays compact and searchable.
 */
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import { isDocxFile } from './format.ts';
import { derivedDir, derivedNoteFor } from './derived-store.ts';
import { TransientConversionError, type ConversionSpec } from './conversion.ts';
import { logger } from './log.ts';
import { hasNoExtractableText } from './indexable.ts';

const log = logger('docx');
// v3 emits clean Markdown (`.md`) instead of derived HTML so search and Agent
// reads consume text directly without HTML reparsing or preview coupling.
// v4 appends headers/footers and a pending tracked-changes notice.
export const DOCX_COMPLETE_MARKER = '<!-- stashbase-docx-conversion: complete v4 -->';
const DOCX_CONVERSION_TIMEOUT_MS = RUNTIME_BUDGETS.preparation.docxTimeoutMs;

type DocxWorkerMessage =
  | { ok: true; markdown: string; messages: string[] }
  | { ok: false; error: string };

function derivedNotePathForDocx(docxAbsPath: string): string {
  return derivedNoteFor(docxAbsPath);
}

export function extractDocxInWorker(
  docxAbsPath: string | Buffer,
  signal?: AbortSignal,
): Promise<{ markdown: string; messages: string[] }> {
  if (signal?.aborted) {
    return Promise.reject(new TransientConversionError('docx_extract cancelled'));
  }

  return new Promise((resolve, reject) => {
    const built = import.meta.url.endsWith('.mjs');
    const worker = new Worker(
      new URL(built ? './docx-worker.mjs' : './docx-worker.ts', import.meta.url),
      {
        ...(built ? {} : { execArgv: ['--import', 'tsx'] }),
        workerData: { docxPath: docxAbsPath },
      },
    );
    let stopping = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      worker.removeAllListeners();
    };

    const finish = (result: { value?: { markdown: string; messages: string[] }; error?: Error }) => {
      if (stopping) return;
      stopping = true;
      cleanup();
      // A task does not release its scheduler lane until its worker has
      // actually terminated, including timeout and cancellation paths.
      void worker.terminate().catch(() => undefined).then(() => {
        if (result.error) reject(result.error);
        else resolve(result.value!);
      });
    };

    const onAbort = () => finish({ error: new TransientConversionError('docx_extract cancelled') });
    const timer = setTimeout(() => {
      finish({ error: new Error(`docx_extract timed out after ${DOCX_CONVERSION_TIMEOUT_MS}ms`) });
    }, DOCX_CONVERSION_TIMEOUT_MS);
    timer.unref?.();

    worker.once('message', (message: unknown) => {
      const result = message as Partial<DocxWorkerMessage>;
      if (result.ok === true && typeof result.markdown === 'string' && Array.isArray(result.messages)) {
        finish({ value: { markdown: result.markdown, messages: result.messages.filter((item): item is string => typeof item === 'string') } });
        return;
      }
      const error = result.ok === false && typeof result.error === 'string'
        ? result.error
        : 'DOCX worker returned an invalid response';
      finish({ error: new Error(error) });
    });
    worker.once('error', (error) => finish({ error }));
    worker.once('exit', (code) => {
      if (stopping) return;
      stopping = true;
      cleanup();
      reject(new Error(`DOCX worker exited before producing a result (code ${code})`));
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    // Cover an abort racing worker construction and listener installation.
    if (signal?.aborted) onAbort();
  });
}

async function convertDocx(
  docxAbsPath: string,
  _onProgress?: unknown,
  signal?: AbortSignal,
): Promise<{ notePath: string }> {
  const notePath = derivedNotePathForDocx(docxAbsPath);
  mkdirSync(derivedDir(), { recursive: true });
  const result = await extractDocxInWorker(docxAbsPath, signal);
  if (result.messages.length) {
    const sample = result.messages.slice(0, 3).join('; ');
    log.info(`docx_extract ${path.basename(docxAbsPath)}: ${result.messages.length} warning(s): ${sample}`);
  }
  const body = result.markdown.trim();
  const content = body ? `${body}\n\n${DOCX_COMPLETE_MARKER}\n` : `${DOCX_COMPLETE_MARKER}\n`;
  writeFileSync(notePath, content, 'utf8');
  return { notePath };
}

export function estimateDocxCostFromBytes(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / 1024));
}

function estimateDocxCost(absPath: string): number {
  try {
    return estimateDocxCostFromBytes(statSync(absPath).size);
  } catch {
    return 0;
  }
}

export const DOCX_SPEC: ConversionSpec = {
  kind: 'docx_extract',
  lane: 'light',
  cost: 0,
  estimateCost: estimateDocxCost,
  matches: isDocxFile,
  derivedNote: derivedNotePathForDocx,
  completeMarker: { text: DOCX_COMPLETE_MARKER, tailBytes: 2048 },
  derivedReady: (_docxAbsPath, notePath) => !hasNoExtractableText(notePath),
  validatePrepared: async (bytes) => {
    const text = bytes.toString('utf8').replace(DOCX_COMPLETE_MARKER, '').trim();
    return text.length > 0;
  },
  interactive: true,
  convert: convertDocx,
  cleanupDerived: (docxAbsPath) => rmSync(derivedNotePathForDocx(docxAbsPath), { force: true }),
};