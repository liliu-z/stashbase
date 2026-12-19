/** Fetch one version of a Word file and give its bytes to a disposable worker.
 * Keep the same cancellation and timeout budget for both preview paths. */
import { DOCX_PREVIEW_MESSAGES } from '@/features/documents/application/failure-messages';
import {
  DocxPreviewError,
  type DocxPreview,
  type DocxPreviewPort,
} from '@/features/documents/application/ports';
import type { ErrorReporter } from '@/platform/error-reporting';
import { FeatureError } from '@/shared/domain/feature-error';

import {
  createBoundedPreviewSignal,
  runDisposableWorker,
  type DisposableWorkerClient,
  type PreviewFetchRequest,
} from './worker-preview';

const DIRECT_PREVIEW_TIMEOUT_MS = 20_000;

interface DocxPreviewApiOptions {
  reportError?: ErrorReporter | undefined;
  createWorker?: () => DisposableWorkerClient | Promise<DisposableWorkerClient>;
  fetchRequest?: PreviewFetchRequest;
  timeoutMs?: number;
}

async function createDocxWorker(): Promise<DisposableWorkerClient> {
  const { default: DocxPreviewWorker } = await import('./docx-preview.worker?worker');
  return new DocxPreviewWorker();
}

class DocxWorkerCrashError extends FeatureError {
  constructor(message?: string) {
    super('DocxWorkerCrashError', 'unavailable', message || 'DOCX preview worker crashed');
  }
}

function convert(
  worker: DisposableWorkerClient,
  arrayBuffer: ArrayBuffer,
  signal: AbortSignal,
  fallbackOnly: boolean,
): Promise<DocxPreview> {
  return runDisposableWorker<DocxPreview>({
    worker,
    request: fallbackOnly ? { arrayBuffer, fallbackOnly: true } : { arrayBuffer },
    transfer: [arrayBuffer],
    signal,
    cancelMessage: 'DOCX preview cancelled',
    onMessage(message, finish) {
      if (
        message &&
        typeof message === 'object' &&
        (message as Record<string, unknown>).ok === true &&
        typeof (message as Record<string, unknown>).html === 'string'
      ) {
        const { html, css } = message as DocxPreview;
        finish({ value: typeof css === 'string' ? { html, css } : { html } });
        return;
      }
      // The converter's own diagnostic names a DOCX feature it choked on, so
      // it is kept as the cause; what a reader sees comes off the ladder.
      const detail =
        message &&
        typeof message === 'object' &&
        (message as Record<string, unknown>).ok === false &&
        typeof (message as Record<string, unknown>).detail === 'string'
          ? (message as { detail: string }).detail
          : null;
      finish({
        error: new DocxPreviewError(
          'invalid-response',
          DOCX_PREVIEW_MESSAGES['invalid-response'],
          detail === null ? undefined : { cause: new Error(detail) },
        ),
      });
    },
    onWorkerError(event) {
      // Stop the handled worker error from also bubbling to window.onerror as
      // a duplicate renderer/uncaught crash; createDocxPreviewAdapter reports it.
      return fallbackOnly
        ? new DocxPreviewError(
            'unavailable',
            DOCX_PREVIEW_MESSAGES.unavailable,
            event.message ? { cause: new Error(event.message) } : undefined,
          )
        : new DocxWorkerCrashError(event.message);
    },
  });
}

export function createDocxPreviewAdapter({
  createWorker = createDocxWorker,
  fetchRequest = fetch,
  timeoutMs = DIRECT_PREVIEW_TIMEOUT_MS,
  reportError,
}: DocxPreviewApiOptions = {}): DocxPreviewPort {
  return {
    async load(resource, signal) {
      const bounded = createBoundedPreviewSignal(
        signal,
        timeoutMs,
        'DOCX direct preview timed out',
      );
      let httpStatus: number | undefined;
      try {
        const response = await fetchRequest(resource.url, { signal: bounded.signal });
        if (!response.ok) {
          httpStatus = response.status;
          throw new DocxPreviewError(
            'unavailable',
            `The DOCX source could not be loaded (HTTP ${response.status}).`,
          );
        }
        const arrayBuffer = await response.arrayBuffer();
        const runWorker = async (buffer: ArrayBuffer, fallbackOnly: boolean) => {
          const worker = await createWorker();
          if (bounded.signal.aborted) {
            worker.terminate();
            throw bounded.signal.reason;
          }
          return await convert(worker, buffer, bounded.signal, fallbackOnly);
        };
        try {
          return await runWorker(arrayBuffer.slice(0), false);
        } catch (error) {
          if (!(error instanceof DocxWorkerCrashError) || bounded.signal.aborted) throw error;
          const fallback = await runWorker(arrayBuffer, true);
          reportError?.(error, 'docx-preview', { severity: 'warning', reason: 'worker_fallback' });
          return fallback;
        }
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        reportError?.(
          error,
          'docx-preview',
          httpStatus === 404 ? { severity: 'warning', reason: 'http_404' } : undefined,
        );
        if (bounded.didTimeout()) {
          throw new DocxPreviewError(
            'timeout',
            'The direct DOCX preview took too long. The prepared preview may still be available.',
            { cause: error },
          );
        }
        if (error instanceof DocxPreviewError) throw error;
        throw new DocxPreviewError('unavailable', 'The DOCX preview could not be created.', {
          cause: error,
        });
      } finally {
        bounded.dispose();
      }
    },
  };
}
