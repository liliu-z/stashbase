/**
 * Keyword search request and occurrence row rendering.
 */

import type { ReactNode } from 'react';

import { CommandItem } from '@/components/ui/command-menu';
import type { ExactSearchPort } from '@/features/retrieval/application/ports';
import { retrievalQueryKeys } from '@/features/retrieval/application/queries';
import {
  exactSearchNavigationIntent,
  exactSearchOccurrences,
  exactSearchSegments,
  type ExactSearchMatch,
  type ExactSearchNavigationIntent,
  type ExactSearchOccurrence,
  type ExactSearchRequest,
  type ExactSearchResult,
} from '@/features/retrieval/domain/exact-search';
import type { DebouncedLane } from '@/features/retrieval/hooks/use-debounced-query';
import { columnLabel } from '@/shared/domain/spreadsheet';

import { rowLabel, SourceName } from './row';

export const EXACT_DELAY_MS = 160;

export interface SearchRowsView {
  readonly activeIndex: number;
  readonly onOpen: (index: number) => void;
  readonly rowId: (index: number) => string;
}

export interface SearchRows {
  readonly count: number;
  readonly intent: (index: number) => ExactSearchNavigationIntent | null;
  readonly note: string | null;
  readonly render: (view: SearchRowsView) => ReactNode;
}

interface ExactGroup {
  readonly occurrences: readonly ExactSearchOccurrence[];
  /** Row number of this group's first occurrence. */
  readonly start: number;
  readonly totalMatches: number;
}

function formatMatchTimestamp(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function matchLocation(match: ExactSearchMatch): string {
  if (match.sheet) {
    const address = match.column ? columnLabel(match.column - 1) + match.line : `Row ${match.line}`;
    return `${match.sheet} · ${address}`;
  }
  if (match.pdfPage) return `Page ${match.pdfPage}`;
  if (match.slide) return `Slide ${match.slide}`;
  if (match.timestampMs !== undefined) return formatMatchTimestamp(match.timestampMs);
  return `Line ${match.line}`;
}

function Evidence({ occurrence }: { occurrence: ExactSearchOccurrence }) {
  return (
    <span className="line-clamp-2 text-caption leading-relaxed break-words text-muted-foreground">
      {exactSearchSegments(occurrence.match.text, [occurrence.range]).map((segment) =>
        segment.highlighted ? (
          <mark className="bg-accent text-foreground" key={segment.offset}>
            {segment.text}
          </mark>
        ) : (
          <span key={segment.offset}>{segment.text}</span>
        ),
      )}
    </span>
  );
}

/** Occurrences outside the searched folder never reach the reader. */
function groupOccurrences(result: ExactSearchResult, folderPath: string): ExactGroup[] {
  const groups: ExactGroup[] = [];
  let start = 0;
  for (const file of result.files) {
    if (file.source.folderPath !== folderPath) continue;
    const occurrences = exactSearchOccurrences(file);
    if (occurrences.length === 0) continue;
    groups.push({
      occurrences,
      start,
      totalMatches: file.totalMatches,
    });
    start += occurrences.length;
  }
  return groups;
}

function exactRows(
  result: ExactSearchResult,
  request: ExactSearchRequest,
  folderPath: string,
): SearchRows {
  const groups = groupOccurrences(result, folderPath);
  const occurrences = groups.flatMap((group) => group.occurrences);
  // The host also signals truncation when a workbook or file was only partly read.
  let note = null;
  // Never display totals from a result that included another workspace.
  if (result.truncated && groups.length === result.files.length) {
    note =
      result.totalMatches > occurrences.length
        ? `Showing the first results from ${result.totalMatches.toLocaleString()} matches.`
        : 'Search incomplete. Some files or rows may not have been searched.';
  }
  return {
    count: occurrences.length,
    intent: (index) => {
      const occurrence = occurrences[index];
      return occurrence ? exactSearchNavigationIntent(occurrence, request) : null;
    },
    note,
    render: (view) =>
      groups.map((group) => {
        const first = group.occurrences[0];
        if (!first) return null;
        const groupId = `${view.rowId(group.start)}-file`;
        return (
          <div aria-labelledby={groupId} key={first.file.id} role="group">
            <div
              className="flex min-w-0 items-center gap-2 px-3 pt-2 pb-1 text-caption"
              id={groupId}
            >
              <SourceName path={first.file.source.path} />
              <span className="shrink-0 text-ui-10 text-muted-foreground tabular-nums">
                {group.totalMatches}
              </span>
            </div>
            {group.occurrences.map((occurrence, offset) => {
              const index = group.start + offset;
              const location = matchLocation(occurrence.match);
              return (
                <CommandItem
                  aria-label={rowLabel(
                    occurrence.file.source.path,
                    location,
                    occurrence.match.text.trim() || 'Matching source',
                  )}
                  className="h-auto min-h-11 items-start py-1.5 pl-9"
                  id={view.rowId(index)}
                  key={occurrence.id}
                  onClick={() => view.onOpen(index)}
                >
                  <span
                    className="mt-0.5 max-w-24 min-w-9 shrink-0 truncate text-ui-10 text-muted-foreground tabular-nums"
                    title={location}
                  >
                    {location}
                  </span>
                  <span className="min-w-0 flex-1">
                    <Evidence occurrence={occurrence} />
                  </span>
                </CommandItem>
              );
            })}
          </div>
        );
      }),
  };
}

/** Build the debounced search lane for one trimmed query. A capital letter
 *  makes the match case-sensitive. */
export function exactSearchLane(
  api: ExactSearchPort,
  folderPath: string,
  query: string,
): DebouncedLane<SearchRows> {
  const request: ExactSearchRequest = {
    caseSensitive: /[A-Z]/u.test(query),
    folderPath,
    query,
    wholeWord: false,
  };
  return {
    fetch: async (signal) => exactRows(await api.search(request, signal), request, folderPath),
    key: retrievalQueryKeys.exact(request),
  };
}
