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
import {
  createEventLoopYielder,
  isCloudPlaceholderName,
  isIndexExcludedDirName,
} from './indexable.ts';

export interface UnreadableSourceDirectory {
  path: string;
  code: 'EACCES' | 'EPERM';
}

export interface DiscoveryWalkState {
  maybeYield: () => Promise<void> | undefined;
  onUnreadableDirectory?: (directory: UnreadableSourceDirectory) => void;
  root?: string;
  signal?: AbortSignal;
}

export async function walkSources(
  dir: string,
  prefix: string,
  matches: (name: string) => boolean,
  fn: (rel: string, full: string) => void | Promise<void>,
  state: DiscoveryWalkState = { maybeYield: createEventLoopYielder() },
): Promise<void> {
  state.signal?.throwIfAborted();
  if (!prefix) state.root = dir;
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
    const wait = state.maybeYield();
    if (wait) {
      await wait;
      state.signal?.throwIfAborted();
    }
    if (isCloudPlaceholderName(e.name)) continue;
    // Match the sidebar project-directory policy so opening a code checkout
    // never walks dependency caches or dot-directories.
    if (e.name.startsWith('.')) continue;
    if (e.isDirectory() && isIndexExcludedDirName(e.name)) continue;
    if (e.isDirectory() && e.name.endsWith('_files')) continue;
    const full = path.join(dir, e.name);
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) await walkSources(full, rel, matches, fn, state);
    else if (e.isFile() && matches(e.name)) {
      const pending = fn(rel, full);
      if (pending) await pending;
      state.signal?.throwIfAborted();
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
): Promise<string[]> {
  signal?.throwIfAborted();
  const candidates: string[] = [];
  await walkSources(folderAbs, '', matches, (_rel, abs) => { candidates.push(abs); }, {
    maybeYield: createEventLoopYielder(),
    onUnreadableDirectory,
    signal,
  });
  signal?.throwIfAborted();
  return candidates;
}
