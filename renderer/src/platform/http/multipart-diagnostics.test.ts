import { describe, expect, it } from 'vite-plus/test';

import {
  multipartRequestHeaders,
  probeUnreadableFiles,
  summarizeUploadFiles,
} from './multipart-diagnostics';

describe('multipart upload diagnostics', () => {
  it('summarizes batch sizes, extensions, and MIME types without leaking filenames or paths', () => {
    const summary = summarizeUploadFiles([
      { name: '/Users/alice/Secret Budget.PDF', size: 1200, type: 'application/pdf' },
      { name: 'notes/meeting.pdf', size: 0, type: 'APPLICATION/PDF' },
      { name: 'Deck.pages', size: 64, type: '' },
      { name: 'README', size: 42, type: undefined },
      { name: '.env', size: 10, type: '' },
    ]);

    expect(summary).toEqual({
      file_count: 5,
      file_extensions: ['.pdf', '.pages', '(none)'],
      file_mime_types: ['application/pdf', '(empty)'],
      max_file_bytes: 1200,
      total_bytes: 1316,
      zero_byte_files: 1,
    });
    expect(JSON.stringify(summary)).not.toContain('Secret');
    expect(JSON.stringify(summary)).not.toContain('alice');
    expect(JSON.stringify(summary)).not.toContain('Deck');
  });

  it('caps extension and MIME lists at 10 deduplicated entries', () => {
    const files = Array.from({ length: 15 }, (_, index) => ({
      name: `file-${index}.ext${index}`,
      size: 10,
      type: `application/x-type-${index}`,
    }));

    const summary = summarizeUploadFiles(files);
    expect(summary.file_extensions).toHaveLength(10);
    expect(summary.file_mime_types).toHaveLength(10);
  });

  it('probes readable and unreadable blobs distinctly, including 0-byte regular files', async () => {
    const readable = new File(['hello'], 'note.md', { type: 'text/markdown' });
    const emptyRegular = new File([], 'empty.txt', { type: 'text/plain' });
    const unreadable = new File(['x'], 'Package.pages');
    Object.defineProperty(unreadable, 'slice', {
      value: () => ({
        arrayBuffer: async () => {
          const error = new Error('The requested file could not be read.');
          error.name = 'NotReadableError';
          throw error;
        },
      }),
    });

    await expect(probeUnreadableFiles([readable, emptyRegular])).resolves.toEqual({
      unreadable_files: 0,
    });
    await expect(probeUnreadableFiles([readable, unreadable])).resolves.toEqual({
      unreadable_error: 'NotReadableError: The requested file could not be read.',
      unreadable_files: 1,
    });
  });

  it('builds correlation headers without setting Content-Type', () => {
    const headers = multipartRequestHeaders('11111111-1111-4111-8111-111111111111');
    expect(headers).toEqual({
      accept: 'application/json',
      'x-stashbase-request-id': '11111111-1111-4111-8111-111111111111',
    });
    expect('content-type' in headers).toBe(false);
  });
});
