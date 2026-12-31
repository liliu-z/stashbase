/**
 * Preparation and folder-sync routes: manual full sync, lightweight folder
 * status polling, and per-file preparation/reprocess/cancel controls.
 */
import { wakeLocalSync } from '../file-sync/events.ts';
import express from 'express';
import fs from 'node:fs';
import { getCurrentFolder } from '../folder.ts';
import {
  cancelConversionAndWait,
  isConversionPending,
  promoteConversion,
} from '../conversion.ts';
import { isConvertibleSource, isDocxFile } from '../format.ts';
import { clearRecord, stoppedConversion } from '../conversion-status.ts';
import {
  continueFolderPreparation,
  currentPreparedTextPathAsync,
  deferFolderPreparation,
  prepareConvertibleSource,
  reprocessConvertibleSource,
} from '../conversion-dispatch.ts';
import { getFolderPreparationPause } from '../preparation-diagnostics.ts';
import { telemetry } from '../telemetry.ts';
import {
  clearIndexWarning,
  syncFolderNow,
} from '../state.ts';
import { noteTreeChanged } from '../watcher.ts';
import { sendError } from '../http.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { isRetrievalEligiblePath } from '../indexable.ts';
import { buildIndexStatus } from '../index-status.ts';
import { requireMemberFolderRoot, routeError } from '../project-file-access.ts';

