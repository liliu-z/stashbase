import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { isSpreadsheetPath } from '../shared/file-formats.ts';
import { spreadsheetPreviewSchema } from '../shared/protocols/http/files.ts';
import type { GenericFilePreview } from '../shared/project-files.ts';

type Workbook = Extract<GenericFilePreview, { kind: 'spreadsheet' }>['workbook'];
// Resolved on first parse, not at import: a server or MCP bundle that loads
// this module never fails to start over the parser.
let xlsxModule: string | null = null;
const cache = new Map<string, Workbook>();

export function isSpreadsheetFile(name: string): boolean {
  return isSpreadsheetPath(name);
}

// Resolve the installed parser explicitly, as DOCX does, so this worker works
// in both the source host and the bundled server. Only plain display strings
// cross the boundary; workbook HTML, links and formulas are never executed.
// Formula text is reported beside the value so readers can tell a saved
// result from a typed one.
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { inflateRawSync } = require('node:zlib');
// The preview holds at most ROWS rows and COLUMNS columns of a worksheet.
// SheetJS is asked for only the rows shown, and the cells in them are counted
// from the XML first: a worker out of memory can abort the whole host.
const ROWS = 1000, COLUMNS = 64, CELL_BUDGET = 500000;
const tooLarge = () => new Error('This workbook is too large to preview. Open it in a spreadsheet app.');

/** The cells a worksheet's XML lists, whatever its <dimension> claims: their
 *  extent, how many lie in the first ROWS rows, and how many in the ROWS rows
 *  from the first cell. A cell without a reference follows the one before it. */
function scanCells(data) {
  const tag = /<(?:[\w.-]+:)?(row|c)\b([^>]*)>/g, ref = /\sr="([A-Za-z]*)(\d*)"/;
  const text = data.toString('latin1');
  const found = { cells: 0, early: 0, window: 0, firstRow: Infinity, lastRow: -1, firstColumn: Infinity, lastColumn: -1 };
  let row = -1, column = -1, start = -1;
  for (let match; (match = tag.exec(text)); ) {
    const at = ref.exec(match[2]);
    if (match[1] === 'row') {
      row = at && at[2] ? Number(at[2]) - 1 : row + 1;
      column = -1;
      continue;
    }
    if (at && at[1]) {
      column = 0;
      for (const letter of at[1].toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
      column -= 1;
      row = Number(at[2]) - 1;
    } else column += 1;
    if (found.cells++ === 0) start = row;
    found.firstRow = Math.min(found.firstRow, row);
    found.lastRow = Math.max(found.lastRow, row);
    found.firstColumn = Math.min(found.firstColumn, column);
    found.lastColumn = Math.max(found.lastColumn, column);
    // A self-closed cell is formatting without a value; SheetJS creates none.
    if (match[2].endsWith('/')) continue;
    if (row < ROWS) found.early++;
    // Rows are listed in order; one out of order leaves no window to trust.
    if (row < start) found.window = Infinity;
    else if (row < start + ROWS) found.window++;
  }
  return found;
}

/** Style names whose table-properties mark an ODS worksheet hidden. */
function findHiddenOdsStyles(xml) {
  const hidden = new Set();
  const styleTag = /<(?:[\w.-]+:)?style\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?style>/g;
  for (let match; (match = styleTag.exec(xml)); ) {
    const attrs = match[1];
    if (!/\s(?:[\w.-]+:)?family="table"/.test(attrs)) continue;
    const name = /\s(?:[\w.-]+:)?name="([^"]+)"/.exec(attrs)?.[1];
    if (name && /<(?:[\w.-]+:)?table-properties\b[^>]*\s(?:[\w.-]+:)?display="false"/.test(match[2])) {
      hidden.add(name);
    }
  }
  return hidden;
}

function odsRepeat(attrs, name) {
  const raw = new RegExp('\\s(?:[\\w.-]+:)?' + name + '="(\\d+)"').exec(attrs)?.[1];
  if (!raw) return 1;
  const value = Number(raw);
  return value >= 1 ? value : 1;
}

/** Count valued cells per top-level ODS table before SheetJS parses content.xml.
 *  Trailing empty repeated rows/columns (which LibreOffice Calc always writes)
 *  add zero cells, while repeated valued rows/columns count every materialized
 *  cell because SheetJS expands an entire row repeat once the row starts before
 *  its sheetRows limit. */
