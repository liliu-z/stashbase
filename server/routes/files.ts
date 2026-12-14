import { telemetry } from '../telemetry.ts';
import { errorCode } from '../log.ts';
/** Active-folder file surface. This module owns note list/create/read/write
 * and reveal, then composes mutation, ordering, and asset subroutes. */
import express from 'express';
import {
  createTextExclusiveAsync,
  fileVersionAsync,
  fileStatVersionAsync,
  pathExistsAsync,
  resolveExistingAsync,
} from '../active-file-operations.ts';
import { getCurrentFolderBasename, resolveSafeAsync, sanitizeFilename } from '../file-paths.ts';
import { listFilesAndFoldersAsync } from '../file-listing.ts';
import { detectEditableTextFormat, detectViewerFormat, isDelimitedTextFile, isNoteName } from '../format.ts';
import { getWorkspacePreferences } from '../app-config.ts';
import {
  exactRegisteredFolderRootAsync,
  getCurrentFolder,
  getCurrentFolderLabel,
  runWithFolderRoot,
} from '../folder.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { guardExplicitFolder, sendError, revealInOsFileManager } from '../http.ts';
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
  workspaceFilesSchema,
  workspaceRevealRequestSchema,
} from '../../shared/protocols/http/files.ts';

export interface FileRouteAdapters {
  revealInFileManager(absolutePath: string): void;
}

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
    if (!(await guardExplicitFolder(req, res))) return;
    const current = getCurrentFolder();
    if (!current) {
      res.status(409).json({
        code: 'FOLDER_CHANGED',
        error: 'the document folder is no longer active in this window',
      });
      return;
    }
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
        let listing;
        try {
          listing = await listFilesAndFoldersAsync({ showHidden, signal: controller.signal });
        } catch (err: unknown) {
          if (controller.signal.aborted || res.destroyed) return;
          throw err;
        }
        if (controller.signal.aborted || res.destroyed) return;
        res.json(workspaceFilesSchema.parse({
          folder: getCurrentFolderLabel() ?? getCurrentFolderBasename(),
          files: listing.files,
          folders: listing.folders,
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
    if (!(await guardExplicitFolder(req, res))) return;
    const parsed = interactiveNoteCreateRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid interactive note request.' });
    try {
      res.json(await createInteractiveNote(parsed.data));
    } catch (error) {
      sendError(res, error);
    }
  });

  // Body: { name?, content?, dir? }.
  //  - `name` omitted → auto-pick first free `untitled-N.md` (race-safe via O_EXCL).
  //  - `dir`  optional → place the file inside that folder-relative folder
  //    (must already exist; create with POST /api/folders first).
  // New Note is intentionally Markdown even though existing JSON and TXT
  // sources have their own editing surfaces (HTML remains preview-only here).
  app.post('/api/files', async (req, res) => {
    if (!(await guardExplicitFolder(req, res))) return;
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
          return res.status(409).json({ error: 'file exists' });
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

  // Renderer liveness checks use JSON rather than fetch HEAD: Electron's
  // network observer reports successful HEAD requests as ERR_ABORTED, which
  // makes routine cross-window tab retention indistinguishable from a real
  // request failure in release E2E diagnostics.
  app.get('/api/file-stat/*', (req, res) => {
    const name = (req.params as any)[0] as string;
    void runWithExplicitReadFolder(req, res, async () => {
      try {
        const status = await fileHeadStatusAsync(name);
        if (status !== 204) return res.status(status).json({ error: status === 404 ? 'not found' : 'unsupported format' });
        res.json({ version: (await fileStatVersionAsync(name)) ?? undefined });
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
        res.json(await readGenericFilePreview(name, controller.signal));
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
    const page = delimitedTableRequestSchema.safeParse({ count: req.query.count, start: req.query.start });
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
        const table = await readDelimitedTable(target, name, page.data.start, page.data.count, controller.signal);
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
        const format = detectEditableTextFormat(name);
        if (!format) return res.status(415).json({ error: 'unsupported format' });
        let snapshot;
        try {
          snapshot = await readTextSnapshotAsync(name, 'read_only_source');
        } catch (err: unknown) {
          const failure = err as { code?: unknown; sourceVersion?: unknown };
          if (failure?.code !== 'UNSUPPORTED_ENCODING' || typeof failure.sourceVersion !== 'string'
              || (format !== 'txt' && format !== 'csv')) throw err;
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
