import type {
  DelimitedTablePort,
  DocumentAssetPort,
  DocumentExportPort,
  DocumentSourcePort,
  DocumentTurnChangesPort,
  DocumentWindowLifecyclePort,
  DocxPreviewPort,
  ExternalFilePort,
  GenericFilePreviewPort,
  MediaTranscriptPort,
  PptxPreviewPort,
} from '@/features/documents/application/ports';
import type { DocumentExportBridge } from '@/platform/electron/document-export';
import type { ExternalFilesBridge } from '@/platform/electron/external-files';
import type { WindowLifecycleBridge } from '@/platform/electron/window-lifecycle';
import type { HttpClient } from '@/platform/http/client';

import { createDocumentAssetAdapter } from './asset-api';
import { createDocumentExportAdapter } from './document-export-api';
import { createDocxPreviewAdapter } from './docx-preview-api';
import { createExternalFileAdapter } from './external-file-api';
import { createGenericFilePreviewAdapter } from './generic-preview-api';
import { createPptxPreviewAdapter } from './pptx-preview-api';
import { createDocumentSourceAdapter } from './source-api';
import { createDelimitedTableAdapter } from './table-api';
import { createMediaTranscriptAdapter } from './transcript-api';
import { createDocumentTurnChangesAdapter } from './turn-change-api';
import { createDocumentWindowLifecycleAdapter } from './window-lifecycle';

/** Every port the Documents feature needs a real implementation of, in one
 *  record so the app wires the feature rather than individual transports. */
export interface DocumentAdapters {
  asset: DocumentAssetPort;
  docxPreview: DocxPreviewPort;
  export?: DocumentExportPort | undefined;
  externalFiles: ExternalFilePort;
  genericPreview: GenericFilePreviewPort;
  mediaTranscript: MediaTranscriptPort;
  pptxPreview: PptxPreviewPort;
  source: DocumentSourcePort;
  table: DelimitedTablePort;
  turnChanges: DocumentTurnChangesPort;
  windowLifecycle: DocumentWindowLifecyclePort;
}

export interface DocumentAdapterOptions {
  /** Absent in the web build, where a dropped file has no location. */
  externalFiles?: ExternalFilesBridge | undefined;
  documentExport?: DocumentExportBridge | undefined;
  http: HttpClient;
  serverOrigin: string;
  windowLifecycle: WindowLifecycleBridge;
}

/**
 * The Documents feature, bound to this window's transports.
 *
 * Seven factories used to leave the feature one by one, so adding a viewer that
 * needed another changed the app's dependency shape and every fake with it.
 * The feature answers for its own wiring here instead; which transport each
 * port ends up on is not the app's business.
 */
export function createDocumentAdapters({
  documentExport,
  externalFiles,
  http,
  serverOrigin,
  windowLifecycle,
}: DocumentAdapterOptions): DocumentAdapters {
  return {
    asset: createDocumentAssetAdapter(http, serverOrigin),
    docxPreview: createDocxPreviewAdapter({ reportError: http.reportError }),
    ...(documentExport ? { export: createDocumentExportAdapter(documentExport) } : {}),
    externalFiles: createExternalFileAdapter(http, externalFiles),
    genericPreview: createGenericFilePreviewAdapter(http),
    mediaTranscript: createMediaTranscriptAdapter(http),
    pptxPreview: createPptxPreviewAdapter(http, serverOrigin),
    source: createDocumentSourceAdapter(http),
    table: createDelimitedTableAdapter(http),
    turnChanges: createDocumentTurnChangesAdapter(http),
    windowLifecycle: createDocumentWindowLifecycleAdapter(windowLifecycle),
  };
}
