import { describe, expect, it, vi } from 'vite-plus/test';

import type { DocumentExportBridge } from '@/platform/electron/document-export';
import { MAX_MARKDOWN_BYTES } from '@/protocols/electron/document-export';
import { externalSource } from '@/shared/domain/external-source';

import { createDocumentExportAdapter } from './document-export-api';

const RECEIPT = '33333333-3333-4333-8333-333333333333';
const projectSource = { folderPath: '/projects/client', path: 'drafts/proposal.md' };
const standaloneExternal = externalSource('token-1', '/tmp/standalone.md');

describe('document export adapter', () => {
  it('sends the live Markdown body with folder scope and forwards warnings and reveal receipts', async () => {
    const requests: Parameters<DocumentExportBridge['export']>[0][] = [];
    const bridge: DocumentExportBridge = {
      export: vi.fn(async (request) => {
        requests.push(request);
        return {
          status: 'success' as const,
          name: 'proposal.pdf',
          receiptId: RECEIPT,
          warnings: [
            { kind: 'image-remote-skipped' as const, target: 'https://example.com/a.png' },
          ],
        };
      }),
      reveal: vi.fn(async () => ({ ok: true })),
    };

    const adapter = createDocumentExportAdapter(bridge);
    const result = await adapter.export(
      {
        format: 'pdf',
        markdown: '---\ntitle: Proposal\n---\n# Visible proposal',
        name: 'proposal.md',
        source: projectSource,
      },
      new AbortController().signal,
    );

    expect(result).toEqual({
      status: 'success',
      name: 'proposal.pdf',
      receiptId: RECEIPT,
      warnings: [{ kind: 'image-remote-skipped', target: 'https://example.com/a.png' }],
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      format: 'pdf',
      folderPath: '/projects/client',
      sourcePath: 'drafts/proposal.md',
      markdown: '---\ntitle: Proposal\n---\n# Visible proposal',
      name: 'proposal.md',
    });
    expect(requests[0]?.operationId).toMatch(/^[0-9a-f-]{36}$/u);

    await expect(adapter.reveal(RECEIPT)).resolves.toBe(true);
    expect(bridge.reveal).toHaveBeenCalledWith(RECEIPT);
  });

  it('omits folderPath for standalone external Markdown documents', async () => {
    const bridge: DocumentExportBridge = {
      export: vi.fn(async () => ({
        status: 'success' as const,
        name: 'standalone.docx',
        receiptId: RECEIPT,
        warnings: [],
      })),
    };

    const result = await createDocumentExportAdapter(bridge).export(
      {
        format: 'docx',
        markdown: '# External note',
        name: 'standalone.md',
        source: standaloneExternal,
      },
      new AbortController().signal,
    );

    expect(result.status).toBe('success');
    expect(bridge.export).toHaveBeenCalledWith(
      expect.not.objectContaining({ folderPath: expect.anything() }),
    );
  });

  it('reports bridge failures as unavailable and enforces the 8 MB UTF-8 limit without crossing IPC', async () => {
    const bridge: DocumentExportBridge = {
      export: vi.fn(async () => {
        throw new Error('ipc disconnected');
      }),
    };
    const adapter = createDocumentExportAdapter(bridge);

    await expect(
      adapter.export(
        {
          format: 'pdf',
          markdown: '# No images at all',
          name: 'plain.md',
          source: projectSource,
        },
        new AbortController().signal,
      ),
    ).resolves.toEqual({ status: 'failed', kind: 'unavailable' });

    const oversized = 'a'.repeat(MAX_MARKDOWN_BYTES + 1);
    await expect(
      adapter.export(
        {
          format: 'docx',
          markdown: oversized,
          name: 'huge.md',
          source: projectSource,
        },
        new AbortController().signal,
      ),
    ).resolves.toEqual({ status: 'failed', kind: 'too-large' });
    expect(bridge.export).toHaveBeenCalledTimes(1);
  });
});
