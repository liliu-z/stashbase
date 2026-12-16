/** Keep the opening sample and the current viewport in memory. Copy and Ask
 *  agent fetch missing parts of a selection through the same range reader. */
import { useCallback, useEffect, useMemo, useState } from 'react';

import type {
  LoadSpreadsheet,
  SpreadsheetSheet,
} from '@/features/documents/domain/generic-preview';
import { formulaKey, type TableRange } from '@/features/documents/domain/table';

interface Window {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

function covers(sheet: SpreadsheetSheet, view: Window) {
  return view.bottom < sheet.rows.length && view.right < (sheet.rows[0]?.length ?? 0);
}

export function useSheetPages(sheet: SpreadsheetSheet, load?: LoadSpreadsheet) {
  const [view, setView] = useState<Window | null>(null);
  const [pages, setPages] = useState<SpreadsheetSheet[]>([]);
  const [settled, setSettled] = useState<{
    fetchPages: (area: Window, signal: AbortSignal) => Promise<SpreadsheetSheet[]>;
    outcome: 'done' | 'failed';
    view: Window;
  } | null>(null);
  const onVisibleRows = useCallback(
    (first: number, last: number, left: number, right: number) => {
      const next = { top: first, bottom: last, left, right };
      if (!load || covers(sheet, next)) {
        setView(null);
        return;
      }
      setView((current) => {
        if (
          current &&
          first >= current.top &&
          last <= current.bottom &&
          left >= current.left &&
          right <= current.right
        )
          return current;
        const top = Math.max(0, first - 48);
        const start = Math.max(0, left - 8);
        return {
          top,
          left: start,
          bottom: Math.min(sheet.rowCount - 1, Math.max(last, top + 191)),
          right: Math.min(sheet.columnCount - 1, Math.max(right, start + 47)),
        };
      });
    },
    [load, sheet],
  );

  const fetchPages = useCallback(
    async (area: Window, signal: AbortSignal) => {
      if (!load) throw new Error('Workbook unavailable.');
      const result: SpreadsheetSheet[] = [];
      for (let top = area.top; top <= area.bottom; top += 1000) {
        for (let left = area.left; left <= area.right; left += 64) {
          signal.throwIfAborted();
          const rows = Math.min(1000, area.bottom - top + 1);
          const columns = Math.min(64, area.right - left + 1);
          const block = await load(
            {
              sheet: sheet.name,
              top: sheet.firstRow + top,
              left: sheet.firstColumn + left,
              rows,
              columns,
            },
            signal,
          );
          const page = block.sheets[0];
          if (
            !page ||
            page.name !== sheet.name ||
            page.firstRow !== sheet.firstRow + top ||
            page.firstColumn !== sheet.firstColumn + left ||
            page.rows.length !== rows ||
            page.rows.some((row) => row.length !== columns)
          )
            throw new Error('Incomplete worksheet range.');
          result.push(page);
        }
      }
      return result;
    },
    [load, sheet],
  );

  const status: 'loading' | 'failed' | null = !view
    ? null
    : settled?.view === view && settled.fetchPages === fetchPages
      ? settled.outcome === 'failed'
        ? 'failed'
        : null
      : 'loading';

  useEffect(() => {
    if (!view) return;
    const controller = new AbortController();
    void fetchPages(view, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setPages(result);
        setSettled({ fetchPages, outcome: 'done', view });
      })
      .catch(() => {
        if (!controller.signal.aborted) setSettled({ fetchPages, outcome: 'failed', view });
      });
    return () => controller.abort();
  }, [view, fetchPages]);

  const loaded = useMemo(() => {
    const rows = new Map<number, string[]>();
    const formulas = new Map(
      sheet.formulas.map((cell) => [formulaKey(cell.row, cell.column), cell.formula]),
    );
    for (const page of pages) {
      const top = page.firstRow - sheet.firstRow;
      const left = page.firstColumn - sheet.firstColumn;
      for (const cell of page.formulas)
        formulas.set(formulaKey(top + cell.row, left + cell.column), cell.formula);
      page.rows.forEach((values, index) => {
        const at = top + index;
        const row = rows.get(at) ?? [...(sheet.rows[at] ?? [])];
        values.forEach((value, column) => {
          row[left + column] = value;
        });
        rows.set(at, row);
      });
    }
    return { rows, formulas };
  }, [pages, sheet]);
  const row = useCallback(
    (index: number) => loaded.rows.get(index) ?? sheet.rows[index],
    [loaded, sheet],
  );

  const readRows = async (top: number, bottom: number, signal: AbortSignal, range: TableRange) => {
    if (covers(sheet, range)) return sheet.rows.slice(top, bottom + 1);
    const local = pages.some((page) => {
      const first = page.firstRow - sheet.firstRow;
      const left = page.firstColumn - sheet.firstColumn;
      return (
        top >= first &&
        bottom < first + page.rows.length &&
        range.left >= left &&
        range.right < left + (page.rows[0]?.length ?? 0)
      );
    });
    if (local) {
      return Array.from({ length: bottom - top + 1 }, (_, i) => {
        const values = loaded.rows.get(top + i);
        if (!values) throw new Error('Incomplete worksheet range.');
        return values;
      });
    }
    const result = Array.from({ length: bottom - top + 1 }, () => [] as string[]);
    for (const page of await fetchPages(range, signal)) {
      page.rows.forEach((values, index) => {
        const target = result[page.firstRow - sheet.firstRow - top + index];
        if (!target) throw new Error('Unexpected worksheet row.');
        values.forEach((value, column) => {
          target[page.firstColumn - sheet.firstColumn + column] = value;
        });
      });
    }
    return result;
  };
  const retry = () => setView((current) => current && { ...current });
  return { row, readRows, formulas: loaded.formulas, status, retry, onVisibleRows };
}
