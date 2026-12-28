/**
 * What preparation has done to one source, and what the user may do about it.
 *
 * `SourceReadiness` is the only vocabulary the Preparation views speak, and
 * every projection off it — the status line, the tree marker, the offered
 * actions — is total over its kinds. A new kind therefore fails the build
 * here instead of silently rendering nothing.
 */
import type { FolderIndexStatus, PreparationProgress } from '@/shared/domain/folder-index-status';
import { RENDERER_POLLING_INTERVALS } from '@/shared/domain/polling-intervals';

export type SourceReadiness =
  | { readonly kind: 'current' }
  | { readonly kind: 'pending'; readonly progress: PreparationProgress | null }
  /** `detail` is the daemon's own sentence about this file. It names the step
   *  that stopped, which no fixed line here could, so it is carried as a
   *  sentence rather than read off a thrown error. */
  | {
      readonly kind: 'failed';
      readonly attempts: number;
      readonly detail: string;
      /** A full disk stopped it, so the remedy is space, not the file. */
      readonly diskFull?: true;
    }
  | { readonly kind: 'cancelled' };

export type SourceReadinessKind = SourceReadiness['kind'];

export interface FolderPreparationSummary {
  readonly cancelled: number;
  readonly failed: number;
  /** A failure, a blocked source, or an index warning needs the user. */
  readonly needsAttention: boolean;
  readonly pending: number;
}

const CURRENT: SourceReadiness = { kind: 'current' };
const CANCELLED: SourceReadiness = { kind: 'cancelled' };

const POLL_BUSY_MS = RENDERER_POLLING_INTERVALS.preparationBusyMs;
const POLL_IDLE_MS = RENDERER_POLLING_INTERVALS.preparationIdleMs;

export function sourceReadiness(
  status: FolderIndexStatus | null | undefined,
  sourcePath: string,
): SourceReadiness {
  if (!status) return CURRENT;
  const failure = status.preparationFailures.find((entry) => entry.path === sourcePath);
  if (failure) {
    return failure.status === 'cancelled'
      ? CANCELLED
      : {
          attempts: failure.attempts,
          detail: failure.lastError,
          kind: 'failed',
          ...(failure.diskFull ? { diskFull: true } : {}),
        };
  }
  const progress = status.conversionProgress[sourcePath];
  if (progress) return { kind: 'pending', progress };
  if (status.pendingConversions.includes(sourcePath)) return { kind: 'pending', progress: null };
  return CURRENT;
}

/** Every visible source the status says something about. A path can appear in
 *  more than one list — a conversion that failed and was queued again — and it
 *  is still one source, so the readiness it resolves to buckets it once. */
function reportedPaths(status: FolderIndexStatus): Set<string> {
  return new Set([
    ...status.preparationFailures.map((failure) => failure.path),
    ...status.pendingConversions,
  ]);
}

/** One counter per readiness kind. Written as a total record so a new kind has
 *  to be answered here rather than silently counting as nothing. */
function readinessCounts(status: FolderIndexStatus): Record<SourceReadinessKind, number> {
  const counts: Record<SourceReadinessKind, number> = {
    cancelled: 0,
    current: 0,
    failed: 0,
    pending: 0,
  };
  for (const path of reportedPaths(status)) counts[sourceReadiness(status, path).kind] += 1;
  return counts;
}

export function folderPreparationSummary(
  status: FolderIndexStatus | null | undefined,
): FolderPreparationSummary {
  if (!status) return { cancelled: 0, failed: 0, needsAttention: false, pending: 0 };
  const counts = readinessCounts(status);
  return {
    cancelled: counts.cancelled,
    failed: counts.failed,
    needsAttention: counts.failed > 0 || status.indexWarning !== null,
    pending: counts.pending,
  };
}

/** Poll quickly while preparation work is moving, slowly when idle. */
export function preparationPollInterval(status: FolderIndexStatus | null | undefined): number {
  if (!status) return POLL_BUSY_MS;
  return status.pendingConversions.length > 0 ? POLL_BUSY_MS : POLL_IDLE_MS;
}

export interface TreeMarker {
  readonly kind: 'cancelled' | 'failed';
  readonly title: string;
}

/** Tree rows stay quiet about internal extraction failures so users are not
 *  distracted by red error markers; only explicit user cancellation shows. */
export function treeMarker(readiness: SourceReadiness): TreeMarker | null {
  switch (readiness.kind) {
    case 'cancelled':
      return {
        kind: 'cancelled',
        title: 'File preparation was cancelled. Reprocess it when you want searchable text.',
      };
    case 'failed':
    case 'current':
    case 'pending':
      return null;
    default:
      return exhausted(readiness);
  }
}

/** The compiler proves this call cannot happen: a new variant fails to compile
 *  at the call site instead of falling through to a blank. */
function exhausted(value: never): never {
  return value;
}
