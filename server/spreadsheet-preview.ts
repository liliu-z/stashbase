import { createHash } from 'node:crypto';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { isSpreadsheetPath } from '../shared/file-formats.ts';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import { spreadsheetPreviewSchema, spreadsheetViewSchema } from '../shared/protocols/http/files.ts';
import type { GenericFilePreview, SpreadsheetView } from '../shared/project-files.ts';

type Workbook = Extract<GenericFilePreview, { kind: 'spreadsheet' }>['workbook'];
interface CachedWorkbookEntry {
  workbook: Workbook;
  version: string;
  estimatedBytes: number;
  statKey?: string;
}
const MAX_WORKBOOK_CACHE_ENTRIES = RUNTIME_BUDGETS.spreadsheet.cacheMaxEntries;
const MAX_WORKBOOK_CACHE_BYTES = RUNTIME_BUDGETS.spreadsheet.cacheMaxBytes;
const WORKBOOK_WORKER_TIMEOUT_MS = RUNTIME_BUDGETS.spreadsheet.workerTimeoutMs;
const WORKBOOK_WORKER_MAX_HEAP_MB = RUNTIME_BUDGETS.spreadsheet.workerMaxOldGenerationSizeMb;
const cache = new Map<string, CachedWorkbookEntry>();
const statKeyToVersion = new Map<string, string>();
let cacheBytes = 0;

function estimateWorkbookBytes(workbook: Workbook): number {
  let total = 256;
  for (const sheet of workbook.sheets) {
    total += sheet.name.length * 2 + 128;
    for (const row of sheet.rows) {
      for (const cell of row) total += cell.length * 2 + 8;
    }
  }
  return total;
}

function cacheGetByKey(version: string): CachedWorkbookEntry | undefined {
  const hit = cache.get(version);
  if (!hit) return undefined;
  cache.delete(version);
  cache.set(version, hit);
  return hit;
}

function cachePut(version: string, workbook: Workbook, statKey?: string): void {
  const existing = cache.get(version);
  if (existing) {
    cacheBytes -= existing.estimatedBytes;
    if (existing.statKey && existing.statKey !== statKey) statKeyToVersion.delete(existing.statKey);
    cache.delete(version);
  }
  const estimatedBytes = estimateWorkbookBytes(workbook);
  const entry: CachedWorkbookEntry = { workbook, version, estimatedBytes, ...(statKey ? { statKey } : {}) };
  cache.set(version, entry);
  cacheBytes += estimatedBytes;
  if (statKey) statKeyToVersion.set(statKey, version);
  while (cache.size > MAX_WORKBOOK_CACHE_ENTRIES || (cacheBytes > MAX_WORKBOOK_CACHE_BYTES && cache.size > 1)) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) break;
    const removed = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (removed) {
      cacheBytes -= removed.estimatedBytes;
      if (removed.statKey) statKeyToVersion.delete(removed.statKey);
    }
  }
}

/** Return a previously parsed complete workbook preview by `(path, mtimeMs, size)`
 *  without re-reading the file or recomputing SHA-256 on repeated searches. */
