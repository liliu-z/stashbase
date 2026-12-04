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
import { filesystemPath } from '../filesystem-path.ts';
import { registeredFolderRoots } from '../folder.ts';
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

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => {
      try {
        callback(null, stagingDir());
      } catch (err) {
        callback(err as Error, attachRoot());
      }
    },
    filename: (_req, _file, callback) => {
      callback(null, `${process.pid}-${Date.now()}-${randomUUID()}.attach`);
    },
  }),
  // Browsers encode multipart filename parameters as UTF-8. Multer otherwise
  // inherits Busboy's legacy Latin-1 default for parameters without an
  // explicit charset, which corrupts CJK and other non-ASCII basenames.
  defParamCharset: 'utf8',
  limits: { fileSize: MAX_ATTACH_FILE_BYTES, files: MAX_ATTACH_FILES },
});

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

function uniqueAttachmentName(original: string, used: Set<string>): string {
  const safe = safeAttachmentName(original);
  let candidate = safe;
  const ext = path.extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  let i = 2;
  while (used.has(candidate)) {
    candidate = `${stem}-${i}${ext}`;
    i += 1;
  }
  used.add(candidate);
  return candidate;
}

async function sha256FileAsync(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function cleanupStagedAttachFiles(files: readonly Express.Multer.File[]): void {
  for (const file of files) {
    if (!file?.path) continue;
    try { fs.unlinkSync(file.path); } catch { /* already moved or absent */ }
  }
}

export function mount(app: express.Express): void {
  app.post('/api/agent/attach', (req, res) => {
    upload.array('files', MAX_ATTACH_FILES)(req, res, (err: unknown) => {
      const files = (req.files as Express.Multer.File[]) ?? [];
      void (async () => {
        try {
          if (err) {
            sendAttachError(res, err);
            return;
          }
          const requested = req.body?.folder;
          const folder = typeof requested === 'string' && filesystemPath.isAbsolute(requested) && !requested.includes('\0')
            ? registeredFolderRoots().find((root) => filesystemPath.equal(root, requested)) : undefined;
          if (!folder) {
            res.status(403).json({ error: 'The attachment project is no longer available.' });
            return;
          }
          if (files.length === 0) { res.status(400).json({ error: 'no files' }); return; }
          const totalBytes = files.reduce((sum, file) => sum + (file.size ?? 0), 0);
          if (totalBytes > MAX_ATTACH_BATCH_BYTES) {
            res.status(413).json({ error: 'attachment batch is too large' });
            return;
          }
          const root = ensureAttachmentRoot();
          if (!root) { res.status(500).json({ error: 'could not secure attachment storage' }); return; }
          cleanupStaleAttachments(root);
          // One throwaway dir per batch so same-named files never collide.
          const dir = path.join(root, randomUUID());
          try {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            liveBatches.add(dir);
          } catch (mkdirErr: unknown) {
            res.status(500).json({ error: errorMessage(mkdirErr) });
            return;
          }
          const out: { name: string; path?: string; error?: string }[] = [];
          const usedNames = new Set<string>();
          for (const f of files) {
            const name = uniqueAttachmentName(f.originalname || 'file', usedNames);
            try {
              const abs = path.join(dir, name);
              const digest = await sha256FileAsync(f.path);
              await fs.promises.rename(f.path, abs);
              await fs.promises.chmod(abs, 0o600);
              uploadedFiles.set(abs, { folder, digest });
              out.push({ name, path: abs });
            } catch (writeErr: unknown) {
              log.error(`attach: write ${name} failed:`, writeErr);
              out.push({ name, error: errorMessage(writeErr) });
            }
          }
          if (out.every((entry) => entry.error)) {
            liveBatches.delete(dir);
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
          }
          res.json({ files: out });
        } catch (unexpected: unknown) {
          if (!res.headersSent) res.status(500).json({ error: errorMessage(unexpected) });
        } finally {
          cleanupStagedAttachFiles(files);
        }
      })();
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
