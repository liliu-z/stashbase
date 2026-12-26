import fs from 'node:fs';
import path from 'node:path';
import { isAutoConvertibleSource, queueConvertibleSource } from './conversion-dispatch.ts';
import { clearRecord } from './conversion-status.ts';
import { deleteDerivedForSource, migrateDerivedForMove } from './derived-store.ts';
import { prepareFileOperation } from './file-operation-guard.ts';
import { saveTextFileContent } from './file-save.ts';
import {
  bundleDirSibling,
  deleteFileAsync,
  pathExistsAsync,
  renameOnDiskAsync,
  planBundleRenameAsync,
} from './active-file-operations.ts';
import { filesystemPath } from './filesystem-path.ts';
import { isSameExistingPathAsync, resolveSafe, resolveSafeAsync } from './file-paths.ts';
import { runWithFolderRoot } from './folder.ts';
import { detectFormat, detectViewerFormat, supportsDerivedNote } from './format.ts';
import { isRetrievalEligiblePath } from './indexable.ts';
import {
  normalizeProjectFilePath,
  routeError,
  validateProjectTextMutation,
  validateProjectWritableFolderRel,
} from './project-file-access.ts';
import { readProjectFile } from './project-file-reader.ts';
import { applyRenamePlanAsync, planRenameLinksAsync, type RenameEntry } from './links.ts';
import { errorCode, logger } from './log.ts';
import { beginLocalSyncChange, deferLocalSyncChanges } from './file-sync/events.ts';
import { noteTreeChanged } from './watcher.ts';
import { fileChanged } from './text-file-transaction.ts';
import { withProjectPathLock, type PathLockScope } from './project-path-lock.ts';

const log = logger('project-file-mutations');

export async function writeProjectFile(
  rawPath: unknown,
  content: string,
  opts: { baseVersion?: string; overwrite?: boolean } = {},
): Promise<{ path: string; version?: string; indexWarning?: string; changed: boolean }> {
  const target = await normalizeProjectFilePath(rawPath);
  validateProjectWritableFolderRel(target.folderRel);
  validateProjectTextMutation(content);
  const saveOpts = opts.baseVersion !== undefined
    ? { baseVersion: opts.baseVersion }
    : opts.overwrite === true
      ? {}
      : { baseVersion: 'absent' as const };
  return runWithFolderRoot(target.folderRoot, async () => {
    try {
      const result = await saveTextFileContent(target.folderRel, content, saveOpts);
      return { path: target.abs, version: result.version, indexWarning: result.indexWarning, changed: result.changed };
    } catch (error: unknown) {
      if (
        opts.baseVersion === undefined
        && opts.overwrite !== true
        && (error as { code?: unknown })?.code === 'FILE_CHANGED'
      ) {
        const currentVersion = (error as { currentVersion?: string | null }).currentVersion ?? null;
        throw Object.assign(
          routeError(
            'file already exists; use edit_file to modify it, pass baseVersion from read_file, or pass overwrite=true to replace it',
            409,
            'FILE_EXISTS',
          ),
          { currentVersion },
        );
      }
      throw error;
    }
  });
}

export async function editProjectFile(
  rawPath: unknown,
  oldText: string,
  newText: string,
  opts: { replaceAll?: boolean; baseVersion?: string } = {},
): Promise<{ path: string; replacements: number; version?: string; indexWarning?: string; changed: boolean }> {
  const current = await readProjectFile(rawPath);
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
  const { next, replacements } = replaceEditTarget(current.content, oldText, newText, opts.replaceAll === true);
  const written = await writeProjectFile(rawPath, next, { baseVersion: opts.baseVersion ?? current.version });
  return { ...written, replacements };
}

