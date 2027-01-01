import { SHORTCUTS_FILE_NAME } from '../shared/protocols/http/prompt-shortcuts.ts';
import { SCHEDULE_FILE_NAME } from '../shared/protocols/http/scheduled-tasks.ts';
import fs from 'node:fs';
import path from 'node:path';
import {
  LEGACY_DERIVED_SOURCE_EXTENSION_ALTERNATION,
} from '../shared/file-formats.ts';
import { isProtectedHiddenDirSegment } from '../shared/protected-paths.ts';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import {
  detectFormat,
  detectViewerFormat,
  isDerivedNoteName,
  isNoteName,
  type ViewerFormat,
} from './format.ts';
import {
  createEventLoopYielder,
  isCloudPlaceholderName,
  isHiddenDirName,
  isIndexExcludedDirName,
} from './indexable.ts';
import { normalizeFolderRelativePath } from './folder-relative-path.ts';
import { folderRoot, resolveSafeAsync } from './file-paths.ts';
import { markFolderOnDemandMode } from './folder-scale-mode.ts';
import type {
  WorkspaceEntryAvailability,
  WorkspaceFileKind,
} from '../shared/project-files.ts';

const LEGACY_DERIVED_SOURCE_RE = new RegExp(`^(.+)\\.(${LEGACY_DERIVED_SOURCE_EXTENSION_ALTERNATION})$`, 'i');
const LEGACY_DERIVED_STEM_RE = new RegExp(`\\.(${LEGACY_DERIVED_SOURCE_EXTENSION_ALTERNATION})$`, 'i');

export interface FileEntry {
  /** Folder-relative POSIX path (e.g. `topic/note.md`). */
  name: string;
  /** Workbench dispatch. `generic` is tree-visible but excluded from retrieval. */
  format: ViewerFormat;
  /** Raw file size on disk. Zero-byte notes are intentionally not indexed. */
  size: number;
  entryKind?: WorkspaceFileKind;
  availability?: WorkspaceEntryAvailability;
}

interface FolderEntry {
  /** Folder-relative POSIX path (e.g. `topic/sub`). */
  path: string;
  kind?: 'normal' | 'excluded' | 'unreadable';
  /** True when this directory's children were deferred and should load on expand. */
  lazy?: true;
}

export interface FolderListing {
  files: FileEntry[];
  folders: FolderEntry[];
  truncated?: true;
}

export interface WorkspaceDirectoryChildren {
  dir: string;
  files: FileEntry[];
  folders: FolderEntry[];
}

interface FolderListingBudget {
  maxEntries: number;
  maxElapsedMs: number;
}

export type ImmediateDirectoryEntry =
  | { name: string; path: string; type: 'directory' }
  | { name: string; path: string; type: 'file'; format: ViewerFormat; size: number };

/** Listing behavior the server-owned folder Interface accepts. `showHidden`
 *  widens WORKBENCH visibility only: eligible user-owned dot-directories join
 *  the tree, while VCS databases, StashBase-derived artifacts, and excluded
 *  caches keep their protections, and index/Search/Agent visibility is
 *  untouched. */
export interface FolderListingOptions {
  budget?: FolderListingBudget;
  concurrency?: number;
  /** Folder-relative POSIX directory paths whose immediate children must be scanned. */
  expand?: readonly string[];
  /** When true, only scan root and `expand` dirs, marking unexpanded subdirs `lazy: true`. */
  shallow?: boolean;
  showHidden?: boolean;
  signal?: AbortSignal;
}

/** User-maintained project configuration belongs in the ordinary file tree. */
const VISIBLE_PROJECT_CONFIG_DIRS = new Set([
  '.agents',
  '.claude',
  '.codex',
  '.github',
  '.vscode',
]);

/** Product-owned hidden state is never a Workbench browsing surface, even
 * when ordinary user dot-directories are visible. This classification lives
 * beside traversal so renderers and tool callers cannot widen it. */
function isProtectedHiddenDirName(name: string): boolean {
  return isProtectedHiddenDirSegment(name);
}

