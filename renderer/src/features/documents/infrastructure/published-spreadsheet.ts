/** Client-side bounded spreadsheet workbook reader for read-only published snapshots.
 *  Lazy-loads SheetJS on first `.xlsx`/`.ods` open so non-spreadsheet views pay zero bundle cost. */
import type * as XlsxModule from 'xlsx';

import type {
  SpreadsheetPreview,
  SpreadsheetSheet,
  SpreadsheetView,
} from '@/features/documents/domain/generic-preview';
import { cellMatchesQuery } from '@/features/documents/domain/table';

export const MAX_PUBLISHED_SPREADSHEET_BYTES = 16 * 1024 * 1024;
const MAX_INITIAL_SHEETS = 20;
const MAX_INITIAL_ROWS = 1000;
const MAX_INITIAL_COLUMNS = 64;
const MAX_FORMULAS_PER_SHEET = 2000;
const MAX_CELL_TEXT = 32_767;
const MAX_TOTAL_CHARS = 1_000_000;
const MAX_SEARCH_MATCHES = 1000;

interface VisibleSheetEntry {
  index: number;
  name: string;
}

export interface ParsedPublishedWorkbook {
  book: XlsxModule.WorkBook;
  visible: VisibleSheetEntry[];
  xlsx: typeof XlsxModule;
}

let xlsxPromise: Promise<typeof XlsxModule> | null = null;

function loadXlsx(): Promise<typeof XlsxModule> {
  if (!xlsxPromise) {
    xlsxPromise = import('xlsx');
  }
  return xlsxPromise;
}

function formatCellValue(xlsx: typeof XlsxModule, cell: XlsxModule.CellObject | undefined): string {
  if (!cell) return '';
  if (cell.f && cell.v == null) return `=${String(cell.f)}`;
  return xlsx.utils.format_cell(cell);
}

function sheetDenseRows(
  sheet: XlsxModule.WorkSheet | undefined,
): Array<Array<XlsxModule.CellObject | undefined> | undefined> {
  if (!sheet) return [];
  const dense = (
    sheet as { '!data'?: Array<Array<XlsxModule.CellObject | undefined> | undefined> }
  )['!data'];
  return Array.isArray(dense) ? dense : [];
}

function computeSheetRange(
  xlsx: typeof XlsxModule,
  sheet: XlsxModule.WorkSheet | undefined,
): { s: { r: number; c: number }; e: { r: number; c: number } } {
  const range = {
    s: { r: Number.POSITIVE_INFINITY, c: Number.POSITIVE_INFINITY },
    e: { r: -1, c: -1 },
  };
  const cover = (r: number, c: number) => {
    if (r < range.s.r) range.s.r = r;
    if (c < range.s.c) range.s.c = c;
    if (r > range.e.r) range.e.r = r;
    if (c > range.e.c) range.e.c = c;
  };
  const dense = sheetDenseRows(sheet);
  for (let r = 0; r < dense.length; r += 1) {
    const row = dense[r];
    if (!row) continue;
    for (let c = 0; c < row.length; c += 1) {
      if (row[c]) cover(r, c);
    }
  }
  const declared = (sheet as { '!fullref'?: string } | undefined)?.['!fullref'] ?? sheet?.['!ref'];
  if (declared) {
    const decoded = xlsx.utils.decode_range(declared);
    if (decoded.e.r >= decoded.s.r && decoded.e.c >= decoded.s.c) {
      cover(decoded.s.r, decoded.s.c);
      cover(decoded.e.r, decoded.e.c);
    }
  }
  return range;
}

function isZipArchive(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  );
}

export async function parsePublishedWorkbook(bytes: Uint8Array): Promise<ParsedPublishedWorkbook> {
  if (!isZipArchive(bytes)) {
    throw new Error('This file is not a valid spreadsheet workbook.');
  }
  const xlsx = await loadXlsx();
  const book = xlsx.read(bytes, {
    type: 'array',
    dense: true,
    cellHTML: false,
    cellFormula: true,
  });
  if (!book.SheetNames.length) {
    throw new Error('This file does not contain any readable worksheets.');
  }
  const sheetMeta = book.Workbook?.Sheets;
  const visible: VisibleSheetEntry[] = [];
  for (let index = 0; index < book.SheetNames.length; index += 1) {
    const name = book.SheetNames[index];
    if (!name) continue;
    if (sheetMeta?.[index]?.Hidden) continue;
    visible.push({ index, name });
  }
  return { book, visible, xlsx };
}

