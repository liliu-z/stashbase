/**
 * Deep dispatch module for AppData-derived source formats.
 *
 * Each format owns one `ConversionSpec`; this module iterates them so callers
 * ask for lifecycle operations without repeating format switches, cleanup
 * rules, streaming batch continuation, pause boundaries, or interactive
 * promotion logic.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileCapabilitiesForPath } from '../shared/file-formats.ts';
import { PREPARATION_DISK_FULL_ERROR } from '../shared/protocols/http/index-status.ts';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import {
  currentDerivedTextPath,
  derivedIsFreshAsync,
  enforceDerivedBudgetNow,
  getConversionCompletion,
  getInFlightConversions,
  getLastActiveDerivedBytes,
  hasLowDiskSpaceForBackground,
  isActiveDerivedAtBudget,
  isConversionPending,
  isConversionTextUnavailable,
  isFolderActive,
  isPreparationDiskFull,
  maybeConvert,
  onFolderConversionsDrained,
  promoteConversion,
  queueBackgroundConversion,
  type ConversionSpec,
} from './conversion.ts';
import { collectSourceCandidates } from './source-walk.ts';
import {
  clearRecord,
  failedExtractorVersion,
  getFailedConversionRecord,
  isPendingOrFailed,
  stoppedConversion,
} from './conversion-status.ts';
import {
  DEFAULT_DERIVED_MAX_BYTES,
  noteDerivedAccess,
} from './derived-store.ts';
import { AUDIO_TRANSCRIPTION_SPEC } from './audio-transcription.ts';
import { DOCX_SPEC, estimateDocxCostFromBytes } from './docx.ts';
import { filesystemPath } from './filesystem-path.ts';
import { isOnDemandDerivedSource } from './format.ts';
import { onClose, registeredRootForAbs } from './folder.ts';
import { createEventLoopYielder } from './indexable.ts';
import { logger } from './log.ts';
import { estimatePdfCostFromBytes, PDF_SPEC } from './pdf.ts';
import {
  beginOrExtendPreparationWave,
  classifyPreparationFailureKind,
  classifyPreparedTextGap,
  clearFolderPreparationPause,
  clearFolderSkippedPaths,
  finishPreparationWave,
  getFolderPreparationPause,
  hasActivePreparationWave,
  setFolderPreparationPause,
  setFolderSkippedPaths,
  type FolderPreparationPause,
  type WaveTrigger,
} from './preparation-diagnostics.ts';
import {
  getFolderPreparationPolicy,
  setFolderPreparationPolicy,
} from './preparation-policy.ts';

const log = logger('conversion-dispatch');

export interface ConvertibleOptions {
  urgency?: 'interactive';
}

export type ConvertibleReprocessResult =
  | { status: 'unsupported' }
  | { status: 'queued' };

/** Gentle per-batch throttle: queue at most 100 files at a time, then stream
 *  the next batch automatically once the folder's queue drains. */
export const STREAM_BATCH_SIZE = RUNTIME_BUDGETS.preparation.streamBatchSize;

/** Ask the user before queueing automatic background preparation when an
 *  unapproved folder has more than this many unprepared PDF/DOCX sources. */
export const AUTO_PREPARE_PAUSE_THRESHOLD = RUNTIME_BUDGETS.preparation.autoPreparePauseThreshold;

/** Quiet breathing room between automatic streaming batches so foreground work
 *  always goes first. */
const DEFAULT_STREAM_CONTINUE_DELAY_MS = RUNTIME_BUDGETS.preparation.streamContinueDelayMs;

/** Cap concurrent on-demand Agent read promotions so a runaway loop cannot
 *  flood the interactive lane. */
const MAX_ON_DEMAND_CONCURRENT = RUNTIME_BUDGETS.preparation.maxOnDemandConcurrent;

/** Silent retry guardrails when a reader opens a previously failed PDF/DOCX:
 *  retry once immediately after an initial background failure, allow up to 3
 *  total attempts with a cooldown, and skip deterministically unrecoverable
 *  failures so damaged/encrypted files never thrash on tab switches. */
export const MAX_OPEN_RETRY_ATTEMPTS = 3;
export const OPEN_RETRY_COOLDOWN_MS = 5 * 60_000;
const NON_RETRYABLE_OPEN_FAILURE_KINDS = new Set(['too_large', 'encrypted', 'disk_full']);

