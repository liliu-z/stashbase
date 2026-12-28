import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { isPptxPath } from '../shared/file-formats.ts';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import type { PptxPresentation, PptxPreview, PptxSlide } from '../shared/project-files.ts';
import { pptxPresentationSchema } from '../shared/protocols/http/files.ts';
import { fileStatVersion } from './active-file-operations.ts';
import { HttpError } from './http-error.ts';
import { resolveSafe, resolveSafeAsync } from './file-paths.ts';
import { isCloudPlaceholderName } from './indexable.ts';
import { rasterImageType } from './raster-image.ts';

const MAX_PPTX_FILE_BYTES = RUNTIME_BUDGETS.pptx.maxFileBytes;

const WORKER_TIMEOUT_MS = RUNTIME_BUDGETS.pptx.workerTimeoutMs;
const MAX_CACHE_ENTRIES = RUNTIME_BUDGETS.pptx.cacheMaxEntries;
const MAX_CACHE_BYTES = RUNTIME_BUDGETS.pptx.cacheMaxBytes;
const VALID_MEDIA_ENTRY_RE = /^ppt\/media\/[^/\\]+$/i;

interface CachedPresentationEntry {
  presentation: PptxPresentation;
  version: string;
  estimatedBytes: number;
  statKey?: string;
}

const cacheByVersion = new Map<string, CachedPresentationEntry>();
const statKeyToVersion = new Map<string, string>();
let cacheBytes = 0;

function estimatePresentationBytes(presentation: PptxPresentation): number {
  let total = 256;
  for (const slide of presentation.slides) {
    total += 128 + (slide.title?.length ?? 0) * 2 + (slide.notes?.length ?? 0) * 2;
    for (const block of slide.blocks) {
      if (block.kind === 'paragraph') {
        total += 32 + block.text.length * 2;
      } else {
        for (const row of block.rows) {
          for (const cell of row) total += 8 + cell.length * 2;
        }
      }
    }
    for (const image of slide.images) {
      total += 64 + image.id.length * 2 + image.name.length * 2 + (image.alt?.length ?? 0) * 2;
    }
  }
  return total;
}

function cacheGet(version: string): CachedPresentationEntry | undefined {
  const hit = cacheByVersion.get(version);
  if (!hit) return undefined;
  cacheByVersion.delete(version);
  cacheByVersion.set(version, hit);
  return hit;
}

function cachePut(version: string, presentation: PptxPresentation, statKey?: string): void {
  const existing = cacheByVersion.get(version);
  if (existing) {
    cacheBytes -= existing.estimatedBytes;
    if (existing.statKey && existing.statKey !== statKey) statKeyToVersion.delete(existing.statKey);
    cacheByVersion.delete(version);
  }
  const estimatedBytes = estimatePresentationBytes(presentation);
  const entry: CachedPresentationEntry = {
    presentation,
    version,
    estimatedBytes,
    ...(statKey ? { statKey } : {}),
  };
  cacheByVersion.set(version, entry);
  cacheBytes += estimatedBytes;
  if (statKey) statKeyToVersion.set(statKey, version);
  while (cacheByVersion.size > MAX_CACHE_ENTRIES || (cacheBytes > MAX_CACHE_BYTES && cacheByVersion.size > 1)) {
    const oldestKey = cacheByVersion.keys().next().value;
    if (!oldestKey) break;
    const removed = cacheByVersion.get(oldestKey);
    cacheByVersion.delete(oldestKey);
    if (removed) {
      cacheBytes -= removed.estimatedBytes;
      if (removed.statKey) statKeyToVersion.delete(removed.statKey);
    }
  }
}

function cachedPptxByStat(statKey: string): { presentation: PptxPresentation; version: string } | null {
  const version = statKeyToVersion.get(statKey);
  if (!version) return null;
  const hit = cacheGet(version);
  if (!hit) {
    statKeyToVersion.delete(statKey);
    return null;
  }
  return { presentation: hit.presentation, version: hit.version };
}

function isPptxFile(name: string): boolean {
  return isPptxPath(name);
}

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
}

function runPptxWorker<T>(
  workerData: Record<string, unknown>,
  parseMessage: (message: Record<string, unknown>) => T,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./pptx-worker.mjs', import.meta.url), {
    workerData,
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (outcome: { value?: T; error?: unknown }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      worker.removeAllListeners();
      void worker.terminate().catch(() => undefined).then(() => {
        if ('error' in outcome) reject(outcome.error);
        else resolve(outcome.value as T);
      });
    };
    const abort = () => finish({ error: signal?.reason ?? new Error('Presentation preview cancelled.') });
    const timer = setTimeout(() => {
      finish({ error: new Error('This presentation took too long to preview.') });
    }, WORKER_TIMEOUT_MS);
    timer.unref?.();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }
    worker.once('message', (raw: unknown) => {
      const message = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      try {
        finish({ value: parseMessage(message) });
      } catch (error) {
        finish({ error });
      }
    });
    worker.once('error', (error) => finish({ error }));
    worker.once('exit', () => finish({ error: new Error('This presentation could not be read.') }));
  });
}

