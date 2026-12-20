import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_MARKDOWN_BYTES,
  documentExportRequestSchema,
  documentExportResultSchema,
  documentExportRevealRequestSchema,
  documentExportRevealResultSchema,
} from './document-export.ts';

const OP_ID = '11111111-1111-4111-8111-111111111111';
const RECEIPT_ID = '22222222-2222-4222-8222-222222222222';

test('document export request accepts 255-char filenames and standalone external files without folderPath', () => {
  const longName = `${'a'.repeat(252)}.md`;
  const projectReq = documentExportRequestSchema.safeParse({
    operationId: OP_ID,
    format: 'docx',
    name: longName,
    folderPath: '/projects/client',
    sourcePath: `drafts/${longName}`,
    markdown: '# Proposal',
  });
  assert.equal(projectReq.success, true);

  const externalReq = documentExportRequestSchema.safeParse({
    operationId: OP_ID,
    format: 'pdf',
    name: 'standalone.md',
    sourcePath: 'standalone.md',
    markdown: '# Standalone',
  });
  assert.equal(externalReq.success, true);
});

test('document export request enforces UTF-8 byte ceiling and rejects unowned fields', () => {
  const multiByte = '€'.repeat(Math.floor(MAX_MARKDOWN_BYTES / 3) + 1);
  assert.equal(
    documentExportRequestSchema.safeParse({
      operationId: OP_ID,
      format: 'pdf',
      name: 'big.md',
      sourcePath: 'big.md',
      markdown: multiByte,
    }).success,
    false,
  );

  assert.equal(
    documentExportRequestSchema.safeParse({
      operationId: OP_ID,
      format: 'pdf',
      name: 'a.md',
      sourcePath: 'a.md',
      markdown: '# ok',
      extra: true,
    }).success,
    false,
  );
});

test('document export result carries receiptId and structured warnings, and reveal schema requires UUID', () => {
  assert.equal(
    documentExportResultSchema.safeParse({
      status: 'success',
      name: 'proposal.pdf',
      receiptId: RECEIPT_ID,
      warnings: [{ kind: 'image-remote-skipped', target: 'https://example.com/logo.png' }],
    }).success,
    true,
  );

  assert.equal(documentExportRevealRequestSchema.safeParse({ receiptId: RECEIPT_ID }).success, true);
  assert.equal(documentExportRevealRequestSchema.safeParse({ receiptId: '/etc/passwd' }).success, false);
  assert.equal(documentExportRevealResultSchema.safeParse({ ok: true }).success, true);
});
