/**
 * Folder CRUD: create / delete (recursive) / rename and move. Both use the
 * shared `renameWithRollback` ladder + a cross-reference link cascade
 * so anchors elsewhere in the folder still resolve after the move.
 */
import express from 'express';
import {
  createFolderAsync,
  deleteFolderAsync,
  pathExistsAsync,
  readTextAsync,
  renameFolderAsync,
} from '../active-file-operations.ts';
import { isSameExistingPathAsync, resolveSafeAsync, sanitizeFilename } from '../file-paths.ts';
import { listIndexableTextFilesUnderAsync } from '../file-listing.ts';
import { applyRenamePlanAsync, planRenameLinksAsync } from '../links.ts';
import { toSourcePath } from '../folder.ts';
import { logger } from '../log.ts';
import { indexer } from '../state.ts';
import { guardExplicitFolder, sendError } from '../http.ts';
import { moveTargetAsync, renameWithRollback, type MutationTarget } from '../rename-helpers.ts';
import { noteTreeChanged } from '../watcher.ts';
import { clearRecordsUnder } from '../conversion-status.ts';
import { forgetFolderTurnChanges } from '../turn-changes.ts';
import { cancelConversionsUnderAndWait } from '../conversion.ts';
import { discoverConvertibleSources } from '../conversion-dispatch.ts';
import { deleteDerivedUnderFolder } from '../derived-store.ts';
import {
  isRetrievalEligibleDirectoryPath,
  shouldIndexFilePath,
} from '../indexable.ts';

const log = logger('routes/folders');

function scheduleConversionRediscovery(sourcePrefix: string, displayPath: string): void {
  setImmediate(() => {
    void discoverConvertibleSources(sourcePrefix).catch((err: unknown) => {
      log.warn(`rename_folder: conversion rediscovery failed for ${displayPath}:`, err);
    });
  });
}

