/**
 * Folder reconcile for one explicit project folder, in two parts.
 * `discoverFolderSources` is Node-owned and runs first: it never contacts MFS,
 * so new files are prepared while the index is unavailable. `syncIndex` then
 * projects the same inventory into MFS.
 *
 * StashBase enumerates admissible visible sources and prepares their complete
 * text projections. MFS owns projection hashing, unchanged detection,
 * document status, chunking, embedding, and publication. Every direct text
 * projection is offered idempotently; MFS returns `unchanged` without
 * embedding it again. Documents absent from the current source set are
 * removed by DocumentId, except beneath unreadable directories whose previous
 * state must be retained until a complete scan can establish absence.
 *
 * Sources are offered in bounded batches that yield the shared event loop,
 * and per-file reads are asynchronous, so one large Folder cannot stall the
 * HTTP routes serving the window that opened it.
 */
import fs from 'node:fs';
import { isMfsDaemonRetiringError } from './mfs-daemon.ts';
import {
  discoverConvertibleSources,
  indexFreshConvertibleSource,
} from './conversion-dispatch.ts';
import { cancelConversion, collectSourceCandidates, type UnreadableSourceDirectory } from './conversion.ts';
import type { Indexer, IndexUpsertResult } from './indexer.ts';
import { logger, errorMessage } from './log.ts';
import {
  createEventLoopYielder,
  indexableFileSizeErrorAsync,
  isRetrievalEligiblePath,
  RECONCILE_BATCH_SIZE,
  shouldIndexFilePath,
} from './indexable.ts';
import { detectFormat, isConvertibleSource } from './format.ts';
import { clearRecord } from './conversion-status.ts';
import { deleteDerivedForSource, knownDerivedSourcesUnderFolder } from './derived-store.ts';
import { filesystemPath } from './filesystem-path.ts';
import type { SyncResult } from '../shared/sync.ts';
import { decodeDirectTextBytes } from './text-decoding.ts';

export type { SyncResult } from '../shared/sync.ts';

const log = logger('sync');
export const SLOW_RECONCILE_MS = 1_000;

async function folderRelOfAsync(root: string, abs: string): Promise<string | null> {
  const rel = await filesystemPath.relativeAsync(root, abs);
  return rel === '' ? null : rel;
}

async function readTextAt(root: string, abs: string): Promise<string | null> {
  const rel = await folderRelOfAsync(root, abs);
  if (rel == null) return null;
  try { return decodeDirectTextBytes(rel, await fs.promises.readFile(abs)); } catch { return null; }
}

export interface SyncOptions {
  /** Cooperative cancellation between MFS operations. */
  shouldContinue?: () => boolean;
}

function emptyResult(cancelled = false): SyncResult {
  return {
    added: [],
    modified: [],
    removed: [],
    failed: [],
    ...(cancelled ? { cancelled: true } : {}),
  };
}

function shouldStop(opts: SyncOptions | undefined): boolean {
  return opts?.shouldContinue ? !opts.shouldContinue() : false;
}

async function toFolderRelList(root: string, paths: string[]): Promise<string[]> {
  const out: string[] = [];
  const maybeYield = createEventLoopYielder();
  for (const candidate of paths) {
    const wait = maybeYield();
    if (wait) await wait;
    out.push((await folderRelOfAsync(root, candidate)) ?? candidate);
  }
  return out;
}

async function toFolderRelFailures(
  root: string,
  failed: Array<{ name: string; error: string }>,
): Promise<Array<{ name: string; error: string }>> {
  const out: Array<{ name: string; error: string }> = [];
  const maybeYield = createEventLoopYielder();
  for (const failure of failed) {
    const wait = maybeYield();
    if (wait) await wait;
    out.push({
      ...failure,
      name: (await folderRelOfAsync(root, failure.name)) ?? failure.name,
    });
  }
  return out;
}

/** Product-owned admission walk. MFS receives only the resulting complete
 * projections, so it never traverses the user's Folder in this integration. */
async function collectCurrentSources(root: string): Promise<{
  sources: string[];
  unreadableDirectories: UnreadableSourceDirectory[];
}> {
  const unreadableDirectories: UnreadableSourceDirectory[] = [];
  const candidates = await collectSourceCandidates(
    root,
    (name) => detectFormat(name) !== null || isConvertibleSource(name),
    (directory) => unreadableDirectories.push(directory),
  );
  const sources: string[] = [];
  const maybeYield = createEventLoopYielder();
  for (const sourcePath of candidates) {
    const wait = maybeYield();
    if (wait) await wait;
    const rel = await folderRelOfAsync(root, sourcePath);
    if (rel != null && isRetrievalEligiblePath(rel)) sources.push(sourcePath);
  }
  sources.sort((left, right) => left.localeCompare(right));
  return { sources, unreadableDirectories };
}

