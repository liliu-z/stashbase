/** Shared text snapshots and per-source write transactions for saves and link rewrites. */
import crypto from 'node:crypto';
import { resolveSafeAsync } from './file-paths.ts';
import { requireCurrentFolder, runWithFolderRoot } from './folder.ts';
import { withProjectPathLock } from './project-path-lock.ts';
import { readFileBytesBoundedAsync, saveTextAsync } from './active-file-operations.ts';
import { decodeReadableTextBytes, decodeTextSnapshotBytes } from './text-decoding.ts';

export interface TextSnapshot { content: string; version: string; encoding?: string }

export function textVersion(bytes: string | Uint8Array): string {
  return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}

/** Content and its version always describe the same bounded read. */
export async function readTextSnapshotAsync(
  name: string,
  purpose: 'read_source' | 'read_only_source' | 'write_previous' | 'commit_recheck' = 'read_source',
): Promise<TextSnapshot | null> {
  const target = await resolveSafeAsync(name, 'creatable');
  try {
    const bytes = await readFileBytesBoundedAsync(target);
    const version = textVersion(bytes);
    let decoded: { content: string; encoding?: string };
    try {
      decoded = purpose === 'read_only_source'
        ? decodeReadableTextBytes(name, bytes)
        : { content: decodeTextSnapshotBytes(name, bytes) };
    } catch (error) {
      if (purpose === 'read_only_source' && (error as { code?: unknown }).code === 'UNSUPPORTED_ENCODING') {
        throw Object.assign(error as Error, { sourceVersion: version });
      }
      throw error;
    }
    return { ...decoded, version };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function fileChanged(currentVersion: string | null): Error {
  return Object.assign(new Error('file changed on disk; reload before saving'), {
    code: 'FILE_CHANGED', currentVersion,
  });
}

/** Pin the folder before yielding; equivalent source spellings share the unified path lock. */
export async function withTextFileTransaction<T>(name: string, operation: () => Promise<T>): Promise<T> {
  return runWithFolderRoot(requireCurrentFolder(), async () => {
    const target = await resolveSafeAsync(name, 'creatable', 'file', { writable: true });
    return withProjectPathLock([{ path: target, kind: 'entry' }], operation);
  });
}

/** Called inside the source transaction. Recheck external edits after staging,
 *  and use OS-level no-clobber publication when `expectedVersion === null` so
 *  an external writer creating the file before publish is never overwritten. */
export async function replaceTextSnapshotAsync(name: string, content: string, expectedVersion: string | null): Promise<TextSnapshot> {
  try {
    await saveTextAsync(
      name,
      content,
      async () => {
        const current = await readTextSnapshotAsync(name, 'commit_recheck');
        if ((current?.version ?? null) !== expectedVersion) throw fileChanged(current?.version ?? null);
      },
      { exclusive: expectedVersion === null },
    );
  } catch (error: unknown) {
    if (expectedVersion === null && (error as NodeJS.ErrnoException)?.code === 'EEXIST') {
      const current = await readTextSnapshotAsync(name, 'commit_recheck').catch(() => null);
      throw fileChanged(current?.version ?? null);
    }
    throw error;
  }
  return { content, version: textVersion(content) };
}
