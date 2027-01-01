/**
 * Process-wide folder reconcile state + folder-switch orchestration.
 *
 * Boot reconciles no Folder: a Folder reconciles when a window opens it, and
 * interrupted conversion work resumes on that open. Each reconcile records the
 * Folder's visible searchable source count and any folder-scan warning for
 * `/api/index-status`.
 *
 * Extracted from `server/index.ts` so route modules can import this state
 * without picking up the whole route registration kitchen sink.
 */
import {
  getCurrentFolder,
  isProjectFolderRemovalInProgress,
  onClose,
  onSwitch,
  runWithWindowId,
} from './folder.ts';
import { filesystemPath } from './filesystem-path.ts';
import { clearFolderOnDemandMode } from './folder-scale-mode.ts';
import {
  discoverFolderSources,
  SLOW_RECONCILE_MS,
  unreadableDirectoryFailures,
  type SyncResult,
} from './sync.ts';
import { noteTreeChanged } from './watcher.ts';
import { logger, errorMessage } from './log.ts';

const log = logger('state');

export interface IndexSyncWarning {
  message: string;
  at: string;
}
const indexWarnings = new Map<string, IndexSyncWarning>();
export function getIndexWarning(folder: string): IndexSyncWarning | null {
  return indexWarnings.get(filesystemPath.identity(folder)) ?? null;
}
export function clearIndexWarning(folder: string): void {
  indexWarnings.delete(filesystemPath.identity(folder));
}
function recordIndexWarning(folder: string, message: string): void {
  indexWarnings.set(filesystemPath.identity(folder), { message, at: new Date().toISOString() });
}

/** Visible searchable sources found by each Folder's last complete reconcile. */
const folderSourceCounts = new Map<string, number>();
/** Zero until the Folder's first reconcile completes. Saves and Agent writes
 *  between reconciles are counted at the next one (focus, Agent turn end). */
export function getFolderSourceCount(folder: string): number {
  return folderSourceCounts.get(filesystemPath.identity(folder)) ?? 0;
}

function cancelledResult(): SyncResult {
  return { failed: [], cancelled: true };
}

const folderSyncGeneration = new Map<string, number>();

function currentFolderSyncGeneration(folderRoot: string): number {
  return folderSyncGeneration.get(filesystemPath.identity(folderRoot)) ?? 0;
}

function shouldContinueFolderSync(
  folderRoot: string,
  startedAt: number,
  callerShouldContinue?: () => boolean,
): boolean {
  return currentFolderSyncGeneration(folderRoot) === startedAt && (!callerShouldContinue || callerShouldContinue());
}

export async function deleteFolderRuntimeState(folderRoot: string): Promise<void> {
  const root = filesystemPath.identity(folderRoot);
  indexWarnings.delete(root);
  folderSourceCounts.delete(root);
  clearFolderOnDemandMode(folderRoot);
  // Never reset this to zero while an older reconcile can still observe it:
  // doing so makes a generation-0 task look current again. Retaining the
  // monotonic value is cheap and lets a later re-add start from fresh truth.
  folderSyncGeneration.set(root, currentFolderSyncGeneration(folderRoot) + 1);
}

// Serialise folder-open syncs so rapid folder switches don't race. The
// seq guard short-circuits a stale tail when the user has already moved
// on; the queue chains each switch after the previous one finishes.
const folderSwitchSeq = new Map<string, number>();
const folderSwitchQueues = new Map<string, Promise<void>>();

/** Live bookkeeping behind the watchdog: one record per scheduled sync
 *  segment, self-removing when the segment settles. Lets the watchdog name
 *  what's stuck. */
interface PendingSwitch {
  promise: Promise<void>;
  folderRoot: string;
  reason: string;
  windowId: string;
  scheduledAt: number;
  warned: boolean;
}
const pendingSwitches = new Set<PendingSwitch>();

