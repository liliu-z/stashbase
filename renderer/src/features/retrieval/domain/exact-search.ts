import type { SourceReference } from '@/shared/domain/source-reference';

export interface ExactSearchRange {
  readonly end: number;
  readonly start: number;
}

export interface ExactSearchMatch {
  readonly line: number;
  readonly pdfPage?: number;
  readonly sheet?: string;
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
    readonly query: string;
    readonly sheet?: string;
    readonly wholeWord: boolean;
  };
  readonly type: 'open-search-source';
}

export interface FileSearchNavigationIntent {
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
      const page = match.pdfPage;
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
      ...(occurrence.match.sheet === undefined ? {} : { sheet: occurrence.match.sheet }),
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

/** Substring-matches visible project files by filename and path without any
 *  search index. Basename prefix hits rank ahead of basename substring hits,
 *  which rank ahead of parent-path hits. */
export function matchProjectFiles(
  files: readonly SourceReference[],
  folderPath: string,
  query: string,
  limit = DEFAULT_FILE_MATCH_LIMIT,
): SourceReference[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const scored: Array<{ basename: string; rank: number; source: SourceReference }> = [];
  for (const source of files) {
    if (source.folderPath !== folderPath) continue;
    const slash = source.path.lastIndexOf('/');
    const basename = slash === -1 ? source.path : source.path.slice(slash + 1);
    const lowerBase = basename.toLowerCase();
    const lowerPath = source.path.toLowerCase();
    let rank = -1;
    if (lowerBase.startsWith(needle)) rank = 0;
    else if (lowerBase.includes(needle)) rank = 1;
    else if (lowerPath.includes(needle)) rank = 2;
    if (rank === -1) continue;
    scored.push({ basename, rank, source });
  }
  scored.sort(
    (left, right) =>
      left.rank - right.rank ||
      left.basename.localeCompare(right.basename, undefined, { sensitivity: 'base' }) ||
      left.source.path.localeCompare(right.source.path, undefined, { sensitivity: 'base' }),
  );
  return scored.slice(0, limit).map((entry) => entry.source);
}
