/** Shared disposable Web Worker runner with bounded timeout and abort
 *  propagation for direct document asset previews. */

export interface DisposableWorkerClient {
  addEventListener(type: 'error', listener: (event: ErrorEvent) => void): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  postMessage(message: unknown, transfer: Transferable[]): void;
  removeEventListener(type: 'error', listener: (event: ErrorEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  terminate(): void;
}

export type PreviewFetchRequest = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export function createBoundedPreviewSignal(
  parentSignal: AbortSignal,
  timeoutMs: number,
  timeoutMessage: string,
): { signal: AbortSignal; didTimeout: () => boolean; dispose: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort(parentSignal.reason);
  parentSignal.addEventListener('abort', abort, { once: true });
  if (parentSignal.aborted) abort();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException(timeoutMessage, 'TimeoutError'));
  }, timeoutMs);
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', abort);
    },
  };
}

export function runDisposableWorker<TResult>({
  cancelMessage,
  onMessage,
  onWorkerError,
  request,
  signal,
  transfer,
  worker,
}: {
  cancelMessage: string;
  onMessage(
    data: unknown,
    finish: (outcome: { value: TResult } | { error: unknown }) => void,
  ): void;
  onWorkerError(event: ErrorEvent): unknown;
  request: unknown;
  signal: AbortSignal;
  transfer: Transferable[];
  worker: DisposableWorkerClient;
}): Promise<TResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (outcome: { value: TResult } | { error: unknown }) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      worker.removeEventListener('message', receive);
      worker.removeEventListener('error', fail);
      worker.terminate();
      if ('value' in outcome) resolve(outcome.value);
      else reject(outcome.error);
    };
    const abort = () => {
      finish({ error: signal.reason ?? new DOMException(cancelMessage, 'AbortError') });
    };
    const receive = (event: MessageEvent<unknown>) => {
      onMessage(event.data, finish);
    };
    const fail = (event: ErrorEvent) => {
      event.preventDefault();
      finish({ error: onWorkerError(event) });
    };
    worker.addEventListener('message', receive);
    worker.addEventListener('error', fail);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    try {
      worker.postMessage(request, transfer);
    } catch (error) {
      finish({ error });
    }
  });
}
