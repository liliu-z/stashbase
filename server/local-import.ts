/**
 * Disk-to-project import inspection and execution for desktop Files drops and
 * conflict preflighting.
 *
 * Copying an entire folder carries higher risk than opening one as a project:
 * OS/volume/home roots and self-contained copies (copying a folder into itself
 * or copying the open project root into itself) are hard-refused, while broad
 * personal buckets (Documents, Downloads, …) and large/slow trees return
 * advisory warnings for user confirmation. Execution streams files directly on
 * disk (avoiding renderer memory and multipart file-count limits), skips
 * symlinks / `.git` / `.DS_Store`, honours cancellation, and rolls back created
 * entries on cancel or failure.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { cancelConversionAndWait, cancelConversionsUnderAndWait } from './conversion.ts';
import { clearRecord, clearRecordsUnder } from './conversion-status.ts';
import { deleteDerivedForSource, deleteDerivedUnderFolder } from './derived-store.ts';
import { sanitizeFilename, resolveWritableUnderAsync } from './file-paths.ts';
import { filesystemPath, type FilesystemPlatform } from './filesystem-path.ts';
import { normalizeFolderRelativePath } from './folder-relative-path.ts';
import { detectFormat, isConvertibleSource, isNoteName } from './format.ts';
import {
  commitStagedReplacements,
  createPublishedDirectory,
  publishStagedImport,
  rollbackPublishedEntry,
  type PublishedEntry,
  type StagedReplacement,
} from './import-publication.ts';
import { isRetrievalEligiblePath } from './indexable.ts';
import { isProtectedWorkspaceDirSegment } from '../shared/protected-paths.ts';
import { logger } from './log.ts';
import {
  classifyBroadRootFolder,
  inspectFolderTreeSize,
  type ProjectFolderGuardDeps,
} from './project-folder-guard.ts';
import { forgetFolderTurnChanges } from './turn-changes.ts';
import { beginLocalSyncChange, holdLocalSyncDiscovery } from './file-sync/events.ts';
import { noteTreeChanged } from './watcher.ts';

const log = logger('local-import');

const MAX_LOCAL_IMPORT_FILE_BYTES = 8 * 1024 * 1024 * 1024;

function shouldSkipImportEntryName(name: string): boolean {
  return isProtectedWorkspaceDirSegment(name) || name.toLowerCase() === '.ds_store';
}

export interface ImportPreflightEntry {
  kind: 'file' | 'folder';
  name: string;
}

export interface ImportConflict {
  index: number;
  kind: 'file' | 'folder';
  existingKind?: 'file' | 'folder';
  canOverwrite?: boolean;
  name: string;
  suggestedName: string;
}

interface LocalImportBlockedItem {
  code: 'SELF_CONTAINED_FOLDER' | 'SYSTEM_ROOT_FOLDER' | 'UNSUPPORTED_ENTRY' | 'MISSING_SOURCE';
  message: string;
  name: string;
}

interface LocalImportWarning {
  entryThreshold?: number;
  kind: 'personal-bucket' | 'large-folder' | 'slow-folder';
  name: string;
}

export interface LocalImportInspectResult {
  blocked: LocalImportBlockedItem[];
  conflicts: ImportConflict[];
  warnings: LocalImportWarning[];
}

export interface LocalImportItemRequest {
  sourcePath: string;
  targetName?: string;
  overwrite?: boolean;
}

export interface LocalImportExecuteResult {
  paths: string[];
  skippedSymlinks: number;
  toConvert: Array<{ abs: string; rel: string }>;
}

export interface LocalImportDeps extends Pick<
  ProjectFolderGuardDeps,
  'concurrency' | 'entryThreshold' | 'homeDir' | 'now' | 'platform' | 'timeBudgetMs' | 'timeoutMinEntries'
> {
  maxFileBytes?: number;
}

function normalizeParentPrefix(parentPath: string): string {
  const trimmed = parentPath.trim();
  if (!trimmed) return '';
  const cleaned = sanitizeFilename(trimmed).replace(/\/+$/, '');
  if (!cleaned) return '';
  normalizeFolderRelativePath(cleaned, { label: 'import folder', writable: true, allowQuotes: true });
  return `${cleaned}/`;
}

async function existingEntryKindInFolderAsync(
  folderRoot: string,
  relPath: string,
): Promise<'file' | 'folder' | null> {
  try {
    normalizeFolderRelativePath(relPath, { label: 'upload path', writable: true, allowQuotes: true });
    const target = await filesystemPath.resolveUnderAsync(folderRoot, relPath, { access: 'existing' });
    const stat = await fs.promises.lstat(target);
    return stat.isDirectory() ? 'folder' : 'file';
  } catch {
    return null;
  }
}

async function pathExistsInFolderAsync(folderRoot: string, relPath: string): Promise<boolean> {
  return (await existingEntryKindInFolderAsync(folderRoot, relPath)) !== null;
}

/** Suggest a non-colliding sibling name (`draft-2.md` or `pack-2`) while
 *  respecting note `<stem>_files/` companion bundles. */
