/**
 * Transient composer-attachment storage and path validation.
 *
 * Files attached to a chat live outside any user project under a private temp
 * root (`stashbase-attachments`). Domain code (Pi, hosted agent
 * attachments, history previews) validates and reads attachments here without
 * depending on Express route adapters.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import { filesystemPath } from './filesystem-path.ts';

// Drafts, queues and retries can retain these files for the entire server
// lifetime. Age is only a cleanup policy for batches from previous processes.
const liveBatches = new Set<string>();
const uploadedFiles = new Map<string, { folder: string; digest: string }>();

export interface UploadedAttachmentMatch {
  safePath: string;
  digest: string;
}

/** Root for transient attachment files, outside any folder. */
export function attachRoot(): string {
  return path.join(os.tmpdir(), 'stashbase-attachments');
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return Boolean(relative) && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

function realAttachRoot(): string | null {
  try {
    return path.join(fs.realpathSync(os.tmpdir()), 'stashbase-attachments');
  } catch {
    return null;
  }
}

export function markAttachmentBatchLive(directory: string): void {
  liveBatches.add(directory);
}

export function isAttachmentBatchLive(directory: string): boolean {
  return liveBatches.has(directory);
}

export function recordUploadedAttachments(
  folder: string,
  published: ReadonlyMap<string, string>,
): void {
  for (const [target, digest] of published) {
    const record = { folder, digest };
    uploadedFiles.set(filesystemPath.identity(target), record);
    const safe = transientAttachmentPreviewPath(target);
    if (safe) uploadedFiles.set(filesystemPath.identity(safe), record);
  }
}

function lookupUploadedAttachment(candidate: string, safePath?: string | null): { folder: string; digest: string } | undefined {
  return (safePath ? uploadedFiles.get(filesystemPath.identity(safePath)) : undefined)
    ?? uploadedFiles.get(filesystemPath.identity(candidate));
}

/** Only files created under the transient attachment root may be read back for
 * a restored chat preview. Rejects arbitrary local paths from a transcript. */
export function isTransientAttachmentPath(candidate: string): boolean {
  if (isStrictlyInside(attachRoot(), candidate)) return true;
  const realRoot = realAttachRoot();
  return Boolean(realRoot && isStrictlyInside(realRoot, candidate));
}

/** Resolve a preview target only after proving that its real filesystem path
 * remains inside the real attachment root. Blocks symlink escapes. */
export function transientAttachmentPreviewPath(candidate: string): string | null {
  if (!isTransientAttachmentPath(candidate)) return null;
  try {
    const root = attachRoot();
    const rootStat = fs.lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    const realRoot = fs.realpathSync(root);
    const realCandidate = fs.realpathSync(candidate);
    if (!isStrictlyInside(realRoot, realCandidate)) return null;
    return fs.statSync(realCandidate).isFile() ? realCandidate : null;
  } catch {
    return null;
  }
}

/** Resolve a live transient attachment only when it belongs to this process's
 * uploads for `folder` and its real path remains strictly inside attachRoot. */
export function resolveUploadedAttachmentForFolder(
  candidate: string,
  folder: string,
): UploadedAttachmentMatch | null {
  const safePath = transientAttachmentPreviewPath(candidate);
  if (!safePath) return null;
  const record = lookupUploadedAttachment(candidate, safePath);
  if (!record?.folder || !filesystemPath.equal(record.folder, folder)) return null;
  return { safePath, digest: record.digest };
}

/** Verify a transient attachment's SHA-256 digest in streaming chunks so large
 * container files (such as PPTX with embedded media) never require buffering
 * the entire archive in memory just to validate integrity. */
export async function verifyAttachmentDigest(
  safePath: string,
  expectedDigest: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  const handle = await fs.promises.open(safePath, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return false;
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(64 * 1024);
    let offset = 0;
    while (true) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (!bytesRead) break;
      hash.update(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return hash.digest('hex') === expectedDigest;
  } finally {
    await handle.close();
  }
}

/** Relative renderer URL for a transient image. The route validates the path
 * again when it is fetched. */
export function transientAttachmentPreviewUrl(filePath: string): string {
  return `/api/agent/attachment-preview?path=${encodeURIComponent(filePath)}`;
}

/** A path is a local opaque attachment reference, never permission to read an
 * arbitrary file. Only this process's uploads in the submitted project qualify. */
export async function readSubmittedAttachment(candidate: string, folder: string, signal: AbortSignal): Promise<Buffer> {
  const safe = transientAttachmentPreviewPath(candidate);
  const record = lookupUploadedAttachment(candidate, safe);
  if (!record?.folder || !filesystemPath.equal(record.folder, folder)) {
    throw new Error('Attachment unavailable in this project. Reattach it before sending.');
  }
  if (!safe) throw new Error('Attachment unavailable. Reattach it before sending.');
  const stat = await fs.promises.stat(safe);
  if (stat.size > RUNTIME_BUDGETS.indexing.maxAgentAttachmentBytes) {
    throw new Error('The StashBase Agent accepts up to 8 MiB of attachments per message. Put larger files in your project folder so the agent can read them in sections.');
  }
  const bytes = await fs.promises.readFile(safe, { signal });
  if (createHash('sha256').update(bytes).digest('hex') !== record.digest) {
    throw new Error('Attachment changed. Reattach it before sending.');
  }
  return bytes;
}
