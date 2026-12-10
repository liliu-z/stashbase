import { describe, expect, it } from 'vite-plus/test';

import { folderIndexStatus } from '@/test/fakes/preparation';

import { folderSearchReadiness } from './search-readiness';

describe('folder search readiness', () => {
  it('answers unknown for a folder whose status has not arrived', () => {
    const readiness = folderSearchReadiness(null);

    expect(readiness.indexWarning).toBeNull();
    expect(readiness.readyCount).toBe(0);
    expect(readiness.counts).toEqual({
      cancelled: 0,
      failed: 0,
      needsAttention: false,
      pending: 0,
    });
  });

  it('counts as ready only the sources not pending', () => {
    const readiness = folderSearchReadiness(
      folderIndexStatus({
        pendingConversions: ['study.pdf', 'paper.pdf'],
        total: 9,
      }),
    );

    expect(readiness.counts).toMatchObject({ pending: 2 });
    expect(readiness.readyCount).toBe(7);
  });

  it('carries the folder warning keyword search may be missing files for', () => {
    const readiness = folderSearchReadiness(
      folderIndexStatus({ indexWarning: { at: 'now', sentence: 'daemon restarted' } }),
    );

    expect(readiness.indexWarning).toBe('daemon restarted');
    expect(readiness.counts.needsAttention).toBe(true);
  });
});
