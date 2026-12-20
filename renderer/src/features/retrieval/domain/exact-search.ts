/**
 * Domain types and matching/navigation helpers for direct keyword search
 * across a single project's files and content.
 */
import { rankFilePaths } from '@/contracts/file-match';
import type { SourceReference } from '@/shared/domain/source-reference';

/** Maximum trimmed query length accepted by keyword search. */
export const MAX_EXACT_SEARCH_QUERY_CHARS = 4096;

export interface ExactSearchRange {
  readonly end: number;
  readonly start: number;
}

export interface ExactSearchMatch {
  readonly line: number;
  readonly pdfPage?: number;
  readonly slide?: number;
  readonly sheet?: string;
  readonly column?: number;
  readonly timestampMs?: number;
  readonly ranges: readonly ExactSearchRange[];
  readonly text: string;
}

export interface ExactSearchFile {
  readonly id: string;
  readonly matches: readonly ExactSearchMatch[];
  readonly source: SourceReference;
  readonly totalMatches: number;
}

export interface ExactSearchResult {
  readonly files: readonly ExactSearchFile[];
  readonly skippedUnpreparedCount?: number;
  readonly totalMatches: number;
  readonly truncated: boolean;
}

export interface ExactSearchRequest {
  readonly caseSensitive: boolean;
  readonly folderPath: string;
  readonly query: string;
  readonly wholeWord: boolean;
}

export interface ExactSearchNavigationIntent {
  readonly source: SourceReference;
  readonly target: {
    readonly caseSensitive: boolean;
    readonly line: number;
    readonly occurrenceIndex: number;
    readonly pageOccurrenceIndex?: number;
    readonly pdfPage?: number;
    readonly slide?: number;
    readonly query: string;
    readonly sheet?: string;
    readonly column?: number;
    readonly timestampMs?: number;
    readonly wholeWord: boolean;
  };
  readonly type: 'open-search-source';
}

interface FileSearchNavigationIntent {
  readonly source: SourceReference;
  readonly type: 'open-search-file';
}

export type SearchNavigationIntent = ExactSearchNavigationIntent | FileSearchNavigationIntent;

export interface ExactSearchOccurrence {
  readonly file: ExactSearchFile;
  readonly id: string;
  readonly match: ExactSearchMatch;
  readonly occurrenceIndex: number;
  readonly pageOccurrenceIndex?: number;
  readonly range: ExactSearchRange;
}

export interface ExactSearchSegment {
  readonly highlighted: boolean;
  readonly offset: number;
  readonly text: string;
}

export function exactSearchFileId(source: SourceReference): string {
  return `${source.folderPath}\u0000${source.path}`;
}

export function exactSearchOccurrences(file: ExactSearchFile): ExactSearchOccurrence[] {
  let occurrenceIndex = 0;
  const byPage = new Map<number, number>();
  return file.matches.flatMap((match, matchIndex) =>
    match.ranges.map((range, rangeIndex) => {
      const page = match.pdfPage ?? match.slide;
      let pageOccurrenceIndex: number | undefined;
      if (page !== undefined) {
        pageOccurrenceIndex = byPage.get(page) ?? 0;
        byPage.set(page, pageOccurrenceIndex + 1);
      }
      return {
        file,
        id: `${file.id}\u0000${matchIndex}\u0000${rangeIndex}`,
        match,
        occurrenceIndex: occurrenceIndex++,
        ...(pageOccurrenceIndex === undefined ? {} : { pageOccurrenceIndex }),
        range,
      };
    }),
  );
}

export function exactSearchNavigationIntent(
  occurrence: ExactSearchOccurrence,
  request: ExactSearchRequest,
): ExactSearchNavigationIntent {
  return {
    source: occurrence.file.source,
    target: {
      caseSensitive: request.caseSensitive,
      line: occurrence.match.line,
      occurrenceIndex: occurrence.occurrenceIndex,
      ...(occurrence.pageOccurrenceIndex === undefined
        ? {}
        : { pageOccurrenceIndex: occurrence.pageOccurrenceIndex }),
      ...(occurrence.match.pdfPage === undefined ? {} : { pdfPage: occurrence.match.pdfPage }),
      ...(occurrence.match.slide === undefined ? {} : { slide: occurrence.match.slide }),
      ...(occurrence.match.column === undefined ? {} : { column: occurrence.match.column }),
      ...(occurrence.match.sheet === undefined ? {} : { sheet: occurrence.match.sheet }),
      ...(occurrence.match.timestampMs === undefined
        ? {}
        : { timestampMs: occurrence.match.timestampMs }),
      query: request.query,
      wholeWord: request.wholeWord,
    },
    type: 'open-search-source',
  };
}

export function exactSearchSegments(
  text: string,
  ranges: readonly ExactSearchRange[],
): ExactSearchSegment[] {
  const normalized = ranges
    .map(({ start, end }) => ({ start: Math.max(0, start), end: Math.min(text.length, end) }))
    .filter(({ start, end }) => end > start && start < text.length);
  const ordered: Array<{ end: number; start: number }> = [];
  for (const range of normalized) {
    const insertion = ordered.findIndex(
      (current) =>
        range.start < current.start || (range.start === current.start && range.end < current.end),
    );
    if (insertion === -1) ordered.push(range);
    else ordered.splice(insertion, 0, range);
  }
  const segments: ExactSearchSegment[] = [];
  let cursor = 0;
  for (const range of ordered) {
    const start = Math.max(cursor, range.start);
    if (start > cursor) {
      segments.push({ highlighted: false, offset: cursor, text: text.slice(cursor, start) });
    }
    if (range.end > start) {
      segments.push({ highlighted: true, offset: start, text: text.slice(start, range.end) });
      cursor = range.end;
    }
  }
  if (cursor < text.length) {
    segments.push({ highlighted: false, offset: cursor, text: text.slice(cursor) });
  }
  return segments.length > 0 ? segments : [{ highlighted: false, offset: 0, text }];
}

const DEFAULT_FILE_MATCH_LIMIT = 20;

/** Matches visible project files by filename and path using the shared
 *  filename matcher (exact, prefix, substring, normalized compact text, and
 *  word-initials acronyms) without any search index. */
export function matchProjectFiles(
  files: readonly SourceReference[],
  folderPath: string,
  query: string,
  limit = DEFAULT_FILE_MATCH_LIMIT,
): SourceReference[] {
  const scoped = files.filter((source) => source.folderPath === folderPath);
  return rankFilePaths(scoped, (source) => source.path, query, { limit });
}