/** Formats prepared into derived Markdown during folder discovery, uploads,
 *  and moves. DOCX runs before PDF; within each format smaller files run ahead
 *  of large/scanned documents. Audio/video transcription is strictly on-demand. */
const AUTO_CONVERSION_SPECS: readonly ConversionSpec[] = [DOCX_SPEC, PDF_SPEC];
const CONVERSION_SPECS: readonly ConversionSpec[] = [DOCX_SPEC, PDF_SPEC, AUDIO_TRANSCRIPTION_SPEC];

export interface DiscoverConvertibleOptions {
  batchSize?: number;
  pauseThreshold?: number;
  trigger?: WaveTrigger;
  continueDelayMs?: number;
  /** Internal: override when continuing an already-running stream wave. */
  isContinuationBatch?: boolean;
  /** Test/override hook for custom queueing in unit tests. */
  queueConversion?: (absPath: string, spec: ConversionSpec, retryFromVersion?: string) => void;
}

export interface DiscoverySummary {
  convertibleTotal: number;
  readyCount: number;
  alreadyInFlight: number;
  failedCount: number;
  cancelledCount: number;
  unpreparedEligible: number;
  queuedNow: number;
  skippedEagerCap: number;
  skippedBudgetCap: number;
  pause: FolderPreparationPause | null;
  hasMoreToStream: boolean;
  waveId?: string;
}

interface PendingContinuation {
  folderAbs: string;
  batchSize: number;
  pauseThreshold: number;
  continueDelayMs: number;
  timer?: ReturnType<typeof setTimeout>;
  running?: boolean;
}

const continuations = new Map<string, PendingContinuation>();
const onDemandInFlightByFolder = new Map<string, Set<string>>();

function folderKey(folderAbs: string): string {
  return filesystemPath.identity(filesystemPath.absolute(folderAbs));
}

function clearContinuation(folderAbs: string): void {
  const key = folderKey(folderAbs);
  const entry = continuations.get(key);
  if (entry?.timer) clearTimeout(entry.timer);
  continuations.delete(key);
}

function scheduleNextStreamingBatch(entry: PendingContinuation): void {
  if (entry.timer || entry.running) return;
  entry.timer = setTimeout(() => {
    entry.timer = undefined;
    if (!continuations.has(folderKey(entry.folderAbs))) return;
    if (!isFolderActive(entry.folderAbs)) {
      clearContinuation(entry.folderAbs);
      finishPreparationWave(entry.folderAbs, 'interrupted', getFolderPreparationPause(entry.folderAbs)?.remainingCount ?? 0);
      return;
    }
    entry.running = true;
    void (async () => {
      try {
        enforceDerivedBudgetNow();
        const summary = await discoverConvertibleSources(entry.folderAbs, undefined, {
          batchSize: entry.batchSize,
          pauseThreshold: entry.pauseThreshold,
          continueDelayMs: entry.continueDelayMs,
          trigger: 'auto_continue',
          isContinuationBatch: true,
        });
        if (summary.queuedNow === 0 && getInFlightConversions(entry.folderAbs).length === 0) {
          clearContinuation(entry.folderAbs);
          const outcome = summary.pause?.reason === 'cache_budget'
            ? 'paused_cache_budget'
            : summary.pause?.reason === 'disk_full'
              ? 'paused_disk_full'
              : summary.pause?.reason === 'large_queue' || summary.pause?.reason === 'on_demand_skipped'
                ? 'paused_large_queue'
                : 'completed';
          finishPreparationWave(entry.folderAbs, outcome, summary.pause?.remainingCount ?? 0);
        }
      } catch (err: unknown) {
        log.warn(`streaming continuation failed for ${entry.folderAbs}:`, err);
        clearContinuation(entry.folderAbs);
        finishPreparationWave(entry.folderAbs, 'interrupted', getFolderPreparationPause(entry.folderAbs)?.remainingCount ?? 0);
      } finally {
        entry.running = false;
      }
    })();
  }, entry.continueDelayMs);
  entry.timer.unref();
}