function replaceEditTarget(
  content: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): { next: string; replacements: number } {
  if (!oldText) {
    if (content !== '') {
      throw routeError('empty old_text only matches an empty file. Read the current file and copy the exact text to replace.', 409, 'EDIT_MISMATCH');
    }
    return { next: newText, replacements: 1 };
  }

  const literalStarts = findLiteralOccurrences(content, oldText);
  if (literalStarts.length > 0) {
    if (!replaceAll && literalStarts.length > 1) {
      throw routeError('old_text matched multiple times. Include surrounding text to match one occurrence. Set replace_all=true only to change every match.', 409, 'EDIT_AMBIGUOUS');
    }
    const rawOffsets: number[] = [];
    for (const start of literalStarts) rawOffsets.push(start, start + oldText.length);
    return {
      next: replaceRawSpans(content, rawOffsets, newText),
      replacements: literalStarts.length,
    };
  }

  // LLM tool callers commonly normalize CRLF/CR to LF; retry on normalized
  // line endings only after an exact literal search finds nothing.
  if (/\r/.test(content) || /\r/.test(oldText)) {
    const oldNorm = oldText.replace(/\r\n|\r/g, '\n');
    const normContent = content.replace(/\r\n|\r/g, '\n');
    const normStarts = findOccurrences(normContent, oldNorm);
    if (normStarts.length > 1 && !replaceAll) {
      throw routeError('old_text matched multiple times. Include surrounding text to match one occurrence. Set replace_all=true only to change every match.', 409, 'EDIT_AMBIGUOUS');
    }
    if (normStarts.length > 0) {
      const targets: number[] = [];
      for (const start of normStarts) targets.push(start, start + oldNorm.length);
      return {
        next: replaceRawSpans(content, mapNormalizedOffsets(content, targets), newText),
        replacements: normStarts.length,
      };
    }
  }

  throw routeError('old_text not found. Read the current file and copy a literal excerpt, including whitespace and indentation.', 409, 'EDIT_MISMATCH');
}

/** Find non-overlapping literal matches without splitting a CRLF pair. */
function findLiteralOccurrences(content: string, needle: string): number[] {
  const startsWithLf = needle.startsWith('\n');
  const endsWithCr = needle.endsWith('\r');
  if (!startsWithLf && !endsWithCr) return findOccurrences(content, needle);
  const starts: number[] = [];
  let offset = 0;
  while (true) {
    const index = content.indexOf(needle, offset);
    if (index < 0) return starts;
    const splitsLeadingCrlf = startsWithLf && index > 0 && content[index - 1] === '\r';
    const splitsTrailingCrlf = endsWithCr && content[index + needle.length] === '\n';
    if (splitsLeadingCrlf || splitsTrailingCrlf) {
      offset = index + 1;
      continue;
    }
    starts.push(index);
    offset = index + needle.length;
  }
}

function replaceRawSpans(content: string, rawOffsets: readonly number[], newText: string): string {
  let next = '';
  let cursor = 0;
  for (let i = 0; i < rawOffsets.length; i += 2) {
    const rawStart = rawOffsets[i]!;
    const rawEnd = rawOffsets[i + 1]!;
    next += content.slice(cursor, rawStart) + newText;
    cursor = rawEnd;
  }
  return next + content.slice(cursor);
}

function findOccurrences(content: string, needle: string): number[] {
  const starts: number[] = [];
  let offset = 0;
  while (true) {
    const index = content.indexOf(needle, offset);
    if (index < 0) return starts;
    starts.push(index);
    offset = index + needle.length;
  }
}

function mapNormalizedOffsets(content: string, targets: readonly number[]): number[] {
  const rawOffsets = new Array<number>(targets.length);
  let raw = 0;
  let norm = 0;
  let t = 0;
  while (t < targets.length && raw < content.length) {
    while (t < targets.length && targets[t] === norm) {
      rawOffsets[t++] = raw;
    }
    if (t >= targets.length) break;
    if (content[raw] === '\r' && content[raw + 1] === '\n') raw += 2;
    else raw += 1;
    norm += 1;
  }
  while (t < targets.length) rawOffsets[t++] = raw;
  return rawOffsets;
}

