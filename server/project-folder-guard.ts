/**
 * Advisory pre-entry inspection for newly chosen project folders.
 *
 * StashBase treats one folder as one project. Before opening an unregistered
 * folder via the picker or drag-and-drop, this module checks two things:
 * 1. Whether the folder is a broad system, volume, home, or top-level personal
 *    directory (zero-I/O path check, so selecting `~` never triggers macOS TCC
 *    prompts or scans a whole disk).
 * 2. Whether the folder contains an unusually large visible tree or takes
 *    excessive time to traverse, using a bounded-concurrency breadth-first
 *    probe that stops at the entry threshold or wall-clock budget.
 *
 * Already-registered projects skip inspection, and unreadable or missing paths
 * fail open so advisory warnings never hard-block a legitimate folder open.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectFolderScopeWarning } from '../shared/protocols/http/project.ts';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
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

const LARGE_FOLDER_ENTRY_THRESHOLD = RUNTIME_BUDGETS.projectInspection.largeFolderEntryThreshold;
const INSPECT_TIME_BUDGET_MS = RUNTIME_BUDGETS.projectInspection.timeBudgetMs;
const INSPECT_TIMEOUT_MIN_ENTRIES = RUNTIME_BUDGETS.projectInspection.timeoutMinEntries;
const INSPECT_CONCURRENCY = RUNTIME_BUDGETS.projectInspection.concurrency;

const HOME_BUCKET_NAMES = [
  'Desktop',
  'Documents',
  'Downloads',
  'Dropbox',
  'Google Drive',
  'iCloud Drive',
  'Movies',
  'Music',
  'OneDrive',
  'Pictures',
  'Videos',
] as const;

const HOME_SYSTEM_BUCKET_NAMES = [
  'Applications',
  'Library',
] as const;

const WINDOWS_HOME_SYSTEM_BUCKET_NAMES = [
  'AppData',
] as const;

const SUGGESTED_PERSONAL_FOLDER_NAMES = [
  'Downloads',
  'Desktop',
  'Documents',
] as const;

const WINDOWS_ONEDRIVE_PERSONAL_BUCKETS = new Set([
  'desktop',
  'documents',
  'downloads',
  'music',
  'pictures',
  'videos',
]);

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
  '$Recycle.Bin',
  'Program Files',
  'Program Files (x86)',
  'ProgramData',
  'System Volume Information',
  'Users',
  'Windows',
] as const;

const OS_SYSTEM_DIR_NAMES = new Set([
  '$recycle.bin',
  'system volume information',
]);

function stripTrailingSlash(p: string): string {
  if (p === '/' || /^[A-Za-z]:\/$/.test(p)) return p;
  return p.replace(/\/+$/, '');
}

export type BroadRootKind = 'system-or-home' | 'personal-bucket' | null;

/** Distinguishes OS/volume/home roots (hard-refused for recursive copies)
 *  from top-level personal buckets like Documents/Downloads (advisory warning). */
export function classifyBroadRootFolder(
  rawPath: string,
  options: { homeDir?: string; platform?: FilesystemPlatform } = {},
): BroadRootKind {
  const platform = options.platform ?? filesystemPath.platform;
  const fsPath = platform === filesystemPath.platform ? filesystemPath : createFilesystemPath({ platform });
  const abs = stripTrailingSlash(fsPath.absolute(rawPath));
  const normalize = (value: string) => {
    const clean = stripTrailingSlash(fsPath.absolute(value));
    return platform === 'posix' ? clean : clean.toLowerCase();
  };
  const candidate = normalize(abs);

  if (platform === 'win32') {
    if (/^[a-z]:\/$/i.test(candidate)) return 'system-or-home';
    const driveMatch = /^([a-z]:)\/(.+)$/i.exec(candidate);
    if (driveMatch) {
      const suffix = driveMatch[2]!;
      if (WINDOWS_SYSTEM_ROOT_SUFFIXES.some((name) => name.toLowerCase() === suffix)) {
        return 'system-or-home';
      }
    }
  } else {
    if (candidate === '/') return 'system-or-home';
    if (POSIX_SYSTEM_ROOTS.some((root) => normalize(root) === candidate)) return 'system-or-home';
    // Exact macOS external/network volume root: /Volumes/<volume>, never subfolders.
    if (platform === 'darwin' && /^\/volumes\/[^/]+$/i.test(candidate)) return 'system-or-home';
  }

  const rawHome = options.homeDir ?? os.homedir();
  if (rawHome && fsPath.isAbsolute(rawHome)) {
    const home = fsPath.absolute(rawHome);
    const normalizedHome = normalize(home);
    if (normalizedHome === candidate) return 'system-or-home';
    for (const systemBucket of HOME_SYSTEM_BUCKET_NAMES) {
      if (normalize(fsPath.join(home, systemBucket)) === candidate) return 'system-or-home';
    }
    if (platform === 'win32') {
      for (const systemBucket of WINDOWS_HOME_SYSTEM_BUCKET_NAMES) {
        if (normalize(fsPath.join(home, systemBucket)) === candidate) return 'system-or-home';
      }
    }
    for (const bucket of HOME_BUCKET_NAMES) {
      if (normalize(fsPath.join(home, bucket)) === candidate) return 'personal-bucket';
    }
    if (platform === 'win32') {
      // Windows personal/org OneDrive roots (`OneDrive - Company`) and the
      // redirected top-level Desktop/Documents/Pictures buckets inside them.
      if (candidate.startsWith(`${normalizedHome}/`)) {
        const relative = candidate.slice(normalizedHome.length + 1);
        const segments = relative.split('/').filter(Boolean);
        if (segments.length >= 1 && /^onedrive(?:\s*-.*)?$/i.test(segments[0]!)) {
          if (segments.length === 1) return 'personal-bucket';
          if (segments.length === 2 && WINDOWS_ONEDRIVE_PERSONAL_BUCKETS.has(segments[1]!)) {
            return 'personal-bucket';
          }
        }
      }
    }
    if (platform === 'darwin') {
      const iCloudRoot = fsPath.join(home, 'Library/Mobile Documents/com~apple~CloudDocs');
      if (normalize(iCloudRoot) === candidate) return 'personal-bucket';
    }
  }

  return null;
}

