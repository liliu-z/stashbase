/**
 * Drop-zone / sidebar import route. Accepts multipart `files[]` with a
 * parallel `paths[]` array preserving the dropped folder layout, plus
 * an optional `dir` form field that scopes the import to a subfolder
 * of the active folder.
 *
 * Two non-obvious behaviours worth knowing about:
 *   1. A note `<stem>.{md,html}` and its iframe bundle `<stem>_files/`
 *      land as siblings at the drop target (NOT wrapped in `<stem>/`),
 *      matching how browsers' "Save Page As Complete" produces them.
 *   2. Stem collisions are renumbered (`stem-2.md`, `stem-2_files/`)
 *      across BOTH the note and its bundle in lockstep, so the iframe
 *      can still find its assets after the import.
 */
import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { cancelConversionAndWait, cancelConversionsUnderAndWait } from '../conversion.ts';
import { clearRecord, clearRecordsUnder } from '../conversion-status.ts';
import { deleteDerivedForSource, deleteDerivedUnderFolder } from '../derived-store.ts';
import { ensurePrivateTempDir, resolveWritableUnderAsync, sanitizeFilename } from '../file-paths.ts';
import { detectFormat, isConvertibleSource, isNoteName } from '../format.ts';
import { normalizeFolderRelativePath } from '../folder-relative-path.ts';
import { errorMessage, logger } from '../log.ts';
import { HttpError } from '../http.ts';
import {
  getCurrentFolder,
  exactRegisteredFolderRootAsync,
  resolveFolderRootAsync,
  runWithWindowId,
  WINDOW_ID_HEADER,
} from '../folder.ts';
import { filesystemPath } from '../filesystem-path.ts';
import {
  commitStagedReplacements,
  publishStagedImport,
  recoverInterruptedPublication,
} from '../import-publication.ts';
import {
  executeLocalImportAsync,
  inspectLocalImportAsync,
  preflightImportEntriesAsync,
  type ImportPreflightEntry,
  type LocalImportItemRequest,
} from '../local-import.ts';
import { queueConvertibleSource } from '../conversion-dispatch.ts';
import { isRetrievalEligiblePath } from '../indexable.ts';
import { forgetFolderTurnChanges } from '../turn-changes.ts';
import { beginLocalSyncChange } from '../file-sync/events.ts';
import { noteTreeChanged } from '../watcher.ts';
import type { UploadResult } from '../../shared/project-files.ts';

const log = logger('routes/upload');

// Multipart bodies stream into an app-owned OS-temp staging directory. This
// keeps long PCM recordings and PDFs out of both renderer and server heaps;
// the generous cap is a disk-safety boundary rather than a memory boundary.
/** @public Exercised inside isolated child processes in upload.test.ts. */
export const MAX_UPLOAD_FILE_BYTES = 8 * 1024 * 1024 * 1024;
const UPLOAD_TEMP_ROOT = path.join(os.tmpdir(), 'stashbase-upload');
const UPLOAD_STALE_MAX_AGE_MS = 24 * 60 * 60_000;
const uploadParser = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => {
      try {
        callback(null, ensurePrivateTempDir(UPLOAD_TEMP_ROOT));
      } catch (err) {
        callback(err as Error, UPLOAD_TEMP_ROOT);
      }
    },
    filename: (_req, _file, callback) => {
      callback(null, `${process.pid}-${Date.now()}-${randomUUID()}.upload`);
    },
  }),
  limits: { fileSize: MAX_UPLOAD_FILE_BYTES, files: 500 },
});

async function resolveUploadFolder(explicitFolder: string): Promise<string> {
  if (explicitFolder) {
    const root = await resolveFolderRootAsync(explicitFolder);
    const memberRoot = await exactRegisteredFolderRootAsync(root);
    if (!memberRoot) {
      throw new HttpError('folder is not in your folders', 404, 'FOLDER_NOT_FOUND');
    }
    return memberRoot;
  }
  const current = getCurrentFolder();
  if (!current) {
    throw new HttpError('no folder open', 412, 'NO_FOLDER');
  }
  return current;
}

