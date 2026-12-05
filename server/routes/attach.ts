/**
 * Composer attachments — files a user drags or picks into the chat panel
 * as transient context. Unlike `/api/upload` (which imports into the
 * active folder, where files are indexed + tree-visible + tracked by git),
 * these are written to a throwaway OS temp dir and referenced by absolute
 * path: the agent reads them via its Read tool, but they never land in
 * the user's project.
 */
import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { filesystemPath } from '../filesystem-path.ts';
import { isProjectFolderRemovalInProgress, registeredFolderRoots } from '../folder.ts';
import { ensurePrivateTempDir, sanitizeFilename } from '../file-paths.ts';
import { errorMessage, logger } from '../log.ts';

const log = logger('routes/attach');

const MAX_ATTACH_FILE_BYTES = 64 * 1024 * 1024;
const MAX_ATTACH_FILES = 50;
const MAX_ATTACH_BATCH_BYTES = 256 * 1024 * 1024;

function stagingDir(): string {
  const root = ensurePrivateTempDir(attachRoot());
  return ensurePrivateTempDir(path.join(root, '.staging'));
}

class AttachmentBatchTooLarge extends Error {
  constructor() { super('attachment batch is too large'); }
}

type StagedAttachment = Express.Multer.File & { digest: string };

async function forgetStagedFile(file: string): Promise<void> {
  try { await fs.promises.unlink(file); }
  catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('attach: staging cleanup failed:', err);
  }
}

function attachmentParser(maxBatchBytes: number) {
  const batchTotals = new WeakMap<express.Request, number>();
  const storage: multer.StorageEngine = {
    _handleFile(req, file, done) {
      let destination: string;
      try { destination = stagingDir(); }
      catch (err) { done(err); return; }
      const filename = `${process.pid}-${randomUUID()}.attach`;
      const staged = path.join(destination, filename);
      const digest = createHash('sha256');
      const writer = fs.createWriteStream(staged, { flags: 'wx', mode: 0o600 });
      let inputFailed = false;
      let ownsStagingFile = false;
      writer.once('open', () => { ownsStagingFile = true; });
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          const total = (batchTotals.get(req) ?? 0) + chunk.length;
          if (total > maxBatchBytes) {
            callback(new AttachmentBatchTooLarge());
            return;
          }
          batchTotals.set(req, total);
          digest.update(chunk);
          callback(null, chunk);
        },
      });
      const onInputError = (err: Error) => {
        inputFailed = true;
        limit.destroy(err);
      };
      file.stream.once('error', onInputError);
      const writing = pipeline(limit, writer);
      file.stream.pipe(limit);
      void writing.then(() => {
        file.stream.off('error', onInputError);
        const info: Partial<StagedAttachment> = {
          path: staged, destination, filename, size: writer.bytesWritten, digest: digest.digest('hex'),
        };
        done(null, info);
      }, async (err: unknown) => {
        file.stream.unpipe(limit);
        file.stream.resume();
        if (ownsStagingFile) await forgetStagedFile(staged);
        file.stream.off('error', onInputError);
        // Multer has already retired storage work if Busboy emitted an input error.
        if (!inputFailed) done(err);
      });
    },
    _removeFile(_req, file, done) {
      void forgetStagedFile(file.path).then(() => done(null));
    },
  };
  return multer({
    storage,
    // Preserve UTF-8 multipart filenames, including non-ASCII basenames.
    defParamCharset: 'utf8',
    limits: { fileSize: MAX_ATTACH_FILE_BYTES, files: MAX_ATTACH_FILES, fields: 1, parts: MAX_ATTACH_FILES + 2 },
  }).array('files', MAX_ATTACH_FILES);
}

const ATTACHMENT_MAX_AGE_MS = 24 * 60 * 60_000;
// Drafts, queues and retries can retain these files for the entire server
// lifetime. Age is only a cleanup policy for batches from previous processes.
const liveBatches = new Set<string>();
const uploadedFiles = new Map<string, { folder: string; digest: string }>();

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
  if (stat.size > 8 * 1024 * 1024) throw new Error('The StashBase Agent accepts up to 8 MiB of attachments per message.');
  const bytes = await fs.promises.readFile(safe, { signal });
  if (createHash('sha256').update(bytes).digest('hex') !== record.digest) {
    throw new Error('Attachment changed. Reattach it before sending.');
  }
  return bytes;
}

