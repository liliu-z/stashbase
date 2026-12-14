import { randomUUID } from 'node:crypto';
import { telemetry } from '../telemetry.ts';
import { errorDiagnostic } from '../error-diagnostics.ts';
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
import { githubImportRequestSchema } from '../../shared/protocols/http/github-import.ts';
import { getLastCopyLocation, rememberCopyLocation } from '../app-config.ts';
import { revealInOsFileManager } from '../http.ts';
import { createProjectImportOperations } from '../project-import-operations.ts';
import {
  clearFolderPathAsync,
  beginProjectFolderRemovalAsync,
  clearCurrentFolder,
  configuredDescendantProjectRootsAsync,
  currentWindowId,
  exactConfiguredProjectRootAsync,
  getFolderHome,
  getProjectRegistrySnapshot,
  notifyFolderSwitch,
  removeRecentAsync,
  openProjectFolder,
  setRecentFavorite,
} from '../folder.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { forgetFolderTurnChanges } from '../turn-changes.ts';
import { errorMessage, logger } from '../log.ts';
import { cancelFolderSyncsAndWait, deleteFolderRuntimeState } from '../state.ts';
import { clearRecordsUnder } from '../conversion-status.ts';
import { cancelConversionsUnderAndWait } from '../conversion.ts';
import { noteTreeChanged } from '../watcher.ts';
import { deleteDerivedUnderFolder } from '../derived-store.ts';
import { stopAgentRuntimesForFolder } from '../agent-registry.ts';
import {
  projectCreateRequestSchema,
  projectInspectFolderRequestSchema,
  projectOpenFolderRequestSchema,
  projectRemoveFolderRequestSchema,
  projectRevealFolderRequestSchema,
} from '../../shared/protocols/http/project.ts';
import { GitHubImportError, importPublicGitHubRepository } from '../github-import.ts';
import { inspectProjectFolderEntry } from '../project-folder-guard.ts';
import { createStarterProject, StarterProjectError } from '../project-starter.ts';

const log = logger('routes/folder');

/** Prepared text for sources on disk and for every source recorded in the
 *  derived manifest, so files already deleted from disk are cleaned too. */
function cleanupDerivedForFolder(folderAbs: string, retainedRoots: readonly string[]): void {
  const stats = deleteDerivedUnderFolder(folderAbs, retainedRoots);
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
  try { clearRecordsUnder(abs, retainedRoots); }
  catch (err: unknown) { log.warn(`conversion-state cleanup failed for ${abs}:`, err); }
  cleanupDerivedForFolder(abs, retainedRoots);
  forgetFolderTurnChanges(abs, retainedRoots);
  // Best-effort secondary-cache cleanup (conversions / runtime warnings).
  try { await deleteFolderRuntimeState(abs); }
  catch (err: unknown) { log.warn(`runtime-state cleanup failed for ${abs}:`, err); }
}

