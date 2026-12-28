/**
 * In-memory preparation gap attribution, folder pause state, and wave-level
 * telemetry aggregation.
 *
 * Kept free of `conversion.ts` and `sync.ts` imports so both preparation and
 * retrieval/file-reader modules can record and classify unprepared states
 * without creating circular dependencies.
 */
import { randomUUID } from 'node:crypto';
import type {
  PreparationFailureKind,
  PreparedTextUnavailableReason,
  TelemetryEvent,
} from '../shared/protocols/http/telemetry.ts';
import { PREPARATION_DISK_FULL_ERROR } from '../shared/protocols/http/index-status.ts';
import { derivedDiskFreeBytes, measureDerivedStoreBytes } from './derived-store.ts';
import { filesystemPath } from './filesystem-path.ts';
import { telemetry } from './telemetry.ts';

export interface FolderPreparationPause {
  reason: 'large_queue' | 'on_demand_skipped' | 'cache_budget' | 'disk_full';
  remainingCount: number;
  activeBytes?: number;
  limitBytes?: number;
}

export type WaveTrigger = Extract<TelemetryEvent, { event: 'preparation_wave_finished' }>['trigger'];
export type WaveOutcome = Extract<TelemetryEvent, { event: 'preparation_wave_finished' }>['outcome'];

const MAX_TRACKED_SKIPPED_PER_FOLDER = 10_000;
const MAX_SAMPLE_FAILED = 5;

const syncInFlightFolders = new Map<string, number>();
const folderPauseStates = new Map<string, FolderPreparationPause>();
const eagerSkippedByFolder = new Map<string, Set<string>>();
const budgetSkippedByFolder = new Map<string, Set<string>>();
const evictedActivePaths = new Set<string>();

interface ActiveWave {
  waveId: string;
  folderPath: string;
  trigger: WaveTrigger;
  startedAt: number;
  batchesRun: number;
  filesAttempted: number;
  filesSucceeded: number;
  filesFailed: number;
  filesCancelled: number;
  byFormat: {
    pdf?: { succeeded: number; failed: number };
    docx?: { succeeded: number; failed: number };
    image?: { succeeded: number; failed: number };
  };
  failedByKind: Partial<Record<PreparationFailureKind, number>>;
  sourceBytesTotal: number;
  extractedBytesTotal: number;
  evictedInactiveCount: number;
  evictedActiveCount: number;
  workMs: number;
  maxFileMs: number;
  extractorPrepareMs: number;
  slowestFilePath?: string;
  sampleFailedPaths: Array<{ path: string; kind: PreparationFailureKind }>;
}

const activeWaves = new Map<string, ActiveWave>();

function folderKey(folderRoot: string): string {
  return filesystemPath.identity(filesystemPath.absolute(folderRoot));
}

function sourceKey(sourceAbs: string): string {
  return filesystemPath.identity(filesystemPath.absolute(sourceAbs));
}

export function classifyPreparationFailureKind(lastError?: string): PreparationFailureKind {
  if (!lastError) return 'extractor_error';
  const normalized = lastError.trim();
  if (normalized === PREPARATION_DISK_FULL_ERROR || /\bENOSPC\b|no space left on device|not enough space on the disk/i.test(normalized)) {
    return 'disk_full';
  }
  if (/extracted text is empty|no extractable text/i.test(normalized)) return 'empty_text';
  if (/too large to read or search|too large to index/i.test(normalized)) return 'too_large';
  if (/timed out/i.test(normalized)) return 'timeout';
  if (/password|encrypted|needs_pass|crypt/i.test(normalized)) return 'encrypted';
  if (/runtime is unavailable|not installed|No module named|application control|winerror 4551|could not start the pdf/i.test(normalized)) return 'env_unavailable';
  return 'extractor_error';
}

export function markFolderSyncStarted(folderRoot: string): void {
  const key = folderKey(folderRoot);
  syncInFlightFolders.set(key, (syncInFlightFolders.get(key) ?? 0) + 1);
}

export function markFolderSyncFinished(folderRoot: string): void {
  const key = folderKey(folderRoot);
  const next = (syncInFlightFolders.get(key) ?? 1) - 1;
  if (next <= 0) syncInFlightFolders.delete(key);
  else syncInFlightFolders.set(key, next);
}

export function setFolderPreparationPause(folderRoot: string, pause: FolderPreparationPause | null): void {
  const key = folderKey(folderRoot);
  if (pause) folderPauseStates.set(key, pause);
  else folderPauseStates.delete(key);
}

export function getFolderPreparationPause(folderRoot: string): FolderPreparationPause | null {
  return folderPauseStates.get(folderKey(folderRoot)) ?? null;
}

export function clearFolderPreparationPause(folderRoot: string): void {
  folderPauseStates.delete(folderKey(folderRoot));
}