async function nextAvailableNameAsync(
  kind: 'file' | 'folder',
  rawName: string,
  prefix: string,
  reserved: Set<string>,
  exists: (relPath: string) => Promise<boolean>,
): Promise<string> {
  const name = sanitizeFilename(rawName).replace(/^\/+|\/+$/g, '');
  if (kind === 'folder') {
    let candidate = name;
    let n = 2;
    while (reserved.has(candidate.toLowerCase()) || (await exists(prefix + candidate))) {
      candidate = `${name}-${n}`;
      n += 1;
    }
    return candidate;
  }
  const isNote = isNoteName(name);
  const dot = name.lastIndexOf('.');
  const origStem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let finalStem = origStem;
  let n = 2;
  while (
    reserved.has(`${finalStem}${ext}`.toLowerCase())
    || (await exists(prefix + finalStem + ext))
    || (isNote && (
      reserved.has(`${finalStem}_files`.toLowerCase())
      || (await exists(prefix + finalStem + '_files'))
    ))
  ) {
    finalStem = `${origStem}-${n}`;
    n += 1;
  }
  return `${finalStem}${ext}`;
}

/** Detect top-level naming collisions for an incoming batch of files/folders
 *  without touching disk. Shared by both multipart uploads and local imports. */
export async function preflightImportEntriesAsync(
  folderRoot: string,
  parentPath: string,
  entries: readonly ImportPreflightEntry[],
): Promise<ImportConflict[]> {
  const prefix = normalizeParentPrefix(parentPath);
  const exists = (rel: string) => pathExistsInFolderAsync(folderRoot, rel);
  const reserved = new Set<string>();
  const topLevelNoteStems = new Set<string>();
  const noteStemRenames = new Map<string, string>();
  const conflicts: ImportConflict[] = [];

  for (const entry of entries) {
    if (entry.kind !== 'file') continue;
    const clean = sanitizeFilename(entry.name);
    if (!isNoteName(clean)) continue;
    const dot = clean.lastIndexOf('.');
    topLevelNoteStems.add(dot > 0 ? clean.slice(0, dot) : clean);
  }

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const clean = sanitizeFilename(entry.name).replace(/^\/+|\/+$/g, '');
    if (!clean || clean.includes('/')) continue;

    if (entry.kind === 'folder') {
      const bundleMatch = /^(.+)_files$/u.exec(clean);
      if (bundleMatch && topLevelNoteStems.has(bundleMatch[1]!)) {
        const renamedStem = noteStemRenames.get(bundleMatch[1]!);
        if (renamedStem) {
          reserved.add(`${renamedStem}_files`.toLowerCase());
        } else {
          reserved.add(clean.toLowerCase());
        }
        continue;
      }
    }

    const isNote = entry.kind === 'file' && isNoteName(clean);
    const dot = clean.lastIndexOf('.');
    const origStem = dot > 0 ? clean.slice(0, dot) : clean;
    const reservedCollision = reserved.has(clean.toLowerCase());
    const existingKind = await existingEntryKindInFolderAsync(folderRoot, prefix + clean);
    const bundleCollision = isNote && (
      reserved.has(`${origStem}_files`.toLowerCase())
      || (await exists(prefix + origStem + '_files'))
    );
    const collides = reservedCollision || existingKind !== null || bundleCollision;

    if (collides) {
      const suggestedName = await nextAvailableNameAsync(entry.kind, clean, prefix, reserved, exists);
      reserved.add(suggestedName.toLowerCase());
      if (isNote) {
        const sDot = suggestedName.lastIndexOf('.');
        const nextStem = sDot > 0 ? suggestedName.slice(0, sDot) : suggestedName;
        if (nextStem !== origStem) noteStemRenames.set(origStem, nextStem);
      }
      const canOverwrite = !reservedCollision && existingKind !== null && existingKind === entry.kind;
      conflicts.push({
        index,
        kind: entry.kind,
        ...(existingKind ? { existingKind } : {}),
        canOverwrite,
        name: clean,
        suggestedName,
      });
    } else {
      reserved.add(clean.toLowerCase());
    }
  }

  return conflicts;
}

