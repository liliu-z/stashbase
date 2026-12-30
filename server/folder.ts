/**
 * Folder registry, window context, and folder-home management.
 *
 * Persistence reuses `app-config.ts`'s `~/.stashbase/config.json`
 * primitives for project membership; credentials and user preferences
 * (API keys, terminal CLI) live in app-config.ts entirely.
 *
 * The currently-open folder is in-memory only — server restart goes
 * back to the welcome screen. Other modules subscribe to switches via
 * `onSwitch()`.
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { identifyRootAsync, withinIoBudget } from './cloud-upload/root-identity.ts';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { logger } from './log.ts';
import { hasLocalSyncListener, localSyncEnabled, localSyncProjectRemoved, wakeLocalSync } from './file-sync/events.ts';
import { fileSyncDirectory } from './local-data.ts';
import { HttpError } from './http-error.ts';
import { filesystemPath } from './filesystem-path.ts';
import { projectRegistrySnapshotSchema, type ProjectRegistrySnapshotWire } from '../shared/protocols/http/project.ts';
import { validateFolderName as validatePortableFolderName } from '../shared/folder-name.ts';
import {
  isTransientWindowsConfigLockError,
  readAppConfig as readConfig,
  readAppConfigAsync as readConfigAsync,
  readAppConfigStrict as readConfigStrict,
  writeAppConfigStrict as writeConfigStrict,
  type RecentFolder,
  type SyncProjectRemoval,
} from './app-config.ts';

// Type re-exports so existing `from './folder.ts'` type imports keep
// working; the values live in app-config.ts.
export type { RecentFolder } from './app-config.ts';

const log = logger('folder');

export const WINDOW_ID_HEADER = 'x-stashbase-window-id';

const DEFAULT_WINDOW_ID = 'default';
const MAX_RETIRED_WINDOW_IDS = 2048;
const WINDOWS_CONFIG_LOCK_RETRY_DELAYS_MS = [500, 1000];
const requestWindow = new AsyncLocalStorage<string>();
const requestFolderRoot = new AsyncLocalStorage<string>();
const currentFolders = new Map<string, string>();
// Binding revisions protect reads; open intents separately order pending writes.
const windowFolderVersions = new Map<string, object>();
const windowOpenIntents = new Map<string, object>();
const retiredWindowIds = new Map<string, number>();
const recentlyClearedWindows = new Map<string, number>();
const removingFolders = new Map<string, string>();
const switchListeners: Array<(newRoot: string, windowId: string) => void> = [];
const closeListeners: Array<(oldRoot: string, windowId: string) => void> = [];

export function runWithWindowId<T>(windowId: string | null | undefined, fn: () => T): T {
  return requestWindow.run(normalizeWindowId(windowId), fn);
}

function notifySwitchListeners(newRoot: string, windowId: string): void {
  setImmediate(() => {
    for (const fn of switchListeners) {
      try { fn(newRoot, windowId); } catch (err) {
        log.error(`switch listener threw:`, err);
      }
    }
  });
}

export function notifyFolderSwitch(newRoot: string, windowId = currentWindowId()): void {
  notifySwitchListeners(newRoot, normalizeWindowId(windowId));
}

/** Run a backend operation against an explicit **absolute** folder root
 *  (a member of "Your Folders", which can live anywhere on disk), without
 *  touching any real window binding. Stored in its own `AsyncLocalStorage` so
 *  long shared path prefixes never collide with bounded window ids. */
export async function runWithFolderRoot<T>(
  absRoot: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  const root = await resolveFolderRootAsync(absRoot);
  return requestFolderRoot.run(root, fn);
}

export function currentWindowId(): string {
  return requestWindow.getStore() ?? DEFAULT_WINDOW_ID;
}

/** Absolute POSIX roots of every member folder ("Your Folders"). The MCP
 *  layer scopes file/search ops to these — a path must live under one. */
export function registeredFolderRoots(): string[] {
  return getRecentFolders().map((r) => filesystemPath.absolute(r.path));
}

export async function registeredFolderRootsAsync(): Promise<string[]> {
  return (await getRecentFoldersAsync()).map((r) => filesystemPath.absolute(r.path));
}

/** Durable membership only; each caller must check its chosen project's
 * availability. Enumerating membership must not probe unrelated mounts. */
