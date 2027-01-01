/**
 * Folder reconcile for one explicit project folder. It is Node-owned:
 * enumerate admissible visible sources, retire prepared output of sources
 * that are gone, and queue preparation of new or changed PDF/image/DOCX
 * sources. Keyword search reads direct text from disk, so nothing else needs
 * to be told about a changed file.
 *
 * Prepared output beneath an unreadable directory is retained until a
 * complete scan can establish absence.
 *
 * Candidates are walked in bounded batches that yield the shared event loop,
 * and per-file checks are asynchronous, so one large Folder cannot stall the
 * HTTP routes serving the window that opened it.
 */
import fs from 'node:fs';
import { discoverConvertibleSources, isAutoConvertibleSource } from './conversion-dispatch.ts';
import { cancelConversion, enforceDerivedBudgetNow } from './conversion.ts';
import {
  collectSourceCandidates,
  createSourceWalkStats,
  type SourceWalkBudget,
  type SourceWalkStats,
  type UnreadableSourceDirectory,
} from './source-walk.ts';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import { isFolderOnDemandMode, markFolderOnDemandMode } from './folder-scale-mode.ts';
import { logger } from './log.ts';
import { createEventLoopYielder, isRetrievalEligiblePath } from './indexable.ts';
import { isSearchableCandidateName, supportsDerivedNote } from './format.ts';
import { clearRecord } from './conversion-status.ts';
import {
  deleteDerivedForSource,
  derivedDiskFreeBytes,
  knownDerivedSourcesUnderFolder,
  measureDerivedStoreBytes,
} from './derived-store.ts';
import { filesystemPath } from './filesystem-path.ts';
import { registeredFolderRootsAsync } from './folder.ts';
import {
  markFolderSyncFinished,
  markFolderSyncStarted,
} from './preparation-diagnostics.ts';
import { telemetry } from './telemetry.ts';
import type { TelemetryEvent } from '../shared/protocols/http/telemetry.ts';
import type { SyncResult } from '../shared/sync.ts';

export type { SyncResult } from '../shared/sync.ts';

const log = logger('sync');
export const SLOW_RECONCILE_MS = 1_000;

async function folderRelOfAsync(root: string, abs: string): Promise<string | null> {
  const rel = await filesystemPath.relativeAsync(root, abs);
  return rel === '' ? null : rel;
}

export interface SyncOptions {
  /** Cooperative cancellation between batches. */
  shouldContinue?: () => boolean;
  /** Reason/trigger for telemetry classification. */
  reason?: string;
  /** Optional override for the bounded sync walk budget (for tests or forced scans). */
  budget?: SourceWalkBudget | null;
}

type InventoryTrigger = Extract<TelemetryEvent, { event: 'project_folder_inventory' }>['trigger'];

function classifyInventoryTrigger(reason?: string): InventoryTrigger {
  if (!reason) return 'focus_sync';
  if (/folder switch|folder open|open/i.test(reason)) return 'folder_open';
  if (/manual/i.test(reason)) return 'manual_sync';
  if (/continue/i.test(reason)) return 'auto_continue';
  if (/rename/i.test(reason)) return 'rename_rediscover';
  return 'focus_sync';
}

function shouldStop(opts: SyncOptions | undefined): boolean {
  return opts?.shouldContinue ? !opts.shouldContinue() : false;
}

/** Product-owned admission walk over the user's Folder. Shares format and
 *  project-boundary admission with keyword search while keeping automatic
 *  preparation restricted to `isAutoConvertibleSource`. */
