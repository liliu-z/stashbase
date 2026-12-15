import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { requireCurrentFolder } from './folder.ts';
import { filesystemPath, pathError, realLandingPathAsync, type PathAccess } from './filesystem-path.ts';
import { normalizeFolderRelativePath, type FolderRelativePathOptions } from './folder-relative-path.ts';
import { errorMessage } from './log.ts';
import { projectOperationError } from './project-operations/errors.ts';

/** Resolve the current folder root every time we touch the FS — the user
 *  can switch folders at runtime from the welcome screen, so caching the
 *  path at module load would silently keep writing to the old folder. */
export function folderRoot(): string {
  return requireCurrentFolder();
}

/** Basename of the currently-open folder. The web UI shows this as
 *  the folder label at the top of the sidebar. */
export function getCurrentFolderBasename(): string {
  return path.basename(folderRoot());
}

/** Create or verify a private `0o700` temp directory without following symlinks
 *  or accepting non-directory / foreign-owned targets. */
export function ensurePrivateTempDir(dirPath: string): string {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`unsafe temp directory: ${dirPath}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`temp directory not owned by current user: ${dirPath}`);
  }
  fs.chmodSync(dirPath, 0o700);
  return dirPath;
}

/** Quietly transform a user-supplied filename so it survives writing
 *  to disk on any sane filesystem. Used at create / rename time only —
 *  reads still pass through `safePath` verbatim, so folders imported
 *  from other tools that already have `:` in filenames keep working. */
export function sanitizeFilename(name: string): string {
  return name
    .split('/')
    .map((seg) => seg.replace(/[:?*<>|\\]/g, '-'))
    .join('/')
    .normalize('NFC');
}

/** Resolve relative-to-folder path to an absolute filesystem path AND
 *  defend against any edge case where the result escapes the folder root. */
export function resolveSafe(
  rel: string,
  access: PathAccess = 'lexical',
  label = 'path',
  options: FolderRelativePathOptions = {},
): string {
  const safe = normalizeFolderRelativePath(rel, { allowQuotes: true, ...options });
  return filesystemPath.resolveUnder(folderRoot(), safe, { access, label });
}

/** Async request-path equivalent of `resolveSafe()`. Keep synchronous callers
 * for bounded background work and tests; HTTP/MCP adapters must use this seam
 * before touching an existing or creatable filesystem target. Mutations must
 * opt into `writable`: `creatable` also serves reads that allow a missing file. */
export async function resolveSafeAsync(
  rel: string,
  access: PathAccess = 'lexical',
  label = 'path',
  options: FolderRelativePathOptions = {},
): Promise<string> {
  const safe = options.writable
    ? normalizeWritePath(rel, { label, ...options })
    : normalizeFolderRelativePath(rel, { allowQuotes: true, label, ...options });
  const root = folderRoot();
  const target = await filesystemPath.resolveUnderAsync(root, safe, { access, label });
  if (options.writable) await guardWriteLandingAsync(root, safe, target, label);
  return target;
}

/** Resolve a creatable target under an explicit folder root (imports publish
 *  into a folder that need not be the current one) with the same write rules
 *  as `resolveSafeAsync(rel, 'creatable', label, { writable: true })`. */
export async function resolveWritableUnderAsync(root: string, rel: string, label = 'path'): Promise<string> {
  const safe = normalizeWritePath(rel, { label });
  const target = await filesystemPath.resolveUnderAsync(root, safe, { access: 'creatable', label });
  await guardWriteLandingAsync(root, safe, target, label);
  return target;
}

function normalizeWritePath(rel: string, options: FolderRelativePathOptions): string {
  try {
    return normalizeFolderRelativePath(rel, { allowQuotes: true, ...options, writable: true });
  } catch (err: unknown) {
    throw projectOperationError(errorMessage(err), 400, 'INVALID_FILE_WRITE');
  }
}

/** The write guard reads names as typed, but the filesystem decides where a
 *  write lands: `GIT~1` is `.git` on Windows, case aliases exist on Windows
 *  and macOS, and a junction or symlink can lead an ordinary-looking folder
 *  into `.git`. When the real path differs from the requested one, the guard
 *  runs again on the real path, so no alias reaches a protected directory.
 *  Write paths resolve again after creating parent folders, so this also
 *  covers a link that appeared in between. */
async function guardWriteLandingAsync(root: string, safe: string, target: string, label: string): Promise<void> {
  const [rootReal, landing] = await Promise.all([realLandingPathAsync(root), realLandingPathAsync(target)]);
  const landed = rootReal && landing ? await filesystemPath.relativeAsync(rootReal, landing) : null;
  if (landed === null) throw pathError(`${label} escapes folder through symlink`, 'PATH_SYMLINK_ESCAPE');
  if (!landed || landed === safe) return;
  normalizeWritePath(landed, { label });
}

export async function isSameExistingPathAsync(oldRel: string, newRel: string): Promise<boolean> {
  let oldAbs: string;
  let newAbs: string;
  try {
    [oldAbs, newAbs] = await Promise.all([
      resolveSafeAsync(oldRel),
      resolveSafeAsync(newRel),
    ]);
  } catch {
    return false;
  }
  return filesystemPath.sameExistingPathAsync(oldAbs, newAbs);
}

async function uniqueRenameHopAsync(target: string): Promise<string> {
  const dir = path.dirname(target);
  // A full-length leaf has no room for a suffix. Concurrent renames in
  // the same directory must also get independent temporary names.
  for (let i = 0; i < 5; i += 1) {
    const candidate = path.join(dir, '.stashbase-rename-' + randomUUID());
    try {
      await fs.promises.lstat(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return candidate;
      throw error;
    }
  }
  throw new Error('could not reserve temporary rename path');
}

export async function renameAbsPreservingCaseAsync(from: string, to: string): Promise<void> {
  if (from === to || !(await filesystemPath.sameExistingPathAsync(from, to))) {
    await fs.promises.rename(from, to);
    return;
  }
  const hop = await uniqueRenameHopAsync(to);
  await fs.promises.rename(from, hop);
  try {
    await fs.promises.rename(hop, to);
  } catch (err) {
    try { await fs.promises.rename(hop, from); } catch { /* preserve original error */ }
    throw err;
  }
}