/** Workspace visibility is intentionally wider than index visibility.
 * Protected hidden directories never surface even when hidden files are
 * shown. This is distinct from `INDEX_EXCLUDED_DIRS`, whose other hidden
 * members surface as bounded excluded rows when the option is enabled. Hidden
 * product-derived artifacts remain infrastructure. Recognized project configuration
 * is visible by default, as are ordinary dot-files and unknown source formats. */
function workspaceDirectoryEntries(entries: fs.Dirent[], opts: FolderListingOptions): fs.Dirent[] {
  const noteStems = new Set<string>();
  const legacyDerivedStems = new Set<string>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const note = entry.name.match(/^(.+)\.(md|markdown|html|htm|pdf)$/i);
    if (note) noteStems.add(note[1]);
    const source = entry.name.match(LEGACY_DERIVED_SOURCE_RE);
    if (source) legacyDerivedStems.add(source[1]);
  }

  return entries.filter((entry) => {
    if (entry.isDirectory() && isHiddenDirName(entry.name)) {
      if (isProtectedHiddenDirName(entry.name)) return false;
      if (!opts.showHidden && !VISIBLE_PROJECT_CONFIG_DIRS.has(entry.name)) return false;
    }
    if (entry.isFile() && isOsJunkFile(entry.name)) return false;
    if (entry.isDirectory() && isOsSystemDir(entry.name)) return false;
    // These files have dedicated controls in Chat. Show them with hidden files.
    if (entry.isFile() && (entry.name === SCHEDULE_FILE_NAME || entry.name === SHORTCUTS_FILE_NAME) && !opts.showHidden) return false;
    if (entry.isFile() && entry.name.startsWith('.')) {
      // Dot-notes are part of the established hidden-note namespace. Keep
      // them out even when they are user-owned; ordinary dotfiles such as
      // .env and .gitignore remain truthful workspace entries.
      if (isNoteName(entry.name)) return false;
      if (isDerivedScratchName(entry.name)) return false;
      if (isDerivedNoteName(entry.name)) return false;
      if (isLegacyDerivedNoteName(entry.name, legacyDerivedStems)) return false;
    }
    if (entry.isDirectory() && entry.name.endsWith('_files')) {
      const stem = entry.name.slice(0, -'_files'.length);
      if (noteStems.has(stem) || stem.startsWith('.')) return false;
    }
    return !(entry.isDirectory() && isDerivedScratchName(entry.name));
  });
}

function workspaceEntryKind(entry: fs.Dirent): WorkspaceFileKind {
  if (isCloudPlaceholderName(entry.name)) return 'cloud-placeholder';
  if (entry.isSymbolicLink()) return 'symlink';
  if (!entry.isFile()) return 'special';
  return 'regular';
}

function unreadableFileEntry(entry: fs.Dirent, rel: string): FileEntry {
  const entryKind = workspaceEntryKind(entry);
  return {
    name: rel,
    format: 'generic',
    size: 0,
    ...(entryKind === 'regular' ? {} : { entryKind }),
    availability: 'unreadable',
  };
}

const FILE_LISTING_CONCURRENCY = RUNTIME_BUDGETS.fileOperations.listingConcurrency;

function hasKnownDirentType(entry: fs.Dirent): boolean {
  return entry.isFile()
    || entry.isDirectory()
    || entry.isSymbolicLink()
    || entry.isBlockDevice()
    || entry.isCharacterDevice()
    || entry.isFIFO()
    || entry.isSocket();
}

function abortError(): Error {
  const err = new Error('Folder listing aborted');
  err.name = 'AbortError';
  return err;
}

/** A row comes from directory-entry metadata alone. Listing never opens a
 * source: a cloud-only file (iCloud's Optimize Mac Storage, a streamed
 * Google Drive or OneDrive) downloads on its first read, so reading ahead
 * would make the tree wait on the network. On NTFS/APFS/ext4, `readdir`
 * with `withFileTypes` already supplies the entry kind, avoiding per-file
 * `lstat` syscalls across large trees. */
