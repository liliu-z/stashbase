/**
 * Folder CRUD: create / delete (recursive) / rename and move. Both use the
 * shared `renameWithRollback` ladder + a cross-reference link cascade
 * so anchors elsewhere in the folder still resolve after the move.
 */
import express from 'express';
import path from 'node:path';
import {
  assertNoFileInUseAsync,
  createFolderAsync,
  deleteFolderAsync,
  pathExistsAsync,
  renameFolderAsync,
} from '../active-file-operations.ts';
import { isSameExistingPathAsync, resolveSafeAsync, sanitizeFilename } from '../file-paths.ts';
import { applyRenamePlanAsync, planRenameLinksAsync } from '../links.ts';
import { requireCurrentFolder, toSourcePath } from '../folder.ts';
import { withProjectPathLock, type PathLockScope } from '../project-path-lock.ts';
import { logger } from '../log.ts';
import { withGuardedActiveFolder, sendError } from '../http.ts';
import { moveTargetAsync, renameWithRollback, type MutationTarget } from '../rename-helpers.ts';
import { beginLocalSyncChange, deferLocalSyncChanges } from '../file-sync/events.ts';
import { noteTreeChanged } from '../watcher.ts';
import { clearRecordsUnder } from '../conversion-status.ts';
import { forgetFolderTurnChanges } from '../turn-changes.ts';
import { cancelConversionsUnderAndWait } from '../conversion.ts';
import { discoverConvertibleSources } from '../conversion-dispatch.ts';
import {
  deleteDerivedForSource,
  deleteDerivedUnderFolder,
  knownDerivedSourcesUnderFolder,
  migrateDerivedForMove,
} from '../derived-store.ts';
import { isOnDemandDerivedSource } from '../format.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { isRetrievalEligibleDirectoryPath, isRetrievalEligiblePath } from '../indexable.ts';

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
    await withGuardedActiveFolder(req, res, async () => {
      const requested = typeof req.body?.path === 'string' ? req.body.path.trim() : '';
      if (!requested) { res.status(400).json({ error: 'path required' }); return; }
      try {
        const folderPath = sanitizeFilename(requested);
        const targetAbs = await resolveSafeAsync(folderPath, 'creatable', 'folder', { writable: true });
        const created = await withProjectPathLock([{ path: targetAbs, kind: 'entry' }], () => createFolderAsync(folderPath));
        if (!created) { res.status(409).json({ error: 'folder exists' }); return; }
        noteTreeChanged();
        res.json({ path: folderPath });
      } catch (err: unknown) {
        sendError(res, err);
      }
    });
  });

  app.delete('/api/folders/*', async (req, res) => {
    await withGuardedActiveFolder(req, res, async () => {
      const p = (req.params as any)[0] as string;
      try {
        // Refuse protected aliases before cancelling work or deleting derived state.
        const targetAbs = await resolveSafeAsync(p, 'creatable', 'folder', { writable: true });
        const sourcePrefix = toSourcePath(p);
        const removed = await withProjectPathLock([{ path: targetAbs, kind: 'subtree' }], async () => {
          await cancelConversionsUnderAndWait(sourcePrefix);
          await assertNoFileInUseAsync(p);
          // Recursive delete on disk — the route layer trusts the UI's
          // confirm prompt to be the guardrail against "oops, I just
          // wiped a populated folder".
          try { deleteDerivedUnderFolder(sourcePrefix); }
          catch (err: unknown) { log.warn(`delete_prefix: derived cleanup failed for ${p}:`, err); }
          const publishSync = beginLocalSyncChange(requireCurrentFolder());
          const didRemove = await deleteFolderAsync(p);
          if (didRemove) publishSync({ kind: 'delete' });
          forgetFolderTurnChanges(sourcePrefix);
          if (didRemove) {
            noteTreeChanged();
          }
          try { clearRecordsUnder(sourcePrefix); }
          catch (err: unknown) { log.warn(`delete_prefix: preparation status cleanup failed for ${p}:`, err); }
          return didRemove;
        });
        res.json({ alreadyGone: !removed });
      } catch (err: unknown) {
        sendError(res, err);
      }
    });
  });

  // Rename or move a folder. Body: { new_name } is the new basename, kept
  // in the same parent; { dir } moves the folder, under its own name, into
  // that existing folder-relative folder ('' is the root). Disk move first,
  // then rewrite links elsewhere in the project. If the link update fails,
  // roll back the disk move.
  app.patch('/api/folders/*', async (req, res) => {
    await withGuardedActiveFolder(req, res, async () => {
      const oldPath = (req.params as any)[0] as string;
      const target = typeof req.body?.dir === 'string'
        ? await moveTargetAsync(oldPath, req.body.dir)
        : renameTarget(oldPath, req.body?.new_name);
      if ('error' in target) { res.status(target.status).json({ error: target.error }); return; }
      const newPath = target.path;
      if (newPath === oldPath) { res.json({ path: oldPath }); return; }
      let oldAbs: string;
      let newAbs: string;
      try {
        oldAbs = await resolveSafeAsync(oldPath, 'creatable', 'source folder', { writable: true });
        newAbs = await resolveSafeAsync(newPath, 'creatable', 'target folder', { writable: true });
      } catch (err: unknown) {
        sendError(res, err);
        return;
      }
      const cascadeOn = req.body?.cascade !== false;
      const lockScopes: PathLockScope[] = cascadeOn
        ? [{ path: requireCurrentFolder(), kind: 'subtree' }]
        : [
            { path: oldAbs, kind: 'subtree' },
            { path: newAbs, kind: 'subtree' },
          ];
      await withProjectPathLock(lockScopes, async () => {
        if (!(await pathExistsAsync(oldPath))) {
          res.status(404).json({ error: 'source folder not found' });
          return;
        }
        if ((await pathExistsAsync(newPath)) && !(await isSameExistingPathAsync(oldPath, newPath))) {
          res.status(409).json({ error: 'target already exists' });
          return;
        }
        const oldSourcePrefix = toSourcePath(oldPath);
        const newSourcePrefix = toSourcePath(newPath);
        const oldPrefixIsRetrievalEligible = isRetrievalEligibleDirectoryPath(oldPath);
        const newPrefixIsRetrievalEligible = isRetrievalEligibleDirectoryPath(newPath);
        await cancelConversionsUnderAndWait(oldSourcePrefix);
        const linksSkipped: string[] = [];
        const linkPlan = cascadeOn
          ? await planRenameLinksAsync([{ kind: 'folder', old: oldPath, new: newPath }], linksSkipped)
          : [];

        const publishSync = beginLocalSyncChange(requireCurrentFolder());
        let publishLinkChanges: (() => void) | undefined;
        await renameWithRollback({
          kind: 'folder',
          from: oldPath,
          to: newPath,
          res,
          doDisk: () => renameFolderAsync(oldPath, newPath),
          afterRollback: () => {
            // A queued task may have observed the source missing while the link
            // update was in progress and retired its old identity. Re-scan the
            // restored prefix so rollback restores background work as well as disk.
            if (oldPrefixIsRetrievalEligible) scheduleConversionRediscovery(oldSourcePrefix, oldPath);
          },
          afterDisk: async () => {
            const deferred = cascadeOn ? await deferLocalSyncChanges(() => applyRenamePlanAsync(linkPlan)) : null;
            const applied = deferred?.result ?? null;
            try {
              if (applied?.failed.length) {
                throw new Error(`failed to update links in ${applied.failed.map((f) => f.name).join(', ')}`);
              }
              forgetFolderTurnChanges(oldSourcePrefix);
              publishLinkChanges = deferred?.publish;
            } catch (err) {
              if (applied) await deferLocalSyncChanges(() => applied.rollback());
              throw err;
            }
          },
          okResponse: () => {
            for (const oldDerivedAbs of knownDerivedSourcesUnderFolder(oldSourcePrefix)) {
              if (!isOnDemandDerivedSource(oldDerivedAbs)) continue;
              const rel = filesystemPath.relative(oldSourcePrefix, oldDerivedAbs);
              if (!rel) continue;
              const newDerivedAbs = filesystemPath.absolute(rel, newSourcePrefix);
              const eligible = newPrefixIsRetrievalEligible && isRetrievalEligiblePath(path.posix.join(newPath, rel));
              let migrated = false;
              if (eligible) {
                try { migrated = migrateDerivedForMove(oldDerivedAbs, newDerivedAbs); } catch (err: unknown) {
                  log.warn(`rename_folder: derived migration failed for ${oldDerivedAbs}:`, err);
                }
              }
              if (!migrated) {
                try { deleteDerivedForSource(oldDerivedAbs); } catch (err: unknown) {
                  log.warn(`rename_folder: derived cleanup failed for ${oldDerivedAbs}:`, err);
                }
              }
            }
            try { deleteDerivedUnderFolder(oldSourcePrefix); }
            catch (err: unknown) { log.warn(`rename_folder: old derived cleanup failed for ${oldPath}:`, err); }
            try {
              clearRecordsUnder(oldSourcePrefix);
              clearRecordsUnder(newSourcePrefix);
            } catch (err: unknown) {
              log.warn(`rename_folder: preparation status cleanup failed for ${oldPath}:`, err);
            }
            if (newPrefixIsRetrievalEligible) scheduleConversionRediscovery(newSourcePrefix, newPath);
            publishSync({ kind: 'move' });
            publishLinkChanges?.();
            noteTreeChanged();
            return { path: newPath, ...(linksSkipped.length ? { linksSkipped } : {}) };
          },
        });
      });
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
