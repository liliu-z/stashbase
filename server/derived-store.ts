/**
 * App-data home for convertible-source derived Markdown (PDF and DOCX).
 *
 * Original source files remain untouched in the user's project folder; all
 * generated Markdown lives under `<appData>/derived.nosync/`.
 *
 * Two-level layout:
 * - Active path-keyed notes (`<path-hash>.md`) for O(1) reads by search and
 *   `read_file`.
 * - Content-fingerprint backing blobs (`blobs/<fingerprint>.md`) so renaming
 *   files, moving folders in Finder/Explorer, or duplicating a PDF across
 *   projects restores prepared Markdown in milliseconds without re-running OCR.
 *
 * `manifest.json` is maintained in memory and flushed via debounced async
 * atomic writes (plus sync flush on shutdown) so large-folder discovery never
 * blocks the event loop rewriting the full manifest per file.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appDataRoot } from './local-data.ts';
import { writeFileAtomic } from './atomic-write.ts';
import { filesystemPath } from './filesystem-path.ts';
import { supportsDerivedNote } from './format.ts';
import { isCloudPlaceholderName, isIndexExcludedDirName } from './indexable.ts';
import { logger, errorMessage } from './log.ts';

const log = logger('derived-store');

/** Default total disk cap for `<appData>/derived.nosync/` (2 GiB). */
export const DEFAULT_DERIVED_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_DERIVED_TARGET_RATIO = 0.85;
const DERIVED_ENTRY_RE = /^([0-9a-f]{32})(\.md|\.md\.batches|\.batches)$/i;
const BLOB_ENTRY_RE = /^([0-9a-f]{32})\.md$/i;
const MANIFEST_FLUSH_DEBOUNCE_MS = 500;
const FULL_FINGERPRINT_MAX_BYTES = 2 * 1024 * 1024;
const SAMPLE_WINDOW_BYTES = 64 * 1024;

interface ManifestRecord {
  sourceAbs: string;
  contentHash?: string;
  sourceMtimeMs?: number;
  sourceSize?: number;
  bytes?: number;
  lastUsedMs?: number;
}

const lastUsedAt = new Map<string, number>();

export function derivedDir(): string {
  return path.join(appDataRoot(), 'derived.nosync');
}

function blobsDir(): string {
  return path.join(derivedDir(), 'blobs');
}

function derivedKey(sourceAbs: string): string {
  return crypto.createHash('sha256').update(filesystemPath.absolute(sourceAbs)).digest('hex').slice(0, 32);
}

function manifestPath(): string {
  return path.join(derivedDir(), 'manifest.json');
}

let loadedDir: string | null = null;
let loadedDirExists = false;
let loadedManifestMtimeMs = -1;
let loadedManifestSize = -1;
let manifestMap: Map<string, ManifestRecord> | null = null;
let manifestDirty = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushInFlight: Promise<void> | null = null;
let shutdownHookRegistered = false;

function ensureShutdownHook(): void {
  if (shutdownHookRegistered) return;
  shutdownHookRegistered = true;
  process.once('beforeExit', () => {
    flushDerivedManifestSync();
  });
}

function parseManifest(raw: unknown): Map<string, ManifestRecord> {
  const out = new Map<string, ManifestRecord>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') {
      out.set(key, { sourceAbs: value });
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const row = value as Record<string, unknown>;
      if (typeof row.sourceAbs !== 'string') continue;
      out.set(key, {
        sourceAbs: row.sourceAbs,
        ...(typeof row.contentHash === 'string' ? { contentHash: row.contentHash } : {}),
        ...(typeof row.sourceMtimeMs === 'number' ? { sourceMtimeMs: row.sourceMtimeMs } : {}),
        ...(typeof row.sourceSize === 'number' ? { sourceSize: row.sourceSize } : {}),
        ...(typeof row.bytes === 'number' ? { bytes: row.bytes } : {}),
        ...(typeof row.lastUsedMs === 'number' ? { lastUsedMs: row.lastUsedMs } : {}),
      });
    }
  }
  return out;
}

