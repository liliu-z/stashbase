/**
 * Gallery module catalog loader and URL allowlist.
 *
 * Production fetches the published `modules.json` from `assets.stashbase.ai`
 * (short-cached once validated as a whole). Local development and contributor
 * testing can point at a local `modules/` directory via
 * `STASHBASE_LOCAL_MODULES_DIR` (automatically active under `pnpm dev` when
 * `STASHBASE_GALLERY_INDEX_URL` is unset).
 */
import fs from 'node:fs';
import path from 'node:path';
import { errorMessage, logger } from './log.ts';
import {
  ALLOWED_MODULE_COVER_EXTENSIONS,
  compareModuleOrder,
  MODULE_ID_RE,
  moduleManifestSchema,
} from '../shared/module-manifest.ts';
import {
  galleryIndexSchema,
  galleryModuleSchema,
  type GalleryIndexWire,
  type GalleryModuleWire,
} from '../shared/protocols/http/gallery.ts';

const log = logger('gallery-catalog');

/** The gallery's own CDN: an R2 bucket behind Cloudflare on our domain,
 *  published by the repository's `modules-publish.yml` workflow. Published as
 *  `modules.json` so older app builds reading `gallery.json` remain unaffected. */
const GALLERY_CDN_ORIGIN = 'https://assets.stashbase.ai';
const GALLERY_INDEX_UPSTREAM = `${GALLERY_CDN_ORIGIN}/modules.json`;
const GALLERY_SOURCE_BASE = 'https://github.com/liliu-z/stashbase/tree/main/modules';
const INDEX_TTL_MS = 2 * 60_000;

let cachedIndex: { at: number; source: string; body: GalleryIndexWire } | null = null;

export function resetGalleryCatalogCacheForTests(): void {
  cachedIndex = null;
}

export function resolveLocalModulesDir(): string | null {
  const explicit = process.env.STASHBASE_LOCAL_MODULES_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  if (process.env.STASHBASE_DEV_VITE === '1' && !process.env.STASHBASE_GALLERY_INDEX_URL) {
    const repoModules = path.resolve(process.cwd(), 'modules');
    if (fs.existsSync(repoModules)) return repoModules;
  }
  return null;
}

function findCoverFile(moduleDir: string): string | null {
  const entries = fs.readdirSync(moduleDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/^cover\.[^/]+$/i.test(entry.name)) continue;
    if (ALLOWED_MODULE_COVER_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      return entry.name;
    }
  }
  return null;
}

export function resolveLocalModuleCover(moduleId: string): string | null {
  if (!MODULE_ID_RE.test(moduleId)) return null;
  const localRoot = resolveLocalModulesDir();
  if (!localRoot) return null;
  const moduleDir = path.join(localRoot, moduleId);
  if (!fs.existsSync(moduleDir)) return null;
  const cover = findCoverFile(moduleDir);
  return cover ? path.join(moduleDir, cover) : null;
}

function loadLocalModulesIndex(localRoot: string): GalleryIndexWire {
  const discovered: Array<{ order?: number | undefined; wire: GalleryModuleWire }> = [];
  if (!fs.existsSync(localRoot)) return { modules: [] };
  const entries = fs.readdirSync(localRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === '_base') continue;
    const moduleDir = path.join(localRoot, entry.name);
    const manifestPath = path.join(moduleDir, 'module.json');
    if (!fs.existsSync(manifestPath)) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      continue;
    }
    const parsed = moduleManifestSchema.safeParse(raw);
    if (!parsed.success || parsed.data.id !== entry.name) continue;
    if (!fs.existsSync(path.join(moduleDir, 'AGENTS.md'))) continue;
    const cover = findCoverFile(moduleDir);
    discovered.push({
      order: parsed.data.order,
      wire: {
        id: parsed.data.id,
        name: parsed.data.name,
        category: parsed.data.category,
        description: parsed.data.description,
        about: parsed.data.about,
        dir: parsed.data.dir,
        ...(cover ? { screenshot: `/api/gallery/local-cover/${encodeURIComponent(parsed.data.id)}` } : {}),
        ...(parsed.data.author ? { author: parsed.data.author } : {}),
        ...(parsed.data.authorUrl ? { authorUrl: parsed.data.authorUrl } : {}),
        sourceUrl: `${GALLERY_SOURCE_BASE}/${parsed.data.id}`,
      },
    });
  }
  discovered.sort((a, b) =>
    compareModuleOrder({ id: a.wire.id, order: a.order }, { id: b.wire.id, order: b.order }),
  );
  return { modules: discovered.map((item) => item.wire) };
}

