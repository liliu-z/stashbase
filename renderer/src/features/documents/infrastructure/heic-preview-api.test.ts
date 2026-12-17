import { describe, expect, it, vi } from 'vite-plus/test';

import { HEIC_IMAGE_MESSAGES } from '@/features/documents/application/failure-messages';
import { HeicImageError } from '@/features/documents/application/ports';

import { createHeicPreviewDecoder, type HeicWorkerClient } from './heic-preview-api';

type WorkerListener = ((event: ErrorEvent) => void) & ((event: MessageEvent<unknown>) => void);

class FakeWorker implements HeicWorkerClient {
  private listeners = new Map<string, Set<WorkerListener>>();
  terminated = false;

  constructor(private readonly onPost?: (worker: FakeWorker) => void) {}

  addEventListener(type: 'error', listener: (event: ErrorEvent) => void): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  addEventListener(type: string, listener: WorkerListener): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: 'error', listener: (event: ErrorEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  removeEventListener(type: string, listener: WorkerListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  postMessage(): void {
    this.onPost?.(this);
  }

  emitMessage(data: unknown): void {
    const event = { data } as MessageEvent<unknown>;
    for (const listener of this.listeners.get('message') ?? []) listener(event);
  }

  terminate(): void {
    this.terminated = true;
  }
}

describe('HEIC preview decoder', () => {
  it('returns the decoded PNG blob from the worker', async () => {
    const expectedBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    const worker = new FakeWorker((w) =>
      queueMicrotask(() => w.emitMessage({ ok: true, kind: 'blob', blob: expectedBlob })),
    );
    const decode = createHeicPreviewDecoder({
      createWorker: () => worker,
      fetchRequest: vi.fn(async () => new Response(new Uint8Array(16))),
    });

    await expect(
      decode('http://127.0.0.1/asset/photo.heic?v=1', new AbortController().signal),
    ).resolves.toBe(expectedBlob);
    expect(worker.terminated).toBe(true);
  });

  it('rejects declared oversized payloads before buffering bytes', async () => {
    const cancel = vi.fn(async () => undefined);
    const response = {
      body: { cancel, getReader: vi.fn() },
      headers: new Headers({ 'content-length': '2048' }),
      ok: true,
      status: 200,
    } as unknown as Response;

    const decode = createHeicPreviewDecoder({
      createWorker: () => new FakeWorker(),
      fetchRequest: vi.fn(async () => response),
      maxBytes: 1024,
    });

    await expect(
      decode('http://127.0.0.1/asset/huge.heic?v=1', new AbortController().signal),
    ).rejects.toMatchObject({
      kind: 'oversized',
      message: HEIC_IMAGE_MESSAGES.oversized,
    } satisfies Partial<HeicImageError>);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('maps worker missing-codec and corrupt errors to actionable messages', async () => {
    for (const kind of ['missing-codec', 'corrupt', 'oversized'] as const) {
      const worker = new FakeWorker((w) =>
        queueMicrotask(() =>
          w.emitMessage({ ok: false, failureKind: kind, detail: `detail:${kind}` }),
        ),
      );
      const decode = createHeicPreviewDecoder({
        createWorker: () => worker,
        fetchRequest: vi.fn(async () => new Response(new Uint8Array(16))),
      });
      await expect(
        decode('http://127.0.0.1/asset/photo.heic?v=1', new AbortController().signal),
      ).rejects.toMatchObject({
        kind,
        message: HEIC_IMAGE_MESSAGES[kind],
      } satisfies Partial<HeicImageError>);
    }
  });

  it('terminates the worker immediately when aborted', async () => {
    const worker = new FakeWorker();
    const controller = new AbortController();
    const decode = createHeicPreviewDecoder({
      createWorker: () => {
        queueMicrotask(() => controller.abort());
        return worker;
      },
      fetchRequest: vi.fn(async () => new Response(new Uint8Array(16))),
    });

    await expect(
      decode('http://127.0.0.1/asset/photo.heic?v=1', controller.signal),
    ).rejects.toBeDefined();
    expect(worker.terminated).toBe(true);
  });
});