onFolderConversionsDrained((folderRoot) => {
  const key = folderKey(folderRoot);
  onDemandInFlightByFolder.delete(key);
  const continuation = continuations.get(key);
  if (continuation) {
    if (isFolderActive(folderRoot)) {
      scheduleNextStreamingBatch(continuation);
      return;
    }
    clearContinuation(folderRoot);
    finishPreparationWave(folderRoot, 'interrupted', getFolderPreparationPause(folderRoot)?.remainingCount ?? 0);
    return;
  }
  if (hasActivePreparationWave(folderRoot)) {
    const pause = getFolderPreparationPause(folderRoot);
    const outcome = pause?.reason === 'cache_budget'
      ? 'paused_cache_budget'
      : pause?.reason === 'disk_full'
        ? 'paused_disk_full'
        : 'completed';
    finishPreparationWave(folderRoot, outcome, pause?.remainingCount ?? 0);
  }
});

onClose((closedFolder) => {
  if (!closedFolder) return;
  clearContinuation(closedFolder);
  if (hasActivePreparationWave(closedFolder)) {
    finishPreparationWave(closedFolder, 'interrupted', getFolderPreparationPause(closedFolder)?.remainingCount ?? 0);
  }
});

export function isAutoConvertibleSource(candidate: string): boolean {
  return findAutoSpec(candidate) !== null;
}

export function queueConvertibleSource(
  sourceAbs: string,
  displayName = sourceAbs,
  options: ConvertibleOptions = {},
): boolean {
  const spec = findAutoSpec(displayName);
  if (!spec) return false;
  const folderRoot = registeredRootForAbs(sourceAbs);
  if (folderRoot) beginOrExtendPreparationWave(folderRoot, { trigger: 'upload' });
  queue(spec, sourceAbs, options);
  return true;
}

export function reprocessConvertibleSource(
  sourceAbs: string,
  displayName = sourceAbs,
  options: ConvertibleOptions = {},
): ConvertibleReprocessResult {
  const spec = findSpec(displayName);
  if (!spec) return { status: 'unsupported' };
  const folderRoot = registeredRootForAbs(sourceAbs);
  if (folderRoot) beginOrExtendPreparationWave(folderRoot, { trigger: 'reprocess' });
  clearRecord(filesystemPath.absolute(sourceAbs));
  (spec.cleanupBeforeConvert ?? spec.cleanupDerived)?.(sourceAbs);
  maybeConvert(sourceAbs, spec, { urgency: options.urgency ?? 'interactive', bypassBlobCache: true });
  return { status: 'queued' };
}

export function prepareConvertibleSource(
  sourceAbs: string,
  displayName = sourceAbs,
  nowMs = Date.now(),
): boolean {
  const spec = findSpec(displayName);
  if (!spec?.interactive) return false;
  const sourcePath = filesystemPath.absolute(sourceAbs);
  const folderRoot = registeredRootForAbs(sourcePath);
  if (promoteConversion(sourcePath, 'interactive')) return true;

  const failed = getFailedConversionRecord(sourcePath);
  if (failed) {
    if (isPreparationDiskFull()) return true;
    const kind = classifyPreparationFailureKind(failed.lastError);
    if (NON_RETRYABLE_OPEN_FAILURE_KINDS.has(kind)) return true;
    if (failed.attempts >= MAX_OPEN_RETRY_ATTEMPTS) return true;
    const lastAttemptMs = Date.parse(failed.lastAttemptAt);
    if (failed.attempts >= 2 && Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < OPEN_RETRY_COOLDOWN_MS) {
      return true;
    }
    if (folderRoot) beginOrExtendPreparationWave(folderRoot, { trigger: 'on_demand' });
    maybeConvert(sourceAbs, spec, { urgency: 'interactive', retryFailed: true });
    return true;
  }

  if (folderRoot) beginOrExtendPreparationWave(folderRoot, { trigger: 'on_demand' });
  queue(spec, sourceAbs, { urgency: 'interactive' });
  return true;
}

/** Request on-demand preparation for one unready PDF/DOCX when an Agent read
 *  or context probe hits a missing prepared text layer. Promotes already-queued
 *  work and returns the scheduler completion promise so `read_file` can wait
 *  briefly for fast files without blocking forever or re-queueing failed work. */