function cleanupRemovedSource(sourcePath: string): void {
  if (!isConvertibleSource(sourcePath)) return;
  try { cancelConversion(sourcePath); } catch { /* best effort */ }
  try { clearRecord(sourcePath); } catch { /* best effort */ }
  try { deleteDerivedForSource(sourcePath); } catch (err: unknown) {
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
      const exists = await fs.promises.access(sourcePath).then(() => true, () => false);
      if (exists) continue;
    }
    cleanupRemovedSource(sourcePath);
  }
  return true;
}

async function sourceIdentitiesAsync(paths: readonly string[]): Promise<Set<string>> {
  const identities = new Set<string>();
  const maybeYield = createEventLoopYielder();
  for (const sourcePath of paths) {
    const wait = maybeYield();
    if (wait) await wait;
    identities.add(await filesystemPath.identityAsync(sourcePath));
  }
  return identities;
}

async function removeAbsentDocuments(
  indexer: Indexer,
  currentSources: ReadonlySet<string>,
  indexedDocuments: readonly string[],
  isUnobserved: (sourcePath: string) => boolean,
  removed: string[],
  failed: Array<{ name: string; error: string }>,
  opts: SyncOptions,
): Promise<boolean> {
  const maybeYield = createEventLoopYielder(RECONCILE_BATCH_SIZE);
  for (const sourcePath of indexedDocuments) {
    if (currentSources.has(await filesystemPath.identityAsync(sourcePath)) || isUnobserved(sourcePath)) continue;
    const wait = maybeYield();
    if (wait) await wait;
    if (shouldStop(opts)) return false;
    try {
      cleanupRemovedSource(sourcePath);
      await indexer.deleteFile(sourcePath);
      removed.push(sourcePath);
    } catch (err: unknown) {
      if (isMfsDaemonRetiringError(err)) throw err;
      failed.push({ name: sourcePath, error: `stale projection cleanup failed: ${errorMessage(err)}` });
    }
  }
  return true;
}

function recordMutation(
  sourcePath: string,
  sourceIdentity: string,
  result: IndexUpsertResult,
  existing: ReadonlySet<string>,
  added: string[],
  modified: string[],
  removed: string[],
): void {
  if (result.outcome === 'added') added.push(sourcePath);
  else if (result.outcome === 'updated') modified.push(sourcePath);
  else if (result.outcome === 'removed' && existing.has(sourceIdentity)) {
    removed.push(sourcePath);
  }
}

async function indexDirectSource(
  indexer: Indexer,
  root: string,
  sourcePath: string,
  failed: Array<{ name: string; error: string }>,
): Promise<IndexUpsertResult> {
  const folderRel = await folderRelOfAsync(root, sourcePath);
  if (folderRel == null || !shouldIndexFilePath(folderRel)) {
    await indexer.deleteFile(sourcePath);
    return { outcome: 'removed' };
  }
  const tooLarge = await indexableFileSizeErrorAsync(sourcePath);
  if (tooLarge) {
    await indexer.deleteFile(sourcePath);
    failed.push({ name: sourcePath, error: tooLarge });
    return { outcome: 'removed' };
  }
  const content = await readTextAt(root, sourcePath);
  if (content == null) {
    await indexer.deleteFile(sourcePath);
    failed.push({ name: sourcePath, error: 'source text could not be decoded safely' });
    return { outcome: 'removed' };
  }
  try {
    return await indexer.upsertFile(sourcePath, content, { waitForIndex: false });
  } catch (err: unknown) {
    if (isMfsDaemonRetiringError(err)) throw err;
    const message = errorMessage(err);
    failed.push({ name: sourcePath, error: message });
    log.warn(`failed ${sourcePath}:`, err);
    return { outcome: 'unchanged' };
  }
}

/** The Node-owned half of a reconcile: one Folder's admitted sources. */
export interface FolderSourceInventory {
  sources: string[];
  unreadableDirectories: UnreadableSourceDirectory[];
  cancelled: boolean;
  inventoryMs: number;
  cleanupMs: number;
  discoveryMs: number;
}

/** Enumerate admitted sources, retire prepared output of removed sources and
 * queue preparation of new or changed ones. It never contacts MFS, so files
 * are discovered and prepared while the index is unavailable. */
