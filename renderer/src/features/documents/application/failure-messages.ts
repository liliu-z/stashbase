/**
 * One reader-facing sentence per documents failure family.
 *
 * Views ask a family for the sentence a `kind` deserves instead of carrying
 * their own English. A refusal's own message never reaches the reader — a
 * transport sentence is a diagnostic, not a recovery — so the kind alone
 * selects the line, and an unrecognised rejection falls through to the family's
 * `unavailable` one. Every map covers its whole ladder, so adding a kind fails
 * the build here rather than silently showing the wrong recovery.
 */
import { HtmlDataError } from '@/features/documents/domain/html-data';
import { JsonEditError } from '@/features/documents/domain/json-edit';
import type { RevisionRefusal } from '@/features/documents/domain/revision';
import {
  readFailure,
  type FailureView,
  type FeatureFailureKind,
} from '@/shared/domain/feature-error';

import type { TurnChangeReviewFailure } from './open-revision';
import type {
  DelimitedTableFailureKind,
  DocumentAssetFailureKind,
  DocumentExportFailureKind,
  DocumentExportWarning,
  DocumentSaveFailureKind,
  DocumentSourceFailureKind,
  DocxPreviewFailureKind,
  GenericFilePreviewFailureKind,
  ImagePreviewFailureKind,
  PptxPreviewFailureKind,
} from './ports';

export const DOCUMENT_EXPORT_MESSAGES: Readonly<Record<DocumentExportFailureKind, string>> = {
  busy: 'Another export is already running in this window.',
  'conversion-failed': 'The document could not be converted. Its Markdown source was not changed.',
  'destination-invalid': 'Choose a regular file with the selected export extension.',
  'destination-protected': 'Choose a destination outside .git, .hg, and .stashbase metadata.',
  'destination-unwritable':
    'The destination could not be written. Close the file if it is open, and check permissions and free space.',
  'invalid-request': 'The document could not be prepared for export.',
  'too-complex': 'The Markdown is too deeply nested or complex to export safely.',
  'too-large': 'This document exceeds the 8 MB export limit. Split or shorten it, then try again.',
  unauthorized: 'This window can no longer export documents.',
  unavailable: 'Document export is unavailable. Try again after restarting StashBase.',
};

const WARNING_LABELS: Readonly<Record<DocumentExportWarning['kind'], string>> = {
  'image-remote-skipped': 'remote image',
  'image-missing-skipped': 'missing image',
  'image-unsupported-skipped': 'unsupported image',
  'image-invalid-skipped': 'unreadable image',
  'image-too-large-skipped': 'oversized image',
};

export function formatDocumentExportWarnings(
  warnings: readonly DocumentExportWarning[],
): string | null {
  const first = warnings[0];
  if (!first) return null;
  if (warnings.length === 1) {
    return `Skipped 1 ${WARNING_LABELS[first.kind]} (${first.target}).`;
  }
  const preview = warnings
    .slice(0, 2)
    .map((item) => item.target)
    .join(', ');
  const rest = warnings.length > 2 ? `, and ${warnings.length - 2} more` : '';
  return `Skipped ${warnings.length} images (${preview}${rest}).`;
}

/** A family's whole ladder, mapped to the one sentence each kind reads as. */
export type FailureMessages<Extra extends string = never> = Readonly<
  Record<FeatureFailureKind<Extra>, string>
>;

export const DOCUMENT_SOURCE_MESSAGES: Readonly<Record<DocumentSourceFailureKind, string>> = {
  missing: 'The source file is missing. Open work is still available; restore the file and retry.',
  'invalid-response': 'The document could not be loaded. Your source file has not been changed.',
  'scope-lost': 'That project is no longer available in this window.',
  'too-large':
    'This file exceeds the 8 MB text limit and cannot be opened in the editor. Split or trim it externally to edit it in StashBase.',
  unauthorized: 'This window can no longer open that document.',
  unavailable: 'The document could not be loaded. Your source file has not been changed.',
  'unsupported-encoding':
    'This file is not text StashBase can decode. Its bytes have not been changed.',
};