export function requestPreparedOnDemand(
  sourceAbs: string,
  displayName = sourceAbs,
): { enqueued: boolean; completion: Promise<void> | null } {
  const spec = findAutoSpec(displayName);
  if (!spec) return { enqueued: false, completion: null };
  const sourcePath = filesystemPath.absolute(sourceAbs);
  if (isConversionPending(sourcePath)) {
    promoteConversion(sourcePath, 'interactive');
    return { enqueued: false, completion: getConversionCompletion(sourcePath) };
  }
  if (stoppedConversion(sourcePath)) return { enqueued: false, completion: null };
  if (isPreparationDiskFull()) return { enqueued: false, completion: null };

  const folderRoot = registeredRootForAbs(sourcePath);
  if (folderRoot) {
    const fKey = folderKey(folderRoot);
    const tracked = onDemandInFlightByFolder.get(fKey) ?? new Set<string>();
    for (const existing of [...tracked]) {
      if (!isConversionPending(existing)) tracked.delete(existing);
    }
    if (tracked.size >= MAX_ON_DEMAND_CONCURRENT) return { enqueued: false, completion: null };
    tracked.add(sourcePath);
    onDemandInFlightByFolder.set(fKey, tracked);
    beginOrExtendPreparationWave(folderRoot, { trigger: 'on_demand' });
  }

  const completion = maybeConvert(sourceAbs, spec, { urgency: 'interactive' });
  return { enqueued: completion !== null, completion };
}

/** Queue one unready PDF/DOCX in the background when an Agent read or context
 *  probe hits a missing prepared text layer. Never blocks the caller and never
 *  re-queues failed/cancelled files or floods the interactive lane. */
export function ensurePreparedOnDemand(sourceAbs: string, displayName = sourceAbs): boolean {
  return requestPreparedOnDemand(sourceAbs, displayName).enqueued;
}

