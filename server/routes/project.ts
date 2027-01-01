import { randomUUID } from 'node:crypto';
import { telemetry } from '../telemetry.ts';
/**
 * Project registration and removal, window folder bindings, and imports.
 *
 * These are the only data routes that work BEFORE a folder is open —
 * they live outside the `requireFolder` prefix gate. The `onSwitch`
 * listener wired in `server/state.ts` takes over once a folder is set
 * to kick off the background sync.
 */
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getLastCopyLocation } from '../app-config.ts';
import { revealInOsFileManager, HttpError } from '../http.ts';
import {
  clearFolderPathAsync,
  beginProjectFolderRemovalAsync,
  configuredDescendantProjectRootsAsync,
  configuredFolderRootsAsync,
  currentWindowId,
  exactConfiguredProjectRootAsync,
  getActiveFolders,
  getFolderHome,
  getProjectRegistrySnapshot,
  isProjectFolderRemovalInProgress,
  notifyFolderSwitch,
  registerProjectFolderAsync,
  removeRecentAsync,
  openProjectFolder,
} from '../folder.ts';
import { filesystemPath, type FilesystemPlatform } from '../filesystem-path.ts';
import { forgetFolderTurnChanges } from '../turn-changes.ts';
import { errorMessage, logger } from '../log.ts';
import { cancelFolderSyncsAndWait, deleteFolderRuntimeState } from '../state.ts';
import { clearRecordsUnder, readAll as readAllConversionStatus } from '../conversion-status.ts';
import { cancelConversionsUnderAndWait } from '../conversion.ts';
import { noteTreeChanged } from '../watcher.ts';
import { deleteDerivedUnderFolder, flushDerivedManifestAsync } from '../derived-store.ts';
import { clearFolderPreparationPolicy } from '../preparation-policy.ts';
import { stopAgentRuntimesForFolder } from '../agent-registry.ts';
import {
  projectAddModuleRequestSchema,
  projectCreateRequestSchema,
  projectInspectFolderRequestSchema,
  projectOpenFolderRequestSchema,
  projectPruneMissingResponseSchema,
  projectRemoveFolderRequestSchema,
  projectRevealFolderRequestSchema,
} from '../../shared/protocols/http/project.ts';
import { inspectProjectFolderEntry } from '../project-folder-guard.ts';
import {
  AddProjectModuleError,
  addModuleToProject,
  createStarterProject,
  StarterProjectError,
} from '../project-starter.ts';
import { projectRoot } from './project-root.ts';

const log = logger('routes/folder');

const MISSING_PROBE_TIMEOUT_MS = 1_500;
let inFlightPrune: Promise<string[]> | null = null;

/** Prepared text for sources on disk, every source recorded in the derived
 *  manifest, and any extra sources known to conversion status, so files
 *  already deleted from disk (including interrupted `.batches`/`.partial`
 *  scratch files) are cleaned too. */
function cleanupDerivedForFolder(
  folderAbs: string,
  retainedRoots: readonly string[],
  extraSources: readonly string[] = [],
): void {
  const stats = deleteDerivedUnderFolder(folderAbs, retainedRoots, extraSources);
  if (stats.artifacts > 0) {
    log.info(`derived cleanup: removed ${stats.artifacts} artifact(s) for ${stats.sources} source(s) under ${folderAbs}`);
  }
}

async function cleanupRemovedProjectFolder(abs: string): Promise<void> {
  const retainedRoots = await configuredDescendantProjectRootsAsync(abs);
  // Retire any queued or running reconcile first so it cannot prepare files
  // for a folder that is being removed.
  await cancelFolderSyncsAndWait(abs);
  const cancelled = await cancelConversionsUnderAndWait(abs, retainedRoots);
  if (cancelled.length) {
    log.info(`folder remove: cancelled ${cancelled.length} queued/running conversion(s) under ${abs}`);
  }
  let recordedSources: string[] = [];
  try {
    recordedSources = Object.keys(readAllConversionStatus()).filter(
      (sourceAbs) => filesystemPath.contains(abs, sourceAbs)
        && !retainedRoots.some((root) => filesystemPath.contains(root, sourceAbs)),
    );
  } catch (err: unknown) {
    log.warn(`conversion-state scan failed for ${abs}:`, err);
  }
  try { clearRecordsUnder(abs, retainedRoots); }
  catch (err: unknown) { log.warn(`conversion-state cleanup failed for ${abs}:`, err); }
  cleanupDerivedForFolder(abs, retainedRoots, recordedSources);
  try { await flushDerivedManifestAsync(); }
  catch (err: unknown) { log.warn(`derived manifest flush failed for ${abs}:`, err); }
  forgetFolderTurnChanges(abs, retainedRoots);
  try { clearFolderPreparationPolicy(abs); }
  catch (err: unknown) { log.warn(`preparation-policy cleanup failed for ${abs}:`, err); }
  // Best-effort secondary-cache cleanup (conversions / runtime warnings).
  try { await deleteFolderRuntimeState(abs); }
  catch (err: unknown) { log.warn(`runtime-state cleanup failed for ${abs}:`, err); }
}