export function setFolderSkippedPaths(
  folderRoot: string,
  kind: 'eager' | 'budget',
  paths: readonly string[],
): void {
  const key = folderKey(folderRoot);
  const target = kind === 'eager' ? eagerSkippedByFolder : budgetSkippedByFolder;
  if (paths.length === 0) {
    target.delete(key);
    return;
  }
  const set = new Set<string>();
  for (const abs of paths) {
    if (set.size >= MAX_TRACKED_SKIPPED_PER_FOLDER) break;
    set.add(sourceKey(abs));
  }
  target.set(key, set);
}

export function clearFolderSkippedPaths(folderRoot: string): void {
  const key = folderKey(folderRoot);
  eagerSkippedByFolder.delete(key);
  budgetSkippedByFolder.delete(key);
}

function clearSourceSkippedPath(sourceAbs: string): void {
  const key = sourceKey(sourceAbs);
  evictedActivePaths.delete(key);
  for (const set of eagerSkippedByFolder.values()) set.delete(key);
  for (const set of budgetSkippedByFolder.values()) set.delete(key);
}

export function classifyPreparedTextGap(input: {
  sourceAbs: string;
  folderRoot?: string | null;
  isConversionPending: boolean;
  stopped?: { status: 'failed' | 'cancelled'; lastError?: string };
  diskFull: boolean;
  activeDerivedAtBudget: boolean;
  derivedExists?: boolean;
}): { reason: PreparedTextUnavailableReason; failureKind?: PreparationFailureKind } {
  if (input.stopped?.status === 'cancelled') return { reason: 'cancelled' };
  if (input.stopped?.status === 'failed') {
    return {
      reason: 'failed',
      failureKind: classifyPreparationFailureKind(input.stopped.lastError),
    };
  }
  if (input.isConversionPending) return { reason: 'conversion_in_flight' };
  if (input.diskFull) return { reason: 'disk_full' };

  const sKey = sourceKey(input.sourceAbs);
  const fKey = input.folderRoot ? folderKey(input.folderRoot) : null;

  if (fKey && (syncInFlightFolders.get(fKey) ?? 0) > 0) return { reason: 'sync_in_flight' };
  if (fKey && budgetSkippedByFolder.get(fKey)?.has(sKey)) return { reason: 'budget_cap' };
  if (evictedActivePaths.has(sKey)) return { reason: 'budget_evicted' };
  if (input.activeDerivedAtBudget) return { reason: 'budget_cap' };

  const pause = fKey ? folderPauseStates.get(fKey) : undefined;
  if (pause?.reason === 'cache_budget') return { reason: 'budget_cap' };
  if (pause?.reason === 'disk_full') return { reason: 'disk_full' };
  if (fKey && eagerSkippedByFolder.get(fKey)?.has(sKey)) return { reason: 'eager_cap' };
  if (pause?.reason === 'large_queue' || pause?.reason === 'on_demand_skipped') return { reason: 'eager_cap' };
  if (input.derivedExists) return { reason: 'stale' };
  return { reason: 'untracked' };
}

export function beginOrExtendPreparationWave(
  folderRoot: string,
  options: { waveId?: string; trigger: WaveTrigger; isContinuationBatch?: boolean },
): string {
  const abs = filesystemPath.absolute(folderRoot);
  const key = folderKey(abs);
  const existing = activeWaves.get(key);
  if (existing) {
    if (options.isContinuationBatch) existing.batchesRun += 1;
    return existing.waveId;
  }
  const waveId = options.waveId ?? randomUUID();
  activeWaves.set(key, {
    waveId,
    folderPath: abs,
    trigger: options.trigger,
    startedAt: Date.now(),
    batchesRun: 1,
    filesAttempted: 0,
    filesSucceeded: 0,
    filesFailed: 0,
    filesCancelled: 0,
    byFormat: {},
    failedByKind: {},
    sourceBytesTotal: 0,
    extractedBytesTotal: 0,
    evictedInactiveCount: 0,
    evictedActiveCount: 0,
    workMs: 0,
    maxFileMs: 0,
    extractorPrepareMs: 0,
    sampleFailedPaths: [],
  });
  return waveId;
}