// Watchdog for the Data Correctness bounded-progress rule: every queue entry
// must settle in bounded time. A hard timeout can't work here — the first scan
// of a large folder on a slow volume can legitimately run for many minutes — so
// we supervise instead of intervene: any entry older than 15min gets one
// loud warning with enough context to find the wedge. Lazily started,
// unref'd so it never keeps the process alive.
const SWITCH_WATCHDOG_AFTER_MS = 15 * 60_000;
let switchWatchdog: NodeJS.Timeout | null = null;
function ensureSwitchWatchdog(): void {
  if (switchWatchdog) return;
  switchWatchdog = setInterval(() => {
    const now = Date.now();
    for (const p of pendingSwitches) {
      if (p.warned || now - p.scheduledAt < SWITCH_WATCHDOG_AFTER_MS) continue;
      p.warned = true;
      log.warn(
        `folder-open queue entry unsettled after ${Math.round((now - p.scheduledAt) / 60_000)}min ` +
          `(${p.reason}, folder=${p.folderRoot}, window=${p.windowId}) — sync may be wedged ` +
          '(Data Correctness & Recovery: bounded progress)',
      );
    }
  }, 60_000);
  switchWatchdog.unref();
}

function syncFailureMessage(result: SyncResult): string {
  const sample = result.failed.slice(0, 3).map((f) => `${f.name}: ${f.error}`).join('; ');
  const suffix = result.failed.length > 3 ? `; plus ${result.failed.length - 3} more` : '';
  return `${result.failed.length} folder(s) could not be read${sample ? ` (${sample}${suffix})` : ''}`;
}

interface FolderSyncQueueEntry {
  started: boolean;
  settled: Promise<void>;
  shared?: { generation: number; result: Promise<SyncResult> };
}

const folderSyncQueues = new Map<string, FolderSyncQueueEntry>();

/** Stop queued/running reconcile before removal begins cleanup. Discovery
 * checks the generation between batches, so a running scan stops at its next
 * batch boundary. */
export async function cancelFolderSyncsAndWait(folderRoot: string): Promise<void> {
  const key = filesystemPath.identity(folderRoot);
  folderSyncGeneration.set(key, currentFolderSyncGeneration(folderRoot) + 1);
  await folderSyncQueues.get(key)?.settled;
}

export function enqueueFolderSyncOperation<T>(queueKey: string, operation: () => Promise<T>): Promise<T> {
  const previous = folderSyncQueues.get(queueKey)?.settled ?? Promise.resolve();
  const result = previous.then(() => {
    entry.started = true;
    return operation();
  }).finally(() => {
    if (folderSyncQueues.get(queueKey) === entry) folderSyncQueues.delete(queueKey);
  });
  const entry: FolderSyncQueueEntry = { started: false, settled: result.then(() => undefined, () => undefined) };
  folderSyncQueues.set(queueKey, entry);
  return result;
}

export async function syncFolderNow(
  folderRoot: string,
  opts: {
    reason?: string;
    shouldContinue?: () => boolean;
    /** This scan must start after the request, so it sees a known change. */
    fresh?: true;
  } = {},
): Promise<SyncResult> {
  const syncFolderRoot = filesystemPath.absolute(folderRoot);
  if (isProjectFolderRemovalInProgress(syncFolderRoot)) return cancelledResult();
  const queueKey = filesystemPath.identity(syncFolderRoot);
  const scheduledGeneration = currentFolderSyncGeneration(syncFolderRoot);
  // Window-bound work has its own cancellation. Fresh requests can join a
  // scan still in the queue, since it will start after the known change.
  const shareable = !opts.shouldContinue;
  const pending = folderSyncQueues.get(queueKey);
  if (shareable && pending?.shared?.generation === scheduledGeneration && (!opts.fresh || !pending.started)) {
    return pending.shared.result;
  }
  const queuedAt = performance.now();
  const result = enqueueFolderSyncOperation(
    queueKey,
    () => runFolderSyncOperation(syncFolderRoot, opts, undefined, scheduledGeneration, queuedAt),
  );
  if (shareable) folderSyncQueues.get(queueKey)!.shared = { generation: scheduledGeneration, result };
  return result;
}