export async function configuredFolderRootsAsync(): Promise<string[]> {
  return ((await readConfigAsync()).recentFolders ?? []).flatMap((member) => {
    if (typeof member?.path !== 'string' || !member.path.trim()) return [];
    try { return [filesystemPath.absolute(member.path)]; }
    catch { return []; }
  });
}

/** Config JSON is external durable input. Keep malformed/legacy empty path
 * values from reaching the strict filesystem-path API; valid path semantics
 * still come exclusively from that module. */
async function storedFolderPathEqualsAsync(value: unknown, target: string): Promise<boolean> {
  if (typeof value !== 'string' || !value.trim()) return false;
  try { return await filesystemPath.equalAsync(value, target); } catch { return false; }
}

/** Return the retained spelling of an available exact project member. */
export async function exactRegisteredFolderRootAsync(abs: string): Promise<string | null> {
  const target = filesystemPath.absolute(abs);
  const roots = await configuredFolderRootsAsync();
  // An exact stored spelling needs no alias probes on other mounted volumes.
  const candidates = roots.includes(target) ? [target, ...roots.filter((root) => root !== target)] : roots;
  for (const root of candidates) {
    if (!await filesystemPath.equalAsync(root, target)) continue;
    try {
      if ((await fs.promises.stat(root)).isDirectory()) return root;
    } catch {
      /* Missing or unreadable members remain registered, not authorized. */
    }
  }
  return null;
}

/** Return the stored spelling of an exact configured member even when its
 * source directory is currently missing. Removal uses this durable view so a
 * moved or deleted folder can still be deliberately forgotten without first
 * recreating it on disk. */
export async function exactConfiguredProjectRootAsync(abs: string): Promise<string | null> {
  const target = filesystemPath.absolute(abs);
  const configured = (readConfigStrict().recentFolders ?? []).map(currentRecentFolder);
  for (const member of configured) {
    if (await storedFolderPathEqualsAsync(member.path, target)) {
      return filesystemPath.absolute(member.path);
    }
  }
  return null;
}

/** Retained nested members keep their own preparation when a parent leaves.
 * Use configured membership, including temporarily missing source folders. */
export async function configuredDescendantProjectRootsAsync(parent: string): Promise<string[]> {
  const roots = (readConfigStrict().recentFolders ?? []).map((member) => filesystemPath.absolute(member.path));
  const nested = await Promise.all(roots.map(async (root) =>
    !await filesystemPath.equalAsync(parent, root) && await filesystemPath.containsAsync(parent, root)));
  return roots.filter((_, index) => nested[index]);
}

/** The member folder (longest-prefix) that contains `abs`, or null when
 *  the path isn't inside any member folder. The longest-prefix rule keeps
 *  nested members (`<root>/foo` and `<root>/foo/bar` both opened) correct. */
export function registeredRootForAbs(abs: string): string | null {
  const target = filesystemPath.absolute(abs);
  let best: string | null = null;
  for (const root of registeredFolderRoots()) {
    if (filesystemPath.contains(root, target)) {
      if (!best || filesystemPath.identity(root).length > filesystemPath.identity(best).length) best = root;
    }
  }
  return best;
}

/** Async request-path equivalent of `registeredRootForAbs()`. */
export async function registeredRootForAbsAsync(abs: string): Promise<string | null> {
  const target = filesystemPath.absolute(abs);
  let best: string | null = null;
  for (const root of await registeredFolderRootsAsync()) {
    if (await filesystemPath.containsAsync(root, target)) {
      if (!best || (await filesystemPath.identityAsync(root)).length > (await filesystemPath.identityAsync(best)).length) {
        best = root;
      }
    }
  }
  return best;
}

/** Resolve a folder reference asynchronously and require an existing directory.
 * Relative references are interpreted beneath the default folder home. */
export async function resolveFolderRootAsync(ref: string): Promise<string> {
  if (typeof ref !== 'string' || !ref.trim()) {
    throw new HttpError('folder reference required', 404, 'FOLDER_NOT_FOUND');
  }
  const root = filesystemPath.absolute(ref, getFolderHome());
  try {
    if ((await fs.promises.stat(root)).isDirectory()) return root;
  } catch {
    /* fall through to the not-found error */
  }
  throw new HttpError('folder not found', 404, 'FOLDER_NOT_FOUND');
}

/** A request's window id: trimmed, bounded, and `default` when absent. */
export function normalizeWindowId(windowId: string | null | undefined): string {
  const raw = typeof windowId === 'string' ? windowId.trim() : '';
  return raw ? raw.slice(0, 128) : DEFAULT_WINDOW_ID;
}

