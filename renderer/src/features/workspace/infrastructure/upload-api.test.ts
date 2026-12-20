import { describe, expect, it, vi } from 'vite-plus/test';

import { createUploadAdapter } from './upload-api';

const signal = new AbortController().signal;

describe('upload API', () => {
  it('posts multipart files with their folder and destination and maps published paths', async () => {
    const fetchRequest = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ files: [{ file: 'image.png' }] }), { status: 200 }),
    );
    const api = createUploadAdapter('http://127.0.0.1:43123', fetchRequest);
    const settled = await api.upload(
      '/project/research',
      [
        {
          blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
          name: 'image.png',
        },
      ],
      signal,
      'drafts',
    );
    expect(settled).toEqual({ paths: ['image.png'], refused: [] });
    const call = fetchRequest.mock.calls[0];
    if (!call) throw new Error('upload never reached fetch');
    const [url, init] = call;
    expect(String(url)).toBe('http://127.0.0.1:43123/api/upload');
    const form = init?.body as FormData;
    expect(form.get('folder')).toBe('/project/research');
    expect(form.get('dir')).toBe('drafts');
    expect(form.getAll('paths')).toEqual(['image.png']);
    expect((form.get('files') as File).name).toBe('image.png');
  });

  it('preserves partial success and identifies only refused request indices', async () => {
    const fetchRequest = vi.fn(async () =>
      Response.json({ files: [{ file: 'kept-2.md' }, { error: 'access denied', file: 'x.bin' }] }),
    );
    const files = ['kept.md', 'x.bin'].map((name) => ({ name, blob: new Blob(['fixture']) }));
    await expect(
      createUploadAdapter('http://127.0.0.1:43123', fetchRequest).upload(
        '/project',
        files,
        signal,
        '',
      ),
    ).resolves.toEqual({ paths: ['kept-2.md'], refused: [1] });
  });

  it('does not turn a lost response into a safe-to-retry failure and reports structured diagnostics', async () => {
    const reportError = vi.fn();
    const fetchRequest = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw new TypeError('Failed to fetch');
    });
    await expect(
      createUploadAdapter('http://127.0.0.1:43123', fetchRequest, reportError).upload(
        '/project',
        [{ blob: new Blob(['abc'], { type: 'application/pdf' }), name: 'Secret/doc.pdf' }],
        signal,
        '',
      ),
    ).rejects.toMatchObject({ kind: 'outcome-unknown' });

    const [, init] = fetchRequest.mock.calls[0] ?? [];
    const headers = new Headers(init?.headers);
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('x-stashbase-request-id')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Failed to fetch',
        name: 'TypeError',
        request_id: headers.get('x-stashbase-request-id'),
      }),
      'upload',
      expect.objectContaining({
        action: 'multipart-upload',
        file_count: 1,
        file_extensions: ['.pdf'],
        file_mime_types: ['application/pdf'],
        method: 'POST',
        reason: 'fetch_failed',
        route: '/api/upload',
        total_bytes: 3,
        unreadable_files: 0,
      }),
    );
  });

  it('classifies a missing folder as a lost scope', async () => {
    const fetchRequest = vi.fn(
      async () =>
        new Response(JSON.stringify({ code: 'FOLDER_NOT_FOUND', error: 'folder not found' }), {
          status: 404,
        }),
    );
    await expect(
      createUploadAdapter('http://127.0.0.1:43123', fetchRequest).upload('/gone', [], signal, ''),
    ).rejects.toMatchObject({ kind: 'scope-lost', message: 'folder not found' });
  });

  it('forwards explicit overwrite names on multipart upload and classifies KIND_MISMATCH as conflict', async () => {
    const fetchRequest = vi
      .fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response(JSON.stringify({ files: [{ file: 'existing.md' }] }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ files: [{ file: 'existing.md' }] }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'KIND_MISMATCH',
            error: 'Cannot replace folder “pack” with a file.',
          }),
          { status: 409 },
        ),
      );
    const api = createUploadAdapter('http://127.0.0.1:43123', fetchRequest);
    await api.upload(
      '/project/research',
      [{ blob: new Blob(['v2']), name: 'existing.md' }],
      signal,
      'drafts',
      { overwriteNames: ['existing.md', 'pack'] },
    );
    const form = fetchRequest.mock.calls[0]?.[1]?.body as FormData;
    expect(form.getAll('overwrite')).toEqual(['existing.md', 'pack']);

    await expect(
      api.upload('/project/research', [{ blob: new Blob(['x']), name: 'pack' }], signal, '', {
        overwriteNames: ['pack'],
      }),
    ).rejects.toMatchObject({
      kind: 'conflict',
      message: 'Cannot replace folder “pack” with a file.',
    });
  });
});
