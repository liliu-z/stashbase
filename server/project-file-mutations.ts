import fs from 'node:fs';
import path from 'node:path';
import { queueConvertibleSource } from './conversion-dispatch.ts';
import { clearRecord } from './conversion-status.ts';
import { deleteDerivedForSource } from './derived-store.ts';
import { prepareFileOperation } from './file-operation-guard.ts';
import { saveTextFileContent } from './file-save.ts';
import {
  deleteFileAsync,
  pathExistsAsync,
  readTextAsync,
  renameOnDiskAsync,
  planBundleRenameAsync,
} from './active-file-operations.ts';
import { filesystemPath } from './filesystem-path.ts';
import { isSameExistingPathAsync, resolveSafe, resolveSafeAsync } from './file-paths.ts';
import { runWithFolderRoot } from './folder.ts';
import { detectFormat, detectViewerFormat, isConvertibleSource } from './format.ts';
import { contentSizeError, isRetrievalEligiblePath, shouldIndexFilePath } from './indexable.ts';
import {
  normalizeProjectFilePath,
  routeError,
  validateProjectTextMutation,
  validateProjectWritableFolderRel,
} from './project-file-access.ts';
import { readProjectFile } from './project-file-reader.ts';
import { applyRenamePlanAsync, planRenameLinksAsync, type RenameEntry } from './links.ts';
import { errorCode, errorMessage, logger } from './log.ts';
import { indexer } from './state.ts';
import { noteTreeChanged } from './watcher.ts';
import { isWriteDiagnosticActive, writeDiagnosticEvidence, writeDiagnosticStep } from './write-diagnostic-context.ts';
import { writeDiagnosticTextMetrics } from './write-diagnostic-text.ts';
import { fileChanged } from './text-file-transaction.ts';

const log = logger('project-file-mutations');

export async function writeProjectFile(
  rawPath: unknown,
  content: string,
  opts: { baseVersion?: string } = {},
): Promise<{ path: string; version?: string; indexWarning?: string; changed: boolean }> {
  const target = await normalizeProjectFilePath(rawPath);
  writeDiagnosticStep('validation', 'validate_write_target_and_text', () => {
    validateProjectWritableFolderRel(target.folderRel);
    validateProjectTextMutation(content);
  }, { content: writeDiagnosticTextMetrics(content) });
  return runWithFolderRoot(target.folderRoot, async () => {
    const result = await saveTextFileContent(target.folderRel, content, opts);
    return { path: target.abs, version: result.version, indexWarning: result.indexWarning, changed: result.changed };
  });
}

