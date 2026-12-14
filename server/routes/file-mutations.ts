import express from 'express';
import { sanitizeFilename } from '../file-paths.ts';
import { currentWindowId, toSourcePath } from '../folder.ts';
import { detectFormat, detectViewerFormat } from '../format.ts';
import { guardExplicitFolder, withGuardedActiveFolder, sendError } from '../http.ts';
import { planRenameLinksAsync, type RenameEntry } from '../links.ts';
import { planBundleRenameAsync } from '../active-file-operations.ts';
import { normalizeFolderRelativePath } from '../folder-relative-path.ts';
import { moveTargetAsync, type MutationTarget } from '../rename-helpers.ts';
import { deleteProjectFile, moveProjectFile } from '../project-file-mutations.ts';

export function mountFileMutationRoutes(app: express.Express): void {
  // Active-folder HTTP is only an adapter. The shared project mutation module
  // owns disk changes, link cascades, derived cleanup, file order, and index
  // completion for both UI and MCP callers.
  // Body: { new_name } renames the file; { dir } moves it, under its own
  // name, into that existing folder-relative folder ('' is the root).
  app.patch('/api/files/*', async (req, res) => {
    await withGuardedActiveFolder(req, res, async () => {
      const oldName = (req.params as any)[0] as string;
      const target = typeof req.body?.dir === 'string'
        ? await moveTargetAsync(oldName, req.body.dir)
        : renameTarget(oldName, req.body?.new_name);
      if ('error' in target) { res.status(target.status).json({ error: target.error }); return; }
      const newName = target.path;
      if (newName === oldName) { res.json({ name: oldName, linksUpdated: 0 }); return; }
      try {
        const result = await moveProjectFile(toSourcePath(oldName), toSourcePath(newName), {
          cascade: req.body?.cascade !== false,
          allowOpaque: true,
        });
        res.json({
          name: newName,
          linksUpdated: result.linksUpdated,
          linksSkipped: result.linksSkipped,
          indexWarning: result.indexWarning,
        });
      } catch (err: unknown) {
        sendError(res, err);
      }
    });
  });

  app.delete('/api/files/*', async (req, res) => {
    await withGuardedActiveFolder(req, res, async () => {
      const name = (req.params as any)[0] as string;
      try {
        const result = await deleteProjectFile(toSourcePath(name));
        res.json({ alreadyGone: result.alreadyGone });
      } catch (err: unknown) {
        sendError(res, err);
      }
    });
  });

  app.post('/api/rename-preview', async (req, res) => {
    await withGuardedActiveFolder(req, res, async () => {
      const kind = req.body?.kind === 'folder' ? 'folder' : 'file';
      const oldInput = typeof req.body?.old === 'string' ? req.body.old : '';
      const newInput = typeof req.body?.new === 'string' ? req.body.new : '';
      if (!oldInput || !newInput) {
        res.status(400).json({ error: 'old and new required' });
        return;
      }
      let oldPath: string;
      let newPath: string;
      try {
        oldPath = normalizeFolderRelativePath(oldInput, { allowQuotes: true, writable: true });
        newPath = normalizeFolderRelativePath(newInput, { allowQuotes: true, writable: true });
      } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
        return;
      }
      if (oldPath === newPath) {
        res.json({ files: 0, links: 0 });
        return;
      }
      const renames: RenameEntry[] = [{ kind, old: oldPath, new: newPath }];
      try {
        if (kind === 'file') {
          const bundle = await planBundleRenameAsync(oldPath, newPath);
          if (bundle) renames.push(bundle);
        }
        const linksSkipped: string[] = [];
        const plan = await planRenameLinksAsync(renames, linksSkipped, kind === 'file' ? oldPath : undefined);
        res.json({
          files: plan.length,
          links: plan.reduce((total, entry) => total + entry.changes, 0),
          ...(linksSkipped.length ? { linksSkipped } : {}),
        });
      } catch (err: unknown) {
        sendError(res, err);
      }
    });
  });
}

