/**
 * Template module catalog loader and URL allowlist.
 *
 * Production fetches the published `modules.json` from `assets.stashbase.ai`
 * (short-cached once validated as a whole). Local development and contributor
 * testing can point at a local `modules/` directory via
 * `STASHBASE_LOCAL_MODULES_DIR` (automatically active under `pnpm dev` when
 * `STASHBASE_TEMPLATES_INDEX_URL` is unset).
 */
import fs from 'node:fs';
import path from 'node:path';
import { errorMessage, logger } from './log.ts';
import {
  ALLOWED_MODULE_COVER_EXTENSIONS,
  catalogOnboardingSchema,
  compareModuleOrder,
  MODULE_ID_RE,
  moduleManifestSchema,
  onboardingFocusOptionSchema,
  type CatalogOnboardingManifest,
  type OnboardingFocusOptionManifest,
} from '../shared/module-manifest.ts';
import {
  templateIndexSchema,
  templateModuleSchema,
  type TemplateIndexWire,
  type TemplateModuleWire,
} from '../shared/protocols/http/templates.ts';

const log = logger('template-catalog');

/** The templates CDN: an R2 bucket behind Cloudflare on our domain,
 *  published by the repository's `modules-publish.yml` workflow. Published as
 *  `modules.json` so older app builds reading legacy `gallery.json` remain unaffected. */
const TEMPLATES_CDN_ORIGIN = 'https://assets.stashbase.ai';
const TEMPLATES_INDEX_UPSTREAM = `${TEMPLATES_CDN_ORIGIN}/modules.json`;
const TEMPLATES_SOURCE_BASE = 'https://github.com/liliu-z/stashbase/tree/main/modules';
const INDEX_TTL_MS = 2 * 60_000;

let cachedIndex: { at: number; source: string; body: TemplateIndexWire } | null = null;

export function resetTemplatesCatalogCacheForTests(): void {
  cachedIndex = null;
}

export function resolveLocalModulesDir(): string | null {
  const explicit = process.env.STASHBASE_LOCAL_MODULES_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  if (process.env.STASHBASE_DEV_VITE === '1' && !process.env.STASHBASE_TEMPLATES_INDEX_URL) {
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

function loadLocalCatalogOnboarding(localRoot: string): CatalogOnboardingManifest | undefined {
  const onboardingPath = path.join(localRoot, 'onboarding.json');
  if (!fs.existsSync(onboardingPath)) return undefined;
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(onboardingPath, 'utf8'));
    const parsed = catalogOnboardingSchema.safeParse(raw);
    return parsed.success && parsed.data.focusOptions.length > 0 ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function loadLocalModulesIndex(localRoot: string): TemplateIndexWire {
  const discovered: Array<{ order?: number | undefined; wire: TemplateModuleWire }> = [];
  if (!fs.existsSync(localRoot)) return { modules: [] };
  const onboarding = loadLocalCatalogOnboarding(localRoot);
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
        ...(cover ? { screenshot: `/api/templates/local-cover/${encodeURIComponent(parsed.data.id)}` } : {}),
        ...(parsed.data.author ? { author: parsed.data.author } : {}),
        ...(parsed.data.authorUrl ? { authorUrl: parsed.data.authorUrl } : {}),
        ...(parsed.data.placement ? { placement: parsed.data.placement } : {}),
        ...(parsed.data.dashboard ? { dashboard: parsed.data.dashboard } : {}),
        sourceUrl: `${TEMPLATES_SOURCE_BASE}/${parsed.data.id}`,
        ...(parsed.data.onboarding ? { onboarding: parsed.data.onboarding } : {}),
      },
    });
  }
  discovered.sort((a, b) =>
    compareModuleOrder({ id: a.wire.id, order: a.order }, { id: b.wire.id, order: b.order }),
  );
  return {
    ...(onboarding ? { onboarding } : {}),
    modules: discovered.map((item) => item.wire),
  };
}

