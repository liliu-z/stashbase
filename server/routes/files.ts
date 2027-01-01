import { telemetry } from '../telemetry.ts';
import { errorCode, logger } from '../log.ts';
/** Active-folder file surface. This module owns note list/create/read/write
 * and reveal, then composes mutation, ordering, and asset subroutes. */
import express from 'express';
import { readPptxFilePreview } from '../pptx-preview.ts';
import { spreadsheetView } from '../spreadsheet-preview.ts';
import {
  createTextExclusiveAsync,
  fileVersionAsync,
  MAX_TEXT_READ_BYTES,
  pathExistsAsync,
  resolveExistingAsync,
  textWriteSizeError,
} from '../active-file-operations.ts';
import { getCurrentFolderBasename, resolveSafeAsync, sanitizeFilename } from '../file-paths.ts';
import {
  listFilesAndFoldersAsync,
  listImmediateWorkspaceDirectoryAsync,
} from '../file-listing.ts';
import { RUNTIME_BUDGETS } from '../../shared/runtime-budgets.ts';
import { detectEditableTextFormat, detectFormat, detectViewerFormat, isDelimitedTextFile, isNoteName } from '../format.ts';
import { getWorkspacePreferences } from '../app-config.ts';
import {
  exactRegisteredFolderRootAsync,
  getCurrentFolder,
  getCurrentFolderLabel,
  runWithFolderRoot,
} from '../folder.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { guardExplicitFolder, withGuardedActiveFolder, sendError, revealInOsFileManager } from '../http.ts';
import { noteTreeChanged } from '../watcher.ts';
import { saveFileContent, savedFileSearchWarning } from '../file-save.ts';
import { readTextSnapshotAsync } from '../text-file-transaction.ts';
import { readGenericFilePreview } from '../generic-file-preview.ts';
import { readDelimitedTable } from '../delimited-table.ts';
import { documentAssetInfoAsync } from '../document-asset-version.ts';
import { mountFileAssetRoutes } from './file-assets.ts';
import { mountFileMutationRoutes } from './file-mutations.ts';
import { createInteractiveNote } from '../interactive-note.ts';
import {
  interactiveNoteCreateRequestSchema,
  delimitedTableRequestSchema,
  delimitedTableResponseSchema,
  documentTextOverwriteRequestSchema,
  documentTextSaveRequestSchema,
  documentTextSaveResponseSchema,
  documentTextSourceResponseSchema,
  workspaceDirectoryChildrenSchema,
  workspaceFilesSchema,
  workspaceRevealRequestSchema,
} from '../../shared/protocols/http/files.ts';

export interface FileRouteAdapters {
  revealInFileManager(absolutePath: string): void;
}

const log = logger('routes/files');

const defaultFileRouteAdapters: FileRouteAdapters = {
  revealInFileManager: revealInOsFileManager,
};


async function fileHeadStatusAsync(name: string): Promise<number> {
  const format = detectViewerFormat(name);
  if (!format) return 415;
  return (await pathExistsAsync(name)) ? 204 : 404;
}

async function sendUnavailableExplicitFolder(
  res: express.Response,
  rawFolder: string,
): Promise<void> {
  const current = getCurrentFolder();
  if (
    current
    && filesystemPath.isAbsolute(rawFolder)
    && await filesystemPath.equalAsync(current, rawFolder)
  ) {
    res.status(410).json({
      code: 'FOLDER_UNAVAILABLE',
      error: 'the active folder is no longer available',
    });
    return;
  }
  res.status(400).json({ error: 'folder is not a registered project folder' });
}

/** Run a non-mutating handler against an explicit `?folder=` member folder
 *  when the request carries one; otherwise against the window's own folder. */
async function runWithExplicitReadFolder(
  req: express.Request,
  res: express.Response,
  fn: () => unknown | Promise<unknown>,
): Promise<void> {
  const rawFolder = typeof req.query.folder === 'string' ? req.query.folder : '';
  if (!rawFolder) {
    await fn();
    return;
  }
  const member = filesystemPath.isAbsolute(rawFolder) ? await exactRegisteredFolderRootAsync(rawFolder) : null;
  if (!member) {
    await sendUnavailableExplicitFolder(res, rawFolder);
    return;
  }
  await runWithFolderRoot(member, fn).catch((err: unknown) => sendError(res, err));
}