// ---------- Default folder home ----------

/** Absolute path of the **default folder home** — the fixed directory where
 *  "new folder by name" is created. It is
 *  NOT a configurable root, an isolation boundary, or a search scope: each
 *  Folder is its own search scope, and folders are opened in place from
 *  anywhere on disk. There is no UI to change it.
 *  `STASHBASE_FOLDER_HOME` overrides it for tests / power users. */
export function getFolderHome(): string {
  const env = process.env.STASHBASE_FOLDER_HOME;
  if (typeof env === 'string' && env.trim()) return filesystemPath.absolute(env.trim());
  return filesystemPath.join(filesystemPath.absolute(os.homedir()), 'Documents/StashBase');
}

/** Validate a user-supplied folder name. Names must be a single,
 *  cross-platform-safe filename segment: no slashes, no dots-only, no
 *  leading/trailing dot, none of the Windows/FAT-reserved chars
 *  (`< > : " | ? *`), no control chars. Rejecting these here (not just
 *  the macOS-illegal `/`) keeps folders portable to Windows / git /
 *  cloud sync — symmetric with `sanitizeFilename` on the upload path.
 *  Returns null when valid, error message otherwise. */
export function validateFolderName(name: string): string | null {
  return validatePortableFolderName(name);
}

/** Human-facing label for the open folder: relative display text when under
 *  the default home, else the folder basename. null if no folder is open. */
export function getCurrentFolderLabel(): string | null {
  const cs = getCurrentFolder();
  if (!cs) return null;
  const root = getFolderHome();
  const rel = filesystemPath.relative(root, cs);
  if (rel != null && rel !== '') return rel;
  return path.basename(cs) || cs;
}

/** Convert a folder-relative path (`topic/note.md`) to the **absolute
 *  POSIX-spelled source path** that conversion state, prepared text and
 *  search results use, rooted at the currently-open folder
 *  (`getCurrentFolder()`), which may live anywhere on disk. Throws if no
 *  folder is open — every call site should already be inside a request that
 *  has folder context. */
export function toSourcePath(folderRel: string): string {
  const cs = getCurrentFolder();
  if (!cs) throw new Error('no folder open');
  return filesystemPath.join(cs, folderRel);
}

/** Convert an absolute source path back to a path relative to
 *  the currently-open folder, or null if it doesn't fall under it. */
export function fromSourcePath(sourcePath: string): string | null {
  const cs = getCurrentFolder();
  return cs ? filesystemPath.relative(cs, sourcePath) : null;
}

/** Establish the default folder home without adding projects or source files.
 *  Disk availability never changes durable project membership. */
export function ensureFolderHome(): void {
  const root = getFolderHome();
  try {
    fs.mkdirSync(root, { recursive: true });
  } catch (err) {
    log.warn(`failed to create folder home ${root}:`, err);
  }
}

/** Absolute path of the currently open folder, or null if none. */
export function getCurrentFolder(): string | null {
  const scoped = requestFolderRoot.getStore();
  if (scoped !== undefined) return scoped;
  return currentFolders.get(currentWindowId()) ?? null;
}

/** Throws if no folder is open — call this from request handlers that
 *  need folder state. The thrown error carries a `code` so the route
 *  layer can map it to HTTP 412. */
export function requireCurrentFolder(): string {
  const currentFolder = getCurrentFolder();
  if (!currentFolder) {
    throw new HttpError('no folder open', 412, 'NO_FOLDER');
  }
  return currentFolder;
}

function normalizeOpenFolderPath(absPath: string): string {
  if (typeof absPath !== 'string' || !absPath.trim()) throw new Error('path required');
  let expanded = absPath;
  if (expanded === '~') expanded = filesystemPath.absolute(os.homedir());
  else if (expanded.startsWith('~/')) {
    expanded = filesystemPath.join(filesystemPath.absolute(os.homedir()), expanded.slice(2));
  }
  if (!filesystemPath.isAbsolute(expanded)) throw new Error('path must be absolute');
  return filesystemPath.absolute(expanded);
}

function assertWindowOpen(windowId: string): void {
  if (retiredWindowIds.has(windowId)) {
    throw Object.assign(new Error('window is closed'), { code: 'WINDOW_CLOSED', status: 410 });
  }
}

