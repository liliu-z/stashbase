/**
 * Transient composer-attachment storage and path validation.
 *
 * Files attached to a chat live outside any user project under a private temp
 * root (`stashbase-attachments`). Domain code (OpenCode, hosted agent
 * attachments, history previews) validates and reads attachments here without
 * depending on Express route adapters.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { filesystemPath } from './filesystem-path.ts';

// Drafts, queues and retries can retain these files for the entire server
// lifetime. Age is only a cleanup policy for batches from previous processes.
const liveBatches = new Set<string>();
const uploadedFiles = new Map<string, { folder: string; digest: string }>();

/** Root for transient attachment files, outside any folder. */
export function attachRoot(): string {
  return path.join(os.tmpdir(), 'stashbase-attachments');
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
    uploadedFiles.set(target, { folder, digest });
  }
}

/** Only files created under the transient attachment root may be read back for
 * a restored chat preview. Rejects arbitrary local paths from a transcript. */
export function isTransientAttachmentPath(candidate: string): boolean {
  const root = path.resolve(attachRoot());
  const relative = path.relative(root, path.resolve(candidate));
  return Boolean(relative) && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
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
    const relative = path.relative(realRoot, realCandidate);
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) return null;
    return fs.statSync(realCandidate).isFile() ? realCandidate : null;
  } catch {
    return null;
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
  const record = uploadedFiles.get(candidate);
  if (!record?.folder || !filesystemPath.equal(record.folder, folder)) {
    throw new Error('Attachment unavailable in this project. Reattach it before sending.');
  }
  const safe = transientAttachmentPreviewPath(candidate);
  if (!safe) throw new Error('Attachment unavailable. Reattach it before sending.');
  const stat = await fs.promises.stat(safe);
  if (stat.size > 8 * 1024 * 1024) {
    throw new Error('The StashBase Agent accepts up to 8 MiB of attachments per message. Put larger files in your project folder so the agent can read them in sections.');
  }
  const bytes = await fs.promises.readFile(safe, { signal });
  if (createHash('sha256').update(bytes).digest('hex') !== record.digest) {
    throw new Error('Attachment changed. Reattach it before sending.');
  }
  return bytes;
}
