/**
 * Shared rename machinery used by both the file and folder rename
 * routes:
 *   - `moveTargetAsync` — where a move into another folder lands.
 *   - `renameWithRollback` — disk-first, index-second, with rollback
 *     of the disk rename if the index step fails.
 */
import express from 'express';
import { directoryExistsAsync } from './active-file-operations.ts';
import { normalizeFolderRelativePath } from './folder-relative-path.ts';
import { logger, errorMessage } from './log.ts';
import { sendError } from './http.ts';

const log = logger('rename');

export type MutationTarget = { path: string } | { error: string; status: number };

/** A move keeps the entry's leaf name exactly as it is on disk and changes
 *  only its parent, which must already be a folder: a stale listing never
 *  recreates a folder that is gone. A folder never moves into itself. */
export async function moveTargetAsync(oldPath: string, rawDir: string): Promise<MutationTarget> {
  const dir = rawDir.replace(/\/+$/, '');
  if (dir) {
    try {
      normalizeFolderRelativePath(dir, { allowQuotes: true, label: 'dir', writable: true });
    } catch (err: unknown) {
      return { error: errorMessage(err), status: 400 };
    }
    if (dir === oldPath || dir.startsWith(`${oldPath}/`)) {
      return { error: 'a folder cannot move into itself', status: 400 };
    }
    if (!(await directoryExistsAsync(dir))) return { error: 'destination folder not found', status: 404 };
  }
  const leaf = oldPath.slice(oldPath.lastIndexOf('/') + 1);
  return { path: dir ? `${dir}/${leaf}` : leaf };
}

/** Two-step rename with rollback: disk first, then index. If index
 *  fails we undo disk; if undo also fails we surface a 500 with an
 *  actionable reconciliation hint. */
export async function renameWithRollback(opts: {
  kind: 'file' | 'folder';
  from: string;
  to: string;
  res: express.Response;
  doDisk: () => Promise<() => Promise<void>>;
  afterRollback?: () => void;
  doIndex: () => Promise<void>;
  /** Lazy so callers can include values computed inside `doIndex`
   *  (e.g. the file rename returns a `linksUpdated` count that the
   *  cascade step produces). */
  okResponse: () => Record<string, unknown>;
}): Promise<void> {
  const { kind, from, to, res, doDisk, afterRollback, doIndex, okResponse } = opts;
  let undoDisk: () => Promise<void>;
  try {
    undoDisk = await doDisk();
  } catch (err: unknown) {
    sendError(res, err);
    return;
  }
  try {
    await doIndex();
    res.json(okResponse());
  } catch (err: unknown) {
    log.warn(`${kind} rename: index update failed for ${from} → ${to}:`, err);
    try {
      await undoDisk();
      afterRollback?.();
    } catch (rb: unknown) {
      log.warn(
        `${kind} rename: rollback failed; disk is at ${to} but index still references ${from}. ` +
          `POST /api/sync to reconcile. (${errorMessage(rb)})`,
      );
      res.status(500).json({
        error: 'rename half-applied — call POST /api/sync to reconcile',
        [kind === 'file' ? 'name' : 'path']: to,
      });
      return;
    }
    sendError(res, err);
  }
}
