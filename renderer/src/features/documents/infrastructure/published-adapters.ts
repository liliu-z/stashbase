/** Read-only document adapters backed by a published static snapshot (`/__raw/*`). */
import { fileCapabilitiesForPath, isSpreadsheetPath } from '@/contracts/file-formats';
import {
  DelimitedTableError,
  DocumentAssetError,
  DocumentSourceError,
  GenericFilePreviewError,
  type DelimitedTablePort,
  type DocumentAsset,
  type DocumentAssetPort,
  type DocumentSourcePort,
  type DocxPreviewPort,
  type GenericFilePreviewPort,
  type MediaTranscriptPort,
  type PptxPreviewPort,
} from '@/features/documents/application/ports';
import { documentTextFormat } from '@/features/documents/domain/document-format';
import type { TableDelimiter } from '@/features/documents/domain/table';
import type { SourceReference } from '@/shared/domain/source-reference';
import { FeatureError } from '@/shared/domain/feature-error';
import { basePathName } from '@/shared/utils/file-path';

import { createDocxPreviewAdapter } from './docx-preview-api';
import {
  MAX_PUBLISHED_SPREADSHEET_BYTES,
  parsePublishedWorkbook,
  renderPublishedWorkbookView,
  type ParsedPublishedWorkbook,
} from './published-spreadsheet';

export interface PublishedManifestFile {
  path: string;
  size: number;
  sha256?: string | undefined;
}

export interface PublishedDocumentAdapters {
  asset: DocumentAssetPort;
  docxPreview: DocxPreviewPort;
  genericPreview: GenericFilePreviewPort;
  mediaTranscript: MediaTranscriptPort;
  pptxPreview: PptxPreviewPort;
  readBytes(filePath: string, signal?: AbortSignal): Promise<Uint8Array>;
  source: DocumentSourcePort;
  table: DelimitedTablePort;
}

const MAX_GENERIC_TEXT_BYTES = 512 * 1024;
const MAX_TABLE_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_CACHED_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_TOTAL_BYTES = 48 * 1024 * 1024;
const MAX_CONCURRENT_RAW_FETCHES = 2;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RETRY_DELAY_MS = 2_000;
const PUBLISHED_TRANSCRIPT_UNSUPPORTED_MESSAGE =
  'Transcription is only available in the StashBase desktop app. Download the desktop app to transcribe this file.';

class PublishedRawFetchError extends FeatureError<'missing'> {
  readonly status: number;

  constructor(status: number, message: string) {
    super('PublishedRawFetchError', status === 404 ? 'missing' : 'unavailable', message);
    this.status = status;
  }
}

function retryDelayMs(response: Response, attempt: number): number {
  const header = response.headers.get('retry-after')?.trim();
  if (header && /^\d+(?:\.\d+)?$/u.test(header)) {
    const seconds = Number.parseFloat(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.round(seconds * 1000));
    }
  }
  return Math.min(MAX_RETRY_DELAY_MS, 400 * 2 ** attempt);
}

function waitAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Fetches a published snapshot endpoint with automatic Retry-After backoff on HTTP 429. */
export async function fetchPublishedWithRetry(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(input, init);
    if (response.status !== 429 || attempt >= MAX_RATE_LIMIT_RETRIES) {
      return response;
    }
    const delay = retryDelayMs(response, attempt);
    void response.body?.cancel();
    await waitAbortable(delay, init?.signal);
  }
}

/** Strict UTF-8 text admission matching `server/generic-file-preview.ts`:
 *  rejects NUL bytes, invalid UTF-8, and dense non-whitespace C0 controls. */
function decodeGenericText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (content.length === 0) return '';
  let controls = 0;
  for (let i = 0; i < content.length; i += 1) {
    const code = content.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) controls += 1;
  }
  if (controls > 0 && controls / content.length > 0.01) return null;
  return content;
}

function encodeSegments(filePath: string): string {
  return filePath.split('/').map(encodeURIComponent).join('/');
}

