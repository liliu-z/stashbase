export interface SpreadsheetSheet {
  name: string;
  firstRow: number;
  firstColumn: number;
  rowCount: number;
  columnCount: number;
  rows: string[][];
  /** Formula cells among `rows`, by their index there. */
  formulas: { row: number; column: number; formula: string }[];
}

export type SpreadsheetView =
  | { sheet: string; top: number; left: number; rows: number; columns: number }
  | { query: string; caseSensitive: boolean; wholeWord: boolean };

export type LoadSpreadsheet = (
  view: SpreadsheetView,
  signal: AbortSignal,
) => Promise<SpreadsheetPreview>;

export interface SpreadsheetPreview {
  matches?: { sheet: string; row: number; column: number }[] | undefined;
  incomplete?: boolean | undefined;
  sheets: SpreadsheetSheet[];
  sheetCount: number;
  hasFormulas: boolean;
}

export type GenericFilePreview =
  | {
      kind: 'spreadsheet';
      workbook: SpreadsheetPreview;
      name: string;
      size: number;
      version: string;
    }
  | {
      content: string;
      kind: 'text';
      name: string;
      size: number;
      version?: string;
    }
  | {
      kind:
        | 'binary'
        | 'cloud-placeholder'
        | 'special'
        | 'symlink'
        | 'too-large'
        | 'unreadable'
        | 'invalid-spreadsheet';
      message?: string;
      name: string;
      size?: number;
    };