export async function editProjectFile(
  rawPath: unknown,
  oldText: string,
  newText: string,
  opts: { replaceAll?: boolean; baseVersion?: string } = {},
): Promise<{ path: string; replacements: number; version?: string; indexWarning?: string; changed: boolean }> {
  const current = await readProjectFile(rawPath);
  const { next, replacements } = writeDiagnosticStep('edit_match', 'match_edit_text', () => {
    if (current.derived) {
      throw routeError('edit_file cannot edit derived PDF, DOCX, XLSX or ODS text; create or edit a UTF-8 text source file instead', 415, 'UNSUPPORTED_FORMAT');
    }
    if (current.readOnly) {
      throw routeError(
        `edit_file cannot edit read-only ${current.encoding ?? 'non-UTF-8'} files; StashBase only edits UTF-8 text files`,
        415,
        'UNSUPPORTED_ENCODING',
      );
    }
    if (opts.baseVersion !== undefined && opts.baseVersion !== current.version) {
      throw fileChanged(current.version ?? null);
    }
    const count = oldText ? countOccurrences(current.content, oldText) : Number(current.content === '');
    // These comparisons explain a refused literal edit; they never authorize a
    // replacement or retain either string in the diagnostic attachment.
    let normalizedCounts: Record<string, number> | null = null;
    if (count === 0 && oldText && isWriteDiagnosticActive()) {
      const normalizeLines = (text: string) => text.replace(/\r\n?/g, '\n');
      const sourceNfc = current.content.normalize('NFC');
      const needleNfc = oldText.normalize('NFC');
      normalizedCounts = {
        nfc: countOccurrences(sourceNfc, needleNfc),
        line_endings: countOccurrences(normalizeLines(current.content), normalizeLines(oldText)),
        nfc_and_line_endings: countOccurrences(normalizeLines(sourceNfc), normalizeLines(needleNfc)),
      };
    }
    writeDiagnosticEvidence('edit_match_result', {
      match_count: count,
      replace_all: opts.replaceAll === true,
      comparison: 'literal_utf16',
      normalization_applied: 'none',
      diagnostic_normalized_match_counts: normalizedCounts,
      source: writeDiagnosticTextMetrics(current.content),
      old_text: writeDiagnosticTextMetrics(oldText),
      new_text: writeDiagnosticTextMetrics(newText),
      read_version: current.version ?? null,
      request_version: opts.baseVersion ?? null,
    });
    if (!oldText) {
      if (count === 0) throw routeError('empty old_text only matches an empty file. Read the current file and copy the exact text to replace.', 409, 'EDIT_MISMATCH');
      return { next: newText, replacements: 1 };
    }
    if (count === 0) {
      throw routeError('old_text not found. Read the current file and copy a literal excerpt, including whitespace and line endings.', 409, 'EDIT_MISMATCH');
    }
    if (!opts.replaceAll && count > 1) {
      throw routeError('old_text matched multiple times. Include surrounding text to match one occurrence. Set replace_all=true only to change every match.', 409, 'EDIT_AMBIGUOUS');
    }
    return {
      next: opts.replaceAll ? current.content.split(oldText).join(newText) : current.content.replace(oldText, () => newText),
      replacements: opts.replaceAll ? count : 1,
    };
  });
  const written = await writeProjectFile(rawPath, next, { baseVersion: opts.baseVersion ?? current.version });
  return { ...written, replacements };
}

function countOccurrences(content: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const index = content.indexOf(needle, offset);
    if (index < 0) return count;
    count++;
    offset = index + needle.length;
  }
}

// Overlapping moves of one file both reported success on Windows, where a
// rename follows the opened file, so the first caller's path was wrong.
// ponytail: one move at a time per host; per-source queues if bulk moves need throughput.
let moveQueue: Promise<unknown> = Promise.resolve();

export function moveProjectFile(
  rawPath: unknown,
  rawNewPath: unknown,
  opts: { cascade?: boolean; allowOpaque?: boolean } = {},
): Promise<{ path: string; oldPath: string; linksUpdated: number; linksSkipped?: string[]; indexWarning?: string }> {
  const move = moveQueue.then(() => moveProjectFileNow(rawPath, rawNewPath, opts));
  moveQueue = move.catch(() => undefined);
  return move;
}

