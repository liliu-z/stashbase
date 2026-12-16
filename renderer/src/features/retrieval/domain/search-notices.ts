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

function plural(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

/** The Task 43 search line: preparation progress, failures, and pause gates. */
export function preparationReadinessLine(
  counts: PreparationCounts,
  readyCount: number,
  pause: PreparationPause | null = null,
): PreparationReadinessLine | null {
  if (pause?.reason === 'disk_full') {
    return {
      detail:
        'Less than 1 GB free on the app data drive. Preparation resumes automatically once space is available.',
      title: 'Paused preparation: low disk space',
      tone: 'attention',
    };
  }
  if (pause?.reason === 'cache_budget') {
    return {
      detail: `${pause.remainingCount.toLocaleString('en-US')} PDF and Word files are prepared on demand when opened (2 GB cache limit reached).`,
      title: 'Document search cache limit reached',
      tone: 'attention',
    };
  }
  if (pause?.reason === 'on_demand_skipped' || pause?.reason === 'large_queue') {
    return {
      actionLabel: 'Prepare all',
      detail: `${pause.remainingCount.toLocaleString('en-US')} PDF and Word files are only prepared when opened.`,
      title: 'Background preparation skipped',
      tone: 'progress',
    };
  }
  if (counts.failed > 0 || counts.cancelled > 0) {
    const parts = [
      counts.failed > 0 ? `${counts.failed} failed` : null,
      counts.cancelled > 0 ? `${counts.cancelled} cancelled` : null,
    ].filter((part): part is string => part !== null);
    return {
      detail: `${parts.join(' · ')}. Open a file to retry it.`,
      title:
        counts.failed > 0
          ? 'Some files could not be prepared for search.'
          : 'Some file preparation was cancelled.',
      tone: 'attention',
    };
  }
  if (counts.pending > 0) {
    return {
      detail: `${plural(readyCount, 'file')} ready to search. ${counts.pending} still being prepared.`,
      title: 'Preparing text for search',
      tone: 'progress',
    };
  }
  return null;
}