async function handleWriteFile(req: express.Request, res: express.Response): Promise<void> {
  const name = (req.params as any)[0] as string;
  const content = (req.body ?? {}).content;
  const baseVersion = typeof (req.body ?? {}).baseVersion === 'string'
    ? (req.body ?? {}).baseVersion
    : undefined;
  const rawFolder = typeof req.query.folder === 'string' ? req.query.folder : '';

  if (typeof content === 'string') {
    const contentBytes = Buffer.byteLength(content, 'utf8');
    if (contentBytes > MAX_TEXT_READ_BYTES) {
      sendError(res, textWriteSizeError(contentBytes, MAX_TEXT_READ_BYTES));
      return;
    }
  }

  if (rawFolder) {
    const overwrite = (req.body ?? {}).overwrite === true;
    const request = overwrite
      ? documentTextOverwriteRequestSchema.safeParse({
          content,
          folderPath: rawFolder,
          overwrite,
          path: name,
        })
      : documentTextSaveRequestSchema.safeParse({
          baseVersion,
          content,
          folderPath: rawFolder,
          path: name,
        });
    if (!request.success) {
      res.status(400).json({ error: 'invalid versioned text save request' });
      return;
    }
    const format = detectEditableTextFormat(request.data.path);
    if (format !== 'json' && format !== 'md' && format !== 'txt' && format !== 'csv') {
      res.status(415).json({ code: 'UNSUPPORTED_FORMAT', error: 'unsupported editable format' });
      return;
    }
    const current = await guardExplicitFolder(req, res);
    if (!current) return;
    const record = telemetry.scoped();
    try {
      const { changed: contentChanged, ...saved } = await runWithFolderRoot(current, () =>
        saveFileContent(request.data.path, request.data.content, {
          ...('baseVersion' in request.data
            ? { baseVersion: request.data.baseVersion }
            : {}),
        }),
      );
      record({ event: 'document_write_result', outcome: 'success', changed: contentChanged });
      res.json(
        documentTextSaveResponseSchema.parse({
          ...saved,
          format,
          name: request.data.path,
        }),
      );
    } catch (err: unknown) {
      record({ event: 'document_write_result', outcome: errorCode(err) === 'FILE_CHANGED' ? 'conflict' : 'failed' });
      sendError(res, err);
    }
    return;
  }

  if (typeof content !== 'string') {
    res.status(400).json({ error: 'content (string) required' });
    return;
  }
  try {
    const { changed: _changed, ...saved } = await saveFileContent(name, content, { baseVersion });
    res.json(saved);
  } catch (err: unknown) {
    sendError(res, err);
  }
}

