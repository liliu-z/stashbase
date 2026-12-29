/**
 * Documents ports and runtimes as tests build them: every fake answers the
 * way the real transport would on success, and each takes overrides one port
 * at a time.
 */

import { vi } from 'vite-plus/test';

import type { AppDependencies } from '@/app/dependencies';
import type {
  DelimitedTablePort,
  DocumentAssetPort,
  DocumentQueryScope,
  DocumentSourcePort,
  DocumentTurnChangesPort,
  DocumentWindowLifecyclePort,
  DocxPreviewPort,
  ExternalFilePort,
  GenericFilePreviewPort,
  MediaTranscriptPort,
  PptxPreviewPort,
} from '@/features/documents/application/ports';
import type { DocumentTabsRuntimeOptions } from '@/features/documents/application/tabs-runtime';
import type { DocumentTextSource } from '@/features/documents/domain/document';
import type { DocumentAdapters } from '@/features/documents/infrastructure/adapters';

/** A loaded Markdown source; every field is overridable. */
export function textSource(overrides: Partial<DocumentTextSource> = {}): DocumentTextSource {
  return { content: '# Plan', format: 'md', version: 'v1', ...overrides };
}

export function sourceApi(overrides: Partial<DocumentSourcePort> = {}): DocumentSourcePort {
  return {
    load: vi.fn(async () => textSource()),
    overwrite: vi.fn(async () => textSource({ version: 'v2' })),
    save: vi.fn(async () => textSource({ version: 'v2' })),
    ...overrides,
  };
}

/** A source API whose every call hangs, for a test that asserts what the
 *  workspace shows while a load is still in flight. */
export function pendingSourceApi(): DocumentSourcePort {
  return sourceApi({
    load: vi.fn(() => new Promise<never>(() => undefined)),
    overwrite: vi.fn(() => new Promise<never>(() => undefined)),
    save: vi.fn(() => new Promise<never>(() => undefined)),
  });
}

export function assetApi(overrides: Partial<DocumentAssetPort> = {}): DocumentAssetPort {
  return {
    load: vi.fn(async () => ({ kind: 'source' as const, url: 'blob:asset', version: 'v1' })),
    ...overrides,
  };
}

export function docxPreviewApi(overrides: Partial<DocxPreviewPort> = {}): DocxPreviewPort {
  return { load: vi.fn(async () => ({ html: '' })), ...overrides };
}

/** A desktop shell that refuses every drop until a test says otherwise. */
export function externalFilesApi(overrides: Partial<ExternalFilePort> = {}): ExternalFilePort {
  return {
    available: true,
    open: vi.fn(async (file: File) => ({
      kind: 'refused' as const,
      name: file.name,
      reason: 'unavailable' as const,
    })),
    reveal: vi.fn(async () => undefined),
    revoke: vi.fn(async () => undefined),
    ...overrides,
  };
}

export function genericPreviewApi(
  overrides: Partial<GenericFilePreviewPort> = {},
): GenericFilePreviewPort {
  return {
    load: vi.fn(async () => ({ kind: 'binary' as const, name: 'file.bin', size: 0 })),
    ...overrides,
  };
}

const READY_MODEL_STATUS = {
  phase: 'ready' as const,
  downloadedBytes: 100,
  totalBytes: 100,
  error: null,
};

export function mediaTranscriptApi(
  overrides: Partial<MediaTranscriptPort> = {},
): MediaTranscriptPort {
  return {
    load: vi.fn(async () => ({ status: 'none' as const, modelStatus: READY_MODEL_STATUS })),
    start: vi.fn(async () => ({ status: 'queued' as const, modelStatus: READY_MODEL_STATUS })),
    cancel: vi.fn(async () => undefined),
    downloadModel: vi.fn(async () => READY_MODEL_STATUS),
    saveAsMarkdown: vi.fn(async (source) => ({
      path: source.path.replace(/\.[^/.]+$/u, '.md'),
    })),
    ...overrides,
  };
}

export function pptxPreviewApi(overrides: Partial<PptxPreviewPort> = {}): PptxPreviewPort {
  return {
    load: vi.fn(async (source) => ({
      kind: 'pptx' as const,
      name: source.path,
      size: 128,
      version: 'v1',
      presentation: {
        slideCount: 1,
        slides: [
          {
            number: 1,
            title: 'Deck Title',
            blocks: [{ kind: 'paragraph' as const, text: 'Slide body' }],
            images: [],
          },
        ],
      },
    })),
    mediaUrl: vi.fn(
      (source, entry, version) =>
        `/asset/__pptx-media/${source.path}?entry=${encodeURIComponent(entry)}&v=${encodeURIComponent(version)}`,
    ),
    ...overrides,
  };
}

export function tableApi(overrides: Partial<DelimitedTablePort> = {}): DelimitedTablePort {
  return {
    load: vi.fn(async (source, page) => ({
      columnCount: 2,
      delimiter: ',' as const,
      editable: true,
      kind: 'table' as const,
      name: source.path,
      rowCount: 3,
      rows: [
        ['item', 'amount'],
        ['A', '12'],
        ['B', '8'],
      ].slice(page.start, page.start + page.count),
      size: 20,
      start: page.start,
      totalColumns: 2,
      version: 'v1',
    })),
    ...overrides,
  };
}

export function turnChangesApi(
  overrides: Partial<DocumentTurnChangesPort> = {},
): DocumentTurnChangesPort {
  return {
    load: vi.fn(async ({ source, turnId }) => ({
      afterVersion: 'v1',
      before: '# Plan',
      source,
      turnId,
    })),
    ...overrides,
  };
}

export function documentWindowLifecycle(
  overrides: Partial<DocumentWindowLifecyclePort> = {},
): DocumentWindowLifecyclePort {
  return { onPrepareContextRelease: vi.fn(() => () => undefined), ...overrides };
}

export function documentQueryScope(
  overrides: Partial<DocumentQueryScope> = {},
): DocumentQueryScope {
  return {
    cancel: vi.fn(async () => undefined),
    remove: vi.fn(),
    replaceSource: vi.fn(),
    ...overrides,
  };
}

/** Options for `createDocumentTabsRuntime`. Ids run `tab-1`, `tab-2`, … per
 *  runtime unless the test pins its own. */
export function documentTabsRuntimeOptions(
  overrides: Partial<DocumentTabsRuntimeOptions> = {},
): DocumentTabsRuntimeOptions {
  let nextId = 0;
  return {
    api: pendingSourceApi(),
    createId: () => `tab-${++nextId}`,
    createQueries: () => documentQueryScope(),
    folderPath: '/project/notes',
    generation: 1,
    ...overrides,
  };
}

/** Every Documents port, as one record. Override one entry at a time. */
export function documentAdapters(overrides: Partial<DocumentAdapters> = {}): DocumentAdapters {
  return {
    asset: assetApi(),
    docxPreview: docxPreviewApi(),
    externalFiles: externalFilesApi(),
    genericPreview: genericPreviewApi(),
    mediaTranscript: mediaTranscriptApi(),
    pptxPreview: pptxPreviewApi(),
    source: sourceApi(),
    table: tableApi(),
    turnChanges: turnChangesApi(),
    windowLifecycle: documentWindowLifecycle(),
    ...overrides,
  };
}

/** The whole `documents` slice of the app dependencies. */
export function documentsApi(
  overrides: Partial<AppDependencies['documents']> = {},
): AppDependencies['documents'] {
  let nextId = 0;
  return {
    adapters: documentAdapters(),
    createId: vi.fn(() => `tab-${++nextId}`),
    openExternal: vi.fn(async () => true),
    ...overrides,
  };
}
