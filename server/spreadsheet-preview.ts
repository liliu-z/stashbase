import { createHash } from 'node:crypto';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { isSpreadsheetPath } from '../shared/file-formats.ts';
import { spreadsheetPreviewSchema, spreadsheetViewSchema } from '../shared/protocols/http/files.ts';
import type { GenericFilePreview, SpreadsheetView } from '../shared/project-files.ts';

type Workbook = Extract<GenericFilePreview, { kind: 'spreadsheet' }>['workbook'];
const cache = new Map<string, Workbook>();

export function isSpreadsheetFile(name: string): boolean {
  return isSpreadsheetPath(name);
}

/** Parsing cannot block the host; cancellation terminates its worker. The small
 * content-keyed cache avoids reparsing unchanged files on document refresh. */
async function parseWorkbook(bytes: Buffer, signal?: AbortSignal, task?: {
  page?: SpreadsheetView;
  find?: { pattern: RegExp; limit: number; locationsOnly: boolean };
}): Promise<Workbook> {
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./spreadsheet-worker.mjs', import.meta.url), {
    workerData: { bytes, ...task },
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  try {
    return await new Promise<Workbook>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      const abort = () => { cleanup(); reject(signal?.reason ?? new Error('Preview cancelled.')); };
      const timer = setTimeout(() => { cleanup(); reject(new Error('This workbook took too long to preview.')); }, 15_000);
      timer.unref?.();
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      worker.once('message', (message: { workbook?: unknown; error?: string }) => {
        cleanup();
        const parsed = spreadsheetPreviewSchema.safeParse(message.workbook);
        if (parsed.success) resolve(parsed.data);
        else reject(new Error(message.error ?? 'This workbook could not be read.'));
      });
      worker.once('error', (error) => { cleanup(); reject(error); });
      worker.once('exit', () => { cleanup(); reject(new Error('This workbook could not be read.')); });
    });
  } finally {
    await worker.terminate();
  }
}

/** Compound File Binary, the container Excel encrypts a workbook into and
 *  the older .xls format uses; it is not a ZIP, so it cannot be an XLSX. */
const COMPOUND_FILE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

export function spreadsheetView(raw: unknown): SpreadsheetView | undefined {
  if (raw === undefined) return;
  if (typeof raw === 'string' && raw.length <= 8192) {
    try { return spreadsheetViewSchema.parse(JSON.parse(raw)); } catch { /* invalid view */ }
  }
  throw Object.assign(new Error('Invalid spreadsheet request.'), { status: 400 });
}

export function spreadsheetPage(sheet: string, range: string): SpreadsheetView {
  const cell = (ref: string) => {
    const letters = ref.toUpperCase().match(/^[A-Z]+/)?.[0] ?? '';
    const column = Array.from(letters).reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
    return { row: Number(ref.slice(letters.length)) - 1, column: column - 1 };
  };
  const [start, end = start] = range.split(':');
  const { row: top, column: left } = cell(start);
  const last = cell(end);
  const parsed = spreadsheetViewSchema.safeParse({
    sheet, top, left, rows: last.row - top + 1, columns: last.column - left + 1,
  });
  if (!parsed.success) throw Object.assign(new Error('Request an A1 range within the worksheet, up to 1000 rows by 64 columns at a time.'), { status: 400 });
  return parsed.data;
}

function cellPattern({ query, caseSensitive, wholeWord }: Extract<SpreadsheetView, { query: string }>): RegExp {
  const needle = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const word = '[\\p{L}\\p{N}_]';
  return new RegExp(wholeWord ? `(?<!${word})${needle}(?!${word})` : needle,
    caseSensitive || /\p{Uppercase}/u.test(query) ? 'u' : 'iu');
}