export async function moveProjectFile(
  rawPath: unknown,
  rawNewPath: unknown,
  opts: { cascade?: boolean; allowOpaque?: boolean } = {},
): Promise<{ path: string; oldPath: string; linksUpdated: number; linksSkipped?: string[]; indexWarning?: string }> {
  const [oldTarget, newTarget] = await Promise.all([
    normalizeProjectFilePath(rawPath),
    normalizeProjectFilePath(rawNewPath, 'move-target'),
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
    const oldAbs = await resolveSafeAsync(oldTarget.folderRel, 'creatable', 'file', { writable: true });
    const newAbs = await resolveSafeAsync(newTarget.folderRel, 'creatable', 'file', { writable: true });
    const cascadeOn = oldStructuredFormat !== 'json' && opts.cascade !== false;
    // A cascading move scans and rewrites links across the project; hold the
    // project subtree lock so concurrent saves/deletes in this project serialize
    // cleanly while unrelated projects proceed in parallel. Non-cascading moves
    // lock the source and destination entries plus any companion `_files` subtrees.
    const lockScopes: PathLockScope[] = cascadeOn
      ? [{ path: oldTarget.folderRoot, kind: 'subtree' }]
      : [
          { path: oldAbs, kind: 'entry' },
          { path: newAbs, kind: 'entry' },
          ...(await companionBundleLockScopes([oldTarget.folderRel, newTarget.folderRel])),
        ];
    return withProjectPathLock(lockScopes, async () => {
      if (opaque) {
        const source = sourceKindNoFollow(oldTarget.folderRel);
        if (source === 'missing') throw routeError('not found', 404);
        if (source === 'other') {
          throw routeError('source is not a regular file; move_file moves one file at a time, not folders', 415, 'UNSUPPORTED_FORMAT');
        }
      }
      const viewerOnly = !opaque && !oldStructuredFormat && supportsDerivedNote(oldTarget.folderRel);
      if (!(await pathExistsAsync(oldTarget.folderRel))) throw routeError('not found', 404);
      if ((await pathExistsAsync(newTarget.folderRel)) && !(await isSameExistingPathAsync(oldTarget.folderRel, newTarget.folderRel))) {
        throw routeError('target exists', 409);
      }
      const bundleEntry = await planBundleRenameAsync(oldTarget.folderRel, newTarget.folderRel);
      await prepareFileOperation(oldTarget.folderRel);
      const renames: RenameEntry[] = [{ kind: 'file', old: oldTarget.folderRel, new: newTarget.folderRel }];
      if (bundleEntry) renames.push(bundleEntry);
      const linksSkipped: string[] = [];
      const linkPlan = cascadeOn ? await planRenameLinksAsync(renames, linksSkipped, oldTarget.folderRel) : [];
      const publishSync = beginLocalSyncChange(oldTarget.folderRoot);
      const undoDisk = await renameOnDiskAsync(oldTarget.folderRel, newTarget.folderRel, bundleEntry);
      const deferred = cascadeOn ? await deferLocalSyncChanges(() => applyRenamePlanAsync(linkPlan, true)) : null;
      const applied = deferred?.result ?? null;
      if (applied?.failed.length) {
        await deferLocalSyncChanges(() => applied.rollback());
        try {
          await undoDisk();
        } catch (rollback) {
          log.warn(`project move: could not restore ${oldTarget.folderRel} after a failed link update:`, rollback);
          noteTreeChanged();
          throw routeError('The file move was partially applied. Refresh Files to check the original and destination paths.', 500, 'FILE_MOVE_PARTIAL');
        }
        throw routeError(`failed to update links in ${applied.failed.map((failure) => failure.name).join(', ')}`, 500);
      }
      for (const rename of renames) publishSync({ kind: 'move', from: filesystemPath.join(oldTarget.folderRoot,rename.old), to: filesystemPath.join(oldTarget.folderRoot,rename.new) });
      deferred?.publish();
      noteTreeChanged();

      // Search reads files directly, so a move updates nothing for ordinary
      // Prepared PDF/DOCX text migrates with the file on in-project moves so
      // extraction does not re-run; destinations outside retrieval scope drop it.
      let indexWarning: string | undefined;
      if (viewerOnly) {
        clearRecord(oldTarget.abs);
        clearRecord(newTarget.abs);
        const eligibleDest = isRetrievalEligiblePath(newTarget.folderRel);
        let migrated = false;
        if (eligibleDest) {
          try { migrated = migrateDerivedForMove(oldTarget.abs, newTarget.abs); } catch (err: unknown) {
            log.warn(`project move: derived migration failed for ${oldTarget.abs}:`, err);
          }
        }
        if (!migrated) {
          try { deleteDerivedForSource(oldTarget.abs); } catch (err: unknown) {
            log.warn(`project move: old derived cleanup failed for ${oldTarget.abs}:`, err);
          }
          try { deleteDerivedForSource(newTarget.abs); } catch (err: unknown) {
            log.warn(`project move: stale target derived cleanup failed for ${newTarget.abs}:`, err);
          }
        }
        if (eligibleDest && isAutoConvertibleSource(newTarget.folderRel)) {
          try {
            // `queueConvertibleSource` is a no-op when the migrated note is
            // already complete and fresh, and re-queues automatically if stale.
            const queued = queueConvertibleSource(newTarget.abs, newTarget.folderRel);
            if (queued && !migrated) {
              indexWarning = 'Searchable text is being regenerated in the background.';
            }
          } catch (err: unknown) {
            log.warn(`project move: conversion kickoff failed for ${newTarget.abs}:`, err);
          }
        }
      }
      return {
        oldPath: oldTarget.abs,
        path: newTarget.abs,
        linksUpdated: linkPlan.reduce((total, plan) => total + plan.changes, 0),
        ...(linksSkipped.length ? { linksSkipped } : {}),
        indexWarning,
      };
    });
  });
}

