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

const DIRECT_PREVIEW_TIMEOUT_MS = 20_000;
const OLE_COMPOUND_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

function isOleCompoundFile(arrayBuffer: ArrayBuffer): boolean {
  if (arrayBuffer.byteLength < OLE_COMPOUND_SIGNATURE.length) return false;
  const header = new Uint8Array(arrayBuffer, 0, OLE_COMPOUND_SIGNATURE.length);
  return OLE_COMPOUND_SIGNATURE.every((byte, index) => header[index] === byte);
}

interface DocxWorkerClient {
  addEventListener(type: 'error', listener: (event: ErrorEvent) => void): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  postMessage(message: unknown, transfer: Transferable[]): void;
  removeEventListener(type: 'error', listener: (event: ErrorEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  terminate(): void;
}

type FetchRequest = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface DocxPreviewApiOptions {
  reportError?: ErrorReporter | undefined;
  createWorker?: () => DocxWorkerClient | Promise<DocxWorkerClient>;
  fetchRequest?: FetchRequest;
  timeoutMs?: number;
}

async function createDocxWorker(): Promise<DocxWorkerClient> {
  const { default: DocxPreviewWorker } = await import('./docx-preview.worker?worker');
  return new DocxPreviewWorker();
}

class DocxWorkerCrashError extends FeatureError {
  constructor(message?: string) {
    super('DocxWorkerCrashError', 'unavailable', message || 'DOCX preview worker crashed');
  }
}

function convert(
  worker: DocxWorkerClient,
  arrayBuffer: ArrayBuffer,
  signal: AbortSignal,
  fallbackOnly: boolean,
): Promise<DocxPreview> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result: { error: unknown } | DocxPreview) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      worker.removeEventListener('message', receive);
      worker.removeEventListener('error', fail);
      worker.terminate();
      if ('html' in result) resolve(result);
      else reject(result.error);
    };
    const abort = () =>
      finish({ error: signal.reason ?? new DOMException('DOCX preview cancelled', 'AbortError') });
    const receive = (event: MessageEvent<unknown>) => {
      const message = event.data;
      if (
        message &&
        typeof message === 'object' &&
        (message as Record<string, unknown>).ok === true &&
        typeof (message as Record<string, unknown>).html === 'string'
      ) {
        const { html, css } = message as DocxPreview;
        finish(typeof css === 'string' ? { html, css } : { html });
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
    };
    const fail = (event: ErrorEvent) => {
      // Stop the handled worker error from also bubbling to window.onerror as
      // a duplicate renderer/uncaught crash; createDocxPreviewAdapter reports it.
      event.preventDefault();
      finish({
        error: fallbackOnly
          ? new DocxPreviewError(
              'unavailable',
              DOCX_PREVIEW_MESSAGES.unavailable,
              event.message ? { cause: new Error(event.message) } : undefined,
            )
          : new DocxWorkerCrashError(event.message),
      });
    };
    worker.addEventListener('message', receive);
    worker.addEventListener('error', fail);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    try {
      worker.postMessage(fallbackOnly ? { arrayBuffer, fallbackOnly: true } : { arrayBuffer }, [
        arrayBuffer,
      ]);
    } catch (error) {
      finish({ error });
    }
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
      const controller = new AbortController();
      let timedOut = false;
      const abort = () => controller.abort(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new DOMException('DOCX direct preview timed out', 'TimeoutError'));
      }, timeoutMs);
      let httpStatus: number | undefined;
      try {
        const response = await fetchRequest(resource.url, { signal: controller.signal });
        if (!response.ok) {
          httpStatus = response.status;
          throw new DocxPreviewError(
            'unavailable',
            `The DOCX source could not be loaded (HTTP ${response.status}).`,
          );
        }
        const arrayBuffer = await response.arrayBuffer();
        if (isOleCompoundFile(arrayBuffer)) {
          throw new DocxPreviewError('encrypted', DOCX_PREVIEW_MESSAGES.encrypted);
        }
        const runWorker = async (buffer: ArrayBuffer, fallbackOnly: boolean) => {
          const worker = await createWorker();
          if (controller.signal.aborted) {
            worker.terminate();
            throw controller.signal.reason;
          }
          return await convert(worker, buffer, controller.signal, fallbackOnly);
        };
        try {
          return await runWorker(arrayBuffer.slice(0), false);
        } catch (error) {
          if (!(error instanceof DocxWorkerCrashError) || controller.signal.aborted) throw error;
          const fallback = await runWorker(arrayBuffer, true);
          reportError?.(error, 'docx-preview', { severity: 'warning', reason: 'worker_fallback' });
          return fallback;
        }
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        const encrypted = error instanceof DocxPreviewError && error.kind === 'encrypted';
        reportError?.(
          error,
          'docx-preview',
          httpStatus === 404
            ? { severity: 'warning', reason: 'http_404' }
            : encrypted
              ? { severity: 'warning', reason: 'encrypted' }
              : undefined,
        );
        if (timedOut) {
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
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      }
    },
  };
}