export async function spreadsheetFilePreview(bytes: Buffer, name: string, signal?: AbortSignal, view?: SpreadsheetView): Promise<GenericFilePreview> {
  signal?.throwIfAborted();
  if (bytes.subarray(0, COMPOUND_FILE.length).equals(COMPOUND_FILE)) {
    return {
      kind: 'invalid-spreadsheet', name, size: bytes.length,
      message: 'This workbook is password-protected or saved in the older Excel format. Open it in a spreadsheet app.',
    };
  }
  const version = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  try {
    if (view) {
      const task = 'sheet' in view ? { page: view }
        : { find: { pattern: cellPattern(view), locationsOnly: true, limit: 2000 } };
      const workbook = await parseWorkbook(bytes, signal, task);
      return { kind: 'spreadsheet', name, size: bytes.length, version, workbook };
    }
    let workbook = cache.get(version);
    if (workbook) {
      cache.delete(version);
      cache.set(version, workbook);
    } else {
      workbook = await parseWorkbook(bytes, signal);
      signal?.throwIfAborted();
      if (cache.size >= 32) cache.delete(cache.keys().next().value!);
      cache.set(version, workbook);
    }
    return { kind: 'spreadsheet', name, size: bytes.length, version, workbook };
  } catch (error) {
    signal?.throwIfAborted();
    return {
      kind: 'invalid-spreadsheet', name, size: bytes.length,
      message: error instanceof Error && /^This (workbook|worksheet|file) /.test(error.message)
        ? error.message.slice(0, 500) : 'The workbook may be damaged or password-protected. Open it in a spreadsheet app.',
    };
  }
}

/** A1-style column letters for a zero-based column index. */
export function spreadsheetColumnLabel(column: number): string {
  let label = '';
  for (let value = column + 1; value > 0; value = Math.floor((value - 1) / 26)) {
    label = String.fromCharCode(65 + ((value - 1) % 26)) + label;
  }
  return label;
}

const counted = (count: number, noun: string) => `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;

const tableCell = (value: string) => value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, '<br>');

/**
 * The workbook as an Agent reads it: what the preview shows, from the same
 * parse, as Markdown. Every sheet keeps its name, every column its letter and
 * every row its number, so a reply can point back at a cell. Row 1 usually
 * holds the column names. Anything the preview leaves out is stated, never
 * dropped silently.
 */
function renderSpreadsheetAgentMarkdown(
  name: string,
  workbook: Workbook,
): { text: string; rowLines: Map<string, number> } {
  const kind = /\.ods$/i.test(name) ? 'ODS' : 'XLSX';
  const lines = [
    `# ${name}`,
    '',
    `Worksheet values as saved in this ${kind} file. ${counted(workbook.sheetCount, 'visible worksheet')}; hidden worksheets are not included.`,
  ];
  const rowLines = new Map<string, number>();
  if (workbook.hasFormulas) {
    lines.push('Formula cells show the result saved in the file. StashBase did not recalculate them.');
  }
  if (workbook.sheetCount > workbook.sheets.length || workbook.sheets.some(sheet =>
    sheet.rows.length < sheet.rowCount || (sheet.rows[0]?.length ?? 0) < sheet.columnCount)) {
    lines.push('This is a partial view. Use read_file with sheet and range (A1 notation, up to 1000 rows × 64 columns per call) for other cells.');
  }
  workbook.sheets.forEach((sheet, index) => {
    const title = workbook.sheetCount === workbook.sheets.length ? 'Sheet ' + (index + 1) : 'Sheet';
    lines.push('', `## ${title}: ${sheet.name}`, '');
    const columns = sheet.rows[0]?.length ?? 0;
    if (sheet.rows.length === 0 || columns === 0) {
      // Cells the preview could not reach are left out, not called empty.
      lines.push(sheet.rowCount === 0
        ? 'This worksheet is empty.'
        : `Rows ${sheet.firstRow + 1}–${sheet.firstRow + sheet.rowCount} of this sheet are not included.`);
      return;
    }
    const column = (offset: number) => spreadsheetColumnLabel(sheet.firstColumn + offset);
    const lastRow = sheet.firstRow + sheet.rows.length;
    lines.push(
      `Cells ${column(0)}${sheet.firstRow + 1}:${column(columns - 1)}${lastRow} (${counted(sheet.rowCount, 'row')} × ${counted(sheet.columnCount, 'column')} in the sheet).`,
    );
    if (sheet.rows.length < sheet.rowCount || columns < sheet.columnCount) {
      lines.push(
        `Only rows ${sheet.firstRow + 1}–${lastRow} and columns ${column(0)}–${column(columns - 1)} are included; the rest of this sheet is not.`,
      );
    }
    // Rows and columns keep their own numbers and letters, so leaving out the
    // empty ones costs no coordinates and keeps a sparse sheet readable.
    const kept = Array.from({ length: columns }, (_, offset) => offset).filter((offset) =>
      sheet.rows.some((row) => row[offset] !== ''),
    );
    const rows = sheet.rows
      .map((row, offset) => ({ number: sheet.firstRow + offset + 1, row }))
      .filter(({ row }) => kept.some((offset) => row[offset] !== ''));
    if (kept.length < columns || rows.length < sheet.rows.length) {
      lines.push('Empty rows and columns are not shown.');
    }
    if (rows.length === 0) {
      lines.push('', 'These cells hold no values.');
      return;
    }
    lines.push(
      '',
      `| Row | ${kept.map(column).join(' | ')} |`,
      `| --- |${' --- |'.repeat(kept.length)}`,
    );
    for (const { number, row } of rows) {
      lines.push(`| ${number} | ${kept.map((offset) => tableCell(row[offset])).join(' | ')} |`);
      rowLines.set(`${index}:${number}`, lines.length);
    }
    if (sheet.formulas.length > 0) {
      const shown = sheet.formulas.slice(0, 200).map(
        ({ row, column: offset, formula }) => `${column(offset)}${sheet.firstRow + row + 1} \`${formula}\``,
      );
      const more = sheet.formulas.length - shown.length;
      // The worker stops listing formulas at its own bound, so past it the count is a floor.
      const rest = more <= 0 ? '' : sheet.formulas.length >= 2000 ? `; and at least ${more} more` : `; and ${more} more`;
      lines.push('', `Formula cells (saved results, not recalculated): ${shown.join('; ')}${rest}.`);
    }
  });
  return { text: `${lines.join('\n')}\n`, rowLines };
}