export async function discoverConvertibleSources(
  folderAbs: string,
  knownCandidates?: readonly string[],
  optionsOrMaxBatch?: number | DiscoverConvertibleOptions,
): Promise<DiscoverySummary> {
  const opts: DiscoverConvertibleOptions = typeof optionsOrMaxBatch === 'number'
    ? { batchSize: optionsOrMaxBatch }
    : (optionsOrMaxBatch ?? {});
  const batchSize = Math.max(1, opts.batchSize ?? STREAM_BATCH_SIZE);
  const pauseThreshold = Math.max(0, opts.pauseThreshold ?? AUTO_PREPARE_PAUSE_THRESHOLD);
  const continueDelayMs = Math.max(0, opts.continueDelayMs ?? DEFAULT_STREAM_CONTINUE_DELAY_MS);
  const trigger: WaveTrigger = opts.trigger ?? 'sync';

  const absRoot = filesystemPath.absolute(folderAbs);
  const candidates = knownCandidates
    ?? await collectSourceCandidates(absRoot, (candidate) => findAutoSpec(candidate) != null);

  const extractorVersions = new Map<ConversionSpec, string | undefined>();
  for (const spec of AUTO_CONVERSION_SPECS) {
    extractorVersions.set(spec, await spec.extractor?.version());
  }

  let convertibleTotal = 0;
  let readyCount = 0;
  let alreadyInFlight = 0;
  let failedCount = 0;
  let cancelledCount = 0;

  const needsConversion: Array<{ abs: string; spec: ConversionSpec; specRank: number; cost: number; retryFromVersion?: string }> = [];
  const maybeYield = createEventLoopYielder();
  const diskCurrentlyFull = hasLowDiskSpaceForBackground();

  const estimateCostAsync = async (abs: string, spec: ConversionSpec): Promise<number> => {
    try {
      const stat = await fs.promises.stat(abs);
      if (spec === DOCX_SPEC) return estimateDocxCostFromBytes(stat.size);
      if (spec === PDF_SPEC) return estimatePdfCostFromBytes(stat.size);
    } catch { /* fall back to spec default */ }
    return spec.cost;
  };

  // Preserve DOCX-before-PDF priority and smaller-before-larger ordering so
  // lightweight files finish before large scanned PDFs across streaming batches.
  for (let specRank = 0; specRank < AUTO_CONVERSION_SPECS.length; specRank += 1) {
    const spec = AUTO_CONVERSION_SPECS[specRank]!;
    const extractorVersion = extractorVersions.get(spec);
    for (const abs of candidates) {
      const wait = maybeYield();
      if (wait) await wait;
      if (!spec.matches(path.basename(abs))) continue;
      convertibleTotal += 1;
      const sourcePath = filesystemPath.absolute(abs);
      if (isConversionPending(sourcePath)) {
        alreadyInFlight += 1;
        continue;
      }
      if (isPendingOrFailed(sourcePath)) {
        const stopped = stoppedConversion(sourcePath);
        if (stopped?.status === 'cancelled') {
          cancelledCount += 1;
          continue;
        }
        const previous = extractorVersion ? failedExtractorVersion(sourcePath, extractorVersion) : undefined;
        if (previous !== undefined) {
          needsConversion.push({ abs, spec, specRank, cost: await estimateCostAsync(abs, spec), retryFromVersion: previous });
          continue;
        }
        if (stopped?.status === 'failed' && stopped.lastError === PREPARATION_DISK_FULL_ERROR && !diskCurrentlyFull) {
          needsConversion.push({ abs, spec, specRank, cost: await estimateCostAsync(abs, spec) });
          continue;
        }
        failedCount += 1;
        continue;
      }
      if (await derivedIsFreshAsync(spec, abs)) {
        readyCount += 1;
        continue;
      }
      needsConversion.push({ abs, spec, specRank, cost: await estimateCostAsync(abs, spec) });
    }
  }

  needsConversion.sort((left, right) => (
    left.specRank - right.specRank
    || left.cost - right.cost
    || left.abs.localeCompare(right.abs)
  ));

  const unpreparedEligible = needsConversion.length;
  clearFolderSkippedPaths(absRoot);

  if (unpreparedEligible === 0) {
    clearContinuation(absRoot);
    clearFolderPreparationPause(absRoot);
    return {
      convertibleTotal,
      readyCount,
      alreadyInFlight,
      failedCount,
      cancelledCount,
      unpreparedEligible: 0,
      queuedNow: 0,
      skippedEagerCap: 0,
      skippedBudgetCap: 0,
      pause: null,
      hasMoreToStream: false,
    };
  }

  // Gate 1: Low disk space (< 1 GiB free) pauses the whole queue cleanly.
  if (diskCurrentlyFull) {
    clearContinuation(absRoot);
    const pause: FolderPreparationPause = {
      reason: 'disk_full',
      remainingCount: unpreparedEligible,
    };
    setFolderPreparationPause(absRoot, pause);
    return {
      convertibleTotal,
      readyCount,
      alreadyInFlight,
      failedCount,
      cancelledCount,
      unpreparedEligible,
      queuedNow: 0,
      skippedEagerCap: 0,
      skippedBudgetCap: 0,
      pause,
      hasMoreToStream: false,
    };
  }

  // Gate 2: Active derived cache reached the 2 GiB ceiling after evicting
  // inactive projects. Stop auto-streaming instead of evicting active files.
  if (isActiveDerivedAtBudget()) {
    clearContinuation(absRoot);
    const pause: FolderPreparationPause = {
      reason: 'cache_budget',
      remainingCount: unpreparedEligible,
      activeBytes: getLastActiveDerivedBytes(),
      limitBytes: DEFAULT_DERIVED_MAX_BYTES,
    };
    setFolderPreparationPause(absRoot, pause);
    setFolderSkippedPaths(absRoot, 'budget', needsConversion.map((item) => item.abs));
    return {
      convertibleTotal,
      readyCount,
      alreadyInFlight,
      failedCount,
      cancelledCount,
      unpreparedEligible,
      queuedNow: 0,
      skippedEagerCap: 0,
      skippedBudgetCap: unpreparedEligible,
      pause,
      hasMoreToStream: false,
    };
  }

  // Gate 3: Respect persisted per-folder user decision or ask BEFORE queueing
  // when an unapproved folder exceeds the abnormal queue threshold (1,000).
  const policy = getFolderPreparationPolicy(absRoot);
  if (policy === 'on_demand') {
    clearContinuation(absRoot);
    const pause: FolderPreparationPause = {
      reason: 'on_demand_skipped',
      remainingCount: unpreparedEligible,
    };
    setFolderPreparationPause(absRoot, pause);
    setFolderSkippedPaths(absRoot, 'eager', needsConversion.map((item) => item.abs));
    return {
      convertibleTotal,
      readyCount,
      alreadyInFlight,
      failedCount,
      cancelledCount,
      unpreparedEligible,
      queuedNow: 0,
      skippedEagerCap: unpreparedEligible,
      skippedBudgetCap: 0,
      pause,
      hasMoreToStream: false,
    };
  }

  if (policy !== 'approved' && !opts.isContinuationBatch && unpreparedEligible > pauseThreshold) {
    clearContinuation(absRoot);
    const pause: FolderPreparationPause = {
      reason: 'large_queue',
      remainingCount: unpreparedEligible,
    };
    setFolderPreparationPause(absRoot, pause);
    setFolderSkippedPaths(absRoot, 'eager', needsConversion.map((item) => item.abs));
    log.info(`reconcile: paused before queueing ${unpreparedEligible} files (threshold ${pauseThreshold}) for ${absRoot}`);
    return {
      convertibleTotal,
      readyCount,
      alreadyInFlight,
      failedCount,
      cancelledCount,
      unpreparedEligible,
      queuedNow: 0,
      skippedEagerCap: unpreparedEligible,
      skippedBudgetCap: 0,
      pause,
      hasMoreToStream: false,
    };
  }

  // Normal streaming path: queue one gentle batch and continue automatically
  // when this folder's queue drains if more eligible files remain.
  clearFolderPreparationPause(absRoot);
  const batch = needsConversion.slice(0, batchSize);
  const remaining = needsConversion.slice(batchSize);
  const waveId = beginOrExtendPreparationWave(absRoot, {
    trigger,
    isContinuationBatch: opts.isContinuationBatch,
  });

  if (remaining.length > 0) {
    setFolderSkippedPaths(absRoot, 'eager', remaining.map((item) => item.abs));
    const existing = continuations.get(folderKey(absRoot));
    if (existing?.timer) clearTimeout(existing.timer);
    continuations.set(folderKey(absRoot), {
      folderAbs: absRoot,
      batchSize,
      pauseThreshold,
      continueDelayMs,
    });
    log.info(`reconcile: streaming batch of ${batch.length} (${remaining.length} more queued for next wave) in ${absRoot}`);
  } else {
    clearContinuation(absRoot);
  }

  const enqueue = opts.queueConversion
    ?? ((abs: string, spec: ConversionSpec, retryFromVersion?: string, cost?: number) => {
      log.info(`reconcile: queueing untracked ${spec.kind} source ${filesystemPath.absolute(abs)}`);
      void queueBackgroundConversion(abs, spec, retryFromVersion, cost);
    });
  for (const item of batch) {
    if (opts.queueConversion) {
      opts.queueConversion(item.abs, item.spec, item.retryFromVersion);
    } else {
      enqueue(item.abs, item.spec, item.retryFromVersion, item.cost);
    }
  }

  return {
    convertibleTotal,
    readyCount,
    alreadyInFlight,
    failedCount,
    cancelledCount,
    unpreparedEligible,
    queuedNow: batch.length,
    skippedEagerCap: remaining.length,
    skippedBudgetCap: 0,
    pause: null,
    hasMoreToStream: remaining.length > 0,
    waveId,
  };
}

