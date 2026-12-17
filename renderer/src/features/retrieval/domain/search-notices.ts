/**
 * What the search surface tells the reader about the folder it searches.
 *
 * The states arrive already reduced: the shell hands search the folder's
 * standing index warning and its preparation counts. Nothing here reaches for
 * the daemon's own status shape.
 */

import type { PreparationPause } from '@/shared/domain/folder-index-status';

export type IndexNoticeAction = 'dismiss-warning' | 'retry-index';

export interface IndexNotice {
  readonly actions: readonly IndexNoticeAction[];
  readonly detail: string;
  readonly title: string;
}

/** A folder reconciliation warning means keyword search may be missing
 *  files, so the reader is told and offered a retry. */
export function indexWarningNotice(indexWarning: string | null): IndexNotice | null {
  if (indexWarning === null) return null;
  return {
    actions: ['retry-index', 'dismiss-warning'],
    detail: `Search may be incomplete: ${indexWarning}`,
    title: 'Search needs attention',
  };
}

export interface PreparationCounts {
  readonly cancelled: number;
  readonly failed: number;
  readonly pending: number;
}

export interface PreparationReadinessLine {
  readonly actionLabel?: string;
  readonly detail: string;
  readonly title: string;
  readonly tone: 'attention' | 'progress';
}

/** Search stays quiet about internal extraction failures and progress; it only
 *  surfaces a recovery button when the reader explicitly skipped a large
 *  project's background preparation. */
export function preparationReadinessLine(
  _counts: PreparationCounts,
  _readyCount: number,
  pause: PreparationPause | null = null,
): PreparationReadinessLine | null {
  if (pause?.reason === 'on_demand_skipped') {
    return {
      actionLabel: 'Prepare all',
      detail: `${pause.remainingCount.toLocaleString('en-US')} PDF and Word files are only prepared when opened.`,
      title: 'Background preparation skipped',
      tone: 'progress',
    };
  }
  return null;
}
