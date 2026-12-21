import fs from 'node:fs';
import { getConversionSchedulerSnapshot, getInFlightConversions } from './conversion.ts';
import { clearRecord, listPreparationProblems, readProgress, type ConversionProgress } from './conversion-status.ts';
import { filesystemPath } from './filesystem-path.ts';
import { isOnDemandDerivedSource } from './format.ts';
import { getFsChangeCounter } from './watcher.ts';
import { getFolderSourceCount, getIndexWarning } from './state.ts';
import { getFolderPreparationPause } from './preparation-diagnostics.ts';
import type { IndexStatus, PreparationFailure } from '../shared/index-status.ts';

type SchedulerSnapshot = ReturnType<typeof getConversionSchedulerSnapshot>;

/** The folder status the renderer polls, built entirely from Node-owned
 *  state: the last reconcile's source count and folder-scan warning, and the
 *  preparation scheduler and its durable failures. */
export function buildIndexStatus(folderRoot: string): IndexStatus {
  const curRoot = filesystemPath.absolute(folderRoot);
  const schedulerSnapshot = getConversionSchedulerSnapshot();
  return {
    folder: curRoot,
    total: getFolderSourceCount(curRoot),
    pendingConversions: getInFlightConversions(curRoot).filter((rel) => !isOnDemandDerivedSource(rel)),
    conversionProgress: conversionProgressForFolder(curRoot, schedulerSnapshot),
    conversionRevision: schedulerSnapshot.revision,
    conversionVersions: conversionVersionsForFolder(curRoot, schedulerSnapshot),
    preparationFailures: preparationFailuresForFolder(curRoot),
    preparationPause: getFolderPreparationPause(curRoot),
    treeVersion: getFsChangeCounter(),
    indexWarning: getIndexWarning(curRoot),
  };
}

function preparationFailuresForFolder(folderRoot: string): PreparationFailure[] {
  const root = filesystemPath.absolute(folderRoot);
  const out: PreparationFailure[] = [];
  for (const { path: sourcePath, entry } of listPreparationProblems()) {
    if (isOnDemandDerivedSource(sourcePath)) continue;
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
    if (rel == null || isOnDemandDerivedSource(rel)) continue;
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
    if (rel != null && !isOnDemandDerivedSource(rel)) out[rel] = version;
  }
  return out;
}