function isSameOrDescendantPath(candidateReal: string, ancestorReal: string, platform: FilesystemPlatform): boolean {
  const norm = (value: string) => {
    const abs = filesystemPath.absolute(value).replace(/\/+$/, '') || '/';
    return platform === 'posix' ? abs : abs.toLowerCase();
  };
  const candidate = norm(candidateReal);
  const ancestor = norm(ancestorReal);
  if (candidate === ancestor) return true;
  if (ancestor === '/') return candidate.startsWith('/');
  return candidate.startsWith(`${ancestor}/`);
}

function validateExplicitTargetName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
    throw Object.assign(new Error('Choose a single file or folder name without path separators.'), {
      status: 400,
      code: 'INVALID_TARGET_NAME',
    });
  }
  const clean = sanitizeFilename(trimmed);
  normalizeFolderRelativePath(clean, { label: 'import target name', writable: true, allowQuotes: true });
  return clean;
}

/** Inspect local desktop paths dropped onto Files before copying anything. */
export async function inspectLocalImportAsync(input: {
  folderRoot: string;
  parentPath: string;
  sourcePaths: readonly string[];
  signal?: AbortSignal;
  deps?: LocalImportDeps;
}): Promise<LocalImportInspectResult> {
  const { folderRoot, parentPath, sourcePaths, signal, deps = {} } = input;
  const prefix = normalizeParentPrefix(parentPath);
  const platform = deps.platform ?? filesystemPath.platform;
  const homeDir = deps.homeDir?.() ?? os.homedir();
  const targetDirAbs = prefix
    ? await filesystemPath.resolveUnderAsync(folderRoot, prefix.replace(/\/$/, ''), { access: 'existing' })
    : folderRoot;
  const projectRootReal = await fs.promises.realpath(folderRoot);
  const targetDirReal = await fs.promises.realpath(targetDirAbs);

  const blocked: LocalImportBlockedItem[] = [];
  const warnings: LocalImportWarning[] = [];
  const validEntries: Array<{ originalIndex: number; sourceReal: string; entry: ImportPreflightEntry }> = [];

  for (let index = 0; index < sourcePaths.length; index += 1) {
    if (signal?.aborted) throw signal.reason ?? new Error('import inspection cancelled');
    const rawPath = sourcePaths[index]!;
    const displayName = path.basename(rawPath) || rawPath;
    if (!path.isAbsolute(rawPath)) {
      blocked.push({
        code: 'UNSUPPORTED_ENTRY',
        message: `“${displayName}” does not have a valid local path.`,
        name: displayName,
      });
      continue;
    }

    let lstat: fs.Stats;
    try {
      lstat = await fs.promises.lstat(rawPath);
    } catch {
      blocked.push({
        code: 'MISSING_SOURCE',
        message: `“${displayName}” could not be found on disk.`,
        name: displayName,
      });
      continue;
    }

    let stat = lstat;
    if (lstat.isSymbolicLink()) {
      try {
        stat = await fs.promises.stat(rawPath);
      } catch {
        blocked.push({
          code: 'UNSUPPORTED_ENTRY',
          message: `“${displayName}” is a broken link and cannot be imported.`,
          name: displayName,
        });
        continue;
      }
    }

    if (stat.isDirectory()) {
      const sourceReal = await fs.promises.realpath(rawPath).catch(() => rawPath);
      if (
        isSameOrDescendantPath(targetDirReal, sourceReal, platform)
        || isSameOrDescendantPath(projectRootReal, sourceReal, platform)
      ) {
        blocked.push({
          code: 'SELF_CONTAINED_FOLDER',
          message: `Cannot import “${displayName}” into itself or a subfolder inside it.`,
          name: displayName,
        });
        continue;
      }

      const broadKind =
        classifyBroadRootFolder(rawPath, { homeDir, platform })
        ?? classifyBroadRootFolder(sourceReal, { homeDir, platform });
      if (broadKind === 'system-or-home') {
        blocked.push({
          code: 'SYSTEM_ROOT_FOLDER',
          message: `Cannot import “${displayName}”. Choose a more specific subfolder instead.`,
          name: displayName,
        });
        continue;
      }
      if (broadKind === 'personal-bucket') {
        warnings.push({ kind: 'personal-bucket', name: displayName });
      } else {
        const probe = await inspectFolderTreeSize(sourceReal, deps, signal);
        if (probe.outcome === 'aborted') {
          throw signal?.reason ?? new Error('import inspection cancelled');
        }
        if (probe.outcome === 'large_folder') {
          warnings.push({
            ...(probe.entryThreshold !== undefined ? { entryThreshold: probe.entryThreshold } : {}),
            kind: 'large-folder',
            name: displayName,
          });
        } else if (probe.outcome === 'slow_folder') {
          warnings.push({ kind: 'slow-folder', name: displayName });
        }
      }

      validEntries.push({
        originalIndex: index,
        sourceReal,
        entry: { kind: 'folder', name: sanitizeFilename(displayName) },
      });
      continue;
    }

    if (stat.isFile()) {
      const sourceReal = await fs.promises.realpath(rawPath).catch(() => rawPath);
      validEntries.push({
        originalIndex: index,
        sourceReal,
        entry: { kind: 'file', name: sanitizeFilename(displayName) },
      });
      continue;
    }

    blocked.push({
      code: 'UNSUPPORTED_ENTRY',
      message: `“${displayName}” cannot be imported.`,
      name: displayName,
    });
  }

  const rawConflicts = await preflightImportEntriesAsync(
    folderRoot,
    parentPath,
    validEntries.map((item) => item.entry),
  );
  const conflicts: ImportConflict[] = [];
  for (const conflict of rawConflicts) {
    const valid = validEntries[conflict.index]!;
    let canOverwrite = conflict.canOverwrite;
    if (canOverwrite) {
      const destAbs = await filesystemPath
        .resolveUnderAsync(folderRoot, prefix + conflict.name, { access: 'existing' })
        .catch(() => null);
      if (destAbs) {
        const destReal = await fs.promises.realpath(destAbs).catch(() => destAbs);
        if (isSameOrDescendantPath(valid.sourceReal, destReal, platform)) {
          canOverwrite = false;
        }
      }
    }
    conflicts.push({
      ...conflict,
      canOverwrite,
      index: valid.originalIndex,
    });
  }

  return { blocked, conflicts, warnings };
}

