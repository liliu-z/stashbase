// SheetJS can stop at a row but cannot seek to one. Feed it bounded runs
// from the already checked archive, keeping styles, shared strings and saved
// formula results. No rewritten workbook is ever written to disk.
import * as XLSX from 'xlsx';

const batchCells = 24_000;
const batchBytes = 2 * 1024 * 1024;
const invalid = () => new Error('This worksheet cannot be read safely.');

function* sourceRows(xml, ods) {
  const pattern = ods
    ? /<!--[\s\S]*?-->|<(?:[\w.-]+:)?table-row(?=[\s/>])([^>]*?)(?:\/>|>[\s\S]*?<\/(?:[\w.-]+:)?table-row\s*>)/g
    : /<!--[\s\S]*?-->|<(?:[\w.-]+:)?row(?=[\s/>])([^>]*?)(?:\/>|>[\s\S]*?<\/(?:[\w.-]+:)?row\s*>)/g;
  let next = 0;
  for (const match of xml.matchAll(pattern)) {
    if (match[0].startsWith('<!--')) continue;
    const attrs = match[1];
    const at = ods ? null : /\sr="(\d+)"/.exec(attrs);
    const start = at ? Number(at[1]) - 1 : next;
    const repeat = ods ? Number(/\s(?:[\w.-]+:)?number-rows-repeated="(\d+)"/.exec(attrs)?.[1] ?? 1) : 1;
    next = start + repeat;
    if (start < 0 || !Number.isSafeInteger(next) || repeat < 1) throw invalid();
    if (match[0].endsWith('/>')) continue;
    let text = match[0];
    if (ods) {
      // A repeated row needs parsing once, even when it spans a page break.
      text = text.replace(/\s(?:[\w.-]+:)?number-rows-repeated="\d+"/, '');
    } else if (!at) {
      text = text.replace(/^<((?:[\w.-]+:)?row)/, '<$1 r="' + (start + 1) + '"');
    }
    yield { start, end: next, text };
  }
}

function rowCost(text, ods) {
  if (!ods) return text.match(/<(?:[\w.-]+:)?c(?=[\s/>])/g)?.length ?? 0;
  let cost = 0;
  for (const [, attrs] of text.matchAll(/<(?:[\w.-]+:)?table-cell(?=[\s/>])([^>]*)>/g)) {
    if (!/(?:value-type|formula)=/.test(attrs) && attrs.endsWith('/')) continue;
    cost += Number(/number-columns-repeated="(\d+)"/.exec(attrs)?.[1] ?? 1);
  }
  return cost;
}

// One row at a time, with the original (absolute, zero-based) coordinates.
// Empty gaps in sparse files cost no memory, even at the last Excel row.
export function* worksheetRows(files, source, index, ods, top, bottom) {
  const { part, prefix, suffix, xml } = source;
  const rows = [];
  let cost = 0, size = 0;
  function* flush() {
    if (!rows.length) return;
    const content = Buffer.from(prefix + rows.map(row => row.text).join('') + suffix);
    const book = XLSX.parse_zip({ files: { ...files, [part]: { name: part, type: 2, content } } }, {
      dense: true, cellHTML: false, cellFormula: true, sheets: ods ? 0 : index, WTF: true,
    });
    const sheet = book.Sheets[book.SheetNames[ods ? 0 : index]];
    if (!sheet) throw invalid();
    const data = sheet['!data'] ?? [];
    for (const [i, row] of rows.entries()) {
      const values = data[ods ? i : row.start];
      if (!values) continue;
      for (let r = Math.max(top, row.start); r < Math.min(bottom, row.end); r++) yield [r, values];
    }
    rows.length = cost = size = 0;
  }
  for (const row of sourceRows(xml, ods)) {
    if (row.end <= top || row.start >= bottom) continue;
    const cells = rowCost(row.text, ods);
    if (cells > 500_000) throw invalid();
    if (cost + cells > batchCells || size + row.text.length > batchBytes || rows.length >= 4096) yield* flush();
    rows.push(row);
    cost += cells;
    size += row.text.length;
  }
  yield* flush();
}

export function pageSource(files, path, ods, xml) {
  if (ods) {
    const start = xml.indexOf('>', ods.start) + 1;
    return {
      part: 'content.xml',
      prefix: xml.slice(0, ods.bodyStart) + xml.slice(ods.start, start),
      suffix: '</table:table></office:spreadsheet></office:body></office:document-content>',
      xml: xml.slice(start, ods.end),
    };
  }
  const content = files[path]?.content;
  if (!content) throw invalid();
  return {
    part: path,
    prefix: '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
    suffix: '</sheetData></worksheet>',
    xml: content.toString('utf8'),
  };
}
