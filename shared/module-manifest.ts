/**
 * Shared contract for pluggable StashBase project modules (`modules/<id>/module.json`).
 *
 * A module is a self-contained folder laid out directly at a project's root
 * alongside the shared starter context (`context/`, `workflows/`).
 * Its manifest is consumed by CI validation/packaging and by the server's
 * project assembler; neither `module.json` nor `cover.*` is written into the
 * user's created project folder.
 */
import { shortcutDraftSchema, SHORTCUT_LIMITS } from './protocols/http/prompt-shortcuts';
import { z } from 'zod';
import { validateFolderName } from './folder-name';

/** Root-level names owned by the shared starter shell or StashBase runtime.
 *  Checked case-insensitively so modules stay portable across macOS/Windows. */
const RESERVED_ROOT_ENTRIES = new Set([
  'agents.md',
  'claude.md',
  'context',
  'context.md',
  'index.html',
  'readme.md',
  'workflows',
]);

export const MODULE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const MODULE_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Where a template surfaces in the app:
 *  - `'shelf'` (default): in the Templates shelf (Welcome and in-project sidebar).
 *  - `'welcome-card'`: featured directly in the Welcome screen's Start a project
 *    card for one-click single-template project creation, omitted from the shelf. */
export const MODULE_PLACEMENTS = ['shelf', 'welcome-card'] as const;
export type ModulePlacement = (typeof MODULE_PLACEMENTS)[number];

/** Runtime wire/manifest placement parser: recognizes known placements and
 *  degrades unrecognized future placement values to `undefined` (`shelf`) so
 *  older desktop builds never drop or fail new templates. */
export const tolerantModulePlacementSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .transform((value): ModulePlacement | undefined =>
    (MODULE_PLACEMENTS as readonly string[]).includes(value)
      ? (value as ModulePlacement)
      : undefined,
  );

/** Built-in icon keys supported by onboarding focus chips. */
export const MODULE_ONBOARDING_ICONS = [
  'megaphone',
  'sparkles',
  'briefcase',
  'file-text',
  'search',
  'pen-line',
  'book-open',
  'code',
  'bar-chart',
  'users',
  'calendar',
  'folder',
  'lightbulb',
  'mail',
  'globe',
  'layers',
] as const;
type ModuleOnboardingIcon = (typeof MODULE_ONBOARDING_ICONS)[number];

/** Runtime icon parser: degrades unrecognized future icon keys to `undefined`
 *  so older desktop builds fall back cleanly to a default icon. */
const tolerantModuleOnboardingIconSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .transform((value): ModuleOnboardingIcon | undefined =>
    (MODULE_ONBOARDING_ICONS as readonly string[]).includes(value)
      ? (value as ModuleOnboardingIcon)
      : undefined,
  );

/** Allowed extensions inside `modules/<id>/` (plus `cover.*` raster covers). */
export const ALLOWED_MODULE_TEXT_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.html',
  '.css',
  '.js',
  '.json',
  '.svg',
  '.csv',
  '.tsv',
  '.yaml',
  '.yml',
]);

export const ALLOWED_MODULE_COVER_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
]);

export const ALLOWED_MODULE_AUDIO_EXTENSIONS = new Set([
  '.mp3',
  '.m4a',
  '.ogg',
]);

export const MAX_MODULE_COVER_BYTES = 512 * 1024;
export const MAX_MODULE_AUDIO_BYTES = 512 * 1024;
export const MAX_MODULE_TOTAL_BYTES = 1024 * 1024;
export const MAX_MODULE_FILES = 200;

export function isPublicHttpsUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port;
  } catch {
    return false;
  }
}

export function isSafeModuleRelativePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('\\')) return false;
  if (trimmed.includes('\\') || trimmed.includes('\0')) return false;
  const segments = trimmed.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
    return false;
  }
  return true;
}

export function isSafeModuleDashboardPath(value: string): boolean {
  const trimmed = value.trim();
  if (!isSafeModuleRelativePath(trimmed)) return false;
  if (/[\s[\]()<>]/u.test(trimmed)) return false;
  return /\.html?$/iu.test(trimmed);
}

export function moduleDirIssue(dir: string): string | null {
  const trimmed = dir.trim();
  if (!MODULE_ID_RE.test(trimmed)) {
    return 'Module folder name must use lowercase letters, numbers, and hyphens.';
  }
  const folderIssue = validateFolderName(trimmed);
  if (folderIssue) return folderIssue;
  if (RESERVED_ROOT_ENTRIES.has(trimmed.toLowerCase())) {
    return `"${trimmed}" is reserved for the shared project structure.`;
  }
  return null;
}

const line = (max: number) => z.string().trim().min(1).max(max);

const safeRelPath = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine(isSafeModuleRelativePath, {
    message: 'Must be a relative path inside the module without hidden segments or traversal.',
  });

const safeDashboardPath = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine(isSafeModuleDashboardPath, {
    message: 'Dashboard must be a safe relative HTML path inside the module.',
  });