function mapImportFsError(err: unknown, maxFileBytes: number): Error {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOSPC') {
    return Object.assign(new Error('Not enough disk space to finish importing.'), {
      status: 507,
      code: 'ENOSPC',
    });
  }
  if (code === 'EFBIG') {
    return Object.assign(
      new Error(`File is too large to import (max ${Math.floor(maxFileBytes / 1024 / 1024 / 1024)} GiB).`),
      { status: 413, code: 'LIMIT_FILE_SIZE' },
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

async function copyFileIntoPublishedDirAsync(input: {
  sourcePath: string;
  destinationPath: string;
  folderRoot: string;
  relativePath: string;
  parent: PublishedEntry;
  signal: AbortSignal;
  maxFileBytes: number;
}): Promise<PublishedEntry> {
  const { sourcePath, destinationPath, folderRoot, relativePath, parent, signal, maxFileBytes } = input;
  if (signal.aborted) throw signal.reason ?? new Error('import cancelled');
  const srcStat = await fs.promises.stat(sourcePath);
  if (srcStat.size > maxFileBytes) {
    throw Object.assign(
      new Error(`File is too large to import (max ${Math.floor(maxFileBytes / 1024 / 1024 / 1024)} GiB).`),
      { status: 413, code: 'LIMIT_FILE_SIZE' },
    );
  }
  await resolveWritableUnderAsync(folderRoot, relativePath, 'upload path');
  try {
    await pipeline(
      fs.createReadStream(sourcePath),
      fs.createWriteStream(destinationPath, { flags: 'wx' }),
      { signal },
    );
  } catch (err: unknown) {
    try { await fs.promises.rm(destinationPath, { force: true }); } catch { /* best-effort cleanup */ }
    throw mapImportFsError(err, maxFileBytes);
  }
  const destStat = await fs.promises.lstat(destinationPath, { bigint: true });
  const entry: PublishedEntry = { path: destinationPath, stat: destStat, children: [] };
  parent.children.push(entry);
  return entry;
}

/** Copy dropped local files and folders directly into the project folder with
 *  streaming I/O, cancellation, and full rollback on cancel or error. */
export async function executeLocalImportAsync(input: {
  folderRoot: string;
  parentPath: string;
  items: readonly LocalImportItemRequest[];
  signal: AbortSignal;
  deps?: LocalImportDeps;
}): Promise<LocalImportExecuteResult> {
  const { folderRoot, parentPath, items, signal, deps = {} } = input;
  const publishSync = beginLocalSyncChange(folderRoot);
  const maxFileBytes = deps.maxFileBytes ?? MAX_LOCAL_IMPORT_FILE_BYTES;
  const prefix = normalizeParentPrefix(parentPath);
  const platform = deps.platform ?? filesystemPath.platform;
  const homeDir = deps.homeDir?.() ?? os.homedir();

  if (items.length === 0) {
    throw Object.assign(new Error('no files'), { status: 400, code: 'NO_FILES' });
  }

  const targetDirAbs = prefix
    ? await filesystemPath.resolveUnderAsync(folderRoot, prefix.replace(/\/$/, ''), { access: 'existing' })
    : folderRoot;
  const projectRootReal = await fs.promises.realpath(folderRoot);
  const targetDirReal = await fs.promises.realpath(targetDirAbs);

  // Plan and re-verify hard safety gates before mutating disk.
  interface PlannedItem {
    kind: 'file' | 'folder';
    overwrite: boolean;
    sourceReal: string;
    targetRel: string;
  }
  const planned: PlannedItem[] = [];
  const reserved = new Set<string>();
  const exists = (rel: string) => pathExistsInFolderAsync(folderRoot, rel);
  const topLevelNoteStems = new Set<string>();
  const noteStemRenames = new Map<string, string>();
  const noteStemOverwrites = new Set<string>();

  // Pass 1: identify top-level notes so `<stem>_files` companion folders follow stem renames
  // or overwrites.
  const inspectedInputs: Array<{
    kind: 'file' | 'folder';
    sourceReal: string;
    baseName: string;
    explicitTargetName?: string;
    overwrite: boolean;
  }> = [];

  for (const item of items) {
    if (signal.aborted) throw signal.reason ?? new Error('import cancelled');
    const displayName = path.basename(item.sourcePath) || item.sourcePath;
    if (!path.isAbsolute(item.sourcePath)) {
      throw Object.assign(new Error(`“${displayName}” does not have a valid local path.`), {
        status: 400,
        code: 'UNSUPPORTED_ENTRY',
      });
    }
    const stat = await fs.promises.stat(item.sourcePath).catch(() => null);
    if (!stat || (!stat.isFile() && !stat.isDirectory())) {
      throw Object.assign(new Error(`“${displayName}” cannot be imported.`), {
        status: 400,
        code: 'UNSUPPORTED_ENTRY',
      });
    }
    const sourceReal = await fs.promises.realpath(item.sourcePath);
    if (stat.isDirectory()) {
      if (
        isSameOrDescendantPath(targetDirReal, sourceReal, platform)
        || isSameOrDescendantPath(projectRootReal, sourceReal, platform)
      ) {
        throw Object.assign(
          new Error(`Cannot import “${displayName}” into itself or a subfolder inside it.`),
          { status: 400, code: 'SELF_CONTAINED_FOLDER' },
        );
      }
      const broadKind =
        classifyBroadRootFolder(item.sourcePath, { homeDir, platform })
        ?? classifyBroadRootFolder(sourceReal, { homeDir, platform });
      if (broadKind === 'system-or-home') {
        throw Object.assign(
          new Error(`Cannot import “${displayName}”. Choose a more specific subfolder instead.`),
          { status: 400, code: 'SYSTEM_ROOT_FOLDER' },
        );
      }
    } else if (stat.size > maxFileBytes) {
      throw Object.assign(
        new Error(`File is too large to import (max ${Math.floor(maxFileBytes / 1024 / 1024 / 1024)} GiB).`),
        { status: 413, code: 'LIMIT_FILE_SIZE' },
      );
    }

    const baseName = sanitizeFilename(displayName);
    const kind: 'file' | 'folder' = stat.isDirectory() ? 'folder' : 'file';
    if (kind === 'file' && isNoteName(baseName)) {
      const dot = baseName.lastIndexOf('.');
      topLevelNoteStems.add(dot > 0 ? baseName.slice(0, dot) : baseName);
    }
    inspectedInputs.push({
      kind,
      sourceReal,
      baseName,
      overwrite: item.overwrite === true,
      ...(item.targetName !== undefined ? { explicitTargetName: validateExplicitTargetName(item.targetName) } : {}),
    });
  }

  for (const entry of inspectedInputs) {
    let finalName: string;
    let overwrite = false;
    if (entry.overwrite) {
      const desired = entry.explicitTargetName ?? entry.baseName;
      if (reserved.has(desired.toLowerCase())) {
        if (entry.explicitTargetName) {
          throw Object.assign(new Error(`“${desired}” already exists in this folder.`), {
            status: 409,
            code: 'FILE_EXISTS',
          });
        }
        finalName = await nextAvailableNameAsync(entry.kind, desired, prefix, reserved, exists);
      } else {
        finalName = desired;
        overwrite = true;
      }
    } else if (entry.explicitTargetName) {
      const desired = entry.explicitTargetName;
      if (reserved.has(desired.toLowerCase()) || (await exists(prefix + desired))) {
        throw Object.assign(new Error(`“${desired}” already exists in this folder.`), {
          status: 409,
          code: 'FILE_EXISTS',
        });
      }
      finalName = desired;
    } else if (entry.kind === 'folder') {
      const bundleMatch = /^(.+)_files$/u.exec(entry.baseName);
      if (bundleMatch && noteStemOverwrites.has(bundleMatch[1]!) && !reserved.has(entry.baseName.toLowerCase())) {
        finalName = entry.baseName;
        overwrite = true;
      } else if (bundleMatch && noteStemRenames.has(bundleMatch[1]!)) {
        const paired = `${noteStemRenames.get(bundleMatch[1]!)!}_files`;
        finalName = (reserved.has(paired.toLowerCase()) || (await exists(prefix + paired)))
          ? await nextAvailableNameAsync('folder', paired, prefix, reserved, exists)
          : paired;
      } else {
        finalName = await nextAvailableNameAsync('folder', entry.baseName, prefix, reserved, exists);
      }
    } else {
      finalName = await nextAvailableNameAsync('file', entry.baseName, prefix, reserved, exists);
    }

    reserved.add(finalName.toLowerCase());
    if (entry.kind === 'file' && isNoteName(entry.baseName)) {
      const origDot = entry.baseName.lastIndexOf('.');
      const origStem = origDot > 0 ? entry.baseName.slice(0, origDot) : entry.baseName;
      const nextDot = finalName.lastIndexOf('.');
      const nextStem = nextDot > 0 ? finalName.slice(0, nextDot) : finalName;
      if (nextStem !== origStem) noteStemRenames.set(origStem, nextStem);
      else if (overwrite) noteStemOverwrites.add(origStem);
    }
    planned.push({
      kind: entry.kind,
      overwrite,
      sourceReal: entry.sourceReal,
      targetRel: prefix + finalName,
    });
  }

  // Fail fast on kind mismatch or self-overwrite before staging any bytes.
  for (const item of planned) {
    if (!item.overwrite) continue;
    const destAbs = await resolveWritableUnderAsync(folderRoot, item.targetRel, 'upload path');
    const destStat = await fs.promises.lstat(destAbs).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    });
    if (!destStat) continue;
    const targetName = path.basename(item.targetRel);
    if (item.kind === 'file' && destStat.isDirectory()) {
      throw Object.assign(new Error(`Cannot replace folder “${targetName}” with a file.`), {
        status: 409,
        code: 'KIND_MISMATCH',
      });
    }
    if (item.kind === 'folder' && !destStat.isDirectory()) {
      throw Object.assign(new Error(`Cannot replace file “${targetName}” with a folder.`), {
        status: 409,
        code: 'KIND_MISMATCH',
      });
    }
    const destReal = await fs.promises.realpath(destAbs).catch(() => destAbs);
    if (isSameOrDescendantPath(item.sourceReal, destReal, platform)) {
      if (isSameOrDescendantPath(destReal, item.sourceReal, platform)) {
        throw Object.assign(new Error(`Cannot replace “${targetName}” with itself.`), {
          status: 400,
          code: 'SELF_OVERWRITE',
        });
      }
      throw Object.assign(new Error(`Cannot replace “${targetName}” with an item inside it.`), {
        status: 400,
        code: 'SELF_CONTAINED_FOLDER',
      });
    }
  }

  const createdRoots: PublishedEntry[] = [];
  const stagedTempPaths: string[] = [];
  const stagedReplacements: StagedReplacement[] = [];
  const importedPaths: string[] = [];
  const toConvert: Array<{ abs: string; rel: string }> = [];
  let skippedSymlinks = 0;

  const trackConvertible = (abs: string, rel: string) => {
    const textFormat = detectFormat(rel) != null;
    if (!textFormat && isRetrievalEligiblePath(rel) && isConvertibleSource(rel)) {
      toConvert.push({ abs, rel });
    }
  };

  const copyDirectoryTree = async (
    srcDir: string,
    destEntry: PublishedEntry,
    destRelDir: string,
    ancestors: readonly PublishedEntry[],
  ): Promise<void> => {
    if (signal.aborted) throw signal.reason ?? new Error('import cancelled');
    const dirEntries = await fs.promises.readdir(srcDir, { withFileTypes: true });
    for (const dirent of dirEntries) {
      if (signal.aborted) throw signal.reason ?? new Error('import cancelled');
      if (shouldSkipImportEntryName(dirent.name)) continue;
      if (dirent.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }
      const cleanChild = sanitizeFilename(dirent.name);
      if (!cleanChild || cleanChild === '.' || cleanChild === '..') continue;
      const childSrc = path.join(srcDir, dirent.name);
      const childRel = `${destRelDir}/${cleanChild}`;
      const finalChildDest = await resolveWritableUnderAsync(folderRoot, childRel, 'upload path');
      const writeChildDest = path.join(destEntry.path, cleanChild);
      if (dirent.isDirectory()) {
        const createdDir = await createPublishedDirectory(
          writeChildDest,
          destEntry,
          ancestors,
          () => new Error('Import destination changed while copying.'),
        );
        await copyDirectoryTree(childSrc, createdDir, childRel, [...ancestors, createdDir]);
      } else if (dirent.isFile()) {
        await copyFileIntoPublishedDirAsync({
          sourcePath: childSrc,
          destinationPath: writeChildDest,
          folderRoot,
          relativePath: childRel,
          parent: destEntry,
          signal,
          maxFileBytes,
        });
        importedPaths.push(childRel);
        trackConvertible(finalChildDest, childRel);
      }
    }
  };

  const releaseSyncDiscovery = holdLocalSyncDiscovery(folderRoot);
  try {
    for (const item of planned) {
      if (signal.aborted) throw signal.reason ?? new Error('import cancelled');
      if (item.overwrite) {
        const destAbs = await resolveWritableUnderAsync(folderRoot, item.targetRel, 'upload path');
        if (item.kind === 'file') {
          const stagedAbs = path.join(
            path.dirname(destAbs),
            `.sb-import-${process.pid}-${randomBytes(8).toString('hex')}.tmp`,
          );
          stagedTempPaths.push(stagedAbs);
          await pipeline(
            fs.createReadStream(item.sourceReal),
            fs.createWriteStream(stagedAbs, { flags: 'wx' }),
            { signal },
          );
          stagedReplacements.push({
            kind: 'file',
            relativePath: item.targetRel,
            stagedPath: stagedAbs,
          });
          importedPaths.push(item.targetRel);
          trackConvertible(destAbs, item.targetRel);
        } else {
          const stagedDirAbs = path.join(
            path.dirname(destAbs),
            `.sb-import-dir-${process.pid}-${randomBytes(8).toString('hex')}`,
          );
          stagedTempPaths.push(stagedDirAbs);
          const stagedDir = await createPublishedDirectory(
            stagedDirAbs,
            undefined,
            [],
            () => new Error('Import destination changed while copying.'),
          );
          await copyDirectoryTree(item.sourceReal, stagedDir, item.targetRel, [stagedDir]);
          stagedReplacements.push({
            kind: 'folder',
            relativePath: item.targetRel,
            stagedPath: stagedDirAbs,
          });
          importedPaths.push(item.targetRel);
        }
      } else if (item.kind === 'file') {
        const published = await publishStagedImport({
          folderRoot,
          relativePath: item.targetRel,
          stagedPath: item.sourceReal,
          signal,
        });
        const stat = await fs.promises.lstat(published.path, { bigint: true });
        createdRoots.push({ path: published.path, stat, children: [] });
        importedPaths.push(item.targetRel);
        trackConvertible(published.path, item.targetRel);
      } else {
        const destAbs = await resolveWritableUnderAsync(folderRoot, item.targetRel, 'upload path');
        const createdDir = await createPublishedDirectory(
          destAbs,
          undefined,
          [],
          () => new Error('Import destination changed while copying.'),
        );
        createdRoots.push(createdDir);
        await copyDirectoryTree(item.sourceReal, createdDir, item.targetRel, [createdDir]);
        importedPaths.push(item.targetRel);
      }
    }

    if (stagedReplacements.length > 0) {
      const committed = await commitStagedReplacements({
        folderRoot,
        entries: stagedReplacements,
        signal,
        beforeReplace: async (entry) => {
          if (!entry.existed) return;
          if (entry.kind === 'folder') {
            await cancelConversionsUnderAndWait(entry.targetAbs);
          } else {
            await cancelConversionAndWait(entry.targetAbs, 'file-operation');
          }
        },
      });
      for (const entry of committed) {
        if (!entry.existed) continue;
        if (entry.kind === 'folder') {
          try { deleteDerivedUnderFolder(entry.targetAbs); }
          catch (err: unknown) { log.warn(`local-import: derived cleanup failed for ${entry.relativePath}:`, err); }
          try { clearRecordsUnder(entry.targetAbs); }
          catch (err: unknown) { log.warn(`local-import: status cleanup failed for ${entry.relativePath}:`, err); }
          forgetFolderTurnChanges(entry.targetAbs);
        } else {
          try { deleteDerivedForSource(entry.targetAbs); }
          catch (err: unknown) { log.warn(`local-import: derived cleanup failed for ${entry.relativePath}:`, err); }
          try { clearRecord(entry.targetAbs); }
          catch (err: unknown) { log.warn(`local-import: status cleanup failed for ${entry.relativePath}:`, err); }
        }
      }
    }
  } catch (err: unknown) {
    for (let i = stagedTempPaths.length - 1; i >= 0; i -= 1) {
      try { await fs.promises.rm(stagedTempPaths[i]!, { recursive: true, force: true }); }
      catch { /* best-effort staging cleanup */ }
    }
    for (let i = createdRoots.length - 1; i >= 0; i -= 1) {
      await rollbackPublishedEntry(createdRoots[i]!);
    }
    throw mapImportFsError(err, maxFileBytes);
  } finally {
    releaseSyncDiscovery();
  }

  if (importedPaths.length > 0) {
    publishSync({ kind: 'rescan' });
    noteTreeChanged();
  }
  return { paths: importedPaths, skippedSymlinks, toConvert };
}
