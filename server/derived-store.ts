/**
 * App-data home for convertible-source derived text (PDF/image markdown,
 * DOCX HTML, and PDF resume-batch scratch). These never live in
 * the user's opened folder; all generated artifacts are per-machine derived
 * state under app data (see `local-data.ts`). The source file is the user-facing file
 * and is what gets indexed (under its own path, with the derived text as
 * the content) so folder-scoped search still finds it.
 *
 * Keyed by a hash of the **source's absolute path** (not its content): a
 * path is locatable even after the source file is deleted, so cleanup /
 * orphan-GC can still find the derived note to remove it. The trade-off is a
 * rename re-converts (rare); content-addressing would need a separate
 * path→hash index just to support deletion.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appDataRoot } from './local-data.ts';
import { writeFileAtomic } from './atomic-write.ts';
import { filesystemPath } from './filesystem-path.ts';
import { isConvertibleSource } from './format.ts';
import { isCloudPlaceholderName, isIndexExcludedDirName } from './indexable.ts';
import { logger, errorMessage } from './log.ts';

const log = logger('derived-store');

/** Default total disk cap for `<appData>/derived.nosync/` (2 GiB).
 *  Holds tens of thousands of extracted text-only PDFs/DOCX files while
 *  preventing large external drives from filling the system drive. */
export const DEFAULT_DERIVED_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_DERIVED_TARGET_RATIO = 0.85;
const DERIVED_ENTRY_RE = /^([0-9a-f]{32})(\.md|\.html|\.md\.batches|\.batches)$/i;

const lastUsedAt = new Map<string, number>();

/** Record that a source's derived text was just created or read, updating its
 *  in-memory LRU timestamp for cache eviction. */
export function noteDerivedAccess(sourceAbs: string, atMs = Date.now()): void {
  const key = derivedKey(filesystemPath.absolute(sourceAbs));
  const previous = lastUsedAt.get(key) ?? 0;
  if (atMs > previous) lastUsedAt.set(key, atMs);
}

/** The single global derived-notes directory: `<appData>/derived.nosync/`.
 *  `.nosync` keeps iCloud off it (same rationale as the vector store). */
export function derivedDir(): string {
  return path.join(appDataRoot(), 'derived.nosync');
}

function derivedKey(sourceAbs: string): string {
  // Preserve the canonical source spelling in the durable cache key. External
  // paths are canonicalized before this seam; comparison-only state uses
  // `filesystemPath.identity()` elsewhere.
  return crypto.createHash('sha256').update(filesystemPath.absolute(sourceAbs)).digest('hex').slice(0, 32);
}

function manifestPath(): string {
  return path.join(derivedDir(), 'manifest.json');
}

let manifestCache: { path: string; mtimeMs: number; size: number; data: Record<string, string> } | null = null;

function readManifest(): Record<string, string> {
  const file = manifestPath();
  try {
    const stat = fs.statSync(file);
    if (manifestCache && manifestCache.path === file && manifestCache.mtimeMs === stat.mtimeMs && manifestCache.size === stat.size) {
      return { ...manifestCache.data };
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') out[key] = value;
    }
    manifestCache = { path: file, mtimeMs: stat.mtimeMs, size: stat.size, data: out };
    return { ...out };
  } catch {
    manifestCache = null;
    return {};
  }
}

function writeManifest(manifest: Record<string, string>): void {
  const file = manifestPath();
  writeFileAtomic(file, JSON.stringify(manifest, null, 2));
  try {
    const stat = fs.statSync(file);
    manifestCache = { path: file, mtimeMs: stat.mtimeMs, size: stat.size, data: { ...manifest } };
  } catch {
    manifestCache = null;
  }
}

export function hasRegisteredDerivedSource(sourceAbs: string): boolean {
  const key = derivedKey(filesystemPath.absolute(sourceAbs));
  const file = manifestPath();
  try {
    const stat = fs.statSync(file);
    if (!manifestCache || manifestCache.path !== file || manifestCache.mtimeMs !== stat.mtimeMs || manifestCache.size !== stat.size) {
      readManifest();
    }
    return manifestCache != null && Object.hasOwn(manifestCache.data, key);
  } catch {
    manifestCache = null;
    return false;
  }
}

