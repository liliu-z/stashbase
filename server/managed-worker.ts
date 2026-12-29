/**
 * Shared Node `worker_threads` execution wrapper for bounded host workers
 * (PDF, DOCX, PPTX, spreadsheet).
 *
 * Centralizes cross-platform worker invariants:
 * - Defaults `execArgv: []` so workers never inherit `--import tsx` loader
 *   hooks (which can trigger Windows 0xC0000005 access violations alongside
 *   native/ESM teardown).
 * - Coordinates abort signals, total timeouts, and optional inactivity timers.
 * - On normal completion, briefly waits for natural worker exit before falling
 *   back to `worker.terminate()`, avoiding mid-teardown crashes on Windows
 *   Node 24 while still guaranteeing the worker has exited before the returned
 *   Promise settles.
 */
import { Worker, type ResourceLimits } from 'node:worker_threads';

const DEFAULT_GRACEFUL_EXIT_MS = 1_000;

interface ManagedWorkerControls<T> {
  resolve(value: T): void;
  reject(error: unknown, options?: { forceTerminate?: boolean }): void;
  resetInactivity(): void;
}

interface ManagedWorkerOptions<T> {
  /** Resolved worker script URL. Callers should pass `new URL('./<name>-worker.mjs', import.meta.url)`
   *  directly so bundler analysis and `check-built-workers.mjs` keep seeing every worker entry. */
  entry: URL | string;
  workerData?: unknown;
  /** Defaults to `[]`; set explicitly only for unbuilt `.ts` workers that require a loader. */
  execArgv?: string[];
  resourceLimits?: ResourceLimits;
  signal?: AbortSignal;
  totalTimeoutMs: number;
  inactivityTimeoutMs?: number;
  gracefulExitMs?: number;
  onMessage(message: unknown, controls: ManagedWorkerControls<T>): void;
  onAbortError?: (signal: AbortSignal) => unknown;
  onStartError?: (error: unknown) => unknown;
  onWorkerError?: (error: Error) => unknown;
  onTimeoutError?: (kind: 'total' | 'inactivity', timeoutMs: number) => unknown;
  onEarlyExitError?: (code: number) => unknown;
}

export function runManagedWorker<T>(options: ManagedWorkerOptions<T>): Promise<T> {
  const {
    entry,
    workerData,
    execArgv = [],
    resourceLimits,
    signal,
    totalTimeoutMs,
    inactivityTimeoutMs,
    gracefulExitMs = DEFAULT_GRACEFUL_EXIT_MS,
    onMessage,
    onAbortError,
    onStartError,
    onWorkerError,
    onTimeoutError,
    onEarlyExitError,
  } = options;

  const abortError = (activeSignal: AbortSignal): unknown => (
    onAbortError
      ? onAbortError(activeSignal)
      : (activeSignal.reason ?? new Error('Worker operation cancelled.'))
  );

  if (signal?.aborted) {
    return Promise.reject(abortError(signal));
  }

  return new Promise<T>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(entry, {
        execArgv,
        ...(workerData !== undefined ? { workerData } : {}),
        ...(resourceLimits !== undefined ? { resourceLimits } : {}),
      });
    } catch (error) {
      reject(onStartError ? onStartError(error) : error);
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
      outcome: { ok: true; value: T } | { ok: false; error: unknown },
      forceTerminate = false,
    ) => {
      if (stopping) return;
      stopping = true;
      cleanup();
      const done = () => {
        if (outcome.ok) resolve(outcome.value);
        else reject(outcome.error);
      };
      if (forceTerminate || gracefulExitMs <= 0) {
        void worker.terminate().catch(() => undefined).then(done);
        return;
      }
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
      }, gracefulExitMs);
      grace.unref?.();
    };

    const armInactivityTimer = () => {
      if (inactivityTimeoutMs === undefined) return;
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        const error = onTimeoutError
          ? onTimeoutError('inactivity', inactivityTimeoutMs)
          : new Error(`Worker timed out after ${inactivityTimeoutMs}ms without progress`);
        finish({ ok: false, error }, true);
      }, inactivityTimeoutMs);
      inactivityTimer.unref?.();
    };

    const onAbort = () => {
      finish({ ok: false, error: abortError(signal!) }, true);
    };

    armInactivityTimer();
    totalTimer = setTimeout(() => {
      const error = onTimeoutError
        ? onTimeoutError('total', totalTimeoutMs)
        : new Error(`Worker timed out after ${totalTimeoutMs}ms`);
      finish({ ok: false, error }, true);
    }, totalTimeoutMs);
    totalTimer.unref?.();

    const controls: ManagedWorkerControls<T> = {
      resolve(value) {
        finish({ ok: true, value });
      },
      reject(error, rejectOptions) {
        finish({ ok: false, error }, rejectOptions?.forceTerminate ?? false);
      },
      resetInactivity: armInactivityTimer,
    };

    worker.on('message', (message: unknown) => {
      if (stopping) return;
      try {
        onMessage(message, controls);
      } catch (error) {
        finish({ ok: false, error });
      }
    });

    worker.once('error', (error: Error) => {
      finish({ ok: false, error: onWorkerError ? onWorkerError(error) : error });
    });

    worker.once('exit', (code: number) => {
      if (stopping) return;
      stopping = true;
      cleanup();
      reject(
        onEarlyExitError
          ? onEarlyExitError(code)
          : new Error(`Worker exited before producing a result (code ${code})`),
      );
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}
