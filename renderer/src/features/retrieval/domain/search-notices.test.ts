import { describe, expect, it } from 'vite-plus/test';

import { indexWarningNotice, preparationReadinessLine } from './search-notices';

describe('index warning notice', () => {
  it('says nothing without a warning', () => {
    expect(indexWarningNotice(null)).toBeNull();
  });

  it('offers a retry and a dismissal for a folder warning', () => {
    expect(indexWarningNotice('daemon died')).toEqual({
      actions: ['retry-index', 'dismiss-warning'],
      detail: 'Search may be incomplete: daemon died',
      title: 'Search needs attention',
    });
  });
});

describe('preparation readiness line', () => {
  it('prioritises failures before preparation progress', () => {
    expect(preparationReadinessLine({ cancelled: 2, failed: 1, pending: 3 }, 9)).toMatchObject({
      detail: '1 failed · 2 cancelled. Open a file to retry it.',
      title: 'Some files could not be prepared for search.',
    });
    expect(preparationReadinessLine({ cancelled: 0, failed: 0, pending: 1 }, 1)).toMatchObject({
      detail: '1 file ready to search. 1 still being prepared.',
      tone: 'progress',
    });
    expect(preparationReadinessLine({ cancelled: 0, failed: 0, pending: 0 }, 4)).toBeNull();
  });

  it('surfaces pause states and a Prepare all recovery action when skipped', () => {
    expect(
      preparationReadinessLine({ cancelled: 0, failed: 0, pending: 0 }, 10, {
        reason: 'on_demand_skipped',
        remainingCount: 1420,
      }),
    ).toMatchObject({
      actionLabel: 'Prepare all',
      detail: '1,420 PDF and Word files are only prepared when opened.',
      title: 'Background preparation skipped',
      tone: 'progress',
    });

    expect(
      preparationReadinessLine({ cancelled: 0, failed: 0, pending: 0 }, 10, {
        reason: 'cache_budget',
        remainingCount: 30,
      }),
    ).toMatchObject({
      title: 'Document search cache limit reached',
      tone: 'attention',
    });

    expect(
      preparationReadinessLine({ cancelled: 0, failed: 0, pending: 0 }, 10, {
        reason: 'disk_full',
        remainingCount: 12,
      }),
    ).toMatchObject({
      title: 'Paused preparation: low disk space',
      tone: 'attention',
    });
  });
});
