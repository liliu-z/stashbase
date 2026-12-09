/**
 * Advisory pre-entry inspection for newly chosen project folders.
 *
 * StashBase treats one folder as one project. Before opening an unregistered
 * folder via the picker or drag-and-drop, this module checks two things:
 * 1. Whether the folder is a broad system, volume, home, or top-level personal
 *    directory (zero-I/O path check, so selecting `~` never triggers macOS TCC
 *    prompts or scans a whole disk).
 * 2. Whether the folder contains an unusually large visible tree, using a
 *    bounded breadth-first probe that stops immediately at the entry threshold
 *    or wall-clock budget.
 *
 * Already-registered projects skip inspection, and unreadable or ambiguous
 * probes fail open so advisory warnings never block a legitimate folder open.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectFolderScopeWarning } from '../shared/protocols/http/project.ts';
import {
  createFilesystemPath,
  filesystemPath,
  type FilesystemPlatform,
} from './filesystem-path.ts';
import { exactConfiguredProjectRootAsync } from './folder.ts';
import {
  createEventLoopYielder,
  isHiddenDirName,
  isIndexExcludedDirName,
} from './indexable.ts';

const LARGE_FOLDER_ENTRY_THRESHOLD = 3_000;
const INSPECT_TIME_BUDGET_MS = 200;
const INSPECT_TIMEOUT_MIN_ENTRIES = 500;

const HOME_BUCKET_NAMES = [
  'Applications',
  'Desktop',
  'Documents',
  'Downloads',
  'Dropbox',
  'Google Drive',
  'iCloud Drive',
  'Library',
  'Movies',
  'Music',
  'OneDrive',
  'Pictures',
  'Videos',
] as const;

const POSIX_SYSTEM_ROOTS = [
  '/Applications',
  '/Library',
  '/System',
  '/Users',
  '/Volumes',
  '/etc',
  '/home',
  '/tmp',
  '/usr',
  '/var',
] as const;

const WINDOWS_SYSTEM_ROOT_SUFFIXES = [
  'Program Files',
  'Program Files (x86)',
  'ProgramData',
  'Users',
  'Windows',
] as const;

function stripTrailingSlash(p: string): string {
  if (p === '/' || /^[A-Za-z]:\/$/.test(p)) return p;
  return p.replace(/\/+$/, '');
}

export function isBroadRootFolder(
  rawPath: string,
  options: { homeDir?: string; platform?: FilesystemPlatform } = {},
): boolean {
  const platform = options.platform ?? filesystemPath.platform;
  const fsPath = platform === filesystemPath.platform ? filesystemPath : createFilesystemPath({ platform });
  const abs = stripTrailingSlash(fsPath.absolute(rawPath));
  const normalize = (value: string) => {
    const clean = stripTrailingSlash(fsPath.absolute(value));
    return platform === 'posix' ? clean : clean.toLowerCase();
  };
  const candidate = normalize(abs);

  if (platform === 'win32') {
    if (/^[a-z]:\/$/i.test(candidate)) return true;
    const driveMatch = /^([a-z]:)\/(.+)$/i.exec(candidate);
    if (driveMatch) {
      const suffix = driveMatch[2]!;
      if (WINDOWS_SYSTEM_ROOT_SUFFIXES.some((name) => name.toLowerCase() === suffix)) {
        return true;
      }
    }
  } else {
    if (candidate === '/') return true;
    if (POSIX_SYSTEM_ROOTS.some((root) => normalize(root) === candidate)) return true;
    // Exact macOS external/network volume root: /Volumes/<volume>, never subfolders.
    if (platform === 'darwin' && /^\/volumes\/[^/]+$/i.test(candidate)) return true;
  }

  const rawHome = options.homeDir ?? os.homedir();
  if (rawHome && fsPath.isAbsolute(rawHome)) {
    const home = fsPath.absolute(rawHome);
    if (normalize(home) === candidate) return true;
    for (const bucket of HOME_BUCKET_NAMES) {
      if (normalize(fsPath.join(home, bucket)) === candidate) return true;
    }
    if (platform === 'darwin') {
      const iCloudRoot = fsPath.join(home, 'Library/Mobile Documents/com~apple~CloudDocs');
      if (normalize(iCloudRoot) === candidate) return true;
    }
  }

  return false;
}

export interface ProjectFolderGuardDeps {
  entryThreshold?: number;
  homeDir?: () => string;
  isRegistered?: (absPath: string) => Promise<boolean>;
  now?: () => number;
  platform?: FilesystemPlatform;
  timeBudgetMs?: number;
  timeoutMinEntries?: number;
}

export async function inspectProjectFolderEntry(
  rawPath: string,
  deps: ProjectFolderGuardDeps = {},
  signal?: AbortSignal,
): Promise<{ warning: ProjectFolderScopeWarning | null }> {
  if (signal?.aborted) return { warning: null };
  let abs: string;
  try {
    abs = filesystemPath.absolute(rawPath);
  } catch {
    return { warning: null };
  }

  const isRegistered =
    deps.isRegistered ?? (async (candidate) => (await exactConfiguredProjectRootAsync(candidate)) !== null);
  if (await isRegistered(abs)) return { warning: null };
  if (signal?.aborted) return { warning: null };

  const stat = await fs.promises.stat(abs).catch(() => null);
  if (!stat?.isDirectory()) return { warning: null };
  if (signal?.aborted) return { warning: null };

  const homeDir = deps.homeDir?.() ?? os.homedir();
  const platform = deps.platform ?? filesystemPath.platform;
  if (isBroadRootFolder(abs, { homeDir, platform })) {
    return { warning: { kind: 'broad-root' } };
  }
  const real = await fs.promises.realpath(abs).catch(() => null);
  if (real && isBroadRootFolder(real, { homeDir, platform })) {
    return { warning: { kind: 'broad-root' } };
  }

  const entryThreshold = deps.entryThreshold ?? LARGE_FOLDER_ENTRY_THRESHOLD;
  const timeBudgetMs = deps.timeBudgetMs ?? INSPECT_TIME_BUDGET_MS;
  const timeoutMinEntries = deps.timeoutMinEntries ?? INSPECT_TIMEOUT_MIN_ENTRIES;
  const now = deps.now ?? (() => performance.now());
  const started = now();
  const maybeYield = createEventLoopYielder();

  const queue: string[] = [abs];
  let count = 0;

  while (queue.length > 0) {
    if (signal?.aborted) return { warning: null };
    if (now() - started >= timeBudgetMs) {
      return count >= timeoutMinEntries ? { warning: { kind: 'large-folder' } } : { warning: null };
    }

    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (signal?.aborted) return { warning: null };
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (isHiddenDirName(entry.name) || isIndexExcludedDirName(entry.name)) continue;
        count += 1;
        if (count > entryThreshold) {
          return { warning: { entryThreshold, kind: 'large-folder' } };
        }
        queue.push(path.join(dir, entry.name));
      } else {
        count += 1;
        if (count > entryThreshold) {
          return { warning: { entryThreshold, kind: 'large-folder' } };
        }
      }
      const wait = maybeYield();
      if (wait) await wait;
      if (now() - started >= timeBudgetMs) {
        const hasRemaining = queue.length > 0 || i < entries.length - 1;
        return hasRemaining && count >= timeoutMinEntries
          ? { warning: { kind: 'large-folder' } }
          : { warning: null };
      }
    }
  }

  return { warning: null };
}