function extensionOf(filePath: string): string {
  const name = basePathName(filePath);
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

function parseDelimitedRows(text: string, delimiter: TableDelimiter): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function createPublishedDocumentAdapters(
  baseUrl: string,
  files: readonly PublishedManifestFile[],
  releaseVersion = '1',
): PublishedDocumentAdapters {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const byPath = new Map(files.map((file) => [file.path, file]));
  const rawUrlFor = (filePath: string) => `${normalizedBase}/__raw/${encodeSegments(filePath)}`;
  const pathByRawUrl = new Map(files.map((file) => [rawUrlFor(file.path), file.path]));
  const versionFor = (entry: PublishedManifestFile) =>
    entry.sha256 ?? `${releaseVersion}:${entry.size}`;
  const tableCache = new Map<string, Promise<{ rows: string[][]; delimiter: TableDelimiter }>>();
  const workbookCache = new Map<string, Promise<ParsedPublishedWorkbook>>();
  const byteCache = new Map<string, Uint8Array>();
  let cachedTotalBytes = 0;

  let activeFetches = 0;
  const waiters: Array<() => void> = [];

  function acquireSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }
    if (activeFetches < MAX_CONCURRENT_RAW_FETCHES) {
      activeFetches += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener('abort', onAbort);
        activeFetches += 1;
        resolve();
      };
      const onAbort = () => {
        const idx = waiters.indexOf(wake);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      waiters.push(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function releaseSlot(): void {
    activeFetches = Math.max(0, activeFetches - 1);
    const next = waiters.shift();
    if (next) next();
  }

  function getCachedBytes(filePath: string): Uint8Array | null {
    const existing = byteCache.get(filePath);
    if (!existing) return null;
    byteCache.delete(filePath);
    byteCache.set(filePath, existing);
    return existing;
  }

  function setCachedBytes(filePath: string, bytes: Uint8Array): void {
    if (bytes.byteLength > MAX_CACHED_FILE_BYTES) return;
    const previous = byteCache.get(filePath);
    if (previous) {
      cachedTotalBytes -= previous.byteLength;
      byteCache.delete(filePath);
    }
    while (cachedTotalBytes + bytes.byteLength > MAX_CACHE_TOTAL_BYTES && byteCache.size > 0) {
      const oldestKey = byteCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = byteCache.get(oldestKey);
      byteCache.delete(oldestKey);
      if (oldest) cachedTotalBytes -= oldest.byteLength;
    }
    byteCache.set(filePath, bytes);
    cachedTotalBytes += bytes.byteLength;
  }

  async function readBytes(filePath: string, signal?: AbortSignal): Promise<Uint8Array> {
    const entry = byPath.get(filePath);
    if (!entry) {
      throw new PublishedRawFetchError(404, 'File not found in published snapshot.');
    }
    const cached = getCachedBytes(entry.path);
    if (cached) return cached;

    await acquireSlot(signal);
    try {
      const cachedAfterWait = getCachedBytes(entry.path);
      if (cachedAfterWait) return cachedAfterWait;
      const response = await fetchPublishedWithRetry(
        rawUrlFor(entry.path),
        signal ? { signal } : undefined,
      );
      if (!response.ok) {
        throw new PublishedRawFetchError(
          response.status,
          `Could not load published file (HTTP ${response.status}).`,
        );
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      setCachedBytes(entry.path, bytes);
      return bytes;
    } finally {
      releaseSlot();
    }
  }

  const source: DocumentSourcePort = {
    async load(ref: SourceReference, signal: AbortSignal) {
      const entry = byPath.get(ref.path);
      if (!entry) throw new DocumentSourceError('missing', 'File not found in published snapshot.');
      try {
        const bytes = await readBytes(entry.path, signal);
        const content = new TextDecoder().decode(bytes);
        return {
          content,
          format: documentTextFormat(entry.path) ?? 'txt',
          version: versionFor(entry),
        };
      } catch (error) {
        if (signal.aborted) throw error;
        const status = error instanceof PublishedRawFetchError ? error.status : 0;
        throw new DocumentSourceError(
          status === 404 ? 'missing' : 'unavailable',
          'Could not load published file.',
        );
      }
    },
    async save() {
      throw new DocumentSourceError('unavailable', 'Published snapshots are read-only.');
    },
    async overwrite() {
      throw new DocumentSourceError('unavailable', 'Published snapshots are read-only.');
    },
  };

  const asset: DocumentAssetPort = {
    assetUrl(ref: SourceReference) {
      return byPath.has(ref.path) ? rawUrlFor(ref.path) : null;
    },
    async load(ref: SourceReference, signal: AbortSignal): Promise<DocumentAsset> {
      signal.throwIfAborted();
      const entry = byPath.get(ref.path);
      if (!entry) throw new DocumentAssetError('missing', 'File not found in published snapshot.');
      const cap = fileCapabilitiesForPath(entry.path);
      const url = rawUrlFor(entry.path);
      const version = versionFor(entry);
      if (cap?.id === 'docx') return { kind: 'docx', url, version };
      if (cap?.id === 'audio-video') return { kind: 'media', url, version };
      return { kind: 'source', url, version };
    },
  };

  const table: DelimitedTablePort = {
    async load(ref, page, signal) {
      const entry = byPath.get(ref.path);
      if (!entry) throw new DelimitedTableError('missing', 'Table file not found.');
      const name = basePathName(entry.path);
      if (entry.size > MAX_TABLE_SOURCE_BYTES) {
        return { kind: 'too-large', name, size: entry.size };
      }
      let cached = tableCache.get(entry.path);
      if (!cached) {
        const delimiter: TableDelimiter = extensionOf(entry.path) === '.tsv' ? '\t' : ',';
        cached = readBytes(entry.path, signal).then(
          (bytes) => ({
            rows: parseDelimitedRows(new TextDecoder().decode(bytes), delimiter),
            delimiter,
          }),
          (error) => {
            tableCache.delete(entry.path);
            if (signal.aborted) throw error;
            throw new DelimitedTableError('unavailable', 'Could not load table.');
          },
        );
        tableCache.set(entry.path, cached);
      }
      const { rows, delimiter } = await cached;
      const totalColumns = rows.reduce((max, r) => Math.max(max, r.length), 0);
      const start = Math.max(0, Math.min(page.start, rows.length));
      const slice = rows.slice(start, start + Math.max(1, page.count));
      return {
        kind: 'table',
        columnCount: totalColumns,
        delimiter,
        editable: false,
        name,
        rowCount: rows.length,
        rows: slice,
        size: entry.size,
        start,
        totalColumns,
        version: versionFor(entry),
      };
    },
  };

  const genericPreview: GenericFilePreviewPort = {
    async load(ref, signal, view) {
      const entry = byPath.get(ref.path);
      if (!entry) throw new GenericFilePreviewError('missing', 'File not found.');
      const name = basePathName(entry.path);
      if (isSpreadsheetPath(entry.path)) {
        if (entry.size > MAX_PUBLISHED_SPREADSHEET_BYTES) {
          return { kind: 'too-large', name, size: entry.size };
        }
        let cached = workbookCache.get(entry.path);
        if (!cached) {
          cached = readBytes(entry.path, signal).then(
            (bytes) => parsePublishedWorkbook(bytes),
            (error) => {
              if (signal.aborted) throw error;
              const status = error instanceof PublishedRawFetchError ? error.status : 0;
              throw new GenericFilePreviewError(
                status === 404 ? 'missing' : 'unavailable',
                'Could not load spreadsheet file.',
              );
            },
          );
          workbookCache.set(entry.path, cached);
        }
        try {
          const parsed = await cached;
          return {
            kind: 'spreadsheet',
            workbook: renderPublishedWorkbookView(parsed, view),
            name,
            size: entry.size,
            version: versionFor(entry),
          };
        } catch (error) {
          workbookCache.delete(entry.path);
          if (signal.aborted) throw error;
          if (error instanceof GenericFilePreviewError) throw error;
          return {
            kind: 'invalid-spreadsheet',
            message:
              error instanceof Error
                ? error.message
                : 'This spreadsheet could not be previewed in the browser.',
            name,
            size: entry.size,
          };
        }
      }
      if (entry.size > MAX_GENERIC_TEXT_BYTES) {
        return { kind: 'too-large', name, size: entry.size };
      }
      try {
        const bytes = await readBytes(entry.path, signal);
        const content = decodeGenericText(bytes);
        if (content === null) {
          return { kind: 'binary', name, size: entry.size };
        }
        return { kind: 'text', content, name, size: entry.size, version: versionFor(entry) };
      } catch (error) {
        if (signal.aborted) throw error;
        return { kind: 'unreadable', name, size: entry.size };
      }
    },
  };

  const mediaTranscript: MediaTranscriptPort = {
    load: async () => ({
      status: 'unsupported',
      error: PUBLISHED_TRANSCRIPT_UNSUPPORTED_MESSAGE,
    }),
    start: async () => ({
      status: 'unsupported',
      error: PUBLISHED_TRANSCRIPT_UNSUPPORTED_MESSAGE,
    }),
    cancel: async () => undefined,
    downloadModel: async () => ({
      phase: 'unsupported',
      downloadedBytes: 0,
      totalBytes: 0,
      error: PUBLISHED_TRANSCRIPT_UNSUPPORTED_MESSAGE,
    }),
    saveAsMarkdown: async () => {
      throw new Error(PUBLISHED_TRANSCRIPT_UNSUPPORTED_MESSAGE);
    },
  };

  const pptxPreview: PptxPreviewPort = {
    async load(ref) {
      return {
        kind: 'invalid-pptx',
        name: basePathName(ref.path),
        message:
          'Presentation preview is unavailable in web preview. Download the project ZIP to open locally.',
      };
    },
    mediaUrl: () => '',
  };

  const docxFetchRequest = async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const mappedPath = pathByRawUrl.get(key);
    if (!mappedPath) {
      return fetchPublishedWithRetry(input, init);
    }
    try {
      const bytes = await readBytes(mappedPath, init?.signal ?? undefined);
      // Copy into a fresh ArrayBuffer so transferring it into the DOCX worker never detaches the cache.
      return new Response(new Uint8Array(bytes), { status: 200 });
    } catch (error) {
      if (error instanceof PublishedRawFetchError) {
        return new Response(null, { status: error.status });
      }
      throw error;
    }
  };

  return {
    asset,
    docxPreview: createDocxPreviewAdapter({ fetchRequest: docxFetchRequest }),
    genericPreview,
    mediaTranscript,
    pptxPreview,
    readBytes,
    source,
    table,
  };
}