async function scanWorkspaceFileAsync(entry: fs.Dirent, rel: string, full: string): Promise<FileEntry> {
  if (hasKnownDirentType(entry)) {
    const entryKind = workspaceEntryKind(entry);
    return {
      name: rel,
      format: entryKind === 'regular' ? (detectViewerFormat(entry.name) ?? 'generic') : 'generic',
      size: 0,
      ...(entryKind === 'regular' ? {} : { entryKind }),
    };
  }
  let st: fs.Stats;
  try { st = await fs.promises.lstat(full); }
  catch { return unreadableFileEntry(entry, rel); }
  const entryKind: WorkspaceFileKind = isCloudPlaceholderName(entry.name)
    ? 'cloud-placeholder'
    : st.isSymbolicLink()
      ? 'symlink'
      : st.isFile()
        ? 'regular'
        : 'special';
  return {
    name: rel,
    format: entryKind === 'regular' ? (detectViewerFormat(entry.name) ?? 'generic') : 'generic',
    size: st.size,
    ...(entryKind === 'regular' ? {} : { entryKind }),
  };
}

function collectRequiredExpandDirs(expand: readonly string[] | undefined): Set<string> {
  const required = new Set<string>(['']);
  if (!expand?.length) return required;
  const maxDirs = RUNTIME_BUDGETS.fileOperations.listingMaxExpandDirs;
  for (const raw of expand) {
    if (required.size >= maxDirs) break;
    const normalized = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normalized) continue;
    const segments = normalized.split('/');
    if (segments.some((seg) => !seg || seg === '.' || seg === '..')) continue;
    let prefix = '';
    for (const seg of segments) {
      prefix = prefix ? `${prefix}/${seg}` : seg;
      required.add(prefix);
      if (required.size >= maxDirs) break;
    }
  }
  return required;
}

/** Async counterpart for request handling. It preserves the workspace tree's exact
 * classification while scanning directories with bounded concurrency, yielding
 * the shared Node event loop, and stopping promptly when the request closes.
 *
 * When a `budget` or `shallow` mode is supplied, root and explicitly expanded
 * directories always finish completely; once the budget is exceeded between
 * directories, remaining subdirectories are emitted with `lazy: true` so the
 * tree renders immediately and loads deeper branches on expand. */