function scanOds(contentXml, stylesXml) {
  const hiddenStyles = new Set([...findHiddenOdsStyles(stylesXml), ...findHiddenOdsStyles(contentXml)]);
  const startMatch = /<(?:[\w.-]+:)?spreadsheet\b[^>]*>/.exec(contentXml);
  if (!startMatch) return null;
  const bodyStart = startMatch.index + startMatch[0].length;
  const closeMatches = [...contentXml.slice(bodyStart).matchAll(/<\/(?:[\w.-]+:)?spreadsheet\s*>/g)];
  const body = closeMatches.length > 0
    ? contentXml.slice(bodyStart, bodyStart + closeMatches[closeMatches.length - 1].index)
    : contentXml.slice(bodyStart);
  const token = /<!--[\s\S]*?-->|<(\/?)(?:[\w.-]+:)?(covered-table-cell|table-cell|table-row|table)(?=[\s/>])([^>]*)>/g;
  const sheets = [];
  let tableDepth = 0, current = null;
  let row = 0, inRow = false, rowRepeat = 1, column = 0;
  let inCell = false, cellColRepeat = 1, cellHasValue = false, cellBodyStart = 0;
  let totalEarly = 0;

  const recordCell = (colRepeat) => {
    const count = rowRepeat * colRepeat;
    current.cells += count;
    current.firstRow = Math.min(current.firstRow, row);
    current.lastRow = Math.max(current.lastRow, row + rowRepeat - 1);
    current.firstColumn = Math.min(current.firstColumn, column);
    current.lastColumn = Math.max(current.lastColumn, column + colRepeat - 1);
    if (row < ROWS) {
      current.early += count;
      totalEarly += count;
      if (totalEarly > CELL_BUDGET) throw tooLarge();
    }
    const bucket = Math.floor(row / ROWS);
    current.buckets.set(bucket, (current.buckets.get(bucket) ?? 0) + count);
  };

  for (let match; (match = token.exec(body)); ) {
    if (match[0].startsWith('<!--')) continue;
    const closing = match[1] === '/';
    const name = match[2];
    const attrs = match[3] ?? '';
    const selfClosing = !closing && /\/\s*$/.test(attrs);
    if (name === 'table') {
      if (closing) {
        if (tableDepth === 1 && current) {
          sheets.push(current);
          current = null;
          inRow = false;
          inCell = false;
        }
        tableDepth = Math.max(0, tableDepth - 1);
      } else {
        const styleName = /\s(?:[\w.-]+:)?style-name="([^"]+)"/.exec(attrs)?.[1];
        const entry = {
          hidden: Boolean(styleName && hiddenStyles.has(styleName)),
          cells: 0, early: 0, firstRow: Infinity, lastRow: -1, firstColumn: Infinity, lastColumn: -1,
          buckets: new Map(),
        };
        if (selfClosing) {
          if (tableDepth === 0) sheets.push(entry);
        } else {
          tableDepth += 1;
          if (tableDepth === 1) {
            current = entry;
            row = 0;
            inRow = false;
            inCell = false;
          }
        }
      }
      continue;
    }
    if (tableDepth !== 1 || !current) continue;
    if (name === 'table-row') {
      if (closing) {
        if (inRow) {
          row += rowRepeat;
          inRow = false;
          inCell = false;
        }
      } else {
        const repeat = odsRepeat(attrs, 'number-rows-repeated');
        if (selfClosing) {
          row += repeat;
        } else {
          inRow = true;
          rowRepeat = repeat;
          column = 0;
          inCell = false;
        }
      }
      continue;
    }
    if (!inRow) continue;
    if (name === 'covered-table-cell') {
      if (!closing && !inCell) column += odsRepeat(attrs, 'number-columns-repeated');
      continue;
    }
    if (name === 'table-cell') {
      if (closing) {
        if (inCell) {
          if (cellHasValue || body.slice(cellBodyStart, match.index).trim().length > 0) {
            recordCell(cellColRepeat);
          }
          column += cellColRepeat;
          inCell = false;
        }
      } else {
        const colRepeat = odsRepeat(attrs, 'number-columns-repeated');
        const hasAttrValue = /\s(?:[\w.-]+:)?(?:value-type|formula)="[^"]+"/.test(attrs);
        if (selfClosing) {
          if (hasAttrValue) recordCell(colRepeat);
          column += colRepeat;
        } else {
          inCell = true;
          cellColRepeat = colRepeat;
          cellHasValue = hasAttrValue;
          cellBodyStart = token.lastIndex;
        }
      }
    }
  }
  if (tableDepth === 1 && current) sheets.push(current);
  return { sheets, totalEarly };
}

