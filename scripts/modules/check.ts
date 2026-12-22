/**
 * Validates the optional shared starter shell (`modules/_base/`) and every
 * pluggable module under `modules/<id>/`.
 *
 * Enforces manifest schemas, unique IDs and root folder names, reserved-name
 * protection, `AGENTS.md` presence, allowed text/cover file types, size limits,
 * and absence of hidden files or symlinks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ALLOWED_MODULE_AUDIO_EXTENSIONS,
  ALLOWED_MODULE_COVER_EXTENSIONS,
  ALLOWED_MODULE_TEXT_EXTENSIONS,
  baseTemplateManifestSchema,
  catalogOnboardingSchema,
  compareModuleOrder,
  MAX_MODULE_AUDIO_BYTES,
  MAX_MODULE_COVER_BYTES,
  MAX_MODULE_FILES,
  MAX_MODULE_TOTAL_BYTES,
  MODULE_ONBOARDING_ICONS,
  MODULE_PLACEMENTS,
  moduleManifestSchema,
  type BaseTemplateManifest,
  type CatalogOnboardingManifest,
  type ModuleManifest,
} from '../../shared/module-manifest.ts';

export const BASE_TEMPLATE_DIR_NAME = '_base';
const ONBOARDING_CATALOG_FILE = 'onboarding.json';

export interface ValidatedBaseTemplate {
  readonly directory: string;
  readonly manifest: BaseTemplateManifest;
  readonly files: readonly string[];
  readonly totalBytes: number;
}

export interface ValidatedModule {
  readonly id: string;
  readonly directory: string;
  readonly manifest: ModuleManifest;
  readonly coverFile: string | null;
  readonly files: readonly string[];
  readonly totalBytes: number;
}

export interface CheckModulesResult {
  readonly base: ValidatedBaseTemplate | null;
  readonly onboarding: CatalogOnboardingManifest | null;
  readonly modules: readonly ValidatedModule[];
  readonly errors: readonly string[];
}

function collectFiles(
  root: string,
  rel = '',
  files: { rel: string; size: number }[] = [],
  errors: string[] = [],
): void {
  const current = rel ? path.join(root, rel) : root;
  const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
    const entryAbs = path.join(current, entry.name);
    if (entry.name.startsWith('.')) {
      errors.push(`${entryRel}: hidden files and folders are not allowed inside modules.`);
      continue;
    }
    const stat = fs.lstatSync(entryAbs);
    if (stat.isSymbolicLink()) {
      errors.push(`${entryRel}: symbolic links are not allowed inside modules.`);
      continue;
    }
    if (stat.isDirectory()) {
      collectFiles(root, entryRel, files, errors);
      continue;
    }
    if (!stat.isFile()) {
      errors.push(`${entryRel}: unsupported filesystem entry.`);
      continue;
    }
    files.push({ rel: entryRel, size: stat.size });
  }
}

function checkBaseTemplate(baseDir: string, errors: string[]): ValidatedBaseTemplate | null {
  const manifestPath = path.join(baseDir, 'base.json');
  let manifest: BaseTemplateManifest = {};
  if (fs.existsSync(manifestPath)) {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      errors.push(`modules/_base/base.json: invalid JSON (${err instanceof Error ? err.message : String(err)}).`);
      return null;
    }
    const parsed = baseTemplateManifestSchema.safeParse(rawJson);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = issue.path.length ? issue.path.join('.') : '(root)';
        errors.push(`modules/_base/base.json [${key}]: ${issue.message}`);
      }
      return null;
    }
    manifest = parsed.data;
  }

  const files: { rel: string; size: number }[] = [];
  const fileErrors: string[] = [];
  collectFiles(baseDir, '', files, fileErrors);
  for (const err of fileErrors) errors.push(`modules/_base/${err}`);

  if (files.length > MAX_MODULE_FILES) {
    errors.push(`modules/_base: has ${files.length} files (limit is ${MAX_MODULE_FILES}).`);
  }

  let totalBytes = 0;
  const relSet = new Set<string>();
  for (const file of files) {
    relSet.add(file.rel);
    totalBytes += file.size;
    const ext = path.extname(file.rel).toLowerCase();
    if (!ALLOWED_MODULE_TEXT_EXTENSIONS.has(ext)) {
      errors.push(`modules/_base/${file.rel}: unsupported file extension "${ext}".`);
    }
  }
  if (totalBytes > MAX_MODULE_TOTAL_BYTES) {
    errors.push(`modules/_base: total size ${totalBytes} bytes exceeds ${MAX_MODULE_TOTAL_BYTES} bytes.`);
  }
  for (const required of ['AGENTS.md', 'CLAUDE.md', 'README.md']) {
    if (!relSet.has(required)) {
      errors.push(`modules/_base: missing required ${required}.`);
    }
  }

  return {
    directory: baseDir,
    manifest,
    files: files.map((f) => f.rel),
    totalBytes,
  };
}

function checkCatalogOnboarding(
  modulesRoot: string,
  errors: string[],
): CatalogOnboardingManifest | null {
  const onboardingPath = path.join(modulesRoot, ONBOARDING_CATALOG_FILE);
  if (!fs.existsSync(onboardingPath)) return null;

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(fs.readFileSync(onboardingPath, 'utf8'));
  } catch (err) {
    errors.push(
      `modules/${ONBOARDING_CATALOG_FILE}: invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
    return null;
  }

  if (
    rawJson &&
    typeof rawJson === 'object' &&
    Array.isArray((rawJson as { focusOptions?: unknown }).focusOptions)
  ) {
    const rawOptions = (rawJson as { focusOptions: unknown[] }).focusOptions;
    for (const [index, option] of rawOptions.entries()) {
      if (
        option &&
        typeof option === 'object' &&
        'icon' in option &&
        (option as Record<string, unknown>).icon !== undefined &&
        !(MODULE_ONBOARDING_ICONS as readonly unknown[]).includes((option as Record<string, unknown>).icon)
      ) {
        errors.push(
          `modules/${ONBOARDING_CATALOG_FILE} [focusOptions.${index}.icon]: must be one of ${MODULE_ONBOARDING_ICONS.join(', ')}.`,
        );
      }
    }
  }

  const parsed = catalogOnboardingSchema.safeParse(rawJson);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = issue.path.length ? issue.path.join('.') : '(root)';
      errors.push(`modules/${ONBOARDING_CATALOG_FILE} [${key}]: ${issue.message}`);
    }
    return null;
  }

  const seenFocusIds = new Set<string>();
  for (const option of parsed.data.focusOptions) {
    if (seenFocusIds.has(option.id)) {
      errors.push(`modules/${ONBOARDING_CATALOG_FILE}: duplicate focus option id "${option.id}".`);
    }
    seenFocusIds.add(option.id);
  }
  if (parsed.data.focusOptions.length === 0) {
    errors.push(`modules/${ONBOARDING_CATALOG_FILE}: focusOptions must contain at least one option.`);
  }

  return parsed.data;
}

export function checkModulesDirectory(modulesRoot: string): CheckModulesResult {
  const errors: string[] = [];
  const validated: ValidatedModule[] = [];
  let base: ValidatedBaseTemplate | null = null;
  if (!fs.existsSync(modulesRoot)) {
    return {
      base: null,
      onboarding: null,
      modules: [],
      errors: [`Modules directory not found: ${modulesRoot}`],
    };
  }

  const onboarding = checkCatalogOnboarding(modulesRoot, errors);
  const validFocusIds = onboarding ? new Set(onboarding.focusOptions.map((option) => option.id)) : null;

  const seenIds = new Set<string>();
  const seenDirs = new Set<string>();
  const entries = fs.readdirSync(modulesRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) {
      errors.push(`modules/${entry.name}: hidden directories are not allowed under modules/.`);
      continue;
    }
    if (entry.name === BASE_TEMPLATE_DIR_NAME) {
      base = checkBaseTemplate(path.join(modulesRoot, entry.name), errors);
      continue;
    }
    const moduleDir = path.join(modulesRoot, entry.name);
    const manifestPath = path.join(moduleDir, 'module.json');
    if (!fs.existsSync(manifestPath)) {
      errors.push(`modules/${entry.name}: missing required module.json.`);
      continue;
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      errors.push(`modules/${entry.name}/module.json: invalid JSON (${err instanceof Error ? err.message : String(err)}).`);
      continue;
    }

    if (
      rawJson &&
      typeof rawJson === 'object' &&
      'placement' in rawJson &&
      (rawJson as Record<string, unknown>).placement !== undefined &&
      !(MODULE_PLACEMENTS as readonly unknown[]).includes((rawJson as Record<string, unknown>).placement)
    ) {
      errors.push(
        `modules/${entry.name}/module.json [placement]: must be one of ${MODULE_PLACEMENTS.join(', ')}.`,
      );
      continue;
    }

    const parsed = moduleManifestSchema.safeParse(rawJson);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = issue.path.length ? issue.path.join('.') : '(root)';
        errors.push(`modules/${entry.name}/module.json [${key}]: ${issue.message}`);
      }
      continue;
    }

    const manifest = parsed.data;
    if (manifest.id !== entry.name) {
      errors.push(`modules/${entry.name}/module.json: id "${manifest.id}" must match folder name "${entry.name}".`);
    }
    if (seenIds.has(manifest.id)) {
      errors.push(`modules/${entry.name}: duplicate module id "${manifest.id}".`);
    }
    seenIds.add(manifest.id);

    const dirKey = manifest.dir.toLowerCase();
    if (seenDirs.has(dirKey)) {
      errors.push(`modules/${entry.name}: duplicate target dir "${manifest.dir}".`);
    }
    seenDirs.add(dirKey);

    const files: { rel: string; size: number }[] = [];
    const fileErrors: string[] = [];
    collectFiles(moduleDir, '', files, fileErrors);
    for (const err of fileErrors) errors.push(`modules/${entry.name}/${err}`);

    if (files.length > MAX_MODULE_FILES) {
      errors.push(`modules/${entry.name}: has ${files.length} files (limit is ${MAX_MODULE_FILES}).`);
    }

    let totalBytes = 0;
    const covers: string[] = [];
    const relSet = new Set<string>();

    for (const file of files) {
      relSet.add(file.rel);
      totalBytes += file.size;
      const ext = path.extname(file.rel).toLowerCase();
      if (/^cover\.[^/]+$/i.test(file.rel)) {
        if (!ALLOWED_MODULE_COVER_EXTENSIONS.has(ext)) {
          errors.push(`modules/${entry.name}/${file.rel}: unsupported cover extension "${ext}".`);
        } else if (file.size > MAX_MODULE_COVER_BYTES) {
          errors.push(`modules/${entry.name}/${file.rel}: cover exceeds ${MAX_MODULE_COVER_BYTES} bytes (${file.size} bytes).`);
        } else {
          covers.push(file.rel);
        }
        continue;
      }
      if (ALLOWED_MODULE_AUDIO_EXTENSIONS.has(ext)) {
        if (file.size > MAX_MODULE_AUDIO_BYTES) {
          errors.push(`modules/${entry.name}/${file.rel}: audio exceeds ${MAX_MODULE_AUDIO_BYTES} bytes (${file.size} bytes).`);
        }
        continue;
      }
      if (!ALLOWED_MODULE_TEXT_EXTENSIONS.has(ext)) {
        errors.push(`modules/${entry.name}/${file.rel}: unsupported file extension "${ext}".`);
      }
    }

    if (covers.length > 1) {
      errors.push(`modules/${entry.name}: at most one cover image is allowed (found ${covers.join(', ')}).`);
    }
    if (totalBytes > MAX_MODULE_TOTAL_BYTES) {
      errors.push(`modules/${entry.name}: total size ${totalBytes} bytes exceeds ${MAX_MODULE_TOTAL_BYTES} bytes.`);
    }
    if (!relSet.has('AGENTS.md')) {
      errors.push(`modules/${entry.name}: missing required AGENTS.md.`);
    }
    if (manifest.dashboard && !relSet.has(manifest.dashboard)) {
      errors.push(`modules/${entry.name}: declared dashboard "${manifest.dashboard}" does not exist.`);
    }
    if (manifest.setup && !relSet.has(manifest.setup)) {
      errors.push(`modules/${entry.name}: declared setup "${manifest.setup}" does not exist.`);
    }
    for (const schedule of manifest.schedules ?? []) {
      for (const relFile of schedule.files ?? []) {
        if (!relSet.has(relFile)) {
          errors.push(`modules/${entry.name}: schedule "${schedule.id}" references missing file "${relFile}".`);
        }
      }
    }
    if (manifest.onboarding) {
      const primaryIds = manifest.onboarding.primary ?? [];
      const secondaryIds = manifest.onboarding.secondary ?? [];
      const primarySet = new Set<string>();
      for (const focusId of primaryIds) {
        if (primarySet.has(focusId)) {
          errors.push(`modules/${entry.name}/module.json: duplicate onboarding.primary focus "${focusId}".`);
        }
        primarySet.add(focusId);
        if (validFocusIds && !validFocusIds.has(focusId)) {
          errors.push(
            `modules/${entry.name}/module.json: onboarding.primary references unknown focus "${focusId}".`,
          );
        }
      }
      const secondarySet = new Set<string>();
      for (const focusId of secondaryIds) {
        if (secondarySet.has(focusId)) {
          errors.push(`modules/${entry.name}/module.json: duplicate onboarding.secondary focus "${focusId}".`);
        }
        secondarySet.add(focusId);
        if (primarySet.has(focusId)) {
          errors.push(
            `modules/${entry.name}/module.json: focus "${focusId}" cannot appear in both onboarding.primary and onboarding.secondary.`,
          );
        }
        if (validFocusIds && !validFocusIds.has(focusId)) {
          errors.push(
            `modules/${entry.name}/module.json: onboarding.secondary references unknown focus "${focusId}".`,
          );
        }
      }
    }

    validated.push({
      id: manifest.id,
      directory: moduleDir,
      manifest,
      coverFile: covers[0] ?? null,
      files: files.map((f) => f.rel),
      totalBytes,
    });
  }

  if (validated.length === 0 && errors.length === 0) {
    errors.push('No modules found under modules/.');
  }

  validated.sort((a, b) => compareModuleOrder(a.manifest, b.manifest));
  return { base, onboarding, modules: validated, errors };
}

function main(): void {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve('modules');
  const result = checkModulesDirectory(root);
  if (result.errors.length > 0) {
    console.error('Module validation failed:');
    for (const err of result.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  const baseLabel = result.base ? ' (+ _base starter)' : '';
  console.log(`Validated ${result.modules.length} module(s)${baseLabel}: ${result.modules.map((m) => m.id).join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
