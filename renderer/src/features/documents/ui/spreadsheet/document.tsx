/** Read-only workbook values. Worksheet selection and a virtual table keep
 *  large previews usable while preserving the source's row/column coordinates,
 *  and a selection can go to the Agent with its sheet and range. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { TabItem, TabPanel, Tabs, TabsList } from '@/components/ui/tabs';
import type { DocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import type {
  LoadSpreadsheet,
  SpreadsheetPreview,
  SpreadsheetSheet,
} from '@/features/documents/domain/generic-preview';
import {
  cellMatchesQuery,
  selectTableMatch,
  tableFindStepHandlers,
  counted,
  formulaKey,
  tableSelectionText,
} from '@/features/documents/domain/table';
import { DataGrid } from '@/features/documents/ui/table/data-grid';
import { NoticeStrip } from '@/shared/ui/notice';

import { useSheetPages } from './use-sheet-pages';

export interface SpreadsheetDocumentProps {
  load?: LoadSpreadsheet | undefined;
  active?: boolean | undefined;
  navigation?: DocumentNavigationRuntime | undefined;
  /** Binds selected cells to the Agent; absent where no Agent sits beside. */
  onAskAgent?: ((text: string) => void) | undefined;
  tabId?: string | undefined;
  workbook: SpreadsheetPreview;
}

interface WorkbookMatch {
  column: number;
  row: number;
  sheet: string;
}

interface FocusedCell {
  column: number;
  nonce: number;
  row: number;
  sheet: string;
}

export function SpreadsheetDocument({
  active = true,
  load,
  navigation,
  onAskAgent,
  tabId,
  workbook,
}: SpreadsheetDocumentProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [focused, setFocused] = useState<FocusedCell | null>(null);
  const [findNotice, setFindNotice] = useState('');
  const findOwnerRef = useRef(Symbol('spreadsheet-find'));
  const matchesRef = useRef<WorkbookMatch[]>([]);
  const indexRef = useRef(-1);
  const nonceRef = useRef(0);

  useEffect(() => {
    if (!active || !navigation || !tabId) return;
    const owner = findOwnerRef.current;

    const focusMatch = (index: number) => {
      const result = selectTableMatch(matchesRef.current, index, (target) => {
        nonceRef.current += 1;
        setSelected(target.sheet);
        setFocused({
          column: target.column,
          nonce: nonceRef.current,
          row: target.row,
          sheet: target.sheet,
        });
      });
      indexRef.current = result.nextIndex;
      return { current: result.current, total: result.total };
    };

    const collectMatches = (
      query: string,
      options: { caseSensitive: boolean; wholeWord: boolean },
    ): WorkbookMatch[] => {
      const found: WorkbookMatch[] = [];
      for (const sheet of workbook.sheets) {
        for (let row = 0; row < sheet.rows.length; row += 1) {
          const cells = sheet.rows[row];
          if (!cells) continue;
          for (let column = 0; column < cells.length; column += 1) {
            if (cellMatchesQuery(cells[column] ?? '', query, options)) {
              found.push({ column, row, sheet: sheet.name });
            }
          }
        }
      }
      return found;
    };

    let search: AbortController | undefined;
    const partial = workbook.sheets.some(
      (sheet) =>
        sheet.rowCount > sheet.rows.length || sheet.columnCount > (sheet.rows[0]?.length ?? 0),
    );
    const release = navigation.claimFind(tabId, owner, {
      ...tableFindStepHandlers(indexRef, focusMatch, () => {
        search?.abort();
        setFindNotice('');
        matchesRef.current = [];
        setFocused(null);
      }),
      locateTarget(target) {
        search?.abort();
        setFindNotice('');
        const ownerSheet = workbook.sheets.find((entry) => entry.name === target.sheet);
        if (ownerSheet && target.line && target.column) {
          const row = target.line - 1 - ownerSheet.firstRow;
          const column = target.column - 1 - ownerSheet.firstColumn;
          if (
            row >= 0 &&
            row < ownerSheet.rowCount &&
            column >= 0 &&
            column < ownerSheet.columnCount
          ) {
            matchesRef.current = [{ row, column, sheet: ownerSheet.name }];
            return focusMatch(0);
          }
        }
        const found = collectMatches(target.query, target);
        matchesRef.current = found;
        if (found.length === 0) {
          // If the workbook still holds the named sheet, switch to it even when
          // the cell text shifted since the search ran.
          if (target.sheet && workbook.sheets.some((entry) => entry.name === target.sheet)) {
            setSelected(target.sheet);
          }
          indexRef.current = -1;
          return { current: 0, total: 0 };
        }
        const preferred = found.findIndex((entry) => {
          if (target.sheet && entry.sheet !== target.sheet) return false;
          if (target.line === undefined) return true;
          const candidateSheet = workbook.sheets.find(
            (candidate) => candidate.name === entry.sheet,
          );
          return (
            candidateSheet !== undefined && candidateSheet.firstRow + entry.row + 1 === target.line
          );
        });
        if (preferred >= 0) return focusMatch(preferred);
        const onSheet = target.sheet
          ? found.findIndex((entry) => entry.sheet === target.sheet)
          : -1;
        if (onSheet >= 0) return focusMatch(onSheet);
        return focusMatch(Math.min(Math.max(0, target.occurrenceIndex), found.length - 1));
      },
      setQuery(query, options) {
        search?.abort();
        setFindNotice('');
        if (load && partial && query.trim()) {
          const controller = new AbortController();
          search = controller;
          matchesRef.current = [];
          indexRef.current = -1;
          return load(
            { query, caseSensitive: options.caseSensitive, wholeWord: options.wholeWord },
            controller.signal,
          )
            .then((result) => {
              if (controller.signal.aborted) return { current: 0, total: 0 };
              const sheets = new Map(workbook.sheets.map((entry) => [entry.name, entry]));
              matchesRef.current = (result.matches ?? []).flatMap((match) => {
                const entry = sheets.get(match.sheet);
                return entry
                  ? [
                      {
                        sheet: entry.name,
                        row: match.row - entry.firstRow,
                        column: match.column - entry.firstColumn,
                      },
                    ]
                  : [];
              });
              if (result.incomplete)
                setFindNotice('Showing partial results. Try a more specific search.');
              return focusMatch(0);
            })
            .catch(() => {
              if (!controller.signal.aborted)
                setFindNotice('Could not finish searching this workbook.');
              return { current: 0, total: 0 };
            });
        }
        matchesRef.current = collectMatches(query, options);
        indexRef.current = -1;
        return focusMatch(0);
      },
    });
    return () => {
      search?.abort();
      release();
    };
  }, [active, load, navigation, tabId, workbook]);

  const sheet = workbook.sheets.find((entry) => entry.name === selected) ?? workbook.sheets[0];
  if (!sheet) {
    return (
      <p className="p-6 text-caption text-muted-foreground" role="status">
        This workbook has no visible worksheets.
      </p>
    );
  }

  return (
    <Tabs
      className="flex min-h-0 flex-1 flex-col"
      onValueChange={setSelected}
      size="compact"
      value={sheet.name}
    >
      <div className="flex shrink-0 items-center gap-3 border-b border-border px-3 py-2">
        <div className="min-w-0 flex-1 overflow-x-auto">
          <TabsList aria-label="Worksheets">
            {workbook.sheets.map((entry) => (
              <TabItem key={entry.name} label={entry.name} value={entry.name} />
            ))}
          </TabsList>
        </div>
        <span className="shrink-0 text-caption text-muted-foreground">Read-only</span>
      </div>
      {workbook.sheetCount > workbook.sheets.length && (
        <p className="px-4 py-2 text-caption text-muted-foreground" role="status">
          Showing {workbook.sheets.length} of {workbook.sheetCount} worksheets.
        </p>
      )}
      {findNotice && (
        <p className="px-4 py-2 text-caption text-muted-foreground" role="status">
          {findNotice}
        </p>
      )}
      <TabPanel className="flex min-h-0 flex-1 flex-col" value={sheet.name}>
        <SheetGrid
          focusCell={focused && focused.sheet === sheet.name ? focused : null}
          key={sheet.name}
          load={load}
          onAskAgent={onAskAgent}
          sheet={sheet}
        />
      </TabPanel>
      {workbook.hasFormulas && (
        <p className="shrink-0 border-t border-border px-4 py-2 text-caption text-muted-foreground">
          Formulas show saved results when available. Values are not recalculated.
        </p>
      )}
    </Tabs>
  );
}

