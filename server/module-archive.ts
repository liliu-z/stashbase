/**
 * Bounded, isolated acquisition of pluggable module packages into a temporary
 * staging directory. Consumes and validates `module.json`, strips packaging-only
 * files (`module.json`, `cover.*`), and rejects path traversal, symlinks, and
 * hidden entries so only clean user-visible files reach the assembled project.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Header, Parser, type ReadEntry } from 'tar';
import {
  baseTemplateManifestSchema,
  isPackagingOnlyModuleFile,
  isSafeModuleRelativePath,
  moduleManifestSchema,
  type BaseTemplateManifest,
  type ModuleManifest,
} from '../shared/module-manifest.ts';
import { windowsFileNameProblem } from './folder-relative-path.ts';
import {
  allowedModuleArchiveUrl,
  loadTemplatesIndex,
  resolveLocalModulesDir,
} from './template-catalog.ts';

const MODULE_ARCHIVE_LIMITS = {
  downloadBytes: 5 * 1024 * 1024,
  expandedBytes: 20 * 1024 * 1024,
  entries: 500,
  idleMs: 20_000,
};

export interface StagedProjectModule {
  readonly manifest: ModuleManifest;
  readonly stagedDir: string;
}

export interface StagedBaseTemplate {
  readonly manifest: BaseTemplateManifest;
  readonly stagedDir: string;
}

const BASE_TEMPLATE_TIMEOUT_MS = 3_000;

export class ModuleAcquisitionError extends Error {
  readonly code: 'UNKNOWN_MODULE' | 'MODULE_DOWNLOAD_FAILED' | 'CREATE_CANCELLED';
  readonly status: number;

  constructor(
    message: string,
    code: 'UNKNOWN_MODULE' | 'MODULE_DOWNLOAD_FAILED' | 'CREATE_CANCELLED',
    status: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ModuleAcquisitionError';
    this.code = code;
    this.status = status;
  }
}

function normalizeTarPath(raw: string): string | null {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned) return '';
  if (!isSafeModuleRelativePath(cleaned)) return null;
  for (const segment of cleaned.split('/')) {
    if (windowsFileNameProblem(segment)) return null;
  }
  return cleaned;
}

function boundedBytes(max: number, onChunk?: () => void): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      onChunk?.();
      bytes += chunk.length;
      callback(
        bytes > max
          ? new ModuleAcquisitionError('Module package exceeds size limit.', 'MODULE_DOWNLOAD_FAILED', 502)
          : null,
        chunk,
      );
    },
  });
}

function tarHeaderGuard(): Transform {
  let prefix = Buffer.alloc(0);
  let checked = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (checked) {
        callback(null, chunk);
        return;
      }
      prefix = Buffer.concat([prefix, chunk]);
      if (prefix.length < 512) {
        callback();
        return;
      }
      if (!new Header(prefix).cksumValid) {
        callback(new ModuleAcquisitionError('Module archive is invalid.', 'MODULE_DOWNLOAD_FAILED', 502));
        return;
      }
      checked = true;
      callback(null, prefix);
      prefix = Buffer.alloc(0);
    },
    flush(callback) {
      callback(
        checked
          ? null
          : new ModuleAcquisitionError('Module archive is invalid.', 'MODULE_DOWNLOAD_FAILED', 502),
      );
    },
  });
}

async function extractModuleArchive(
  body: ReadableStream<Uint8Array>,
  destination: string,
  signal: AbortSignal,
  onProgress: () => void,
): Promise<void> {
  await fs.promises.mkdir(destination, { recursive: true });
  let entryCount = 0;
  let expandedBytes = 0;
  let firstError: Error | null = null;
  const writes: Promise<void>[] = [];
  const extractAbort = new AbortController();

  const fail = (err: Error, entry?: ReadEntry) => {
    firstError ??= err;
    entry?.resume();
    if (!extractAbort.signal.aborted) extractAbort.abort(err);
    parser.abort(err);
  };

  const parser = new Parser({
    strict: true,
    onReadEntry(entry) {
      onProgress();
      if (firstError || signal.aborted) {
        entry.resume();
        return;
      }
      entryCount += 1;
      if (entryCount > MODULE_ARCHIVE_LIMITS.entries) {
        fail(new ModuleAcquisitionError('Module archive contains too many entries.', 'MODULE_DOWNLOAD_FAILED', 502), entry);
        return;
      }
      const rel = normalizeTarPath(entry.path);
      if (rel === null) {
        fail(new ModuleAcquisitionError('Module archive contains an invalid path.', 'MODULE_DOWNLOAD_FAILED', 502), entry);
        return;
      }
      if (!rel) {
        entry.resume();
        return;
      }

      if (entry.type === 'Directory') {
        entry.resume();
        writes.push(
          Promise.resolve()
            .then(async () => {
              if (firstError || signal.aborted) return;
              await fs.promises.mkdir(path.join(destination, rel), { recursive: true });
            })
            .catch((err: unknown) => {
              fail(err instanceof Error ? err : new Error(String(err)));
            }),
        );
        return;
      }
      if (entry.type !== 'File' && entry.type !== 'OldFile') {
        fail(new ModuleAcquisitionError('Module archive contains unsupported file types.', 'MODULE_DOWNLOAD_FAILED', 502), entry);
        return;
      }
      const targetPath = path.join(destination, rel);
      const chunks: Buffer[] = [];
      entry.on('data', (chunk: Buffer) => {
        onProgress();
        expandedBytes += chunk.length;
        if (expandedBytes > MODULE_ARCHIVE_LIMITS.expandedBytes) {
          fail(new ModuleAcquisitionError('Module archive exceeds expanded size limit.', 'MODULE_DOWNLOAD_FAILED', 502), entry);
          return;
        }
        chunks.push(chunk);
      });
      const writeWork = new Promise<void>((resolve, reject) => {
        let startedWrite = false;
        const onAbort = () => {
          if (!startedWrite) resolve();
        };
        if (extractAbort.signal.aborted || signal.aborted) {
          resolve();
          return;
        }
        extractAbort.signal.addEventListener('abort', onAbort, { once: true });
        signal.addEventListener('abort', onAbort, { once: true });
        const cleanup = () => {
          extractAbort.signal.removeEventListener('abort', onAbort);
          signal.removeEventListener('abort', onAbort);
        };
        entry.on('error', (err) => {
          cleanup();
          reject(err);
        });
        entry.on('close', () => {
          cleanup();
          if (!startedWrite) resolve();
        });
        entry.on('end', () => {
          cleanup();
          if (firstError || signal.aborted) {
            resolve();
            return;
          }
          startedWrite = true;
          const buf = Buffer.concat(chunks);
          fs.promises
            .mkdir(path.dirname(targetPath), { recursive: true })
            .then(() => {
              if (firstError || signal.aborted) return;
              return fs.promises.writeFile(targetPath, buf, { flag: 'wx' });
            })
            .then(() => resolve(), reject);
        });
      }).catch((err: unknown) => {
        fail(err instanceof Error ? err : new Error(String(err)), entry);
      });
      writes.push(writeWork);
    },
  });

  const sink = new Writable({
    write(chunk, _encoding, callback) {
      if (signal.aborted) {
        callback(new ModuleAcquisitionError('Project creation was cancelled.', 'CREATE_CANCELLED', 499));
        return;
      }
      parser.write(chunk);
      callback(firstError);
    },
    final(callback) {
      parser.end();
      callback(firstError);
    },
    destroy(error, callback) {
      if (error) fail(error);
      callback(error);
    },
  });

  try {
    await pipeline(
      Readable.fromWeb(body as unknown as import('node:stream/web').ReadableStream),
      boundedBytes(MODULE_ARCHIVE_LIMITS.downloadBytes, onProgress),
      createGunzip(),
      boundedBytes(MODULE_ARCHIVE_LIMITS.expandedBytes, onProgress),
      tarHeaderGuard(),
      sink,
      { signal },
    );
  } catch (err) {
    fail(err instanceof Error ? err : new Error(String(err)));
  } finally {
    await Promise.allSettled(writes);
  }
  if (firstError) throw firstError;
}

async function copyLocalModuleDir(
  sourceDir: string,
  destination: string,
  signal: AbortSignal,
  rel = '',
): Promise<void> {
  if (signal.aborted) {
    throw new ModuleAcquisitionError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
  }
  const current = rel ? path.join(sourceDir, rel) : sourceDir;
  const entries = await fs.promises.readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
    const sourcePath = path.join(current, entry.name);
    const stat = await fs.promises.lstat(sourcePath);
    if (stat.isSymbolicLink()) {
      throw new ModuleAcquisitionError('Module contains an unsupported symbolic link.', 'MODULE_DOWNLOAD_FAILED', 502);
    }
    if (stat.isDirectory()) {
      await fs.promises.mkdir(path.join(destination, entryRel), { recursive: true });
      await copyLocalModuleDir(sourceDir, destination, signal, entryRel);
    } else if (stat.isFile()) {
      if (isPackagingOnlyModuleFile(entryRel)) continue;
      const targetPath = path.join(destination, entryRel);
      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.promises.copyFile(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
    }
  }
}

async function readAndStripManifest(
  stagedDir: string,
  expectedId: string,
): Promise<ModuleManifest> {
  const manifestPath = path.join(stagedDir, 'module.json');
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
  } catch (err) {
    throw new ModuleAcquisitionError('Module package is missing a valid module.json.', 'MODULE_DOWNLOAD_FAILED', 502, { cause: err });
  }
  const parsed = moduleManifestSchema.safeParse(raw);
  if (!parsed.success || parsed.data.id !== expectedId) {
    throw new ModuleAcquisitionError(`Module "${expectedId}" has an invalid manifest.`, 'MODULE_DOWNLOAD_FAILED', 502);
  }
  if (!fs.existsSync(path.join(stagedDir, 'AGENTS.md'))) {
    throw new ModuleAcquisitionError(`Module "${expectedId}" is missing AGENTS.md.`, 'MODULE_DOWNLOAD_FAILED', 502);
  }
  // Remove packaging-only files so they never land in the user's project.
  for (const name of await fs.promises.readdir(stagedDir)) {
    if (isPackagingOnlyModuleFile(name)) {
      await fs.promises.rm(path.join(stagedDir, name), { force: true });
    }
  }
  return parsed.data;
}

export async function stageModuleFromLocalDir(
  moduleSourceDir: string,
  expectedId: string,
  stagingDir: string,
  signal: AbortSignal,
): Promise<StagedProjectModule> {
  const manifestPath = path.join(moduleSourceDir, 'module.json');
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
  } catch (err) {
    throw new ModuleAcquisitionError(`Module "${expectedId}" is unavailable.`, 'UNKNOWN_MODULE', 404, { cause: err });
  }
  const parsed = moduleManifestSchema.safeParse(raw);
  if (!parsed.success || parsed.data.id !== expectedId) {
    throw new ModuleAcquisitionError(`Module "${expectedId}" has an invalid manifest.`, 'MODULE_DOWNLOAD_FAILED', 502);
  }
  if (!fs.existsSync(path.join(moduleSourceDir, 'AGENTS.md'))) {
    throw new ModuleAcquisitionError(`Module "${expectedId}" is missing AGENTS.md.`, 'MODULE_DOWNLOAD_FAILED', 502);
  }
  await fs.promises.mkdir(stagingDir, { recursive: true });
  await copyLocalModuleDir(moduleSourceDir, stagingDir, signal);
  return { manifest: parsed.data, stagedDir: stagingDir };
}

export async function stageModuleFromArchiveUrl(
  archiveUrl: string,
  expectedId: string,
  stagingDir: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<StagedProjectModule> {
  const safeUrl = allowedModuleArchiveUrl(archiveUrl);
  if (!safeUrl) {
    throw new ModuleAcquisitionError(`Module "${expectedId}" archive URL is not allowed.`, 'MODULE_DOWNLOAD_FAILED', 502);
  }
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  let timer: ReturnType<typeof setTimeout>;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error('Module download timed out')), MODULE_ARCHIVE_LIMITS.idleMs);
    timer.unref();
  };

  try {
    if (signal.aborted) {
      throw new ModuleAcquisitionError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
    }
    arm();
    const response = await request(safeUrl, {
      signal: combined,
      redirect: 'error',
      credentials: 'omit',
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new ModuleAcquisitionError(`Could not download module "${expectedId}".`, 'MODULE_DOWNLOAD_FAILED', 502);
    }
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MODULE_ARCHIVE_LIMITS.downloadBytes) {
      await response.body.cancel();
      throw new ModuleAcquisitionError(`Module "${expectedId}" exceeds size limit.`, 'MODULE_DOWNLOAD_FAILED', 502);
    }
    await extractModuleArchive(response.body, stagingDir, combined, arm);
    const manifest = await readAndStripManifest(stagingDir, expectedId);
    return { manifest, stagedDir: stagingDir };
  } catch (err) {
    if (signal.aborted) {
      throw new ModuleAcquisitionError('Project creation was cancelled.', 'CREATE_CANCELLED', 499, { cause: err });
    }
    if (err instanceof ModuleAcquisitionError) throw err;
    throw new ModuleAcquisitionError(`Failed to download module "${expectedId}".`, 'MODULE_DOWNLOAD_FAILED', 502, { cause: err });
  } finally {
    clearTimeout(timer!);
    controller.abort();
  }
}

async function runBatchSettled<T>(
  signal: AbortSignal,
  start: (batchSignal: AbortSignal) => Array<Promise<T>>,
): Promise<T[]> {
  const batch = new AbortController();
  const forwardAbort = () => batch.abort(signal.reason);
  if (signal.aborted) batch.abort(signal.reason);
  else signal.addEventListener('abort', forwardAbort, { once: true });
  let firstError: unknown = null;
  try {
    const wrapped = start(batch.signal).map((promise) =>
      promise.catch((err: unknown) => {
        if (!firstError) firstError = err;
        if (!batch.signal.aborted) batch.abort(err);
        throw err;
      }),
    );
    const settled = await Promise.allSettled(wrapped);
    if (signal.aborted) {
      throw new ModuleAcquisitionError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
    }
    if (firstError) throw firstError;
    const values: T[] = [];
    for (const result of settled) {
      if (result.status === 'rejected') throw result.reason;
      values.push(result.value);
    }
    return values;
  } finally {
    signal.removeEventListener('abort', forwardAbort);
  }
}

export async function acquireProjectModules(
  moduleIds: readonly string[],
  stagingRoot: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<StagedProjectModule[]> {
  if (moduleIds.length === 0) return [];
  const localRoot = resolveLocalModulesDir();
  if (localRoot) {
    return runBatchSettled(signal, (batchSignal) =>
      moduleIds.map((id, idx) =>
        stageModuleFromLocalDir(path.join(localRoot, id), id, path.join(stagingRoot, `${idx}-${id}`), batchSignal),
      ),
    );
  }

  const initial = await loadTemplatesIndex({ signal });
  if (!initial.ok) {
    throw new ModuleAcquisitionError('Could not load the module catalog.', 'MODULE_DOWNLOAD_FAILED', 502);
  }
  let modulesIndex = initial.index.modules;
  const missingFromCache = moduleIds.some((id) => !modulesIndex.some((m) => m.id === id));
  if (missingFromCache) {
    const refreshed = await loadTemplatesIndex({ forceRefresh: true, signal });
    if (refreshed.ok) modulesIndex = refreshed.index.modules;
  }

  const resolved = moduleIds.map((id) => {
    const entry = modulesIndex.find((m) => m.id === id);
    if (!entry) {
      throw new ModuleAcquisitionError(`Module "${id}" is no longer available in Templates.`, 'UNKNOWN_MODULE', 404);
    }
    if (!entry.archive) {
      throw new ModuleAcquisitionError(`Module "${id}" does not have a downloadable archive.`, 'MODULE_DOWNLOAD_FAILED', 502);
    }
    return { id, archive: entry.archive };
  });

  return runBatchSettled(signal, (batchSignal) =>
    resolved.map((item, idx) =>
      stageModuleFromArchiveUrl(item.archive, item.id, path.join(stagingRoot, `${idx}-${item.id}`), batchSignal, request),
    ),
  );
}

async function readAndStripBaseManifest(stagedDir: string): Promise<BaseTemplateManifest> {
  const manifestPath = path.join(stagedDir, 'base.json');
  let manifest: BaseTemplateManifest = {};
  if (fs.existsSync(manifestPath)) {
    const raw: unknown = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
    const parsed = baseTemplateManifestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ModuleAcquisitionError('Base template manifest is invalid.', 'MODULE_DOWNLOAD_FAILED', 502);
    }
    manifest = parsed.data;
    await fs.promises.rm(manifestPath, { force: true });
  }
  return manifest;
}

export async function stageBaseTemplateFromLocalDir(
  baseSourceDir: string,
  stagingDir: string,
  signal: AbortSignal,
): Promise<StagedBaseTemplate | null> {
  if (!fs.existsSync(baseSourceDir)) return null;
  let manifest: BaseTemplateManifest = {};
  const manifestPath = path.join(baseSourceDir, 'base.json');
  if (fs.existsSync(manifestPath)) {
    const parsed = baseTemplateManifestSchema.safeParse(
      JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')),
    );
    if (!parsed.success) return null;
    manifest = parsed.data;
  }
  await fs.promises.mkdir(stagingDir, { recursive: true });
  await copyLocalModuleDir(baseSourceDir, stagingDir, signal);
  return { manifest, stagedDir: stagingDir };
}

export async function stageBaseTemplateFromArchiveUrl(
  archiveUrl: string,
  stagingDir: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<StagedBaseTemplate> {
  const safeUrl = allowedModuleArchiveUrl(archiveUrl);
  if (!safeUrl) {
    throw new ModuleAcquisitionError('Base template archive URL is not allowed.', 'MODULE_DOWNLOAD_FAILED', 502);
  }
  const timeout = AbortSignal.timeout(BASE_TEMPLATE_TIMEOUT_MS);
  const combined = AbortSignal.any([signal, timeout]);
  const response = await request(safeUrl, {
    signal: combined,
    redirect: 'error',
    credentials: 'omit',
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new ModuleAcquisitionError('Could not download base template.', 'MODULE_DOWNLOAD_FAILED', 502);
  }
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MODULE_ARCHIVE_LIMITS.downloadBytes) {
    await response.body?.cancel();
    throw new ModuleAcquisitionError('Base template exceeds size limit.', 'MODULE_DOWNLOAD_FAILED', 502);
  }
  await extractModuleArchive(response.body, stagingDir, combined, () => {});
  const manifest = await readAndStripBaseManifest(stagingDir);
  return { manifest, stagedDir: stagingDir };
}

/**
 * Best-effort acquisition of the remote/local `_base` starter template.
 * Always returns `null` on offline/timeout/invalid responses (except explicit
 * user cancellation) so zero-module project creation never fails offline.
 */
export async function acquireBaseTemplate(
  stagingRoot: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<StagedBaseTemplate | null> {
  if (signal.aborted) {
    throw new ModuleAcquisitionError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
  }
  const targetDir = path.join(stagingRoot, '_base');
  const localRoot = resolveLocalModulesDir();
  if (localRoot) {
    return stageBaseTemplateFromLocalDir(path.join(localRoot, '_base'), targetDir, signal).catch(
      () => null,
    );
  }
  try {
    const budget = AbortSignal.timeout(BASE_TEMPLATE_TIMEOUT_MS);
    const combined = AbortSignal.any([signal, budget]);
    const catalog = await loadTemplatesIndex({ signal: combined });
    if (!catalog.ok || !catalog.index.base?.archive) return null;
    return await stageBaseTemplateFromArchiveUrl(catalog.index.base.archive, targetDir, signal, request);
  } catch {
    if (signal.aborted) {
      throw new ModuleAcquisitionError('Project creation was cancelled.', 'CREATE_CANCELLED', 499);
    }
    return null;
  }
}
