import * as XLSX from 'xlsx';

export function spreadsheetFixture(): Buffer {
  const book = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([
    ['产品', '金额', '日期', '合计', '备注'],
    ['StashBase', 1234.5, 46045, 2469, '<script>alert(1)</script>'],
  ]);
  sheet.B2.z = '$#,##0.00';
  sheet.C2.z = 'yyyy-mm-dd';
  sheet.D2.f = 'B2*2';
  XLSX.utils.book_append_sheet(book, sheet, '销售');
  XLSX.utils.book_append_sheet(book, { C4: { t: 's', v: 'Second sheet' }, '!ref': 'C4:C4' }, 'Notes');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([]), 'Empty');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Hidden value']]), 'Hidden');
  book.Workbook = { Sheets: book.SheetNames.map((name) => ({ name, Hidden: name === 'Hidden' ? 1 : 0 })) };
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx', compression: true });
}

/** A one-sheet workbook whose worksheet body is `content`, written as given,
 *  for sheets too large to build cell by cell or that declare a wrong extent. */
export function worksheetFixture(content: string): Buffer {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['placeholder']]), 'Data');
  const zip = XLSX.CFB.read(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }), { type: 'buffer' });
  const sheet = zip.FileIndex[zip.FullPaths.findIndex((path: string) => path.endsWith('xl/worksheets/sheet1.xml'))];
  sheet.content = Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${content}</worksheet>`,
  );
  return Buffer.from(XLSX.CFB.write(zip, { type: 'buffer', fileType: 'zip' }));
}

/** `<row>` elements for `rows` × `columns` numeric cells from row `first` (one-based). */
export function worksheetRows(rows: number, columns: number, first = 1): string {
  const letters = Array.from({ length: columns }, (_, column) => XLSX.utils.encode_col(column));
  let xml = '';
  for (let row = first; row < first + rows; row += 1) {
    xml += `<row r="${row}">`;
    for (let column = 0; column < columns; column += 1) xml += `<c r="${letters[column]}${row}"><v>${(row + column) % 10}</v></c>`;
    xml += '</row>';
  }
  return xml;
}

/** An ODS workbook whose `content.xml` (and optional `META-INF/manifest.xml`) is written as given. */
export function odsContentFixture(contentXml: string, manifestXml?: string): Buffer {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['placeholder']]), 'Data');
  const zip = XLSX.CFB.read(XLSX.write(book, { type: 'buffer', bookType: 'ods', compression: true }), { type: 'buffer' });
  const content = zip.FileIndex[zip.FullPaths.findIndex((entry: string) => entry.endsWith('content.xml'))];
  content.content = Buffer.from(contentXml, 'utf8');
  if (manifestXml !== undefined) {
    const manifest = zip.FileIndex[zip.FullPaths.findIndex((entry: string) => entry.endsWith('META-INF/manifest.xml'))];
    manifest.content = Buffer.from(manifestXml, 'utf8');
  }
  return Buffer.from(XLSX.CFB.write(zip, { type: 'buffer', fileType: 'zip' }));
}

/** Realistic LibreOffice-style ODS fixture with formatted cells, formulas,
 *  trailing repeated empty rows/columns, an offset sheet, an empty sheet,
 *  and a hidden sheet (`table:display="false"`). */
export function odsSpreadsheetFixture(): Buffer {
  return odsContentFixture([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<office:document-content',
    '  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
    '  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
    '  xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
    '  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
    '  xmlns:of="urn:oasis:names:tc:opendocument:xmlns:of:1.2">',
    '  <office:automatic-styles>',
    '    <style:style style:name="ta_visible" style:family="table"><style:table-properties table:display="true"/></style:style>',
    '    <style:style style:name="ta_hidden" style:family="table"><style:table-properties table:display="false"/></style:style>',
    '  </office:automatic-styles>',
    '  <office:body><office:spreadsheet>',
    '    <table:table table:name="Parts" table:style-name="ta_visible">',
    '      <table:table-row>',
    '        <table:table-cell office:value-type="string"><text:p>Part</text:p></table:table-cell>',
    '        <table:table-cell office:value-type="string"><text:p>Price</text:p></table:table-cell>',
    '        <table:table-cell office:value-type="string"><text:p>Date</text:p></table:table-cell>',
    '        <table:table-cell office:value-type="string"><text:p>Total</text:p></table:table-cell>',
    '        <table:table-cell table:number-columns-repeated="1024"/>',
    '      </table:table-row>',
    '      <table:table-row>',
    '        <table:table-cell office:value-type="string"><text:p>Valve A</text:p></table:table-cell>',
    '        <table:table-cell office:value-type="currency" office:currency="EUR" office:value="12.5"><text:p>€12.50</text:p></table:table-cell>',
    '        <table:table-cell office:value-type="date" office:date-value="2026-01-23"><text:p>2026-01-23</text:p></table:table-cell>',
    '        <table:table-cell table:formula="of:=[.B2]*2" office:value-type="float" office:value="25"><text:p>25</text:p></table:table-cell>',
    '      </table:table-row>',
    '      <table:table-row table:number-rows-repeated="1048574">',
    '        <table:table-cell table:number-columns-repeated="1024"/>',
    '      </table:table-row>',
    '    </table:table>',
    '    <table:table table:name="Notes" table:style-name="ta_visible">',
    '      <table:table-row table:number-rows-repeated="3"><table:table-cell/></table:table-row>',
    '      <table:table-row>',
    '        <table:table-cell table:number-columns-repeated="2"/>',
    '        <table:table-cell office:value-type="string"><text:p>Rotterdam dock</text:p></table:table-cell>',
    '      </table:table-row>',
    '    </table:table>',
    '    <table:table table:name="Empty" table:style-name="ta_visible">',
    '      <table:table-row><table:table-cell/></table:table-row>',
    '    </table:table>',
    '    <table:table table:name="Hidden" table:style-name="ta_hidden">',
    '      <table:table-row><table:table-cell office:value-type="string"><text:p>Secret</text:p></table:table-cell></table:table-row>',
    '    </table:table>',
    '  </office:spreadsheet></office:body>',
    '</office:document-content>',
  ].join('\n'));
}