async function collectCurrentSources(
  root: string,
  budget?: SourceWalkBudget,
): Promise<{
  sources: string[];
  unreadableDirectories: UnreadableSourceDirectory[];
  nestedRoots: string[];
  stats: SourceWalkStats;
}> {
  const owner = filesystemPath.absolute(root);
  const nestedRoots = (await registeredFolderRootsAsync()).filter(
    (candidate) => !filesystemPath.equal(candidate, owner) && filesystemPath.contains(owner, candidate),
  );
  const unreadableDirectories: UnreadableSourceDirectory[] = [];
  const stats = createSourceWalkStats();
  const candidates = await collectSourceCandidates(
    root,
    isSearchableCandidateName,
    (directory) => {
      if (nestedRoots.some((nested) => filesystemPath.contains(nested, directory.path))) return;
      unreadableDirectories.push(directory);
    },
    undefined,
    stats,
    budget,
  );
  if (stats.budgetExceeded) {
    return { sources: [], unreadableDirectories, nestedRoots, stats };
  }
  const sources: string[] = [];
  const maybeYield = createEventLoopYielder();
  for (const sourcePath of candidates) {
    const wait = maybeYield();
    if (wait) await wait;
    if (nestedRoots.some((nested) => filesystemPath.contains(nested, sourcePath))) continue;
    const rel = await folderRelOfAsync(root, sourcePath);
    if (rel != null && isRetrievalEligiblePath(rel)) sources.push(sourcePath);
  }
  sources.sort((left, right) => left.localeCompare(right));
  return { sources, unreadableDirectories, nestedRoots, stats };
}

function cleanupRemovedSource(sourcePath: string): void {
  if (!supportsDerivedNote(sourcePath)) return;
  try { cancelConversion(sourcePath); } catch { /* best effort */ }
  try { clearRecord(sourcePath); } catch { /* best effort */ }
  // Preserve the content-addressed blob during reconcile so an external rename
  // or folder move in Finder/Explorer restores extracted text without re-OCR.
  try { deleteDerivedForSource(sourcePath, { purgeUnreferencedBlob: false }); } catch (err: unknown) {
    log.warn(`removed-source cleanup failed for ${sourcePath}:`, err);
  }
}

async function cleanupMissingConvertedSources(
  root: string,
  isUnobserved: (sourcePath: string) => boolean,
  opts: SyncOptions,
): Promise<boolean> {
  const maybeYield = createEventLoopYielder();
  for (const sourcePath of knownDerivedSourcesUnderFolder(root)) {
    const wait = maybeYield();
    if (wait) await wait;
    if (shouldStop(opts)) return false;
    if (isUnobserved(sourcePath)) continue;
    const folderRel = await folderRelOfAsync(root, sourcePath);
    if (folderRel != null && isRetrievalEligiblePath(folderRel)) {
      const missing = await fs.promises.stat(sourcePath).then(
        () => false,
        (err: unknown) => {
          const code = (err as NodeJS.ErrnoException)?.code;
          return code === 'ENOENT' || code === 'ENOTDIR';
        },
      );
      if (!missing) continue;
    }
    cleanupRemovedSource(sourcePath);
  }
  return true;
}

/** One Folder's admitted sources, as found by the last reconcile. */
export interface FolderSourceInventory {
  sources: string[];
  unreadableDirectories: UnreadableSourceDirectory[];
  cancelled: boolean;
  onDemand?: true;
  inventoryMs: number;
  cleanupMs: number;
  discoveryMs: number;
}

const DEFAULT_SYNC_BUDGET: SourceWalkBudget = {
  maxEntries: RUNTIME_BUDGETS.indexing.syncMaxEntries,
  maxElapsedMs: RUNTIME_BUDGETS.indexing.syncMaxElapsedMs,
};

/** Enumerate admitted sources, retire prepared output of removed sources and
 * queue preparation of new or changed ones. */
