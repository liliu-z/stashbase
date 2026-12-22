/**
 * Packages validated `modules/_base/` and `modules/<id>/` directories into
 * content-hashed `.tar.gz` archives, hashed cover images, and a `modules.json`
 * index ready for Cloudflare R2 (`assets.stashbase.ai`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as tar from 'tar';
import type {
  CatalogOnboardingManifest,
  ModuleOnboardingManifest,
} from '../../shared/module-manifest.ts';
import { checkModulesDirectory } from './check.ts';

const DEFAULT_CDN_BASE = 'https://assets.stashbase.ai';
const DEFAULT_SOURCE_BASE = 'https://github.com/liliu-z/stashbase/tree/main/modules';

export interface PackModulesOptions {
  readonly modulesRoot: string;
  readonly outDir: string;
  readonly cdnBaseUrl?: string;
  readonly sourceBaseUrl?: string;
}

export interface PackedTemplatesIndex {
  readonly base?: {
    readonly archive: string;
  };
  readonly onboarding?: CatalogOnboardingManifest;
  readonly modules: readonly {
    readonly id: string;
    readonly name: string;
    readonly category: string;
    readonly description: string;
    readonly about: string;
    readonly dir: string;
    readonly archive: string;
    readonly screenshot?: string;
    readonly author?: string;
    readonly authorUrl?: string;
    readonly placement?: 'shelf' | 'welcome-card';
    readonly dashboard?: string;
    readonly sourceUrl?: string;
    readonly onboarding?: ModuleOnboardingManifest;
  }[];
}

function sha256Short(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

async function packTarGz(sourceDir: string, files: readonly string[], archivesDir: string, prefix: string): Promise<string> {
  const tmpArchive = path.join(archivesDir, `${prefix}.tmp.tar.gz`);
  await tar.create(
    {
      cwd: sourceDir,
      file: tmpArchive,
      gzip: true,
      portable: true,
      mtime: new Date(0),
    },
    [...files],
  );
  const archiveBytes = fs.readFileSync(tmpArchive);
  const archiveName = `${prefix}-${sha256Short(archiveBytes)}.tar.gz`;
  fs.renameSync(tmpArchive, path.join(archivesDir, archiveName));
  return archiveName;
}

export async function packModules(options: PackModulesOptions): Promise<PackedTemplatesIndex> {
  const { base, onboarding, modules, errors } = checkModulesDirectory(options.modulesRoot);
  if (errors.length > 0) {
    throw new Error(`Module validation failed:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  }

  const cdnBase = (options.cdnBaseUrl ?? DEFAULT_CDN_BASE).replace(/\/+$/, '');
  const sourceBase = (options.sourceBaseUrl ?? DEFAULT_SOURCE_BASE).replace(/\/+$/, '');
  const outDir = path.resolve(options.outDir);
  const archivesDir = path.join(outDir, 'modules');
  const coversDir = path.join(outDir, 'covers');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(archivesDir, { recursive: true });
  fs.mkdirSync(coversDir, { recursive: true });

  let packedBase: PackedTemplatesIndex['base'];
  if (base) {
    const baseArchiveName = await packTarGz(base.directory, base.files, archivesDir, '_base');
    packedBase = { archive: `${cdnBase}/modules/${baseArchiveName}` };
  }

  const entries: PackedTemplatesIndex['modules'][number][] = [];

  for (const mod of modules) {
    // Archive carries all files except cover.* (module.json stays in the archive
    // so the assembler can validate the manifest, and is excluded on project write).
    const archiveFiles = mod.files.filter((rel) => !/^cover\.[^/]+$/i.test(rel));
    const archiveName = await packTarGz(mod.directory, archiveFiles, archivesDir, mod.id);

    let screenshot: string | undefined;
    if (mod.coverFile) {
      const coverBytes = fs.readFileSync(path.join(mod.directory, mod.coverFile));
      const coverExt = path.extname(mod.coverFile).toLowerCase();
      const coverName = `${mod.id}-${sha256Short(coverBytes)}${coverExt}`;
      fs.writeFileSync(path.join(coversDir, coverName), coverBytes);
      screenshot = `${cdnBase}/covers/${coverName}`;
    }

    entries.push({
      id: mod.manifest.id,
      name: mod.manifest.name,
      category: mod.manifest.category,
      description: mod.manifest.description,
      about: mod.manifest.about,
      dir: mod.manifest.dir,
      archive: `${cdnBase}/modules/${archiveName}`,
      ...(screenshot ? { screenshot } : {}),
      ...(mod.manifest.author ? { author: mod.manifest.author } : {}),
      ...(mod.manifest.authorUrl ? { authorUrl: mod.manifest.authorUrl } : {}),
      ...(mod.manifest.placement ? { placement: mod.manifest.placement } : {}),
      ...(mod.manifest.dashboard ? { dashboard: mod.manifest.dashboard } : {}),
      sourceUrl: `${sourceBase}/${mod.manifest.id}`,
      ...(mod.manifest.onboarding ? { onboarding: mod.manifest.onboarding } : {}),
    });
  }

  const index: PackedTemplatesIndex = {
    ...(packedBase ? { base: packedBase } : {}),
    ...(onboarding ? { onboarding } : {}),
    modules: entries,
  };
  fs.writeFileSync(path.join(outDir, 'modules.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  return index;
}

async function main(): Promise<void> {
  const outDir = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve('dist/modules-cdn');
  const modulesRoot = process.argv[3] ? path.resolve(process.argv[3]) : path.resolve('modules');
  const index = await packModules({
    modulesRoot,
    outDir,
    cdnBaseUrl: process.env.STASHBASE_MODULES_CDN_BASE || DEFAULT_CDN_BASE,
  });
  console.log(`Packed ${index.modules.length} module(s)${index.base ? ' + _base' : ''} into ${outDir}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main();
}
