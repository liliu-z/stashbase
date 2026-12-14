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
  /** The indexer emits an absolute POSIX source path here; the search route
   *  remaps it to a folder-relative display path before responding, so the
   *  renderer never sees the absolute spelling. */
  fileName: string;
  /** Owning member folder root (absolute) and folder-relative visible path.
   *  Present on project search responses so a caller opens a hit in
   *  its own folder identity without splitting `fileName` against roots. */
  folder?: string;
  path?: string;
  chunkIndex: number;
  /** Indexed chunk body — already heading-prefixed for markdown / html. */
  content: string;
  /** Heading breadcrumb (`A › B › C`), or empty if the chunker didn't tag one. */
  heading: string;
  /** 1-based source-line offsets — useful for "jump to line N" UX. */
  startLine?: number;
  endLine?: number;
  /** For hits remapped from a PDF-derived hidden markdown note:
   *  best-known 1-based PDF page. Present when the derived note carries
   *  page markers. */
  pdfPage?: number;
  /** For hits inside an XLSX or ODS workbook: the visible worksheet name. */
  sheet?: string;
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