function folderChangedError(): Error {
  return Object.assign(new Error('window folder changed; try again'), { code: 'FOLDER_CHANGED', status: 409 });
}

async function activeProjectFolder(root: string, available = true) {
  let relative: string | null = null;
  if (available) {
    relative = await filesystemPath.relativeAsync(getFolderHome(), root);
  } else {
    try { relative = filesystemPath.relative(getFolderHome(), root); } catch { /* lexical fallback */ }
  }
  return {
    path: root,
    name: relative || path.basename(root) || root,
    ...(available ? {} : { unavailable: true as const }),
  };
}

/** Read a coherent window snapshot. An old disk result never retires a newer
 * binding, including close-and-reopen of the same path. A temporarily
 * unavailable project stays bound (`unavailable: true`) so unsaved drafts are
 * never discarded without an explicit save barrier. */
export async function getProjectRegistrySnapshot(): Promise<ProjectRegistrySnapshotWire> {
  const windowId = currentWindowId();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const version = windowFolderVersions.get(windowId);
    const current = getCurrentFolder();
    let available = false;
    if (current) {
      try { available = (await fs.promises.stat(current)).isDirectory(); }
      catch { /* Keep the window bound and mark the project unavailable. */ }
    }
    const snapshot = projectRegistrySnapshotSchema.parse({
      current: current ? await activeProjectFolder(current, available) : null,
      homeDir: os.homedir(),
      recent: readConfigStrict().recentFolders ?? [],
    });
    if (windowFolderVersions.get(windowId) !== version) continue;
    return snapshot;
  }
  throw folderChangedError();
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      try {
        signal!.throwIfAborted();
      } catch (err) {
        reject(err);
      }
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Runs an optimistic-CAS config mutation loop, yielding non-blockingly on
 *  transient Windows rename locks so concurrent config writes during the wait
 *  are re-read and preserved on the next attempt. */
export async function runConfigMutationWithWindowsLockRetry<T>(
  step: () => Promise<T>,
  options: {
    delaysMs?: readonly number[];
    isLockError?: (err: unknown) => boolean;
    signal?: AbortSignal;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  } = {},
): Promise<T> {
  const delays = options.delaysMs ?? WINDOWS_CONFIG_LOCK_RETRY_DELAYS_MS;
  const isLockError = options.isLockError ?? isTransientWindowsConfigLockError;
  const sleep = options.sleep ?? delayWithSignal;
  let lockRetries = 0;
  for (;;) {
    try {
      return await step();
    } catch (err) {
      if (!isLockError(err) || lockRetries >= delays.length) throw err;
      await sleep(delays[lockRetries++]!, options.signal);
    }
  }
}

/** Prepare every fallible read and response check before the atomic config
 * write and window binding. No asynchronous work follows that commit. */
export async function openProjectFolder(absPath: string, signal?: AbortSignal): Promise<{
  changed: boolean;
  snapshot: ProjectRegistrySnapshotWire;
}> {
  signal?.throwIfAborted();
  const windowId = currentWindowId();
  assertWindowOpen(windowId);
  const normalized = normalizeOpenFolderPath(absPath);
  const version = {};
  windowOpenIntents.set(windowId, version);
  try {
    if (!(await fs.promises.stat(normalized)).isDirectory()) throw new Error('path is not a directory');
    return await runConfigMutationWithWindowsLockRetry(async () => {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const registration = await prepareProjectRegistration(normalized);
        const current = await activeProjectFolder(registration.root);
        const recent = registration.config.recentFolders!;
        if (!recent.some((member) => member.path === current.path)) {
          throw new Error('folder is no longer available');
        }
        const snapshot = projectRegistrySnapshotSchema.parse({
          current,
          homeDir: os.homedir(),
          recent,
        });
        const previousVersion = windowFolderVersions.get(windowId);
        const previous = getCurrentFolder();
        const changed = !previous || !await filesystemPath.equalAsync(previous, current.path);
        await assertProjectFolderAvailableAsync(normalized);
        if (!(await fs.promises.stat(normalized)).isDirectory()) throw new Error('path is not a directory');
        await fs.promises.access(normalized, fs.constants.R_OK | fs.constants.X_OK);
        assertWindowOpen(windowId);
        if (windowOpenIntents.get(windowId) !== version) throw folderChangedError();
        if (windowFolderVersions.get(windowId) !== previousVersion) continue;
        if (JSON.stringify(readConfigStrict()) !== registration.revision) continue;
        signal?.throwIfAborted();
        writeConfigStrict(registration.config);
        windowFolderVersions.set(windowId, {});
        recentlyClearedWindows.delete(windowId);
        currentFolders.set(windowId, current.path);
        wakeLocalSync(current.path);
        return { changed, snapshot };
      }
      throw Object.assign(new Error('project membership changed repeatedly; try again'), { code: 'CONFIG_BUSY', status: 409 });
    }, { signal });
  } finally {
    if (windowOpenIntents.get(windowId) === version) windowOpenIntents.delete(windowId);
  }
}