export async function listFilesAndFoldersAsync(opts: FolderListingOptions = {}): Promise<FolderListing> {
  const signal = opts.signal;
  if (signal?.aborted) throw abortError();

  const root = folderRoot();
  const maybeYield = createEventLoopYielder();
  const concurrency = Math.max(1, opts.concurrency ?? FILE_LISTING_CONCURRENCY);
  const requiredDirs = collectRequiredExpandDirs(opts.expand);
  const budget = opts.budget;
  const shallow = opts.shallow === true;
  const startedAt = performance.now();

  const files: FileEntry[] = [];
  const folderMap = new Map<string, FolderEntry>();
  const priorityQueue: Array<{ dir: string; prefix: string }> = [{ dir: root, prefix: '' }];
  const bfsQueue: Array<{ dir: string; prefix: string }> = [];
  let priorityCursor = 0;
  let bfsCursor = 0;
  let entryCount = 0;
  let budgetTripped = false;

  const recordFolder = (entry: FolderEntry) => {
    const existing = folderMap.get(entry.path);
    if (!existing) {
      folderMap.set(entry.path, entry);
      return;
    }
    // Complete scan / excluded / unreadable supersedes a provisional lazy marker.
    if (existing.lazy && !entry.lazy) {
      folderMap.set(entry.path, entry);
    }
  };

  const isBudgetExceeded = (): boolean => {
    if (budgetTripped) return true;
    if (!budget) return false;
    if (entryCount >= budget.maxEntries || performance.now() - startedAt >= budget.maxElapsedMs) {
      budgetTripped = true;
      return true;
    }
    return false;
  };

  await new Promise<void>((resolve, reject) => {
    let active = 0;
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => finish(abortError());

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const deferRemainingBfs = () => {
      while (bfsCursor < bfsQueue.length) {
        const skipped = bfsQueue[bfsCursor++]!;
        recordFolder({ path: skipped.prefix, lazy: true });
      }
    };

    const scanDir = async (dir: string, prefix: string) => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        if (!settled && !signal?.aborted && prefix) {
          recordFolder({ path: prefix, kind: 'unreadable' });
        }
        return;
      }
      if (settled || signal?.aborted) return;

      for (const e of workspaceDirectoryEntries(entries, opts)) {
        if (settled || signal?.aborted) return;
        const wait = maybeYield();
        if (wait) {
          await wait;
          if (settled || signal?.aborted) return;
        }
        entryCount += 1;
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        const full = path.join(dir, e.name);

        if (e.isDirectory()) {
          if (isIndexExcludedDirName(e.name)) {
            recordFolder({ path: rel, kind: 'excluded' });
            continue;
          }
          if (requiredDirs.has(rel)) {
            priorityQueue.push({ dir: full, prefix: rel });
          } else if (shallow || isBudgetExceeded()) {
            recordFolder({ path: rel, lazy: true });
          } else {
            bfsQueue.push({ dir: full, prefix: rel });
          }
          continue;
        }
        const fileEntry = await scanWorkspaceFileAsync(e, rel, full);
        if (settled || signal?.aborted) return;
        files.push(fileEntry);
      }

      if (!settled && !signal?.aborted && prefix) {
        recordFolder({ path: prefix });
      }
    };

    const nextQueued = (): { dir: string; prefix: string } | undefined => {
      if (priorityCursor < priorityQueue.length) {
        return priorityQueue[priorityCursor++];
      }
      if (shallow) return undefined;
      if (bfsCursor < bfsQueue.length) {
        if (isBudgetExceeded()) {
          deferRemainingBfs();
          return undefined;
        }
        return bfsQueue[bfsCursor++];
      }
      return undefined;
    };

    const pump = () => {
      if (settled) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      while (active < concurrency && !settled) {
        const next = nextQueued();
        if (!next) break;
        active += 1;
        void scanDir(next.dir, next.prefix).finally(() => {
          active -= 1;
          if (settled) return;
          pump();
        });
      }
      if (active === 0 && priorityCursor >= priorityQueue.length) {
        if (shallow || isBudgetExceeded()) deferRemainingBfs();
        if (bfsCursor >= bfsQueue.length) finish();
      }
    };

    pump();
  });

  if (signal?.aborted) throw abortError();
  const folders = Array.from(folderMap.values());
  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  folders.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const truncated = folders.some((folder) => folder.lazy === true);
  if (budgetTripped && !shallow) {
    markFolderOnDemandMode(root);
  }
  return truncated ? { files, folders, truncated: true } : { files, folders };
}

/** Single-directory Workbench listing for lazy tree expansion (`GET /api/files/children`).
 *  Uses the exact same visibility rules as `listFilesAndFoldersAsync` without
 *  descending into child folders. */
export async function listImmediateWorkspaceDirectoryAsync(
  relDir = '',
  opts: Pick<FolderListingOptions, 'showHidden' | 'signal'> = {},
): Promise<WorkspaceDirectoryChildren> {
  const signal = opts.signal;
  if (signal?.aborted) throw abortError();
  const prefix = relDir ? normalizeFolderRelativePath(relDir) : '';
  const dir = prefix ? await resolveSafeAsync(prefix, 'existing', 'directory') : folderRoot();
  const st = await fs.promises.stat(dir);
  if (!st.isDirectory()) throw new Error('directory not found');
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  if (signal?.aborted) throw abortError();

  const maybeYield = createEventLoopYielder();
  const files: FileEntry[] = [];
  const folders: FolderEntry[] = [];
  for (const e of workspaceDirectoryEntries(entries, opts)) {
    if (signal?.aborted) throw abortError();
    const wait = maybeYield();
    if (wait) {
      await wait;
      if (signal?.aborted) throw abortError();
    }
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (isIndexExcludedDirName(e.name)) {
        folders.push({ path: rel, kind: 'excluded' });
      } else {
        folders.push({ path: rel, lazy: true });
      }
      continue;
    }
    const fileEntry = await scanWorkspaceFileAsync(e, rel, full);
    if (signal?.aborted) throw abortError();
    files.push(fileEntry);
  }

  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  folders.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { dir: prefix, files, folders };
}

