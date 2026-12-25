/**
 * Templates proxy routes.
 *
 * The renderer's CSP permits only the local service for Templates requests;
 * it cannot reach the templates CDN directly. These routes are the sanctioned
 * path: the daemon fetches the published module index and curated covers, and
 * the renderer talks only to localhost. The image route validates the
 * normalized asset origin and path and refuses redirects.
 */
import express from 'express';
import fs from 'node:fs';
import {
  allowedTemplatesCdnUrl,
  loadTemplatesIndex,
  resetTemplatesCatalogCacheForTests,
  resolveLocalModuleCover,
} from '../template-catalog.ts';
import { errorMessage } from '../log.ts';
import { asyncHandler } from '../http.ts';
import { rasterImageType } from '../raster-image.ts';

export function resetTemplatesProxyCacheForTests(): void {
  resetTemplatesCatalogCacheForTests();
}

const MAX_TEMPLATE_IMAGE_BYTES = 20 * 1024 * 1024;
const ALLOWED_TEMPLATE_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

function allowedTemplateImageType(header: string | null): string | null {
  if (!header) return null;
  const mediaType = header.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return ALLOWED_TEMPLATE_IMAGE_TYPES.has(mediaType) ? mediaType : null;
}

async function readBoundedResponse(upstream: Response, limit: number): Promise<Buffer | null> {
  const rawLength = upstream.headers.get('content-length');
  if (rawLength !== null) {
    const parsedLength = Number(rawLength);
    if (Number.isFinite(parsedLength) && parsedLength > limit) {
      await upstream.body?.cancel();
      return null;
    }
  }
  if (!upstream.body) return null;
  const reader = upstream.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export function mount(app: express.Express): void {
  // Cache only a whole, validated publication.
  app.get('/api/templates/index', asyncHandler(async (_req, res) => {
    const result = await loadTemplatesIndex();
    if (result.ok) {
      return res.json(result.index);
    }
    // An error envelope is not a catalog. The renderer keeps its bundled
    // snapshot without producing an HTTP error in every offline session.
    res.json({ error: result.error });
  }));

  // Serves a local module cover during local development (`STASHBASE_LOCAL_MODULES_DIR` / `pnpm dev`).
  app.get('/api/templates/local-cover/:id', async (req, res) => {
    const coverPath = resolveLocalModuleCover(req.params.id ?? '');
    if (!coverPath) {
      return res.status(404).json({ error: 'local module cover not found' });
    }
    try {
      const body = await fs.promises.readFile(coverPath);
      const mediaType = rasterImageType(body);
      if (!mediaType || !ALLOWED_TEMPLATE_IMAGE_TYPES.has(mediaType)) {
        return res.status(415).json({ error: 'unsupported local cover image' });
      }
      res.setHeader('Content-Type', mediaType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(body);
    } catch (err: unknown) {
      res.status(404).json({ error: errorMessage(err) });
    }
  });

  // One cover, passed through. The CDN and the browser cache do the heavy
  // lifting; this route only carries bytes across the CSP line.
  app.get('/api/templates/image', async (req, res) => {
    const src = allowedTemplatesCdnUrl(typeof req.query.src === 'string' ? req.query.src : '');
    if (!src) {
      return res.status(400).json({ error: 'src is not a template asset' });
    }
    try {
      const upstream = await fetch(src, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
      if (!upstream.ok) {
        await upstream.body?.cancel();
        return res.status(502).json({ error: `template image upstream ${upstream.status}` });
      }
      const mediaType = allowedTemplateImageType(upstream.headers.get('content-type'));
      if (!mediaType) {
        await upstream.body?.cancel();
        return res.status(502).json({ error: 'template image upstream returned an unsupported media type' });
      }
      const body = await readBoundedResponse(upstream, MAX_TEMPLATE_IMAGE_BYTES);
      if (!body) {
        return res.status(502).json({ error: 'template image upstream exceeded size limit' });
      }
      if (rasterImageType(body) !== mediaType) {
        return res.status(502).json({ error: 'template image bytes do not match the media type' });
      }
      res.setHeader('Content-Type', mediaType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.end(body);
    } catch (err: unknown) {
      res.status(502).json({ error: errorMessage(err) });
    }
  });
}