/** Root for transient attachment files, outside any folder. */
export function attachRoot(): string {
  return path.join(os.tmpdir(), 'stashbase-attachments');
}

/** Create the shared transient root privately, and never follow a pre-existing
 * symlink at that location. */
function ensureAttachmentRoot(): string | null {
  try {
    return ensurePrivateTempDir(attachRoot());
  } catch {
    return null;
  }
}

/** Only files created by this route may be read back for a restored chat
 * preview. This deliberately rejects arbitrary local paths from a session
 * transcript. */
export function isTransientAttachmentPath(candidate: string): boolean {
  const root = path.resolve(attachRoot());
  const relative = path.relative(root, path.resolve(candidate));
  return Boolean(relative) && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

/** Resolve a preview target only after proving that its real filesystem path
 * remains inside the real attachment root. This blocks transcript-provided
 * paths that enter the temp tree through a symlink and point elsewhere. */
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

function safeAttachmentName(original: string): string {
  const raw = original && original.trim() ? original : 'file';
  const base = path.posix.basename(raw.replace(/\\/g, '/')) || 'file';
  const sanitized = sanitizeFilename(base)
    .replace(/[\x00-\x1f'"]/g, '-')
    .replace(/^\.*/, '')
    .trim();
  return sanitized || 'file';
}

export function cleanupStaleAttachments(root = attachRoot(), maxAgeMs = ATTACHMENT_MAX_AGE_MS, now = Date.now()): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(root, entry.name);
    if (entry.name === '.staging' && entry.isDirectory()) {
      cleanupStaleStagingFiles(abs, maxAgeMs, now);
      continue;
    }
    if (!entry.isDirectory()) continue;
    if (liveBatches.has(abs)) continue;
    try {
      const st = fs.statSync(abs);
      if (now - st.mtimeMs > maxAgeMs) fs.rmSync(abs, { recursive: true, force: true });
    } catch (err: unknown) {
      log.warn(`attach: cleanup ${entry.name} failed:`, err);
    }
  }
}

function cleanupStaleStagingFiles(dir: string, maxAgeMs: number, now: number): void {
  let staged: fs.Dirent[];
  try {
    staged = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of staged) {
    if (!entry.isFile()) continue;
    const abs = path.join(dir, entry.name);
    try {
      const st = fs.statSync(abs);
      if (now - st.mtimeMs > maxAgeMs) fs.rmSync(abs, { force: true });
    } catch (err: unknown) {
      log.warn(`attach: staging cleanup ${entry.name} failed:`, err);
    }
  }
}

async function uniqueAttachmentName(folder: string, original: string, used: Set<string>): Promise<string> {
  const safe = safeAttachmentName(original);
  const ext = path.extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  let name = safe;
  let sequence = 2;
  while (true) {
    const key = await filesystemPath.identityAsync(path.join(folder, name));
    if (!used.has(key)) {
      used.add(key);
      return name;
    }
    name = `${stem} (${sequence++})${ext}`;
  }
}

export function mount(app: express.Express, { maxBatchBytes = MAX_ATTACH_BATCH_BYTES } = {}): void {
  const upload = attachmentParser(maxBatchBytes);
  app.post('/api/agent/attach', (req, res) => {
    upload(req, res, (err: unknown) => {
      void publishAttachmentBatch(req, res, err);
    });
  });
  app.get('/api/agent/attachment-preview', (req, res) => {
    const filePath = typeof req.query.path === 'string' ? req.query.path : '';
    const type = imageContentType(filePath);
    if (!type) {
      res.status(404).end();
      return;
    }
    const previewPath = transientAttachmentPreviewPath(filePath);
    if (!previewPath) {
      res.status(404).end();
      return;
    }
    res.type(type);
    res.set('Cache-Control', 'private, max-age=3600');
    res.set('X-Content-Type-Options', 'nosniff');
    res.sendFile(previewPath);
  });
}

/** Files normally stay on the same private volume. Filesystems without hard
 * links use exclusive copy to preserve the no-replacement guarantee. */
async function publishStagedAttachment(source: string, target: string): Promise<void> {
  try {
    await fs.promises.link(source, target);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!code || !['EACCES', 'EPERM', 'EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(code)) throw err;
    await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  }
}

async function publishAttachmentBatch(req: express.Request, res: express.Response, error: unknown): Promise<void> {
  const files = (req.files as StagedAttachment[]) ?? [];
  let directory: string | undefined;
  let keepBatch = false;
  try {
    if (res.destroyed || req.aborted) return;
    if (error) {
      sendAttachError(res, error);
      return;
    }
    const requested = req.body?.folder;
    const folder = typeof requested === 'string' && filesystemPath.isAbsolute(requested) && !requested.includes('\0')
      ? registeredFolderRoots().find((root) => filesystemPath.equal(root, requested)) : undefined;
    if (!folder || isProjectFolderRemovalInProgress(folder)) {
      res.status(403).json({ error: 'The attachment project is no longer available.' });
      return;
    }
    if (files.length === 0) {
      res.status(400).json({ error: 'no files' });
      return;
    }
    const root = ensureAttachmentRoot();
    if (!root) {
      res.status(500).json({ error: 'could not secure attachment storage' });
      return;
    }
    cleanupStaleAttachments(root);
    const batchPath = path.join(root, randomUUID());
    await fs.promises.mkdir(batchPath, { mode: 0o700 });
    directory = batchPath;
    const out: { name: string; path?: string; error?: string }[] = [];
    const published = new Map<string, string>();
    const usedNames = new Set<string>();
    for (const file of files) {
      if (res.destroyed || req.aborted) return;
      const name = await uniqueAttachmentName(directory, file.originalname || 'file', usedNames);
      const target = path.join(directory, name);
      try {
        await publishStagedAttachment(file.path, target);
        published.set(target, file.digest);
        out.push({ name, path: target });
      } catch (err: unknown) {
        log.error(`attach: publish ${name} failed:`, err);
        out.push({ name, error: errorMessage(err) });
      }
    }
    if (res.destroyed || req.aborted) return;
    if (!registeredFolderRoots().includes(folder) || isProjectFolderRemovalInProgress(folder)) {
      res.status(403).json({ error: 'The attachment project is no longer available.' });
      return;
    }
    res.json({ files: out });
    if (published.size) {
      keepBatch = true;
      liveBatches.add(directory);
      for (const [target, digest] of published) uploadedFiles.set(target, { folder, digest });
    }
  } catch (err: unknown) {
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: errorMessage(err) });
  } finally {
    await Promise.all(files.map((file) => forgetStagedFile(file.path)));
    if (directory && !keepBatch) {
      await fs.promises.rm(directory, { recursive: true, force: true }).catch((err: unknown) => {
        log.warn('attach: unpublished batch cleanup failed:', err);
      });
    }
  }
}

function imageContentType(filePath: string): string | null {
  switch (path.extname(filePath).toLowerCase()) {
    case '.avif': return 'image/avif';
    case '.gif': return 'image/gif';
    case '.jpeg':
    case '.jpg': return 'image/jpeg';
    case '.png': return 'image/png';
    case '.webp': return 'image/webp';
    default: return null;
  }
}

function sendAttachError(res: express.Response, err: unknown): void {
  if (err instanceof AttachmentBatchTooLarge) {
    res.status(413).json({ error: err.message });
    return;
  }
  if (err instanceof multer.MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? 'file is too large to attach'
      : err.code === 'LIMIT_FILE_COUNT'
        ? 'too many files in one attachment batch'
        : err.message;
    res.status(status).json({ error: message, code: err.code });
    return;
  }
  res.status(400).json({ error: errorMessage(err) });
}
