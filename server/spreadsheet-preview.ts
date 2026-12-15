import { createHash } from 'node:crypto';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { isSpreadsheetPath } from '../shared/file-formats.ts';
import { spreadsheetPreviewSchema } from '../shared/protocols/http/files.ts';
import type { GenericFilePreview } from '../shared/project-files.ts';

type Workbook = Extract<GenericFilePreview, { kind: 'spreadsheet' }>['workbook'];
const cache = new Map<string, Workbook>();

export function isSpreadsheetFile(name: string): boolean {
  return isSpreadsheetPath(name);
}

/** Parsing cannot block the host; cancellation terminates its worker. The small
 * content-keyed cache avoids reparsing unchanged files on document refresh. */
async function parseWorkbook(bytes: Buffer, signal?: AbortSignal): Promise<Workbook> {
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./spreadsheet-worker.mjs', import.meta.url), {
    workerData: { bytes },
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

export async function spreadsheetFilePreview(bytes: Buffer, name: string, signal?: AbortSignal): Promise<GenericFilePreview> {
  signal?.throwIfAborted();
  if (bytes.subarray(0, COMPOUND_FILE.length).equals(COMPOUND_FILE)) {
    return {
      kind: 'invalid-spreadsheet', name, size: bytes.length,
      message: 'This workbook is password-protected or saved in the older Excel format. Open it in a spreadsheet app.',
    };
  }
  const version = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  try {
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
      message: error instanceof Error && /^This (workbook|file) /.test(error.message)
        ? error.message.slice(0, 500) : 'The workbook may be damaged or password-protected. Open it in a spreadsheet app.',
    };
  }
}

/** A1-style column letters for a zero-based column index. */
function spreadsheetColumnLabel(column: number): string {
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
  if (workbook.sheetCount > workbook.sheets.length) {
    lines.push(`Only the first ${workbook.sheets.length} worksheets are included.`);
  }
  workbook.sheets.forEach((sheet, index) => {
    lines.push('', `## Sheet ${index + 1}: ${sheet.name}`, '');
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

export interface SpreadsheetSearchRow {
  sheet: string;
  /** 1-based Excel row number. */
  row: number;
  /** 1-based line number in the Markdown returned by `read_file`. */
  readLine?: number;
  /** Visible non-empty cell values joined for search without metadata boilerplate. */
  text: string;
}

/**
 * Search-ready row projection of a workbook using the same bounded parse as
 * preview and `read_file`. Keeps only visible cell values (never English
 * boilerplate like "visible worksheet" or "recalculated") so keyword search
 * produces zero false positives while preserving sheet name, 1-based worksheet
 * row, and the exact 1-based line number in `read_file`'s Markdown output.
 */
export async function spreadsheetSearchRows(
  bytes: Buffer,
  name: string,
  signal?: AbortSignal,
): Promise<{ rows: SpreadsheetSearchRow[]; truncated: boolean }> {
  const preview = await spreadsheetFilePreview(bytes, name, signal);
  if (preview.kind !== 'spreadsheet') {
    return { rows: [], truncated: true };
  }
  const { workbook } = preview;
  const { rowLines } = renderSpreadsheetAgentMarkdown(path.basename(name), workbook);
  let truncated = workbook.sheetCount > workbook.sheets.length;
  const rows: SpreadsheetSearchRow[] = [];
  for (let sheetIndex = 0; sheetIndex < workbook.sheets.length; sheetIndex += 1) {
    const sheet = workbook.sheets[sheetIndex]!;
    const columns = sheet.rows[0]?.length ?? 0;
    if (sheet.rows.length < sheet.rowCount || columns < sheet.columnCount) {
      truncated = true;
    }
    for (let offset = 0; offset < sheet.rows.length; offset += 1) {
      const cells = sheet.rows[offset]
        .map((cell) => cell.replace(/\r\n|\r|\n/g, ' ').trim())
        .filter((cell) => cell.length > 0);
      if (cells.length === 0) continue;
      const rowNumber = sheet.firstRow + offset + 1;
      rows.push({
        sheet: sheet.name,
        row: rowNumber,
        readLine: rowLines.get(`${sheetIndex}:${rowNumber}`),
        text: cells.join(' | '),
      });
    }
  }
  return { rows, truncated };
}