export const DOCUMENT_SAVE_MESSAGES: Readonly<Record<DocumentSaveFailureKind, string>> = {
  // The draft's destination is gone, which is a standing condition rather than
  // a write to repeat. The sentence names the risk and leaves the way out to
  // the action beside it.
  missing: 'The source file is gone, so this draft is not being saved.',
  conflict:
    'The file changed on disk, but its newer version could not be loaded. Retry to compare both versions.',
  'invalid-response': 'The document could not be saved. Your changes are still available.',
  'scope-lost':
    'That project is no longer available in this window, so the document was not saved.',
  'too-large':
    'This document exceeds the 8 MB text limit and was not saved. Shorten or split it into smaller files, then save again.',
  unauthorized: 'This window can no longer save documents. Your changes are still available.',
  unavailable: 'The document could not be saved. Your changes are still available.',
};

/** Overwriting keeps both versions, so its wording differs from a plain save. */
export const DOCUMENT_OVERWRITE_MESSAGES: Readonly<Record<DocumentSaveFailureKind, string>> = {
  missing: 'The source file is missing. Open work is still available; restore the file and retry.',
  conflict: 'The document could not be overwritten. Both versions are still available.',
  'invalid-response': 'The document could not be overwritten. Both versions are still available.',
  'scope-lost': 'The document could not be overwritten. Both versions are still available.',
  'too-large':
    'This document exceeds the 8 MB text limit and could not be overwritten. Shorten or split it into smaller files, then retry.',
  unauthorized: 'The document could not be overwritten. Both versions are still available.',
  unavailable: 'The document could not be overwritten. Both versions are still available.',
};

export const DELIMITED_TABLE_MESSAGES: Readonly<Record<DelimitedTableFailureKind, string>> = {
  missing: 'The source file is missing. Open work is still available; restore the file and retry.',
  'invalid-response': 'The table could not be read. Your source file has not been changed.',
  'scope-lost': 'That project is no longer available in this window.',
  unauthorized: 'This window can no longer open that file.',
  unavailable: 'The table could not be read. Your source file has not been changed.',
};

/** What a table's Copy and Ask agent say when they cannot finish. */
export const TABLE_ACTION_MESSAGES = {
  clipboard: 'StashBase could not reach the clipboard. Try copying again.',
  read: 'The selected rows could not be read. Try again.',
  tooManyToCopy: 'This selection is too large to copy. Select fewer than 200,000 cells.',
} as const;

export const DOCUMENT_ASSET_MESSAGES: Readonly<Record<DocumentAssetFailureKind, string>> = {
  missing: 'The source file is missing. Open work is still available; restore the file and retry.',
  'invalid-response': 'The file may have moved, changed, or become unavailable.',
  'scope-lost': 'That project is no longer available in this window.',
  unauthorized: 'This window can no longer open that file.',
  unavailable: 'The file may have moved, changed, or become unavailable.',
  'unsupported-encoding': DOCUMENT_SOURCE_MESSAGES['unsupported-encoding'],
};

export const IMAGE_PREVIEW_MESSAGES: Readonly<Record<ImagePreviewFailureKind, string>> = {
  corrupt:
    'This HEIC image appears to be corrupted or uses an unsupported variant. Its bytes have not been changed.',
  'invalid-response':
    'The image could not be decoded for preview. Its bytes have not been changed.',
  missing: 'The source file is missing. Open work is still available; restore the file and retry.',
  'missing-codec':
    'This system does not have an HEIC image codec installed. On Windows, install HEIF Image Extensions and HEVC Video Extensions from Microsoft Store, or open the photo in another app.',
  'scope-lost': 'That project is no longer available in this window.',
  timeout: 'Decoding this HEIC image took too long. Retry or open it in another app.',
  'too-large': 'This HEIC image is too large to preview in StashBase. Open it in another app.',
  unauthorized: 'This window can no longer open that file.',
  unavailable: 'The image may have moved, changed, or become unavailable.',
};