export function mount(app: express.Express): void {
  cleanupStaleUploads();

  app.post('/api/upload/preflight', async (req, res) => {
    const body = (req.body ?? {}) as {
      folder?: unknown;
      dir?: unknown;
      entries?: unknown;
    };
    const explicitFolder = typeof body.folder === 'string' && body.folder.trim() ? body.folder.trim() : '';
    let folderAbs: string;
    try {
      folderAbs = await resolveUploadFolder(explicitFolder);
    } catch (err) {
      sendResolveFolderError(res, err);
      return;
    }
    const dir = typeof body.dir === 'string' ? body.dir.trim() : '';
    if (!Array.isArray(body.entries)) {
      res.status(400).json({ error: 'entries must be an array' });
      return;
    }
    const entries: ImportPreflightEntry[] = [];
    for (const raw of body.entries) {
      if (!raw || typeof raw !== 'object') {
        res.status(400).json({ error: 'invalid preflight entry' });
        return;
      }
      const record = raw as { kind?: unknown; name?: unknown };
      if ((record.kind !== 'file' && record.kind !== 'folder') || typeof record.name !== 'string') {
        res.status(400).json({ error: 'invalid preflight entry' });
        return;
      }
      entries.push({ kind: record.kind, name: record.name });
    }
    try {
      const conflicts = await preflightImportEntriesAsync(folderAbs, dir, entries);
      res.json({ conflicts });
    } catch (err: unknown) {
      sendLocalImportError(res, err);
    }
  });

  app.post('/api/upload/local-preflight', async (req, res) => {
    const body = (req.body ?? {}) as {
      folder?: unknown;
      dir?: unknown;
      sourcePaths?: unknown;
    };
    const explicitFolder = typeof body.folder === 'string' && body.folder.trim() ? body.folder.trim() : '';
    let folderAbs: string;
    try {
      folderAbs = await resolveUploadFolder(explicitFolder);
    } catch (err) {
      sendResolveFolderError(res, err);
      return;
    }
    const dir = typeof body.dir === 'string' ? body.dir.trim() : '';
    if (!Array.isArray(body.sourcePaths) || !body.sourcePaths.every((p) => typeof p === 'string')) {
      res.status(400).json({ error: 'sourcePaths must be a string array' });
      return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort(new Error('preflight request closed'));
    const abortOnClose = () => { if (!res.writableEnded) abort(); };
    req.once('aborted', abort);
    res.once('close', abortOnClose);
    try {
      const result = await inspectLocalImportAsync({
        folderRoot: folderAbs,
        parentPath: dir,
        sourcePaths: body.sourcePaths,
        signal: controller.signal,
      });
      res.json(result);
    } catch (err: unknown) {
      if (!controller.signal.aborted) sendLocalImportError(res, err);
    } finally {
      req.removeListener('aborted', abort);
      res.removeListener('close', abortOnClose);
    }
  });

  app.post('/api/upload/local-import', async (req, res) => {
    const body = (req.body ?? {}) as {
      folder?: unknown;
      dir?: unknown;
      items?: unknown;
    };
    const explicitFolder = typeof body.folder === 'string' && body.folder.trim() ? body.folder.trim() : '';
    let folderAbs: string;
    try {
      folderAbs = await resolveUploadFolder(explicitFolder);
    } catch (err) {
      sendResolveFolderError(res, err);
      return;
    }
    const dir = typeof body.dir === 'string' ? body.dir.trim() : '';
    if (!Array.isArray(body.items)) {
      res.status(400).json({ error: 'items must be an array' });
      return;
    }
    const items: LocalImportItemRequest[] = [];
    for (const raw of body.items) {
      if (!raw || typeof raw !== 'object') {
        res.status(400).json({ error: 'invalid import item' });
        return;
      }
      const record = raw as { sourcePath?: unknown; targetName?: unknown; overwrite?: unknown };
      if (typeof record.sourcePath !== 'string') {
        res.status(400).json({ error: 'invalid import item' });
        return;
      }
      if (record.targetName !== undefined && typeof record.targetName !== 'string') {
        res.status(400).json({ error: 'invalid targetName' });
        return;
      }
      if (record.overwrite !== undefined && typeof record.overwrite !== 'boolean') {
        res.status(400).json({ error: 'invalid overwrite flag' });
        return;
      }
      items.push({
        sourcePath: record.sourcePath,
        ...(record.targetName !== undefined ? { targetName: record.targetName } : {}),
        ...(record.overwrite === true ? { overwrite: true } : {}),
      });
    }
    const controller = new AbortController();
    const abort = () => controller.abort(new Error('upload request closed'));
    const abortOnClose = () => { if (!res.writableEnded) abort(); };
    req.once('aborted', abort);
    res.once('close', abortOnClose);
    try {
      const result = await executeLocalImportAsync({
        folderRoot: folderAbs,
        parentPath: dir,
        items,
        signal: controller.signal,
      });
      res.json({
        paths: result.paths,
        skippedSymlinks: result.skippedSymlinks,
      });
      for (const { abs, rel } of result.toConvert) {
        try { queueConvertibleSource(abs, rel, { urgency: 'interactive' }); }
        catch (err: unknown) { log.warn(`local-import: conversion kickoff failed for ${rel}:`, err); }
      }
    } catch (err: unknown) {
      if (!controller.signal.aborted) sendLocalImportError(res, err);
    } finally {
      req.removeListener('aborted', abort);
      res.removeListener('close', abortOnClose);
    }
  });

  app.post('/api/upload', (req, res, next) => {
    uploadParser.array('files', 500)(req, res, (err: unknown) => {
      if (err) {
        cleanupUploadedFiles((req.files as Express.Multer.File[]) ?? []);
        sendUploadError(res, err);
        return;
      }
      const controller = new AbortController();
      const abort = () => controller.abort(new Error('upload request closed'));
      const abortOnPrematureClose = () => { if (!res.writableEnded) abort(); };
      req.once('aborted', abort);
      res.once('close', abortOnPrematureClose);
      void (async () => {
        // Multer consumes the request body stream, and its callbacks run in the
        // connection-time async context — which drops the windowId that
        // `withWindowContext` stored in AsyncLocalStorage. Without re-binding
        // it here, every folder-scoped lookup inside the handler
        // (getCurrentFolder, saveBytesAsync → resolveSafeAsync) falls back to
        // DEFAULT_WINDOW_ID and the upload fails with "no folder open" even
        // though the client sent the right window header. Re-establish the
        // context from the header before doing any per-window work.
        await runWithWindowId(
          req.header(WINDOW_ID_HEADER),
          () => handleUpload(req, res, controller.signal),
        );
      })().catch((caught: unknown) => {
        if (!controller.signal.aborted) next(caught);
      }).finally(() => {
        req.removeListener('aborted', abort);
        res.removeListener('close', abortOnPrematureClose);
      });
    });
  });
}

/** Reclaim crash residue without touching a live server's current streams.
 * PID liveness handles immediate restart; the age bound handles PID reuse and
 * platforms where a liveness probe cannot distinguish another user's process. */
export function cleanupStaleUploads(
  root = UPLOAD_TEMP_ROOT,
  maxAgeMs = UPLOAD_STALE_MAX_AGE_MS,
  now = Date.now(),
): void {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  const candidates = entries
    .filter((entry) => entry.isFile())
    // Recover a publication before removing the staging file it owns.
    .sort((left, right) => Number(right.name.endsWith('.publication.json')) - Number(left.name.endsWith('.publication.json')));
  for (const entry of candidates) {
    const match = /^(\d+)-\d+-[0-9a-f-]+\.upload(?:\.publication\.json)?$/i.exec(entry.name);
    if (!match) continue;
    const abs = path.join(root, entry.name);
    try {
      const pid = Number(match[1]);
      const staleByAge = now - fs.statSync(abs).mtimeMs > maxAgeMs;
      if (staleByAge || !processIsAlive(pid)) {
        if (entry.name.endsWith('.publication.json')) recoverInterruptedPublication(abs);
        else fs.rmSync(abs, { force: true });
      }
    } catch (err: unknown) {
      log.warn(`upload staging cleanup failed for ${entry.name}:`, err);
    }
  }
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function sendResolveFolderError(res: express.Response, err: unknown): void {
  const code = (err as { code?: unknown })?.code;
  if (code === 'FOLDER_NOT_FOUND') {
    res.status(404).json({ error: 'folder not found', code: 'FOLDER_NOT_FOUND' });
    return;
  }
  if (code === 'NO_FOLDER') {
    res.status(412).json({ error: 'no folder open', code: 'NO_FOLDER' });
    return;
  }
  res.status(400).json({ error: errorMessage(err) });
}

function sendLocalImportError(res: express.Response, err: unknown): void {
  const status = typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : 400;
  const code = typeof (err as { code?: unknown })?.code === 'string'
    ? (err as { code: string }).code
    : undefined;
  res.status(status).json({ error: errorMessage(err), ...(code ? { code } : {}) });
}

function sendUploadError(res: express.Response, err: unknown): void {
  if (err instanceof multer.MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? `file is too large to import (max ${Math.floor(MAX_UPLOAD_FILE_BYTES / 1024 / 1024 / 1024)} GiB)`
      : err.code === 'LIMIT_FILE_COUNT'
        ? 'too many files in one upload'
        : err.message;
    res.status(status).json({ error: message, code: err.code });
    return;
  }
  res.status(400).json({ error: errorMessage(err) });
}

async function handleUpload(
  req: express.Request,
  res: express.Response,
  signal: AbortSignal,
): Promise<void> {
  const files = (req.files as Express.Multer.File[]) ?? [];
  try {
    await processUploadedFiles(req, res, files, signal);
  } finally {
    cleanupUploadedFiles(files);
  }
}

async function pathExistsInFolderAsync(folderRoot: string, relPath: string): Promise<boolean> {
  try {
    validateUploadPath(relPath);
    const target = await filesystemPath.resolveUnderAsync(folderRoot, relPath, { access: 'existing' });
    await fs.promises.stat(target);
    return true;
  } catch {
    return false;
  }
}

function cleanupUploadedFiles(files: Express.Multer.File[]): void {
  for (const file of files) {
    if (!file.path) continue;
    try { fs.rmSync(file.path, { force: true }); } catch { /* best-effort staging cleanup */ }
  }
}

async function processUploadedFiles(
  req: express.Request,
  res: express.Response,
  files: Express.Multer.File[],
  signal: AbortSignal,
): Promise<void> {
  if (files.length === 0) { res.status(400).json({ error: 'no files' }); return; }
  const explicitFolder = typeof req.body?.folder === 'string' && req.body.folder.trim()
    ? req.body.folder.trim()
    : '';
  let folderAbs: string;
  try {
    folderAbs = await resolveUploadFolder(explicitFolder);
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code === 'FOLDER_NOT_FOUND') {
      res.status(404).json({ error: 'folder not found', code: 'FOLDER_NOT_FOUND' });
      return;
    }
    if (code === 'NO_FOLDER') {
      res.status(412).json({ error: 'no folder open', code: 'NO_FOLDER' });
      return;
    }
    res.status(400).json({ error: errorMessage(err) });
    return;
  }
  // Optional `dir` form field: folder-relative path of the folder to
  // drop the files into. Sanitised the same way we treat any other
  // write path so a stray `..` or absolute path can't escape the folder.
  let dir = typeof req.body?.dir === 'string' ? req.body.dir.trim() : '';
  if (dir) dir = sanitizeFilename(dir).replace(/\/+$/, '');
  const prefix = dir ? dir + '/' : '';

  // Parallel `paths` array preserves the dropped folder layout —
  // see web `walkEntry`. Multer normalises a single value to a string
  // and ≥2 to an array; coerce to a string array.
  const rawPaths = req.body?.paths;
  const paths: string[] = Array.isArray(rawPaths)
    ? rawPaths.map(String)
    : typeof rawPaths === 'string' ? [rawPaths] : [];

  const rawOverwrite = req.body?.overwrite;
  const overwriteEntries: string[] = Array.isArray(rawOverwrite)
    ? rawOverwrite.map(String)
    : typeof rawOverwrite === 'string' ? [rawOverwrite] : [];
  const overwriteTopLevel = new Set(
    overwriteEntries
      .map((entry) => sanitizeFilename(entry).replace(/^\/+|\/+$/g, '').toLowerCase())
      .filter((entry) => entry && !entry.includes('/')),
  );

  const publishSync = beginLocalSyncChange(folderAbs);
  const plan = await computeFinalNamesAsync(
    files,
    paths,
    prefix,
    (rel) => pathExistsInFolderAsync(folderAbs, rel),
    overwriteTopLevel,
  );
  const { finalNames, overwriteDirByIndex, overwriteFileIndices } = plan;

  const out: Array<{ file: string; error?: string }> = new Array(files.length);
  const toConvert: { abs: string; rel: string }[] = [];

  // Stage and swap overwritten top-level directories atomically as units so a
  // replaced folder never mixes old and new files.
  const dirGroups = new Map<string, number[]>();
  for (const [idx, dirRel] of overwriteDirByIndex) {
    const list = dirGroups.get(dirRel) ?? [];
    list.push(idx);
    dirGroups.set(dirRel, list);
  }
  for (const [dirRel, indices] of dirGroups) {
    let stagedDirAbs: string | null = null;
    try {
      validateUploadPath(dirRel);
      const dirAbs = await resolveWritableUnderAsync(folderAbs, dirRel, 'upload path');
      await fs.promises.mkdir(path.dirname(dirAbs), { recursive: true });
      stagedDirAbs = path.join(
        path.dirname(dirAbs),
        `.sb-import-dir-${process.pid}-${randomBytes(8).toString('hex')}`,
      );
      await fs.promises.mkdir(stagedDirAbs);
      const pendingConvert: { abs: string; rel: string }[] = [];
      for (const i of indices) {
        if (signal.aborted) throw signal.reason ?? new Error('upload request closed');
        const f = files[i]!;
        const name = finalNames[i]!;
        validateUploadPath(rawUploadPathFor(files, paths, i));
        validateUploadPath(name);
        const finalAbs = await resolveWritableUnderAsync(folderAbs, name, 'upload path');
        const innerRel = name.slice(dirRel.length + 1);
        const stagedFileAbs = path.join(stagedDirAbs, ...innerRel.split('/'));
        await fs.promises.mkdir(path.dirname(stagedFileAbs), { recursive: true });
        await pipeline(
          fs.createReadStream(f.path),
          fs.createWriteStream(stagedFileAbs, { flags: 'wx' }),
          { signal },
        );
        const textFormat = detectFormat(name) != null;
        if (!textFormat && isRetrievalEligiblePath(name) && isConvertibleSource(name)) {
          pendingConvert.push({ abs: finalAbs, rel: name });
        }
      }
      const [committed] = await commitStagedReplacements({
        folderRoot: folderAbs,
        entries: [{ kind: 'folder', relativePath: dirRel, stagedPath: stagedDirAbs }],
        signal,
        beforeReplace: async (entry) => {
          if (entry.existed) await cancelConversionsUnderAndWait(entry.targetAbs);
        },
      });
      stagedDirAbs = null;
      if (committed?.existed) {
        try { deleteDerivedUnderFolder(committed.targetAbs); }
        catch (err: unknown) { log.warn(`upload: derived cleanup failed for ${dirRel}:`, err); }
        try { clearRecordsUnder(committed.targetAbs); }
        catch (err: unknown) { log.warn(`upload: status cleanup failed for ${dirRel}:`, err); }
        forgetFolderTurnChanges(committed.targetAbs);
      }
      for (const i of indices) out[i] = { file: finalNames[i]! };
      toConvert.push(...pendingConvert);
    } catch (err: unknown) {
      if (stagedDirAbs) {
        try { await fs.promises.rm(stagedDirAbs, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
      if (signal.aborted) throw signal.reason ?? err;
      log.error(`upload: folder replace failed for ${dirRel}:`, err);
      const message = errorMessage(err);
      for (const i of indices) out[i] = { file: finalNames[i]!, error: message };
    }
  }

  for (let i = 0; i < files.length; i++) {
    if (overwriteDirByIndex.has(i)) continue;
    const f = files[i]!;
    const name = finalNames[i]!;
    const overwrite = overwriteFileIndices.has(i);
    try {
      validateUploadPath(rawUploadPathFor(files, paths, i));
      validateUploadPath(name);
      // Always save bytes to disk — bundle assets (PNG / CSS / WOFF
      // shipped alongside an arxiv HTML) are needed by the iframe even
      // though they're not searchable. Direct-text sources are saved
      // **exactly as dropped** and searched from disk; only PDF/image/DOCX
      // sources need preparation.
      const textFormat = detectFormat(name) != null;
      const retrievalEligible = isRetrievalEligiblePath(name);
      const published = await publishStagedImport({
        folderRoot: folderAbs,
        relativePath: name,
        stagedPath: f.path,
        signal,
        ...(overwrite
          ? {
              overwrite: true,
              beforeReplace: async (targetAbs: string) => {
                await cancelConversionAndWait(targetAbs, 'file-operation');
              },
            }
          : {}),
      });
      const savedAbs = published.path;
      if (overwrite) {
        try { deleteDerivedForSource(savedAbs); }
        catch (err: unknown) { log.warn(`upload: derived cleanup failed for ${name}:`, err); }
        try { clearRecord(savedAbs); }
        catch (err: unknown) { log.warn(`upload: status cleanup failed for ${name}:`, err); }
      }
      out[i] = { file: name };
      if (!textFormat && retrievalEligible && folderAbs && isConvertibleSource(name)) {
        // The shared dispatcher owns PDF/OCR/DOCX/audio scheduling so import,
        // rename, move, and folder rediscovery cannot drift by format.
        toConvert.push({ abs: savedAbs, rel: name });
      }
    } catch (err: unknown) {
      if (signal.aborted) throw signal.reason ?? err;
      log.error(`upload: save failed for ${name}:`, err);
      out[i] = { file: name, error: errorMessage(err) };
    }
  }
  if (out.some((x) => !x.error)) {
    publishSync({ kind: 'rescan' });
    noteTreeChanged();
  }
  const payload: UploadResult = { files: out };
  res.json(payload);
  // Kick off conversions fire-and-forget. They handle their own async
  // failures internally; guard only against a synchronous throw at
  // kickoff (the response is already sent, so it'd otherwise be an
  // unhandled error).
  for (const { abs, rel } of toConvert) {
    try { queueConvertibleSource(abs, rel, { urgency: 'interactive' }); }
    catch (err: unknown) { log.warn(`upload: conversion kickoff failed for ${rel}:`, err); }
  }
}

/** Compute the on-disk paths for a batch up front so any top-level entry
 *  that would clash with an existing one gets a `-2` / `-3` suffix —
 *  a drag means "add this", so we keep both rather than silently
 *  overwriting (which `saveBytesAsync` would otherwise do for non-note
 *  files). This applies to BOTH top-level files AND top-level folders:
 *  re-dropping the same folder lands a fresh `<folder>-2/` copy instead
 *  of overwriting the first in place — folder-nested paths previously
 *  fell through verbatim, so a second drop silently merged on top.
 *  Notes additionally reserve against their `<stem>_files/` bundle and
 *  carry it along when renamed. A renamed folder moves as a unit, so any
 *  bundle that lives *inside* it follows along untouched. */
function validateUploadPath(relPath: string): void {
  normalizeFolderRelativePath(relPath, { label: 'upload path', writable: true, allowQuotes: true });
}

function rawUploadPathFor(files: Express.Multer.File[], paths: string[], idx: number): string {
  const f = files[idx];
  return paths[idx] && paths[idx].length ? paths[idx] : f.originalname;
}

async function computeFinalNamesAsync(
  files: Express.Multer.File[],
  paths: string[],
  prefix: string,
  exists: (relPath: string) => Promise<boolean>,
  overwriteTopLevel: ReadonlySet<string> = new Set(),
): Promise<{
  finalNames: string[];
  overwriteFileIndices: Set<number>;
  overwriteDirByIndex: Map<number, string>;
}> {
  const reserved = new Set<string>();
  const finalByIndex = new Map<number, string>();
  const noteStemRenames = new Map<string, string>();
  const noteStemOverwrites = new Set<string>();
  const topLevelNoteStems = new Set<string>();
  const overwriteFileIndices = new Set<number>();
  for (let i = 0; i < files.length; i++) {
    const rel = rawUploadPathFor(files, paths, i);
    if (rel.includes('/')) continue;
    const clean = sanitizeFilename(rel);
    const isNote = isNoteName(clean);
    const dot = clean.lastIndexOf('.');
    const origStem = dot > 0 ? clean.slice(0, dot) : clean;
    const ext = dot > 0 ? clean.slice(dot) : '';
    if (isNote) topLevelNoteStems.add(origStem);
    if (overwriteTopLevel.has(clean.toLowerCase()) && !reserved.has(clean.toLowerCase())) {
      reserved.add(clean.toLowerCase());
      finalByIndex.set(i, clean);
      overwriteFileIndices.add(i);
      if (isNote) noteStemOverwrites.add(origStem);
      continue;
    }
    let finalStem = origStem;
    let n = 2;
    while (
      (await exists(prefix + finalStem + ext))
      || reserved.has((finalStem + ext).toLowerCase())
      || (isNote && await exists(prefix + finalStem + '_files'))
    ) {
      finalStem = `${origStem}-${n}`;
      n++;
    }
    reserved.add((finalStem + ext).toLowerCase());
    finalByIndex.set(i, finalStem + ext);
    if (isNote && finalStem !== origStem) noteStemRenames.set(origStem, finalStem);
  }

  const dirRenames = new Map<string, string>();
  const overwriteDirs = new Set<string>();
  const seenDirs = new Set<string>();
  for (let i = 0; i < files.length; i++) {
    const rel = rawUploadPathFor(files, paths, i);
    const dirEnd = rel.indexOf('/');
    if (dirEnd < 0) continue;
    const top = rel.slice(0, dirEnd);
    const cleanTop = sanitizeFilename(top);
    if (seenDirs.has(top)) continue;
    seenDirs.add(top);
    const bundleMatch = cleanTop.match(/^(.+)_files$/);
    if (bundleMatch && topLevelNoteStems.has(bundleMatch[1]!)) {
      if (noteStemOverwrites.has(bundleMatch[1]!)) {
        overwriteDirs.add(top);
      }
      continue;
    }
    if (overwriteTopLevel.has(cleanTop.toLowerCase()) && !reserved.has(cleanTop.toLowerCase())) {
      reserved.add(cleanTop.toLowerCase());
      overwriteDirs.add(top);
      continue;
    }
    let finalDir = cleanTop;
    let n = 2;
    while ((await exists(prefix + finalDir)) || reserved.has(finalDir.toLowerCase())) {
      finalDir = `${cleanTop}-${n}`;
      n++;
    }
    reserved.add(finalDir.toLowerCase());
    if (finalDir !== top) dirRenames.set(top, finalDir);
  }

  const overwriteDirByIndex = new Map<number, string>();
  const rawFinalNames = files.map((_, i) => {
    const rel = rawUploadPathFor(files, paths, i);
    const segments = rel.split('/');
    if (segments.length === 1) {
      return sanitizeFilename(prefix + (finalByIndex.get(i) ?? rel));
    }
    const top = segments[0]!;
    const cleanTop = sanitizeFilename(top);
    const bundleMatch = cleanTop.match(/^(.+)_files$/);
    if (bundleMatch && noteStemRenames.has(bundleMatch[1]!)) {
      segments[0] = noteStemRenames.get(bundleMatch[1]!)! + '_files';
      return sanitizeFilename(prefix + segments.join('/'));
    }
    if (overwriteDirs.has(top)) {
      overwriteDirByIndex.set(i, sanitizeFilename(prefix + top));
      return sanitizeFilename(prefix + segments.join('/'));
    }
    if (dirRenames.has(top)) {
      segments[0] = dirRenames.get(top)!;
      return sanitizeFilename(prefix + segments.join('/'));
    }
    return sanitizeFilename(prefix + rel);
  });
  const used = new Set<string>();
  const reservedNames: string[] = [];
  for (let i = 0; i < rawFinalNames.length; i++) {
    const name = rawFinalNames[i]!;
    const skipDiskCheck = overwriteFileIndices.has(i) || overwriteDirByIndex.has(i);
    reservedNames.push(
      await reserveFinalPathAsync(name, used, skipDiskCheck ? async () => false : exists),
    );
  }
  return { finalNames: reservedNames, overwriteFileIndices, overwriteDirByIndex };
}

async function reserveFinalPathAsync(
  candidate: string,
  used: Set<string>,
  exists: (relPath: string) => Promise<boolean>,
): Promise<string> {
  if (!used.has(candidate) && !(await exists(candidate))) {
    used.add(candidate);
    return candidate;
  }
  const slash = candidate.lastIndexOf('/');
  const dir = slash >= 0 ? candidate.slice(0, slash + 1) : '';
  const base = slash >= 0 ? candidate.slice(slash + 1) : candidate;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  for (let n = 2; ; n++) {
    const next = `${dir}${stem}-${n}${ext}`;
    if (!used.has(next) && !(await exists(next))) {
      used.add(next);
      return next;
    }
  }
}