export function isBroadRootFolder(
  rawPath: string,
  options: { homeDir?: string; platform?: FilesystemPlatform } = {},
): boolean {
  return classifyBroadRootFolder(rawPath, options) !== null;
}

type FolderScopeInspectOutcome =
  | 'clear'
  | 'broad_root'
  | 'large_folder'
  | 'slow_folder'
  | 'skipped_registered'
  | 'failed_open';

export interface ProjectFolderInspectResult {
  bucketKind?: 'personal_bucket';
  elapsedMs: number;
  outcome: FolderScopeInspectOutcome;
  warning: ProjectFolderScopeWarning | null;
}

export interface ProjectFolderGuardDeps {
  concurrency?: number;
  entryThreshold?: number;
  homeDir?: () => string;
  isRegistered?: (absPath: string) => Promise<boolean>;
  now?: () => number;
  platform?: FilesystemPlatform;
  timeBudgetMs?: number;
  timeoutMinEntries?: number;
}

export type FolderSizeProbeOutcome =
  | { outcome: 'clear'; count: number }
  | { outcome: 'large_folder'; count: number; entryThreshold?: number }
  | { outcome: 'slow_folder'; count: number }
  | { outcome: 'aborted'; count: number };

/** Bounded-concurrency breadth-first probe shared by folder open and folder
 *  import guards. Stops as soon as `entryThreshold` or `timeBudgetMs` is hit. */
export async function inspectFolderTreeSize(
  abs: string,
  deps: Pick<
    ProjectFolderGuardDeps,
    'concurrency' | 'entryThreshold' | 'now' | 'timeBudgetMs' | 'timeoutMinEntries'
  > = {},
  signal?: AbortSignal,
): Promise<FolderSizeProbeOutcome> {
  const now = deps.now ?? (() => performance.now());
  const entryThreshold = deps.entryThreshold ?? LARGE_FOLDER_ENTRY_THRESHOLD;
  const timeBudgetMs = deps.timeBudgetMs ?? INSPECT_TIME_BUDGET_MS;
  const timeoutMinEntries = deps.timeoutMinEntries ?? INSPECT_TIMEOUT_MIN_ENTRIES;
  const concurrency = Math.max(1, deps.concurrency ?? INSPECT_CONCURRENCY);
  const probeStarted = now();
  const maybeYield = createEventLoopYielder();

  const queue: string[] = [abs];
  let cursor = 0;
  let count = 0;
  let hitThreshold = false;
  let timedOut = false;

  await new Promise<void>((resolve) => {
    let active = 0;
    let settled = false;

    const done = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', done);
      resolve();
    };

    if (signal) {
      if (signal.aborted) {
        done();
        return;
      }
      signal.addEventListener('abort', done, { once: true });
    }

    const scanDir = async (dir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (let i = 0; i < entries.length; i += 1) {
        if (settled || signal?.aborted) return;
        const entry = entries[i]!;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (
            isHiddenDirName(entry.name)
            || isIndexExcludedDirName(entry.name)
            || OS_SYSTEM_DIR_NAMES.has(entry.name.toLowerCase())
          ) {
            continue;
          }
          count += 1;
          if (count > entryThreshold) {
            hitThreshold = true;
            done();
            return;
          }
          queue.push(path.join(dir, entry.name));
        } else {
          count += 1;
          if (count > entryThreshold) {
            hitThreshold = true;
            done();
            return;
          }
        }
        const wait = maybeYield();
        if (wait) {
          await wait;
          if (settled || signal?.aborted) return;
          if (now() - probeStarted >= timeBudgetMs) {
            const hasRemaining = cursor < queue.length || i < entries.length - 1 || active > 1;
            if (hasRemaining) {
              timedOut = true;
              done();
              return;
            }
          }
        }
      }

      if (!settled && !signal?.aborted && now() - probeStarted >= timeBudgetMs) {
        const hasRemaining = cursor < queue.length || active > 1;
        if (hasRemaining) {
          timedOut = true;
          done();
        }
      }
    };

    const pump = () => {
      if (settled) return;
      if (signal?.aborted) {
        done();
        return;
      }
      while (active < concurrency && cursor < queue.length && !settled) {
        if (cursor > 0 && now() - probeStarted >= timeBudgetMs) {
          timedOut = true;
          done();
          return;
        }
        const dir = queue[cursor++]!;
        active += 1;
        void scanDir(dir).finally(() => {
          active -= 1;
          if (settled) return;
          if (cursor < queue.length) pump();
          else if (active === 0) done();
        });
      }
      if (active === 0 && cursor >= queue.length) done();
    };

    pump();
  });

  if (signal?.aborted) return { outcome: 'aborted', count };
  if (hitThreshold) return { outcome: 'large_folder', count, entryThreshold };
  if (timedOut) {
    return count >= timeoutMinEntries
      ? { outcome: 'large_folder', count }
      : { outcome: 'slow_folder', count };
  }
  return { outcome: 'clear', count };
}