async function parsePresentation(
  input: { filePath: string } | { bytes: Buffer },
  signal?: AbortSignal,
): Promise<PptxPresentation> {
  return runPptxWorker<PptxPresentation>(
    { task: 'presentation', ...input },
    (message) => {
      const parsed = pptxPresentationSchema.safeParse(message.presentation);
      if (parsed.success) return parsed.data;
      const reason = typeof message.error === 'string' && message.error.trim()
        ? message.error.trim()
        : 'This presentation could not be read.';
      throw new Error(reason);
    },
    signal,
  );
}

export async function pptxFilePreviewFromPath(
  filePath: string,
  displayName: string,
  signal?: AbortSignal,
  explicitVersion?: string,
): Promise<PptxPreview> {
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(filePath);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EACCES' || code === 'EPERM') return { kind: 'unreadable', name: displayName };
    throw error;
  }

  if (isCloudPlaceholderName(path.basename(filePath))) {
    return { kind: 'cloud-placeholder', name: displayName, size: st.size };
  }
  if (st.isSymbolicLink()) return { kind: 'symlink', name: displayName, size: st.size };
  if (!st.isFile()) return { kind: 'special', name: displayName, size: st.size };
  if (st.size > MAX_PPTX_FILE_BYTES) {
    return { kind: 'too-large', name: displayName, size: st.size };
  }

  const statKey = `${filePath}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  const version = explicitVersion ?? `stat:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  const cached = cachedPptxByStat(statKey) ?? cacheGet(version);
  if (cached) {
    return {
      kind: 'pptx',
      name: displayName,
      size: st.size,
      version: cached.version,
      presentation: cached.presentation,
    };
  }

  try {
    const presentation = await parsePresentation({ filePath }, signal);
    cachePut(version, presentation, statKey);
    return { kind: 'pptx', name: displayName, size: st.size, version, presentation };
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : 'This presentation could not be read.';
    return { kind: 'invalid-pptx', name: displayName, size: st.size, message };
  }
}

export async function pptxFilePreviewFromBuffer(
  bytes: Buffer,
  displayName: string,
  signal?: AbortSignal,
): Promise<PptxPreview> {
  if (bytes.length > MAX_PPTX_FILE_BYTES) {
    return { kind: 'too-large', name: displayName, size: bytes.length };
  }
  const version = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const cached = cacheGet(version);
  if (cached) {
    return {
      kind: 'pptx',
      name: displayName,
      size: bytes.length,
      version: cached.version,
      presentation: cached.presentation,
    };
  }
  try {
    const presentation = await parsePresentation({ bytes }, signal);
    cachePut(version, presentation);
    return { kind: 'pptx', name: displayName, size: bytes.length, version, presentation };
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : 'This presentation could not be read.';
    return { kind: 'invalid-pptx', name: displayName, size: bytes.length, message };
  }
}

export async function readPptxFilePreview(name: string, signal?: AbortSignal): Promise<PptxPreview> {
  let target: string;
  try {
    // 'existing' realpath-checks containment, so a linked intermediate
    // directory cannot smuggle in a deck from outside the project; the
    // leaf lstat in pptxFilePreviewFromPath only saw the final component.
    target = await resolveSafeAsync(name, 'existing', 'file');
  } catch (error) {
    const code = errorCode(error);
    if (code === 'PATH_SYMLINK_ESCAPE' || code === 'ELOOP') return { kind: 'symlink', name };
    if (code === 'EACCES' || code === 'EPERM') return { kind: 'unreadable', name };
    if (code === 'ENOENT') {
      // Check parent containment before lstat so a missing or dangling entry
      // behind an escaping directory link is refused as a symlink without
      // probing outside the project. Resolving the parent (not the leaf) avoids
      // Windows realpath ENOENT on dangling leaf links.
      const parent = path.posix.dirname(name.replace(/\\/g, '/'));
      if (parent && parent !== '.') {
        try {
          await resolveSafeAsync(parent, 'creatable', 'file');
        } catch (ancestorError) {
          const ancestorCode = errorCode(ancestorError);
          if (ancestorCode === 'PATH_SYMLINK_ESCAPE' || ancestorCode === 'ELOOP') {
            return { kind: 'symlink', name };
          }
          if (ancestorCode === 'EACCES' || ancestorCode === 'EPERM') {
            return { kind: 'unreadable', name };
          }
          throw error;
        }
      }
      // A dangling leaf link has no realpath; keep reporting it as a
      // symlink instead of turning the placeholder into an error.
      try {
        const leaf = fs.lstatSync(resolveSafe(name));
        if (leaf.isSymbolicLink()) return { kind: 'symlink', name, size: leaf.size };
      } catch { /* genuinely missing: surface the original error */ }
    }
    throw error;
  }
  if (!isPptxFile(name)) {
    throw new HttpError('Presentation previews require a .pptx file.', 415);
  }
  const version = fileStatVersion(name) ?? undefined;
  return pptxFilePreviewFromPath(target, name, signal, version);
}

export interface PptxMediaAsset {
  bytes: Buffer;
  mime: string;
}

