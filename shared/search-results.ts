/**
 * Search result shapes returned to the renderer. The filter vocabulary a
 * request carries lives in `search-types.ts`; this file is what comes back.
 *
 * `SearchHit` is the flat project/MCP hit with optional source locators.
 * Keyword search for the renderer returns character ranges within specific
 * lines, which is what lets the renderer highlight in place.
 */
import type { z } from 'zod';
import type { exactSearchResponseSchema } from './protocols/http/search.ts';

export interface SearchHit {
  /** Absolute POSIX source path of the visible project file. */
  fileName: string;
  /** Owning member folder root (absolute) and folder-relative visible path.
   *  Present on project search responses so a caller opens a hit in
   *  its own folder identity without splitting `fileName` against roots. */
  folder?: string;
  path?: string;
  /** Kept for response compatibility; sequential 0-based index within the hit list. */
  chunkIndex: number;
  /** Matched line snippet. */
  content: string;
  /** Worksheet name for spreadsheet hits, or empty string. */
  heading: string;
  /** 1-based line offset in `read_file` output (source line for text/HTML/CSV,
   *  derived Markdown/HTML line for PDF/DOCX/XLSX/ODS). */
  startLine?: number;
  endLine?: number;
  /** For hits remapped from a PDF-derived hidden markdown note:
   *  best-known 1-based PDF page. Present when the derived note carries
   *  page markers. */
  pdfPage?: number;
  /** For hits inside a PPTX presentation: 1-based slide number. */
  slide?: number;
  /** For hits inside an XLSX or ODS workbook: the visible worksheet name. */
  sheet?: string;
  /** For hits inside an XLSX or ODS workbook: 1-based worksheet row number. */
  sheetRow?: number;
  /** A1 range to pass to read_file together with sheet. */
  range?: string;
  /** For hits inside a transcribed audio/video recording: start offset in ms. */
  timestampMs?: number;
  /** Kept for response compatibility; keyword hits carry 0. */
  score: number;
}

/** A filename/path match returned alongside keyword content hits. */
export interface ProjectFileMatch {
  fileName: string;
  folder: string;
  path: string;
}

/** One keyword-hit file from an explicit Folder query, as the
 *  `/api/keyword-search` response carries it. `folder` retains the selected
 *  member identity so a caller can open the result directly. */
export type ProjectKeywordFile = z.infer<typeof exactSearchResponseSchema>['files'][number];

/** The folder-local hit file keyword search produces, before the route
 *  stamps the member folder on it. */
export type KeywordHitFile = Omit<ProjectKeywordFile, 'folder'>;