const manifestShortcutSchema = shortcutDraftSchema.strip();

const moduleScheduleSchema = z
  .object({
    id: z.string().trim().regex(MODULE_ID_RE, 'Schedule id must be lowercase alphanumeric with hyphens.'),
    name: line(120),
    time: z.string().trim().regex(MODULE_TIME_RE, 'Schedule time must use 24-hour HH:MM format.'),
    prompt: line(2_000),
    files: z.array(safeRelPath).max(20).optional(),
  })
  .strip();

const focusIdSchema = z
  .string()
  .trim()
  .regex(MODULE_ID_RE, 'Focus option id must be lowercase alphanumeric with hyphens.');

export const onboardingFocusOptionSchema = z
  .object({
    id: focusIdSchema,
    label: line(80),
    icon: tolerantModuleOnboardingIconSchema.optional(),
  })
  .strip();

export type OnboardingFocusOptionManifest = z.infer<typeof onboardingFocusOptionSchema>;

export const catalogOnboardingSchema = z
  .object({
    focusOptions: z.array(onboardingFocusOptionSchema).max(20),
  })
  .strip();

export type CatalogOnboardingManifest = z.infer<typeof catalogOnboardingSchema>;

export const moduleOnboardingSchema = z
  .object({
    primary: z.array(focusIdSchema).max(20).optional(),
    secondary: z.array(focusIdSchema).max(20).optional(),
    keywords: z.array(line(40)).max(30).optional(),
  })
  .strip();

export type ModuleOnboardingManifest = z.infer<typeof moduleOnboardingSchema>;

export const moduleManifestSchema = z
  .object({
    id: z.string().trim().regex(MODULE_ID_RE, 'Module id must be lowercase alphanumeric with hyphens.'),
    name: line(120),
    category: line(60),
    description: line(400),
    /** Plain text; blank lines separate paragraphs and numbered steps. */
    about: line(8_000),
    /** Folder name created directly at the project root. */
    dir: z.string().trim().superRefine((value, ctx) => {
      const issue = moduleDirIssue(value);
      if (issue) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: issue });
      }
    }),
    /** Optional display name for community contributor attribution (omit for official modules). */
    author: line(80).optional(),
    /** Optional public HTTPS link to the contributor's profile or website. */
    authorUrl: line(2_048)
      .refine(isPublicHttpsUrl, { message: 'Author URL must be a public HTTPS URL.' })
      .optional(),
    /** Optional display order on the Templates shelf (lower numbers appear first). */
    order: z.number().int().min(0).max(10_000).optional(),
    /** Optional placement override (`welcome-card` features the template in Start a project instead of the Templates shelf). */
    placement: tolerantModulePlacementSchema.optional(),
    /** Optional HTML dashboard relative to the module folder (e.g. `index.html`). */
    dashboard: safeDashboardPath.optional(),
    /** Optional module setup workflow relative to the module folder (e.g. `workflows/setup.md`). */
    setup: safeRelPath.optional(),
    /** Optional onboarding recommendation metadata (matching focus option IDs and note keywords). */
    onboarding: moduleOnboardingSchema.optional(),
    /** Omit to derive shortcuts from quickPrompts. An empty array opts out. */
    shortcuts: z.array(manifestShortcutSchema).max(SHORTCUT_LIMITS.shortcuts).optional(),
    /** Short example prompts shown on the Project Guide card. */
    quickPrompts: z.array(line(160)).max(4).optional(),
    /** Optional scheduled tasks merged into root `.schedules.json` (always switched off). */
    schedules: z.array(moduleScheduleSchema).max(10).optional(),
  })
  .strip();

export type ModuleManifest = z.infer<typeof moduleManifestSchema>;

export const baseTemplateManifestSchema = z
  .object({
    /** Optional empty directories created inside every new project. */
    emptyDirs: z.array(safeRelPath).max(20).optional(),
    /** Shared workspace shortcuts seeded into every new project before module shortcuts. */
    shortcuts: z.array(manifestShortcutSchema).max(SHORTCUT_LIMITS.shortcuts).optional(),
  })
  .strip();

export type BaseTemplateManifest = z.infer<typeof baseTemplateManifestSchema>;

export function compareModuleOrder(
  a: { readonly id: string; readonly order?: number | undefined },
  b: { readonly id: string; readonly order?: number | undefined },
): number {
  const rankA = a.order ?? Number.MAX_SAFE_INTEGER;
  const rankB = b.order ?? Number.MAX_SAFE_INTEGER;
  return rankA - rankB || a.id.localeCompare(b.id);
}

/** Files inside a module source folder that belong to packaging/Templates only
 *  and must never be copied into the user's created project folder. */
export function isPackagingOnlyModuleFile(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalized === 'module.json' || normalized === 'base.json') return true;
  if (/^cover\.(png|jpe?g|webp)$/i.test(normalized)) return true;
  return false;
}