/** Extract one embedded raster image entry from a `.pptx` archive in an
 *  isolated worker, validating the entry path and file magic bytes. */
export async function readPptxMediaAsync(
  filePath: string,
  entry: string,
  signal?: AbortSignal,
): Promise<PptxMediaAsset | null> {
  const normalized = entry.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!VALID_MEDIA_ENTRY_RE.test(normalized)) return null;
  const bytes = await runPptxWorker<Buffer | null>(
    { task: 'media', filePath, entry: normalized },
    (message) => {
      if (message.bytes == null) return null;
      if (message.bytes instanceof Uint8Array) return Buffer.from(message.bytes);
      const reason = typeof message.error === 'string' && message.error.trim()
        ? message.error.trim()
        : 'Media entry could not be extracted.';
      throw new Error(reason);
    },
    signal,
  );
  if (!bytes || bytes.length === 0) return null;
  const mime = rasterImageType(bytes);
  if (!mime) return null;
  return { bytes, mime };
}

function escapeTableCell(cell: string): string {
  return cell.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export interface PptxProjectedLine {
  /** 1-based line number in the projected Markdown (`read_file` output). */
  line: number;
  /** 1-based slide number (0 for the top-level document heading). */
  slide: number;
  text: string;
}

export interface PptxMarkdownProjection {
  content: string;
  lines: PptxProjectedLine[];
}

function appendSlideMarkdown(slide: PptxSlide, out: Array<{ slide: number; text: string }>): void {
  const heading = slide.title ? `## Slide ${slide.number}: ${slide.title}` : `## Slide ${slide.number}`;
  out.push({ slide: slide.number, text: heading });

  const hasContent = slide.blocks.length > 0 || Boolean(slide.notes) || slide.images.length > 0;
  if (!hasContent) {
    out.push({ slide: slide.number, text: '' });
    return;
  }

  for (const block of slide.blocks) {
    out.push({ slide: slide.number, text: '' });
    if (block.kind === 'paragraph') {
      const indent = block.level ? '  '.repeat(block.level) : '';
      const prefix = block.bullet ? `${indent}- ` : indent;
      const lines = block.text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const lineText = i === 0 ? `${prefix}${lines[i]}` : `${indent}${lines[i]}`;
        out.push({ slide: slide.number, text: lineText });
      }
    } else if (block.rows.length > 0) {
      const header = block.rows[0] ?? [];
      out.push({ slide: slide.number, text: `| ${header.map(escapeTableCell).join(' | ')} |` });
      out.push({ slide: slide.number, text: `| ${header.map(() => '---').join(' | ')} |` });
      for (let r = 1; r < block.rows.length; r += 1) {
        out.push({ slide: slide.number, text: `| ${block.rows[r].map(escapeTableCell).join(' | ')} |` });
      }
    }
  }

  if (slide.notes) {
    out.push({ slide: slide.number, text: '' });
    out.push({ slide: slide.number, text: '### Speaker Notes' });
    out.push({ slide: slide.number, text: '' });
    for (const noteLine of slide.notes.split('\n')) {
      out.push({ slide: slide.number, text: noteLine });
    }
  }
}

/** Project a parsed PPTX presentation into deterministic Markdown with exact
 *  1-based line-to-slide coordinates shared by `read_file` and keyword search. */
export function projectPptxMarkdown(displayName: string, presentation: PptxPresentation): PptxMarkdownProjection {
  const raw: Array<{ slide: number; text: string }> = [
    { slide: 0, text: `# ${path.basename(displayName)}` },
  ];

  if (presentation.slides.length === 0) {
    raw.push({ slide: 0, text: '' });
    raw.push({ slide: 0, text: '_This presentation has no slides._' });
  } else {
    for (const slide of presentation.slides) {
      raw.push({ slide: slide.number, text: '' });
      appendSlideMarkdown(slide, raw);
    }
    if (presentation.truncated) {
      raw.push({ slide: 0, text: '' });
      raw.push({
        slide: 0,
        text: `_Showing first ${presentation.slides.length} of ${presentation.slideCount} slides._`,
      });
    }
  }

  const lines: PptxProjectedLine[] = raw.map((entry, index) => ({
    line: index + 1,
    slide: entry.slide,
    text: entry.text,
  }));
  return {
    content: `${lines.map((entry) => entry.text).join('\n')}\n`,
    lines,
  };
}

export function pptxAgentText(displayName: string, presentation: PptxPresentation): string {
  return projectPptxMarkdown(displayName, presentation).content;
}

export async function pptxSearchLines(
  filePath: string,
  displayName: string,
  signal?: AbortSignal,
): Promise<{ lines: PptxProjectedLine[]; truncated: boolean; textBytes: number } | null> {
  const preview = await pptxFilePreviewFromPath(filePath, displayName, signal);
  if (preview.kind !== 'pptx') return null;
  const projected = projectPptxMarkdown(displayName, preview.presentation);
  return {
    lines: projected.lines.filter((entry) => entry.slide > 0 && entry.text.length > 0),
    truncated: Boolean(preview.presentation.truncated),
    textBytes: Buffer.byteLength(projected.content, 'utf8'),
  };
}