function serializeManifest(map: Map<string, ManifestRecord>): string {
  const obj: Record<string, ManifestRecord> = {};
  for (const [key, record] of map.entries()) {
    obj[key] = record;
  }
  return JSON.stringify(obj, null, 2);
}

function loadManifestMap(): Map<string, ManifestRecord> {
  const dir = derivedDir();
  const file = manifestPath();
  const dirExists = fs.existsSync(dir);
  // If tests or external cleanup wiped `derived.nosync/`, drop stale in-memory state.
  if (loadedDir !== dir || (!dirExists && loadedDirExists)) {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    manifestMap = null;
    manifestDirty = false;
    lastUsedAt.clear();
    loadedDir = dir;
    loadedDirExists = dirExists;
    loadedManifestMtimeMs = -1;
    loadedManifestSize = -1;
  } else if (dirExists && !loadedDirExists) {
    loadedDirExists = true;
  }

  if (manifestMap && manifestDirty) return manifestMap;

  try {
    const stat = fs.statSync(file);
    if (manifestMap && stat.mtimeMs === loadedManifestMtimeMs && stat.size === loadedManifestSize) {
      return manifestMap;
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifestMap = parseManifest(parsed);
    loadedManifestMtimeMs = stat.mtimeMs;
    loadedManifestSize = stat.size;
    return manifestMap;
  } catch {
    if (!manifestMap) manifestMap = new Map();
    loadedManifestMtimeMs = -1;
    loadedManifestSize = -1;
    return manifestMap;
  }
}

function scheduleManifestFlush(): void {
  ensureShutdownHook();
  manifestDirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushDerivedManifestAsync();
  }, MANIFEST_FLUSH_DEBOUNCE_MS);
  flushTimer.unref?.();
}

async function writeFileAtomicAsync(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.manifest-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    await fs.promises.writeFile(tmp, content, 'utf8');
    await fs.promises.rename(tmp, targetPath);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function flushDerivedManifestAsync(): Promise<void> {
  if (!manifestDirty || !manifestMap) return;
  if (flushInFlight) {
    await flushInFlight;
    if (!manifestDirty) return;
  }
  const file = manifestPath();
  const dir = derivedDir();
  const snapshot = serializeManifest(manifestMap);
  manifestDirty = false;
  const run = (async () => {
    try {
      await writeFileAtomicAsync(file, snapshot);
      if (loadedDir === dir) {
        loadedDirExists = true;
        try {
          const stat = await fs.promises.stat(file);
          loadedManifestMtimeMs = stat.mtimeMs;
          loadedManifestSize = stat.size;
        } catch { /* best effort */ }
      }
    } catch (err: unknown) {
      if (loadedDir === dir) manifestDirty = true;
      log.warn(`async manifest flush failed: ${errorMessage(err)}`);
    } finally {
      flushInFlight = null;
    }
  })();
  flushInFlight = run;
  await run;
}

export function flushDerivedManifestSync(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!manifestDirty || !manifestMap) return;
  const file = manifestPath();
  try {
    writeFileAtomic(file, serializeManifest(manifestMap));
    manifestDirty = false;
    loadedDirExists = true;
    try {
      const stat = fs.statSync(file);
      loadedManifestMtimeMs = stat.mtimeMs;
      loadedManifestSize = stat.size;
    } catch { /* best effort */ }
  } catch (err: unknown) {
    log.warn(`sync manifest flush failed: ${errorMessage(err)}`);
  }
}

/** Record that a source's derived text was just created or read, updating its
 *  in-memory LRU timestamp for cache eviction. */
export function noteDerivedAccess(sourceAbs: string, atMs = Date.now()): void {
  const key = derivedKey(filesystemPath.absolute(sourceAbs));
  const previous = lastUsedAt.get(key) ?? 0;
  if (atMs > previous) lastUsedAt.set(key, atMs);
  const map = loadManifestMap();
  const entry = map.get(key);
  if (entry && (entry.lastUsedMs ?? 0) < atMs) {
    entry.lastUsedMs = atMs;
  }
}

