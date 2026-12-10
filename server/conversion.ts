/**
 * Shared "unstructured source → extracted structured text" plumbing for
 * PDFs (`pdf_extract.py`), images (`ocr_extract.py`), and DOCX (`mammoth`).
 * Each extracts the file's useful text into an AppData-derived representation
 * that becomes the text layer for search. PDFs/DOCX also use that layer
 * for Agent text reading. Materialized to disk — unlike HTML's in-memory transform
 * — because these conversions are expensive and worth caching.
 *
 * The formats differ in only three things — captured by a
 * `ConversionSpec`:
 *   - `matches`     which filenames are convertible sources
 *   - `derivedNote` the AppData derived-text path a source maps to
 *   - `convert`     the actual extractor spawn (PDF emits an extra bundle)
 *
 * Context-free by design: every sourcePath is the source file's absolute path,
 * never derived from ambient window context, so discovery
 * and conversion behave identically from the GUI, a headless server, or
 * a `reindex` on a folder no window has open.
 *
 * On success the derived text is pushed into the index DIRECTLY (via the
 * hook `setDerivedNoteIndexer` wires at boot) — there is no fs-watcher
 * intermediary. Failures persist for reprocess affordances; in-flight
 * state is process memory (see `conversion-status.ts`).
 */
import fs, { existsSync } from 'node:fs';
import path from 'node:path';
import {
  clearConversionProgress,
  clearRecord,
  failedExtractorVersion,
  isPendingOrFailed,
  markCancelled,
  markDone,
  markFailed,
  markInFlight,
  setProgress,
  stoppedConversion,
  type ConversionProgress,
} from './conversion-status.ts';
import { fromSourcePath, getActiveFolders, registeredRootForAbs, onClose, onSwitch } from './folder.ts';
import { filesystemPath } from './filesystem-path.ts';
import type { IndexUpsertResult } from './indexer.ts';
import { logger } from './log.ts';
import {
  createEventLoopYielder,
  hasNoExtractableText,
  indexableFileSizeError,
  isCloudPlaceholderName,
  isIndexExcludedDirName,
} from './indexable.ts';
import { derivedDir, registerDerivedSource } from './derived-store.ts';
import { PREPARATION_DISK_FULL_ERROR } from '../shared/protocols/http/index-status.ts';
import { recordExtractorVersion } from './state-db.ts';
import {
  ConversionScheduler,
  type ConversionCancellationReason,
  type ConversionLane,
  type ConversionRunContext,
  type ConversionSchedulerSnapshot,
  type ConversionUrgency,
  type ScheduledConversion,
} from './conversion-scheduler.ts';

const log = logger('conversion');

interface SourceSignature {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  dev: number;
}

export interface ConversionSpec {
  /** Short label for logs, e.g. `pdf_extract` / `ocr_extract`. */
  kind: string;
  /** Discovery reads the manifest; execution waits for the actual binary. */
  extractor?: {
    version(): Promise<string | undefined>;
    prepare(signal: AbortSignal, yieldLane: ConversionRunContext['yieldLane']): Promise<string | undefined>;
  };
  /** Resource lane. DOCX is light; subprocess PDF/OCR work is heavy. */
  lane: ConversionLane;
  /** Initial relative cost within one urgency tier. Lower runs first. */
  cost: number;
  /** Optional scheduler-owned, bounded preflight that refines relative cost. */
  classifyCost?: (absPath: string, signal: AbortSignal) => Promise<number>;
  /** Does this filename look like a convertible source? */
  matches: (name: string) => boolean;
  /** The AppData derived-note path for a source file. */
  derivedNote: (absPath: string) => string;
  /** Marker the extractor writes last; a derived file is complete only when
   *  its final `tailBytes` contain `text`. */
  completeMarker?: { text: string; tailBytes: number };
  /** Optional extra synchronous completeness check after the marker. */
  derivedReady?: (absPath: string, derivedAbsPath: string) => boolean;
  /** Optional off-thread validation of the full derived bytes before they are
   *  served as current prepared text. */
  validatePrepared?: (derived: Buffer) => Promise<boolean>;
  /** Opening the source promotes or queues its preparation (DOCX preview). */
  interactive?: boolean;
  /** Register format-owned resources for each new task, including automatic
   * rediscovery. Coalesced requests do not transfer that ownership. */
  onScheduled?: (sourceAbs: string, completion: Promise<void>, urgency: ConversionUrgency) => void;
  /** Run the extractor; resolve on success, reject with the stderr tail. */
  convert: (
    absPath: string,
    onProgress?: (progress: ConversionProgress) => void,
    signal?: AbortSignal,
    yieldLane?: ConversionRunContext['yieldLane'],
  ) => Promise<unknown>;
  /** Best-effort final-output invalidation before enqueue and again before
   *  execution. Defaults to cleanupDerived. PDF keeps resumable batch scratch
   *  while deleting stale final artifacts. */
  cleanupBeforeConvert?: (absPath: string) => void;
  /** Best-effort cleanup for derived files if the source disappears mid-run. */
  cleanupDerived?: (absPath: string) => void;
}

