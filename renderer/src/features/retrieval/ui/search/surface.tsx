/**
 * The workspace keyword search surface. Searches visible project filenames
 * alongside direct keyword grep across file contents.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { CommandItem, CommandList } from '@/components/ui/command-menu';
import { InputField, InputGroup } from '@/components/ui/input-group';
import {
  failureMessage,
  retrievalFailure,
} from '@/features/retrieval/application/failure-messages';
import {
  ExactSearchError,
  type ExactSearchPort,
  type IndexDecisionPort,
} from '@/features/retrieval/application/ports';
import { retrievalQueryKeys } from '@/features/retrieval/application/queries';
import {
  MAX_EXACT_SEARCH_QUERY_CHARS,
  matchProjectFiles,
  type SearchNavigationIntent,
} from '@/features/retrieval/domain/exact-search';
import {
  indexWarningNotice,
  preparationReadinessLine,
  type PreparationCounts,
} from '@/features/retrieval/domain/search-notices';
import { useDebouncedQuery } from '@/features/retrieval/hooks/use-debounced-query';
import { useIndexDecisions } from '@/features/retrieval/hooks/use-index-decisions';
import {
  IndexWarningNotice,
  PreparationReadinessNotice,
} from '@/features/retrieval/ui/readiness-notices';
import type { PreparationPause } from '@/shared/domain/folder-index-status';
import type { SourceReference } from '@/shared/domain/source-reference';
import { listNavigationTarget } from '@/shared/utils/list-cursor';

import { EXACT_DELAY_MS, exactSearchLane, type SearchRowsView } from './exact-backend';
import { rowLabel, SourceName } from './row';
import { FooterNote, SearchFailure, StatusLine } from './status-line';

const RESULT_PAGE_SIZE = 6;
const INPUT_LABEL = 'Search current workspace';
const NO_FILES: readonly SourceReference[] = [];

export interface SearchSurfaceProps {
  active: boolean;
  decisionApi: IndexDecisionPort;
  delayMs?: number;
  exactApi: ExactSearchPort;
  /** Visible files in the active project, used for instant filename matches
   *  alongside keyword content search. */
  files?: readonly SourceReference[];
  focusRevision: number;
  folderPath: string;
  indexWarning: string | null;
  onContinuePreparation?: (() => void) | undefined;
  onNavigate(intent: SearchNavigationIntent): Promise<boolean>;
  preparation: PreparationCounts;
  preparationPause?: PreparationPause | null | undefined;
  preparationPending?: boolean | undefined;
  /** Visible sources already searchable, for the preparation line. */
  readyCount: number;
}

