import { describe, expect, it, vi } from 'vite-plus/test';

import { AgentContextError } from '@/features/agent/application/ports';
import {
  MAX_ATTACH_BATCH_BYTES,
  MAX_ATTACH_FILE_BYTES,
  MAX_ATTACH_FILES,
} from '@/protocols/http/agent-context';
import { httpClient } from '@/test/fakes/http';

import { createAgentContextAdapter } from './context-api';

const origin = 'http://127.0.0.1:43123';
const source = { folderPath: '/Library/Research', path: 'papers/report.pdf' };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    status,
  });
}

async function kindOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'resolved';
  } catch (error) {
    return error instanceof AgentContextError ? error.kind : 'other';
  }
}

describe('Agent context API', () => {
  it('resolves a derived source through the JSON client', async () => {
    const http = httpClient({
      available: true,
      folder: 'Research',
      kind: 'derived',
      path: '/Library/Research/papers/report.pdf',
      reason: '',
      sourceFormat: 'pdf',
      sourcePath: 'papers/report.pdf',
    });
    const api = createAgentContextAdapter(http, origin);
    const resolved = await api.resolve(source, new AbortController().signal);
    expect(resolved).toMatchObject({
      kind: 'derived',
      path: '/Library/Research/papers/report.pdf',
    });
    const request = vi.mocked(http.request).mock.calls[0]?.[0];
    expect(request?.path).toBe(
      `/api/project/agent-context-file?${new URLSearchParams({ path: '/Library/Research/papers/report.pdf' })}`,
    );
  });

  it('maps a missing file, an unsupported format, and an invalid body', async () => {
    const signal = new AbortController().signal;
    expect(
      await kindOf(
        createAgentContextAdapter(httpClient({ error: 'not found' }, 404), origin).resolve(
          source,
          signal,
        ),
      ),
    ).toBe('not-found');
    expect(
      await kindOf(
        createAgentContextAdapter(httpClient({ error: 'unsupported format' }, 415), origin).resolve(
          source,
          signal,
        ),
      ),
    ).toBe('unsupported');
    expect(
      await kindOf(
        createAgentContextAdapter(httpClient({ path: 1 }), origin).resolve(source, signal),
      ),
    ).toBe('invalid-response');
  });

  it('uploads transient files as multipart to the server origin', async () => {
    const fetchRequest = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({
        files: [
          { name: 'shot.png', path: '/tmp/stashbase-attachments/1/shot.png' },
          { error: 'write failed', name: 'big.bin' },
        ],
      }),
    );
    const api = createAgentContextAdapter(httpClient(null), origin, fetchRequest);
    const outcomes = await api.upload(
      [new File(['png'], 'shot.png', { type: 'image/png' }), new File(['x'], 'big.bin')],
      new AbortController().signal,
      '/project/Research',
    );
    expect(outcomes).toEqual([
      { name: 'shot.png', path: '/tmp/stashbase-attachments/1/shot.png' },
      { error: 'write failed', name: 'big.bin' },
    ]);
    const [url, init] = fetchRequest.mock.calls[0] ?? [];
    expect(String(url)).toBe(`${origin}/api/agent/attach`);
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('x-stashbase-request-id')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    const form = init?.body;
    if (!(form instanceof FormData)) throw new Error('The upload sent no multipart body.');
    expect(form.get('folder')).toBe('/project/Research');
    expect(form.getAll('files').map((entry) => (entry instanceof File ? entry.name : ''))).toEqual([
      'shot.png',
      'big.bin',
    ]);
  });

  it('maps a failed upload to unavailable with the server message', async () => {
    const api = createAgentContextAdapter(
      httpClient(null),
      origin,
      vi.fn(async () => jsonResponse({ error: 'could not secure attachment storage' }, 500)),
    );
    const promise = api.upload(
      [new File(['x'], 'a.txt')],
      new AbortController().signal,
      '/project/Research',
    );
    await expect(promise).rejects.toMatchObject({
      kind: 'unavailable',
      message: 'could not secure attachment storage',
    });
  });

  it('refuses oversized files, oversized batches, and excessive file counts before calling fetch', async () => {
    const reportError = vi.fn();
    const fetchRequest = vi.fn();
    const api = createAgentContextAdapter(
      { ...httpClient(null), reportError },
      origin,
      fetchRequest,
    );

    const oversized = new File(['x'], 'video.mov', { type: 'video/quicktime' });
    Object.defineProperty(oversized, 'size', { value: MAX_ATTACH_FILE_BYTES + 1 });
    await expect(
      api.upload([oversized], new AbortController().signal, '/project/Research', 'drop_chat'),
    ).rejects.toMatchObject({ kind: 'too-large' });
    expect(fetchRequest).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenLastCalledWith(
      expect.any(Error),
      'attachment',
      expect.objectContaining({
        action: 'drop_chat',
        file_count: 1,
        file_extensions: ['.mov'],
        file_mime_types: ['video/quicktime'],
        max_file_bytes: MAX_ATTACH_FILE_BYTES + 1,
        reason: 'file_too_large',
        route: '/api/agent/attach',
        severity: 'warning',
      }),
    );

    const chunkSize = Math.floor(MAX_ATTACH_BATCH_BYTES / 5) + 1;
    const oversizedBatch = Array.from({ length: 5 }, (_, index) => {
      const file = new File(['x'], `part-${index}.pdf`, { type: 'application/pdf' });
      Object.defineProperty(file, 'size', { value: chunkSize });
      return file;
    });
    await expect(
      api.upload(oversizedBatch, new AbortController().signal, '/project/Research', 'composer'),
    ).rejects.toMatchObject({ kind: 'too-large' });
    expect(reportError).toHaveBeenLastCalledWith(
      expect.any(Error),
      'attachment',
      expect.objectContaining({ reason: 'batch_too_large', severity: 'warning' }),
    );

    const tooMany = Array.from(
      { length: MAX_ATTACH_FILES + 1 },
      (_, index) => new File(['x'], `f-${index}.txt`, { type: 'text/plain' }),
    );
    await expect(
      api.upload(tooMany, new AbortController().signal, '/project/Research', 'paste'),
    ).rejects.toMatchObject({ kind: 'too-many' });
    expect(reportError).toHaveBeenLastCalledWith(
      expect.any(Error),
      'attachment',
      expect.objectContaining({ reason: 'too_many_files', severity: 'warning' }),
    );
  });

  it('distinguishes unreadable local files from readable transport failures on Failed to fetch', async () => {
    const reportError = vi.fn();
    const fetchRequest = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const api = createAgentContextAdapter(
      { ...httpClient(null), reportError },
      origin,
      fetchRequest,
    );

    const bundle = new File([], 'Slides.key');
    Object.defineProperty(bundle, 'slice', {
      value: () => ({
        arrayBuffer: async () => {
          const err = new Error('Permission denied');
          err.name = 'NotReadableError';
          throw err;
        },
      }),
    });
    await expect(
      api.upload([bundle], new AbortController().signal, '/project/Research', 'drop_chat'),
    ).rejects.toMatchObject({ kind: 'unreadable' });
    expect(reportError).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: 'Failed to fetch',
        name: 'TypeError',
        request_id: expect.any(String),
      }),
      'attachment',
      expect.objectContaining({
        action: 'drop_chat',
        file_count: 1,
        file_extensions: ['.key'],
        file_mime_types: ['(empty)'],
        reason: 'file_unreadable',
        route: '/api/agent/attach',
        severity: 'warning',
        unreadable_error: 'NotReadableError: Permission denied',
        unreadable_files: 1,
        zero_byte_files: 1,
      }),
    );

    const readable = new File(['hello'], 'report.pdf', { type: 'application/pdf' });
    await expect(
      api.upload([readable], new AbortController().signal, '/project/Research', 'composer'),
    ).rejects.toMatchObject({ kind: 'unavailable' });
    const [, operation, context] = reportError.mock.calls.at(-1) ?? [];
    expect(operation).toBe('attachment');
    expect(context).toMatchObject({
      action: 'composer',
      file_count: 1,
      file_extensions: ['.pdf'],
      file_mime_types: ['application/pdf'],
      reason: 'fetch_failed',
      route: '/api/agent/attach',
      unreadable_files: 0,
    });
    expect(context?.severity).toBeUndefined();
  });

  it('maps HTTP 413 and LIMIT_FILE_COUNT responses to too-large and too-many', async () => {
    const api413 = createAgentContextAdapter(
      httpClient(null),
      origin,
      vi.fn(async () => jsonResponse({ error: 'file is too large to attach' }, 413)),
    );
    await expect(
      api413.upload([new File(['x'], 'a.pdf')], new AbortController().signal, '/project/Research'),
    ).rejects.toMatchObject({ kind: 'too-large' });

    const apiCount = createAgentContextAdapter(
      httpClient(null),
      origin,
      vi.fn(async () =>
        jsonResponse(
          { code: 'LIMIT_FILE_COUNT', error: 'too many files in one attachment batch' },
          400,
        ),
      ),
    );
    await expect(
      apiCount.upload(
        [new File(['x'], 'a.pdf')],
        new AbortController().signal,
        '/project/Research',
      ),
    ).rejects.toMatchObject({ kind: 'too-many' });
  });
});