function searchWorkbook(
  parsed: ParsedPublishedWorkbook,
  view: Extract<SpreadsheetView, { query: string }>,
): SpreadsheetPreview {
  const { book, visible, xlsx } = parsed;
  const matches: Array<{ sheet: string; row: number; column: number }> = [];
  let incomplete = false;

  for (const { name } of visible) {
    const dense = sheetDenseRows(book.Sheets[name]);
    for (let r = 0; r < dense.length; r += 1) {
      const row = dense[r];
      if (!row) continue;
      for (let c = 0; c < row.length; c += 1) {
        const text = formatCellValue(xlsx, row[c])
          .replace(/\r\n|\r|\n/gu, ' ')
          .trim();
        if (!text) continue;
        if (!cellMatchesQuery(text, view.query, view)) continue;
        if (matches.length >= MAX_SEARCH_MATCHES) {
          incomplete = true;
          return {
            sheets: [],
            sheetCount: visible.length,
            hasFormulas: false,
            matches,
            incomplete,
          };
        }
        matches.push({ sheet: name, row: r, column: c });
      }
    }
  }

  return {
    sheets: [],
    sheetCount: visible.length,
    hasFormulas: false,
    matches,
    incomplete,
  };
}

function sliceSheet(
  parsed: ParsedPublishedWorkbook,
  name: string,
  position: number,
  page: Extract<SpreadsheetView, { sheet: string }> | undefined,
  budget: { characters: number; hasFormulas: boolean },
): SpreadsheetSheet {
  const { book, xlsx } = parsed;
  const sheet = book.Sheets[name];
  const dense = sheetDenseRows(sheet);
  const range = computeSheetRange(xlsx, sheet);
  if (range.e.r < 0 || range.e.c < 0) {
    return {
      name,
      firstRow: 0,
      firstColumn: 0,
      rowCount: 0,
      columnCount: 0,
      rows: [],
      formulas: [],
    };
  }
  const rowCount = range.e.r - range.s.r + 1;
  const columnCount = range.e.c - range.s.c + 1;
  if (!page && position >= MAX_INITIAL_SHEETS) {
    return {
      name,
      firstRow: range.s.r,
      firstColumn: range.s.c,
      rowCount,
      columnCount,
      rows: [],
      formulas: [],
    };
  }
  const firstRow = page ? page.top : range.s.r;
  const firstColumn = page ? page.left : range.s.c;
  const bottom = page
    ? Math.min(range.e.r + 1, page.top + page.rows)
    : Math.min(range.e.r + 1, firstRow + MAX_INITIAL_ROWS);
  const right = page
    ? Math.min(range.e.c + 1, page.left + page.columns)
    : Math.min(range.e.c + 1, firstColumn + MAX_INITIAL_COLUMNS);

  const rows: string[][] = [];
  const formulas: Array<{ row: number; column: number; formula: string }> = [];

  for (let r = firstRow; r < bottom; r += 1) {
    const sourceRow = dense[r];
    const row: string[] = [];
    for (let c = firstColumn; c < right; c += 1) {
      const cell = sourceRow?.[c];
      if (cell?.f) {
        budget.hasFormulas = true;
        if (formulas.length < MAX_FORMULAS_PER_SHEET) {
          const formula = `=${String(cell.f).slice(0, 8191)}`;
          budget.characters += formula.length;
          formulas.push({ row: r - firstRow, column: c - firstColumn, formula });
        }
      }
      const value = formatCellValue(xlsx, cell);
      budget.characters += value.length;
      if (value.length > MAX_CELL_TEXT || budget.characters > MAX_TOTAL_CHARS) {
        throw new Error(
          'This workbook contains too much text to preview. Download the project ZIP to open it locally.',
        );
      }
      row.push(value);
    }
    rows.push(row);
  }

  return { name, firstRow, firstColumn, rowCount, columnCount, rows, formulas };
}

export function renderPublishedWorkbookView(
  parsed: ParsedPublishedWorkbook,
  view?: SpreadsheetView,
): SpreadsheetPreview {
  if (view && 'query' in view) {
    return searchWorkbook(parsed, view);
  }
  const page = view && 'sheet' in view ? view : undefined;
  const targetSheets = page
    ? parsed.visible.filter((entry) => entry.name === page.sheet)
    : parsed.visible;
  if (page && targetSheets.length === 0) {
    throw new Error('This worksheet is not available.');
  }
  const budget = { characters: 0, hasFormulas: false };
  const sheets = targetSheets.map((entry, position) =>
    sliceSheet(parsed, entry.name, position, page, budget),
  );
  return {
    sheets,
    sheetCount: parsed.visible.length,
    hasFormulas: budget.hasFormulas,
  };
}