export type DerivedFreshnessSpec = Pick<
  ConversionSpec,
  'derivedNote' | 'completeMarker' | 'derivedReady'
>;

export class TransientConversionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientConversionError';
  }
}

/** Raised when a format's local runtime dependency is missing (for example
 *  RapidOCR in a source checkout). Trips a per-kind breaker so queued files
 *  record the same remedy without respawning the missing extractor or flooding
 *  diagnostics for every file in the folder. */
export class EnvironmentUnavailableConversionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentUnavailableConversionError';
  }
}

function isTransientConversionError(err: unknown): boolean {
  return err instanceof TransientConversionError;
}

function isEnvironmentUnavailableError(err: unknown): err is EnvironmentUnavailableConversionError {
  return err instanceof EnvironmentUnavailableConversionError;
}

const unavailableKinds = new Map<string, string>();

// A disk-full failure records PREPARATION_DISK_FULL_ERROR in place of the
// extractor's raw stderr. Reconciliation retries it once there is room.
const DISK_FULL = /\bENOSPC\b|no space left on device|not enough space on the disk|\[WinError 112\]|\[Errno 28\]/i;
// ponytail: fixed headroom in app data before writing again; tune if one
// large file needs more.
const RESUME_FREE_BYTES = 1024 ** 3;
/** Set by a disk-full failure. Queued work then fails without running the
 *  extractor until the derived store's volume has room again. */
let diskFull = false;

function roomOnDisk(): boolean {
  try {
    const { bavail, bsize } = fs.statfsSync(derivedDir());
    return bavail * bsize >= RESUME_FREE_BYTES;
  } catch {
    return true; // Unknown free space must not stop preparation.
  }
}

function isDiskFullError(error: unknown, depth = 0): boolean {
  if (!error || depth > 3) return false;
  const candidate = error as NodeJS.ErrnoException & { cause?: unknown };
  if (candidate.code === 'ENOSPC') return true;
  if (typeof candidate.message === 'string' && DISK_FULL.test(candidate.message)) return true;
  return isDiskFullError(candidate.cause, depth + 1);
}

/** Wired at boot (`server/index.ts`): index a freshly written derived text
 *  UNDER its source path (the derived representation lives in app data; the
 *  source PDF/image/DOCX is the indexed entity). Injected to avoid a module
 *  cycle with `state.ts` — conversion is below the indexer in the import
 *  graph. */
let indexDerivedNote: ((sourceAbs: string, derivedAbs: string) => Promise<IndexUpsertResult | null>) | null = null;
export function setDerivedNoteIndexer(
  fn: (sourceAbs: string, derivedAbs: string) => Promise<IndexUpsertResult | null>,
): void {
  indexDerivedNote = fn;
}

/** True when a source's derived text exists AND is at least as new as the
 *  source (i.e. not stale). A changed source has a newer mtime than its
 *  old derived text → re-convert. This is the change-detection signal now
 *  that the derived text lives in app data (path-hash keyed, so its
 *  location doesn't change when the source content changes). */
function derivedIsFresh(
  spec: DerivedFreshnessSpec,
  absPath: string,
  known?: { sourceMtimeMs: number; derivedMtimeMs: number },
): boolean {
  try {
    const derivedAbs = spec.derivedNote(absPath);
    const derivedMtime = known?.derivedMtimeMs ?? fs.statSync(derivedAbs).mtimeMs;
    const sourceMtime = known?.sourceMtimeMs ?? fs.statSync(absPath).mtimeMs;
    return derivedMtime >= sourceMtime && derivedIsComplete(spec, absPath, derivedAbs);
  } catch {
    return false; // derived missing (or source gone) → not fresh
  }
}

/** Async counterpart for reconcile/discovery loops so slow external volumes do
 *  not stall the shared Node event loop while checking thousands of candidates. */
