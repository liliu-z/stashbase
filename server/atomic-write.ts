import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Hidden sibling temp file with a short, target-independent name so atomic
 *  replacement stays on one filesystem without overflowing OS filename limits
 *  (e.g. 255-byte components) for long target names, and a crash leaves a
 *  dot-file instead of a half-written target. */
function temporarySibling(file: string): string {
  return path.join(
    path.dirname(file),
    `.sb-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`,
  );
}

const WINDOWS_RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const CHMOD_UNSUPPORTED_CODES = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM']);
const WINDOWS_RENAME_SYNC_DELAYS_MS = [20, 50, 100, 200, 400];
const WINDOWS_RENAME_ASYNC_DELAYS_MS = [20, 50, 100, 200, 400, 800, 1000];

function isRetryableWindowsRenameError(err: unknown): boolean {
  if (process.platform !== 'win32') return false;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return Boolean(code && WINDOWS_RENAME_RETRY_CODES.has(code));
}

/** True when `err` looks like a transient Windows file-lock failure during
 *  atomic `rename` (e.g. Defender / AV scanning the newly created temp file
 *  or holding the target open without `FILE_SHARE_DELETE`). */
export function isWindowsRenameLockError(
  err: unknown,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false;
  const errno = err as NodeJS.ErrnoException | undefined;
  return Boolean(
    errno?.syscall === 'rename' &&
    errno.code &&
    WINDOWS_RENAME_RETRY_CODES.has(errno.code),
  );
}

function renameSyncWithWindowsRetry(tmp: string, file: string): void {
  let attempt = 0;
  for (;;) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if (!isRetryableWindowsRenameError(err) || attempt >= WINDOWS_RENAME_SYNC_DELAYS_MS.length) throw err;
      const delay = WINDOWS_RENAME_SYNC_DELAYS_MS[attempt++]!;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

async function renameAsyncWithWindowsRetry(
  tmp: string,
  file: string,
  beforeRetry?: () => Promise<void>,
): Promise<void> {
  let attempt = 0;
  for (;;) {
    try {
      await fs.promises.rename(tmp, file);
      return;
    } catch (err) {
      if (!isRetryableWindowsRenameError(err) || attempt >= WINDOWS_RENAME_ASYNC_DELAYS_MS.length) throw err;
      const delay = WINDOWS_RENAME_ASYNC_DELAYS_MS[attempt++]!;
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (beforeRetry) await beforeRetry();
    }
  }
}

/**
 * Permissions an atomic replacement must carry: an explicit mode, or the
 * existing file's mode. Renaming a fresh temp file over a `0600` config
 * otherwise silently widens it to the umask default. Special bits are
 * never carried over, and a symlink destination has no mode to preserve
 * (the rename replaces the link itself).
 */
function existingModeSync(file: string): number | undefined {
  if (process.platform === 'win32') return undefined;
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() ? stat.mode & 0o777 : undefined;
  } catch {
    return undefined;
  }
}

async function existingModeAsync(file: string): Promise<number | undefined> {
  if (process.platform === 'win32') return undefined;
  try {
    const stat = await fs.promises.lstat(file);
    return stat.isFile() ? stat.mode & 0o777 : undefined;
  } catch {
    return undefined;
  }
}

function applyModeSync(tmp: string, mode: number | undefined): void {
  if (mode === undefined || process.platform === 'win32') return;
  try {
    // Creation applies umask; chmod makes an explicit or preserved mode exact.
    fs.chmodSync(tmp, mode);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (!code || !CHMOD_UNSUPPORTED_CODES.has(code)) throw err;
  }
}

async function applyModeAsync(tmp: string, mode: number | undefined): Promise<void> {
  if (mode === undefined || process.platform === 'win32') return;
  try {
    await fs.promises.chmod(tmp, mode);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (!code || !CHMOD_UNSUPPORTED_CODES.has(code)) throw err;
  }
}

/** Write `data` to a temp sibling, then rename it over `file`. Creates the
 *  parent directory; removes the temp file when either step fails. */
export function writeFileAtomic(file: string, data: string | Uint8Array, options: { mode?: number } = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = temporarySibling(file);
  const mode = options.mode ?? existingModeSync(file);
  try {
    // Pass the target mode at creation so replacing a restricted (e.g. 0600)
    // file never writes its contents to a world-readable temp file first.
    fs.writeFileSync(tmp, data, mode === undefined ? undefined : { mode });
    applyModeSync(tmp, mode);
    renameSyncWithWindowsRetry(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
    throw err;
  }
}

const LINK_FALLBACK_CODES = new Set([
  'EACCES',
  'EPERM',
  'EXDEV',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
  // Windows virtual drives (e.g. Google Drive) can reject regular-file
  // hard links with EISDIR. The exclusive fallback also rejects real
  // directory collisions without touching the existing entry.
  'EISDIR',
]);

export function canFallbackFromHardLinkError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return Boolean(code && LINK_FALLBACK_CODES.has(code));
}

/** Async `writeFileAtomic`. `beforeRename` runs after the bytes are written
 *  and may abort the publish by throwing. When `exclusive` is true, publish
 *  via no-clobber hard link (`EEXIST` if a concurrent external writer created
 *  `file` after `beforeRename`), falling back to `O_EXCL` (`wx`) on volumes
 *  without hard-link support. Use `beforeRetry` to revalidate scope after a
 *  failed link or a Windows rename delay. */
export async function writeFileAtomicAsync(
  file: string,
  data: string | Uint8Array,
  options: {
    mode?: number;
    beforeStage?: () => Promise<void>;
    beforeRename?: () => Promise<void>;
    beforeRetry?: () => Promise<void>;
    exclusive?: boolean;
    durable?: boolean;
  } = {},
): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = temporarySibling(file);
  const mode = options.mode ?? (options.exclusive ? undefined : await existingModeAsync(file));
  try {
    if (options.beforeStage) await options.beforeStage();
    await fs.promises.writeFile(tmp, data, {
      ...(mode === undefined ? {} : { mode }),
      ...(options.durable ? { flush: true } : {}),
    });
    // Creation applies umask; an explicit mode (including a source file's
    // existing permissions) must survive replacement where the filesystem
    // supports POSIX chmod (FAT32/exFAT/SMB/cloud mounts may return ENOTSUP).
    await applyModeAsync(tmp, mode);
    await options.beforeRename?.();
    if (options.exclusive) {
      try {
        await fs.promises.link(tmp, file);
      } catch (err: unknown) {
        if (!canFallbackFromHardLinkError(err)) throw err;
        if (options.beforeRetry) await options.beforeRetry();
        await fs.promises.writeFile(file, data, {
          flag: 'wx',
          ...(options.durable ? { flush: true } : {}),
          ...(options.mode === undefined ? {} : { mode: options.mode }),
        });
        await applyModeAsync(file, options.mode);
      }
      try { await fs.promises.rm(tmp, { force: true }); } catch { /* best-effort */ }
    } else {
      await renameAsyncWithWindowsRetry(tmp, file, options.beforeRetry);
    }
    if (options.durable && process.platform !== 'win32') {
      const parent = await fs.promises.open(path.dirname(file), fs.constants.O_RDONLY);
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    }
  } catch (err) {
    try { await fs.promises.rm(tmp, { force: true }); } catch { /* best-effort */ }
    throw err;
  }
}
