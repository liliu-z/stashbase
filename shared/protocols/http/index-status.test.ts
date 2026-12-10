import assert from 'node:assert/strict';
import test from 'node:test';

import {
  folderSyncResponseSchema,
  indexStatusResponseSchema,
} from './index-status.ts';

const baseline = {
  conversionProgress: {
    'papers/report.pdf': { currentPage: 3, phase: 'extracting' },
    'scans/receipt.png': { lane: 'light', phase: 'queued', tasksAhead: 2 },
  },
  conversionRevision: 12,
  conversionVersions: { 'papers/report.pdf': 4 },
  folder: '/project/research',
  indexWarning: null,
  pendingConversions: ['papers/report.pdf', 'scans/receipt.png'],
  preparationFailures: [
    { attempts: 2, lastError: 'ocr failed', path: 'scans/blurry.jpg', status: 'failed' },
  ],
  total: 14,
  treeVersion: 88,
};

test('index status accepts preparation progress phases and durable failures', () => {
  const parsed = indexStatusResponseSchema.parse(baseline);
  assert.equal(parsed.conversionProgress['papers/report.pdf']?.phase, 'extracting');
  assert.equal(parsed.preparationFailures[0]?.status, 'failed');
});

test('index status rejects an unknown progress phase', () => {
  assert.equal(
    indexStatusResponseSchema.safeParse({
      ...baseline,
      conversionProgress: { 'a.pdf': { phase: 'indexing' } },
    }).success,
    false,
  );
});

test('folder sync tolerates extra fields and reports only cancellation', () => {
  assert.equal(folderSyncResponseSchema.parse({ failed: [] }).cancelled, undefined);
  assert.equal(folderSyncResponseSchema.parse({ cancelled: true }).cancelled, true);
  assert.throws(() => folderSyncResponseSchema.parse({ cancelled: 'yes' }));
});