export const DOCX_PREVIEW_MESSAGES: Readonly<Record<DocxPreviewFailureKind, string>> = {
  encrypted:
    'This Word document is password-protected, encrypted, or uses an older Word format. Open it in Word.',
  'invalid-response': 'Unable to render this Word document directly.',
  'scope-lost': 'That project is no longer available in this window.',
  timeout: 'Document preview took too long to render.',
  unauthorized: 'This window can no longer open that document.',
  unavailable: 'Unable to render this Word document directly.',
};

export const PPTX_PREVIEW_MESSAGES: Readonly<Record<PptxPreviewFailureKind, string>> = {
  missing: 'The source file is missing. Open work is still available; restore the file and retry.',
  'invalid-response': 'This presentation could not be read. Your source file has not been changed.',
  'scope-lost': 'That project is no longer available in this window.',
  unauthorized: 'This window can no longer open that presentation.',
  unavailable: 'This presentation could not be read. Your source file has not been changed.',
};

export const GENERIC_PREVIEW_MESSAGES: Readonly<Record<GenericFilePreviewFailureKind, string>> = {
  missing: 'The source file is missing. Open work is still available; restore the file and retry.',
  'invalid-response': 'The file could not be inspected. It has not been changed.',
  'not-generic': 'This document viewer is not available yet.',
  'scope-lost': 'That project is no longer available in this window.',
  unauthorized: 'This window can no longer inspect that file.',
  unavailable: 'The file could not be inspected. It has not been changed.',
};

/** Why a turn review could not be opened on the document in front of
 *  the reader. */
export const DOCUMENT_REVISION_MESSAGES: Readonly<Record<RevisionRefusal, string>> = {
  'frontmatter-changed':
    'The earlier text has different Markdown frontmatter, which cannot be reviewed in place.',
  'no-changes': 'The earlier text matches the document already, so there is nothing to review.',
  'not-editable': 'This document cannot be revised in place.',
  'review-in-progress': 'Finish the review already open on this document first.',
  'stale-version': 'The document has changed since the turn ended.',
};

/** Why a turn's changes could not be shown inside the document the reader
 *  asked to review. The file
 *  already holds what the turn wrote. */
const TURN_CHANGE_REVIEW_MESSAGES: Readonly<
  Record<TurnChangeReviewFailure | 'outside-folder', (name: string) => string>
> = {
  expired: (name) => `The changes that turn made to ${name} are no longer available to review.`,
  'frontmatter-changed': (name) =>
    `That turn changed the frontmatter of ${name}, which cannot be reviewed in place.`,
  'no-changes': (name) =>
    `${name} matches what it held before that turn, so there is nothing to review.`,
  'not-editable': (name) => `${name} cannot be reviewed in place.`,
  'not-opened': (name) => `${name} did not open, so that turn's changes cannot be shown.`,
  'not-verified': (name) =>
    `The current text of ${name} could not be checked, so that turn's changes cannot be shown.`,
  'outside-folder': (name) => `${name} is not in the folder this window has open.`,
  'review-in-progress': (name) => `Finish the review already open on ${name} first.`,
  'stale-version': (name) =>
    `${name} changed after that turn, so its changes cannot be shown inline.`,
};

/** The sentence a reader sees when a turn review they asked for did not
 *  open. `name` is the document's own name, not a path. */
export function turnChangeReviewMessage(
  failure: TurnChangeReviewFailure | 'outside-folder',
  name: string,
): string {
  return TURN_CHANGE_REVIEW_MESSAGES[failure](name);
}

export function documentFailure<Extra extends string = never>(
  error: unknown,
  owner: string,
  messages: FailureMessages<Extra>,
): FailureView {
  return readFailure<Extra>(error, messages, { owner });
}

/** Domain refusals are authored for form readers; transport diagnostics are not. */
export function htmlDataFailureMessage(error: unknown): string {
  if (error instanceof HtmlDataError || error instanceof JsonEditError) return error.message;
  return documentFailure(error, 'DocumentSourceError', DOCUMENT_SOURCE_MESSAGES).message;
}
