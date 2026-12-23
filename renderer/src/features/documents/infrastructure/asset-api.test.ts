import { describe, expect, it, vi } from 'vite-plus/test';

import { DocumentAssetError, ImagePreviewError } from '@/features/documents/application/ports';
import type { HttpClient } from '@/platform/http/client';
import { externalSource } from '@/shared/domain/external-source';

import { createDocumentAssetAdapter } from './asset-api';

describe('document asset API', () => {
  it('resolves a version-keyed explicit-folder asset URL', async () => {
    const client: HttpClient = {
      request: vi.fn(async () => ({
        body: null,
        headers: { 'x-stashbase-file-version': 'v 2' },
        status: 204,
      })),
    };
    const api = createDocumentAssetAdapter(client, 'http://127.0.0.1:8090');

    await expect(
      api.load(
        { folderPath: '/project/archive', path: 'images/cover one.png' },
        new AbortController().signal,
      ),
    ).resolves.toEqual({
      kind: 'source',
      url: 'http://127.0.0.1:8090/asset/__folder/%252Fproject%252Farchive/images/cover%20one.png?v=v+2',
      version: 'v 2',
    });
    expect(client.request).toHaveBeenCalledWith({
      method: 'HEAD',
      path: '/api/files/images/cover%20one.png?folder=%2Fproject%2Farchive',
      signal: expect.any(AbortSignal),
    });
  });

  it('returns the direct source asset for DOCX files without a derived HTML fallback', async () => {
    const client: HttpClient = {
      request: vi.fn(async () => ({
        body: null,
        headers: { 'x-stashbase-file-version': 'v1' },
        status: 204,
      })),
    };
    const api = createDocumentAssetAdapter(client, 'http://127.0.0.1:8090');

    await expect(
      api.load(
        { folderPath: '/project', path: 'reports/summary.docx' },
        new AbortController().signal,
      ),
    ).resolves.toEqual({
      kind: 'docx',
      url: 'http://127.0.0.1:8090/asset/__folder/%252Fproject/reports/summary.docx?v=v1',
      version: 'v1',
    });
  });

  it('adds a compatible audio fallback for media assets', async () => {
    const api = createDocumentAssetAdapter(
      {
        request: vi.fn(async () => ({
          body: null,
          headers: { 'x-stashbase-file-version': 'v1' },
          status: 204,
        })),
      },
      'http://127.0.0.1:8090',
    );

    await expect(
      api.load(
        { folderPath: '/project', path: 'recordings/demo.mp4' },
        new AbortController().signal,
      ),
    ).resolves.toEqual({
      kind: 'media',
      url: 'http://127.0.0.1:8090/asset/__folder/%252Fproject/recordings/demo.mp4?v=v1',
      version: 'v1',
    });
  });

  it('rejects missing versions and lost scopes', async () => {
    const invalid = createDocumentAssetAdapter(
      { request: vi.fn(async () => ({ body: null, status: 204 })) },
      'http://127.0.0.1:8090',
    );
    await expect(
      invalid.load({ folderPath: '/project', path: 'paper.pdf' }, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'invalid-response' } satisfies Partial<DocumentAssetError>);

    const lost = createDocumentAssetAdapter(
      { request: vi.fn(async () => ({ body: null, status: 410 })) },
      'http://127.0.0.1:8090',
    );
    await expect(
      lost.load({ folderPath: '/project', path: 'paper.pdf' }, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'scope-lost' } satisfies Partial<DocumentAssetError>);
  });

  it('identifies undecodable HTML from a HEAD response without a body', async () => {
    const api = createDocumentAssetAdapter(
      { request: vi.fn(async () => ({ body: null, status: 415 })) },
      'http://127.0.0.1:8090',
    );
    await expect(
      api.load({ folderPath: '/project', path: 'legacy.htm' }, new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'unsupported-encoding' } satisfies Partial<DocumentAssetError>);
  });

  it('decodes HEIC preview blobs and classifies structured decoder errors', async () => {
    const client: HttpClient = {
      request: vi.fn(async () => ({ body: null, status: 204 })),
    };

    const okApi = createDocumentAssetAdapter(
      client,
      'http://127.0.0.1:8090',
      async () =>
        new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
          headers: { 'content-type': 'image/jpeg' },
          status: 200,
        }),
    );
    const blob = await okApi.loadImagePreview?.(
      'http://127.0.0.1:8090/asset/photo.heic?v=1',
      new AbortController().signal,
    );
    expect(blob).toBeInstanceOf(Blob);
    expect(blob?.size).toBe(3);

    const cases: Array<[number, string, ImagePreviewError['kind']]> = [
      [501, 'HEIC_CODEC_MISSING', 'missing-codec'],
      [422, 'HEIC_CORRUPT', 'corrupt'],
      [413, 'HEIC_TOO_LARGE', 'too-large'],
      [504, 'HEIC_DECODE_TIMEOUT', 'timeout'],
      [404, 'NOT_FOUND', 'missing'],
    ];
    for (const [status, code, kind] of cases) {
      const api = createDocumentAssetAdapter(
        client,
        'http://127.0.0.1:8090',
        async () =>
          new Response(JSON.stringify({ code, error: 'failed' }), {
            headers: { 'content-type': 'application/json' },
            status,
          }),
      );
      await expect(
        api.loadImagePreview?.(
          'http://127.0.0.1:8090/asset/photo.heic?v=1',
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ kind } satisfies Partial<ImagePreviewError>);
    }

    const nonImageApi = createDocumentAssetAdapter(
      client,
      'http://127.0.0.1:8090',
      async () =>
        new Response('<html>oops</html>', {
          headers: { 'content-type': 'text/html' },
          status: 200,
        }),
    );
    await expect(
      nonImageApi.loadImagePreview?.(
        'http://127.0.0.1:8090/asset/photo.heic?v=1',
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ kind: 'invalid-response' } satisfies Partial<ImagePreviewError>);
  });

  it('builds synchronous folder-scoped asset URLs and rejects external or invalid sources', () => {
    const api = createDocumentAssetAdapter(
      { request: vi.fn(async () => ({ body: null, status: 204 })) },
      'http://127.0.0.1:8090',
    );

    expect(
      api.assetUrl?.({ folderPath: '/project/archive', path: 'assets/readme/cover #1.png' }),
    ).toBe(
      'http://127.0.0.1:8090/asset/__folder/%252Fproject%252Farchive/assets/readme/cover%20%231.png',
    );
    expect(
      api.assetUrl?.(externalSource('grant-token-abcdefghijklmn', '/tmp/photo.png')),
    ).toBeNull();
    expect(api.assetUrl?.({ folderPath: '', path: 'a.png' })).toBeNull();
  });
});
