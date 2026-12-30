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
  source: DocumentSourcePort;
  table: DelimitedTablePort;
}

const MAX_GENERIC_TEXT_BYTES = 512 * 1024;
const MAX_TABLE_SOURCE_BYTES = 4 * 1024 * 1024;
const PUBLISHED_TRANSCRIPT_UNSUPPORTED_MESSAGE =
  'Transcription is only available in the StashBase desktop app. Download the desktop app to transcribe this file.';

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
  const versionFor = (entry: PublishedManifestFile) =>
    entry.sha256 ?? `${releaseVersion}:${entry.size}`;
  const tableCache = new Map<string, Promise<{ rows: string[][]; delimiter: TableDelimiter }>>();
  const workbookCache = new Map<string, Promise<ParsedPublishedWorkbook>>();

  const source: DocumentSourcePort = {
    async load(ref: SourceReference, signal: AbortSignal) {
      const entry = byPath.get(ref.path);
      if (!entry) throw new DocumentSourceError('missing', 'File not found in published snapshot.');
      const response = await fetch(rawUrlFor(entry.path), { signal });
      if (!response.ok) {
        throw new DocumentSourceError(
          response.status === 404 ? 'missing' : 'unavailable',
          'Could not load published file.',
        );
      }
      const content = await response.text();
      return {
        content,
        format: documentTextFormat(entry.path) ?? 'txt',
        version: versionFor(entry),
      };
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
        cached = fetch(rawUrlFor(entry.path), { signal }).then(async (response) => {
          if (!response.ok) throw new DelimitedTableError('unavailable', 'Could not load table.');
          const text = await response.text();
          return { rows: parseDelimitedRows(text, delimiter), delimiter };
        });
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
          cached = fetch(rawUrlFor(entry.path), { signal }).then(async (response) => {
            if (!response.ok) {
              throw new GenericFilePreviewError(
                response.status === 404 ? 'missing' : 'unavailable',
                'Could not load spreadsheet file.',
              );
            }
            return parsePublishedWorkbook(new Uint8Array(await response.arrayBuffer()));
          });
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
      const response = await fetch(rawUrlFor(entry.path), { signal });
      if (!response.ok) {
        return { kind: 'unreadable', name, size: entry.size };
      }
      const content = decodeGenericText(new Uint8Array(await response.arrayBuffer()));
      if (content === null) {
        return { kind: 'binary', name, size: entry.size };
      }
      return { kind: 'text', content, name, size: entry.size, version: versionFor(entry) };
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

  return {
    asset,
    docxPreview: createDocxPreviewAdapter({}),
    genericPreview,
    mediaTranscript,
    pptxPreview,
    source,
    table,
  };
}