export function mount(
  app: express.Express,
  adapters: FileRouteAdapters = defaultFileRouteAdapters,
): void {
  // ----- list -----
  // Workbench visibility applies to both explicit and window-scoped listings.
  // Agent/MCP discovery uses the separate project-directory surface.
  app.get('/api/files', async (req, res) => {
    const controller = new AbortController();
    const closed = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', closed);
    try {
      await runWithExplicitReadFolder(req, res, async () => {
        const showHidden = getWorkspacePreferences().showHiddenFiles;
        const rawExpand = req.query.expand;
        const expand = Array.isArray(rawExpand)
          ? rawExpand.filter((value): value is string => typeof value === 'string')
          : typeof rawExpand === 'string' && rawExpand.length > 0
            ? [rawExpand]
            : undefined;
        const shallow = req.query.shallow === '1' || req.query.shallow === 'true';
        const startedAt = performance.now();
        let listing;
        try {
          listing = await listFilesAndFoldersAsync({
            budget: {
              maxEntries: RUNTIME_BUDGETS.fileOperations.listingMaxEntries,
              maxElapsedMs: RUNTIME_BUDGETS.fileOperations.listingMaxElapsedMs,
            },
            ...(expand ? { expand } : {}),
            ...(shallow ? { shallow: true } : {}),
            showHidden,
            signal: controller.signal,
          });
        } catch (err: unknown) {
          if (controller.signal.aborted || res.destroyed) return;
          throw err;
        }
        if (controller.signal.aborted || res.destroyed) return;
        const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
        if (listing.truncated || elapsedMs >= 300) {
          const lazyFolders = listing.folders.filter((folder) => folder.lazy === true).length;
          log.info('folder listing bounded', {
            elapsed_ms: elapsedMs,
            files: listing.files.length,
            folders: listing.folders.length,
            lazy_folders: lazyFolders,
            shallow,
            expand_count: expand?.length ?? 0,
            truncated: Boolean(listing.truncated),
          });
        }
        if (listing.truncated && !shallow) {
          telemetry.capture({
            event: 'project_folder_scope',
            stage: 'loading',
            outcome: 'listing_truncated',
            elapsed_ms: elapsedMs,
          });
        }
        res.json(workspaceFilesSchema.parse({
          folder: getCurrentFolderLabel() ?? getCurrentFolderBasename(),
          files: listing.files,
          folders: listing.folders,
          showHiddenFiles: showHidden,
          ...(listing.truncated ? { truncated: true as const } : {}),
        }));
      });
    } catch (err: unknown) {
      if (controller.signal.aborted || res.destroyed) return;
      sendError(res, err);
    } finally {
      res.removeListener('close', closed);
    }
  });

  app.get('/api/files/children', async (req, res) => {
    const controller = new AbortController();
    const closed = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', closed);
    try {
      await runWithExplicitReadFolder(req, res, async () => {
        const showHidden = getWorkspacePreferences().showHiddenFiles;
        const rawDir = typeof req.query.dir === 'string' ? req.query.dir : '';
        const startedAt = performance.now();
        let children;
        try {
          children = await listImmediateWorkspaceDirectoryAsync(rawDir, {
            showHidden,
            signal: controller.signal,
          });
        } catch (err: unknown) {
          if (controller.signal.aborted || res.destroyed) return;
          throw err;
        }
        if (controller.signal.aborted || res.destroyed) return;
        const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
        if (elapsedMs >= 200) {
          log.info('slow folder children listing', {
            elapsed_ms: elapsedMs,
            files: children.files.length,
            folders: children.folders.length,
          });
        } else {
          log.debug('folder children listing', {
            elapsed_ms: elapsedMs,
            files: children.files.length,
            folders: children.folders.length,
          });
        }
        res.json(workspaceDirectoryChildrenSchema.parse({
          dir: children.dir,
          files: children.files,
          folders: children.folders,
          showHiddenFiles: showHidden,
        }));
      });
    } catch (err: unknown) {
      if (controller.signal.aborted || res.destroyed) return;
      sendError(res, err);
    } finally {
      res.removeListener('close', closed);
    }
  });

  // ----- create -----
  app.post('/api/interactive-notes', async (req, res) => {
    await withGuardedActiveFolder(req, res, async () => {
      const parsed = interactiveNoteCreateRequestSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: 'Invalid interactive note request.' }); return; }
      try {
        res.json(await createInteractiveNote(parsed.data));
      } catch (error) {
        sendError(res, error);
      }
    });
  });

  // Body: { name?, content?, dir? }.
  //  - `name` omitted → auto-pick first free `untitled-N.md` (race-safe via O_EXCL).
  //  - `dir`  optional → place the file inside that folder-relative folder
  //    (must already exist; create with POST /api/folders first).
  // New Note is intentionally Markdown even though existing JSON and TXT
  // sources have their own editing surfaces (HTML remains preview-only here).
  app.post('/api/files', async (req, res) => {
    await withGuardedActiveFolder(req, res, async () => {
      const requestedName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const content = typeof req.body?.content === 'string' ? req.body.content : '';
      const dir = typeof req.body?.dir === 'string' ? req.body.dir.trim() : '';
      const ext = '.md';
      const prefix = dir ? dir.replace(/\/+$/, '') + '/' : '';
      try {
        let name: string;
        if (requestedName) {
          // Honour an extension the caller already typed; otherwise
          // attach Markdown. Existing note extensions remain recognized so an
          // explicit .html request is not rewritten to .html.md.
          const hasExt = isNoteName(requestedName);
          const base = hasExt ? requestedName : requestedName + ext;
          // Silently scrub characters that break cross-platform sync —
          // user keeps the original title in the file's first heading.
          name = sanitizeFilename(prefix + base);
          if (!(await createTextExclusiveAsync(name, content))) {
            res.status(409).json({ error: 'file exists' });
            return;
          }
        } else {
          const MAX_TRIES = 10_000;
          let i = 1;
          let claimed = '';
          for (; i <= MAX_TRIES; i++) {
            const candidate = `${prefix}untitled-${i}${ext}`;
            if (await createTextExclusiveAsync(candidate, content)) {
              claimed = candidate;
              break;
            }
          }
          if (!claimed) throw new Error(`could not find a free untitled-N (tried ${MAX_TRIES})`);
          name = claimed;
        }
        const indexWarning = savedFileSearchWarning(name, content);
        noteTreeChanged();
        res.json({ name, content, indexWarning, version: (await fileVersionAsync(name)) ?? undefined });
      } catch (err: unknown) {
        sendError(res, err);
      }
    });
  });

  // HEAD and GET accept an optional `?folder=` (validated member folder) so
  // an out-of-folder tab — a search result viewed without switching the
  // window's folder — can read by explicit folder. Versioned replacement
  // writes also carry the expected folder, but must still match the window's
  // own active folder.
  app.head('/api/files/*', (req, res) => {
    const name = (req.params as any)[0] as string;
    void runWithExplicitReadFolder(req, res, async () => {
      try {
        const status = await fileHeadStatusAsync(name);
        if (status === 204) {
          const asset = await documentAssetInfoAsync(name);
          if (asset) res.setHeader('x-stashbase-file-version', asset.version);
          if (asset?.encoding) res.setHeader('x-stashbase-file-encoding', asset.encoding);
        }
        res.sendStatus(status);
      } catch (err: unknown) {
        sendError(res, err);
      }
    });
  });

  // Generic workspace entries are inspected only when selected. Keeping this
  // route separate from `/api/files/*` prevents a workbench-only capability
  // from becoming an editable, indexable, or Agent-readable document.
  app.get('/api/file-preview/*', (req, res) => {
    const name = (req.params as any)[0] as string;
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', cancel);
    void runWithExplicitReadFolder(req, res, async () => {
      try {
        res.json(await readGenericFilePreview(name, controller.signal, spreadsheetView(req.query.view)));
      } catch (err: unknown) {
        if (!controller.signal.aborted) sendError(res, err);
      } finally {
        res.off('close', cancel);
      }
    });
  });

  // PPTX slide previews extract structured text/tables/notes on demand in a
  // bounded worker without loading embedded media into memory.
  app.get('/api/file-pptx/*', (req, res) => {
    const name = (req.params as any)[0] as string;
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', cancel);
    void runWithExplicitReadFolder(req, res, async () => {
      try {
        res.json(await readPptxFilePreview(name, controller.signal));
      } catch (err: unknown) {
        if (!controller.signal.aborted) sendError(res, err);
      } finally {
        res.off('close', cancel);
      }
    });
  });

  // CSV/TSV rows, a page at a time. Separate from the text route below, so a
  // table far above the editing ceiling still opens, read-only.
  app.get('/api/file-table/*', (req, res) => {
    const name = (req.params as any)[0] as string;
    const page = delimitedTableRequestSchema.safeParse({
      count: req.query.count,
      ...(typeof req.query.encoding === 'string' ? { encoding: req.query.encoding } : {}),
      start: req.query.start,
    });
    if (!isDelimitedTextFile(name) || !page.success) {
      res.status(400).json({ error: 'invalid table request' });
      return;
    }
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', cancel);
    void runWithExplicitReadFolder(req, res, async () => {
      try {
        let target: string;
        try {
          target = await resolveSafeAsync(name, 'existing', 'file');
        } catch (err: unknown) {
          if ((err as { code?: unknown })?.code !== 'ENOENT') throw err;
          return res.status(404).json({ error: 'not found' });
        }
        const table = await readDelimitedTable(target, name, page.data.start, page.data.count, controller.signal, page.data.encoding);
        res.json(delimitedTableResponseSchema.parse(table));
      } catch (err: unknown) {
        if (controller.signal.aborted) return;
        if ((err as { code?: unknown })?.code === 'ENOENT') return res.status(404).json({ error: 'not found' });
        sendError(res, err);
      } finally {
        res.off('close', cancel);
      }
    });
  });

  // ----- read -----
  app.get('/api/files/*', (req, res) => {
    const name = (req.params as any)[0] as string;
    void runWithExplicitReadFolder(req, res, async () => {
      try {
        // Refuse anything outside the recognized direct-text formats. Bundle assets
        // (the PNG / CSS / WOFF that live alongside an arxiv html in its
        // `_files/` folder) get saved to disk so the iframe can pull them
        // via `/asset/*`, but they're not viewable through this route —
        // a `readTextAsync` of binary bytes would otherwise hand the editor
        // garbled UTF-8 to render.
        const format = detectFormat(name) ?? (isDelimitedTextFile(name) ? 'csv' : null);
        if (!format) return res.status(415).json({ error: 'unsupported format' });
        let snapshot;
        try {
          snapshot = await readTextSnapshotAsync(name, 'read_only_source');
        } catch (err: unknown) {
          const failure = err as { code?: unknown; sourceVersion?: unknown };
          if (failure?.code !== 'UNSUPPORTED_ENCODING' || typeof failure.sourceVersion !== 'string'
              || (format !== 'txt' && format !== 'csv')) throw err;
          telemetry.captureWarning(err, { source: 'server', operation: 'http.files', context: { action: 'unsupported_encoding' } });
          return res.json(
            documentTextSourceResponseSchema.parse({
              name,
              format,
              content: '',
              version: failure.sourceVersion,
              error: {
                code: 'UNSUPPORTED_ENCODING',
                message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
              },
            }),
          );
        }
        if (!snapshot) return res.status(404).json({ error: 'not found' });
        // Raw HTML in `content` (what the editor needs); the preview iframe
        // loads its prepared version via `/asset/*` — keeping injected ids +
        // bootstrap script out of the bytes that round-trip through the
        // editor (otherwise autosave would rewrite the file to include them).
        res.json(
          documentTextSourceResponseSchema.parse({
            name,
            format,
            ...snapshot,
          }),
        );
      } catch (err: unknown) {
        sendError(res, err);
      }
    });
  });

  // ----- write -----
  // Overwrite a file's content and rebuild its index entry. `upsertFile`
  // deletes existing rows for this source before inserting the freshly
  // chunked + embedded set, so a save reflects edits cleanly.
  app.put('/api/files/*', async (req, res) => {
    await handleWriteFile(req, res);
  });

  // `navigator.sendBeacon()` always sends POST. The renderer uses it in
  // `beforeunload` for the last unsaved buffer, so accept POST on the
  // file-specific path as an unload-safe alias for PUT. Creation remains
  // `POST /api/files` above; this wildcard route does not match that
  // exact path.
  app.post('/api/files/*', async (req, res) => {
    await handleWriteFile(req, res);
  });

  mountFileMutationRoutes(app);

  // ----- reveal in OS -----
  // The renderer sends the folder-relative name and we resolve + shell
  // out here. Fire-and-forget spawn; we just confirm the file exists
  // before launching.
  app.post('/api/reveal/*', async (req, res) => {
    const name = (req.params as any)[0] as string;
    const rawFolder = typeof req.query.folder === 'string' ? req.query.folder : '';
    if (rawFolder) {
      const request = workspaceRevealRequestSchema.safeParse({ folderPath: rawFolder, path: name });
      if (!request.success) {
        res.status(400).json({ error: 'invalid reveal request' });
        return;
      }
    }
    void runWithExplicitReadFolder(req, res, async () => {
      try {
        const abs = await resolveExistingAsync(name);
        if (!abs) return res.status(404).json({ error: 'not found' });
        adapters.revealInFileManager(abs);
        res.json({});
      } catch (err: unknown) {
        sendError(res, err);
      }
    });
  });

  mountFileAssetRoutes(app);
}
