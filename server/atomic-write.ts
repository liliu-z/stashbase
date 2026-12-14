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

/** Write `data` to a temp sibling, then rename it over `file`. Creates the
 *  parent directory; removes the temp file when either step fails. */
export function writeFileAtomic(file: string, data: string | Uint8Array, options: { mode?: number } = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = temporarySibling(file);
  try {
    fs.writeFileSync(tmp, data, options.mode === undefined ? undefined : { mode: options.mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
    throw err;
  }
}

const LINK_UNSUPPORTED_CODES = new Set([
  'EACCES',
  'EPERM',
  'EXDEV',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
]);

/** Async `writeFileAtomic`. `beforeRename` runs after the bytes are written
 *  and may abort the publish by throwing. When `exclusive` is true, publish
 *  via no-clobber hard link (`EEXIST` if a concurrent external writer created
 *  `file` after `beforeRename`), falling back to `O_EXCL` (`wx`) on volumes
 *  without hard-link support. */
export async function writeFileAtomicAsync(
  file: string,
  data: string | Uint8Array,
  options: { mode?: number; beforeRename?: () => Promise<void>; exclusive?: boolean } = {},
): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = temporarySibling(file);
  try {
    await fs.promises.writeFile(tmp, data, options.mode === undefined ? undefined : { mode: options.mode });
    // Creation applies umask; an explicit mode (including a source file's
    // existing permissions) must survive replacement exactly.
    if (options.mode !== undefined) {
      await fs.promises.chmod(tmp, options.mode);
    }
    await options.beforeRename?.();
    if (options.exclusive) {
      try {
        await fs.promises.link(tmp, file);
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (!code || !LINK_UNSUPPORTED_CODES.has(code)) throw err;
        await fs.promises.writeFile(file, data, {
          flag: 'wx',
          ...(options.mode === undefined ? {} : { mode: options.mode }),
        });
      }
      try { await fs.promises.rm(tmp, { force: true }); } catch { /* best-effort */ }
    } else {
      await fs.promises.rename(tmp, file);
    }
  } catch (err) {
    try { await fs.promises.rm(tmp, { force: true }); } catch { /* best-effort */ }
    throw err;
  }
}