export async function listFilesAsync(): Promise<FileEntry[]> {
  return (await listFilesAndFoldersAsync()).files;
}

/** Directory-tool listing seam. It inspects only the requested directory and
 * directory names beneath immediate children; it never reads file contents or
 * scans unrelated branches of the member root. */
export async function listImmediateDirectoryAsync(relPrefix = ''): Promise<ImmediateDirectoryEntry[]> {
  const prefix = relPrefix ? normalizeFolderRelativePath(relPrefix, { allowQuotes: true }) : '';
  const dir = prefix ? await resolveSafeAsync(prefix, 'existing', 'directory') : folderRoot();
  const st = await fs.promises.stat(dir);
  if (!st.isDirectory()) throw new Error('directory not found');
  const entries = visibleDirectoryEntries(await fs.promises.readdir(dir, { withFileTypes: true }));
  const out: ImmediateDirectoryEntry[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (await directoryTreeIsVisibleAsync(full)) out.push({ name: entry.name, path: rel, type: 'directory' });
      continue;
    }
    if (!entry.isFile() || entry.name.endsWith('.tmp')) continue;
    const format = detectViewerFormat(entry.name) ?? 'generic';
    try {
      out.push({
        name: entry.name,
        path: rel,
        type: 'file',
        format,
        size: (await fs.promises.stat(full)).size,
      });
    } catch { /* raced with an external filesystem mutation */ }
  }
  return out.sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1,
  );
}

function visibleDirectoryEntries(entries: fs.Dirent[]): fs.Dirent[] {
  const noteStems = new Set<string>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = entry.name.match(/^(.+)\.(md|markdown|html|htm|pdf)$/i);
    if (match) noteStems.add(match[1]);
  }
  return entries.filter((entry) => {
    if (isCloudPlaceholderName(entry.name)) return false;
    if (entry.isDirectory() && (isHiddenDirName(entry.name) || isIndexExcludedDirName(entry.name))) return false;
    /* The Agent directory tool omits dotfiles, Office lock files, and app-derived infrastructure. */
    if (entry.isFile() && (entry.name.startsWith('.') || entry.name.startsWith('~$'))) return false;
    if (entry.isDirectory() && entry.name.endsWith('_files')) {
      const stem = entry.name.slice(0, -'_files'.length);
      if (noteStems.has(stem) || stem.startsWith('.')) return false;
    }
    return !(entry.isDirectory() && isDerivedScratchName(entry.name));
  });
}

async function directoryTreeIsVisibleAsync(dir: string): Promise<boolean> {
  let entries: fs.Dirent[];
  try { entries = visibleDirectoryEntries(await fs.promises.readdir(dir, { withFileTypes: true })); }
  catch { return false; }
  if (entries.length === 0) return true;
  for (const entry of entries) {
    if (entry.isFile() && !entry.name.endsWith('.tmp')) return true;
    if (entry.isDirectory() && await directoryTreeIsVisibleAsync(path.join(dir, entry.name))) return true;
  }
  return false;
}

export interface MarkdownWalkOptions {
  signal?: AbortSignal;
  onUnreadableDir?: (rel: string, error: unknown) => void;
}

/** Markdown sources a person can open from the tree under the absolute `root`.
 *  Dot-notes stay out the way the workspace listing keeps them out, so a
 *  hidden derived note is never reported as something the reader can review. */
export async function walkMarkdownSourcesAsync(
  root: string,
  fn: (rel: string, full: string) => Promise<void>,
  options: MarkdownWalkOptions = {},
): Promise<void> {
  await walkAsync(root, '', async (rel, full, entry) => {
    if (options.signal?.aborted) throw abortError();
    if (!entry.isFile() || entry.name.startsWith('.') || detectFormat(rel) !== 'md') return;
    await fn(rel, full);
  }, options);
}

/** Junk OS files hidden from the workspace, matching Finder and Explorer.
 *  `Icon\r` stores a macOS custom folder icon (Google Drive sets one on every
 *  synced folder). `desktop.ini` and `Thumbs.db` hold Explorer folder settings
 *  and thumbnail caches, and `~$` files are Office's lock for an open document.
 *  Windows names compare case-insensitively. Workspace directory visibility
 *  belongs to `workspaceDirectoryEntries`; retrieval walks skip dot-directories. */
