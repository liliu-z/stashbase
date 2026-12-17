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
  it('stays quiet for internal extraction progress, failures, and resource pauses', () => {
    expect(preparationReadinessLine({ cancelled: 2, failed: 1, pending: 3 }, 9)).toBeNull();
    expect(preparationReadinessLine({ cancelled: 0, failed: 0, pending: 1 }, 1)).toBeNull();
    expect(preparationReadinessLine({ cancelled: 0, failed: 0, pending: 0 }, 4)).toBeNull();
    expect(
      preparationReadinessLine({ cancelled: 0, failed: 0, pending: 0 }, 10, {
        reason: 'cache_budget',
        remainingCount: 30,
      }),
    ).toBeNull();
    expect(
      preparationReadinessLine({ cancelled: 0, failed: 0, pending: 0 }, 10, {
        reason: 'disk_full',
        remainingCount: 12,
      }),
    ).toBeNull();
  });

  it('offers a Prepare all recovery action only when the reader explicitly skipped a large queue', () => {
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
  });
});
