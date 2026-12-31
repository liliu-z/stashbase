/**
 * Where a reader is taken inside a document: the anchor a link named, or the
 * search occurrence a result pointed at. The location is a value the history
 * keeps beside a source, so it lives here rather than with the Find runtime
 * that eventually delivers it.
 */

export interface FindOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
}

/** Why a document is searched on open, which decides how its notices read:
 *  a search result's occurrence, or a passage an Agent reply cited. */
export type DocumentSearchPurpose = 'match' | 'passage';

export interface DocumentSearchTarget extends FindOptions {
  line?: number;
  occurrenceIndex: number;
  /** 0-based index of this occurrence within `pdfPage` or `slide` when navigating a paged hit. */
  pageOccurrenceIndex?: number;
  pdfPage?: number;
  /** 1-based slide number when a search hit lives inside a PPTX presentation. */
  slide?: number;
  /** Absent means a search result's match. */
  purpose?: DocumentSearchPurpose;
  query: string;
  /** Ask Agent snapshots contain Markdown, unlike a reply's text citation. */
  quoteFormat?: 'markdown';
  /** Worksheet name when a search hit lives inside an XLSX/ODS workbook. */
  sheet?: string;
  column?: number;
  /** Playback offset in milliseconds when a search hit lives inside a transcribed recording. */
  timestampMs?: number;
}

import type { PassageLocation } from '@/shared/domain/passage';

/** A cited passage: its first occurrence, found as the reader would type it,
 *  scoped to its PDF page or PPTX slide when known. */
export function passageSearchTarget(
  phrase: string,
  quoteFormat?: 'markdown',
  location?: PassageLocation,
): DocumentSearchTarget {
  return {
    caseSensitive: false,
    occurrenceIndex: 0,
    ...(location?.pdfPage !== undefined ? { pdfPage: location.pdfPage } : {}),
    purpose: 'passage',
    ...(quoteFormat ? { quoteFormat } : {}),
    query: phrase,
    ...(location?.slide !== undefined ? { slide: location.slide } : {}),
    wholeWord: false,
  };
}

/** The place inside a document an open lands on. Both absent means the top. */
export interface DocumentLocation {
  scroll?: { top: number; left: number };
  anchor?: string;
  search?: DocumentSearchTarget;
}