export function clearCurrentFolder(windowId = currentWindowId()): void {
  const id = normalizeWindowId(windowId);
  windowOpenIntents.delete(id);
  clearFolderBinding(id);
}

function clearFolderBinding(id: string): void {
  const oldRoot = currentFolders.get(id);
  windowFolderVersions.delete(id);
  currentFolders.delete(id);
  if (oldRoot) {
    recentlyClearedWindows.delete(id);
    recentlyClearedWindows.set(id, Date.now());
    while (recentlyClearedWindows.size > MAX_RETIRED_WINDOW_IDS) {
      const oldest = recentlyClearedWindows.keys().next().value;
      if (typeof oldest !== 'string') break;
      recentlyClearedWindows.delete(oldest);
    }
    for (const fn of closeListeners) {
      try { fn(oldRoot, id); } catch (err) {
        log.error(`close listener threw:`, err);
      }
    }
  }
}

export function isWindowRetired(windowId = currentWindowId()): boolean {
  return retiredWindowIds.has(normalizeWindowId(windowId));
}

export function wasFolderRecentlyCleared(windowId = currentWindowId(), windowMs = 5_000): boolean {
  const id = normalizeWindowId(windowId);
  const clearedAt = recentlyClearedWindows.get(id);
  if (clearedAt === undefined) return false;
  if (Date.now() - clearedAt > windowMs) {
    recentlyClearedWindows.delete(id);
    return false;
  }
  return true;
}

/** Permanently retire one native window identity for this app-server process.
 * Late HTTP requests from Chromium may outlive BrowserWindow.close(); keeping a
 * bounded tombstone prevents those requests from recreating folder/Agent state. */
export function retireWindow(windowId = currentWindowId()): void {
  const id = normalizeWindowId(windowId);
  clearCurrentFolder(id);
  retiredWindowIds.delete(id);
  retiredWindowIds.set(id, Date.now());
  while (retiredWindowIds.size > MAX_RETIRED_WINDOW_IDS) {
    const oldest = retiredWindowIds.keys().next().value;
    if (typeof oldest !== 'string') break;
    retiredWindowIds.delete(oldest);
  }
}

/** Release window bindings for a removed project. */
export async function clearFolderPathAsync(absPath: string): Promise<void> {
  for (const [windowId, value] of [...currentFolders.entries()]) {
    if (await filesystemPath.equalAsync(value, absPath)) clearCurrentFolder(windowId);
  }
}

/** Subscribe to folder switches. The listener receives the absolute path
 *  of the newly-current folder; fires after the switch is in place. */
export function onSwitch(fn: (newRoot: string, windowId: string) => void): void {
  switchListeners.push(fn);
}

export function onClose(fn: (oldRoot: string, windowId: string) => void): void {
  closeListeners.push(fn);
}

export function getActiveFolders(): { windowId: string; path: string }[] {
  return [...currentFolders.entries()].map(([windowId, path]) => ({ windowId, path }));
}

/** Returns recent folders, most-recent first. Filters out paths that no
 *  longer exist on disk so the Welcome list only shows one-click-openable
 *  folders. */
function currentRecentFolder(value: RecentFolder): RecentFolder {
  return {
    path: value.path,
    openedAt: value.openedAt,
  };
}

export function getRecentFolders(): RecentFolder[] {
  const all = (readConfig().recentFolders ?? []).map(currentRecentFolder);
  // A Folder is openable from anywhere, so the only requirement is that it
  // still exists as a directory (handles a moved/deleted folder).
  return all.filter((v) => {
    try {
      return fs.statSync(v.path).isDirectory();
    } catch {
      return false;
    }
  });
}