async function moveProjectFileNow(
  rawPath: unknown,
  rawNewPath: unknown,
  opts: { cascade?: boolean; allowOpaque?: boolean },
): Promise<{ path: string; oldPath: string; linksUpdated: number; linksSkipped?: string[]; indexWarning?: string }> {
  const [oldTarget, newTarget] = await Promise.all([
    normalizeProjectFilePath(rawPath),
    normalizeProjectFilePath(rawNewPath),
  ]);
  if (!(await filesystemPath.equalAsync(oldTarget.folderRoot, newTarget.folderRoot))) {
    throw routeError('move_file currently supports moves within the same folder only', 400);
  }
  validateProjectWritableFolderRel(oldTarget.folderRel);
  validateProjectWritableFolderRel(newTarget.folderRel);
  return runWithFolderRoot(oldTarget.folderRoot, async () => {
    const oldFormat = detectViewerFormat(oldTarget.folderRel);
    const opaque = oldFormat == null;
    if (opaque && !opts.allowOpaque) throw routeError('unsupported format', 415, 'UNSUPPORTED_FORMAT');
    if (opaque) {
      const source = sourceKindNoFollow(oldTarget.folderRel);
      if (source === 'missing') throw routeError('not found', 404);
      if (source === 'other') {
        throw routeError('source is not a regular file; move_file moves one file at a time, not folders', 415, 'UNSUPPORTED_FORMAT');
      }
    }
    const oldStructuredFormat = detectFormat(oldTarget.folderRel);
    const newFormat = oldStructuredFormat ? detectFormat(newTarget.folderRel) : detectViewerFormat(newTarget.folderRel);
    if (!opaque && newFormat !== oldFormat) {
      throw routeError(`new_path must keep a ${oldFormat} extension`, 400);
    }
    // A workbench-only file has no format to validate against, so its
    // extension is the only identity a move must preserve.
    if (opaque && path.extname(newTarget.folderRel).toLocaleLowerCase() !== path.extname(oldTarget.folderRel).toLocaleLowerCase()) {
      throw routeError('new_path must keep the original extension', 400);
    }
    const viewerOnly = !opaque && !oldStructuredFormat && isConvertibleSource(oldTarget.folderRel);
    if (!(await pathExistsAsync(oldTarget.folderRel))) throw routeError('not found', 404);
    if ((await pathExistsAsync(newTarget.folderRel)) && !(await isSameExistingPathAsync(oldTarget.folderRel, newTarget.folderRel))) {
      throw routeError('target exists', 409);
    }
    const bundleEntry = await planBundleRenameAsync(oldTarget.folderRel, newTarget.folderRel);
    await prepareFileOperation(oldTarget.folderRel);
    const renames: RenameEntry[] = [{ kind: 'file', old: oldTarget.folderRel, new: newTarget.folderRel }];
    if (bundleEntry) renames.push(bundleEntry);
    const cascadeOn = oldStructuredFormat !== 'json' && opts.cascade !== false;
    const linksSkipped: string[] = [];
    const linkPlan = cascadeOn ? await planRenameLinksAsync(renames, linksSkipped, oldTarget.folderRel) : [];
    const undoDisk = await renameOnDiskAsync(oldTarget.folderRel, newTarget.folderRel, bundleEntry);
    const applied = cascadeOn ? await applyRenamePlanAsync(linkPlan, true) : null;
    if (applied?.failed.length) {
      await applied.rollback();
      try {
        await undoDisk();
      } catch (rollback) {
        log.warn(`project move: could not restore ${oldTarget.folderRel} after a failed link update:`, rollback);
        noteTreeChanged();
        throw routeError('The file move was partially applied. Refresh Files to check the original and destination paths.', 500, 'FILE_MOVE_PARTIAL');
      }
      throw routeError(`failed to update links in ${applied.failed.map((failure) => failure.name).join(', ')}`, 500);
    }
    noteTreeChanged();

    let indexWarning: string | undefined;
    try {
      const newPathIsRetrievalEligible = isRetrievalEligiblePath(newTarget.folderRel);
      if (opaque) {
        await indexer.deleteFile(oldTarget.abs).catch((err) => {
          log.warn(`project move: failed to remove opaque source index row ${oldTarget.abs}:`, err);
        });
        await indexer.deleteFile(newTarget.abs).catch((err) => {
          log.warn(`project move: failed to remove opaque target index row ${newTarget.abs}:`, err);
        });
      } else if (viewerOnly) {
        clearRecord(oldTarget.abs);
        clearRecord(newTarget.abs);
        try { deleteDerivedForSource(oldTarget.abs); } catch (err: unknown) {
          log.warn(`project move: old derived cleanup failed for ${oldTarget.abs}:`, err);
        }
        try { deleteDerivedForSource(newTarget.abs); } catch (err: unknown) {
          log.warn(`project move: stale target derived cleanup failed for ${newTarget.abs}:`, err);
        }
        await indexer.deleteFile(oldTarget.abs).catch((err) => {
          log.warn(`project move: failed to remove old source index row ${oldTarget.abs}:`, err);
        });
        if (newPathIsRetrievalEligible) {
          try {
            if (!queueConvertibleSource(newTarget.abs, newTarget.folderRel)) {
              throw new Error(`no conversion owner for ${oldFormat} source`);
            }
          } catch (err: unknown) {
            log.warn(`project move: conversion kickoff failed for ${newTarget.abs}:`, err);
          }
          indexWarning = 'Searchable text is being regenerated in the background.';
        }
      } else if (!newPathIsRetrievalEligible) {
        await indexer.deleteFile(oldTarget.abs).catch((err) => {
          log.warn(`project move: failed to remove hidden source index row ${oldTarget.abs}:`, err);
        });
        await indexer.deleteFile(newTarget.abs).catch((err) => {
          log.warn(`project move: failed to remove hidden target index row ${newTarget.abs}:`, err);
        });
      } else {
        const movedContent = (await readTextAsync(newTarget.folderRel)) ?? '';
        const tooLarge = contentSizeError(movedContent);
        if (tooLarge) {
          await indexer.deleteFile(oldTarget.abs).catch((err) => {
            log.warn(`project move: failed to remove old index row ${oldTarget.abs}:`, err);
          });
          indexWarning = `${tooLarge}. The file moved, but it won't be searchable until you split or reduce it and run sync.`;
        } else {
          await indexer.renameFile(oldTarget.abs, newTarget.abs, movedContent);
        }
      }
      for (const updated of applied?.updated ?? []) {
        if (updated.name === newTarget.folderRel) continue;
        if (!shouldIndexFilePath(updated.name)) {
          await indexer.deleteFile(filesystemPath.join(oldTarget.folderRoot, updated.name));
          continue;
        }
        const body = await readTextAsync(updated.name);
        if (body != null) await indexer.upsertFile(filesystemPath.join(oldTarget.folderRoot, updated.name), body);
      }
    } catch (err) {
      // The disk move is already valid. Report search-projection lag instead of
      // rolling it back after link rewrites have completed.
      await indexer.deleteFile(oldTarget.abs).catch((cleanupErr) => {
        log.warn(`project move: stale-source cleanup failed for ${oldTarget.abs}:`, cleanupErr);
      });
      indexWarning = `Moved, but the file couldn't be updated for search: ${errorMessage(err)}`;
    }
    return {
      oldPath: oldTarget.abs,
      path: newTarget.abs,
      linksUpdated: linkPlan.reduce((total, plan) => total + plan.changes, 0),
      ...(linksSkipped.length ? { linksSkipped } : {}),
      indexWarning,
    };
  });
}

