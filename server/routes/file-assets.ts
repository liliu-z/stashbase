import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { folderRoot } from '../file-paths.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { isHeicImagePath, viewerFormatOfPath } from '../../shared/file-formats.ts';
import { analyzeHtml } from '../html.ts';
import { injectHtmlDataClient } from '../html-data.ts';
import { fileStatVersionAsync, readFileBytesBoundedAsync, resolveAssetAsync } from '../active-file-operations.ts';
import { exactRegisteredFolderRootAsync, runWithFolderRoot } from '../folder.ts';
import { isPptxFile } from '../format.ts';
import { decodeHeicPreviewAsync } from '../heic-preview.ts';
import { sendError } from '../http.ts';
import { readPptxMediaAsync } from '../pptx-preview.ts';
import { decodeReadableTextBytes } from '../text-decoding.ts';


/** Content types for files the asset routes serve, by lowercase extension. */
export const ASSET_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.json': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.aac': 'audio/aac',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
};

function allowedAssetPath(relative: string): boolean {
  const parts = relative.split(/[\\/]/u);
  return !path.isAbsolute(relative) && parts.every((part, index) =>
    !part.startsWith('.') || (part === '.images' && index < parts.length - 1));
}

async function projectAsset(relative: string): Promise<{ root: string; absolute: string; landing: string } | null> {
  if (!allowedAssetPath(relative)) return null;
  const file = await resolveAssetAsync(relative);
  if (!file) return null;
  let root: string;
  let absolute: string;
  try {
    [root, absolute] = await Promise.all([
      fs.promises.realpath(folderRoot()),
      fs.promises.realpath(file),
    ]);
  } catch {
    return null;
  }
  const landing = await filesystemPath.relativeAsync(root, absolute);
  if (
    !landing
    || !allowedAssetPath(landing)
    || path.extname(relative).toLowerCase() !== path.extname(landing).toLowerCase()
  ) {
    return null;
  }
  return { root, absolute, landing };
}

export function mountFileAssetRoutes(app: express.Express): void {
  // Embedded raster images inside `.pptx` decks are extracted one entry at a
  // time on demand, validated by magic bytes, and served under `/asset/` so
  // production image CSP admits them without widening policy.
  app.get('/asset/__pptx-media/*', async (req, res) => {
    const entry = typeof req.query.entry === 'string' ? req.query.entry : '';
    if (!entry) return res.status(400).end();
    const scope = await parseAssetScope((req.params as any)[0] as string);
    if (!scope) return res.status(404).end();
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', cancel);
    try {
      await withAssetScope(scope, async () => {
        if (!isPptxFile(scope.rel)) return res.status(404).end();
        const asset = await projectAsset(scope.rel);
        if (!asset) return res.status(404).end();
        const abs = asset.absolute;
        const version = await fileStatVersionAsync(scope.rel);
        if (!version) return res.status(404).end();
        const media = await readPptxMediaAsync(abs, entry, controller.signal);
        if (!media) return res.status(404).end();
        res.setHeader('Content-Type', media.mime);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('ETag', JSON.stringify(`${version}:${entry}`));
        res.setHeader('Cache-Control', 'no-cache');
        res.send(media.bytes);
      });
    } catch (err: unknown) {
      if (controller.signal.aborted || res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      sendError(res, err);
    } finally {
      res.off('close', cancel);
    }
  });

  // HTML responses carry heading ids and the scroll bootstrap. HEIC photos
  // decode on demand into browser-renderable bytes without modifying disk.
  // Other assets use sendFile for Range support and owned stream/error cleanup.
  app.get('/asset/*', async (req, res) => {
    const scope = await parseAssetScope((req.params as any)[0] as string);
    if (!scope) return res.status(404).end();
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', cancel);
    try {
      await withAssetScope(scope, async () => {
        const asset = await projectAsset(scope.rel);
        if (!asset) return res.status(404).end();
        const abs = asset.absolute;
        const ext = path.extname(abs).toLowerCase();
        if (viewerFormatOfPath(abs) === 'html') {
          const { content: raw } = decodeReadableTextBytes(scope.rel, await readFileBytesBoundedAsync(abs));
          const { preparedHtml } = analyzeHtml(raw);
          res.type('text/html').send(injectHtmlDataClient(preparedHtml));
          return;
        }
        const mime = viewerFormatOfPath(abs) === 'docx'
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : ASSET_MIME_TYPES[ext];
        if (!mime && !isHeicImagePath(abs)) return res.status(404).end();
        // Relative subresources keep the same URL across HTML reloads. Use
        // the source's precise identity instead of sendFile's size/mtime
        // validator, which can reuse stale bytes after an external write.
        const version = await fileStatVersionAsync(scope.rel);
        if (!version) return res.status(404).end();
        if (isHeicImagePath(abs)) {
          const preview = await decodeHeicPreviewAsync(abs, { version, signal: controller.signal });
          if (controller.signal.aborted || res.destroyed) return;
          res.setHeader('Content-Type', preview.mime);
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('ETag', JSON.stringify(version));
          res.setHeader('Cache-Control', 'no-cache');
          res.send(preview.bytes);
          return;
        }
        res.type(mime);
        res.setHeader('ETag', JSON.stringify(version));
        res.setHeader('Cache-Control', 'no-cache');
        // sendFile owns stream errors, Range requests and client disconnects.
        await new Promise<void>((resolve, reject) => {
          res.sendFile(
            asset.landing,
            {
              root: asset.root,
              dotfiles: asset.landing.split('/').includes('.images') ? 'allow' : 'ignore',
              etag: false,
              lastModified: false,
              cacheControl: false,
            },
            (error) => error ? reject(error) : resolve(),
          );
        });
      });
    } catch (err: unknown) {
      if (controller.signal.aborted || res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      sendError(res, err);
    } finally {
      res.off('close', cancel);
    }
  });
}

function stripAssetWindowPrefix(rel: string): string {
  if (!rel.startsWith('__window/')) return rel;
  const slash = rel.indexOf('/', '__window/'.length);
  return slash >= 0 ? rel.slice(slash + 1) : '';
}

interface AssetScope {
  rel: string;
  /** Absolute member folder root when the URL carries a `__folder/` token —
   *  a viewer showing a file from a non-active folder. */
  folderRoot?: string;
}

/** Strip `__window/<id>/` (identity already consumed in `withWindowContext`)
 *  and an optional `__folder/<double-encoded-abs>/` scope token. The folder
 *  rides the PATH — not a query param — because iframe `<base href>` and
 *  relative sub-asset URLs only inherit path segments. The token is
 *  double-encoded by the renderer: Express decodes the wildcard once, so
 *  the surviving segment stays slash-free until we decode it here.
 *  Returns null for a malformed or non-member folder token. */
async function parseAssetScope(raw: string): Promise<AssetScope | null> {
  const rel = stripAssetWindowPrefix(raw);
  if (!rel.startsWith('__folder/')) return { rel };
  const slash = rel.indexOf('/', '__folder/'.length);
  if (slash < 0) return null;
  let folderRef: string;
  try {
    folderRef = decodeURIComponent(rel.slice('__folder/'.length, slash));
  } catch {
    return null;
  }
  let folderRoot: string | null;
  try { folderRoot = await exactRegisteredFolderRootAsync(folderRef); }
  catch { return null; }
  if (!folderRoot) return null;
  return { rel: rel.slice(slash + 1), folderRoot };
}

async function withAssetScope<T>(scope: AssetScope, fn: () => T | Promise<T>): Promise<T> {
  return scope.folderRoot ? runWithFolderRoot(scope.folderRoot, fn) : fn();
}