async function derivedIsFreshAsync(
  spec: DerivedFreshnessSpec,
  absPath: string,
  known?: { sourceMtimeMs: number; derivedMtimeMs: number },
): Promise<boolean> {
  try {
    const derivedAbs = spec.derivedNote(absPath);
    const derivedMtime = known?.derivedMtimeMs ?? (await fs.promises.stat(derivedAbs)).mtimeMs;
    const sourceMtime = known?.sourceMtimeMs ?? (await fs.promises.stat(absPath)).mtimeMs;
    if (derivedMtime < sourceMtime) return false;
    if (spec.completeMarker && !await derivedTailContains(derivedAbs, spec.completeMarker)) return false;
    return spec.derivedReady?.(absPath, derivedAbs) ?? true;
  } catch {
    return false; // derived missing (or source gone) → not fresh
  }
}

function derivedIsComplete(spec: DerivedFreshnessSpec, absPath: string, derivedAbs: string): boolean {
  return (!spec.completeMarker || derivedTailContainsSync(derivedAbs, spec.completeMarker))
    && (spec.derivedReady?.(absPath, derivedAbs) ?? true);
}

function tailContains(bytes: Buffer, marker: { text: string; tailBytes: number }): boolean {
  return bytes.subarray(Math.max(0, bytes.length - marker.tailBytes)).toString('utf8').includes(marker.text);
}

function derivedTailContainsSync(file: string, marker: { text: string; tailBytes: number }): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, marker.tailBytes));
    fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return tailContains(buffer, marker);
  } catch {
    return false;
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

async function derivedTailContains(file: string, marker: { text: string; tailBytes: number }): Promise<boolean> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(file, 'r');
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, marker.tailBytes));
    await handle.read(buffer, 0, buffer.length, size - buffer.length);
    return tailContains(buffer, marker);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Async freshness check for serving prepared text: the caller supplies
 *  known mtimes, and the derived file must be complete (and valid, for formats
 *  with `validatePrepared`). Returns the derived path or null. */
export async function currentDerivedTextPath(
  spec: Pick<ConversionSpec, 'derivedNote' | 'completeMarker' | 'validatePrepared'>,
  sourceAbs: string,
  known: { sourceMtimeMs: number; derivedMtimeMs: number },
): Promise<string | null> {
  if (known.derivedMtimeMs < known.sourceMtimeMs) return null;
  const derivedAbs = spec.derivedNote(sourceAbs);
  if (!spec.validatePrepared) {
    return !spec.completeMarker || await derivedTailContains(derivedAbs, spec.completeMarker) ? derivedAbs : null;
  }
  // Validation needs the whole file; check the marker on the same bytes.
  try {
    const bytes = await fs.promises.readFile(derivedAbs);
    if (spec.completeMarker && !tailContains(bytes, spec.completeMarker)) return null;
    return await spec.validatePrepared(bytes) ? derivedAbs : null;
  } catch {
    return null;
  }
}

function isSourceInActiveFolder(sourcePath: string): boolean {
  for (const { windowId, path: folderRoot } of getActiveFolders()) {
    // `runWithFolderRoot` creates short-lived internal bindings for MCP and
    // cross-folder operations. They are execution context, not user windows.
    if (windowId.startsWith('__folder:')) continue;
    if (filesystemPath.relative(folderRoot, sourcePath) != null) return true;
  }
  return false;
}

const scheduler = new ConversionScheduler({
  laneCapacity: { light: 2, heavy: 1 },
  classifierCapacity: 4,
  ageingMs: 60_000,
  isActive: isSourceInActiveFolder,
});

onSwitch(() => scheduler.prioritiesChanged());
onClose(() => scheduler.prioritiesChanged());

export function cancelConversion(sourcePath: string): boolean {
  return scheduler.cancelScope(filesystemPath.absolute(sourcePath), 'source-change').length > 0;
}

/** Cancel every task owned by one source and wait until native children and
 * scheduler lane ownership have actually been released. File mutations use
 * this barrier before touching the source path; the explicit cancel surface
 * uses `user-request`, with the format owner publishing durable user intent
 * before this snapshot is taken. */