export function hasRegisteredDerivedSource(sourceAbs: string): boolean {
  const key = derivedKey(filesystemPath.absolute(sourceAbs));
  return loadManifestMap().has(key);
}

export function registerDerivedSource(sourceAbs: string): void {
  if (!supportsDerivedNote(sourceAbs)) return;
  fs.mkdirSync(derivedDir(), { recursive: true });
  const normalized = filesystemPath.absolute(sourceAbs);
  const key = derivedKey(normalized);
  const map = loadManifestMap();
  const existing = map.get(key);
  if (existing?.sourceAbs === normalized) return;
  map.set(key, {
    ...(existing ?? {}),
    sourceAbs: normalized,
    lastUsedMs: Date.now(),
  });
  scheduleManifestFlush();
}

function forgetDerivedSource(sourceAbs: string): void {
  const map = loadManifestMap();
  const key = derivedKey(sourceAbs);
  lastUsedAt.delete(key);
  if (!map.delete(key)) return;
  scheduleManifestFlush();
}

export function knownDerivedSourcesUnderFolder(folderAbs: string): string[] {
  const root = filesystemPath.absolute(folderAbs);
  const out: string[] = [];
  for (const record of loadManifestMap().values()) {
    const sourceAbs = filesystemPath.absolute(record.sourceAbs);
    if (filesystemPath.contains(root, sourceAbs)) out.push(sourceAbs);
  }
  return out;
}

/** Snapshot the filenames currently present in `<appData>/derived.nosync/`. */
export async function existingDerivedFileNamesAsync(): Promise<Set<string>> {
  try {
    return new Set(await fs.promises.readdir(derivedDir()));
  } catch {
    return new Set();
  }
}

/** Absolute path of the derived Markdown note for a source file. */
export function derivedNoteFor(sourceAbs: string): string {
  return path.join(derivedDir(), `${derivedKey(sourceAbs)}.md`);
}

/** Absolute path of the PDF resume-batch scratch dir for a source. */
export function derivedBatchesFor(sourceAbs: string): string {
  return path.join(derivedDir(), `${derivedKey(sourceAbs)}.batches`);
}

function blobPathForFingerprint(fingerprint: string): string {
  return path.join(blobsDir(), `${fingerprint}.md`);
}

/** Compute a fast content fingerprint for a source file (full SHA-256 up to
 *  2 MiB; size + head/middle/tail 64 KiB windows above 2 MiB) so identical
 *  renamed/moved files reuse extracted Markdown in < 1 ms. */