const HIDDEN_OS_FILES = new Set<string>([
  '.DS_Store',
  'Icon\r',
]);
const HIDDEN_WINDOWS_FILES = new Set<string>(['desktop.ini', 'thumbs.db', 'ehthumbs.db']);
// The prefix alone is a valid ordinary filename, including Markdown drafts.
const OFFICE_LOCK_FILE = /^~\$.*\.(?:doc[xm]?|dot[xm]?|xls[xmb]?|xlt[xm]?|ppt[xm]?|pps[xm]?|pot[xm]?)$/i;

function isOsJunkFile(name: string): boolean {
  return HIDDEN_OS_FILES.has(name) || HIDDEN_WINDOWS_FILES.has(name.toLowerCase()) || OFFICE_LOCK_FILE.test(name);
}

/** A Windows drive root holds the recycle bin and restore data; neither is
 *  project content, and the recycle bin would surface deleted documents. */
const WINDOWS_SYSTEM_DIRS = new Set<string>(['$recycle.bin', 'system volume information']);

function isOsSystemDir(name: string): boolean {
  return WINDOWS_SYSTEM_DIRS.has(name.toLowerCase());
}

async function walkAsync(
  dir: string,
  prefix: string,
  fn: (rel: string, full: string, ent: fs.Dirent) => Promise<void>,
  options: MarkdownWalkOptions = {},
): Promise<void> {
  if (options.signal?.aborted) throw abortError();
  let entries: fs.Dirent[];
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
  catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // A disappeared subdirectory may be a real deletion, whereas a missing
    // project root means the folder itself went offline — match source-walk.ts.
    if (code !== 'ENOENT' || prefix === '') options.onUnreadableDir?.(prefix, err);
    return;
  }
  if (options.signal?.aborted) throw abortError();
  const noteStems = new Set<string>();
  const legacyDerivedStems = new Set<string>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = entry.name.match(/^(.+)\.(md|markdown|html|htm|pdf)$/i);
    if (match) noteStems.add(match[1]);
    const source = entry.name.match(LEGACY_DERIVED_SOURCE_RE);
    if (source) legacyDerivedStems.add(source[1]);
  }
  for (const entry of entries) {
    if (options.signal?.aborted) throw abortError();
    if (isCloudPlaceholderName(entry.name)) continue;
    if (entry.isDirectory() && isHiddenDirName(entry.name)) continue;
    if (entry.isFile() && isOsJunkFile(entry.name)) continue;
    if (entry.isDirectory() && isOsSystemDir(entry.name)) continue;
    if (entry.isDirectory() && isIndexExcludedDirName(entry.name)) continue;
    if (entry.isFile() && entry.name.startsWith('.')) {
      if (isDerivedScratchName(entry.name)) continue;
      if (isDerivedNoteName(entry.name)) continue;
      if (isLegacyDerivedNoteName(entry.name, legacyDerivedStems)) continue;
    }
    if (entry.isDirectory() && entry.name.endsWith('_files')) {
      const stem = entry.name.slice(0, -'_files'.length);
      if (noteStems.has(stem) || stem.startsWith('.')) continue;
    }
    if (entry.isDirectory() && isDerivedScratchName(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    await fn(rel, full, entry);
    if (entry.isDirectory()) await walkAsync(full, rel, fn, options);
  }
}

function isLegacyDerivedNoteName(name: string, sourceStems: Set<string>): boolean {
  const m = name.match(/^\.([^/]+)\.(md|markdown|html|htm)$/i);
  if (!m) return false;
  const stem = m[1];
  if (LEGACY_DERIVED_STEM_RE.test(stem)) return false;
  return sourceStems.has(stem);
}

function isDerivedScratchName(name: string): boolean {
  return /^\.\.?[^/]+_files\.(?:tmp|batch)-/i.test(name)
    || /^\.[^/]+\.pdf\.md\.tmp-/i.test(name)
    || /^\.[^/]+\.pdf\.md\.batches$/i.test(name);
}
