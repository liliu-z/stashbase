import fs from 'node:fs';
import { getConversionSchedulerSnapshot, getInFlightConversions } from './conversion.ts';
import { clearRecord, listPreparationProblems, readProgress, type ConversionProgress } from './conversion-status.ts';
import { filesystemPath } from './filesystem-path.ts';
import { isProjectFolderRemovalInProgress } from './folder.ts';
import { getFsChangeCounter } from './watcher.ts';
import { getIndexWarning, indexer } from './state.ts';
import type { IndexStatus, PreparationFailure } from '../shared/index-status.ts';
import type { IndexerStatus } from './indexer.ts';

type SchedulerSnapshot = ReturnType<typeof getConversionSchedulerSnapshot>;

const RETIRING_FOLDER_INDEX_STATUS: IndexerStatus = {
  total: 0,
  indexed: 0,
  pendingCount: 0,
  pending: [],
  orphanedCount: 0,
  orphaned: [],
  upToDate: false,
  indexReady: false,
};

/** Status polls can already be queued behind a long daemon scan when folder
 * removal closes that daemon to interrupt the scan. During that short
 * retirement window, return a neutral transitional snapshot instead of
 * turning the expected rejected daemon call into a renderer-visible 500. */
export async function readIndexerStatusForFolder(
  folderRoot: string,
  readStatus: () => Promise<IndexerStatus> = () => indexer.status(folderRoot),
): Promise<IndexerStatus> {
  if (isProjectFolderRemovalInProgress(folderRoot)) {
    return { ...RETIRING_FOLDER_INDEX_STATUS };
  }
  try {
    return await readStatus();
  } catch (err: unknown) {
    if (!isProjectFolderRemovalInProgress(folderRoot)) throw err;
    return { ...RETIRING_FOLDER_INDEX_STATUS };
  }
}

export async function buildIndexStatus(folderRoot: string): Promise<IndexStatus> {
  const curRoot = filesystemPath.absolute(folderRoot);
  const status = await readIndexerStatusForFolder(curRoot);
  const treeVersion = getFsChangeCounter();
  const orphaned = status.orphaned
    .map((p) => filesystemPath.relative(curRoot, p))
    .filter((p): p is string => p != null);
  const schedulerSnapshot = getConversionSchedulerSnapshot();
  const indexWarning = getIndexWarning(curRoot);

  return {
    folder: curRoot,
    ...status,
    // No visible source waits for embeddings since search by meaning was
    // retired; keyword search reads files directly.
    pending: [],
    pendingCount: 0,
    orphaned,
    orphanedCount: orphaned.length,
    visibleIndexingSettled: true,
    pendingConversions: getInFlightConversions(curRoot),
    conversionProgress: conversionProgressForFolder(curRoot, schedulerSnapshot),
    conversionRevision: schedulerSnapshot.revision,
    conversionVersions: conversionVersionsForFolder(curRoot, schedulerSnapshot),
    preparationFailures: preparationFailuresForFolder(curRoot),
    treeVersion,
    indexWarning,
  };
}

function preparationFailuresForFolder(folderRoot: string): PreparationFailure[] {
  const root = filesystemPath.absolute(folderRoot);
  const out: PreparationFailure[] = [];
  for (const { path: sourcePath, entry } of listPreparationProblems()) {
    const rel = filesystemPath.relative(root, sourcePath);
    if (rel == null) continue;
    try {
      fs.statSync(sourcePath);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException)?.code;
      // Permission loss is not deletion. Polling must preserve the same
      // durable failure/cancellation that reconciliation protects while a
      // subtree cannot be observed.
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        clearRecord(sourcePath);
        continue;
      }
    }
    out.push({
      path: rel,
      lastError: entry.lastError ?? '',
      attempts: entry.attempts,
      status: entry.status === 'cancelled' ? 'cancelled' : 'failed',
    });
  }
  return out;
}

export function conversionProgressForFolder(
  folderRoot: string,
  snapshot: SchedulerSnapshot = getConversionSchedulerSnapshot(),
): Record<string, ConversionProgress> {
  const root = filesystemPath.absolute(folderRoot);
  const out: Record<string, ConversionProgress> = {};
  for (const task of snapshot.tasks) {
    const rel = filesystemPath.relative(root, task.key);
    if (rel == null) continue;
    if (task.state === 'queued' || task.state === 'yielded') {
      out[rel] = { phase: task.state, lane: task.lane, tasksAhead: task.tasksAhead ?? 0 };
      continue;
    }
    const progress = readProgress(task.key);
    if (progress) out[rel] = progress;
  }
  return out;
}

export function conversionVersionsForFolder(
  folderRoot: string,
  snapshot: SchedulerSnapshot = getConversionSchedulerSnapshot(),
): Record<string, number> {
  const root = filesystemPath.absolute(folderRoot);
  const out: Record<string, number> = {};
  for (const [sourcePath, version] of Object.entries(snapshot.versions)) {
    const rel = filesystemPath.relative(root, sourcePath);
    if (rel != null) out[rel] = version;
  }
  return out;
}