async function suggestedPersonalFolders(
  homeDir: string,
  platform: FilesystemPlatform,
  excludeAbs: string,
  signal?: AbortSignal,
): Promise<Array<{ name: string; path: string }>> {
  const fsPath = platform === filesystemPath.platform ? filesystemPath : createFilesystemPath({ platform });
  if (!homeDir || !fsPath.isAbsolute(homeDir)) return [];
  const home = fsPath.absolute(homeDir);
  const excludeNorm = platform === 'posix'
    ? stripTrailingSlash(fsPath.absolute(excludeAbs))
    : stripTrailingSlash(fsPath.absolute(excludeAbs)).toLowerCase();
  const suggestions: Array<{ name: string; path: string }> = [];
  for (const name of SUGGESTED_PERSONAL_FOLDER_NAMES) {
    if (signal?.aborted) break;
    const candidate = fsPath.join(home, name);
    const candidateNorm = platform === 'posix'
      ? stripTrailingSlash(candidate)
      : stripTrailingSlash(candidate).toLowerCase();
    if (candidateNorm === excludeNorm) continue;
    const stat = await fs.promises.stat(candidate).catch(() => null);
    if (stat?.isDirectory()) {
      suggestions.push({ name, path: candidate });
    }
  }
  return suggestions;
}

export async function inspectProjectFolderEntry(
  rawPath: string,
  deps: ProjectFolderGuardDeps = {},
  signal?: AbortSignal,
): Promise<ProjectFolderInspectResult> {
  const now = deps.now ?? (() => performance.now());
  const started = now();
  const finishResult = (
    outcome: FolderScopeInspectOutcome,
    warning: ProjectFolderScopeWarning | null,
    bucketKind?: 'personal_bucket',
  ): ProjectFolderInspectResult => ({
    ...(bucketKind ? { bucketKind } : {}),
    elapsedMs: Math.max(0, Math.round(now() - started)),
    outcome,
    warning,
  });

  if (signal?.aborted) return finishResult('failed_open', null);
  let abs: string;
  try {
    abs = filesystemPath.absolute(rawPath);
  } catch {
    return finishResult('failed_open', null);
  }

  const isRegistered =
    deps.isRegistered ?? (async (candidate) => (await exactConfiguredProjectRootAsync(candidate)) !== null);
  if (await isRegistered(abs)) return finishResult('skipped_registered', null);
  if (signal?.aborted) return finishResult('failed_open', null);

  const stat = await fs.promises.stat(abs).catch(() => null);
  if (!stat?.isDirectory()) return finishResult('failed_open', null);
  if (signal?.aborted) return finishResult('failed_open', null);

  const homeDir = deps.homeDir?.() ?? os.homedir();
  const platform = deps.platform ?? filesystemPath.platform;
  const absKind = classifyBroadRootFolder(abs, { homeDir, platform });
  const real = absKind ? null : await fs.promises.realpath(abs).catch(() => null);
  const broadKind = absKind ?? (real ? classifyBroadRootFolder(real, { homeDir, platform }) : null);
  if (broadKind === 'system-or-home') {
    const suggested = await suggestedPersonalFolders(homeDir, platform, abs, signal);
    if (signal?.aborted) return finishResult('failed_open', null);
    return finishResult('broad_root', {
      kind: 'broad-root',
      ...(suggested.length > 0 ? { suggestedFolders: suggested } : {}),
    });
  }
  return finishResult('clear', null, broadKind === 'personal-bucket' ? 'personal_bucket' : undefined);
}
