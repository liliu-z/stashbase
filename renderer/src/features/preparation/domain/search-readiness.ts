/**
 * What a folder's preparation snapshot means for searching it.
 *
 * Preparation owns this projection because it owns the snapshot. Search reads
 * the projection and never the snapshot, so the retrieval surfaces cannot
 * consult a field the daemon happens to send beside the state they asked
 * about. Everything here is a fact; the sentences a reader sees are written
 * where they are shown.
 */
import type { FolderIndexStatus, PreparationPause } from '@/shared/domain/folder-index-status';

import { folderPreparationSummary, type FolderPreparationSummary } from './readiness';

export interface FolderSearchReadiness {
  /** How many visible sources are in each preparation state. */
  readonly counts: FolderPreparationSummary;
  /** Reconciliation failures mean keyword search may be missing files. */
  readonly indexWarning: string | null;
  /** Present when automatic background preparation paused or was skipped. */
  readonly pause: PreparationPause | null;
  /** Visible sources already searchable. */
  readonly readyCount: number;
}

/** The whole search answer for one folder, or the unknown folder before its
 *  first status arrives. */
export function folderSearchReadiness(
  status: FolderIndexStatus | null | undefined,
): FolderSearchReadiness {
  const counts = folderPreparationSummary(status);
  if (!status) return { counts, indexWarning: null, pause: null, readyCount: 0 };
  return {
    counts,
    indexWarning: status.indexWarning?.sentence ?? null,
    pause: status.preparationPause ?? null,
    readyCount: Math.max(0, status.total - counts.pending),
  };
}