export function cachedCompleteSpreadsheetByStat(statKey: string): { workbook: Workbook; version: string } | null {
  const version = statKeyToVersion.get(statKey);
  if (!version) return null;
  const hit = cacheGetByKey(version);
  if (!hit) {
    statKeyToVersion.delete(statKey);
    return null;
  }
  const partial = hit.workbook.sheets.some((sheet) =>
    sheet.rows.length < sheet.rowCount || (sheet.rows[0]?.length ?? 0) < sheet.columnCount);
  return partial ? null : { workbook: hit.workbook, version: hit.version };
}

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
    resourceLimits: { maxOldGenerationSizeMb: WORKBOOK_WORKER_MAX_HEAP_MB },
  });
  try {
    return await new Promise<Workbook>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      const abort = () => { cleanup(); reject(signal?.reason ?? new Error('Preview cancelled.')); };
      const timer = setTimeout(() => { cleanup(); reject(new Error('This workbook took too long to preview.')); }, WORKBOOK_WORKER_TIMEOUT_MS);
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

export async function spreadsheetFilePreview(
  bytes: Buffer,
  name: string,
  signal?: AbortSignal,
  view?: SpreadsheetView,
  statKey?: string,
): Promise<GenericFilePreview> {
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
    const cached = cacheGetByKey(version);
    let workbook: Workbook;
    if (cached) {
      if (statKey) {
        cached.statKey = statKey;
        statKeyToVersion.set(statKey, version);
      }
      workbook = cached.workbook;
    } else {
      workbook = await parseWorkbook(bytes, signal);
      signal?.throwIfAborted();
      cachePut(version, workbook, statKey);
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

/** Search a cached complete workbook directly without re-reading disk bytes. */
export function searchCachedSpreadsheetWorkbook(
  workbook: Workbook,
  name: string,
  query: string,
  options: { caseStrict: boolean; wholeWord: boolean },
  limit: number,
  terms?: readonly string[],
): { rows: SpreadsheetSearchRow[]; truncated: boolean } {
  const effectiveTerms = terms && terms.length > 0 ? terms : [query];
  const exactPattern = cellPattern({ query, caseSensitive: options.caseStrict, wholeWord: options.wholeWord });
  const rows: SpreadsheetSearchRow[] = [];
  const sheets = new Map(workbook.sheets.map((sheet, index) => [sheet.name, { sheet, index }]));
  let rowLines: Map<string, number> | undefined;
  const lineFor = (index: number, row: number, column: number) => {
    const sheet = workbook.sheets[index];
    if (!sheet || row <= sheet.firstRow || row > sheet.firstRow + sheet.rows.length ||
      column < sheet.firstColumn || column >= sheet.firstColumn + (sheet.rows[0]?.length ?? 0)) return;
    rowLines ??= renderSpreadsheetAgentMarkdown(path.basename(name), workbook).rowLines;
    return rowLines.get(`${index}:${row}`);
  };
  for (const { sheet, index } of sheets.values()) {
    for (const [r, cells] of sheet.rows.entries()) {
      for (const [c, cell] of cells.entries()) {
        const text = cell.replace(/\r\n|\r|\n/g, ' ').trim();
        if (!text || !exactPattern.test(text)) continue;
        if (rows.length >= limit) return { rows, truncated: true };
        const row = sheet.firstRow + r + 1;
        rows.push({ sheet: sheet.name, row, column: sheet.firstColumn + c + 1, text, readLine: lineFor(index, row, sheet.firstColumn + c) });
      }
    }
  }
  if (rows.length > 0 || effectiveTerms.length <= 1) {
    return { rows, truncated: false };
  }
  const patterns = effectiveTerms.map((term) =>
    cellPattern({ query: term, caseSensitive: options.caseStrict, wholeWord: options.wholeWord }));
  const seenTerms = new Set<number>();
  const hitsByRow: Array<{ rowHitCount: number; entries: SpreadsheetSearchRow[] }> = [];
  for (const { sheet, index } of sheets.values()) {
    for (const [r, cells] of sheet.rows.entries()) {
      const rowTerms = new Set<number>();
      const rowEntries: SpreadsheetSearchRow[] = [];
      for (const [c, cell] of cells.entries()) {
        const text = cell.replace(/\r\n|\r|\n/g, ' ').trim();
        if (!text) continue;
        let matchedAny = false;
        for (let t = 0; t < patterns.length; t += 1) {
          if (patterns[t]!.test(text)) {
            seenTerms.add(t);
            rowTerms.add(t);
            matchedAny = true;
          }
        }
        if (matchedAny) {
          const row = sheet.firstRow + r + 1;
          rowEntries.push({ sheet: sheet.name, row, column: sheet.firstColumn + c + 1, text, readLine: lineFor(index, row, sheet.firstColumn + c) });
        }
      }
      if (rowEntries.length > 0) hitsByRow.push({ rowHitCount: rowTerms.size, entries: rowEntries });
    }
  }
  if (seenTerms.size < patterns.length) return { rows: [], truncated: false };
  hitsByRow.sort((a, b) => b.rowHitCount - a.rowHitCount);
  for (const group of hitsByRow) {
    for (const entry of group.entries) {
      if (rows.length >= limit) return { rows, truncated: true };
      rows.push(entry);
    }
  }
  return { rows, truncated: false };
}

/** Reuse a complete preview for small books. Otherwise scan visible cells in
 * worker batches. Only matching cells cross the thread boundary. */
export async function spreadsheetSearchRows(
  bytes: Buffer,
  name: string,
  query: string,
  options: { caseStrict: boolean; wholeWord: boolean; signal?: AbortSignal; statKey?: string; terms?: readonly string[] },
  limit: number,
): Promise<{ rows: SpreadsheetSearchRow[]; truncated: boolean }> {
  const { signal, statKey, terms } = options;
  const preview = await spreadsheetFilePreview(bytes, name, signal, undefined, statKey);
  if (preview.kind !== 'spreadsheet') return { rows: [], truncated: true };
  const { workbook } = preview;
  const partial = workbook.sheets.some(sheet =>
    sheet.rows.length < sheet.rowCount || (sheet.rows[0]?.length ?? 0) < sheet.columnCount);
  if (!partial) {
    return searchCachedSpreadsheetWorkbook(workbook, name, query, options, limit, terms);
  }
  const pattern = cellPattern({ query, caseSensitive: options.caseStrict, wholeWord: options.wholeWord });
  const rows: SpreadsheetSearchRow[] = [];
  const sheets = new Map(workbook.sheets.map((sheet, index) => [sheet.name, { sheet, index }]));
  let rowLines: Map<string, number> | undefined;
  const lineFor = (index: number, row: number, column: number) => {
    const sheet = workbook.sheets[index];
    if (!sheet || row <= sheet.firstRow || row > sheet.firstRow + sheet.rows.length ||
      column < sheet.firstColumn || column >= sheet.firstColumn + (sheet.rows[0]?.length ?? 0)) return;
    rowLines ??= renderSpreadsheetAgentMarkdown(path.basename(name), workbook).rowLines;
    return rowLines.get(`${index}:${row}`);
  };
  try {
    const result = await parseWorkbook(bytes, signal, { find: { pattern, limit, locationsOnly: false } });
    for (const match of result.matches ?? []) {
      const source = sheets.get(match.sheet);
      const row = match.row + 1;
      const readLine = source && lineFor(source.index, row, match.column);
      rows.push({ ...match, row, column: match.column + 1, readLine });
    }
    if (rows.length > 0 || !terms || terms.length <= 1) {
      return { rows, truncated: result.incomplete ?? true };
    }
    const seenCells = new Set<string>();
    let anyIncomplete = result.incomplete ?? true;
    for (const term of terms) {
      const termPattern = cellPattern({ query: term, caseSensitive: options.caseStrict, wholeWord: options.wholeWord });
      const termRes = await parseWorkbook(bytes, signal, { find: { pattern: termPattern, limit, locationsOnly: false } });
      if (termRes.incomplete ?? true) anyIncomplete = true;
      const matches = termRes.matches ?? [];
      if (matches.length === 0) return { rows: [], truncated: anyIncomplete };
      for (const match of matches) {
        const key = `${match.sheet}:${match.row}:${match.column}`;
        if (seenCells.has(key)) continue;
        seenCells.add(key);
        if (rows.length >= limit) return { rows, truncated: true };
        const source = sheets.get(match.sheet);
        const row = match.row + 1;
        const readLine = source && lineFor(source.index, row, match.column);
        rows.push({ ...match, row, column: match.column + 1, readLine });
      }
    }
    return { rows, truncated: anyIncomplete };
  } catch {
    signal?.throwIfAborted();
    return { rows: [], truncated: true };
  }
}