export async function cancelConversionAndWait(
  sourcePath: string,
  reason: ConversionCancellationReason = 'user-request',
): Promise<boolean> {
  const source = filesystemPath.absolute(sourcePath);
  let statusFailure: { error: unknown } | undefined;
  if (reason === 'user-request') {
    if (!scheduler.has(source)) return false;
    // Publish intent before the scheduler can release a queued task and let
    // reconciliation discover the source again. On storage failure, retire
    // the task anyway and leave the pending status write for recovery.
    try { markCancelled(source); } catch (error) { statusFailure = { error }; }
  }
  const cancelled = scheduler.cancelScope(source, reason);
  if (cancelled.length === 0) return false;
  await Promise.allSettled(cancelled.map((item) => item.completion));
  if (statusFailure) throw statusFailure.error;
  return true;
}

export async function cancelAllConversions(timeoutMs = 2500): Promise<string[]> {
  const cancelled = scheduler.cancelAll('shutdown');
  const sourcePaths = cancelled.map((item) => item.key);
  if (cancelled.length === 0) return [];
  await Promise.race([
    Promise.allSettled(cancelled.map((item) => item.completion)),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
  return sourcePaths;
}

/** Destructive folder operations require a real cancellation barrier rather
 * than the bounded shutdown/removal wait above. Returning means no child task
 * still owns a file handle or scheduler lane under the prefix. */
export async function cancelConversionsUnderAndWait(sourcePathPrefix: string, excludedRoots: readonly string[] = []): Promise<string[]> {
  const cancelled = scheduler.cancelUnder(filesystemPath.absolute(sourcePathPrefix), 'file-operation', excludedRoots);
  await Promise.allSettled(cancelled.map((item) => item.completion));
  return cancelled.map((item) => item.key);
}

export function isConversionPending(sourcePath: string): boolean {
  return scheduler.has(filesystemPath.absolute(sourcePath));
}

/** True when derived text must not be served as current: queued/running work
 *  or a durable preparation failure owns the source. */
export function isConversionTextUnavailable(sourcePath: string): boolean {
  const key = filesystemPath.absolute(sourcePath);
  return scheduler.has(key) || isPendingOrFailed(key);
}

export function getConversionSchedulerSnapshot(): ConversionSchedulerSnapshot {
  return scheduler.snapshot();
}

export function getScheduledConversion(sourcePath: string): ScheduledConversion | null {
  return scheduler.get(filesystemPath.absolute(sourcePath));
}

export function promoteConversion(sourcePath: string, urgency: ConversionUrgency): boolean {
  return scheduler.promote(filesystemPath.absolute(sourcePath), urgency);
}

/** Absolute POSIX source spelling used by conversion status and the daemon.
 *  Comparison-only keys are derived by `filesystemPath.identity()`. */
function sourcePathOf(absPath: string): string {
  return filesystemPath.absolute(absPath);
}

function sourceSignature(absPath: string): SourceSignature | null {
  try {
    const st = fs.statSync(absPath);
    return st.isFile()
      ? { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, dev: st.dev }
      : null;
  } catch {
    return null;
  }
}

function sameSourceSignature(a: SourceSignature | null, b: SourceSignature | null): boolean {
  return a != null && b != null && a.size === b.size && a.mtimeMs === b.mtimeMs
    && a.ctimeMs === b.ctimeMs && a.ino === b.ino && a.dev === b.dev;
}

type ConversionOutcome = 'settled' | 'rediscover' | 'prepared';

/** Prepared text above the read ceiling cannot be read or searched, so it
 * fails preparation; `indexableFileSizeError` also rejects empty output. */
function preparedTextSizeError(noteAbs: string): string | null {
  const error = indexableFileSizeError(noteAbs);
  if (!error) return null;
  return error.startsWith('file is too large')
    ? `extracted text is too large to read or search ${error.slice(error.indexOf('('))}`
    : `extracted text could not be read: ${error}`;
}

// One publication at a time keeps index writes bounded however many
// preparations finish together. Each re-checks that its output is current.
let publications: Promise<void> = Promise.resolve();

function publishPrepared(absPath: string, spec: ConversionSpec): void {
  publications = publications.then(async () => {
    try {
      await indexFreshDerived(absPath, spec);
    } catch (err: unknown) {
      log.warn(`${spec.kind}: prepared text could not be published to the search index for ${absPath}:`, err);
    }
  });
}

/** Execute one task after the scheduler grants its lane a slot. */
async function executeConversion(
  absPath: string,
  sourcePath: string,
  spec: ConversionSpec,
  context: ConversionRunContext,
  retryFromVersion?: string,
): Promise<ConversionOutcome> {
  const { signal } = context;
  markInFlight(sourcePath);
  let extractorVersion: string | undefined;
  let retryClaimed = false;
  const startedWith = sourceSignature(absPath);
  const t0 = Date.now();
  log.info(`${spec.kind}: running ${absPath} → ${path.basename(spec.derivedNote(absPath))} …`);
  const cleanupFailedOutput = () => {
    if (retryFromVersion !== undefined && !retryClaimed) return;
    try { (spec.cleanupBeforeConvert ?? spec.cleanupDerived)?.(absPath); } catch (cleanupErr: unknown) {
      log.warn(`${spec.kind}: failed-output cleanup failed for ${absPath}:`, cleanupErr);
    }
  };
  const releaseInterruptedRetry = () => {
    if (retryFromVersion === undefined) clearRecord(sourcePath);
    else if (retryClaimed && extractorVersion) {
      // A known interruption can recover. Keep the earlier failure and let
      // the same upgrade try again. An abrupt exit keeps the durable claim.
      recordExtractorVersion(sourcePath, retryFromVersion, extractorVersion);
    }
  };
  try {
    signal.throwIfAborted();
    // On a full disk every queued file would download or extract onto the same
    // volume and fail the same way, so hold the queue before preparing extractors.
    if (diskFull) diskFull = !roomOnDisk();
    if (diskFull) {
      if (!existsSync(absPath)) clearRecord(sourcePath);
      else markFailed(sourcePath, PREPARATION_DISK_FULL_ERROR);
      return 'settled';
    }
    const unavailableMessage = retryFromVersion === undefined ? unavailableKinds.get(spec.kind) : undefined;
    if (unavailableMessage !== undefined) {
      if (!existsSync(absPath)) clearRecord(sourcePath);
      else markFailed(sourcePath, unavailableMessage);
      return 'settled';
    }
    if (spec.extractor) extractorVersion = await spec.extractor.prepare(signal, context.yieldLane);
    signal.throwIfAborted();
    const current = sourceSignature(absPath);
    if (!current) {
      if (!existsSync(absPath)) clearRecord(sourcePath);
      return 'settled';
    }
    if (!sameSourceSignature(startedWith, current)) {
      clearRecord(sourcePath);
      return 'rediscover';
    }
    if (diskFull) diskFull = !roomOnDisk();
    if (diskFull) {
      markFailed(sourcePath, PREPARATION_DISK_FULL_ERROR, extractorVersion);
      return 'settled';
    }
    const unavailableAfterPrepare = retryFromVersion === undefined ? unavailableKinds.get(spec.kind) : undefined;
    if (unavailableAfterPrepare !== undefined) {
      markFailed(sourcePath, unavailableAfterPrepare, extractorVersion);
      return 'settled';
    }
    if (retryFromVersion !== undefined) {
      // Download or installation can wait outside the lane, then fail,
      // cancel, or be interrupted. Only an actual ready extractor claims
      // the retry, immediately before its native work starts.
      if (!extractorVersion || extractorVersion === retryFromVersion) return 'settled';
      if (!recordExtractorVersion(sourcePath, extractorVersion, retryFromVersion)) return 'settled';
      retryClaimed = true;
    }
    try { (spec.cleanupBeforeConvert ?? spec.cleanupDerived)?.(absPath); } catch (err: unknown) {
      log.warn(`${spec.kind}: preflight cleanup failed for ${absPath}:`, err);
    }
    await spec.convert(
      absPath,
      (progress) => setProgress(sourcePath, progress),
      signal,
      context.yieldLane,
    );
    if (signal.aborted) throw new TransientConversionError(`${spec.kind} cancelled`);
    log.info(`${spec.kind}: done in ${Date.now() - t0}ms (${path.basename(spec.derivedNote(absPath))})`);
    if (!existsSync(absPath)) {
      log.info(`${spec.kind}: source disappeared before completion, cleaning derived output for ${absPath}`);
      try { spec.cleanupDerived?.(absPath); } catch (err: unknown) {
        log.warn(`${spec.kind}: derived cleanup failed for deleted source ${absPath}:`, err);
      }
      clearRecord(sourcePath);
      return 'settled';
    }
    if (!sameSourceSignature(startedWith, sourceSignature(absPath))) {
      log.info(`${spec.kind}: source changed before completion, cleaning stale derived output for ${absPath}`);
      try { spec.cleanupDerived?.(absPath); } catch (cleanupErr: unknown) {
        log.warn(`${spec.kind}: stale derived cleanup failed for changed source ${absPath}:`, cleanupErr);
      }
      clearRecord(sourcePath);
      return 'rediscover';
    }
    // Preparation succeeds when its text is complete and usable. Publication
    // into the search index happens after the task settles (`publishPrepared`),
    // so an unavailable or slow index never delays or fails preparation.
    const noteAbs = spec.derivedNote(absPath);
    const textSizeError = preparedTextSizeError(noteAbs);
    if (textSizeError) {
      cleanupFailedOutput();
      markFailed(sourcePath, textSizeError, extractorVersion);
      return 'settled';
    }
    if (hasNoExtractableText(noteAbs)) {
      cleanupFailedOutput();
      markFailed(sourcePath, 'extracted text is empty, so this file is not searchable', extractorVersion);
      return 'settled';
    }
    if (!derivedIsComplete(spec, absPath, noteAbs)) {
      log.info(`${spec.kind}: derived output became stale before completion, rediscovering ${absPath}`);
      try { spec.cleanupDerived?.(absPath); } catch (cleanupErr: unknown) {
        log.warn(`${spec.kind}: stale derived cleanup failed for ${absPath}:`, cleanupErr);
      }
      clearRecord(sourcePath);
      return 'rediscover';
    }
    markDone(sourcePath);
    return 'prepared';
  } catch (err: unknown) {
    const error = err instanceof Error ? err : new Error(String(err));
    // Deleted, cancelled, changed and transient runs are expected outcomes;
    // only a conversion that leaves the source failed is a warning.
    log.info(`${spec.kind}: stopped for ${absPath}: ${error.message}`);
    // A user can cancel while an earlier abort is already draining. The
    // scheduler's signal keeps its first reason, but the user's intent wins.
    if (signal.aborted && (signal.reason === 'user-request' || stoppedConversion(sourcePath)?.status === 'cancelled')) {
      cleanupFailedOutput();
      return 'settled';
    }
    if (!existsSync(absPath)) {
      try { spec.cleanupDerived?.(absPath); } catch (cleanupErr: unknown) {
        log.warn(`${spec.kind}: derived cleanup failed for deleted source ${absPath}:`, cleanupErr);
      }
      clearRecord(sourcePath);
      return 'settled';
    }
    if (signal.aborted) {
      cleanupFailedOutput();
      const reason = signal.reason as ConversionCancellationReason | undefined;
      if (reason === 'folder-removed' || reason === 'source-change') {
        clearRecord(sourcePath);
        return 'rediscover';
      }
      releaseInterruptedRetry();
      return 'settled';
    }
    if (!sameSourceSignature(startedWith, sourceSignature(absPath))) {
      clearRecord(sourcePath);
      return 'rediscover';
    }
    if (isTransientConversionError(error) || (retryFromVersion !== undefined && !retryClaimed)) {
      cleanupFailedOutput();
      releaseInterruptedRetry();
      return 'settled';
    }
    try { spec.cleanupDerived?.(absPath); } catch (cleanupErr: unknown) {
      log.warn(`${spec.kind}: failed-conversion cleanup failed for ${absPath}:`, cleanupErr);
    }
    const unavailable = isEnvironmentUnavailableError(error);
    if (!unavailable || !unavailableKinds.has(spec.kind)) {
      if (unavailable) unavailableKinds.set(spec.kind, error.message);
      log.warn(`${spec.kind}: failed for ${absPath}:`, error);
    }
    // The raw stderr above stays in diagnostics; the user and Agent get the remedy.
    const full = isDiskFullError(error);
    if (full) diskFull = true;
    markFailed(sourcePath, full ? PREPARATION_DISK_FULL_ERROR : error.message, extractorVersion);
    return 'settled';
  } finally {
    clearConversionProgress(sourcePath);
  }
}

/** Queue a conversion; the scheduler owns lane capacity and priority. */
function runConversion(
  absPath: string,
  sourcePath: string,
  spec: ConversionSpec,
  urgency: ConversionUrgency,
  cost: number,
  retryFromVersion?: string,
): Promise<void> {
  registerDerivedSource(absPath);
  let rediscoverAfterFinish = false;
  let publishAfterFinish = false;
  const scheduled = scheduler.schedule({
    key: sourcePath,
    lane: spec.lane,
    urgency,
    cost,
    classifyCost: spec.classifyCost
      ? (signal) => spec.classifyCost!(absPath, signal)
      : undefined,
    run: async (context) => {
      const outcome = await executeConversion(absPath, sourcePath, spec, context, retryFromVersion);
      rediscoverAfterFinish = outcome === 'rediscover';
      publishAfterFinish = outcome === 'prepared';
    },
    onSettled: () => {
      if (publishAfterFinish) publishPrepared(absPath, spec);
      if (!rediscoverAfterFinish) return;
      // Folder removal and source replacement both retire the old task first.
      // Re-check membership and disk state before safely enqueueing the current
      // source; delete/rename and permanently removed folders stay retired.
      if (!existsSync(absPath) || registeredRootForAbs(sourcePath) == null) return;
      maybeConvert(absPath, spec, { urgency: 'background', cost: spec.cost });
    },
  });
  if (scheduled.created) {
    spec.onScheduled?.(absPath, scheduled.completion, urgency);
    if (retryFromVersion === undefined) {
      try { (spec.cleanupBeforeConvert ?? spec.cleanupDerived)?.(absPath); } catch (err: unknown) {
        log.warn(`${spec.kind}: enqueue cleanup failed for ${absPath}:`, err);
      }
    }
    log.info(`${spec.kind}: queued ${absPath} → ${path.basename(spec.derivedNote(absPath))}`);
  }
  return scheduled.completion;
}

/** Fire-and-forget convert used by the upload / retry routes. Skips
 *  silently if the derived note already exists (re-drop of the same
 *  source). sourcePath derives from the absolute path — no window context. */
export function maybeConvert(
  absPath: string,
  spec: ConversionSpec,
  options: { urgency?: ConversionUrgency; cost?: number } = {},
): Promise<void> | null {
  if (options.urgency === 'interactive') unavailableKinds.delete(spec.kind);
  const sourcePath = sourcePathOf(absPath);
  if (scheduler.has(sourcePath)) {
    return runConversion(
      absPath,
      sourcePath,
      spec,
      options.urgency ?? 'background',
      options.cost ?? spec.cost,
    );
  }
  if (isPendingOrFailed(sourcePath)) return null;
  if (derivedIsFresh(spec, absPath)) {
    log.info(`${spec.kind}: skipped ${absPath} — derived note already present and current`);
    markDone(sourcePath);
    return null;
  }
  if (!existsSync(absPath)) {
    clearRecord(sourcePath);
    return null;
  }
  return runConversion(
    absPath,
    sourcePath,
    spec,
    options.urgency ?? 'background',
    options.cost ?? spec.cost,
  );
}

/** Reindex an already-fresh derived note under its source path. Used when a
 *  PDF/image/DOCX source was converted while semantic indexing was unavailable, then a
 *  later reconcile runs after an API key has been configured. */
export async function indexFreshDerived(
  absPath: string,
  spec: DerivedFreshnessSpec,
): Promise<IndexUpsertResult | null> {
  const sourcePath = sourcePathOf(absPath);
  if (isPendingOrFailed(sourcePath) || scheduler.has(sourcePath)) return null;
  if (!await derivedIsFreshAsync(spec, absPath)) return null;
  const derivedAbs = spec.derivedNote(absPath);
  // Reindexing owns no conversion state. A new run or cancellation can
  // publish status while the indexer is working.
  return await indexDerivedNote?.(absPath, derivedAbs) ?? null;
}

/** Reconcile hook: walk `folderAbs` for convertible sources and queue any
 *  that need converting. The decision is pure disk + memory truth:
 *  fresh derived text exists → nothing to do; conversion running or stopped
 *  → leave it unless a failed managed extractor has changed; otherwise queue.
 *  Idempotent across crashes — no persisted in-flight state to reclaim. */
export async function discoverNewSources(
  folderAbs: string,
  spec: ConversionSpec,
  queueConversion: (absPath: string, retryFromVersion?: string) => void = defaultDiscoveryQueue(spec),
): Promise<void> {
  const extractorVersion = await spec.extractor?.version();
  await walkSources(folderAbs, '', spec.matches, (_rel, abs) => discoverSource(abs, spec, queueConversion, extractorVersion));
}

export interface UnreadableSourceDirectory {
  path: string;
  code: 'EACCES' | 'EPERM';
}

/** Collect candidate files through the same yielding traversal and exclusion
 * policy used by direct format discovery. A caller may opt into partial scans
 * only by handling unreadable child directories and preserving their state. */
export async function collectSourceCandidates(
  folderAbs: string,
  matches: (name: string) => boolean,
  onUnreadableDirectory?: (directory: UnreadableSourceDirectory) => void,
): Promise<string[]> {
  const candidates: string[] = [];
  await walkSources(folderAbs, '', matches, (_rel, abs) => { candidates.push(abs); }, {
    maybeYield: createEventLoopYielder(),
    onUnreadableDirectory,
  });
  return candidates;
}

/** Apply one format's freshness and scheduler checks to paths collected by a
 * shared folder walk. Format dispatch uses this to avoid traversing the same
 * code-heavy tree once for every prepared format. */
export async function discoverCandidateSources(
  candidates: readonly string[],
  spec: ConversionSpec,
  queueConversion: (absPath: string, retryFromVersion?: string) => void = defaultDiscoveryQueue(spec),
): Promise<void> {
  const extractorVersion = await spec.extractor?.version();
  const maybeYield = createEventLoopYielder();
  for (const abs of candidates) {
    const wait = maybeYield();
    if (wait) await wait;
    if (spec.matches(path.basename(abs))) await discoverSource(abs, spec, queueConversion, extractorVersion);
  }
}

function defaultDiscoveryQueue(spec: ConversionSpec): (absPath: string, retryFromVersion?: string) => void {
  return (abs, retryFromVersion) => {
    const sourcePath = sourcePathOf(abs);
    runConversion(abs, sourcePath, spec, 'background', spec.cost, retryFromVersion);
  };
}

async function discoverSource(
  abs: string,
  spec: ConversionSpec,
  queueConversion: (absPath: string, retryFromVersion?: string) => void,
  extractorVersion?: string,
): Promise<void> {
  const sourcePath = sourcePathOf(abs);
  if (scheduler.has(sourcePath)) return;
  if (isPendingOrFailed(sourcePath)) {
    const previous = extractorVersion ? failedExtractorVersion(sourcePath, extractorVersion) : undefined;
    if (previous !== undefined) queueConversion(abs, previous);
    // Freed space needs no Reprocess per file; the next scan resumes them.
    else {
      const stopped = stoppedConversion(sourcePath);
      if (stopped?.status === 'failed' && stopped.lastError === PREPARATION_DISK_FULL_ERROR && roomOnDisk()) {
        queueConversion(abs);
      }
    }
    return;
  }
  if (await derivedIsFreshAsync(spec, abs)) return;
  log.info(`reconcile: queueing untracked ${spec.kind} source ${sourcePath}`);
  queueConversion(abs);
}

/** Folder-relative paths of every queued or running conversion. */
export function getInFlightConversions(folderRoot?: string): string[] {
  const out: string[] = [];
  for (const { key: sourcePath } of scheduler.snapshot().tasks) {
    const folderRel = folderRoot ? filesystemPath.relative(folderRoot, sourcePath) : fromSourcePath(sourcePath);
    if (folderRel != null) out.push(folderRel);
  }
  out.sort();
  return out;
}

interface DiscoveryWalkState {
  maybeYield: () => Promise<void> | undefined;
  onUnreadableDirectory?: (directory: UnreadableSourceDirectory) => void;
  root?: string;
}

async function walkSources(
  dir: string,
  prefix: string,
  matches: (name: string) => boolean,
  fn: (rel: string, full: string) => void | Promise<void>,
  state: DiscoveryWalkState = { maybeYield: createEventLoopYielder() },
): Promise<void> {
  if (!prefix) state.root = dir;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // A child folder moved or deleted mid-scan holds no sources now. The root
    // must still exist, so an unmounted drive cannot pass for an empty folder.
    if (prefix && (code === 'ENOENT' || code === 'ENOTDIR') && state.root
      && await fs.promises.stat(state.root).then((root) => root.isDirectory(), () => false)) return;
    // Root and unexpected failures remain fatal. A partial child inventory
    // is safe only when the caller explicitly protects the unobserved subtree.
    if (!prefix || !state.onUnreadableDirectory || (code !== 'EACCES' && code !== 'EPERM')) throw err;
    state.onUnreadableDirectory({ path: dir, code });
    return;
  }
  for (const e of entries) {
    const wait = state.maybeYield();
    if (wait) await wait;
    if (isCloudPlaceholderName(e.name)) continue;
    // Match the index/sidebar project-directory policy so opening a code
    // checkout never walks dependency caches once per prepared format.
    if (e.name.startsWith('.')) continue;
    if (e.isDirectory() && isIndexExcludedDirName(e.name)) continue;
    if (e.isDirectory() && e.name.endsWith('_files')) continue;
    const full = path.join(dir, e.name);
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) await walkSources(full, rel, matches, fn, state);
    else if (e.isFile() && matches(e.name)) {
      const pending = fn(rel, full);
      if (pending) await pending;
    }
  }
}
