import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { DocxPreviewError } from '@/features/documents/application/ports';

import { createDocxPreviewAdapter } from './docx-preview-api';

class FakeWorker {
  readonly listeners = {
    error: new Set<(event: ErrorEvent) => void>(),
    message: new Set<(event: MessageEvent<unknown>) => void>(),
  };
  readonly postMessage = vi.fn((_message: unknown, _transfer: Transferable[]) => undefined);
  readonly terminate = vi.fn();

  addEventListener(type: 'error' | 'message', listener: (event: never) => void) {
    (this.listeners[type] as Set<(event: never) => void>).add(listener);
  }

  dispatchError(event: ErrorEvent) {
    for (const listener of this.listeners.error) {
      listener(event);
    }
  }

  dispatchMessage(data: unknown) {
    for (const listener of this.listeners.message) {
      listener(new MessageEvent('message', { data }));
    }
  }

  removeEventListener(type: 'error' | 'message', listener: (event: never) => void) {
    (this.listeners[type] as Set<(event: never) => void>).delete(listener);
  }
}

const resource = {
  kind: 'docx' as const,
  url: 'http://127.0.0.1:8090/asset/report.docx?v=one',
  version: 'one',
};

afterEach(() => vi.useRealTimers());

describe('DOCX preview API', () => {
  it('transfers source bytes to one worker and returns its sanitized HTML', async () => {
    const worker = new FakeWorker();
    const bytes = new Uint8Array([80, 75, 3, 4]);
    const api = createDocxPreviewAdapter({
      createWorker: () => worker,
      fetchRequest: vi.fn(async () => new Response(bytes, { status: 200 })),
    });
    const result = api.load(resource, new AbortController().signal);
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce());
    const message = worker.postMessage.mock.calls[0]?.[0] as { arrayBuffer: ArrayBuffer };
    const transfer = worker.postMessage.mock.calls[0]?.[1];
    expect(Array.from(new Uint8Array(message.arrayBuffer))).toEqual(Array.from(bytes));
    expect(transfer).toEqual([message.arrayBuffer]);

    const pages = { html: '<section>Report</section>', css: 'section{width:612pt}' };
    worker.dispatchMessage({ ...pages, ok: true });
    await expect(result).resolves.toEqual(pages);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('terminates conversion on cancellation and classifies malformed worker replies', async () => {
    const cancelledWorker = new FakeWorker();
    const controller = new AbortController();
    const cancelledApi = createDocxPreviewAdapter({
      createWorker: () => cancelledWorker,
      fetchRequest: vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    });
    const cancelled = cancelledApi.load(resource, controller.signal);
    await vi.waitFor(() => expect(cancelledWorker.postMessage).toHaveBeenCalledOnce());
    controller.abort(new DOMException('closed', 'AbortError'));
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelledWorker.terminate).toHaveBeenCalledOnce();

    const invalidWorker = new FakeWorker();
    const invalidApi = createDocxPreviewAdapter({
      createWorker: () => invalidWorker,
      fetchRequest: vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    });
    const invalid = invalidApi.load(resource, new AbortController().signal);
    await vi.waitFor(() => expect(invalidWorker.postMessage).toHaveBeenCalledOnce());
    invalidWorker.dispatchMessage({ ok: true });
    await expect(invalid).rejects.toMatchObject({
      kind: 'invalid-response',
    } satisfies Partial<DocxPreviewError>);
    expect(invalidWorker.terminate).toHaveBeenCalledOnce();
  });

  it('bounds a stalled direct preview independently from preparation', async () => {
    vi.useFakeTimers();
    const api = createDocxPreviewAdapter({
      fetchRequest: vi.fn(
        async (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      ),
      timeoutMs: 20_000,
    });
    const pending = api.load(resource, new AbortController().signal);
    const rejection = expect(pending).rejects.toMatchObject({
      kind: 'timeout',
    } satisfies Partial<DocxPreviewError>);

    await vi.advanceTimersByTimeAsync(20_000);
    await rejection;
  });

  it('retries in fallback-only mode when the paged worker crashes with an uncaught error', async () => {
    const primaryWorker = new FakeWorker();
    const fallbackWorker = new FakeWorker();
    const createWorker = vi
      .fn<() => FakeWorker>()
      .mockReturnValueOnce(primaryWorker)
      .mockReturnValueOnce(fallbackWorker);
    const bytes = new Uint8Array([80, 75, 3, 4]);
    const reportError = vi.fn();
    const api = createDocxPreviewAdapter({
      createWorker,
      fetchRequest: vi.fn(async () => new Response(bytes, { status: 200 })),
      reportError,
    });
    const pending = api.load(resource, new AbortController().signal);
    await vi.waitFor(() => expect(primaryWorker.postMessage).toHaveBeenCalledOnce());

    const crashEvent = new ErrorEvent('error', {
      cancelable: true,
      message: 'Uncaught TypeError: t.firstElementChild.getBBox is not a function',
    });
    primaryWorker.dispatchError(crashEvent);
    expect(crashEvent.defaultPrevented).toBe(true);
    expect(primaryWorker.terminate).toHaveBeenCalledOnce();

    await vi.waitFor(() => expect(fallbackWorker.postMessage).toHaveBeenCalledOnce());
    const fallbackMessage = fallbackWorker.postMessage.mock.calls[0]?.[0] as {
      arrayBuffer: ArrayBuffer;
      fallbackOnly?: boolean;
    };
    expect(fallbackMessage.fallbackOnly).toBe(true);
    expect(Array.from(new Uint8Array(fallbackMessage.arrayBuffer))).toEqual(Array.from(bytes));
    expect(fallbackWorker.postMessage.mock.calls[0]?.[1]).toEqual([fallbackMessage.arrayBuffer]);

    fallbackWorker.dispatchMessage({ html: '<p>Fallback text</p>', ok: true });
    await expect(pending).resolves.toEqual({ html: '<p>Fallback text</p>' });
    expect(fallbackWorker.terminate).toHaveBeenCalledOnce();
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), 'docx-preview', {
      severity: 'warning',
      reason: 'worker_fallback',
    });
  });

  it('prevents uncaught worker errors from escalating to window when fallback also crashes', async () => {
    const primaryWorker = new FakeWorker();
    const fallbackWorker = new FakeWorker();
    const createWorker = vi
      .fn<() => FakeWorker>()
      .mockReturnValueOnce(primaryWorker)
      .mockReturnValueOnce(fallbackWorker);
    const reportError = vi.fn();
    const api = createDocxPreviewAdapter({
      createWorker,
      fetchRequest: vi.fn(
        async () => new Response(new Uint8Array([80, 75, 3, 4]), { status: 200 }),
      ),
      reportError,
    });
    const pending = api.load(resource, new AbortController().signal);
    await vi.waitFor(() => expect(primaryWorker.postMessage).toHaveBeenCalledOnce());

    const firstError = new ErrorEvent('error', {
      cancelable: true,
      message: 'Primary layout crash',
    });
    primaryWorker.dispatchError(firstError);
    expect(firstError.defaultPrevented).toBe(true);

    await vi.waitFor(() => expect(fallbackWorker.postMessage).toHaveBeenCalledOnce());
    const fallbackError = new ErrorEvent('error', {
      cancelable: true,
      message: 'Fallback parser crash',
    });
    fallbackWorker.dispatchError(fallbackError);

    await expect(pending).rejects.toMatchObject({
      kind: 'unavailable',
      cause: expect.objectContaining({
        message: 'Fallback parser crash',
      }),
    } satisfies Partial<DocxPreviewError>);
    expect(fallbackError.defaultPrevented).toBe(true);
    expect(primaryWorker.terminate).toHaveBeenCalledOnce();
    expect(fallbackWorker.terminate).toHaveBeenCalledOnce();
    expect(reportError).toHaveBeenCalledOnce();
    expect(reportError).toHaveBeenCalledWith(
      expect.any(DocxPreviewError),
      'docx-preview',
      undefined,
    );
  });

  it('classifies OLE compound DOCX files as encrypted without spawning a worker', async () => {
    const createWorker = vi.fn();
    const reportError = vi.fn();
    const oleBytes = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    const api = createDocxPreviewAdapter({
      createWorker,
      fetchRequest: vi.fn(async () => new Response(oleBytes, { status: 200 })),
      reportError,
    });

    await expect(api.load(resource, new AbortController().signal)).rejects.toMatchObject({
      kind: 'encrypted',
    } satisfies Partial<DocxPreviewError>);
    expect(createWorker).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledWith(expect.any(DocxPreviewError), 'docx-preview', {
      severity: 'warning',
      reason: 'encrypted',
    });
  });
});
