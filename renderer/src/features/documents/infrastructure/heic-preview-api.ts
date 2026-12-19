/** Fetch one version of a HEIC photo cleanly under size bounds and decode it in
 *  a dedicated pure-JS Web Worker without touching the original file. */
import { HEIC_IMAGE_MESSAGES } from '@/features/documents/application/failure-messages';
import { HeicImageError } from '@/features/documents/application/ports';
import type { ErrorReporter } from '@/platform/error-reporting';

import { MAX_HEIC_FILE_BYTES, type HeicFailureKind } from './heic-container';
import {
  createBoundedPreviewSignal,
  runDisposableWorker,
  type DisposableWorkerClient,
  type PreviewFetchRequest,
} from './worker-preview';

const HEIC_DECODE_TIMEOUT_MS = 25_000;

export type HeicWorkerClient = DisposableWorkerClient;

interface HeicPreviewOptions {
  createWorker?: () => HeicWorkerClient | Promise<HeicWorkerClient>;
  fetchRequest?: PreviewFetchRequest;
  maxBytes?: number;
  reportError?: ErrorReporter | undefined;
  timeoutMs?: number;
}

async function createHeicWorker(): Promise<HeicWorkerClient> {
  const { default: HeicPreviewWorker } = await import('./heic-preview.worker?worker');
  return new HeicPreviewWorker();
}

async function readBoundedArrayBuffer(response: Response, maxBytes: number): Promise<ArrayBuffer> {
  const declaredLength = Number(response.headers?.get('content-length') ?? '');
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // ignore cancellation cleanup errors
    }
    throw new HeicImageError('oversized', HEIC_IMAGE_MESSAGES.oversized);
  }
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new HeicImageError('oversized', HEIC_IMAGE_MESSAGES.oversized);
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancellation cleanup errors
      }
      throw new HeicImageError('oversized', HEIC_IMAGE_MESSAGES.oversized);
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined.buffer;
}

async function rgbaToPngBlob(width: number, height: number, buffer: ArrayBuffer): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) {
    throw new HeicImageError('invalid-response', HEIC_IMAGE_MESSAGES['invalid-response']);
  }
  context.putImageData(new ImageData(new Uint8ClampedArray(buffer), width, height), 0, 0);
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new HeicImageError('invalid-response', HEIC_IMAGE_MESSAGES['invalid-response']));
    }, 'image/png');
  });
}

function decodeInWorker(
  worker: HeicWorkerClient,
  arrayBuffer: ArrayBuffer,
  signal: AbortSignal,
): Promise<Blob> {
  return runDisposableWorker<Blob>({
    worker,
    request: { arrayBuffer },
    transfer: [arrayBuffer],
    signal,
    cancelMessage: 'HEIC preview cancelled',
    onMessage(payload, finish) {
      const data = payload as Record<string, unknown> | null;
      if (data?.ok === true && data.kind === 'blob' && data.blob instanceof Blob) {
        finish({ value: data.blob });
        return;
      }
      if (
        data?.ok === true &&
        data.kind === 'rgba' &&
        typeof data.width === 'number' &&
        typeof data.height === 'number' &&
        data.buffer instanceof ArrayBuffer
      ) {
        void rgbaToPngBlob(data.width, data.height, data.buffer).then(
          (blob) => finish({ value: blob }),
          (error) => finish({ error }),
        );
        return;
      }
      const failureKind: HeicFailureKind =
        data?.failureKind === 'missing-codec' ||
        data?.failureKind === 'oversized' ||
        data?.failureKind === 'corrupt'
          ? data.failureKind
          : 'corrupt';
      const detail = typeof data?.detail === 'string' ? data.detail : undefined;
      finish({
        error: new HeicImageError(
          failureKind,
          HEIC_IMAGE_MESSAGES[failureKind],
          detail ? { cause: new Error(detail) } : undefined,
        ),
      });
    },
    onWorkerError(event) {
      return new HeicImageError(
        'unavailable',
        HEIC_IMAGE_MESSAGES.unavailable,
        event.message ? { cause: new Error(event.message) } : undefined,
      );
    },
  });
}

export function createHeicPreviewDecoder({
  createWorker = createHeicWorker,
  fetchRequest = fetch,
  maxBytes = MAX_HEIC_FILE_BYTES,
  reportError,
  timeoutMs = HEIC_DECODE_TIMEOUT_MS,
}: HeicPreviewOptions = {}): (url: string, signal: AbortSignal) => Promise<Blob> {
  return async (url, signal) => {
    const bounded = createBoundedPreviewSignal(signal, timeoutMs, 'HEIC preview timed out');
    let httpStatus: number | undefined;
    try {
      const response = await fetchRequest(url, { signal: bounded.signal });
      if (!response.ok) {
        httpStatus = response.status;
        throw new HeicImageError('unavailable', HEIC_IMAGE_MESSAGES.unavailable);
      }
      const arrayBuffer = await readBoundedArrayBuffer(response, maxBytes);
      const worker = await createWorker();
      if (bounded.signal.aborted) {
        worker.terminate();
        throw bounded.signal.reason;
      }
      return await decodeInWorker(worker, arrayBuffer, bounded.signal);
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      reportError?.(
        error,
        'heic-preview',
        httpStatus === 404 ? { severity: 'warning', reason: 'http_404' } : undefined,
      );
      if (bounded.didTimeout()) {
        throw new HeicImageError('oversized', HEIC_IMAGE_MESSAGES.oversized, { cause: error });
      }
      if (error instanceof HeicImageError) throw error;
      throw new HeicImageError('unavailable', HEIC_IMAGE_MESSAGES.unavailable, { cause: error });
    } finally {
      bounded.dispose();
    }
  };
}