export async function discoverFolderSources(
  root: string,
  opts: SyncOptions = {},
): Promise<FolderSourceInventory> {
  const startedAt = performance.now();
  const { sources, unreadableDirectories } = await collectCurrentSources(root);
  const isUnobserved = (sourcePath: string) => unreadableDirectories.some(
    (directory) => filesystemPath.contains(directory.path, sourcePath),
  );
  const inventoryAt = performance.now();
  const inventory = (cancelled: boolean, cleanupAt = performance.now()): FolderSourceInventory => ({
    sources,
    unreadableDirectories,
    cancelled,
    inventoryMs: inventoryAt - startedAt,
    cleanupMs: cleanupAt - inventoryAt,
    discoveryMs: performance.now() - cleanupAt,
  });
  if (!await cleanupMissingConvertedSources(root, isUnobserved, opts) || shouldStop(opts)) {
    return inventory(true);
  }
  const cleanupAt = performance.now();
  await discoverConvertibleSources(root, sources.filter((sourcePath) => isConvertibleSource(sourcePath)));
  return inventory(false, cleanupAt);
}

/** Reconcile current StashBase projections into one Folder's Internal MFS
 * namespace. MFS decides added/updated/unchanged from projection content.
 * Pass the inventory when discovery already ran before the index was bound. */
export async function syncIndex(
  indexer: Indexer,
  root: string,
  opts: SyncOptions = {},
  discovered?: FolderSourceInventory,
): Promise<SyncResult> {
  if (shouldStop(opts)) return emptyResult(true);

  const inventory = discovered ?? await discoverFolderSources(root, opts);
  const startedAt = performance.now();
  const { sources, unreadableDirectories } = inventory;
  const isUnobserved = (sourcePath: string) => unreadableDirectories.some(
    (directory) => filesystemPath.contains(directory.path, sourcePath),
  );
  const failed: Array<{ name: string; error: string }> = unreadableDirectories.map((directory) => ({
    name: directory.path,
    error: `Directory could not be read (${directory.code}); skipped this folder and kept its existing index.`,
  }));
  for (const failure of failed) log.warn(`${failure.name}: ${failure.error}`);
  if (inventory.cancelled) {
    return {
      ...emptyResult(true),
      failed: await toFolderRelFailures(root, failed),
    };
  }
  const current = await sourceIdentitiesAsync(sources);
  const identifiedAt = performance.now();
  const indexedDocuments = await indexer.listDocuments(root);
  const existing = await sourceIdentitiesAsync(indexedDocuments);
  const listedAt = performance.now();
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];

  if (!await removeAbsentDocuments(indexer, current, indexedDocuments, isUnobserved, removed, failed, opts)) {
    return {
      ...emptyResult(true),
      removed: await toFolderRelList(root, removed),
      failed: await toFolderRelFailures(root, failed),
    };
  }
  const removedAt = performance.now();

  const maybeYield = createEventLoopYielder(RECONCILE_BATCH_SIZE);
  for (const sourcePath of sources) {
    const wait = maybeYield();
    if (wait) await wait;
    if (shouldStop(opts)) {
      return {
        added: await toFolderRelList(root, added),
        modified: await toFolderRelList(root, modified),
        removed: await toFolderRelList(root, removed),
        failed: await toFolderRelFailures(root, failed),
        cancelled: true,
      };
    }
    const sourceIdentity = await filesystemPath.identityAsync(sourcePath);
    if (isConvertibleSource(sourcePath)) {
      try {
        const result = await indexFreshConvertibleSource(sourcePath);
        if (result) {
          recordMutation(sourcePath, sourceIdentity, result, existing, added, modified, removed);
        } else if (existing.has(sourceIdentity)) {
          await indexer.deleteFile(sourcePath);
          removed.push(sourcePath);
        }
      } catch (err: unknown) {
        if (isMfsDaemonRetiringError(err)) throw err;
        failed.push({ name: sourcePath, error: errorMessage(err) });
      }
      continue;
    }
    const result = await indexDirectSource(indexer, root, sourcePath, failed);
    recordMutation(sourcePath, sourceIdentity, result, existing, added, modified, removed);
  }

  const finishedAt = performance.now();
  const totalMs = inventory.inventoryMs + inventory.cleanupMs + inventory.discoveryMs + finishedAt - startedAt;
  if (totalMs >= SLOW_RECONCILE_MS) {
    log.info('slow reconcile phases', {
      sources: sources.length,
      total_ms: Math.round(totalMs),
      inventory_ms: Math.round(inventory.inventoryMs + identifiedAt - startedAt),
      index_list_ms: Math.round(listedAt - identifiedAt),
      cleanup_ms: Math.round(inventory.cleanupMs + (removedAt - listedAt)),
      preparation_discovery_ms: Math.round(inventory.discoveryMs),
      projection_ms: Math.round(finishedAt - removedAt),
    });
  }
  log.info(
    `done. offered=${sources.length} `
      + `added=${added.length} modified=${modified.length} `
      + `removed=${removed.length} failed=${failed.length}`,
  );
  return {
    added: await toFolderRelList(root, added),
    modified: await toFolderRelList(root, modified),
    removed: await toFolderRelList(root, removed),
    failed: await toFolderRelFailures(root, failed),
  };
}