export async function getRecentFoldersAsync(): Promise<RecentFolder[]> {
  const all = ((await readConfigAsync()).recentFolders ?? []).map(currentRecentFolder);
  return availableRecentFolders(all);
}

async function availableRecentFolders(all: RecentFolder[]): Promise<RecentFolder[]> {
  const checks = await Promise.all(all.map(async (value) => {
    try {
      return (await fs.promises.stat(value.path)).isDirectory();
    } catch {
      return false;
    }
  }));
  return all.filter((_, index) => checks[index]);
}

async function prepareProjectRegistration(normalized: string) {
  const config = readConfigStrict();
  const revision = JSON.stringify(config);
  const list = (config.recentFolders ?? []).map(currentRecentFolder);
  const matches = await Promise.all(list.map((value) => storedFolderPathEqualsAsync(value.path, normalized)));
  const existing = list[matches.findIndex(Boolean)];
  const root = existing ? filesystemPath.absolute(existing.path) : normalized;
  config.recentFolders = [
    { path: root, openedAt: new Date().toISOString() },
    ...list.filter((_, index) => !matches[index]),
  ];
  return { config, revision, root };
}

/** Async project-creation registration, preserving concurrent config writes. */
export async function registerProjectFolderAsync(absPath: string, options: { signal?: AbortSignal } = {}): Promise<void> {
  const normalized = filesystemPath.absolute(absPath);
  await runConfigMutationWithWindowsLockRetry(async () => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      options.signal?.throwIfAborted();
      const registration = await prepareProjectRegistration(normalized);
      await assertProjectFolderAvailableAsync(normalized);
      if (JSON.stringify(readConfigStrict()) !== registration.revision) continue;
      options.signal?.throwIfAborted();
      writeConfigStrict(registration.config);
      wakeLocalSync();
      return;
    }
    throw Object.assign(new Error('project membership changed repeatedly; try again'), { code: 'CONFIG_BUSY', status: 409 });
  }, { signal: options.signal });
}

/** Hold a removal intent until cleanup and membership removal finish. */
export async function beginProjectFolderRemovalAsync(absPath: string): Promise<() => void> {
  const source = filesystemPath.absolute(absPath);
  const key = await filesystemPath.identityAsync(source);
  if ([...removingFolders.keys()].some((root) => filesystemPath.contains(root, key) || filesystemPath.contains(key, root))) {
    throw new HttpError('folder removal is already in progress', 409, 'FOLDER_REMOVING');
  }
  removingFolders.set(key, source);
  return () => { removingFolders.delete(key); };
}

/** Read-only removal gate for background owners. A reconcile scheduled from a
 * stale project snapshot must not restart work after removal has begun. */
export function isProjectFolderRemovalInProgress(absPath: string): boolean {
  return removingFolders.has(filesystemPath.identity(filesystemPath.absolute(absPath)));
}

/** Refuse entry into a project while its removal is in progress. */
export async function assertProjectFolderAvailableAsync(absPath: string): Promise<void> {
  const requested = filesystemPath.absolute(absPath);
  for (const root of removingFolders.values()) {
    if (await filesystemPath.containsAsync(root, requested)) {
      throw new HttpError('folder removal is in progress', 409, 'FOLDER_REMOVING');
    }
  }
}