export function allowedTemplatesCdnUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.origin !== TEMPLATES_CDN_ORIGIN || url.username || url.password) return null;
    const pathname = decodeURIComponent(url.pathname);
    // Refuse encoded separators/traversal that a CDN might normalize again.
    if (/[\\%]/.test(pathname) || pathname.split('/').some((part) => part === '.' || part === '..')) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Module archive URLs must stay on the templates CDN (or the explicitly
 *  configured `STASHBASE_TEMPLATES_INDEX_URL` test/dev origin). */
export function allowedModuleArchiveUrl(raw: string): string | null {
  const cdn = allowedTemplatesCdnUrl(raw);
  if (cdn) return cdn;
  const configured = process.env.STASHBASE_TEMPLATES_INDEX_URL?.trim();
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

function parseTolerantOnboarding(raw: unknown): CatalogOnboardingManifest | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const exact = catalogOnboardingSchema.safeParse(raw);
  if (exact.success) return exact.data.focusOptions.length > 0 ? exact.data : undefined;
  const rawOptions = (raw as { focusOptions?: unknown }).focusOptions;
  if (!Array.isArray(rawOptions)) return undefined;
  const focusOptions: OnboardingFocusOptionManifest[] = [];
  for (const option of rawOptions.slice(0, 20)) {
    const parsed = onboardingFocusOptionSchema.safeParse(option);
    if (parsed.success) focusOptions.push(parsed.data);
  }
  return focusOptions.length > 0 ? { focusOptions } : undefined;
}

/** Parse a remote `modules.json` payload tolerantly: strip unknown keys and
 *  skip individual incompatible modules so one future/invalid entry never
 *  breaks the rest of the catalog. */
function parseRemoteTemplatesIndex(raw: unknown): TemplateIndexWire | null {
  const exact = templateIndexSchema.safeParse(raw);
  if (exact.success) return exact.data;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as { base?: unknown; onboarding?: unknown; modules?: unknown };
  if (!Array.isArray(obj.modules) || obj.modules.length > 500) return null;
  const modules: TemplateModuleWire[] = [];
  let skipped = 0;
  for (const entry of obj.modules) {
    const parsed = templateModuleSchema.safeParse(entry);
    if (parsed.success) modules.push(parsed.data);
    else skipped += 1;
  }
  if (obj.modules.length > 0 && modules.length === 0) return null;
  const baseChecked = obj.base === undefined
    ? undefined
    : templateIndexSchema.shape.base.safeParse(obj.base);
  const base = baseChecked && baseChecked.success ? baseChecked.data : undefined;
  const onboarding = parseTolerantOnboarding(obj.onboarding);
  if (skipped > 0) {
    log.warn(`Skipped ${skipped} incompatible module(s) from remote templates index.`);
  }
  return {
    ...(base ? { base } : {}),
    ...(onboarding ? { onboarding } : {}),
    modules,
  };
}

export async function loadTemplatesIndex(
  options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
): Promise<{ ok: true; index: TemplateIndexWire } | { ok: false; error: string }> {
  const localRoot = resolveLocalModulesDir();
  if (localRoot) {
    return { ok: true, index: loadLocalModulesIndex(localRoot) };
  }

  const configured = process.env.STASHBASE_TEMPLATES_INDEX_URL?.trim();
  const candidates = configured ? [configured] : [TEMPLATES_INDEX_UPSTREAM];
  const source = candidates.join('\n');
  if (!options.forceRefresh && cachedIndex?.source === source && Date.now() - cachedIndex.at < INDEX_TTL_MS) {
    return { ok: true, index: cachedIndex.body };
  }

  let lastError = 'templates index unreachable';
  for (const candidate of candidates) {
    try {
      const timeout = AbortSignal.timeout(6000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const upstream = await fetch(candidate, { signal, redirect: 'error' });
      if (!upstream.ok) {
        lastError = `templates index upstream ${upstream.status}`;
        continue;
      }
      const index = parseRemoteTemplatesIndex(await upstream.json());
      if (!index) {
        lastError = 'templates index schema is invalid';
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