function parseFolderParam(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

async function requireRequestFolder(explicit?: string): Promise<{ folderRoot: string }> {
  if (explicit) {
    const root = await requireMemberFolderRoot(explicit);
    return { folderRoot: root };
  }
  const folderRoot = getCurrentFolder();
  if (!folderRoot) throw routeError('no folder open', 412, 'NO_FOLDER');
  return { folderRoot: filesystemPath.absolute(folderRoot) };
}

/** Preparation requests name one visible, retrieval-eligible file. */
function requirePreparableRel(relPath: unknown): string {
  const rel = typeof relPath === 'string' ? relPath : '';
  if (!rel) throw routeError('path required', 400);
  if (!isRetrievalEligiblePath(rel)) {
    throw routeError('hidden and excluded paths are not eligible for Preparation', 400, 'PATH_NOT_PREPARABLE');
  }
  return rel;
}

function sourcePathForAbs(absPath: string): string {
  return filesystemPath.absolute(absPath);
}

/** Resolve an explicit-folder request without allowing a symlink inside the
 * project folder to redirect preparation/extraction outside that folder.
 *
 * Uses the promise-based resolver so canonicalization, realpath, existence,
 * and type checks can move off the single Node request-handling event loop. */
async function requireExistingFileInFolderAsync(folderRoot: string, rel: string): Promise<string> {
  let abs: string;
  try {
    abs = await filesystemPath.resolveUnderAsync(folderRoot, rel);
  } catch {
    throw routeError('path escapes folder', 400);
  }
  try { await fs.promises.access(abs); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    clearRecord(sourcePathForAbs(abs));
    throw routeError('file not found', 404);
  }

  try {
    abs = await filesystemPath.resolveUnderAsync(folderRoot, rel, { access: 'existing' });
  } catch {
    throw routeError('path escapes folder through symlink', 400);
  }
  const stat = await fs.promises.stat(abs);
  if (!stat.isFile()) throw routeError('file not found', 404);
  return abs;
}

export async function reprocessFileInFolder(
  relPath: string,
  folderName?: string,
): Promise<'conversion'> {
  const rel = requirePreparableRel(relPath);
  const { folderRoot } = await requireRequestFolder(folderName || undefined);

  const abs = await requireExistingFileInFolderAsync(folderRoot, rel);
  if (!isConvertibleSource(rel)) {
    throw routeError('this file format cannot be prepared', 415);
  }
  const sourcePath = sourcePathForAbs(abs);
  if (isConversionPending(sourcePath)) {
    if (stoppedConversion(sourcePath)?.status === 'cancelled') {
      throw routeError('Preparation is still stopping. Try Reprocess once it has stopped.', 409, 'PREPARATION_CANCELLING');
    }
    // A manual retry promotes queued work; running work is non-preemptive.
    promoteConversion(sourcePath, 'interactive');
    return 'conversion';
  }

  const priorStopped = stoppedConversion(sourcePath);
  const previousState = priorStopped?.status === 'failed'
    ? 'failed'
    : priorStopped?.status === 'cancelled'
      ? 'cancelled'
      : await currentPreparedTextPathAsync(abs, rel) ? 'ready' : 'unready';

  const reprocess = reprocessConvertibleSource(abs, rel);
  if (reprocess.status === 'queued') {
    const format = isDocxFile(rel) ? 'docx' : 'pdf';
    telemetry.capture({
      event: 'preparation_user_action',
      action: 'reprocess',
      folder_path: folderRoot,
      file_path: abs,
      format,
      previous_state: previousState,
    });
    return 'conversion';
  }
  throw routeError('this file format cannot be prepared', 415);
}

async function cancelFilePreparationInFolder(relPath: string, folderName?: string): Promise<boolean> {
  const rel = typeof relPath === 'string' ? relPath : '';
  if (!rel) throw routeError('path required', 400);
  const { folderRoot } = await requireRequestFolder(folderName || undefined);
  const abs = await requireExistingFileInFolderAsync(folderRoot, rel);
  return cancelConversionAndWait(sourcePathForAbs(abs), 'user-request');
}

async function prepareConvertibleInFolder(relPath: string, folderName?: string): Promise<void> {
  const rel = requirePreparableRel(relPath);
  const { folderRoot } = await requireRequestFolder(folderName || undefined);
  const abs = await requireExistingFileInFolderAsync(folderRoot, rel);
  if (!prepareConvertibleSource(abs, rel)) {
    throw routeError('only PDF and DOCX files require interactive preparation', 415);
  }
}

export function mount(app: express.Express): void {
  // Opening a DOCX is an explicit user gesture. Queue it in the light lane
  // at interactive priority (or promote the existing queued task).
  app.post('/api/files/prepare', async (req, res) => {
    try {
      await prepareConvertibleInFolder(req.body?.path, parseFolderParam(req.body?.folder));
      res.json({ ok: true });
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  // Trigger a folder sync manually — useful after external edits / file
  // moves. Returns unreadable folders and whether it was cancelled. Defaults
  // to the active folder; accepts `?folder=<name>` to sync any known folder.
  // `fresh=true` requires a scan that starts after the request.
  app.post('/api/sync', async (req, res) => {
    try {
      const explicit = parseFolderParam(req.query.folder);
      const { folderRoot } = await requireRequestFolder(explicit);
      wakeLocalSync(folderRoot);
      const result = await syncFolderNow(folderRoot, {
        reason: 'manual sync',
        ...(req.query.fresh === 'true' ? { fresh: true as const } : {}),
      });
      // `/api/sync` is the explicit "something outside the app may have
      // changed" reconcile hook. Always bump: edited text, non-searchable
      // assets and empty dirs still need the renderer to refresh its visible
      // tree and active read-only tab from disk.
      if (!result.cancelled) noteTreeChanged();
      res.json(result);
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  // Lightweight folder status: searchable source count, folder-scan warning,
  // and preparation progress and failures. `treeVersion` signals app writes
  // and completed reconciles. External filesystem changes are reconciled on
  // window focus; the renderer also refreshes its listing immediately.
  app.get('/api/index-status', async (req, res) => {
    try {
      const { folderRoot } = await requireRequestFolder(parseFolderParam(req.query.folder));
      res.json(buildIndexStatus(folderRoot));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.post('/api/index-warning/dismiss', async (req, res) => {
    try {
      const explicit = parseFolderParam(req.body?.folder);
      const { folderRoot } = await requireRequestFolder(explicit);
      clearIndexWarning(folderRoot);
      res.json({ ok: true });
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  // File reprocess: take a folder-relative path, clear its durable failure
  // row and stale derived artifact, and re-run extraction.
  app.post('/api/files/reprocess', async (req, res) => {
    try {
      const rel = typeof req.body?.path === 'string' ? req.body.path : '';
      const targetFolder = typeof req.body?.folder === 'string' && req.body.folder.trim()
        ? req.body.folder
        : undefined;
      const mode = await reprocessFileInFolder(rel, targetFolder);
      res.json({ ok: true, mode });
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.post('/api/preparation/continue', async (req, res) => {
    try {
      const { folderRoot } = await requireRequestFolder(parseFolderParam(req.body?.folder));
      const priorRemaining = getFolderPreparationPause(folderRoot)?.remainingCount;
      const summary = await continueFolderPreparation(folderRoot);
      telemetry.capture({
        event: 'preparation_user_action',
        action: 'continue_large_queue',
        folder_path: folderRoot,
        ...(priorRemaining !== undefined ? { remaining_count: priorRemaining } : {}),
      });
      res.json({ ok: true, queued: summary.queuedNow });
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.post('/api/preparation/defer', async (req, res) => {
    try {
      const { folderRoot } = await requireRequestFolder(parseFolderParam(req.body?.folder));
      const priorRemaining = getFolderPreparationPause(folderRoot)?.remainingCount;
      deferFolderPreparation(folderRoot);
      telemetry.capture({
        event: 'preparation_user_action',
        action: 'defer_large_queue',
        folder_path: folderRoot,
        ...(priorRemaining !== undefined ? { remaining_count: priorRemaining } : {}),
      });
      res.json({ ok: true });
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.post('/api/files/cancel-preparation', async (req, res) => {
    try {
      const rel = typeof req.body?.path === 'string' ? req.body.path : '';
      const targetFolder = typeof req.body?.folder === 'string' && req.body.folder.trim()
        ? req.body.folder
        : undefined;
      const cancelled = await cancelFilePreparationInFolder(rel, targetFolder);
      res.json({ ok: true, cancelled });
    } catch (err: unknown) {
      sendError(res, err);
    }
  });
}
