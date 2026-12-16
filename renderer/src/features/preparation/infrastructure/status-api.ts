import {
  PreparationError,
  type PreparationStatusPort,
} from '@/features/preparation/application/ports';
import { request, type TransportFailure } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import {
  indexStatusFailureSchema,
  indexStatusResponseSchema,
  PREPARATION_DISK_FULL_ERROR,
  type IndexStatusResponseWire,
} from '@/protocols/http/index-status';
import type { FolderIndexStatus, PreparationProgress } from '@/shared/domain/folder-index-status';

/** Drops absent extraction counters instead of carrying explicit `undefined`
 *  keys across the wire-to-domain boundary. */
function mapConversionProgress(
  wire: IndexStatusResponseWire['conversionProgress'],
): Readonly<Record<string, PreparationProgress>> {
  const mapped: Record<string, PreparationProgress> = {};
  for (const [path, progress] of Object.entries(wire)) {
    mapped[path] =
      progress.phase === 'extracting'
        ? {
            phase: 'extracting',
            ...(progress.currentPage === undefined ? {} : { currentPage: progress.currentPage }),
          }
        : progress;
  }
  return mapped;
}

function mapIndexStatus(wire: IndexStatusResponseWire): FolderIndexStatus {
  return {
    conversionProgress: mapConversionProgress(wire.conversionProgress),
    conversionRevision: wire.conversionRevision,
    conversionVersions: wire.conversionVersions,
    folderPath: wire.folder,
    indexWarning: wire.indexWarning && {
      at: wire.indexWarning.at,
      sentence: wire.indexWarning.message,
    },
    pendingConversions: wire.pendingConversions,
    preparationFailures: wire.preparationFailures.map((failure) =>
      failure.lastError === PREPARATION_DISK_FULL_ERROR ? { ...failure, diskFull: true } : failure,
    ),
    preparationPause: wire.preparationPause
      ? {
          reason: wire.preparationPause.reason,
          remainingCount: wire.preparationPause.remainingCount,
          ...(wire.preparationPause.activeBytes === undefined
            ? {}
            : { activeBytes: wire.preparationPause.activeBytes }),
          ...(wire.preparationPause.limitBytes === undefined
            ? {}
            : { limitBytes: wire.preparationPause.limitBytes }),
        }
      : null,
    total: wire.total,
    treeVersion: wire.treeVersion,
  };
}

const SCOPE_LOST = 'This project is no longer available in this window.';

/** The daemon also names a vanished folder in the failure body, ahead of any
 *  status the shared ladder could read. */
function scopeFailure({ response, serverMessage }: TransportFailure): PreparationError | null {
  const failure = indexStatusFailureSchema.safeParse(response.body);
  if (failure.data?.code !== 'FOLDER_NOT_FOUND' && failure.data?.code !== 'NO_FOLDER') return null;
  return new PreparationError(
    'scope-lost',
    SCOPE_LOST,
    serverMessage === null ? undefined : { cause: new Error(serverMessage) },
  );
}

export function createPreparationStatusAdapter(client: HttpClient): PreparationStatusPort {
  return {
    async load(folderPath, signal) {
      const query = new URLSearchParams({ folder: folderPath });
      return mapIndexStatus(
        await request(client, {
          error: PreparationError,
          failure: scopeFailure,
          failureSchema: indexStatusFailureSchema,
          path: `/api/index-status?${query}`,
          schema: indexStatusResponseSchema,
          signal,
        }),
      );
    },
  };
}