async function sourceContentFingerprintAsync(sourceAbs: string): Promise<{
  fingerprint: string;
  size: number;
  mtimeMs: number;
} | null> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(sourceAbs, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return null;
    const hash = crypto.createHash('sha256');
    hash.update(`v1:${stat.size}:`);
    if (stat.size <= FULL_FINGERPRINT_MAX_BYTES) {
      const buf = Buffer.allocUnsafe(stat.size);
      let read = 0;
      while (read < stat.size) {
        const res = await handle.read(buf, read, stat.size - read, read);
        if (res.bytesRead === 0) break;
        read += res.bytesRead;
      }
      hash.update(buf.subarray(0, read));
    } else {
      const offsets = [
        0,
        Math.max(0, Math.floor(stat.size / 2) - Math.floor(SAMPLE_WINDOW_BYTES / 2)),
        Math.max(0, stat.size - SAMPLE_WINDOW_BYTES),
      ];
      const buf = Buffer.allocUnsafe(SAMPLE_WINDOW_BYTES);
      for (const offset of offsets) {
        const res = await handle.read(buf, 0, SAMPLE_WINDOW_BYTES, offset);
        hash.update(buf.subarray(0, res.bytesRead));
      }
    }
    return {
      fingerprint: hash.digest('hex').slice(0, 32),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function linkOrCopyFileAsync(src: string, dest: string): Promise<void> {
  try {
    await fs.promises.link(src, dest);
  } catch {
    await fs.promises.copyFile(src, dest);
  }
}

/** Store a freshly extracted Markdown note into the content-addressed blob
 *  cache and update the manifest metadata for `sourceAbs`. Hardlinks when on
 *  the same volume so backing blobs consume zero extra disk blocks. */
export async function publishDerivedBlobAsync(sourceAbs: string, noteAbs: string): Promise<void> {
  if (!supportsDerivedNote(sourceAbs)) return;
  const info = await sourceContentFingerprintAsync(sourceAbs);
  if (!info) return;
  let noteStat: fs.Stats;
  try {
    noteStat = await fs.promises.stat(noteAbs);
    if (!noteStat.isFile() || noteStat.size === 0) return;
  } catch {
    return;
  }
  const blobAbs = blobPathForFingerprint(info.fingerprint);
  try {
    await fs.promises.mkdir(blobsDir(), { recursive: true });
    const tmp = `${blobAbs}.${process.pid}.${Date.now()}.tmp`;
    try {
      await linkOrCopyFileAsync(noteAbs, tmp);
      await fs.promises.rename(tmp, blobAbs);
    } catch (err) {
      await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
    const normalized = filesystemPath.absolute(sourceAbs);
    const key = derivedKey(normalized);
    const map = loadManifestMap();
    map.set(key, {
      sourceAbs: normalized,
      contentHash: info.fingerprint,
      sourceMtimeMs: info.mtimeMs,
      sourceSize: info.size,
      bytes: noteStat.size,
      lastUsedMs: Date.now(),
    });
    scheduleManifestFlush();
  } catch (err: unknown) {
    log.warn(`failed to publish derived blob for ${sourceAbs}: ${errorMessage(err)}`);
  }
}

/** Try to restore derived Markdown for a moved/renamed/duplicated source from
 *  the content-addressed blob cache without re-running extraction. */
export async function tryRestoreDerivedFromBlobAsync(sourceAbs: string, noteAbs: string): Promise<boolean> {
  if (!supportsDerivedNote(sourceAbs)) return false;
  const info = await sourceContentFingerprintAsync(sourceAbs);
  if (!info) return false;
  const blobAbs = blobPathForFingerprint(info.fingerprint);
  try {
    const blobStat = await fs.promises.stat(blobAbs);
    if (!blobStat.isFile() || blobStat.size === 0) return false;
    await fs.promises.mkdir(derivedDir(), { recursive: true });
    const tmp = `${noteAbs}.${process.pid}.${Date.now()}.tmp`;
    try {
      await linkOrCopyFileAsync(blobAbs, tmp);
      const targetTimeSec = Math.max(Date.now(), info.mtimeMs + 1000) / 1000;
      await fs.promises.utimes(tmp, targetTimeSec, targetTimeSec);
      await fs.promises.rename(tmp, noteAbs);
    } catch (err) {
      await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
    const normalized = filesystemPath.absolute(sourceAbs);
    const key = derivedKey(normalized);
    const map = loadManifestMap();
    map.set(key, {
      sourceAbs: normalized,
      contentHash: info.fingerprint,
      sourceMtimeMs: info.mtimeMs,
      sourceSize: info.size,
      bytes: blobStat.size,
      lastUsedMs: Date.now(),
    });
    noteDerivedAccess(normalized);
    scheduleManifestFlush();
    return true;
  } catch {
    return false;
  }
}

/** Move existing derived Markdown to a new source path during in-app rename/move
 *  so extraction does not re-run. Returns true when migrated cleanly. */
export function migrateDerivedForMove(oldSourceAbs: string, newSourceAbs: string): boolean {
  if (!supportsDerivedNote(oldSourceAbs) || !supportsDerivedNote(newSourceAbs)) return false;
  const oldNorm = filesystemPath.absolute(oldSourceAbs);
  const newNorm = filesystemPath.absolute(newSourceAbs);
  const oldNote = derivedNoteFor(oldNorm);
  const newNote = derivedNoteFor(newNorm);
  if (oldNote === newNote) return fs.existsSync(newNote);
  if (!fs.existsSync(oldNote)) return false;
  try {
    fs.mkdirSync(derivedDir(), { recursive: true });
    fs.renameSync(oldNote, newNote);
    const map = loadManifestMap();
    const oldKey = derivedKey(oldNorm);
    const newKey = derivedKey(newNorm);
    const existing = map.get(oldKey);
    map.delete(oldKey);
    lastUsedAt.delete(oldKey);
    map.set(newKey, {
      ...(existing ?? {}),
      sourceAbs: newNorm,
      lastUsedMs: Date.now(),
    });
    noteDerivedAccess(newNorm);
    scheduleManifestFlush();
    return true;
  } catch {
    return false;
  }
}

export interface DerivedCleanupStats {
  sources: number;
  artifacts: number;
}

interface DerivedRemoval {
  artifacts: number;
  failed: string[];
}

function rmDerivedArtifact(absPath: string): DerivedRemoval {
  try {
    const existed = fs.existsSync(absPath);
    fs.rmSync(absPath, { recursive: true, force: true });
    return { artifacts: existed ? 1 : 0, failed: [] };
  } catch (err: unknown) {
    return { artifacts: 0, failed: [`${absPath}: ${errorMessage(err)}`] };
  }
}

/** Delete all AppData-derived artifacts for one convertible source path.
 *  When `purgeUnreferencedBlob` is true (default for explicit deletes and
 *  project removals), also removes the backing content blob if no other
 *  registered source references it. Pass `{ purgeUnreferencedBlob: false }`
 *  during reconcile cleanup so externally renamed/moved files can restore from
 *  the blob without re-running OCR. */
export function deleteDerivedForSource(
  sourceAbs: string,
  options: { purgeUnreferencedBlob?: boolean } = {},
): DerivedCleanupStats {
  if (!supportsDerivedNote(sourceAbs)) return { sources: 0, artifacts: 0 };
  const purgeBlob = options.purgeUnreferencedBlob !== false;
  const key = derivedKey(sourceAbs);
  const contentHash = loadManifestMap().get(key)?.contentHash;
  const removals = [
    rmDerivedArtifact(derivedNoteFor(sourceAbs)),
    rmDerivedArtifact(`${derivedNoteFor(sourceAbs)}.partial`),
    rmDerivedArtifact(derivedBatchesFor(sourceAbs)),
    rmDerivedArtifact(`${derivedNoteFor(sourceAbs)}.batches`),
  ];
  const artifacts = removals.reduce((sum, item) => sum + item.artifacts, 0);
  const failed = removals.flatMap((item) => item.failed);
  if (failed.length === 0) {
    forgetDerivedSource(sourceAbs);
    if (purgeBlob && contentHash) {
      let stillReferenced = false;
      for (const entry of loadManifestMap().values()) {
        if (entry.contentHash === contentHash) {
          stillReferenced = true;
          break;
        }
      }
      if (!stillReferenced) {
        rmDerivedArtifact(blobPathForFingerprint(contentHash));
      }
    }
  } else {
    log.warn(
      `derived cleanup failed for ${sourceAbs}; keeping manifest entry for retry: ${failed.join('; ')}`,
    );
  }
  return {
    sources: 1,
    artifacts,
  };
}

/** Best-effort cleanup for every convertible source currently visible under
 *  a folder. Used when a folder leaves the project; user files stay untouched. */
export function deleteDerivedUnderFolder(
  folderAbs: string,
  excludedRoots: readonly string[] = [],
  extraSources: readonly string[] = [],
): DerivedCleanupStats {
  const root = filesystemPath.absolute(folderAbs);
  const seen = new Set<string>();
  const totals: DerivedCleanupStats = { sources: 0, artifacts: 0 };

  function add(stats: DerivedCleanupStats): void {
    totals.sources += stats.sources;
    totals.artifacts += stats.artifacts;
  }

  function cleanSource(rawSourceAbs: string): void {
    const sourceAbs = filesystemPath.absolute(rawSourceAbs);
    if (!filesystemPath.contains(root, sourceAbs)) return;
    if (excludedRoots.some((excluded) => filesystemPath.contains(excluded, sourceAbs))) return;
    const sourceKey = filesystemPath.identity(sourceAbs);
    if (seen.has(sourceKey)) return;
    seen.add(sourceKey);
    add(deleteDerivedForSource(sourceAbs));
  }

  function visit(absDir: string): void {
    if (excludedRoots.some((excluded) => filesystemPath.contains(excluded, absDir))) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (isCloudPlaceholderName(ent.name)) continue;
      const abs = path.join(absDir, ent.name);
      if (ent.isDirectory()) {
        if (isIndexExcludedDirName(ent.name)) continue;
        visit(abs);
        continue;
      }
      if (!ent.isFile() || !supportsDerivedNote(ent.name)) continue;
      cleanSource(abs);
    }
  }

  if (fs.existsSync(root)) visit(root);
  for (const sourceAbs of knownDerivedSourcesUnderFolder(root)) cleanSource(sourceAbs);
  for (const sourceAbs of extraSources) cleanSource(sourceAbs);
  return totals;
}

export interface DerivedBudgetOptions {
  maxBytes?: number;
  targetBytes?: number;
  protectedSources?: Iterable<string>;
  isActiveSource?: (sourceAbs: string) => boolean;
}

export interface DerivedBudgetResult {
  totalBytesBefore: number;
  totalBytesAfter: number;
  activeBytesAfter: number;
  evictedSources: number;
  evictedActiveSources: number;
  evictedInactiveSources: number;
  freedBytes: number;
}

interface DerivedArtifactEntry {
  abs: string;
  suffix: string;
  bytes: number;
  mtimeMs: number;
}

interface DerivedKeyGroup {
  key: string;
  sourceAbs?: string;
  contentHash?: string;
  isActive: boolean;
  protected: boolean;
  lastUsedMs: number;
  totalBytes: number;
  entries: DerivedArtifactEntry[];
}

function measureEntrySize(absPath: string, seenInodes?: Set<string>): { bytes: number; mtimeMs: number } {
  const countFileStat = (stat: fs.Stats): number => {
    if (seenInodes && stat.nlink > 1 && stat.ino > 0) {
      const inodeKey = `${stat.dev}:${stat.ino}`;
      if (seenInodes.has(inodeKey)) return 0;
      seenInodes.add(inodeKey);
    }
    return stat.size;
  };
  try {
    const stat = fs.lstatSync(absPath);
    if (!stat.isDirectory()) return { bytes: countFileStat(stat), mtimeMs: stat.mtimeMs };
    let bytes = 0;
    let mtimeMs = stat.mtimeMs;
    const stack = [absPath];
    while (stack.length > 0) {
      const current = stack.pop()!;
      let children: fs.Dirent[];
      try {
        children = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        const childAbs = path.join(current, child.name);
        try {
          const childStat = fs.lstatSync(childAbs);
          if (childStat.mtimeMs > mtimeMs) mtimeMs = childStat.mtimeMs;
          if (childStat.isDirectory()) stack.push(childAbs);
          else bytes += countFileStat(childStat);
        } catch {
          // Entry vanished while measuring.
        }
      }
    }
    return { bytes, mtimeMs };
  } catch {
    return { bytes: 0, mtimeMs: 0 };
  }
}

/** Enforce a total byte budget on `<appData>/derived.nosync/`.
 *
 *  Evicts whole inactive/orphan source groups (and unreferenced blobs) in LRU
 *  order down to `targetBytes`. Currently active project folders and
 *  `protectedSources` are never evicted. */
export function enforceDerivedStoreBudget(options: DerivedBudgetOptions = {}): DerivedBudgetResult {
  const maxBytes = options.maxBytes ?? DEFAULT_DERIVED_MAX_BYTES;
  const targetBytes = Math.min(maxBytes, options.targetBytes ?? Math.floor(maxBytes * DEFAULT_DERIVED_TARGET_RATIO));
  const dir = derivedDir();
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return {
      totalBytesBefore: 0,
      totalBytesAfter: 0,
      activeBytesAfter: 0,
      evictedSources: 0,
      evictedActiveSources: 0,
      evictedInactiveSources: 0,
      freedBytes: 0,
    };
  }

  const protectedKeys = new Set<string>();
  if (options.protectedSources) {
    for (const sourceAbs of options.protectedSources) {
      protectedKeys.add(derivedKey(filesystemPath.absolute(sourceAbs)));
    }
  }

  const manifest = loadManifestMap();
  const groups = new Map<string, DerivedKeyGroup>();
  const seenInodes = new Set<string>();
  let totalBytes = 0;

  for (const dirent of dirents) {
    const match = DERIVED_ENTRY_RE.exec(dirent.name);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const suffix = match[2]!.toLowerCase();
    const abs = path.join(dir, dirent.name);
    const { bytes, mtimeMs } = measureEntrySize(abs, seenInodes);
    totalBytes += bytes;
    let group = groups.get(key);
    if (!group) {
      const record = manifest.get(key);
      const sourceAbs = record?.sourceAbs;
      group = {
        key,
        sourceAbs,
        contentHash: record?.contentHash,
        isActive: sourceAbs ? (options.isActiveSource?.(sourceAbs) ?? false) : false,
        protected: protectedKeys.has(key),
        lastUsedMs: Math.max(lastUsedAt.get(key) ?? 0, record?.lastUsedMs ?? 0),
        totalBytes: 0,
        entries: [],
      };
      groups.set(key, group);
    }
    group.entries.push({ abs, suffix, bytes, mtimeMs });
    group.totalBytes += bytes;
    if (mtimeMs > group.lastUsedMs) group.lastUsedMs = mtimeMs;
  }

  // Also measure backing content blobs (deduplicating hardlinked inodes so
  // active files are never double-counted against the 2 GiB cap).
  const blobEntries: Array<{ hash: string; abs: string; bytes: number; mtimeMs: number }> = [];
  try {
    for (const dirent of fs.readdirSync(blobsDir(), { withFileTypes: true })) {
      const match = BLOB_ENTRY_RE.exec(dirent.name);
      if (!match) continue;
      const abs = path.join(blobsDir(), dirent.name);
      const { bytes, mtimeMs } = measureEntrySize(abs, seenInodes);
      totalBytes += bytes;
      blobEntries.push({ hash: match[1]!.toLowerCase(), abs, bytes, mtimeMs });
    }
  } catch { /* blobs dir may not exist yet */ }

  const totalBytesBefore = totalBytes;
  let evictedSources = 0;
  let evictedActiveSources = 0;
  let evictedInactiveSources = 0;
  let manifestChanged = false;

  if (totalBytes > maxBytes) {
    // 1. Evict orphan blobs not referenced by any live active/protected group first.
    const activeHashes = new Set<string>();
    for (const group of groups.values()) {
      if ((group.isActive || group.protected) && group.contentHash) {
        activeHashes.add(group.contentHash.toLowerCase());
      }
    }
    if (totalBytes > targetBytes && blobEntries.length > 0) {
      const evictableBlobs = blobEntries
        .filter((blob) => !activeHashes.has(blob.hash))
        .sort((a, b) => a.mtimeMs - b.mtimeMs || a.hash.localeCompare(b.hash));
      for (const blob of evictableBlobs) {
        if (totalBytes <= targetBytes) break;
        const removal = rmDerivedArtifact(blob.abs);
        if (removal.failed.length === 0) totalBytes -= blob.bytes;
      }
    }

    // 2. Evict whole inactive/orphan path-keyed groups in LRU order.
    if (totalBytes > targetBytes) {
      const candidates = [...groups.values()]
        .filter((group) => !group.protected && !group.isActive && group.entries.length > 0)
        .sort((a, b) => (
          a.lastUsedMs - b.lastUsedMs
          || a.key.localeCompare(b.key)
        ));
      for (const group of candidates) {
        if (totalBytes <= targetBytes) break;
        let failed = false;
        let groupFreed = 0;
        const remaining: DerivedArtifactEntry[] = [];
        for (const entry of group.entries) {
          const removal = rmDerivedArtifact(entry.abs);
          if (removal.failed.length > 0) {
            failed = true;
            remaining.push(entry);
          } else {
            groupFreed += entry.bytes;
          }
        }
        group.entries = remaining;
        group.totalBytes -= groupFreed;
        totalBytes -= groupFreed;
        if (!failed) {
          evictedSources += 1;
          if (group.isActive) evictedActiveSources += 1;
          else evictedInactiveSources += 1;
          lastUsedAt.delete(group.key);
          if (manifest.delete(group.key)) {
            manifestChanged = true;
          }
        }
      }
    }

    if (manifestChanged) {
      scheduleManifestFlush();
    }
    if (evictedSources > 0) {
      log.info(
        `derived budget eviction reclaimed ${Math.round((totalBytesBefore - totalBytes) / (1024 * 1024))} MiB ` +
        `(${evictedSources} source(s); now ${Math.round(totalBytes / (1024 * 1024))} MiB)`,
      );
    }
  }

  let activeBytesAfter = 0;
  for (const group of groups.values()) {
    if (group.isActive) activeBytesAfter += group.totalBytes;
  }

  return {
    totalBytesBefore,
    totalBytesAfter: totalBytes,
    activeBytesAfter,
    evictedSources,
    evictedActiveSources,
    evictedInactiveSources,
    freedBytes: totalBytesBefore - totalBytes,
  };
}

/** Measure total bytes stored in `<appData>/derived.nosync/` and optionally
 *  the bytes attributed to one project folder via the manifest. */
export function measureDerivedStoreBytes(folderAbs?: string): { totalBytes: number; folderBytes: number } {
  const dir = derivedDir();
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { totalBytes: 0, folderBytes: 0 };
  }
  const manifest = folderAbs ? loadManifestMap() : null;
  const folderRoot = folderAbs ? filesystemPath.absolute(folderAbs) : null;
  const seenInodes = new Set<string>();
  let totalBytes = 0;
  let folderBytes = 0;
  for (const dirent of dirents) {
    const match = DERIVED_ENTRY_RE.exec(dirent.name);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const { bytes } = measureEntrySize(path.join(dir, dirent.name), seenInodes);
    totalBytes += bytes;
    if (manifest && folderRoot) {
      const sourceAbs = manifest.get(key)?.sourceAbs;
      if (sourceAbs && filesystemPath.contains(folderRoot, filesystemPath.absolute(sourceAbs))) {
        folderBytes += bytes;
      }
    }
  }
  try {
    for (const dirent of fs.readdirSync(blobsDir(), { withFileTypes: true })) {
      if (!BLOB_ENTRY_RE.test(dirent.name)) continue;
      totalBytes += measureEntrySize(path.join(blobsDir(), dirent.name), seenInodes).bytes;
    }
  } catch { /* blobs dir may not exist yet */ }
  return { totalBytes, folderBytes };
}

/** Available free bytes on the volume hosting `<appData>/derived.nosync/`. */
export function derivedDiskFreeBytes(): number | undefined {
  for (const candidate of [derivedDir(), appDataRoot()]) {
    try {
      const { bavail, bsize } = fs.statfsSync(candidate);
      const bytes = bavail * bsize;
      if (Number.isFinite(bytes) && bytes >= 0) return Math.floor(bytes);
    } catch {
      // Directory may not exist yet; try its parent app-data root.
    }
  }
  return undefined;
}