export function registerDerivedSource(sourceAbs: string): void {
  if (!isConvertibleSource(sourceAbs)) return;
  const normalized = filesystemPath.absolute(sourceAbs);
  const key = derivedKey(normalized);
  const manifest = readManifest();
  if (manifest[key] === normalized) return;
  manifest[key] = normalized;
  writeManifest(manifest);
}

function forgetDerivedSource(sourceAbs: string): void {
  const manifest = readManifest();
  const key = derivedKey(sourceAbs);
  lastUsedAt.delete(key);
  if (!(key in manifest)) return;
  delete manifest[key];
  writeManifest(manifest);
}

export function knownDerivedSourcesUnderFolder(folderAbs: string): string[] {
  const root = filesystemPath.absolute(folderAbs);
  return Object.values(readManifest())
    .map((sourceAbs) => filesystemPath.absolute(sourceAbs))
    .filter((sourceAbs) => filesystemPath.contains(root, sourceAbs));
}

/** Snapshot the filenames currently present in `<appData>/derived.nosync/`.
 *  Used by keyword search to skip un-OCR'd standalone images in O(1) without
 *  issuing a per-image `stat` on photo-heavy folders or drives. */
export async function existingDerivedFileNamesAsync(): Promise<Set<string>> {
  try {
    return new Set(await fs.promises.readdir(derivedDir()));
  } catch {
    return new Set();
  }
}

/** Absolute path of the derived markdown note for a source file. */
export function derivedNoteFor(sourceAbs: string): string {
  return path.join(derivedDir(), `${derivedKey(sourceAbs)}.md`);
}

/** Absolute path of the derived HTML representation for a source file. */
export function derivedHtmlFor(sourceAbs: string): string {
  return path.join(derivedDir(), `${derivedKey(sourceAbs)}.html`);
}