export function recordPreparationFileResult(input: {
  folderRoot: string;
  sourceAbs: string;
  format: 'pdf' | 'docx';
  outcome: 'succeeded' | 'failed' | 'cancelled';
  workMs: number;
  sourceBytes?: number;
  extractedBytes?: number;
  extractorPrepareMs?: number;
  failureKind?: PreparationFailureKind;
  trigger?: WaveTrigger;
}): void {
  const key = folderKey(input.folderRoot);
  let wave = activeWaves.get(key);
  if (!wave) {
    beginOrExtendPreparationWave(input.folderRoot, { trigger: input.trigger ?? 'on_demand' });
    wave = activeWaves.get(key)!;
  }
  wave.filesAttempted += 1;
  const elapsed = Math.max(0, Math.round(input.workMs));
  wave.workMs += elapsed;
  if (elapsed >= wave.maxFileMs) {
    wave.maxFileMs = elapsed;
    wave.slowestFilePath = filesystemPath.absolute(input.sourceAbs);
  }
  if (input.extractorPrepareMs && input.extractorPrepareMs > 0) {
    wave.extractorPrepareMs += Math.round(input.extractorPrepareMs);
  }
  if (input.outcome === 'cancelled') {
    wave.filesCancelled += 1;
    return;
  }
  const bucket = wave.byFormat[input.format] ??= { succeeded: 0, failed: 0 };
  if (input.outcome === 'succeeded') {
    wave.filesSucceeded += 1;
    bucket.succeeded += 1;
    if (input.sourceBytes && input.sourceBytes > 0) wave.sourceBytesTotal += input.sourceBytes;
    if (input.extractedBytes && input.extractedBytes > 0) wave.extractedBytesTotal += input.extractedBytes;
    clearSourceSkippedPath(input.sourceAbs);
    return;
  }
  wave.filesFailed += 1;
  bucket.failed += 1;
  const kind = input.failureKind ?? 'extractor_error';
  wave.failedByKind[kind] = (wave.failedByKind[kind] ?? 0) + 1;
  if (wave.sampleFailedPaths.length < MAX_SAMPLE_FAILED) {
    wave.sampleFailedPaths.push({ path: filesystemPath.absolute(input.sourceAbs), kind });
  }
}

export function recordPreparationWaveEviction(
  folderRoot: string,
  evictedActive: number,
  evictedInactive: number,
): void {
  if (!evictedActive && !evictedInactive) return;
  const wave = activeWaves.get(folderKey(folderRoot));
  if (!wave) return;
  wave.evictedActiveCount += evictedActive;
  wave.evictedInactiveCount += evictedInactive;
}

export function hasActivePreparationWave(folderRoot: string): boolean {
  return activeWaves.has(folderKey(folderRoot));
}

export function finishPreparationWave(
  folderRoot: string,
  outcome: WaveOutcome,
  remainingUnprepared = 0,
): void {
  const key = folderKey(folderRoot);
  const wave = activeWaves.get(key);
  if (!wave) return;
  activeWaves.delete(key);
  if (wave.filesAttempted === 0 && outcome === 'completed') return;

  const { totalBytes, folderBytes } = measureDerivedStoreBytes(wave.folderPath);
  const freeBytes = derivedDiskFreeBytes();
  const hasFailures = Object.keys(wave.failedByKind).length > 0;

  telemetry.capture({
    event: 'preparation_wave_finished',
    wave_id: wave.waveId,
    folder_path: wave.folderPath,
    trigger: wave.trigger,
    outcome,
    batches_run: wave.batchesRun,
    files_attempted: wave.filesAttempted,
    files_succeeded: wave.filesSucceeded,
    files_failed: wave.filesFailed,
    files_cancelled: wave.filesCancelled,
    by_format: wave.byFormat,
    ...(hasFailures ? { failed_by_kind: wave.failedByKind } : {}),
    source_bytes_total: wave.sourceBytesTotal,
    extracted_bytes_total: wave.extractedBytesTotal,
    folder_derived_bytes_after: folderBytes,
    total_derived_bytes_after: totalBytes,
    ...(freeBytes !== undefined ? { derived_disk_free_bytes: freeBytes } : {}),
    evicted_inactive_count: wave.evictedInactiveCount,
    evicted_active_count: wave.evictedActiveCount,
    wall_ms: Math.max(0, Date.now() - wave.startedAt),
    work_ms: wave.workMs,
    max_file_ms: wave.maxFileMs,
    ...(wave.extractorPrepareMs > 0 ? { extractor_prepare_ms: wave.extractorPrepareMs } : {}),
    ...(wave.slowestFilePath ? { slowest_file_path: wave.slowestFilePath } : {}),
    ...(wave.sampleFailedPaths.length > 0 ? { sample_failed_paths: wave.sampleFailedPaths } : {}),
    remaining_unprepared: Math.max(0, remainingUnprepared),
  });
}

export function flushAllPreparationWavesOnShutdown(): void {
  for (const wave of [...activeWaves.values()]) {
    const pause = getFolderPreparationPause(wave.folderPath);
    finishPreparationWave(wave.folderPath, 'interrupted', pause?.remainingCount ?? 0);
  }
}

export function resetPreparationDiagnosticsForTests(): void {
  syncInFlightFolders.clear();
  folderPauseStates.clear();
  eagerSkippedByFolder.clear();
  budgetSkippedByFolder.clear();
  evictedActivePaths.clear();
  activeWaves.clear();
}