export function SearchSurface({
  active,
  decisionApi,
  delayMs = EXACT_DELAY_MS,
  exactApi,
  files = NO_FILES,
  focusRevision,
  folderPath,
  indexWarning,
  onContinuePreparation,
  onNavigate,
  preparation,
  preparationPause = null,
  preparationPending = false,
  readyCount,
}: SearchSurfaceProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [navigationFailure, setNavigationFailure] = useState(false);
  const inputGroup = useRef<HTMLDivElement | null>(null);
  const resultsId = useId();
  const filesGroupId = useId();
  const contentGroupId = useId();
  const trimmedQuery = query.trim();
  const queryTooLong = trimmedQuery.length > MAX_EXACT_SEARCH_QUERY_CHARS;
  const decisions = useIndexDecisions(decisionApi, folderPath);

  const fileHits = useMemo(
    () => (trimmedQuery && !queryTooLong ? matchProjectFiles(files, folderPath, trimmedQuery) : []),
    [files, folderPath, queryTooLong, trimmedQuery],
  );

  const lane = useMemo(() => {
    if (!trimmedQuery || queryTooLong) return null;
    return exactSearchLane(exactApi, folderPath, trimmedQuery);
  }, [exactApi, folderPath, queryTooLong, trimmedQuery]);
  const run = useDebouncedQuery({
    active,
    cancelKey: retrievalQueryKeys.all,
    delayMs,
    lane,
  });

  const rows = lane === null ? null : (run.data ?? null);
  const searching = lane !== null && (run.isSettling || run.isFetching);
  const contentCount = !searching && rows ? rows.count : 0;
  const fileCount = fileHits.length;
  const count = fileCount + contentCount;
  const notice = indexWarningNotice(indexWarning);
  const preparationLine = preparationReadinessLine(preparation, readyCount, preparationPause);

  const [prevReset, setPrevReset] = useState({ data: run.data, folderPath, query });
  if (
    prevReset.folderPath !== folderPath ||
    prevReset.query !== query ||
    prevReset.data !== run.data
  ) {
    setPrevReset({ data: run.data, folderPath, query });
    setActiveIndex(0);
    setNavigationFailure(false);
  }

  if (searching && navigationFailure) setNavigationFailure(false);

  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => inputGroup.current?.querySelector('input')?.focus());
    return () => cancelAnimationFrame(frame);
  }, [active, focusRevision]);

  const navigate = async (intent: SearchNavigationIntent) => {
    setNavigationFailure(false);
    try {
      if (await onNavigate(intent)) return;
    } catch {
      // The local recovery below intentionally excludes filesystem details.
    }
    setNavigationFailure(true);
  };

  const open = (index: number) => {
    if (index < fileCount) {
      const source = fileHits[index];
      if (source) void navigate({ source, type: 'open-search-file' });
      return;
    }
    const intent = rows?.intent(index - fileCount) ?? null;
    if (intent) void navigate(intent);
  };

  const openRef = useRef(open);
  openRef.current = open;
  const resultItems = useMemo(() => {
    const openRow = (index: number) => openRef.current(index);
    const contentView: SearchRowsView = {
      activeIndex: -1,
      onOpen: (index) => openRow(fileCount + index),
      rowId: (index) => `${resultsId}-${fileCount + index}`,
    };
    return (
      <>
        {fileCount > 0 && (
          <div aria-labelledby={filesGroupId} role="group">
            <div
              className="flex items-center justify-between px-3 pt-2 pb-1 text-ui-10 font-medium tracking-wide text-muted-foreground uppercase"
              id={filesGroupId}
            >
              <span>Files</span>
              <span className="tabular-nums">{fileCount}</span>
            </div>
            {fileHits.map((source, index) => (
              <CommandItem
                aria-label={rowLabel(source.path)}
                className="h-auto min-h-8 py-1.5"
                id={`${resultsId}-${index}`}
                key={`${source.folderPath}\u0000${source.path}`}
                onClick={() => openRow(index)}
              >
                <SourceName path={source.path} />
              </CommandItem>
            ))}
          </div>
        )}
        {contentCount > 0 && rows && (
          <div aria-labelledby={contentGroupId} role="group">
            {fileCount > 0 && (
              <div
                className="flex items-center justify-between px-3 pt-3 pb-1 text-ui-10 font-medium tracking-wide text-muted-foreground uppercase"
                id={contentGroupId}
              >
                <span>Content</span>
                <span className="tabular-nums">{contentCount}</span>
              </div>
            )}
            {rows.render(contentView)}
          </div>
        )}
        {lane && searching && fileCount > 0 && <StatusLine>Searching content…</StatusLine>}
      </>
    );
  }, [
    contentCount,
    contentGroupId,
    fileCount,
    fileHits,
    filesGroupId,
    lane,
    resultsId,
    rows,
    searching,
  ]);

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && run.isSettling && fileCount === 0) {
      event.preventDefault();
      run.submit();
      return;
    }
    if (count === 0) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      open(activeIndex);
      return;
    }
    const target = listNavigationTarget(event.key, {
      activeIndex,
      count,
      pageSize: RESULT_PAGE_SIZE,
    });
    if (target === null) return;
    event.preventDefault();
    setActiveIndex(target);
  };

  return (
    <section aria-label="Exact workspace search" className="flex h-full min-h-0 flex-col">
      {/* p-2: the 8px above the field is the same step the tree region's own
       *  group keeps above its first row, so Files, Document outline and
       *  Search all start on one line under the navigator's strip. The 8px at
       *  the sides puts the magnifier on the sidebar's shared 16px glyph
       *  column, level with the tree's file glyphs. */}
      <div className="shrink-0 p-2">
        <InputGroup className="w-full gap-0" ref={inputGroup} size="compact">
          <InputField
            aria-activedescendant={count > activeIndex ? `${resultsId}-${activeIndex}` : undefined}
            aria-autocomplete="list"
            aria-controls={count > 0 ? resultsId : undefined}
            aria-expanded={count > 0}
            aria-keyshortcuts="Meta+Shift+F Control+Shift+F"
            autoComplete="off"
            label={INPUT_LABEL}
            labelHidden
            onChange={setQuery}
            onKeyDown={onInputKeyDown}
            placeholder="Search"
            resting="outline"
            role="combobox"
            spellCheck={false}
            value={query}
          />
        </InputGroup>
      </div>

      {notice && (
        <IndexWarningNotice
          error={decisions.error}
          notice={notice}
          onDecision={decisions.run}
          pendingAction={decisions.pendingAction}
        />
      )}

      {preparationLine && (
        <PreparationReadinessNotice
          line={preparationLine}
          onAction={onContinuePreparation}
          pendingAction={preparationPending}
        />
      )}

      {queryTooLong && <SearchFailure message={failureMessage('query-too-long')} />}

      {lane && searching && fileCount === 0 && <StatusLine>Searching…</StatusLine>}

      {lane && !searching && run.isError && (
        <SearchFailure
          message={retrievalFailure(run.error).message}
          onRetry={
            run.error instanceof ExactSearchError && run.error.kind === 'query-too-long'
              ? undefined
              : run.refetch
          }
        />
      )}

      {lane && !searching && run.isSuccess && count === 0 && (
        <StatusLine>
          {rows?.note ? 'No matches in the content searched.' : 'No exact matches.'}
        </StatusLine>
      )}

      {count > 0 && (
        <CommandList
          activeIndex={activeIndex}
          aria-label="Keyword search results"
          className="max-h-none min-h-0 flex-1"
          id={resultsId}
          onActiveIndexChange={setActiveIndex}
        >
          {resultItems}
        </CommandList>
      )}

      {rows && !searching && rows.note && <FooterNote tone="muted">{rows.note}</FooterNote>}

      {navigationFailure && (
        <FooterNote tone="error">
          Could not open this source. Your current document remains available.
        </FooterNote>
      )}
    </section>
  );
}