/** Absolute path of the PDF resume-batch scratch dir for a source. */
export function derivedBatchesFor(sourceAbs: string): string {
  return path.join(derivedDir(), `${derivedKey(sourceAbs)}.batches`);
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

/** Delete all AppData-derived artifacts for one convertible source path. */
export function deleteDerivedForSource(sourceAbs: string): DerivedCleanupStats {
  if (!isConvertibleSource(sourceAbs)) return { sources: 0, artifacts: 0 };
  const removals = [
    rmDerivedArtifact(derivedNoteFor(sourceAbs)),
    rmDerivedArtifact(derivedHtmlFor(sourceAbs)),
    rmDerivedArtifact(derivedBatchesFor(sourceAbs)),
    rmDerivedArtifact(`${derivedNoteFor(sourceAbs)}.batches`),
  ];
  const artifacts = removals.reduce((sum, item) => sum + item.artifacts, 0);
  const failed = removals.flatMap((item) => item.failed);
  if (failed.length === 0) {
    forgetDerivedSource(sourceAbs);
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
 *  a folder. This is used when a folder leaves the project; user files stay
 *  in place, but AppData-derived text/assets for those sources should go. */
export function deleteDerivedUnderFolder(folderAbs: string, excludedRoots: readonly string[] = []): DerivedCleanupStats {
  const root = filesystemPath.absolute(folderAbs);
  const seen = new Set<string>();
  const totals: DerivedCleanupStats = { sources: 0, artifacts: 0 };

  function add(stats: DerivedCleanupStats): void {
    totals.sources += stats.sources;
    totals.artifacts += stats.artifacts;
  }

  function visit(absDir: string): void {
    if (excludedRoots.some((root) => filesystemPath.contains(root, absDir))) return;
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
      if (!ent.isFile() || !isConvertibleSource(ent.name)) continue;
      const sourceAbs = filesystemPath.absolute(abs);
      const sourceKey = filesystemPath.identity(sourceAbs);
      if (seen.has(sourceKey)) continue;
      seen.add(sourceKey);
      add(deleteDerivedForSource(sourceAbs));
    }
  }

  if (fs.existsSync(root)) visit(root);
  for (const sourceAbs of knownDerivedSourcesUnderFolder(root)) {
    if (excludedRoots.some((excluded) => filesystemPath.contains(excluded, sourceAbs))) continue;
    const sourceKey = filesystemPath.identity(sourceAbs);
    if (seen.has(sourceKey)) continue;
    seen.add(sourceKey);
    add(deleteDerivedForSource(sourceAbs));
  }
  return totals;
}

export interface DerivedBudgetOptions {
  maxBytes?: number;
  targetBytes?: number;
  /** Source paths that must not be evicted (for example in-flight conversions
   *  or the file that just finished preparing). */
  protectedSources?: Iterable<string>;
  /** Marks sources belonging to currently open folders so closed/inactive
   *  projects are evicted before active ones. */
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
  isActive: boolean;
  protected: boolean;
  lastUsedMs: number;
  totalBytes: number;
  entries: DerivedArtifactEntry[];
}

function measureEntrySize(absPath: string): { bytes: number; mtimeMs: number } {
  try {
    const stat = fs.lstatSync(absPath);
    if (!stat.isDirectory()) return { bytes: stat.size, mtimeMs: stat.mtimeMs };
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
          else bytes += childStat.size;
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
 *  When usage exceeds `maxBytes`, evicts whole inactive/orphan source groups
 *  in LRU order down to `targetBytes`. Currently active project folders and
 *  `protectedSources` (in-flight or just-completed work) are never evicted so
 *  an active project never enters an eviction/re-conversion thrash loop. */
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

  const manifest = readManifest();
  const groups = new Map<string, DerivedKeyGroup>();
  let totalBytes = 0;

  for (const dirent of dirents) {
    const match = DERIVED_ENTRY_RE.exec(dirent.name);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const suffix = match[2]!.toLowerCase();
    const abs = path.join(dir, dirent.name);
    const { bytes, mtimeMs } = measureEntrySize(abs);
    totalBytes += bytes;
    let group = groups.get(key);
    if (!group) {
      const sourceAbs = manifest[key];
      group = {
        key,
        sourceAbs,
        isActive: sourceAbs ? (options.isActiveSource?.(sourceAbs) ?? false) : false,
        protected: protectedKeys.has(key),
        lastUsedMs: lastUsedAt.get(key) ?? 0,
        totalBytes: 0,
        entries: [],
      };
      groups.set(key, group);
    }
    group.entries.push({ abs, suffix, bytes, mtimeMs });
    group.totalBytes += bytes;
    if (mtimeMs > group.lastUsedMs) group.lastUsedMs = mtimeMs;
  }

  const totalBytesBefore = totalBytes;
  let evictedSources = 0;
  let evictedActiveSources = 0;
  let evictedInactiveSources = 0;
  let manifestDirty = false;

  if (totalBytes > maxBytes) {
    // LRU eviction of whole inactive/orphan source groups only. Active folders
    // are never evicted; if active folders alone reach `maxBytes`, automatic
    // background preparation pauses and notifies the user instead of thrashing.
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
          if (group.key in manifest) {
            delete manifest[group.key];
            manifestDirty = true;
          }
        }
      }
    }

    if (manifestDirty) {
      try {
        writeManifest(manifest);
      } catch (err: unknown) {
        log.warn(`derived budget eviction failed to update manifest: ${errorMessage(err)}`);
      }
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
  const manifest = folderAbs ? readManifest() : null;
  const folderRoot = folderAbs ? filesystemPath.absolute(folderAbs) : null;
  let totalBytes = 0;
  let folderBytes = 0;
  for (const dirent of dirents) {
    const match = DERIVED_ENTRY_RE.exec(dirent.name);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const { bytes } = measureEntrySize(path.join(dir, dirent.name));
    totalBytes += bytes;
    if (manifest && folderRoot) {
      const sourceAbs = manifest[key];
      if (sourceAbs && filesystemPath.contains(folderRoot, filesystemPath.absolute(sourceAbs))) {
        folderBytes += bytes;
      }
    }
  }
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
