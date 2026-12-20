/**
 * The contract every document viewer meets.
 *
 * A format is one registry entry (see `registry.tsx`) plus one viewer module
 * that takes these props, so adding a format never means editing a chain of
 * `format === …` tests spread across the workspace.
 */
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import type { DocumentRuntime } from '@/features/documents/application/document-runtime';
import type { DocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import type {
  DelimitedTablePort,
  DocumentAssetPort,
  DocumentExportPort,
  DocumentSourcePort,
  DocxPreviewPort,
  GenericFilePreviewPort,
  MediaTranscriptPort,
  PptxPreviewPort,
} from '@/features/documents/application/ports';
import type { DocumentViewerFormat } from '@/features/documents/domain/document-format';
import type { DocumentSelection } from '@/features/documents/domain/selection';
import type { SourceReference } from '@/shared/domain/source-reference';

/** Formats that can show a preparation status row above their content. Image
 *  Image previews render the original source directly without waiting on preparation.
 *  image viewer has no row. */
export type PreparationSlotFormat = Extract<DocumentViewerFormat, 'docx' | 'pdf'>;

/** Formats whose preparation is promoted the moment a tab opens them. */
export type PreparedOnOpenFormat = Extract<DocumentViewerFormat, 'docx' | 'pdf'>;

export interface DocumentNavigationTarget {
  anchor?: string | undefined;
  phrase?: string | undefined;
  source: SourceReference;
}

export interface HtmlVideoExport {
  data: ArrayBuffer;
  filename: string;
  mimeType: string;
  subdir?: string | undefined;
}

/** Every service a viewer may be handed. No viewer is handed all of them:
 *  each registry entry names the ones its viewer takes, and that list is what
 *  the viewer's props are checked against. Ports stay injected so no viewer
 *  picks its own adapter, and the navigation callbacks stay the workspace's. */
export interface DocumentViewerServices {
  assetApi: DocumentAssetPort;
  docxPreviewApi: DocxPreviewPort;
  exportApi?: DocumentExportPort | undefined;
  genericPreviewApi: GenericFilePreviewPort;
  mediaTranscriptApi: MediaTranscriptPort;
  pptxPreviewApi: PptxPreviewPort;
  navigation: DocumentNavigationRuntime;
  /** Absent where no Agent sits beside the document; the surfaces that
   *  select text or cells then offer no Ask agent control. */
  onAskAgent?: ((selection: DocumentSelection) => void) | undefined;
  referencedPassages?: readonly DocumentSelection[] | undefined;
  onNavigate(target: DocumentNavigationTarget): void;
  onOpenExternal(href: string): Promise<boolean>;
  /** Saves a user-activated media export from a sandboxed HTML page into the
   *  open project beside the page, returning the saved project-relative path. */
  onSaveHtmlExport?:
    | ((source: SourceReference, file: HtmlVideoExport) => Promise<string | null>)
    | undefined;
  onOpenPrepared?: ((source: SourceReference, format: PreparedOnOpenFormat) => void) | undefined;
  onReveal(source: SourceReference, signal: AbortSignal): Promise<void>;
  renderPreparation?:
    | ((source: SourceReference, format: PreparationSlotFormat) => ReactNode)
    | undefined;
  /** The reading-font control the Markdown surface places in its top-left
   *  corner. Composed by the app, so the preference stays Settings'. */
  renderReadingControl?: (() => ReactNode) | undefined;
  revealLabel: string;
  sourceApi: DocumentSourcePort;
  tableApi: DelimitedTablePort;
}

/** A load in flight (`error` absent) or one that refused. */
export interface DocumentViewerStatus {
  readonly error?: unknown;
  readonly name: string;
  readonly retry?: (() => void) | undefined;
}

/** The name of one service a viewer can be handed. */
export type DocumentViewerService = keyof DocumentViewerServices;

/** What every viewer is given, whatever it reads. */
interface DocumentViewerContext {
  active: boolean;
  format: DocumentViewerFormat;
  name: string;
  runtime: DocumentRuntime;
  /** This format's own loading and failure panel. */
  status(status: DocumentViewerStatus): ReactNode;
}

/** One viewer's props: the context every viewer gets, plus exactly the
 *  services its registry entry names. A viewer that reaches for a service its
 *  entry did not name has no such prop, so the entry fails to compile. */
export type DocumentViewerProps<Service extends DocumentViewerService = DocumentViewerService> =
  DocumentViewerContext & Pick<DocumentViewerServices, Service>;

/** A viewer is a function of its props, not a class: that is what lets an
 *  entry that takes four services sit in a registry typed over all of them. */
type DocumentViewer<Service extends DocumentViewerService = DocumentViewerService> = (
  props: DocumentViewerProps<Service>,
) => ReactNode;

export interface DocumentViewerEntry<
  Service extends DocumentViewerService = DocumentViewerService,
> {
  readonly component: DocumentViewer<Service>;
  /** The viewer claims a find controller once its content is on screen. */
  readonly find: boolean;
  readonly icon: (path: string) => LucideIcon;
  /** The viewer publishes a heading outline. */
  readonly outline: boolean;
  /** The services this viewer takes. Naming them is what narrows its props. */
  readonly services: readonly Service[];
  readonly status: (status: DocumentViewerStatus) => ReactNode;
}

export type DocumentViewerRegistry = Readonly<Record<DocumentViewerFormat, DocumentViewerEntry>>;
