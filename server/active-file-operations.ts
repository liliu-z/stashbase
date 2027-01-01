import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeFileAtomicAsync } from './atomic-write.ts';
import { withProjectPathLock } from './project-path-lock.ts';
import { errorCode } from './log.ts';
import { HttpError } from './http-error.ts';
import { matchNoteStem } from './format.ts';
import { filesystemPath } from './filesystem-path.ts';
import {
  renameAbsPreservingCaseAsync,
  resolveSafe,
  resolveSafeAsync,
} from './file-paths.ts';
import { MAX_INDEXABLE_BYTES } from './indexable.ts';
import { getCurrentFolder } from './folder.ts';
import { beginLocalSyncChange } from './file-sync/events.ts';
import { decodeDirectTextBytes } from './text-decoding.ts';

/** One synchronous text read is capped to the same admission ceiling as the
 * local index. This bounds HTTP/MCP response memory and main-loop stalls. */
export const MAX_TEXT_READ_BYTES = MAX_INDEXABLE_BYTES;

export async function readUtf8FileBoundedAsync(absPath: string, maxBytes = MAX_TEXT_READ_BYTES): Promise<string> {
  return (await readFileBytesBoundedAsync(absPath, maxBytes)).toString('utf8');
}

/** Bounded, complete reads shared by source snapshots and text consumers. */
export async function readFileBytesBoundedAsync(absPath: string, maxBytes = MAX_TEXT_READ_BYTES): Promise<Buffer> {
  // Opening a FIFO must not block before the regular-file check below.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(absPath, flags);
  } catch (err: unknown) {
    if (errorCode(err) === 'EISDIR') throw new HttpError('path is not a file', 400, 'NOT_REGULAR_FILE');
    throw err;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new HttpError('path is not a file', 400, 'NOT_REGULAR_FILE');
    if (stat.size > maxBytes) throw textReadSizeError(stat.size, maxBytes);
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const bytes = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, total);
      if (!bytesRead) break;
      chunks.push(bytes.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxBytes) throw textReadSizeError(total, maxBytes);
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

export function textWriteSizeError(actual: number, max = MAX_TEXT_READ_BYTES): HttpError {
  return new HttpError(`file is too large to save (${actual} bytes > ${max} bytes)`, 413, 'FILE_TOO_LARGE');
}

function textReadSizeError(actual: number, max: number): HttpError {
  return new HttpError(`file is too large to read in one response (${actual} bytes > ${max} bytes)`, 413, 'FILE_TOO_LARGE');
}

export async function fileVersionAsync(relPath: string): Promise<string | null> {
  let target: string;
  try { target = await resolveSafeAsync(relPath, 'existing'); } catch { return null; }
  try {
    const st = await fs.promises.stat(target);
    if (!st.isFile()) return null;
    return `sha256:${crypto.createHash('sha256').update(await fs.promises.readFile(target)).digest('hex')}`;
  } catch {
    return null;
  }
}

/** Cheap cache/reload identity for binary viewers. Text write conflicts use
 * the content hash above; binary previews only need a token that changes when
 * the filesystem object or its bytes are replaced. */
