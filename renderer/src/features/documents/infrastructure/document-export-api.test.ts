import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { DocumentAssetPort } from '@/features/documents/application/ports';
import type { DocumentExportBridge } from '@/platform/electron/document-export';

import { createDocumentExportAdapter } from './document-export-api';

const source = { folderPath: '/projects/client', path: 'drafts/proposal.md' };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('document export adapter', () => {
  it('exports the live body without YAML frontmatter and supplies one operation identity', async () => {
    const requests: Parameters<DocumentExportBridge['export']>[0][] = [];
    const bridge: DocumentExportBridge = {
      export: vi.fn(async (request) => {
        requests.push(request);
        return { status: 'success' as const, name: 'proposal.pdf' };
      }),
    };
    const assets = { load: vi.fn() } as unknown as DocumentAssetPort;
    const result = await createDocumentExportAdapter(bridge, assets).export(
      {
        format: 'pdf',
        markdown: '---\ntitle: Proposal\n---\n# Visible proposal',
        name: 'proposal.md',
        source,
      },
      new AbortController().signal,
    );

    expect(result).toEqual({ status: 'success', name: 'proposal.pdf' });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      format: 'pdf',
      images: [],
      markdown: '# Visible proposal',
      name: 'proposal.md',
    });
    expect(requests[0]?.operationId).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it('resolves project-relative images, verifies their version, and sends bounded bytes', async () => {
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const bridge: DocumentExportBridge = {
      export: vi.fn(async () => ({ status: 'success' as const, name: 'proposal.docx' })),
    };
    const assets: DocumentAssetPort = {
      load: vi.fn(async (imageSource) => ({
        kind: 'source' as const,
        url: 'http://127.0.0.1/asset/chart.png?v=image-v1',
        version: imageSource.path === 'drafts/images/chart.png' ? 'image-v1' : 'wrong',
      })),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(png, {
            headers: { etag: JSON.stringify('image-v1'), 'content-type': 'image/png' },
          }),
      ),
    );

    const result = await createDocumentExportAdapter(bridge, assets).export(
      {
        format: 'docx',
        markdown: '![Quarterly chart](./images/chart.png)',
        name: 'proposal.md',
        source,
      },
      new AbortController().signal,
    );

    expect(result.status).toBe('success');
    expect(assets.load).toHaveBeenCalledWith(
      { folderPath: '/projects/client', path: 'drafts/images/chart.png' },
      expect.any(AbortSignal),
    );
    expect(bridge.export).toHaveBeenCalledWith(
      expect.objectContaining({
        images: [
          {
            base64: 'iVBORw0KGgo=',
            url: './images/chart.png',
          },
        ],
      }),
    );
  });

  it('refuses remote, unsupported, and changing images without opening native export', async () => {
    const bridge: DocumentExportBridge = {
      export: vi.fn(async () => ({ status: 'success' as const, name: 'unused.pdf' })),
    };
    const assets: DocumentAssetPort = {
      load: vi.fn(async () => ({
        kind: 'source' as const,
        url: 'http://127.0.0.1/asset/chart.png?v=old',
        version: 'old',
      })),
    };
    const adapter = createDocumentExportAdapter(bridge, assets);

    await expect(
      adapter.export(
        {
          format: 'pdf',
          markdown: '![Remote](https://example.com/chart.png)',
          name: 'a.md',
          source,
        },
        new AbortController().signal,
      ),
    ).resolves.toEqual({ status: 'failed', kind: 'image-unsupported' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('changed', { headers: { etag: JSON.stringify('new') } })),
    );
    await expect(
      adapter.export(
        { format: 'pdf', markdown: '![Local](chart.png)', name: 'a.md', source },
        new AbortController().signal,
      ),
    ).resolves.toEqual({ status: 'failed', kind: 'image-invalid' });
    expect(bridge.export).not.toHaveBeenCalled();
  });
});
