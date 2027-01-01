/**
 * Shared, cancellable, event-loop-yielding project directory traversal.
 *
 * Kept independent of `conversion.ts` so direct keyword retrieval (`retrieval/grep.ts`),
 * folder discovery (`sync.ts`), and background conversion discovery share one
 * exclusion and unreadable-subtree policy without coupling retrieval to the
 * conversion scheduler.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileCapabilitiesForPath } from '../shared/file-formats.ts';
import { isKnownBinaryFile } from './format.ts';
import {
  createEventLoopYielder,
  isCloudPlaceholderName,
  isIndexExcludedDirName,
} from './indexable.ts';

export interface UnreadableSourceDirectory {
  path: string;
  code: 'EACCES' | 'EPERM';
}

interface WalkFormatCounts {
  direct_text: number;
  delimited: number;
  spreadsheet: number;
  pdf: number;
  docx: number;
  pptx: number;
  image: number;
  audio_video: number;
  other_text: number;
  other_binary: number;
}

export interface SourceWalkStats {
  totalVisibleFiles: number;
  byFormat: WalkFormatCounts;
  excludedDirsSkipped: number;
  sampleExcludedDirs: string[];
  symlinkSkipped: number;
  cloudPlaceholderSkipped: number;
  budgetExceeded: boolean;
}

export interface SourceWalkBudget {
  maxEntries: number;
  maxElapsedMs: number;
}

export function createSourceWalkStats(): SourceWalkStats {
  return {
    totalVisibleFiles: 0,
    byFormat: {
      direct_text: 0,
      delimited: 0,
      spreadsheet: 0,
      pdf: 0,
      docx: 0,
      pptx: 0,
      image: 0,
      audio_video: 0,
      other_text: 0,
      other_binary: 0,
    },
    excludedDirsSkipped: 0,
    sampleExcludedDirs: [],
    symlinkSkipped: 0,
    cloudPlaceholderSkipped: 0,
    budgetExceeded: false,
  };
}

function classifyVisibleFileFormat(name: string): keyof WalkFormatCounts {
  const capability = fileCapabilitiesForPath(name);
  if (capability) {
    switch (capability.id) {
      case 'markdown':
      case 'html':
      case 'json':
      case 'plain-text':
      case 'subtitle':
        return 'direct_text';
      case 'delimited':
        return 'delimited';
      case 'spreadsheet':
        return 'spreadsheet';
      case 'pdf':
        return 'pdf';
      case 'docx':
        return 'docx';
      case 'pptx':
        return 'pptx';
      case 'image':
        return 'image';
      case 'audio-video':
        return 'audio_video';
    }
  }
  return isKnownBinaryFile(name) ? 'other_binary' : 'other_text';
}

export interface DiscoveryWalkState {
  budget?: SourceWalkBudget;
  budgetExceeded?: boolean;
  entriesVisited?: number;
  maybeYield: () => Promise<void> | undefined;
  onUnreadableDirectory?: (directory: UnreadableSourceDirectory) => void;
  root?: string;
  signal?: AbortSignal;
  startedAt?: number;
  stats?: SourceWalkStats;
}

function hitWalkBudget(state: DiscoveryWalkState): boolean {
  if (state.budgetExceeded) return true;
  const budget = state.budget;
  if (!budget) return false;
  const entries = state.entriesVisited ?? 0;
  const elapsed = state.startedAt === undefined ? 0 : performance.now() - state.startedAt;
  if (entries >= budget.maxEntries || elapsed >= budget.maxElapsedMs) {
    state.budgetExceeded = true;
    if (state.stats) state.stats.budgetExceeded = true;
    return true;
  }
  return false;
}

export async function walkSources(
  dir: string,
  prefix: string,
  matches: (name: string) => boolean,
  fn: (rel: string, full: string) => void | Promise<void>,
  state: DiscoveryWalkState = { maybeYield: createEventLoopYielder() },
): Promise<void> {
  state.signal?.throwIfAborted();
  if (!prefix) {
    state.root = dir;
    if (state.startedAt === undefined) state.startedAt = performance.now();
  }
  if (hitWalkBudget(state)) return;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
    state.signal?.throwIfAborted();
  } catch (err: unknown) {
    if (state.signal?.aborted) state.signal.throwIfAborted();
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
    state.signal?.throwIfAborted();
    if (hitWalkBudget(state)) return;
    state.entriesVisited = (state.entriesVisited ?? 0) + 1;
    const wait = state.maybeYield();
    if (wait) {
      await wait;
      state.signal?.throwIfAborted();
      if (hitWalkBudget(state)) return;
    }
    if (isCloudPlaceholderName(e.name)) {
      if (state.stats) state.stats.cloudPlaceholderSkipped += 1;
      continue;
    }
    // Match the sidebar project-directory policy so opening a code checkout
    // never walks dependency caches or dot-directories.
    if (e.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isSymbolicLink()) {
      if (state.stats) state.stats.symlinkSkipped += 1;
      continue;
    }
    if (e.isDirectory() && (isIndexExcludedDirName(e.name) || e.name.endsWith('_files'))) {
      if (state.stats) {
        state.stats.excludedDirsSkipped += 1;
        if (state.stats.sampleExcludedDirs.length < 5) state.stats.sampleExcludedDirs.push(rel);
      }
      continue;
    }
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      await walkSources(full, rel, matches, fn, state);
      if (state.budgetExceeded) return;
    } else if (e.isFile()) {
      if (state.stats) {
        state.stats.totalVisibleFiles += 1;
        state.stats.byFormat[classifyVisibleFileFormat(e.name)] += 1;
      }
      if (matches(e.name)) {
        const pending = fn(rel, full);
        if (pending) await pending;
        state.signal?.throwIfAborted();
      }
    }
  }
}

/** Collect candidate files through the shared yielding traversal and exclusion
 * policy. A caller may opt into partial scans only by handling unreadable
 * child directories and preserving their state. */
export async function collectSourceCandidates(
  folderAbs: string,
  matches: (name: string) => boolean,
  onUnreadableDirectory?: (directory: UnreadableSourceDirectory) => void,
  signal?: AbortSignal,
  stats?: SourceWalkStats,
  budget?: SourceWalkBudget,
): Promise<string[]> {
  signal?.throwIfAborted();
  const candidates: string[] = [];
  await walkSources(folderAbs, '', matches, (_rel, abs) => { candidates.push(abs); }, {
    ...(budget ? { budget } : {}),
    maybeYield: createEventLoopYielder(),
    onUnreadableDirectory,
    signal,
    ...(stats ? { stats } : {}),
  });
  signal?.throwIfAborted();
  return candidates;
}