export function fileStatVersion(relPath: string): string | null {
  let target: string;
  try { target = resolveSafe(relPath, 'existing'); } catch { return null; }
  try {
    const st = fs.statSync(target, { bigint: true });
    if (!st.isFile()) return null;
    return `stat:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

export async function fileStatVersionAsync(relPath: string): Promise<string | null> {
  let target: string;
  try { target = await resolveSafeAsync(relPath, 'existing'); } catch { return null; }
  return fileAbsoluteStatVersionAsync(target);
}

/** Callers of this variant already own the absolute file identity. */
export async function fileAbsoluteStatVersionAsync(target: string): Promise<string | null> {
  try {
    const st = await fs.promises.stat(target, { bigint: true });
    if (!st.isFile()) return null;
    return `stat:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

export async function saveTextAsync(
  relPath: string,
  content: string,
  beforePublish?: () => Promise<void>,
  options: { exclusive?: boolean } = {},
): Promise<void> {
  await saveBytesAsync(relPath, Buffer.from(content, 'utf8'), beforePublish, options);
}

async function saveBytesAsync(
  relPath: string,
  bytes: Buffer,
  beforePublish?: () => Promise<void>,
  options: { exclusive?: boolean } = {},
): Promise<void> {
  const publishSync = beginLocalSyncChange(getCurrentFolder());
  const target = await resolveSafeAsync(relPath, 'creatable', 'file', { writable: true });
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await resolveSafeAsync(relPath, 'creatable', 'file', { writable: true });
  const mode = await fs.promises.stat(target).then(
    (stat) => stat.mode & 0o777,
    (err: unknown) => {
      if (errorCode(err) !== 'ENOENT') throw err;
      return undefined;
    },
  );
  await writeFileAtomicAsync(target, bytes, {
    mode,
    beforeRename: beforePublish,
    exclusive: options.exclusive,
  });
  publishSync({ kind: 'saved' });
}

/** Exclusive-create variant: returns false if the file already exists
 *  (POSIX O_EXCL via `wx` flag) and serializes with `ProjectPathLock` so a
 *  concurrent move or delete targeting the same path cannot interleave. */
export async function createTextExclusiveAsync(relPath: string, content: string): Promise<boolean> {
  const publishSync = beginLocalSyncChange(getCurrentFolder());
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_TEXT_READ_BYTES) throw textWriteSizeError(bytes, MAX_TEXT_READ_BYTES);
  const target = await resolveSafeAsync(relPath, 'creatable', 'file', { writable: true });
  return withProjectPathLock([{ path: target, kind: 'entry' }], async () => {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await resolveSafeAsync(relPath, 'creatable', 'file', { writable: true });
    try {
      await fs.promises.writeFile(target, content, { encoding: 'utf8', flag: 'wx' });
      publishSync({ kind: 'saved' });
      return true;
    } catch (err: any) {
      if (errorCode(err) === 'EEXIST') return false;
      throw err;
    }
  });
}

/** Same-filesystem source move with a rollback for its companion bundle. */
export async function renameOnDiskAsync(
  oldRel: string,
  newRel: string,
  expectedBundle?: BundleRename | null,
): Promise<() => Promise<void>> {
  // Moving a file out also changes its folder, so the source must land in a
  // writable place too: an alias must not move files out of `.git`.
  // The source can vanish after a caller's checks, e.g. moved by a shell
  // command or Finder; report that as missing rather than a raw realpath failure.
  const sourceMissing = () => Object.assign(new Error('source file not found'), { status: 404 });
  const o = await resolveSafeAsync(oldRel, 'existing', 'source file', { writable: true }).catch((error: unknown) => {
    throw errorCode(error) === 'ENOENT' ? sourceMissing() : error;
  });
  const n = await resolveSafeAsync(newRel, 'creatable', 'target file', { writable: true });
  const oldStat = await fs.promises.stat(o).catch(() => null);
  if (!oldStat?.isFile()) throw sourceMissing();
  const source = await fs.promises.lstat(o);
  await assertRenameDestination(o, n, 'target already exists');
  await fs.promises.mkdir(path.dirname(n), { recursive: true });
  await resolveSafeAsync(newRel, 'creatable', 'target file', { writable: true });
  const bundle = await planBundleRenameAsync(oldRel, newRel);
  if (expectedBundle !== undefined && expectedBundle?.old !== bundle?.old) {
    throw Object.assign(new Error('source bundle changed while preparing the move'), { status: 409 });
  }
  if (!bundle) {
    await assertRenameDestination(o, n, 'target already exists');
    await renameAbsPreservingCaseAsync(o, n);
    return async () => {
      await assertUnchangedEntry(n, source);
      await renameOnDiskAsync(newRel, oldRel, null);
    };
  }
  const oldBundle = await resolveSafeAsync(bundle.old, 'existing', 'source bundle', { writable: true });
  const newBundle = await resolveSafeAsync(bundle.new, 'creatable', 'target bundle', { writable: true });
  const bundleStat = await fs.promises.lstat(oldBundle);
  if (!bundleStat.isDirectory()) {
    throw Object.assign(new Error('source bundle changed while preparing the move'), { status: 409 });
  }
  await renameBundleDirectory(oldBundle, newBundle);
  try {
    await assertRenameDestination(o, n, 'target already exists');
    await renameAbsPreservingCaseAsync(o, n);
  } catch (error) {
    try {
      await assertUnchangedEntry(newBundle, bundleStat);
      await renameBundleDirectory(newBundle, oldBundle);
    } catch (rollback) {
      throw new Error('Could not restore the companion folder after a failed move.', {
        cause: new AggregateError([error, rollback]),
      });
    }
    throw error;
  }
  return async () => {
    await assertUnchangedEntry(n, source);
    await assertUnchangedEntry(newBundle, bundleStat);
    await renameOnDiskAsync(newRel, oldRel, { kind: 'folder', old: bundle.new, new: bundle.old });
  };
}

/** Resolve a folder-relative path to an absolute filesystem path for
 *  asset serving (images, css, fonts referenced from an HTML iframe).
 *  Returns null if the path resolves outside the folder, doesn't exist,
 *  or isn't a regular file. Safe to pass to `fs.createReadStream`. */
export async function resolveAssetAsync(relPath: string): Promise<string | null> {
  let target: string;
  try { target = await resolveSafeAsync(relPath, 'existing'); } catch { return null; }
  try {
    return (await fs.promises.stat(target)).isFile() ? target : null;
  } catch {
    return null;
  }
}

export async function readTextAsync(relPath: string): Promise<string | null> {
  let target: string;
  try { target = await resolveSafeAsync(relPath, 'existing'); } catch { return null; }
  try {
    return await readDirectTextFileBoundedAsync(target, relPath);
  } catch (err) {
    if (['FILE_TOO_LARGE', 'UNSUPPORTED_ENCODING'].includes(String((err as { code?: unknown })?.code))) throw err;
    return null;
  }
}

async function readDirectTextFileBoundedAsync(
  absPath: string,
  sourceName: string,
  maxBytes = MAX_TEXT_READ_BYTES,
): Promise<string> {
  return decodeDirectTextBytes(sourceName, await readFileBytesBoundedAsync(absPath, maxBytes));
}

/** True if a file or directory exists at the folder-relative path. */
export async function pathExistsAsync(relPath: string): Promise<boolean> {
  try {
    const target = await resolveSafeAsync(relPath, 'existing');
    await fs.promises.stat(target);
    return true;
  } catch {
    return false;
  }
}

/** True if a directory exists at the folder-relative path. */
export async function directoryExistsAsync(relPath: string): Promise<boolean> {
  try {
    const target = await resolveSafeAsync(relPath, 'existing');
    return (await fs.promises.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

/** Resolve to an absolute path if anything exists at the folder-relative
 *  location (file OR directory). Used by the reveal-in-OS route, which
 *  needs to accept both files and folders. */
export async function resolveExistingAsync(relPath: string): Promise<string | null> {
  try {
    const target = await resolveSafeAsync(relPath, 'existing');
    await fs.promises.stat(target);
    return target;
  } catch {
    return null;
  }
}

/** Delete a file at the given folder-relative path. Returns false only
 *  when the file genuinely isn't there (ENOENT). */
export async function deleteFileAsync(relPath: string): Promise<boolean> {
  let target: string;
  try { target = await resolveSafeAsync(relPath, 'existing', 'file', { writable: true }); }
  catch (err: unknown) {
    if (errorCode(err) === 'ENOENT') return false;
    throw err;
  }
  try {
    await fs.promises.unlink(target);
  } catch (err: any) {
    if (errorCode(err) === 'ENOENT') return false;
    throw err;
  }
  await deleteBundleSiblingAsync(relPath);
  return true;
}

/** Map a note's folder-relative path to its `<stem>_files/` sibling
 *  bundle dir. Returns null when the path isn't a recognised note. */
export function bundleDirSibling(noteRel: string): string | null {
  const m = matchNoteStem(path.posix.basename(noteRel));
  if (!m) return null;
  const dir = path.posix.dirname(noteRel);
  const bundle = `${m.stem}_files`;
  return dir === '.' ? bundle : `${dir}/${bundle}`;
}

type BundleRename = { kind: 'folder'; old: string; new: string };

async function statEntryAsync(absPath: string): Promise<fs.Stats | null> {
  try { return await fs.promises.lstat(absPath); }
  catch (error) {
    // A valid note can have a stem too long for the optional "_files"
    // sibling. Only existence probes treat an impossible leaf as absent.
    // Actual renames still fail if a real bundle cannot move to that name.
    if (errorCode(error) === 'ENAMETOOLONG' && Buffer.byteLength(path.basename(absPath)) > 255) return null;
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

function sameEntry(a: fs.Stats, b: fs.Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function assertUnchangedEntry(abs: string, original: fs.Stats): Promise<void> {
  const current = await fs.promises.lstat(abs);
  if (!sameEntry(current, original) || current.size !== original.size || current.mtimeMs !== original.mtimeMs) {
    throw new Error('The moved entry changed before it could be restored.');
  }
}

async function assertRenameDestination(oldAbs: string, newAbs: string, message: string): Promise<void> {
  const target = await statEntryAsync(newAbs);
  if (!target) return;
  const source = await statEntryAsync(oldAbs);
  if (!source || !sameEntry(source, target) || !(await filesystemPath.sameExistingPathAsync(oldAbs, newAbs))) {
    throw Object.assign(new Error(message), { status: 409 });
  }
}

async function renameBundleDirectory(oldAbs: string, newAbs: string): Promise<void> {
  await assertRenameDestination(oldAbs, newAbs, 'a companion folder already exists at the destination');
  await renameAbsPreservingCaseAsync(oldAbs, newAbs);
}

async function hasOtherBundleOwner(bundleAbs: string, noteAbs: string): Promise<boolean> {
  const parent = path.dirname(bundleAbs);
  const entries = await fs.promises.readdir(parent, { withFileTypes: true }).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const siblingBundle = bundleDirSibling(entry.name);
    if (siblingBundle && await filesystemPath.equalAsync(bundleAbs, path.join(parent, siblingBundle))
      && !(await filesystemPath.equalAsync(noteAbs, path.join(parent, entry.name)))) return true;
  }
  return false;
}

/** Preview and execution use the same rules for real companion directories. */
export async function planBundleRenameAsync(oldNoteRel: string, newNoteRel: string): Promise<BundleRename | null> {
  const oldBundle = bundleDirSibling(oldNoteRel);
  const newBundle = bundleDirSibling(newNoteRel);
  if (!oldBundle || !newBundle || oldBundle === newBundle) return null;
  const oldAbs = await resolveSafeAsync(oldBundle, 'creatable', 'source bundle', { writable: true });
  const newAbs = await resolveSafeAsync(newBundle, 'creatable', 'target bundle', { writable: true });
  await assertRenameDestination(oldAbs, newAbs, 'a companion folder already exists at the destination');
  if (!(await statEntryAsync(oldAbs))?.isDirectory()) return null;
  if (!await filesystemPath.equalAsync(oldAbs, newAbs) && (
    await hasOtherBundleOwner(oldAbs, path.join(path.dirname(oldAbs), path.posix.basename(oldNoteRel))) ||
    await hasOtherBundleOwner(newAbs, path.join(path.dirname(newAbs), path.posix.basename(newNoteRel)))
  )) {
    throw Object.assign(new Error('another document uses the companion folder name'), { status: 409 });
  }
  return { kind: 'folder', old: oldBundle, new: newBundle };
}

async function deleteBundleSiblingAsync(noteRel: string): Promise<void> {
  const publishSync = beginLocalSyncChange(getCurrentFolder());
  const bundle = bundleDirSibling(noteRel);
  if (!bundle) return;
  let abs: string;
  try { abs = await resolveSafeAsync(bundle, 'existing', 'bundle', { writable: true }); } catch { return; }
  try {
    if ((await fs.promises.lstat(abs)).isDirectory() &&
      !(await hasOtherBundleOwner(abs, path.join(path.dirname(abs), path.posix.basename(noteRel))))) {
      await fs.promises.rm(abs, { recursive: true, force: true });
      publishSync({ kind: 'delete' });
    }
  } catch { /* no bundle — fine */ }
}

/** Create a (possibly nested) folder inside the folder. Returns false if
 *  the folder already exists, throws on other errors. */
export async function createFolderAsync(relPath: string): Promise<boolean> {
  const publishSync = beginLocalSyncChange(getCurrentFolder());
  const target = await resolveSafeAsync(relPath, 'creatable', 'folder', { writable: true });
  const exists = await fs.promises.stat(target).then(() => true, () => false);
  if (exists) return false;
  await fs.promises.mkdir(target, { recursive: true });
  await resolveSafeAsync(relPath, 'existing', 'folder', { writable: true });
  publishSync({ kind: 'rescan' });
  return true;
}

/** Rename a folder in place. The PATCH route handles the link cascade
 *  separately; this function only moves the directory on disk. Refuses to
 *  overwrite an existing target. */
export async function renameFolderAsync(oldRel: string, newRel: string): Promise<() => Promise<void>> {
  const oldAbs = await resolveSafeAsync(oldRel, 'existing', 'source folder', { writable: true });
  const newAbs = await resolveSafeAsync(newRel, 'creatable', 'target folder', { writable: true });
  const oldStat = await fs.promises.stat(oldAbs).catch(() => null);
  if (!oldStat?.isDirectory()) throw new Error('source folder not found');
  const source = await fs.promises.lstat(oldAbs);
  await assertRenameDestination(oldAbs, newAbs, 'target already exists');
  await fs.promises.mkdir(path.dirname(newAbs), { recursive: true });
  await resolveSafeAsync(newRel, 'creatable', 'target folder', { writable: true });
  await assertRenameDestination(oldAbs, newAbs, 'target already exists');
  await renameAbsPreservingCaseAsync(oldAbs, newAbs);
  return async () => {
    if (!sameEntry(await fs.promises.lstat(newAbs), source)) {
      throw new Error('The moved folder changed before it could be restored.');
    }
    await renameFolderAsync(newRel, oldRel);
  };
}

/** Refuse to delete a folder while another Windows program holds one of its
 *  files open. Deletion goes file by file and cannot be undone, so it would
 *  stop at that file with the others already gone. Renaming a file to its own
 *  name changes nothing and fails exactly when deleting it would. */
export async function assertNoFileInUseAsync(relPath: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const target = await resolveSafeAsync(relPath, 'creatable', 'folder', { writable: true });
  const entries = await fs.promises.readdir(target, { recursive: true, withFileTypes: true })
    .catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    try { await fs.promises.rename(file, file); }
    catch (err: unknown) {
      if (errorCode(err) !== 'EBUSY') continue;
      throw new HttpError(`"${entry.name}" is open in another program.`, 409, 'FILE_IN_USE');
    }
  }
}

/** Delete a folder and everything inside it (recursively). The route
 *  layer already prompts the user for confirmation before calling
 *  this, so the confirmation guard lives in the UI. Missing paths return
 *  false; permission and containment failures remain errors. */
export async function deleteFolderAsync(relPath: string): Promise<boolean> {
  const target = await resolveSafeAsync(relPath, 'creatable', 'folder', { writable: true });
  try {
    await fs.promises.rm(target, { recursive: true });
    return true;
  } catch (err: any) {
    if (errorCode(err) === 'ENOENT') return false;
    throw err;
  }
}