export async function deleteProjectFile(
  rawPath: unknown,
): Promise<{ path: string; alreadyGone: boolean; indexWarning?: string }> {
  const target = await normalizeProjectFilePath(rawPath);
  validateProjectWritableFolderRel(target.folderRel);
  return runWithFolderRoot(target.folderRoot, async () => {
    // Deletion owns a source path, not its preview or text format. Validate
    // containment even for missing files before cancelling work or cleaning
    // up; the shared write guard also refuses a path whose real location,
    // through a directory alias or link, is a protected segment such as .git.
    const sourcePath = await resolveSafeAsync(target.folderRel, 'creatable', 'file', { writable: true });
    let stat: fs.Stats | undefined;
    try { stat = await fs.promises.lstat(sourcePath); }
    catch (err: unknown) {
      if (errorCode(err) !== 'ENOENT') throw err;
    }
    if (stat && !stat.isFile()) {
      throw routeError('source is not a regular file', 415, 'UNSUPPORTED_FORMAT');
    }
    await prepareFileOperation(target.folderRel);
    const removed = await deleteFileAsync(target.folderRel);
    try { deleteDerivedForSource(target.abs); }
    catch (err: unknown) { log.warn(`project delete: derived cleanup failed for ${target.abs}:`, err); }
    try { clearRecord(target.abs); }
    catch (err: unknown) { log.warn(`project delete: preparation status cleanup failed for ${target.abs}:`, err); }
    if (removed) {
      noteTreeChanged();
    }
    let indexWarning: string | undefined;
    try { await indexer.deleteFile(target.abs); }
    catch (err: unknown) {
      log.warn(`project delete: index cleanup failed for ${target.abs}:`, err);
      indexWarning = 'Deleted, but search-data cleanup failed. Run sync to reconcile.';
    }
    return {
      path: target.abs,
      alreadyGone: !removed,
      ...(indexWarning ? { indexWarning } : {}),
    };
  });
}

function sourceKindNoFollow(folderRel: string): 'file' | 'missing' | 'other' {
  try {
    return fs.lstatSync(resolveSafe(folderRel)).isFile() ? 'file' : 'other';
  } catch (error: unknown) {
    const code = errorCode(error);
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'other';
  }
}