export async function discoverFolderSources(
  root: string,
  opts: SyncOptions = {},
): Promise<FolderSourceInventory> {
  const startedAt = performance.now();
  const absRoot = filesystemPath.absolute(root);
  markFolderSyncStarted(absRoot);
  try {
    const trigger = classifyInventoryTrigger(opts.reason);
    if (opts.budget !== null && isFolderOnDemandMode(absRoot)) {
      const inventoryAt = performance.now();
      if (!await cleanupMissingConvertedSources(absRoot, () => false, opts) || shouldStop(opts)) {
        return {
          sources: [],
          unreadableDirectories: [],
          cancelled: true,
          onDemand: true,
          inventoryMs: inventoryAt - startedAt,
          cleanupMs: performance.now() - inventoryAt,
          discoveryMs: 0,
        };
      }
      const cleanupAt = performance.now();
      const budgetResult = enforceDerivedBudgetNow();
      const result: FolderSourceInventory = {
        sources: [],
        unreadableDirectories: [],
        cancelled: false,
        onDemand: true,
        inventoryMs: inventoryAt - startedAt,
        cleanupMs: cleanupAt - inventoryAt,
        discoveryMs: performance.now() - cleanupAt,
      };
      if (trigger === 'folder_open') {
        log.info('folder sync skipped (on-demand mode)', {
          folder: absRoot,
          cleanup_ms: Math.max(0, Math.round(result.cleanupMs)),
        });
        const emptyStats = createSourceWalkStats();
        const derivedSizes = measureDerivedStoreBytes(absRoot);
        const freeBytes = derivedDiskFreeBytes();
        telemetry.capture({
          event: 'project_folder_inventory',
          trigger,
          folder_path: absRoot,
          total_visible_files: emptyStats.totalVisibleFiles,
          searchable_files: 0,
          by_format: emptyStats.byFormat,
          excluded_dirs_skipped: 0,
          special_skipped: { symlink: 0, cloud_placeholder: 0, unreadable_dir: 0 },
          convertible_total: 0,
          ready_count: 0,
          queued_now: 0,
          already_in_flight: 0,
          failed_count: 0,
          cancelled_count: 0,
          skipped_eager_cap: 0,
          skipped_budget_cap: 0,
          active_evicted_count: budgetResult.evictedActiveSources,
          inactive_evicted_count: budgetResult.evictedInactiveSources,
          inventory_ms: Math.max(0, Math.round(result.inventoryMs)),
          cleanup_ms: Math.max(0, Math.round(result.cleanupMs)),
          discovery_ms: Math.max(0, Math.round(result.discoveryMs)),
          total_ms: Math.max(0, Math.round(performance.now() - startedAt)),
          folder_derived_bytes: derivedSizes.folderBytes,
          total_derived_bytes: derivedSizes.totalBytes,
          ...(freeBytes !== undefined ? { derived_disk_free_bytes: freeBytes } : {}),
          on_demand: true,
        });
      }
      return result;
    }
    const effectiveBudget = opts.budget === null ? undefined : (opts.budget ?? DEFAULT_SYNC_BUDGET);
    const { sources, unreadableDirectories, nestedRoots, stats } = await collectCurrentSources(absRoot, effectiveBudget);
    const isUnobserved = (sourcePath: string) => unreadableDirectories.some(
      (directory) => filesystemPath.contains(directory.path, sourcePath),
    ) || nestedRoots.some((nested) => filesystemPath.contains(nested, sourcePath));
    const inventoryAt = performance.now();
    const inventory = (cancelled: boolean, cleanupAt = performance.now(), onDemand?: true): FolderSourceInventory => ({
      sources,
      unreadableDirectories,
      cancelled,
      ...(onDemand ? { onDemand } : {}),
      inventoryMs: inventoryAt - startedAt,
      cleanupMs: cleanupAt - inventoryAt,
      discoveryMs: performance.now() - cleanupAt,
    });
    if (!await cleanupMissingConvertedSources(absRoot, isUnobserved, opts) || shouldStop(opts)) {
      return inventory(true);
    }
    const cleanupAt = performance.now();
    const budgetResult = enforceDerivedBudgetNow();
    if (stats.budgetExceeded) {
      markFolderOnDemandMode(absRoot);
      log.info('folder exceeded sync walk budget; switched to on-demand preparation', {
        folder: absRoot,
        inventory_ms: Math.round(inventoryAt - startedAt),
      });
      const result = inventory(false, cleanupAt, true);
      const derivedSizes = measureDerivedStoreBytes(absRoot);
      const freeBytes = derivedDiskFreeBytes();
      telemetry.capture({
        event: 'project_folder_inventory',
        trigger,
        folder_path: absRoot,
        total_visible_files: stats.totalVisibleFiles,
        searchable_files: 0,
        by_format: stats.byFormat,
        excluded_dirs_skipped: stats.excludedDirsSkipped,
        ...(stats.sampleExcludedDirs.length > 0 ? { sample_excluded_dirs: stats.sampleExcludedDirs } : {}),
        special_skipped: {
          symlink: stats.symlinkSkipped,
          cloud_placeholder: stats.cloudPlaceholderSkipped,
          unreadable_dir: unreadableDirectories.length,
        },
        convertible_total: 0,
        ready_count: 0,
        queued_now: 0,
        already_in_flight: 0,
        failed_count: 0,
        cancelled_count: 0,
        skipped_eager_cap: 0,
        skipped_budget_cap: 0,
        active_evicted_count: budgetResult.evictedActiveSources,
        inactive_evicted_count: budgetResult.evictedInactiveSources,
        inventory_ms: Math.max(0, Math.round(result.inventoryMs)),
        cleanup_ms: Math.max(0, Math.round(result.cleanupMs)),
        discovery_ms: Math.max(0, Math.round(result.discoveryMs)),
        total_ms: Math.max(0, Math.round(performance.now() - startedAt)),
        folder_derived_bytes: derivedSizes.folderBytes,
        total_derived_bytes: derivedSizes.totalBytes,
        ...(freeBytes !== undefined ? { derived_disk_free_bytes: freeBytes } : {}),
        on_demand: true,
      });
      return result;
    }
    const discovery = await discoverConvertibleSources(
      absRoot,
      sources.filter((sourcePath) => isAutoConvertibleSource(sourcePath)),
      { trigger: trigger === 'folder_open' ? 'folder_open' : trigger === 'auto_continue' ? 'auto_continue' : 'sync' },
    );
    const result = inventory(false, cleanupAt);
    const shouldReport = trigger === 'folder_open'
      || discovery.queuedNow > 0
      || discovery.skippedEagerCap > 0
      || discovery.skippedBudgetCap > 0
      || budgetResult.evictedActiveSources > 0
      || discovery.failedCount > 0;
    if (shouldReport) {
      const derivedSizes = measureDerivedStoreBytes(absRoot);
      const freeBytes = derivedDiskFreeBytes();
      telemetry.capture({
        event: 'project_folder_inventory',
        trigger,
        folder_path: absRoot,
        ...(discovery.waveId ? { wave_id: discovery.waveId } : {}),
        total_visible_files: stats.totalVisibleFiles,
        searchable_files: sources.length,
        by_format: stats.byFormat,
        excluded_dirs_skipped: stats.excludedDirsSkipped,
        ...(stats.sampleExcludedDirs.length > 0 ? { sample_excluded_dirs: stats.sampleExcludedDirs } : {}),
        special_skipped: {
          symlink: stats.symlinkSkipped,
          cloud_placeholder: stats.cloudPlaceholderSkipped,
          unreadable_dir: unreadableDirectories.length,
        },
        convertible_total: discovery.convertibleTotal,
        ready_count: discovery.readyCount,
        queued_now: discovery.queuedNow,
        already_in_flight: discovery.alreadyInFlight,
        failed_count: discovery.failedCount,
        cancelled_count: discovery.cancelledCount,
        skipped_eager_cap: discovery.skippedEagerCap,
        skipped_budget_cap: discovery.skippedBudgetCap,
        active_evicted_count: budgetResult.evictedActiveSources,
        inactive_evicted_count: budgetResult.evictedInactiveSources,
        inventory_ms: Math.max(0, Math.round(result.inventoryMs)),
        cleanup_ms: Math.max(0, Math.round(result.cleanupMs)),
        discovery_ms: Math.max(0, Math.round(result.discoveryMs)),
        total_ms: Math.max(0, Math.round(performance.now() - startedAt)),
        folder_derived_bytes: derivedSizes.folderBytes,
        total_derived_bytes: derivedSizes.totalBytes,
        ...(freeBytes !== undefined ? { derived_disk_free_bytes: freeBytes } : {}),
      });
    }
    return result;
  } finally {
    markFolderSyncFinished(absRoot);
  }
}

/** The reconcile result for an unreadable-directory scan: folder-relative
 * names, so the warning names what the user can see. */
export async function unreadableDirectoryFailures(
  root: string,
  directories: readonly UnreadableSourceDirectory[],
): Promise<SyncResult['failed']> {
  const out: SyncResult['failed'] = [];
  for (const directory of directories) {
    const error = `Directory could not be read (${directory.code}); skipped this folder and kept its prepared text.`;
    log.warn(`${directory.path}: ${error}`);
    out.push({ name: (await folderRelOfAsync(root, directory.path)) ?? directory.path, error });
  }
  return out;
}