/** Return the volume/mount root when `absPath` sits on a removable or network
 *  mount namespace so unmounted external drives are distinguished from deleted
 *  local directories. Returns null for ordinary local filesystem paths. */
export function externalVolumeRoot(
  absPath: string,
  platform: FilesystemPlatform = filesystemPath.platform,
): string | null {
  const normalized = absPath.replace(/\\/g, '/');
  if (platform === 'darwin') {
    const match = /^(\/Volumes\/[^/]+)(?:\/|$)/i.exec(normalized);
    return match ? match[1]! : null;
  }
  if (platform === 'win32') {
    const unc = /^(\/\/[^/]+\/[^/]+)(?:\/|$)/.exec(normalized);
    if (unc) return unc[1]!;
    const drive = /^([A-Za-z]:)\//.exec(normalized);
    return drive ? `${drive[1]!}/` : null;
  }
  const mnt = /^(\/mnt\/[^/]+)(?:\/|$)/.exec(normalized);
  if (mnt) return mnt[1]!;
  const media = /^(\/(?:run\/)?media\/[^/]+\/[^/]+)(?:\/|$)/.exec(normalized);
  return media ? media[1]! : null;
}

type BoundedStatResult =
  | { status: 'ok'; stat: fs.Stats }
  | { status: 'error'; code: string | undefined }
  | { status: 'timeout' };