export function mount(app: express.Express): void {
  app.post('/api/folders', async (req, res) => {
    if (!(await guardExplicitFolder(req, res))) return;
    const requested = typeof req.body?.path === 'string' ? req.body.path.trim() : '';
    if (!requested) return res.status(400).json({ error: 'path required' });
    try {
      const folderPath = sanitizeFilename(requested);
      if (!(await createFolderAsync(folderPath))) return res.status(409).json({ error: 'folder exists' });
      noteTreeChanged();
      res.json({ path: folderPath });
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.delete('/api/folders/*', async (req, res) => {
    if (!(await guardExplicitFolder(req, res))) return;
    const p = (req.params as any)[0] as string;
    try {
      // Refuse protected aliases before cancelling work or deleting derived state.
      await resolveSafeAsync(p, 'creatable', 'folder', { writable: true });
      const sourcePrefix = toSourcePath(p);
      await cancelConversionsUnderAndWait(sourcePrefix);
      // Recursive delete on disk — the route layer trusts the UI's
      // confirm prompt to be the guardrail against "oops, I just
      // wiped a populated folder". Do not acknowledge completion until
      // the old semantic prefix has also been removed.
      try { deleteDerivedUnderFolder(sourcePrefix); }
      catch (err: unknown) { log.warn(`delete_prefix: derived cleanup failed for ${p}:`, err); }
      const removed = await deleteFolderAsync(p);
      forgetFolderTurnChanges(sourcePrefix);
      if (removed) {
        noteTreeChanged();
      }
      try { clearRecordsUnder(toSourcePath(p)); }
      catch (err: unknown) { log.warn(`delete_prefix: preparation status cleanup failed for ${p}:`, err); }
      await indexer.deletePathPrefix(sourcePrefix);
      res.json({ alreadyGone: !removed });
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  // Rename or move a folder. Body: { new_name } is the new basename, kept
  // in the same parent; { dir } moves the folder, under its own name, into
  // that existing folder-relative folder ('' is the root). Disk move first,
  // then bring the index along by re-embedding every file under the old
  // prefix at its new path (slow — see mfs.md §B3). If the index step
  // fails, roll back the disk move.
  app.patch('/api/folders/*', async (req, res) => {
    if (!(await guardExplicitFolder(req, res))) return;
    const oldPath = (req.params as any)[0] as string;
    const target = typeof req.body?.dir === 'string'
      ? await moveTargetAsync(oldPath, req.body.dir)
      : renameTarget(oldPath, req.body?.new_name);
    if ('error' in target) return res.status(target.status).json({ error: target.error });
    const newPath = target.path;
    if (newPath === oldPath) return res.json({ path: oldPath });
    try {
      await resolveSafeAsync(oldPath, 'creatable', 'source folder', { writable: true });
      await resolveSafeAsync(newPath, 'creatable', 'target folder', { writable: true });
    } catch (err: unknown) {
      sendError(res, err);
      return;
    }
    if (!(await pathExistsAsync(oldPath))) return res.status(404).json({ error: 'source folder not found' });
    if ((await pathExistsAsync(newPath)) && !(await isSameExistingPathAsync(oldPath, newPath))) {
      return res.status(409).json({ error: 'target already exists' });
    }
    const oldSourcePrefix = toSourcePath(oldPath);
    const newSourcePrefix = toSourcePath(newPath);
    const oldPrefixIsRetrievalEligible = isRetrievalEligibleDirectoryPath(oldPath);
    const newPrefixIsRetrievalEligible = isRetrievalEligibleDirectoryPath(newPath);
    await cancelConversionsUnderAndWait(oldSourcePrefix);
    const cascadeOn = req.body?.cascade !== false;
    const linksSkipped: string[] = [];
    const linkPlan = cascadeOn
      ? await planRenameLinksAsync([{ kind: 'folder', old: oldPath, new: newPath }], linksSkipped)
      : [];

    await renameWithRollback({
      kind: 'folder',
      from: oldPath,
      to: newPath,
      res,
      doDisk: () => renameFolderAsync(oldPath, newPath),
      afterRollback: () => {
        // A queued task may have observed the source missing while the index
        // update was in progress and retired its old identity. Re-scan the
        // restored prefix so rollback restores background work as well as disk.
        if (oldPrefixIsRetrievalEligible) scheduleConversionRediscovery(oldSourcePrefix, oldPath);
      },
      doIndex: async () => {
        const applied = cascadeOn ? await applyRenamePlanAsync(linkPlan) : null;
        try {
          if (applied?.failed.length) {
            throw new Error(`failed to update links in ${applied.failed.map((f) => f.name).join(', ')}`);
          }

          for (const updated of applied?.updated ?? []) {
            if (!shouldIndexFilePath(updated.name)) {
              await indexer.deleteFile(toSourcePath(updated.name));
            }
          }
          if (!newPrefixIsRetrievalEligible) {
            // The disk move is valid Workbench behavior, but the retrieval
            // owner must forget the old identity and must not traverse the
            // newly hidden subtree to build a replacement payload.
            await indexer.deletePathPrefix(oldSourcePrefix);
          } else {
            // Cascade before the index call so files whose links we rewrite
            // are projected with their fresh content in one pass.
            // Re-collect bodies from the new locations (cascade may have
            // rewritten some). renamePathPrefix's contract takes OLD-keyed
            // entries, so we map new → old names.
            const filesUnder = (await listIndexableTextFilesUnderAsync(newPath))
              .map((f) => ({
                // Indexer's renamePathPrefix takes OLD-keyed absolute paths.
                path: toSourcePath(oldPath + f.name.slice(newPath.length)),
                content: f.content,
              }));
            await indexer.renamePathPrefix(toSourcePath(oldPath), toSourcePath(newPath), filesUnder);
          }

          // Files OUTSIDE the renamed folder that had links rewritten
          // need a separate upsert — the prefix rename only touches rows
          // under oldPath.
          for (const u of applied?.updated ?? []) {
            if (u.name === newPath || u.name.startsWith(newPath + '/')) continue;
            if (!shouldIndexFilePath(u.name)) continue;
            const body = await readTextAsync(u.name);
            if (body == null) continue;
            await indexer.upsertFile(toSourcePath(u.name), body);
          }
          forgetFolderTurnChanges(oldSourcePrefix);
        } catch (err) {
          await applied?.rollback();
          throw err;
        }
      },
      okResponse: () => {
        try { deleteDerivedUnderFolder(oldSourcePrefix); }
        catch (err: unknown) { log.warn(`rename_folder: old derived cleanup failed for ${oldPath}:`, err); }
        if (newPrefixIsRetrievalEligible) scheduleConversionRediscovery(newSourcePrefix, newPath);
        noteTreeChanged();
        return { path: newPath, ...(linksSkipped.length ? { linksSkipped } : {}) };
      },
    });
  });
}

function renameTarget(oldPath: string, rawName: unknown): MutationTarget {
  const requested = typeof rawName === 'string' ? rawName.trim() : '';
  if (!requested) return { error: 'new_name required', status: 400 };
  if (requested.includes('/')) return { error: 'new_name must not contain "/"', status: 400 };
  const lastSlash = oldPath.lastIndexOf('/');
  const parent = lastSlash >= 0 ? oldPath.slice(0, lastSlash + 1) : '';
  return { path: sanitizeFilename(parent + requested) };
}