export async function deleteProjectFile(
  rawPath: unknown,
): Promise<{ path: string; alreadyGone: boolean }> {
  const target = await normalizeProjectFilePath(rawPath);
  validateProjectWritableFolderRel(target.folderRel);
  return runWithFolderRoot(target.folderRoot, async () => {
    // Deletion owns a source path, not its preview or text format. Validate
    // containment even for missing files before cancelling work or cleaning
    // up; the shared write guard also refuses a path whose real location,
    // through a directory alias or link, is a protected segment such as .git.
    const sourcePath = await resolveSafeAsync(target.folderRel, 'creatable', 'file', { writable: true });
    const deleteScopes: PathLockScope[] = [
      { path: sourcePath, kind: 'entry' },
      ...(await companionBundleLockScopes([target.folderRel])),
    ];
    return withProjectPathLock(deleteScopes, async () => {
      let stat: fs.Stats | undefined;
      try { stat = await fs.promises.lstat(sourcePath); }
      catch (err: unknown) {
        if (errorCode(err) !== 'ENOENT') throw err;
      }
      if (stat && !stat.isFile()) {
        throw routeError('source is not a regular file', 415, 'UNSUPPORTED_FORMAT');
      }
      await prepareFileOperation(target.folderRel);
      const publishSync = beginLocalSyncChange(target.folderRoot);
      const removed = await deleteFileAsync(target.folderRel);
      if (removed) publishSync({ kind: 'delete', path: sourcePath });
      try { deleteDerivedForSource(target.abs); }
      catch (err: unknown) { log.warn(`project delete: derived cleanup failed for ${target.abs}:`, err); }
      try { clearRecord(target.abs); }
      catch (err: unknown) { log.warn(`project delete: preparation status cleanup failed for ${target.abs}:`, err); }
      if (removed) {
        noteTreeChanged();
      }
      return {
        path: target.abs,
        alreadyGone: !removed,
      };
    });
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

async function companionBundleLockScopes(rels: readonly string[]): Promise<PathLockScope[]> {
  const scopes: PathLockScope[] = [];
  for (const rel of rels) {
    const bundle = bundleDirSibling(rel);
    if (!bundle) continue;
    try {
      const abs = await resolveSafeAsync(bundle, 'creatable', 'bundle', { writable: true });
      scopes.push({ path: abs, kind: 'subtree' });
    } catch {
      /* protected or outside scope: let the operation's own validation report it */
    }
  }
  return scopes;
}