try {
  const bytes = Buffer.from(workerData.bytes);
  // Bound expansion before the parser inflates OOXML or ODF entries. SheetJS
  // reads the last end-of-directory record in the file, so that record must be
  // the one that ends the file; another inside its comment could list entries
  // this check never saw. ZIP64 and encrypted containers are not supported.
  let end = bytes.length - 4;
  const floor = Math.max(0, bytes.length - 22 - 65535);
  while (end >= floor && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < floor || end + 22 > bytes.length || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length
    || bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6) || bytes.readUInt16LE(end + 8) !== bytes.readUInt16LE(end + 10))
    throw new Error('This file is not a supported spreadsheet workbook.');
  const count = bytes.readUInt16LE(end + 10);
  const directoryStart = bytes.readUInt32LE(end + 16);
  const worksheets = new Map(), parts = new Map();
  let offset = directoryStart, expanded = 0;
  if (count > 10000) throw new Error('This workbook is too complex to preview.');
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50)
      throw new Error('This workbook is damaged or uses an unsupported archive format.');
    const uncompressed = bytes.readUInt32LE(offset + 24);
    const compressed = bytes.readUInt32LE(offset + 20);
    expanded += uncompressed;
    if (expanded > 64 * 1024 * 1024 || (bytes.readUInt16LE(offset + 8) & 1))
      throw new Error('This workbook is too large or encrypted. Open it in a spreadsheet app.');
    const local = bytes.readUInt32LE(offset + 42);
    if (local + 30 > directoryStart || bytes.readUInt32LE(local) !== 0x04034b50)
      throw new Error('This workbook archive is damaged.');
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    if (start + compressed > directoryStart) throw new Error('This workbook archive is damaged.');
    const method = bytes.readUInt16LE(offset + 10);
    if (bytes.readUInt16LE(local + 8) !== method || ![0, 8].includes(method))
      throw new Error('This workbook uses unsupported archive compression.');
    // Check the actual expansion too: declared ZIP sizes alone cannot bound
    // a damaged or adversarial archive before SheetJS decompresses it.
    const packed = bytes.subarray(start, start + compressed);
    const unpacked = method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: Math.max(1, uncompressed) });
    if (unpacked.length !== uncompressed) throw new Error('This workbook archive is damaged.');
    const name = bytes.toString('utf8', offset + 46, offset + 46 + bytes.readUInt16LE(offset + 28)).toLowerCase();
    if (/^xl\/(?:worksheets|macrosheets)\/[^/]+\.xml$/.test(name)) worksheets.set(name, scanCells(unpacked));
    else if (name === 'xl/workbook.xml' || name === 'xl/_rels/workbook.xml.rels'
      || name === 'content.xml' || name === 'styles.xml' || name === 'meta-inf/manifest.xml') {
      parts.set(name, unpacked.toString('utf8'));
    }
    offset += 46 + bytes.readUInt16LE(offset + 28) + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
  const manifest = parts.get('meta-inf/manifest.xml') ?? '';
  if (/<(?:[\w.-]+:)?encryption-data\b/i.test(manifest)) {
    throw new Error('This workbook is password-protected. Open it in a spreadsheet app.');
  }
  const isOoxml = parts.has('xl/workbook.xml');
  const odsScan = !isOoxml && parts.has('content.xml')
    ? scanOds(parts.get('content.xml'), parts.get('styles.xml') ?? '')
    : null;
  const isOds = odsScan !== null;
  if (!isOoxml && !isOds) throw new Error('This file is not a supported spreadsheet workbook.');
  const paths = [];
  if (isOoxml) {
    // SheetJS parses every worksheet, hidden ones too, up to the rows asked for.
    let early = 0;
    for (const found of worksheets.values()) early += found.early;
    if (early > CELL_BUDGET) throw tooLarge();
    // Each sheet's XML by workbook order, as its relationship names it.
    const targets = new Map();
    for (const [relationship] of (parts.get('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<(?:[\w.-]+:)?Relationship\b[^>]*>/g)) {
      const id = /\sId="([^"]*)"/.exec(relationship)?.[1], target = /\sTarget="([^"]*)"/.exec(relationship)?.[1];
      if (id && target) targets.set(id, (target.startsWith('/') ? target.slice(1) : 'xl/' + target).toLowerCase());
    }
    for (const [sheet] of (parts.get('xl/workbook.xml') ?? '').matchAll(/<(?:[\w.-]+:)?sheet\b[^>]*>/g)) {
      paths.push(targets.get(/\s[\w.-]+:id="([^"]*)"/.exec(sheet)?.[1]));
    }
  } else if (odsScan.totalEarly > CELL_BUDGET) {
    throw tooLarge();
  }
  const XLSX = require(workerData.xlsxModule);
  const read = (options) => XLSX.read(bytes, { type: 'buffer', cellHTML: false, cellFormula: true, dense: true, ...options });
  const book = read({ sheetRows: ROWS });
  if (isOoxml && !book.Workbook) throw new Error('This file is not an XLSX workbook.');
  const visible = book.SheetNames
    .map((name, index) => ({ name, index }))
    .filter(({ index }) => isOds ? !odsScan.sheets[index]?.hidden : !book.Workbook.Sheets?.[index]?.Hidden);
  let characters = 0, hasFormulas = false;
  const sheets = visible.slice(0, 20).map(({ name, index }) => {
    let sheet = book.Sheets[name], limit = ROWS;
    const found = isOds ? odsScan.sheets[index] : worksheets.get(paths[index]);
    // The extent covers the declared range, the cells the XML lists and the
    // cells parsed, so a wrong <dimension> neither hides nor miscounts data.
    const range = { s: { r: Infinity, c: Infinity }, e: { r: -1, c: -1 } };
    const cover = (s, e) => {
      range.s = { r: Math.min(range.s.r, s.r), c: Math.min(range.s.c, s.c) };
      range.e = { r: Math.max(range.e.r, e.r), c: Math.max(range.e.c, e.c) };
    };
    let hasParsedCells = false;
    (sheet?.['!data'] ?? []).forEach((cells, r) => cells?.forEach((cell, c) => {
      if (cell) {
        hasParsedCells = true;
        cover({ r, c }, { r, c });
      }
    }));
    const declared = sheet?.['!fullref'] ?? sheet?.['!ref'];
    if (declared && (!isOds || found?.cells || hasParsedCells)) {
      const d = XLSX.utils.decode_range(declared);
      if (d.e.r >= d.s.r && d.e.c >= d.s.c) cover(d.s, d.e);
    }
    if (found?.cells) cover({ r: found.firstRow, c: found.firstColumn }, { r: found.lastRow, c: found.lastColumn });
    if (range.e.r < 0) return { name, firstRow: 0, firstColumn: 0, rowCount: 0, columnCount: 0, rows: [], formulas: [] };
    // A sheet whose cells start past the rows read is read again from there;
    // no cells precede its first, so the same bound holds.
    if (range.s.r >= limit && found?.cells) {
      limit = range.s.r + ROWS;
      if (isOds) {
        // SheetJS's ODS reader parses all tables up to sheetRows, so bound the
        // sum of cells across every sheet through the target bucket first.
        const maxBucket = Math.floor((limit - 1) / ROWS);
        let budget = 0;
        for (const entry of odsScan.sheets) {
          for (const [bucket, count] of entry.buckets) {
            if (bucket <= maxBucket) budget += count;
          }
        }
        if (budget > CELL_BUDGET) throw tooLarge();
        sheet = read({ sheetRows: limit }).Sheets[name];
      } else {
        if (found.window > CELL_BUDGET) throw tooLarge();
        sheet = read({ sheets: index, sheetRows: limit }).Sheets[name];
      }
    }
    const rowCount = range.e.r - range.s.r + 1, columnCount = range.e.c - range.s.c + 1;
    const data = sheet?.['!data'] ?? [];
    const rows = [], formulas = [];
    for (let r = range.s.r; r <= Math.min(range.e.r, range.s.r + ROWS - 1, limit - 1); r++) {
      const row = [];
      for (let c = range.s.c; c <= Math.min(range.e.c, range.s.c + COLUMNS - 1); c++) {
        const cell = data[r]?.[c];
        if (cell?.f) {
          hasFormulas = true;
          if (formulas.length < 2000) {
            const formula = '=' + String(cell.f).slice(0, 8191);
            characters += formula.length;
            formulas.push({ row: r - range.s.r, column: c - range.s.c, formula });
          }
        }
        const value = !cell ? '' : cell.f && cell.v == null ? '=' + cell.f : XLSX.utils.format_cell(cell);
        characters += value.length;
        if (value.length > 32767 || characters > 1000000)
          throw new Error('This workbook contains too much text to preview. Open it in a spreadsheet app.');
        row.push(value);
      }
      rows.push(row);
    }
    return { name, firstRow: range.s.r, firstColumn: range.s.c, rowCount, columnCount, rows, formulas };
  });
  parentPort.postMessage({ workbook: { sheets, sheetCount: visible.length, hasFormulas } });
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
`;

/** Parsing cannot block the host; cancellation terminates its worker. The small
 * content-keyed cache avoids reparsing unchanged files on document refresh. */
async function parseWorkbook(bytes: Buffer, signal?: AbortSignal): Promise<Workbook> {
  signal?.throwIfAborted();
  xlsxModule ??= createRequire(import.meta.url).resolve('xlsx');
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { bytes, xlsxModule },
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