export function spreadsheetAgentText(name: string, workbook: Workbook): string {
  return renderSpreadsheetAgentMarkdown(name, workbook).text;
}

interface SpreadsheetSearchRow {
  sheet: string;
  row: number;
  column: number;
  readLine?: number;
  text: string;
}

/** Reuse a complete preview for small books. Otherwise scan visible cells in
 * worker batches. Only matching cells cross the thread boundary. */
export async function spreadsheetSearchRows(
  bytes: Buffer,
  name: string,
  query: string,
  options: { caseStrict: boolean; wholeWord: boolean; signal?: AbortSignal },
  limit: number,
): Promise<{ rows: SpreadsheetSearchRow[]; truncated: boolean }> {
  const { signal } = options;
  const preview = await spreadsheetFilePreview(bytes, name, signal);
  if (preview.kind !== 'spreadsheet') return { rows: [], truncated: true };
  const { workbook } = preview;
  const pattern = cellPattern({ query, caseSensitive: options.caseStrict, wholeWord: options.wholeWord });
  const rows: SpreadsheetSearchRow[] = [];
  const sheets = new Map(workbook.sheets.map((sheet, index) => [sheet.name, { sheet, index }]));
  // Most searches have no hit in the opening sample. Only format the Markdown
  // when a hit actually needs a backwards-compatible line offset there.
  let rowLines: Map<string, number> | undefined;
  const lineFor = (index: number, row: number, column: number) => {
    const sheet = workbook.sheets[index];
    if (!sheet || row <= sheet.firstRow || row > sheet.firstRow + sheet.rows.length ||
      column < sheet.firstColumn || column >= sheet.firstColumn + (sheet.rows[0]?.length ?? 0)) return;
    rowLines ??= renderSpreadsheetAgentMarkdown(path.basename(name), workbook).rowLines;
    return rowLines.get(`${index}:${row}`);
  };
  const partial = workbook.sheets.some(sheet =>
    sheet.rows.length < sheet.rowCount || (sheet.rows[0]?.length ?? 0) < sheet.columnCount);
  if (partial) {
    try {
      const result = await parseWorkbook(bytes, signal, { find: { pattern, limit, locationsOnly: false } });
      for (const match of result.matches ?? []) {
        const source = sheets.get(match.sheet);
        const row = match.row + 1;
        const readLine = source && lineFor(source.index, row, match.column);
        rows.push({ ...match, row, column: match.column + 1, readLine });
      }
      return { rows, truncated: result.incomplete ?? true };
    } catch {
      signal?.throwIfAborted();
      return { rows, truncated: true };
    }
  }
  for (const { sheet, index } of sheets.values()) {
    for (const [r, cells] of sheet.rows.entries()) {
      for (const [c, cell] of cells.entries()) {
        const text = cell.replace(/\r\n|\r|\n/g, ' ').trim();
        if (!text || !pattern.test(text)) continue;
        if (rows.length >= limit) return { rows, truncated: true };
        const row = sheet.firstRow + r + 1;
        rows.push({ sheet: sheet.name, row, column: sheet.firstColumn + c + 1, text, readLine: lineFor(index, row, sheet.firstColumn + c) });
      }
    }
  }
  return { rows, truncated: false };
}
