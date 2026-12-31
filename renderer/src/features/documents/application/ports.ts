/**
 * Everything the documents feature asks of the outside world, and every way
 * those asks are refused.
 *
 * A port is the call shape only: no transport, no wording, no retry. Each
 * capability names its own failure ladder beside its port, so a hook selects
 * recovery by `kind` and `failure-messages` owns the sentence. Adapters
 * implement these in `../infrastructure`; nothing here knows they exist.
 */

import type {
  DocumentTextSaveResult,
  DocumentTextSource,
} from '@/features/documents/domain/document';
import type {
  GenericFilePreview,
  SpreadsheetView,
} from '@/features/documents/domain/generic-preview';
import type { PptxPreview } from '@/features/documents/domain/pptx-preview';
import type { DelimitedTablePage, TableReadEncoding } from '@/features/documents/domain/table';
import type {
  MediaTranscriptState,
  SpeechModelStatus,
} from '@/features/documents/domain/transcript';
import {
  featureErrorClass,
  FeatureError,
  type FeatureFailureKind,
} from '@/shared/domain/feature-error';
import type { SourceReference } from '@/shared/domain/source-reference';
import type { WindowReleaseReason } from '@/shared/domain/window-release';
export type ExportFormat = 'docx' | 'pdf';

type DocumentExportWarningKind =
  | 'image-remote-skipped'
  | 'image-missing-skipped'
  | 'image-unsupported-skipped'
  | 'image-invalid-skipped'
  | 'image-too-large-skipped';

export interface DocumentExportWarning {
  readonly kind: DocumentExportWarningKind;
  readonly target: string;
}

export type DocumentExportFailureKind =
  | 'busy'
  | 'conversion-failed'
  | 'destination-invalid'
  | 'destination-protected'
  | 'destination-unwritable'
  | 'invalid-request'
  | 'too-complex'
  | 'too-large'
  | 'unauthorized'
  | 'unavailable';

export type DocumentExportResult =
  | {
      status: 'success';
      name: string;
      receiptId: string;
      warnings: readonly DocumentExportWarning[];
    }
  | { status: 'cancelled' }
  | { status: 'failed'; kind: DocumentExportFailureKind };

export interface DocumentExportPort {
  export(
    input: {
      source: SourceReference;
      name: string;
      markdown: string;
      format: ExportFormat;
    },
    signal: AbortSignal,
  ): Promise<DocumentExportResult>;
  reveal(receiptId: string): Promise<boolean>;
}

/** A CSV/TSV table, read a page of rows at a time. */
export interface DelimitedTablePort {
  load(
    source: SourceReference,
    page: { count: number; start: number },
    signal: AbortSignal,
    encoding?: TableReadEncoding,
  ): Promise<DelimitedTablePage>;
}

export interface DocumentSourcePort {
  load(source: SourceReference, signal: AbortSignal): Promise<DocumentTextSource>;
  overwrite(
    source: SourceReference,
    input: { content: string },
    signal: AbortSignal,
  ): Promise<DocumentTextSaveResult>;
  save(
    source: SourceReference,
    input: { baseVersion: string; content: string },
    signal: AbortSignal,
  ): Promise<DocumentTextSaveResult>;
}

export interface GenericFilePreviewPort {
  load(
    source: SourceReference,
    signal: AbortSignal,
    view?: SpreadsheetView,
  ): Promise<GenericFilePreview>;
}

/** Why a dropped file did not open in place. */
type ExternalFileRefusal = 'copy-required' | 'directory' | 'no-project' | 'unavailable';

/** What one file dropped on the document pane resolved to: a read grant for
 *  a file outside the project, the project's own path when the file already
 *  lives there, or a refusal. */
export type ExternalFileOpening =
  | { kind: 'external'; source: SourceReference }
  /** A project file: the window's own, or another registered project's
   *  (`folderPath`), which opens read-only as that project's. */
  | { kind: 'project'; path: string; folderPath?: string }
  | { kind: 'refused'; name: string; reason: ExternalFileRefusal };

/** Files the reader dropped on the document pane to read without copying. */
export interface ExternalFilePort {
  /** False in the web build, where a dropped file has no location on disk. */
  readonly available: boolean;
  open(file: File): Promise<ExternalFileOpening>;
  reveal(source: SourceReference, signal: AbortSignal): Promise<void>;
  /** Drops the read grant once nothing shows the file any more. */
  revoke(source: SourceReference): Promise<void>;
}

interface SourceDocumentAsset {
  encoding?: string;
  kind: 'source';
  url: string;
  version: string;
}

export interface DocxDocumentAsset {
  kind: 'docx';
  url: string;
  version: string;
}

export interface MediaDocumentAsset {
  kind: 'media';
  url: string;
  version: string;
}

export type DocumentAsset = DocxDocumentAsset | MediaDocumentAsset | SourceDocumentAsset;

export interface DocumentAssetPort {
  assetUrl?(source: SourceReference): string | null;
  load(source: SourceReference, signal: AbortSignal): Promise<DocumentAsset>;
  loadImagePreview?(url: string, signal: AbortSignal): Promise<Blob>;
}

export interface DocxPreview {
  css?: string;
  html: string;
}

export interface DocxPreviewPort {
  load(resource: DocxDocumentAsset, signal: AbortSignal): Promise<DocxPreview>;
}