async function statWithTimeoutAsync(
  target: string,
  timeoutMs: number,
  statFn: (target: string) => Promise<fs.Stats> = (p) => fs.promises.stat(p),
): Promise<BoundedStatResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const statPromise = statFn(target).then(
      (stat) => ({ status: 'ok' as const, stat }),
      (err: unknown) => ({
        status: 'error' as const,
        code: typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : undefined,
      }),
    );
    const timeoutPromise = new Promise<{ status: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ status: 'timeout' }), timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([statPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** True only when `absPath` is definitively gone as a directory on a mounted
 *  filesystem (`ENOENT`/`ENOTDIR`, or replaced by a non-directory file).
 *  Permission errors, transient I/O errors, slow/hung mounts, dangling symlinks
 *  pointing at unmounted volumes, and unmounted external volumes return false
 *  so we never discard reachable-later projects or their extracted cache. */
export async function isConfirmedMissingProjectDirectoryAsync(
  absPath: string,
  options: {
    lstatFn?: (target: string) => Promise<fs.Stats>;
    platform?: FilesystemPlatform;
    readlinkFn?: (target: string) => Promise<string>;
    statFn?: (target: string) => Promise<fs.Stats>;
    timeoutMs?: number;
  } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? MISSING_PROBE_TIMEOUT_MS;
  const platform = options.platform ?? filesystemPath.platform;
  const statFn = options.statFn ?? ((p: string) => fs.promises.stat(p));
  const lstatFn = options.lstatFn ?? (options.statFn ? undefined : (p: string) => fs.promises.lstat(p));
  const readlinkFn = options.readlinkFn ?? (options.statFn ? undefined : (p: string) => fs.promises.readlink(p));
  const probed = await statWithTimeoutAsync(absPath, timeoutMs, statFn);
  if (probed.status === 'timeout') return false;
  if (probed.status === 'ok') return !probed.stat.isDirectory();
  if (probed.code !== 'ENOENT' && probed.code !== 'ENOTDIR') return false;

  let volumeRoot = externalVolumeRoot(absPath, platform);
  if (lstatFn) {
    const linkProbe = await statWithTimeoutAsync(absPath, timeoutMs, lstatFn);
    if (linkProbe.status === 'timeout') return false;
    if (linkProbe.status === 'ok' && linkProbe.stat.isSymbolicLink()) {
      if (!readlinkFn) return false;
      try {
        const rawTarget = await readlinkFn(absPath);
        const resolvedTarget = path.resolve(path.dirname(absPath), rawTarget);
        volumeRoot = externalVolumeRoot(resolvedTarget, platform) ?? volumeRoot;
      } catch {
        return false;
      }
      if (!volumeRoot) return false;
    }
  }
  if (!volumeRoot) return true;
  const volumeProbe = await statWithTimeoutAsync(volumeRoot, timeoutMs, statFn);
  if (volumeProbe.status !== 'ok' || !volumeProbe.stat.isDirectory()) return false;
  if (platform !== 'win32' && typeof volumeProbe.stat.dev === 'number') {
    const parentDir = path.posix.dirname(volumeRoot);
    if (parentDir !== volumeRoot) {
      const parentProbe = await statWithTimeoutAsync(parentDir, timeoutMs, statFn);
      if (parentProbe.status !== 'ok') return false;
      if (typeof parentProbe.stat.dev === 'number' && volumeProbe.stat.dev === parentProbe.stat.dev) {
        return false;
      }
    }
  }
  return true;
}

async function isActiveInAnyWindowAsync(absPath: string): Promise<boolean> {
  for (const active of getActiveFolders()) {
    if (await filesystemPath.equalAsync(active.path, absPath)) return true;
  }
  return false;
}

async function runPruneMissingProjectFolders(): Promise<string[]> {
  const configured = await configuredFolderRootsAsync();
  if (configured.length === 0) return [];

  const candidates: string[] = [];
  for (const root of configured) {
    if (isProjectFolderRemovalInProgress(root)) continue;
    if (await isActiveInAnyWindowAsync(root)) continue;
    candidates.push(root);
  }
  if (candidates.length === 0) return [];

  const missingFlags = await Promise.all(
    candidates.map((root) => isConfirmedMissingProjectDirectoryAsync(root)),
  );
  // Remove deepest paths first so missing nested projects leave membership
  // before their missing parent runs `configuredDescendantProjectRootsAsync`.
  const missing = candidates
    .filter((_, index) => missingFlags[index])
    .sort((left, right) => right.length - left.length);

  const removed: string[] = [];
  for (const candidate of missing) {
    const abs = await exactConfiguredProjectRootAsync(candidate);
    if (!abs) continue;
    let finishRemoval: (() => void) | null = null;
    try {
      finishRemoval = await beginProjectFolderRemovalAsync(abs);
    } catch (err: unknown) {
      if ((err as { code?: unknown })?.code === 'FOLDER_REMOVING') continue;
      log.warn(`prune-missing: could not lock ${abs}:`, err);
      continue;
    }
    try {
      // Re-verify after acquiring the removal lock so a concurrent open or
      // directory recreation is never discarded.
      if (await isActiveInAnyWindowAsync(abs)) continue;
      if (!(await isConfirmedMissingProjectDirectoryAsync(abs))) continue;
      if (!(await exactConfiguredProjectRootAsync(abs))) continue;
      stopAgentRuntimesForFolder(abs);
      await cleanupRemovedProjectFolder(abs);
      await removeRecentAsync(abs);
      removed.push(abs);
      log.info(`prune-missing: removed missing project and cleaned app state for ${abs}`);
    } catch (err: unknown) {
      log.warn(`prune-missing: cleanup failed for ${abs}:`, err);
    } finally {
      finishRemoval();
    }
  }
  if (removed.length > 0) noteTreeChanged();
  return removed;
}

async function pruneMissingProjectFolders(): Promise<string[]> {
  if (!inFlightPrune) {
    const run = runPruneMissingProjectFolders().finally(() => {
      if (inFlightPrune === run) inFlightPrune = null;
    });
    inFlightPrune = run;
  }
  return inFlightPrune;
}

async function removeProjectFolder(rawPath: string): Promise<void> {
  const requested = filesystemPath.absolute(rawPath);
  const abs = await exactConfiguredProjectRootAsync(requested);
  if (!abs) {
    throw new HttpError('folder is not in your folders', 404, 'FOLDER_NOT_FOUND');
  }
  const finishRemoval = await beginProjectFolderRemovalAsync(abs);
  try {
    // OpenQuill sessions are folder-pinned and survive window folder
    // switches, so removal must also end the sessions BOUND to this folder —
    // including ones in windows currently showing another folder. Do this
    // BEFORE releasing window folder contexts so the structured retirement
    // reason reaches the session first.
    stopAgentRuntimesForFolder(abs);
    await clearFolderPathAsync(abs);
    // Membership is the commit record. Keep it until every cleanup owner has
    // acknowledged completion; partial cleanup remains recoverable.
    await cleanupRemovedProjectFolder(abs);
    await removeRecentAsync(abs);
    noteTreeChanged();
  } finally {
    finishRemoval();
  }
}

export function mount(app: express.Express): void {
  app.get('/api/projects', async (_req, res) => {
    try {
      res.json(await getProjectRegistrySnapshot());
    } catch (err: unknown) {
      sendFolderOperationError(res, err);
    }
  });

  app.post('/api/projects/create', async (req, res) => {
    const request = projectCreateRequestSchema.safeParse(req.body);
    if (!request.success) {
      res.status(400).json({ code: 'INVALID_FOLDER_NAME', error: 'Invalid project creation request.' });
      return;
    }
    const controller = new AbortController();
    const abort = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', abort);
    const record = telemetry.scoped();
    try {
      const created = await createStarterProject({ ...request.data, signal: controller.signal });
      for (const moduleId of created.modules) {
        record({ event: 'template_download_completed', template_id: moduleId, operation_id: randomUUID() });
      }
      if (!res.destroyed) {
        res.json({ path: created.path });
      }
    } catch (err: unknown) {
      if (res.destroyed) return;
      if (err instanceof StarterProjectError) {
        res.status(err.status).json({
          code: err.code,
          error: err.message,
          ...(err.destination ? { destination: err.destination } : {}),
          ...(err.retainedPath ? { retainedPath: err.retainedPath } : {}),
        });
        return;
      }
      sendFolderOperationError(res, err);
    } finally {
      res.removeListener('close', abort);
    }
  });

  app.post('/api/projects/add-module', async (req, res) => {
    const request = projectAddModuleRequestSchema.safeParse(req.body);
    if (!request.success) {
      res.status(400).json({ code: 'INVALID_PROJECT', error: 'Invalid add-template request.' });
      return;
    }
    const controller = new AbortController();
    const abort = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', abort);
    const record = telemetry.scoped();
    try {
      let root: string;
      let needsRegistration = false;
      if (request.data.registerIfNeeded) {
        const candidate = filesystemPath.isAbsolute(request.data.folderPath)
          ? filesystemPath.absolute(request.data.folderPath)
          : null;
        if (!candidate) {
          res.status(400).json({ code: 'INVALID_PROJECT', error: 'Invalid folder path.' });
          return;
        }
        const registered = await exactConfiguredProjectRootAsync(candidate);
        if (registered) {
          root = registered;
        } else {
          if (isProjectFolderRemovalInProgress(candidate)) {
            res.status(409).json({ code: 'INVALID_PROJECT', error: 'Project folder is being removed.' });
            return;
          }
          const stat = await fs.promises.stat(candidate).catch(() => null);
          if (!stat?.isDirectory()) {
            res.status(404).json({ code: 'INVALID_PROJECT', error: 'Folder is no longer available.' });
            return;
          }
          root = candidate;
          needsRegistration = true;
        }
      } else {
        root = await projectRoot(request.data.folderPath);
      }
      const added = await addModuleToProject({
        folderPath: root,
        moduleId: request.data.moduleId,
        signal: controller.signal,
      });
      if (needsRegistration) {
        await registerProjectFolderAsync(root, { signal: controller.signal });
      }
      record({
        event: 'template_download_completed',
        template_id: added.moduleId,
        operation_id: randomUUID(),
      });
      if (!res.destroyed) {
        res.json(added);
      }
    } catch (err: unknown) {
      if (res.destroyed) return;
      if (err instanceof AddProjectModuleError) {
        res.status(err.status).json({
          code: err.code,
          error: err.message,
          ...(err.retainedPath ? { retainedPath: err.retainedPath } : {}),
        });
        return;
      }
      sendFolderOperationError(res, err);
    } finally {
      res.removeListener('close', abort);
    }
  });

  app.post('/api/projects/inspect', async (req, res) => {
    const request = projectInspectFolderRequestSchema.safeParse(req.body);
    if (!request.success) {
      res.status(400).json({ error: 'path required', code: 'INVALID_FOLDER' });
      return;
    }
    const controller = new AbortController();
    const closed = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', closed);
    const record = telemetry.scoped();
    try {
      const result = await inspectProjectFolderEntry(request.data.path, undefined, controller.signal);
      if (!controller.signal.aborted && !res.destroyed) {
        const warningKind = result.warning?.kind === 'broad-root'
          ? 'broad_root'
          : result.warning?.kind === 'large-folder'
            ? 'large_folder'
            : result.warning?.kind === 'slow-folder'
              ? 'slow_folder'
              : undefined;
        record({
          event: 'project_folder_scope',
          stage: 'inspect',
          outcome: result.outcome,
          elapsed_ms: result.elapsedMs,
          ...(result.bucketKind ? { bucket_kind: result.bucketKind } : {}),
          ...(warningKind ? { warning_kind: warningKind } : {}),
        });
        res.json({ warning: result.warning });
      }
    } catch (err: unknown) {
      if (!controller.signal.aborted && !res.destroyed) sendFolderOperationError(res, err);
    } finally {
      res.removeListener('close', closed);
    }
  });

  app.post('/api/projects/open', async (req, res) => {
    const request = projectOpenFolderRequestSchema.safeParse(req.body);
    if (!request.success) {
      res.status(400).json({ error: 'path required', code: 'INVALID_FOLDER' });
      return;
    }
    const controller = new AbortController();
    const closed = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', closed);
    const record = telemetry.scoped();
    try {
      const { changed, snapshot } = await openProjectFolder(request.data.path, controller.signal);
      const folderRoot = snapshot.current!.path;
      const windowId = currentWindowId();
      if (changed) {
        res.once('finish', () => notifyFolderSwitch(folderRoot, windowId));
      }
      record({ event: 'project_entry_result', outcome: 'success' });
      res.json(snapshot);
    } catch (err: unknown) {
      if (controller.signal.aborted || res.destroyed) return;
      record({ event: 'project_entry_result', outcome: 'failed' });
      if ((err as { code?: string })?.code === 'WINDOW_CLOSED') {
        res.status(410).json({ error: 'window is closed', code: 'WINDOW_CLOSED' });
        return;
      }
      sendFolderOperationError(res, err);
    } finally { res.removeListener('close', closed); }
  });

  app.post('/api/projects/remove', async (req, res) => {
    const request = projectRemoveFolderRequestSchema.safeParse(req.body);
    if (!request.success) {
      res.status(400).json({ error: 'path required', code: 'INVALID_FOLDER' });
      return;
    }
    try {
      await removeProjectFolder(request.data.path);
      res.json(await getProjectRegistrySnapshot());
    } catch (err: unknown) {
      sendFolderOperationError(res, err);
    }
  });

  app.post('/api/projects/prune-missing', async (_req, res) => {
    try {
      const removed = await pruneMissingProjectFolders();
      const snapshot = await getProjectRegistrySnapshot();
      res.json(projectPruneMissingResponseSchema.parse({ removed, snapshot }));
    } catch (err: unknown) {
      sendFolderOperationError(res, err);
    }
  });

  // Where a new project or template copy starts: the last copy's location while it
  // is still a directory, so a reader who keeps projects elsewhere is not
  // sent back to the folder home each time.
  app.get('/api/copy-location', async (_req, res) => {
    try {
      const remembered = getLastCopyLocation();
      if (remembered) {
        const stat = await fs.promises.stat(remembered).catch(() => null);
        if (stat?.isDirectory()) {
          res.json({ path: remembered });
          return;
        }
      }
      const root = getFolderHome();
      if (await ensureFolderHomeAsync(root)) {
        res.json({ path: root });
        return;
      }
      const home = filesystemPath.absolute(os.homedir());
      const homeStat = await fs.promises.stat(home).catch(() => null);
      res.json({ path: homeStat?.isDirectory() ? home : root });
    } catch (err: unknown) {
      sendFolderOperationError(res, err);
    }
  });

  // Show a registered project's folder in the system file manager. Only a
  // member is revealed: the path names a project, not an arbitrary place.
  app.post('/api/projects/reveal', async (req, res) => {
    const request = projectRevealFolderRequestSchema.safeParse(req.body);
    if (!request.success) {
      res.status(400).json({ error: 'path required', code: 'INVALID_FOLDER' });
      return;
    }
    try {
      const root = await exactConfiguredProjectRootAsync(request.data.path);
      const stat = root ? await fs.promises.stat(root).catch(() => null) : null;
      if (!root || !stat?.isDirectory()) {
        res.status(404).json({ error: 'folder is not available', code: 'FOLDER_NOT_FOUND' });
        return;
      }
      revealInOsFileManager(root);
      res.json({});
    } catch (err: unknown) {
      sendFolderOperationError(res, err);
    }
  });
}

async function ensureFolderHomeAsync(root: string): Promise<boolean> {
  try {
    await fs.promises.mkdir(root, { recursive: true });
    return true;
  } catch (err: unknown) {
    log.warn(`failed to create folder home ${root}:`, err);
    const stat = await fs.promises.stat(root).catch(() => null);
    return Boolean(stat?.isDirectory());
  }
}

function sendFolderOperationError(res: express.Response, err: unknown): void {
  res.locals.diagnosticError = err;
  const status = (err as { status?: unknown })?.status;
  const code = (err as { code?: unknown })?.code;
  if (typeof status === 'number' && status >= 400 && status <= 599) {
    res.status(status).json({
      error: errorMessage(err),
      ...(typeof code === 'string' ? { code } : {}),
    });
    return;
  }
  res.status(400).json({ error: errorMessage(err) });
}