export async function runFolderSyncOperation(
  folderRoot: string,
  opts: { reason?: string; shouldContinue?: () => boolean },
  discover: typeof discoverFolderSources = discoverFolderSources,
  scheduledGeneration = currentFolderSyncGeneration(folderRoot),
  queuedAt = performance.now(),
): Promise<SyncResult> {
  const shouldContinue = () => shouldContinueFolderSync(folderRoot, scheduledGeneration, opts.shouldContinue);
  const startedAt = performance.now();
  let phases: { inventory_ms: number; cleanup_ms: number; preparation_discovery_ms: number; sources: number } | undefined;
  try {
    if (!shouldContinue()) return cancelledResult();
    const inventory = await discover(folderRoot, { shouldContinue, ...(opts.reason ? { reason: opts.reason } : {}) });
    phases = {
      sources: inventory.sources.length,
      inventory_ms: Math.round(inventory.inventoryMs),
      cleanup_ms: Math.round(inventory.cleanupMs),
      preparation_discovery_ms: Math.round(inventory.discoveryMs),
    };
    if (inventory.cancelled || !shouldContinue()) return cancelledResult();
    const result: SyncResult = { failed: await unreadableDirectoryFailures(folderRoot, inventory.unreadableDirectories) };
    if (!shouldContinue()) return cancelledResult();
    const key = filesystemPath.identity(folderRoot);
    const previousCount = folderSourceCounts.get(key);
    if (!inventory.onDemand) {
      folderSourceCounts.set(key, inventory.sources.length);
      if ((previousCount !== undefined && previousCount !== inventory.sources.length) || result.failed.length) {
        noteTreeChanged();
      }
    } else if (result.failed.length) {
      noteTreeChanged();
    }
    if (result.failed.length) {
      recordIndexWarning(folderRoot, syncFailureMessage(result));
    } else {
      clearIndexWarning(folderRoot);
    }
    return result;
  } catch (err: unknown) {
    // Folder removal invalidates the generation; surface normal cancellation
    // instead of a stale warning/toast.
    if (!shouldContinue()) return cancelledResult();
    recordIndexWarning(folderRoot, errorMessage(err));
    throw err;
  } finally {
    const totalMs = performance.now() - queuedAt;
    if (totalMs >= SLOW_RECONCILE_MS) {
      log.info('slow reconcile duration', {
        total_ms: Math.round(totalMs),
        queue_ms: Math.round(startedAt - queuedAt),
        ...phases,
      });
    }
  }
}

function scheduleFolderSync(folderRoot: string, reason: string, windowId = 'default'): void {
  const seq = (folderSwitchSeq.get(windowId) ?? 0) + 1;
  folderSwitchSeq.set(windowId, seq);
  const prev = folderSwitchQueues.get(windowId) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      await runWithWindowId(windowId, async () => {
        const current = getCurrentFolder();
        if (!current || !filesystemPath.equal(current, folderRoot)) return;
        try {
          // One authoritative reconcile tier: enumerate admitted sources,
          // retire prepared output of removed ones and queue preparation of
          // new or changed ones.
          await syncFolderNow(folderRoot, {
            reason,
            shouldContinue: () => {
              const active = getCurrentFolder();
              return !!active
                && filesystemPath.equal(active, folderRoot)
                && seq === folderSwitchSeq.get(windowId);
            },
          });
        } catch (err: unknown) {
          log.warn(`${reason}: sync failed for ${folderRoot}:`, err);
        }
      });
    });
  folderSwitchQueues.set(windowId, next);
  const entry: PendingSwitch = {
    promise: next, folderRoot, reason, windowId, scheduledAt: Date.now(), warned: false,
  };
  pendingSwitches.add(entry);
  ensureSwitchWatchdog();
  void next.catch(() => undefined).finally(() => pendingSwitches.delete(entry));
}

// Fire a queued sync on every folder switch. Registered at module load time
// so any importer (index.ts, tests) gets the wiring for free.
onSwitch((newRoot, windowId) => {
  scheduleFolderSync(newRoot, 'folder switch', windowId);
});

onClose((_oldRoot, windowId) => {
  folderSwitchSeq.set(windowId, (folderSwitchSeq.get(windowId) ?? 0) + 1);
  folderSwitchQueues.delete(windowId);
});