function SheetGrid({
  load,
  focusCell,
  onAskAgent,
  sheet,
}: {
  focusCell?: { column: number; nonce: number; row: number } | null | undefined;
  onAskAgent?: ((text: string) => void) | undefined;
  load?: LoadSpreadsheet | undefined;
  sheet: SpreadsheetSheet;
}) {
  const { formulas, row, readRows, onVisibleRows, status, retry } = useSheetPages(sheet, load);
  const sample = useMemo(() => sheet.rows.slice(0, 200), [sheet.rows]);
  const columns = sheet.rows[0]?.length ?? 0;
  const origin = useMemo(
    () => ({ firstColumn: sheet.firstColumn, firstRow: sheet.firstRow }),
    [sheet.firstColumn, sheet.firstRow],
  );
  const describe = useCallback(
    (
      range: Parameters<typeof tableSelectionText>[0]['range'],
      rows: readonly (readonly string[])[],
    ) =>
      tableSelectionText({
        firstRow: sheet.rows[0],
        formulas,
        origin,
        range,
        rows,
        sheet: sheet.name,
      }),
    [formulas, origin, sheet.name, sheet.rows],
  );
  const formula = useCallback(
    (index: number, column: number) => formulas.get(formulaKey(index, column)),
    [formulas],
  );
  if (sheet.rowCount === 0 || sheet.columnCount === 0) {
    return (
      <p className="p-6 text-caption text-muted-foreground" role="status">
        This worksheet is empty.
      </p>
    );
  }
  const truncated = sheet.rows.length < sheet.rowCount || columns < sheet.columnCount;

  return (
    <>
      {status === 'failed' && (
        <NoticeStrip action={{ label: 'Retry', onAct: retry }} role="alert">
          Could not load these cells.
        </NoticeStrip>
      )}
      <DataGrid
        columnCount={load ? sheet.columnCount : columns}
        describe={describe}
        focusCell={focusCell}
        formula={formula}
        label={sheet.name}
        onAskAgent={onAskAgent}
        origin={origin}
        onVisibleRows={onVisibleRows}
        pagedColumns
        readRows={readRows}
        row={row}
        rowCount={load ? sheet.rowCount : sheet.rows.length}
        sample={sample}
        status={
          `${counted(sheet.rowCount, 'row')} × ${counted(sheet.columnCount, 'column')}` +
          (status === 'loading' ? ' · Loading cells…' : '') +
          (!load && truncated
            ? ` · Preview limited to ${counted(sheet.rows.length, 'row')} × ${counted(columns, 'column')}`
            : '')
        }
      />
    </>
  );
}