function renameTarget(oldName: string, rawName: unknown): MutationTarget {
  const requested = typeof rawName === 'string' ? rawName.trim() : '';
  if (!requested) return { error: 'new_name required', status: 400 };
  const oldFormat = detectViewerFormat(oldName);
  const oldStructuredFormat = detectFormat(oldName);
  let newName = requested;
  const requestedHasCompatibleExt = oldFormat
    ? hasCompatibleRenameExtension(oldStructuredFormat, oldFormat, newName)
    : opaqueRenameExtension(oldName) === opaqueRenameExtension(newName);
  if (!requestedHasCompatibleExt) {
    const oldExt = oldName.match(/\.[^./]+$/)?.[0] ?? '';
    newName += oldExt;
  }
  return { path: renameTargetPath(oldName, newName) };
}

function opaqueRenameExtension(name: string): string {
  const base = name.replace(/\\/g, '/').split('/').pop() ?? name;
  const lastDot = base.lastIndexOf('.');
  return lastDot > 0 ? base.slice(lastDot).toLocaleLowerCase() : '';
}

export function hasCompatibleRenameExtension(
  oldStructuredFormat: ReturnType<typeof detectFormat>,
  oldFormat: NonNullable<ReturnType<typeof detectViewerFormat>>,
  requestedName: string,
): boolean {
  if (!oldStructuredFormat) return detectViewerFormat(requestedName) === oldFormat;
  return oldStructuredFormat === 'json' || oldStructuredFormat === 'txt'
    ? detectFormat(requestedName) === oldStructuredFormat
    : detectFormat(requestedName) !== null;
}

function renameTargetPath(oldName: string, requested: string): string {
  const normalizedRequest = requested.replace(/\\/g, '/');
  if (normalizedRequest.includes('/')) return sanitizeFilename(normalizedRequest);
  const lastSlash = oldName.lastIndexOf('/');
  const parent = lastSlash >= 0 ? oldName.slice(0, lastSlash + 1) : '';
  return sanitizeFilename(parent + normalizedRequest);
}

type OperationReceipt = { signature: string; response: { status: number; body: unknown } | null };

/** A lost response never authorizes replay. Receipts belong to one window and
 * project, and disappear with this server process. An absent receipt is unknown. */
export function mountFileOperationReceipts(app: express.Express): void {
  const receipts = new Map<string, OperationReceipt>();
  const key = (folder: string, id: string) => JSON.stringify([currentWindowId(), folder, id]);
  app.get('/api/file-operations/:id', async (req, res) => {
    const pinned = await guardExplicitFolder(req, res);
    if (!pinned) return;
    const receipt = receipts.get(key(pinned, req.params.id!));
    if (!receipt) return res.status(404).json({ error: 'Operation result is unknown.' });
    if (!receipt.response) return res.status(202).json({ pending: true });
    return res.json(receipt.response);
  });
  app.use(async (req, res, next) => {
    const mutation = /^\/api\/(?:files|folders|interactive-notes)(?:\/.*)?$/u.test(req.path) &&
      (req.method === 'PATCH' || req.method === 'DELETE' ||
        (req.method === 'POST' && /^\/api\/(?:files|folders|interactive-notes)$/u.test(req.path)));
    if (!mutation || req.query.operationId === undefined) return next();
    const pinned = await guardExplicitFolder(req, res);
    if (!pinned) return;
    const id = req.query.operationId;
    if (typeof id !== 'string' || !/^[\w-]{1,100}$/u.test(id)) {
      return res.status(400).json({ error: 'Invalid operation identity.' });
    }
    const identity = key(pinned, id);
    const signature = JSON.stringify([req.method, req.path, req.body]);
    const existing = receipts.get(identity);
    if (existing) {
      if (existing.signature !== signature) return res.status(409).json({ error: 'Operation identity already used.' });
      if (!existing.response) return res.status(202).json({ pending: true });
      return res.status(existing.response.status).json(existing.response.body);
    }
    if (receipts.size >= 1000) {
      const oldest = [...receipts].find(([, receipt]) => receipt.response !== null);
      if (oldest) receipts.delete(oldest[0]);
      else return res.status(503).json({ error: 'Too many file operations are running.' });
    }
    const receipt: OperationReceipt = { signature, response: null };
    receipts.set(identity, receipt);
    const json = res.json.bind(res);
    res.json = (body: unknown) => {
      receipt.response = { status: res.statusCode, body };
      return json(body);
    };
    next();
  });
}