/** User confirmed full background preparation (from the >1,000 dialog or the
 *  Search recovery banner). Persists approval and immediately begins streaming. */
export async function continueFolderPreparation(
  folderRoot: string,
  options?: DiscoverConvertibleOptions,
): Promise<DiscoverySummary> {
  const absRoot = filesystemPath.absolute(folderRoot);
  setFolderPreparationPolicy(absRoot, 'approved');
  clearFolderPreparationPause(absRoot);
  enforceDerivedBudgetNow();
  return discoverConvertibleSources(absRoot, undefined, { trigger: 'sync', ...options });
}

/** User chose to skip automatic background preparation for this large project.
 *  Persists `on_demand`, cancels any pending streaming continuation, and leaves
 *  only single-file on-demand preparation active. */
export function deferFolderPreparation(folderRoot: string): FolderPreparationPause | null {
  const absRoot = filesystemPath.absolute(folderRoot);
  setFolderPreparationPolicy(absRoot, 'on_demand');
  clearContinuation(absRoot);
  const current = getFolderPreparationPause(absRoot);
  if (!current || current.remainingCount <= 0) {
    clearFolderPreparationPause(absRoot);
    return null;
  }
  const updated: FolderPreparationPause = {
    reason: 'on_demand_skipped',
    remainingCount: current.remainingCount,
  };
  setFolderPreparationPause(absRoot, updated);
  return updated;
}