async function removeProjectFolder(rawPath: string): Promise<void> {
  const requested = filesystemPath.absolute(rawPath);
  const abs = await exactConfiguredProjectRootAsync(requested);
  if (!abs) {
    const err = new Error('folder is not in your folders');
    (err as { code?: string }).code = 'FOLDER_NOT_FOUND';
    (err as { status?: number }).status = 404;
    throw err;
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
        record({ event: 'gallery_download_completed', template_id: moduleId, operation_id: randomUUID() });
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

  // Close the current window's active folder. Idempotent: if this window
  // is already on Welcome, there is nothing to do. This keeps the
  // server-side window binding in lockstep with renderer goHome(), so
  // subsequent polls return NO_FOLDER instead of silently reviving the
  // previous folder.
  app.delete('/api/folder', (_req, res) => {
    try {
      clearCurrentFolder();
      res.json({ ok: true });
    } catch (err: unknown) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  // Default folder home: where New Folder starts its native picker.
  // Read-only — there is no configurable folder home.
  app.get('/api/folder-home', async (_req, res) => {
    try {
      const root = getFolderHome();
      await ensureFolderHomeAsync(root);
      res.json({ path: root });
    } catch (err: unknown) {
      sendFolderOperationError(res, err);
    }
  });

  // Where a Gallery or GitHub copy starts: the last copy's location while it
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

  // Receipts survive HTTP disconnection. Explicit cancellation, not losing a
  // response, owns cancellation for receipt-bearing clients.
  const imports = createProjectImportOperations<{ status: number; body: unknown; diagnosticReported?: boolean }>();
  async function acquire(
    input: { url: string; folderName: string; location?: string | undefined; templateId?: string | undefined },
    signal: AbortSignal,
    operationId: string,
  ) {
    const record = telemetry.scoped();
    try {
      const result = await importPublicGitHubRepository({ ...input, signal });
      // Acquisition is committed even if a later window handoff fails.
      // Receipt recovery does not re-enter this operation. Reporting never waits for network.
      if (input.templateId) record({ event: 'gallery_download_completed', template_id: input.templateId, operation_id: operationId });
      rememberCopyLocation(path.dirname(result.path));
      return { status: 200, body: result };
    } catch (err) {
      const status = err instanceof GitHubImportError ? err.status : 500;
      // Acquisition owns its diagnostic even when the original response is
      // lost. Receipt reads must not count the same failed copy again.
      record({ event: status >= 500 ? 'application_error' : 'application_warning',
        source: 'server', operation: 'http.github', diagnostic: errorDiagnostic(err),
        context: { operation_id: operationId, ...(err instanceof GitHubImportError && err.stage ? { stage: err.stage } : {}) },
      });
      if (!(err instanceof GitHubImportError)) {
        return { status: 500, diagnosticReported: true, body: { code: 'LOCAL_IMPORT_FAILED', error: 'The local import failed.' } };
      }
      let destination;
      if (err.code === 'DESTINATION_EXISTS') {
        const target = path.join(input.location ?? getFolderHome(), input.folderName);
        const stat = await fs.promises.stat(target).catch(() => null);
        destination = stat ? { path: target, directory: stat.isDirectory() } : undefined;
      }
      return { status: err.status, diagnosticReported: true, body: {
        code: err.code, error: err.message,
        ...(destination ? { destination } : {}),
        ...(err.retainedPath ? { retainedPath: err.retainedPath } : {}),
      } };
    }
  }
  app.post('/api/github/import', async (req, res) => {
    const parsed = githubImportRequestSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ code: 'INVALID_GITHUB_URL', error: 'Invalid import request.' }); return; }
    const { operationId, ...input } = parsed.data;
    const controller = new AbortController();
    const abort = () => { if (!res.writableEnded) controller.abort(); };
    if (!operationId) res.once('close', abort);
    try {
      const result = await (operationId
        ? imports.start(currentWindowId(), operationId, JSON.stringify(input), (signal) => acquire(input, signal, operationId))
        : acquire(input, controller.signal, randomUUID()));
      if (!res.destroyed) {
        res.locals.diagnosticReported = result.diagnosticReported;
        res.status(result.status).json(result.body);
      }
    } catch {
      if (!res.destroyed) res.status(409).json({ error: 'That receipt belongs to another import request.' });
    } finally { res.removeListener('close', abort); }
  });
  app.get('/api/github/import/:operationId', async (req, res) => {
    const receipt = imports.result(currentWindowId(), req.params.operationId);
    if (!receipt) { res.status(404).json({ code: 'OUTCOME_UNKNOWN', error: 'The import outcome is unknown.' }); return; }
    const result = await receipt;
    res.locals.diagnosticReported = result.diagnosticReported;
    res.status(result.status).json(result.body);
  });
  app.delete('/api/github/import/:operationId', (req, res) => {
    imports.cancel(currentWindowId(), req.params.operationId, { status: 499, body: { code: 'IMPORT_CANCELLED', error: 'The import was cancelled.' } });
    res.json({ ok: true });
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

  // Star / unstar a member folder. Pure project metadata — never touches
  // the folder on disk or its index. Powers the Welcome Favorites view.
  app.post('/api/folders/favorite', (req, res) => {
    try {
      const raw = typeof req.body?.path === 'string' ? req.body.path : '';
      if (!raw.trim()) return res.status(400).json({ error: 'path required' });
      if (typeof req.body?.favorite !== 'boolean') {
        return res.status(400).json({ error: 'favorite must be a boolean' });
      }
      const changed = setRecentFavorite(filesystemPath.absolute(raw), req.body.favorite);
      if (!changed) return res.status(404).json({ error: 'folder is not in your folders' });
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