/** Whether `absPath` is currently a registered project root. */
export function isRegisteredProjectRoot(absPath: string): boolean {
  let target: string;
  try {
    target = filesystemPath.identity(absPath);
  } catch {
    return false;
  }
  try {
    return (readConfig().recentFolders ?? []).some((member) => {
      if (typeof member?.path !== 'string' || !member.path.trim()) return false;
      try {
        return filesystemPath.identity(member.path) === target;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** Whether the user has already started an interactive chat turn in `absPath`. */
export function hasProjectFirstChatStarted(absPath: string): boolean {
  let target: string;
  try {
    target = filesystemPath.identity(absPath);
  } catch {
    return false;
  }
  try {
    return (readConfig().firstChatStartedScopes ?? []).some((scope) => {
      if (typeof scope !== 'string' || !scope.trim()) return false;
      try {
        return filesystemPath.identity(scope) === target;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** Record that the user has started their first interactive chat turn in a
 *  registered project, so subsequent new chats do not repeat the first-chat
 *  setup offer. Safe no-op for unregistered paths or already-recorded roots. */
export function markProjectFirstChatStarted(absPath: string): void {
  if (!isRegisteredProjectRoot(absPath) || hasProjectFirstChatStarted(absPath)) return;
  let normalized: string;
  let target: string;
  try {
    normalized = filesystemPath.absolute(absPath);
    target = filesystemPath.identity(normalized);
  } catch {
    return;
  }
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const snapshot = readConfigStrict();
      const revision = JSON.stringify(snapshot);
      const scopes = (snapshot.firstChatStartedScopes ?? []).filter(
        (scope): scope is string => typeof scope === 'string' && scope.trim().length > 0,
      );
      if (scopes.some((scope) => {
        try { return filesystemPath.identity(scope) === target; }
        catch { return false; }
      })) {
        return;
      }
      const current = readConfigStrict();
      if (JSON.stringify(current) !== revision) continue;
      current.firstChatStartedScopes = [...scopes, normalized];
      writeConfigStrict(current);
      return;
    }
  } catch (err) {
    log.warn('failed to persist firstChatStartedScopes:', err);
  }
}

/** A disabled build can still have paused bindings or an unavailable registry.
 * Only a confirmed absent registry allows skipping project identity probes. */
async function needsSyncRemovalFence(): Promise<boolean> {
  if (localSyncEnabled() || hasLocalSyncListener()) return true;
  try {
    await withinIoBudget(fs.promises.lstat(fileSyncDirectory()));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

/** Forget membership and its app-owned Agent preferences and scheduled-task
 *  switches without deleting source files. */
export async function removeRecentAsync(absPath: string): Promise<void> {
  const target = filesystemPath.absolute(absPath);
  await runConfigMutationWithWindowsLockRetry(async () => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const snapshot = readConfigStrict();
      const revision = JSON.stringify(snapshot);
      const list = (snapshot.recentFolders ?? []).map(currentRecentFolder);
      const matches = await Promise.all(list.map((value) => storedFolderPathEqualsAsync(value.path, target)));
      const preferenceMatches = await Promise.all((snapshot.agentPreferences ?? []).map(entry =>
        storedFolderPathEqualsAsync(entry.scope, target)));
      const scheduleMatches = await Promise.all((snapshot.scheduledTasks ?? []).map(entry =>
        storedFolderPathEqualsAsync(entry?.scope, target)));
      const firstChatMatches = await Promise.all((snapshot.firstChatStartedScopes ?? []).map(scope =>
        storedFolderPathEqualsAsync(scope, target)));
      const removed = list.filter((_, index) => matches[index]);
      let removalFences: SyncProjectRemoval[] = [];
      if (removed.length && (snapshot.syncProjectRemovals !== undefined || await needsSyncRemovalFence())) {
        const epoch = randomUUID();
        const roots = new Set(removed.map(member => filesystemPath.absolute(member.path)));
        removalFences = await Promise.all([...roots].map(async root => {
          try {
            const { canonical, physical } = await withinIoBudget(identifyRootAsync(root));
            return { root, epoch, canonical, physical };
          } catch {
            // The retained membership spelling is still durable evidence on a missing drive.
            return { root, epoch };
          }
        }));
      }
      const current = readConfigStrict();
      if (JSON.stringify(current) !== revision) continue;
      const filtered = list.filter((_, index) => !matches[index]);
      if (
        filtered.length === list.length &&
        !preferenceMatches.some(Boolean) &&
        !scheduleMatches.some(Boolean) &&
        !firstChatMatches.some(Boolean)
      ) return;
      current.recentFolders = filtered;
      if (removalFences.length) {
        const paths = new Set(removalFences.map(fence => fence.root));
        const previous = Array.isArray(current.syncProjectRemovals) ? current.syncProjectRemovals : [];
        current.syncProjectRemovals = [...previous.filter(fence => !paths.has(fence.root)), ...removalFences];
      }
      if (preferenceMatches.some(Boolean)) current.agentPreferences = current.agentPreferences!.filter((_, index) => !preferenceMatches[index]);
      if (scheduleMatches.some(Boolean)) current.scheduledTasks = current.scheduledTasks!.filter((_, index) => !scheduleMatches[index]);
      if (firstChatMatches.some(Boolean)) current.firstChatStartedScopes = current.firstChatStartedScopes!.filter((_, index) => !firstChatMatches[index]);
      writeConfigStrict(current);
      localSyncProjectRemoved(target);
      return;
    }
    throw new HttpError('project membership changed repeatedly; try again', 409, 'CONFIG_BUSY');
  });
}