export function allowedGalleryCdnUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.origin !== GALLERY_CDN_ORIGIN || url.username || url.password) return null;
    const pathname = decodeURIComponent(url.pathname);
    // Refuse encoded separators/traversal that a CDN might normalize again.
    if (/[\\%]/.test(pathname) || pathname.split('/').some((part) => part === '.' || part === '..')) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Module archive URLs must stay on the gallery CDN (or the explicitly
 *  configured `STASHBASE_GALLERY_INDEX_URL` test/dev origin). */
export function allowedModuleArchiveUrl(raw: string): string | null {
  const cdn = allowedGalleryCdnUrl(raw);
  if (cdn) return cdn;
  const configured = process.env.STASHBASE_GALLERY_INDEX_URL?.trim();
  if (!configured) return null;
  try {
    const allowedOrigin = new URL(configured).origin;
    const url = new URL(raw);
    if (url.origin !== allowedOrigin || url.username || url.password) return null;
    const pathname = decodeURIComponent(url.pathname);
    if (/[\\%]/.test(pathname) || pathname.split('/').some((part) => part === '.' || part === '..')) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Parse a remote `modules.json` payload tolerantly: strip unknown keys and
 *  skip individual incompatible modules so one future/invalid entry never
 *  breaks the rest of the catalog. */
function parseRemoteGalleryIndex(raw: unknown): GalleryIndexWire | null {
  const exact = galleryIndexSchema.safeParse(raw);
  if (exact.success) return exact.data;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as { base?: unknown; modules?: unknown };
  if (!Array.isArray(obj.modules) || obj.modules.length > 500) return null;
  const modules: GalleryModuleWire[] = [];
  let skipped = 0;
  for (const entry of obj.modules) {
    const parsed = galleryModuleSchema.safeParse(entry);
    if (parsed.success) modules.push(parsed.data);
    else skipped += 1;
  }
  if (obj.modules.length > 0 && modules.length === 0) return null;
  const baseChecked = obj.base === undefined
    ? undefined
    : galleryIndexSchema.shape.base.safeParse(obj.base);
  const base = baseChecked && baseChecked.success ? baseChecked.data : undefined;
  if (skipped > 0) {
    log.warn(`Skipped ${skipped} incompatible module(s) from remote gallery index.`);
  }
  return base ? { base, modules } : { modules };
}

export async function loadGalleryIndex(
  options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
): Promise<{ ok: true; index: GalleryIndexWire } | { ok: false; error: string }> {
  const localRoot = resolveLocalModulesDir();
  if (localRoot) {
    return { ok: true, index: loadLocalModulesIndex(localRoot) };
  }

  const configured = process.env.STASHBASE_GALLERY_INDEX_URL?.trim();
  const candidates = configured ? [configured] : [GALLERY_INDEX_UPSTREAM];
  const source = candidates.join('\n');
  if (!options.forceRefresh && cachedIndex?.source === source && Date.now() - cachedIndex.at < INDEX_TTL_MS) {
    return { ok: true, index: cachedIndex.body };
  }

  let lastError = 'gallery index unreachable';
  for (const candidate of candidates) {
    try {
      const timeout = AbortSignal.timeout(6000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const upstream = await fetch(candidate, { signal, redirect: 'error' });
      if (!upstream.ok) {
        lastError = `gallery index upstream ${upstream.status}`;
        continue;
      }
      const index = parseRemoteGalleryIndex(await upstream.json());
      if (!index) {
        lastError = 'gallery index schema is invalid';
        continue;
      }
      cachedIndex = { at: Date.now(), source, body: index };
      return { ok: true, index };
    } catch (err: unknown) {
      lastError = errorMessage(err);
    }
  }
  return { ok: false, error: lastError };
}