export function resetConversionDispatchForTests(): void {
  for (const entry of continuations.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  continuations.clear();
  onDemandInFlightByFolder.clear();
}

export async function currentPreparedTextPathAsync(
  sourceAbs: string,
  displayName = sourceAbs,
  known?: { sourceMtimeMs: number; derivedMtimeMs: number },
): Promise<string | null> {
  const spec = findSpec(displayName);
  if (!spec || isConversionTextUnavailable(sourceAbs)) return null;
  try {
    if (!known) {
      const [source, derived] = await Promise.all([
        fs.promises.stat(sourceAbs), fs.promises.stat(spec.derivedNote(sourceAbs)),
      ]);
      if (!source.isFile() || !derived.isFile()) return null;
      known = { sourceMtimeMs: source.mtimeMs, derivedMtimeMs: derived.mtimeMs };
    }
    const current = await currentDerivedTextPath(spec, sourceAbs, known);
    if (!current || isConversionTextUnavailable(sourceAbs)) return null;
    noteDerivedAccess(sourceAbs);
    return current;
  } catch {
    return null;
  }
}

export function preparedTextCandidatePath(sourceAbs: string, displayName = sourceAbs): string | null {
  return findSpec(displayName)?.derivedNote(sourceAbs) ?? null;
}

/** Classify why one source currently has no ready prepared text without forcing
 *  retrieval modules to import `conversion.ts` directly. */
export function classifyUnpreparedSource(
  sourceAbs: string,
  folderRoot: string,
  derivedExists?: boolean,
) {
  return classifyPreparedTextGap({
    sourceAbs,
    folderRoot,
    isConversionPending: isConversionPending(sourceAbs),
    stopped: stoppedConversion(sourceAbs),
    diskFull: isPreparationDiskFull(),
    activeDerivedAtBudget: isActiveDerivedAtBudget(),
    derivedExists,
  });
}

/** Start explicit user-triggered transcription for one supported media file.
 *  Clears any prior cancelled/failed record and queues on the heavy lane at
 *  interactive urgency, never triggered automatically in the background. */
export function startOnDemandTranscription(
  sourceAbs: string,
  displayName = sourceAbs,
): Promise<void> | null {
  if (!isOnDemandDerivedSource(displayName)) return null;
  const spec = findSpec(displayName);
  if (!spec) return null;
  const sourcePath = filesystemPath.absolute(sourceAbs);
  if (isConversionPending(sourcePath)) {
    if (stoppedConversion(sourcePath)?.status === 'cancelled') {
      throw Object.assign(
        new Error('Transcription is still stopping. Try again once it has stopped.'),
        { status: 409, code: 'TRANSCRIPTION_CANCELLING' },
      );
    }
    promoteConversion(sourcePath, 'interactive');
    return getConversionCompletion(sourcePath);
  }
  clearRecord(sourcePath);
  (spec.cleanupBeforeConvert ?? spec.cleanupDerived)?.(sourceAbs);
  return maybeConvert(sourceAbs, spec, {
    urgency: 'interactive',
    retryFailed: true,
    bypassBlobCache: true,
  });
}

function findAutoSpec(candidate: string): ConversionSpec | null {
  if (fileCapabilitiesForPath(candidate)?.preparation !== 'auto') return null;
  return AUTO_CONVERSION_SPECS.find((spec) => spec.matches(candidate)) ?? null;
}

function findSpec(candidate: string): ConversionSpec | null {
  return CONVERSION_SPECS.find((spec) => spec.matches(candidate)) ?? null;
}

function queue(spec: ConversionSpec, sourceAbs: string, options: ConvertibleOptions): void {
  maybeConvert(sourceAbs, spec, { urgency: options.urgency ?? 'background' });
}
