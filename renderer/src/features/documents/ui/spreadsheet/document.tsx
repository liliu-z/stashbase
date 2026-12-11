/** Read-only workbook values. Worksheet selection and a virtual table keep
 *  large previews usable while preserving the source's row/column coordinates,
 *  and a selection can go to the Agent with its sheet and range. */
import { useEffect, useMemo, useRef, useState } from 'react';

import { TabItem, TabPanel, Tabs, TabsList } from '@/components/ui/tabs';
import type { DocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import type {
  SpreadsheetPreview,
  SpreadsheetSheet,
} from '@/features/documents/domain/generic-preview';
import {
  cellMatchesQuery,
  counted,
  formulaKey,
  tableSelectionText,
} from '@/features/documents/domain/table';
import { DataGrid } from '@/features/documents/ui/table/data-grid';

export interface SpreadsheetDocumentProps {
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
  navigation,
  onAskAgent,
  tabId,
  workbook,
}: SpreadsheetDocumentProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [focused, setFocused] = useState<FocusedCell | null>(null);
  const findOwnerRef = useRef(Symbol('spreadsheet-find'));
  const matchesRef = useRef<WorkbookMatch[]>([]);
  const indexRef = useRef(-1);
  const nonceRef = useRef(0);

  useEffect(() => {
    if (!active || !navigation || !tabId) return;
    const owner = findOwnerRef.current;

    const focusMatch = (index: number) => {
      const list = matchesRef.current;
      if (list.length === 0) return { current: 0, total: 0 };
      const wrapped = ((index % list.length) + list.length) % list.length;
      indexRef.current = wrapped;
      const target = list[wrapped];
      if (!target) return { current: 0, total: 0 };
      nonceRef.current += 1;
      setSelected(target.sheet);
      setFocused({
        column: target.column,
        nonce: nonceRef.current,
        row: target.row,
        sheet: target.sheet,
      });
      return { current: wrapped + 1, total: list.length };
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

    return navigation.claimFind(tabId, owner, {
      close() {
        matchesRef.current = [];
        indexRef.current = -1;
        setFocused(null);
      },
      locateTarget(target) {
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
          const ownerSheet = workbook.sheets.find((candidate) => candidate.name === entry.sheet);
          return ownerSheet !== undefined && ownerSheet.firstRow + entry.row + 1 === target.line;
        });
        if (preferred >= 0) return focusMatch(preferred);
        const onSheet = target.sheet
          ? found.findIndex((entry) => entry.sheet === target.sheet)
          : -1;
        if (onSheet >= 0) return focusMatch(onSheet);
        return focusMatch(Math.min(Math.max(0, target.occurrenceIndex), found.length - 1));
      },
      next() {
        return focusMatch(indexRef.current + 1);
      },
      previous() {
        return focusMatch(indexRef.current - 1);
      },
      setQuery(query, options) {
        matchesRef.current = collectMatches(query, options);
        indexRef.current = -1;
        return matchesRef.current.length > 0 ? focusMatch(0) : { current: 0, total: 0 };
      },
    });
  }, [active, navigation, tabId, workbook]);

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
      <TabPanel className="flex min-h-0 flex-1 flex-col" value={sheet.name}>
        <SheetGrid
          focusCell={focused && focused.sheet === sheet.name ? focused : null}
          key={sheet.name}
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
  focusCell,
  onAskAgent,
  sheet,
}: {
  focusCell?: { column: number; nonce: number; row: number } | null | undefined;
  onAskAgent?: ((text: string) => void) | undefined;
  sheet: SpreadsheetSheet;
}) {
  const formulas = useMemo(
    () => new Map(sheet.formulas.map((cell) => [formulaKey(cell.row, cell.column), cell.formula])),
    [sheet.formulas],
  );
  const sample = useMemo(() => sheet.rows.slice(0, 200), [sheet.rows]);
  const columns = sheet.rows[0]?.length ?? 0;
  if (sheet.rows.length === 0 || columns === 0) {
    return (
      <p className="p-6 text-caption text-muted-foreground" role="status">
        This worksheet is empty.
      </p>
    );
  }
  const origin = { firstColumn: sheet.firstColumn, firstRow: sheet.firstRow };
  const truncated = sheet.rows.length < sheet.rowCount || columns < sheet.columnCount;

  return (
    <DataGrid
      columnCount={columns}
      describe={(range, rows) =>
        tableSelectionText({
          firstRow: sheet.rows[0],
          formulas,
          origin,
          range,
          rows,
          sheet: sheet.name,
        })
      }
      focusCell={focusCell}
      formula={(row, column) => formulas.get(formulaKey(row, column))}
      label={sheet.name}
      onAskAgent={onAskAgent}
      origin={origin}
      readRows={async (top, bottom) => sheet.rows.slice(top, bottom + 1)}
      row={(index) => sheet.rows[index]}
      rowCount={sheet.rows.length}
      sample={sample}
      status={
        `${counted(sheet.rowCount, 'row')} × ${counted(sheet.columnCount, 'column')}` +
        (truncated
          ? ` · Preview limited to ${counted(sheet.rows.length, 'row')} × ${counted(columns, 'column')}`
          : '')
      }
    />
  );
}