export interface PptxPreviewPort {
  load(source: SourceReference, signal: AbortSignal): Promise<PptxPreview>;
  mediaUrl(source: SourceReference, entry: string, version: string): string;
}

export interface MediaTranscriptPort {
  load(source: SourceReference, signal: AbortSignal): Promise<MediaTranscriptState>;
  start(source: SourceReference, signal: AbortSignal): Promise<MediaTranscriptState>;
  cancel(source: SourceReference, signal: AbortSignal): Promise<void>;
  downloadModel(signal: AbortSignal): Promise<SpeechModelStatus>;
  saveAsMarkdown(source: SourceReference, signal: AbortSignal): Promise<{ path: string }>;
}

export interface DocumentQueryScope {
  cancel(): Promise<void>;
  remove(): void;
  replaceSource(source: DocumentTextSource): void;
}

export interface DocumentWindowLifecyclePort {
  onSyncCheck?(handler: (subject: { root: string; path: string | null }) => boolean): () => void;
  onPrepareContextRelease(
    handler: (reason: WindowReleaseReason) => boolean | Promise<boolean>,
    options?: { interactive?: boolean; onCancel?: () => void },
  ): () => void;
}

/** Trusted native input presence; sandboxed documents cannot emit this signal. */
export type SubscribeDocumentInput = (
  handler: (kind: 'keyboard' | 'pointer') => void,
) => () => void;

/** What one Markdown file held before an Agent turn, kept by the host so the
 *  reader can review the turn inside the document. `afterVersion` is the
 *  version the turn left on disk; a file that moved on since then is no longer
 *  the text the turn produced. */
export interface DocumentTurnChange {
  readonly afterVersion: string;
  readonly before: string;
  readonly source: SourceReference;
  readonly turnId: string;
}

export interface DocumentTurnChangesPort {
  /** The file's text from before `turnId`. Refused `expired` once the host
   *  no longer holds that turn or that file in it. */
  load(
    request: { source: SourceReference; turnId: string },
    signal: AbortSignal,
  ): Promise<DocumentTurnChange>;
}

export type DocumentTurnChangesError = FeatureError<'expired'>;
export const DocumentTurnChangesError = featureErrorClass<'expired'>('DocumentTurnChangesError');

export type DocumentSourceFailureKind = FeatureFailureKind<
  'unsupported-encoding' | 'missing' | 'too-large'
>;

export type DocumentSourceError = FeatureError<'unsupported-encoding' | 'missing' | 'too-large'>;
export const DocumentSourceError = featureErrorClass<
  'unsupported-encoding' | 'missing' | 'too-large'
>('DocumentSourceError');

export type DelimitedTableFailureKind = FeatureFailureKind<'missing'>;

export type DelimitedTableError = FeatureError<'missing'>;
export const DelimitedTableError = featureErrorClass<'missing'>('DelimitedTableError');

export type GenericFilePreviewFailureKind = FeatureFailureKind<'not-generic' | 'missing'>;

export type GenericFilePreviewError = FeatureError<'not-generic' | 'missing'>;
export const GenericFilePreviewError = featureErrorClass<'not-generic' | 'missing'>(
  'GenericFilePreviewError',
);

export type DocumentAssetFailureKind = FeatureFailureKind<'missing' | 'unsupported-encoding'>;

export type DocumentAssetError = FeatureError<'missing' | 'unsupported-encoding'>;
export const DocumentAssetError = featureErrorClass<'missing' | 'unsupported-encoding'>(
  'DocumentAssetError',
);

export type ImagePreviewFailureKind = FeatureFailureKind<
  'corrupt' | 'missing' | 'missing-codec' | 'timeout' | 'too-large'
>;

export type ImagePreviewError = FeatureError<
  'corrupt' | 'missing' | 'missing-codec' | 'timeout' | 'too-large'
>;
export const ImagePreviewError = featureErrorClass<
  'corrupt' | 'missing' | 'missing-codec' | 'timeout' | 'too-large'
>('ImagePreviewError');

export type DocxPreviewFailureKind = FeatureFailureKind<'encrypted' | 'timeout'>;

export type DocxPreviewError = FeatureError<'encrypted' | 'timeout'>;
export const DocxPreviewError = featureErrorClass<'encrypted' | 'timeout'>('DocxPreviewError');

export type PptxPreviewFailureKind = FeatureFailureKind<'missing'>;

export type PptxPreviewError = FeatureError<'missing'>;
export const PptxPreviewError = featureErrorClass<'missing'>('PptxPreviewError');

type MediaTranscriptFailureKind = FeatureFailureKind<
  'missing' | 'unsupported' | 'model-not-ready' | 'unavailable'
>;

export type MediaTranscriptError = FeatureError<MediaTranscriptFailureKind>;
export const MediaTranscriptError =
  featureErrorClass<MediaTranscriptFailureKind>('MediaTranscriptError');

export type DocumentSaveFailureKind = FeatureFailureKind<'conflict' | 'missing' | 'too-large'>;

/** The only failure that carries state: a conflict reports the version the
 *  server holds so the editor can offer an overwrite against a known base. */
export class DocumentSaveError extends FeatureError<'conflict' | 'missing' | 'too-large'> {
  readonly currentVersion: string | null;

  constructor(
    kind: DocumentSaveFailureKind,
    message: string,
    options?: ErrorOptions & { currentVersion?: string | null | undefined },
  ) {
    super('DocumentSaveError', kind, message, options);
    this.currentVersion = options?.currentVersion ?? null;
  }
}
