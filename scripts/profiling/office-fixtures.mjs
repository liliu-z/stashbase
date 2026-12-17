// Deterministic European office-format test corpus.
//
// Generates an ordinary StashBase project folder containing realistic office
// documents, spreadsheets, presentations, multilingual PDFs/scans, email/text
// encodings, and negative/edge cases. Every generated file uses fixed bytes
// and modification times so runs and diffs are reproducible across machines.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import * as XLSX from 'xlsx';
import { pythonBin } from '../../server/python-host.ts';

const FIXED_TIME = new Date('2026-01-01T00:00:00Z');
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

// ---------- ZIP / container helpers ----------

function xmlEscape(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Build a deterministic ZIP archive (stored entries, fixed DOS timestamp).
 *  Entries preserve insertion order so ODF archives keep `mimetype` first. */
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const crc = zlib.crc32(data) >>> 0;

    const fillCommon = (header) => {
      header.writeUInt16LE(0, 6); // general purpose flags
      header.writeUInt16LE(0, 8); // method 0: stored (valid for OOXML & ODF mimetype)
      header.writeUInt16LE(DOS_TIME, 10);
      header.writeUInt16LE(DOS_DATE, 12);
      header.writeUInt32LE(crc, 14);
      header.writeUInt32LE(data.length, 18);
      header.writeUInt32LE(data.length, 22);
      header.writeUInt16LE(nameBytes.length, 26);
    };

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    fillCommon(local);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    fillCommon(central.subarray(2));
    central.writeUInt32LE(offset, 42);

    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }

  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** Encode a string as Windows-1252 bytes for realistic European legacy exports. */
function encodeWindows1252(text) {
  const cp1252Extra = new Map([
    [0x20ac, 0x80], // €
    [0x2013, 0x96], // –
    [0x2014, 0x97], // —
    [0x2018, 0x91], // ‘
    [0x2019, 0x92], // ’
    [0x201c, 0x93], // “
    [0x201d, 0x94], // ”
    [0x2022, 0x95], // •
    [0x0152, 0x8c], // Œ
    [0x0153, 0x9c], // œ
  ]);
  const out = [];
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code <= 0x7f || (code >= 0xa0 && code <= 0xff)) {
      out.push(code);
    } else if (cp1252Extra.has(code)) {
      out.push(cp1252Extra.get(code));
    } else {
      throw new Error(`Character U+${code.toString(16)} is outside Windows-1252`);
    }
  }
  return Buffer.from(out);
}

function encodeUtf16LeWithBom(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

// ---------- 01-documents ----------

function buildRichDocx() {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const documentXml = `${xml}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>European Advisory Memo — Q1 2026</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">Prepared by </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>Müller &amp; Associés</w:t></w:r><w:r><w:t xml:space="preserve"> for cross-border independent consultants in Düsseldorf, Lyon, and København.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>1. Key Findings</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>VAT reverse-charge wording must appear on intra-EU B2B invoices (Umsatzsteuer-ID).</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Client contracts frequently arrive from LibreOffice Writer (.odt) or legacy Word exports.</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">Revision check: </w:t></w:r><w:del w:id="1" w:author="François"><w:r><w:delText>deprecated clause</w:delText></w:r></w:del><w:ins w:id="2" w:author="Søren"><w:r><w:t>updated GDPR annex 2026</w:t></w:r></w:ins><w:r><w:t xml:space="preserve"> applies immediately.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>2. Fee Schedule</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Consultant</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>City</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Daily Rate</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Katrin Schäfer</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>München</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>€1,150</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Łukasz Kowalski</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Kraków</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>€890</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Elena Peña</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Málaga</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>€960</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:r><w:t>Reference code: NORDIC-AMBER-407.</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>
    <w:sectPr><w:headerReference w:type="default" r:id="rId2"/></w:sectPr>
  </w:body>
</w:document>`;

  const stylesXml = `${xml}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>
</w:styles>`;

  const numberingXml = `${xml}<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
</w:numbering>`;

  const headerXml = `${xml}<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:r><w:t>CONFIDENTIAL — EU ADVISORY HEADER 2026</w:t></w:r></w:p>
</w:hdr>`;

  const footnotesXml = `${xml}<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="1"><w:p><w:r><w:t>Footnote: Rates exclude statutory VAT where reverse charge does not apply.</w:t></w:r></w:p></w:footnote>
</w:footnotes>`;

  const docRelsXml = `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
</Relationships>`;

  return buildZip([
    ['[Content_Types].xml', `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
  <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>
</Types>`],
    ['_rels/.rels', `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`],
    ['word/_rels/document.xml.rels', docRelsXml],
    ['word/document.xml', documentXml],
    ['word/styles.xml', stylesXml],
    ['word/numbering.xml', numberingXml],
    ['word/header1.xml', headerXml],
    ['word/footnotes.xml', footnotesXml],
  ]);
}

function buildOdtProposal() {
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  const contentXml = `${xml}<office:document-content
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
  office:version="1.3">
  <office:body>
    <office:text>
      <text:h text:outline-level="1">Offre de Mission — Strasbourg 2026</text:h>
      <text:p>Client: Coopérative Énergétique du Rhin (Strasbourg &amp; Freiburg im Breisgau).</text:p>
      <text:h text:outline-level="2">Périmètre des travaux</text:h>
      <text:list>
        <text:list-item><text:p>Audit réglementaire des contrats fournisseurs (droit allemand et français).</text:p></text:list-item>
        <text:list-item><text:p>Synthèse bilingue pour le comité de direction (identifiant ODT-RHINE-812).</text:p></text:list-item>
      </text:list>
      <text:h text:outline-level="2">Budget prévisionnel</text:h>
      <table:table table:name="Budget">
        <table:table-row>
          <table:table-cell><text:p>Phase</text:p></table:table-cell>
          <table:table-cell><text:p>Jours</text:p></table:table-cell>
          <table:table-cell><text:p>Montant HT</text:p></table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell><text:p>Diagnostic initial</text:p></table:table-cell>
          <table:table-cell><text:p>6</text:p></table:table-cell>
          <table:table-cell><text:p>€6.900,00</text:p></table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell><text:p>Rapport final</text:p></table:table-cell>
          <table:table-cell><text:p>7</text:p></table:table-cell>
          <table:table-cell><text:p>€7.950,00</text:p></table:table-cell>
        </table:table-row>
      </table:table>
    </office:text>
  </office:body>
</office:document-content>`;

  const manifestXml = `${xml}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
  <manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>
</manifest:manifest>`;

  const stylesXml = `${xml}<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" office:version="1.3"/>`;

  return buildZip([
    ['mimetype', 'application/vnd.oasis.opendocument.text'],
    ['META-INF/manifest.xml', manifestXml],
    ['content.xml', contentXml],
    ['styles.xml', stylesXml],
  ]);
}

function buildRtfEngagement() {
  return [
    '{\\rtf1\\ansi\\ansicpg1252\\deff0',
    '{\\fonttbl{\\f0\\fswiss Helvetica;}}',
    '\\fs28\\b Mandatsvereinbarung (Engagement Letter)\\b0\\fs22\\par',
    '\\par',
    'Mandant: B\\\'e4ckerei & M\\\'fchle Gr\\\'fcnwald GmbH, Stra\\\'dfe des Friedens 14, D\\\'fcsseldorf.\\par',
    'Honorarvereinbarung: Pauschalhonorar \\\'80 3.400,00 zzgl. gesetzlicher MwSt.\\par',
    '\\par',
    '\\b Leistungen:\\b0\\par',
    '- Pr\\\'fcfung der Jahresabschl\\\'fcsse und Pr\\\'e9sentation f\\\'fcr die Gesellschafter.\\par',
    '- Aktenzeichen: RTF-ALPINE-309.\\par',
    '}',
    '',
  ].join('\r\n');
}

function buildLegacyDocStub() {
  // Valid OLE2 CFB container with WordDocument stream (as Word 97-2003 writes).
  const cfb = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(cfb, '/WordDocument', Buffer.from('Legacy Word 97-2003 binary fixture for StashBase.', 'latin1'));
  return Buffer.from(XLSX.CFB.write(cfb, { type: 'buffer' }));
}

// ---------- 02-spreadsheets-csv ----------

function buildEuXlsx() {
  const book = XLSX.utils.book_new();
  const invoices = XLSX.utils.aoa_to_sheet([
    ['Invoice ID', 'Client', 'City', 'Date', 'Net (EUR)', 'VAT 19%', 'Gross (EUR)', 'Notes'],
    ['INV-2026-01', 'Müller Beratung GmbH', 'Berlin', 46037, 2400.0, 456.0, 2856.0, 'Reverse charge N/A (domestic)'],
    ['INV-2026-02', 'Atelier Lumière SAS', 'Lyon', 46044, 3150.5, 0.0, 3150.5, 'Intra-EU B2B — 0% VAT'],
    ['INV-2026-03', 'Van der Berg BV', 'Rotterdam', 46052, 1875.0, 0.0, 1875.0, '<script>alert(1)</script>'],
    ['INV-2026-04', 'Kowalski Studio Sp. z o.o.', 'Kraków', 46060, 1290.0, 0.0, 1290.0, 'Formula without cached value in G6'],
    ['Total', '', '', '', 8715.5, 456.0, 9171.5, 'Marker: XLSX-EURO-519'],
  ]);
  for (const row of [2, 3, 4, 5, 6]) {
    invoices[`E${row}`].z = '€#,##0.00';
    invoices[`F${row}`].z = '€#,##0.00';
    invoices[`G${row}`].z = '€#,##0.00';
  }
  for (const row of [2, 3, 4, 5]) invoices[`D${row}`].z = 'yyyy-mm-dd';
  invoices.F2.f = 'E2*0.19';
  invoices.G2.f = 'E2+F2';
  invoices.E6.f = 'SUM(E2:E5)';
  invoices.G6.f = 'SUM(G2:G5)';
  // Uncached formula cell to verify fallback formula display
  invoices.H7 = { t: 'n', f: 'E6*1.19' };
  invoices['!ref'] = 'A1:H7';

  const notes = {
    C4: { t: 's', v: 'København — quarterly filing checklist' },
    C5: { t: 's', v: 'Ensure IBAN and BIC appear on every EUR invoice.' },
    '!ref': 'C4:C5',
  };
  const empty = XLSX.utils.aoa_to_sheet([]);
  const hidden = XLSX.utils.aoa_to_sheet([['Internal Rate Card — Do Not Surface'], ['Partner', 1800]]);

  XLSX.utils.book_append_sheet(book, invoices, 'Invoices_2026');
  XLSX.utils.book_append_sheet(book, notes, 'Notes');
  XLSX.utils.book_append_sheet(book, empty, 'Empty');
  XLSX.utils.book_append_sheet(book, hidden, 'Hidden_Rates');
  book.Workbook = {
    Sheets: book.SheetNames.map((name) => ({ name, Hidden: name === 'Hidden_Rates' ? 1 : 0 })),
  };
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx', compression: true });
}

function buildLibreOfficeOds() {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['placeholder']]), 'Data');
  const zip = XLSX.CFB.read(XLSX.write(book, { type: 'buffer', bookType: 'ods', compression: true }), { type: 'buffer' });
  const content = zip.FileIndex[zip.FullPaths.findIndex((entry) => entry.endsWith('content.xml'))];
  content.content = Buffer.from([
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
    '    <table:table table:name="Budget_EU" table:style-name="ta_visible">',
    '      <table:table-row>',
    '        <table:table-cell office:value-type="string"><text:p>Category</text:p></table:table-cell>',
    '        <table:table-cell office:value-type="string"><text:p>Q1 (EUR)</text:p></table:table-cell>',
    '        <table:table-cell office:value-type="string"><text:p>Q2 (EUR)</text:p></table:table-cell>',
    '        <table:table-cell office:value-type="string"><text:p>H1 Total</text:p></table:table-cell>',
    '        <table:table-cell table:number-columns-repeated="1020"/>',
    '      </table:table-row>',
    '      <table:table-row>',
    '        <table:table-cell office:value-type="string"><text:p>Büromiete (Zürich)</text:p></table:table-cell>',
    '        <table:table-cell office:value-type="currency" office:currency="EUR" office:value="2700"><text:p>€2,700.00</text:p></table:table-cell>',
    '        <table:table-cell office:value-type="currency" office:currency="EUR" office:value="2700"><text:p>€2,700.00</text:p></table:table-cell>',
    '        <table:table-cell table:formula="of:=[.B2]+[.C2]" office:value-type="currency" office:currency="EUR" office:value="5400"><text:p>€5,400.00</text:p></table:table-cell>',
    '      </table:table-row>',
    '      <table:table-row>',
    '        <table:table-cell office:value-type="string"><text:p>Reisekosten (Bahn &amp; Thalys)</text:p></table:table-cell>',
    '        <table:table-cell office:value-type="currency" office:currency="EUR" office:value="640.5"><text:p>€640.50</text:p></table:table-cell>',
    '        <table:table-cell office:value-type="currency" office:currency="EUR" office:value="812.25"><text:p>€812.25</text:p></table:table-cell>',
    '        <table:table-cell table:formula="of:=[.B3]+[.C3]" office:value-type="currency" office:currency="EUR" office:value="1452.75"><text:p>€1,452.75</text:p></table:table-cell>',
    '      </table:table-row>',
    '      <table:table-row table:number-rows-repeated="1048573">',
    '        <table:table-cell table:number-columns-repeated="1024"/>',
    '      </table:table-row>',
    '    </table:table>',
    '    <table:table table:name="Comments" table:style-name="ta_visible">',
    '      <table:table-row table:number-rows-repeated="2"><table:table-cell/></table:table-row>',
    '      <table:table-row>',
    '        <table:table-cell table:number-columns-repeated="1"/>',
    '        <table:table-cell office:value-type="string"><text:p>ODS-DANUBE-624: verified with Steuerberater.</text:p></table:table-cell>',
    '      </table:table-row>',
    '    </table:table>',
    '    <table:table table:name="Hidden_Draft" table:style-name="ta_hidden">',
    '      <table:table-row><table:table-cell office:value-type="string"><text:p>Confidential hidden sheet</text:p></table:table-cell></table:table-row>',
    '    </table:table>',
    '  </office:spreadsheet></office:body>',
    '</office:document-content>',
  ].join('\n'), 'utf8');
  return Buffer.from(XLSX.CFB.write(zip, { type: 'buffer', fileType: 'zip' }));
}

function buildLegacyXls() {
  const book = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([
    ['Datum', 'Empfänger', 'Ort', 'Betrag (EUR)', 'Kategorie'],
    ['2026-01-12', 'Deutsche Bahn AG', 'München', 148.9, 'Reisekosten'],
    ['2026-01-19', 'SBB CFF FFS', 'Zürich', 96.5, 'Reisekosten'],
    ['2026-01-27', 'Kanzlei Weber', 'Wien', 620.0, 'Beratung (XLS-VIENNA-114)'],
  ]);
  XLSX.utils.book_append_sheet(book, sheet, 'Ausgaben');
  return XLSX.write(book, { type: 'buffer', bookType: 'xls' });
}

function buildEuCsvUtf8Semicolon() {
  return [
    'Buchungstag;Empfänger;Verwendungszweck;Betrag (EUR);Währung',
    '2026-01-05;Bäckerei Café Kron;Team-Frühstück;"-42,80";EUR',
    '2026-01-09;Atelier Lumière SAS;"Rechnung 2026-02\nProjekt: Straße & Brücke";"3.150,50";EUR',
    '2026-01-14;Søren Lind Consulting;Workshop København;"-950,00";EUR',
    '2026-01-22;Finanzamt Mitte;Umsatzsteuer-Voranmeldung Q4;"-1.480,25";EUR',
    '',
  ].join('\r\n');
}

function buildEuCsvWin1252Semicolon() {
  const text = [
    'Datum;Kunde;Stadt;Beschreibung;Betrag',
    '15.01.2026;Müller & Söhne GmbH;Düsseldorf;Beratung Straße 12;1.250,00 €',
    '18.01.2026;Société Générale Client;Évreux;Étude réglementaire;2.400,50 €',
    '21.01.2026;Diseño Ibérico SL;Málaga;Revisión anual;890,00 €',
    '',
  ].join('\r\n');
  return encodeWindows1252(text);
}

function buildExcelUtf16Tsv() {
  const text = [
    'Date\tVendor\tCity\tAmount\tNote',
    '2026-01-10\tCafé Central\tWien\t€34.50\tClient coffee',
    '2026-01-16\tNordic Print AB\tMalmö\t€215.00\tHandouts (UTF16-MALMO-205)',
    '',
  ].join('\r\n');
  return encodeUtf16LeWithBom(text);
}

function buildLargeCsv(rows = 2500) {
  const cities = ['Berlin', 'Lyon', 'Rotterdam', 'Wien', 'Zürich', 'Kraków', 'København', 'Málaga'];
  const lines = ['RowID;Date;City;Account;Amount_EUR;Status'];
  for (let i = 1; i <= rows; i += 1) {
    const city = cities[i % cities.length];
    const day = String(((i - 1) % 28) + 1).padStart(2, '0');
    const month = String((((i - 1) >> 5) % 12) + 1).padStart(2, '0');
    const amount = `${(100 + (i * 17) % 4500)},${String((i * 13) % 100).padStart(2, '0')}`;
    lines.push(`TX-${String(i).padStart(5, '0')};2026-${month}-${day};${city};EU-40${i % 9};"${amount}";${i % 7 === 0 ? 'Pending' : 'Settled'}`);
  }
  return `${lines.join('\n')}\n`;
}

// ---------- 03-presentations ----------

function buildPptxDeck() {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const slide = (title, bullets) => `${xml}<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr/>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:bodyPr/><a:p><a:r><a:t>${xmlEscape(title)}</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:bodyPr/>${bullets.map((line) => `<a:p><a:r><a:t>${xmlEscape(line)}</a:t></a:r></a:p>`).join('')}</p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

  const slide3Table = `${xml}<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr/>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:bodyPr/><a:p><a:r><a:t>Regional Pipeline — Slide 3</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:graphicFrame>
      <p:nvGraphicFramePr><p:cNvPr id="4" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
      <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>
        <a:tr h="370840"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>Region</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>Forecast</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
        <a:tr h="370840"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>DACH (Düsseldorf / Zürich)</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>€48,000</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
        <a:tr h="370840"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>Nordics (Malmö / København)</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>€31,500</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
      </a:tbl></a:graphicData></a:graphic>
    </p:graphicFrame>
  </p:spTree></p:cSld>
</p:sld>`;

  const notesSlide1 = `${xml}<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr/>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:bodyPr/><a:p><a:r><a:t>Speaker note: highlight PPTX-GENEVA-903 compliance milestone.</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:notes>`;

  return buildZip([
    ['[Content_Types].xml', `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide3.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>
</Types>`],
    ['_rels/.rels', `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`],
    ['ppt/presentation.xml', `${xml}<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
    <p:sldId id="257" r:id="rId2"/>
    <p:sldId id="258" r:id="rId3"/>
  </p:sldIdLst>
</p:presentation>`],
    ['ppt/_rels/presentation.xml.rels', `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide3.xml"/>
</Relationships>`],
    ['ppt/slides/_rels/slide1.xml.rels', `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>`],
    ['ppt/slides/slide1.xml', slide('Q1 2026 Client Review — Genève', [
      'Independent advisory practice overview',
      'Cross-border EU engagements and deliverables',
    ])],
    ['ppt/slides/slide2.xml', slide('Key Risks & Mitigations', [
      'Multi-language contract templates (DE / FR / EN)',
      'Local-first document storage for GDPR confidentiality',
    ])],
    ['ppt/slides/slide3.xml', slide3Table],
    ['ppt/notesSlides/notesSlide1.xml', notesSlide1],
  ]);
}

function buildOdpDeck() {
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  const contentXml = `${xml}<office:document-content
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
  xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
  office:version="1.3">
  <office:body>
    <office:presentation>
      <draw:page draw:name="Slide 1">
        <draw:frame presentation:class="title"><draw:text-box><text:p>Projektübersicht — Wien 2026</text:p></draw:text-box></draw:frame>
        <draw:frame presentation:class="outline"><draw:text-box>
          <text:p>Erstellt mit LibreOffice Impress (ODP-ALPS-741).</text:p>
          <text:p>Fokus: lokale Office-Formate ohne Cloud-Zwang.</text:p>
        </draw:text-box></draw:frame>
      </draw:page>
      <draw:page draw:name="Slide 2">
        <draw:frame presentation:class="title"><draw:text-box><text:p>Nächste Schritte</text:p></draw:text-box></draw:frame>
        <draw:frame presentation:class="outline"><draw:text-box>
          <text:p>1. Kundenfeedback aus Österreich und der Schweiz sammeln.</text:p>
          <text:p>2. Unterstützung für ODT, ODS und ODP vereinheitlichen.</text:p>
        </draw:text-box></draw:frame>
      </draw:page>
    </office:presentation>
  </office:body>
</office:document-content>`;

  const manifestXml = `${xml}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.presentation"/>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
</manifest:manifest>`;

  return buildZip([
    ['mimetype', 'application/vnd.oasis.opendocument.presentation'],
    ['META-INF/manifest.xml', manifestXml],
    ['content.xml', contentXml],
  ]);
}

// ---------- 04-pdf-and-ocr ----------

function generatePdfAndScanAssets(targetDir) {
  const digitalPdf = path.join(targetDir, '01-eu-policy-brief.pdf');
  const scannedPdf = path.join(targetDir, '02-scanned-invoice-eu.pdf');
  const receiptPng = path.join(targetDir, '03-scanned-receipt-eu.png');

  const pyScript = [
    'import sys, pymupdf',
    'digital_out, scan_out, png_out = sys.argv[1], sys.argv[2], sys.argv[3]',
    '',
    '# 1) 3-page multilingual born-digital PDF with European diacritics',
    'doc = pymupdf.open()',
    'pages = [',
    '  ("EU Independent Practice Brief — 2026", [',
    '    "Executive Summary (EN / DE / FR / ES)",',
    '    "Independent consultants across Europe store contracts, invoices, and briefs locally.",',
    '    "Deutsch: Übersicht der Maßnahmen für grenzüberschreitende Beratung in Düsseldorf & München.",',
    '    "Français: Évaluation financière et conformité réglementaire à Lyon et Strasbourg.",',
    '    "Español: Información contractual y facturación anual en Málaga.",',
    '    "Reference token: PDF-BRUSSELS-208",',
    '  ]),',
    '  ("Page 2 — Fee & Tax Summary", [',
    '    "Region           | Rate (EUR) | VAT Treatment",',
    '    "Germany (DE)     | 1,150.00   | 19% MwSt (domestic)",',
    '    "France (FR)      | 1,050.00   | 0% Reverse Charge",',
    '    "Netherlands (NL) | 1,100.00   | 0% Reverse Charge",',
    '    "Denmark (DK)     | 1,200.00   | 0% Reverse Charge",',
    '  ]),',
    '  ("Page 3 — Archiving & Retention", [',
    '    "Statutory retention periods range from 6 to 10 years across EU member states.",',
    '    "Keep original PDFs untouched; derived search text remains separate in app data.",',
    '  ]),',
    ']',
    'for title, lines in pages:',
    '  p = doc.new_page(width=595, height=842)',
    '  p.insert_text((56, 72), title, fontsize=16)',
    '  y = 112',
    '  for line in lines:',
    '    p.insert_text((56, y), line, fontsize=11)',
    '    y += 22',
    'doc.save(digital_out, garbage=4, deflate=True, no_new_id=True)',
    'doc.close()',
    '',
    '# 2) 2-page image-only scanned European invoice (forces OCR)',
    'src = pymupdf.open()',
    'inv_pages = [',
    '  ("RECHNUNG / FACTURE Nr. RE-2026-0412", [',
    '    "Müller & Söhne Beratung GmbH",',
    '    "Königsallee 42, 40212 Düsseldorf, Deutschland",',
    '    "Leistungszeitraum: 01.01.2026 - 31.01.2026",',
    '    "Beschreibung: Beratungsleistung Strategie & Compliance",',
    '    "Nettobetrag: EUR 4.250,00   |   USt-IdNr: DE298114002",',
    '    "Échéance de paiement: 15.02.2026",',
    '    "Scan marker: SCAN-RHINE-991",',
    '  ]),',
    '  ("ANLAGE / ANNEXE — Stundennachweis", [',
    '    "08.01.2026  Workshop Zürich          8.0 h",',
    '    "14.01.2026  Vertragsprüfung Lyon     6.5 h",',
    '    "22.01.2026  Abschlussbericht         9.5 h",',
    '  ]),',
    ']',
    'for title, lines in inv_pages:',
    '  p = src.new_page(width=595, height=842)',
    '  p.insert_text((56, 80), title, fontsize=18)',
    '  y = 128',
    '  for line in lines:',
    '    p.insert_text((56, y), line, fontsize=13)',
    '    y += 28',
    'scan = pymupdf.open()',
    'for page in src:',
    '  pix = page.get_pixmap(dpi=200, colorspace=pymupdf.csGRAY)',
    '  sp = scan.new_page(width=page.rect.width, height=page.rect.height)',
    '  sp.insert_image(sp.rect, pixmap=pix)',
    'scan.save(scan_out, garbage=4, deflate=True, no_new_id=True)',
    'scan.close()',
    'src.close()',
    '',
    '# 3) PNG receipt for image preview + OCR',
    'rc = pymupdf.open()',
    'rp = rc.new_page(width=420, height=300)',
    'rp.insert_text((32, 48), "QUITTUNG / RECEIPT", fontsize=18)',
    'rp.insert_text((32, 88), "Café Bahnhofplatz, Zürich", fontsize=14)',
    'rp.insert_text((32, 120), "Datum: 2026-01-19   MwSt 8.1%", fontsize=13)',
    'rp.insert_text((32, 152), "2x Espresso + Gipfeli   CHF 18.50", fontsize=13)',
    'rp.insert_text((32, 196), "Ref: IMG-ZURICH-337", fontsize=13)',
    'rp.get_pixmap(dpi=180).save(png_out)',
    'rc.close()',
  ].join('\n');

  try {
    execFileSync(pythonBin(), ['-I', '-c', pyScript, digitalPdf, scannedPdf, receiptPng], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    return { pythonAssetsGenerated: true };
  } catch (error) {
    const reason = error.stderr?.toString().trim().split('\n').at(-1) || error.message;
    // Fallback minimal ASCII PDF so `--prepare` still succeeds if python venv isn't installed yet.
    const minimalPdf = '%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj\n4 0 obj<< /Length 73 >>stream\nBT /F1 14 Tf 56 760 Td (EU Brief fallback - PDF-BRUSSELS-208) Tj ET\nendstream\nendobj\n5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\nxref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000241 00000 n \n0000000364 00000 n \ntrailer<< /Size 6 /Root 1 0 R >>\nstartxref\n434\n%%EOF\n';
    fs.writeFileSync(digitalPdf, minimalPdf, 'utf8');
    // 1x1 valid PNG fallback
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=',
      'base64',
    );
    fs.writeFileSync(receiptPng, tinyPng);
    return { pythonAssetsGenerated: false, warning: reason };
  }
}

// ---------- 05-text-email-web ----------

function buildClientEml() {
  return [
    'From: Claire Moreau <claire.moreau@atelier-lumiere.example>',
    'To: Advisor <advisor@practice.example>',
    'Date: Thu, 15 Jan 2026 09:42:00 +0100',
    'Subject: =?UTF-8?Q?R=C3=A9vision_contrat_Strasbourg_-_Q1_2026?=',
    'Message-ID: <msg-20260115-01@atelier-lumiere.example>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="sb-boundary-2026"',
    '',
    '--sb-boundary-2026',
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    'Bonjour,',
    '',
    'Merci pour le projet de contrat. Pouvez-vous vérifier la clause de TVA intracommunautaire',
    'ainsi que l’échéance à 30 jours ? Référence dossier : EML-LYON-558.',
    '',
    'Bien cordialement,',
    'Claire Moreau',
    '',
    '--sb-boundary-2026',
    'Content-Type: text/html; charset="utf-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    '<html><body><p>Bonjour,</p><p>Merci pour le projet de contrat. Référence dossier : <strong>EML-LYON-558</strong>.</p></body></html>',
    '--sb-boundary-2026--',
    '',
  ].join('\r\n');
}

function buildLegacyTxtWin1252() {
  return encodeWindows1252([
    'Notizen zur Steuerberatung (Windows-1252 Export)',
    '------------------------------------------------',
    'Mandant: Müller & Söhne GmbH, Düsseldorf',
    'Betrag: 4.250,00 € — Rückfrage wegen Übergangsregelung.',
    'Marker: TXT-WIN1252-418',
    '',
  ].join('\r\n'));
}

function buildLegacyTxtUtf16() {
  return encodeUtf16LeWithBom([
    'Nordic Client Notes (UTF-16LE BOM)',
    'Meeting in København & Malmö regarding Q2 retainer (€2,900).',
    'Marker: TXT-UTF16-419',
    '',
  ].join('\r\n'));
}

function buildLegacyHtmlWin1252() {
  return encodeWindows1252([
    '<!doctype html>',
    '<html lang="de"><head><meta charset="windows-1252"><title>Quartalsbericht 2026</title>',
    '<style>.hidden-css-token-xyz { color: #224; }</style>',
    '<script>const hiddenJsTokenXyz = 42;</script>',
    '</head><body>',
    '<article><h1>Quartalsbericht — München &amp; Zürich</h1>',
    '<p>Gesamtumsatz im ersten Quartal: 14.850,00 € ohne Umsatzsteuer.</p>',
    '<p>Prüfvermerk: HTML-WIN1252-602 für interne Nachweise.</p>',
    '</article></body></html>',
    '',
  ].join('\n'));
}

function buildProjectJson() {
  return `${JSON.stringify({
    practice: 'Independent Advisory EU',
    currency: 'EUR',
    offices: [
      { city: 'Düsseldorf', vatRate: 0.19, contact: 'Katrin Schäfer' },
      { city: 'Lyon', vatRate: 0.2, contact: 'Claire Moreau' },
      { city: 'København', vatRate: 0.25, contact: 'Søren Lind' },
    ],
    marker: 'JSON-EU-701',
  }, null, 2)}\n`;
}

// ---------- 06-edge-and-broken ----------

function buildEncryptedMockOds() {
  const manifestXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">',
    '  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/>',
    '  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml">',
    '    <manifest:encryption-data manifest:checksum-type="SHA256" manifest:checksum="AAAA">',
    '      <manifest:algorithm manifest:algorithm-name="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/>',
    '    </manifest:encryption-data>',
    '  </manifest:file-entry>',
    '</manifest:manifest>',
  ].join('\n');
  return buildZip([
    ['mimetype', 'application/vnd.oasis.opendocument.spreadsheet'],
    ['META-INF/manifest.xml', manifestXml],
    ['content.xml', Buffer.from([0x9a, 0x3b, 0x11, 0xf2, 0x00, 0x44, 0x89, 0xee])],
  ]);
}

function buildOversizedXlsx() {
  // Exceeds the 500,000-cell budget within the first 1,000 rows (1,000 x 501 = 501,000 cells).
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['placeholder']]), 'BigGrid');
  const zip = XLSX.CFB.read(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }), { type: 'buffer' });
  const sheet = zip.FileIndex[zip.FullPaths.findIndex((entry) => entry.endsWith('xl/worksheets/sheet1.xml'))];
  const letters = Array.from({ length: 501 }, (_, col) => XLSX.utils.encode_col(col));
  const chunks = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'];
  for (let row = 1; row <= 1000; row += 1) {
    let rowXml = `<row r="${row}">`;
    for (let col = 0; col < 501; col += 1) rowXml += `<c r="${letters[col]}${row}"><v>1</v></c>`;
    rowXml += '</row>';
    chunks.push(rowXml);
  }
  chunks.push('</sheetData></worksheet>');
  sheet.content = Buffer.from(chunks.join(''), 'utf8');
  return Buffer.from(XLSX.CFB.write(zip, { type: 'buffer', fileType: 'zip' }));
}

function buildCorpusReadme() {
  return [
    '# Office Format Test Corpus (European Independent Professionals)',
    '',
    'Open the numbered folders below in Documents mode to check visual rendering,',
    'encoding fallbacks, search hits, and error states.',
    '',
    '## Folders',
    '',
    '- `01-documents/`: Word `.docx` (headings, table, tracked changes, header/footnote), LibreOffice `.odt`, `.rtf`, legacy `.doc`.',
    '- `02-spreadsheets-csv/`: `.xlsx`, LibreOffice `.ods`, legacy `.xls`, semicolon UTF-8 `.csv`, Windows-1252 `.csv`, UTF-16LE `.tsv`, 2,500-row `.csv`.',
    '- `03-presentations/`: PowerPoint `.pptx` (3 slides + table + speaker notes), LibreOffice `.odp`.',
    '- `04-pdf-and-ocr/`: Multilingual born-digital `.pdf`, 2-page German/French image-only scanned `.pdf` (OCR), receipt `.png` (OCR).',
    '- `05-text-email-web/`: `.eml` email thread, Windows-1252 `.txt`, UTF-16LE `.txt`, Windows-1252 `.html`, `.json`.',
    '- `06-edge-and-broken/`: Empty `.docx`, corrupted `.xlsx` & `.pdf`, encrypted `.ods`, oversized 501k-cell `.xlsx`, and Office/LibreOffice lock files.',
    '',
    '## Quick Visual Checklist',
    '',
    '1. Do European diacritics (`äöüßéèçñøł`) and `€` display cleanly without mojibake?',
    '2. Which unsupported formats (`.odt`, `.pptx`, `.odp`, `.xls`, `.rtf`, `.eml`) need preview or extraction next?',
    '3. Do Windows-1252 / UTF-16 CSV files explain or handle encoding cleanly?',
    '4. Do broken, encrypted, and oversized files show clear recovery states without hanging?',
    '5. Are lock files (`~$locked-memo.docx`, `.~lock.budget.ods#`) hidden from Files?',
    '',
  ].join('\n');
}

// ---------- Manifest & queries ----------

export const OFFICE_CORPUS_FILES = [
  { path: 'README.md', group: 'guide', convertible: false, note: 'Human review guide' },

  { path: '01-documents/01-eu-consulting-memo.docx', group: 'documents', convertible: true, note: 'Rich DOCX with EU diacritics, table, tracked changes, header & footnote' },
  { path: '01-documents/02-libreoffice-proposal.odt', group: 'documents', convertible: false, note: 'LibreOffice Writer ODT (gap candidate)' },
  { path: '01-documents/03-client-engagement.rtf', group: 'documents', convertible: false, note: 'RTF 1.x with CP1252 escapes (currently raw source)' },
  { path: '01-documents/04-legacy-contract.doc', group: 'documents', convertible: false, note: 'Legacy Word 97-2003 OLE2 .doc' },

  { path: '02-spreadsheets-csv/01-eu-vat-ledger.xlsx', group: 'spreadsheets', convertible: false, note: 'Multi-sheet EU VAT XLSX with formulas & hidden sheet' },
  { path: '02-spreadsheets-csv/02-libreoffice-budget.ods', group: 'spreadsheets', convertible: false, note: 'LibreOffice Calc ODS with currency, formulas & repeated trailing rows' },
  { path: '02-spreadsheets-csv/03-legacy-expenses.xls', group: 'spreadsheets', convertible: false, note: 'Legacy BIFF8 .xls (gap candidate)' },
  { path: '02-spreadsheets-csv/04-eu-bank-export-utf8-semicolon.csv', group: 'spreadsheets', convertible: false, note: 'UTF-8 semicolon CSV with comma decimals & multiline cell' },
  { path: '02-spreadsheets-csv/05-eu-excel-win1252-semicolon.csv', group: 'spreadsheets', convertible: false, note: 'Windows-1252 semicolon CSV (EU Excel default)' },
  { path: '02-spreadsheets-csv/06-excel-utf16le-tsv.tsv', group: 'spreadsheets', convertible: false, note: 'UTF-16LE BOM TSV (Excel Unicode Text)' },
  { path: '02-spreadsheets-csv/07-large-transactions.csv', group: 'spreadsheets', convertible: false, note: '2,500-row semicolon CSV for scroll & paging' },

  { path: '03-presentations/01-quarterly-review.pptx', group: 'presentations', convertible: false, note: 'PowerPoint PPTX with 3 slides, table & speaker notes (gap candidate)' },
  { path: '03-presentations/02-libreoffice-deck.odp', group: 'presentations', convertible: false, note: 'LibreOffice Impress ODP (gap candidate)' },

  { path: '04-pdf-and-ocr/01-eu-policy-brief.pdf', group: 'pdf-ocr', convertible: true, note: '3-page multilingual EU born-digital PDF' },
  { path: '04-pdf-and-ocr/02-scanned-invoice-eu.pdf', group: 'pdf-ocr', convertible: true, optionalWithoutPython: true, note: '2-page German/French image-only scanned PDF (OCR)' },
  { path: '04-pdf-and-ocr/03-scanned-receipt-eu.png', group: 'pdf-ocr', convertible: true, note: 'German/French receipt PNG (image preview + OCR)' },

  { path: '05-text-email-web/01-client-thread.eml', group: 'text-email', convertible: false, note: 'RFC 5322 multipart .eml archive' },
  { path: '05-text-email-web/02-legacy-notes-win1252.txt', group: 'text-email', convertible: false, note: 'Windows-1252 plain text fallback' },
  { path: '05-text-email-web/03-legacy-notes-utf16le.txt', group: 'text-email', convertible: false, note: 'UTF-16LE BOM plain text fallback' },
  { path: '05-text-email-web/04-saved-report-win1252.html', group: 'text-email', convertible: false, note: 'Windows-1252 HTML with style/script exclusion' },
  { path: '05-text-email-web/05-project-config.json', group: 'text-email', convertible: false, note: 'Nested EU JSON outline' },

  { path: '06-edge-and-broken/01-empty.docx', group: 'edge', convertible: true, expectFailure: true, note: '0-byte DOCX (must fail cleanly)' },
  { path: '06-edge-and-broken/02-corrupted.xlsx', group: 'edge', convertible: false, note: 'Corrupted XLSX bytes' },
  { path: '06-edge-and-broken/03-corrupted.pdf', group: 'edge', convertible: true, expectFailure: true, note: 'Corrupted PDF bytes (must fail cleanly)' },
  { path: '06-edge-and-broken/04-encrypted-mock.ods', group: 'edge', convertible: false, note: 'Encrypted ODS manifest' },
  { path: '06-edge-and-broken/05-oversized-grid.xlsx', group: 'edge', convertible: false, note: '501,000-cell XLSX exceeding preview budget' },
];

export const LOCK_FILES = [
  '06-edge-and-broken/~$locked-memo.docx',
  '06-edge-and-broken/.~lock.budget.ods#',
];

export const OFFICE_SEARCH_QUERIES = [
  { name: 'docx-marker', query: 'NORDIC-AMBER-407', target: '01-documents/01-eu-consulting-memo.docx' },
  { name: 'docx-diacritics', query: 'Düsseldorf', target: '01-documents/01-eu-consulting-memo.docx' },
  { name: 'docx-polish', query: 'Łukasz', target: '01-documents/01-eu-consulting-memo.docx' },
  { name: 'odt-marker', query: 'ODT-RHINE-812', target: '01-documents/02-libreoffice-proposal.odt' },
  { name: 'rtf-marker', query: 'RTF-ALPINE-309', target: '01-documents/03-client-engagement.rtf' },
  { name: 'pptx-marker', query: 'PPTX-GENEVA-903', target: '03-presentations/01-quarterly-review.pptx' },
  { name: 'odp-marker', query: 'ODP-ALPS-741', target: '03-presentations/02-libreoffice-deck.odp' },
  { name: 'pdf-digital-marker', query: 'PDF-BRUSSELS-208', target: '04-pdf-and-ocr/01-eu-policy-brief.pdf' },
  { name: 'pdf-digital-french', query: 'Évaluation', target: '04-pdf-and-ocr/01-eu-policy-brief.pdf' },
  { name: 'pdf-scan-ocr-marker', query: 'SCAN-RHINE-991', target: '04-pdf-and-ocr/02-scanned-invoice-eu.pdf' },
  { name: 'pdf-scan-ocr-german', query: 'Düsseldorf', target: '04-pdf-and-ocr/02-scanned-invoice-eu.pdf' },
  { name: 'png-ocr-marker', query: 'IMG-ZURICH-337', target: '04-pdf-and-ocr/03-scanned-receipt-eu.png' },
  { name: 'txt-win1252', query: 'TXT-WIN1252-418', target: '05-text-email-web/02-legacy-notes-win1252.txt' },
  { name: 'txt-utf16', query: 'TXT-UTF16-419', target: '05-text-email-web/03-legacy-notes-utf16le.txt' },
  { name: 'html-win1252-body', query: 'HTML-WIN1252-602', target: '05-text-email-web/04-saved-report-win1252.html' },
  { name: 'html-style-excluded', query: 'hidden-css-token-xyz', mustNotMatch: true },
  { name: 'html-script-excluded', query: 'hiddenJsTokenXyz', mustNotMatch: true },
  { name: 'json-marker', query: 'JSON-EU-701', target: '05-text-email-web/05-project-config.json' },
];

function writeFile(root, relPath, data) {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, data);
}

function touchTree(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const abs = path.join(directory, entry.name);
    if (entry.isDirectory()) touchTree(abs);
    fs.utimesSync(abs, FIXED_TIME, FIXED_TIME);
  }
}

function copyDirectoryContents(sourceDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const src = path.join(sourceDir, entry.name);
    const dst = path.join(targetDir, entry.name);
    if (entry.isDirectory()) copyDirectoryContents(src, dst);
    else if (entry.isFile()) fs.copyFileSync(src, dst);
  }
}

/** Generate the full starter corpus into `projectDir`.
 *  Optionally copies user-provided files from `extraCorpusDir` into `99-custom/`. */
export function writeOfficeCorpusProject(projectDir, { extraCorpusDir = '' } = {}) {
  fs.rmSync(projectDir, { recursive: true, force: true });
  fs.mkdirSync(projectDir, { recursive: true });

  writeFile(projectDir, 'README.md', buildCorpusReadme());

  // 01-documents
  writeFile(projectDir, '01-documents/01-eu-consulting-memo.docx', buildRichDocx());
  writeFile(projectDir, '01-documents/02-libreoffice-proposal.odt', buildOdtProposal());
  writeFile(projectDir, '01-documents/03-client-engagement.rtf', buildRtfEngagement());
  writeFile(projectDir, '01-documents/04-legacy-contract.doc', buildLegacyDocStub());

  // 02-spreadsheets-csv
  writeFile(projectDir, '02-spreadsheets-csv/01-eu-vat-ledger.xlsx', buildEuXlsx());
  writeFile(projectDir, '02-spreadsheets-csv/02-libreoffice-budget.ods', buildLibreOfficeOds());
  writeFile(projectDir, '02-spreadsheets-csv/03-legacy-expenses.xls', buildLegacyXls());
  writeFile(projectDir, '02-spreadsheets-csv/04-eu-bank-export-utf8-semicolon.csv', buildEuCsvUtf8Semicolon());
  writeFile(projectDir, '02-spreadsheets-csv/05-eu-excel-win1252-semicolon.csv', buildEuCsvWin1252Semicolon());
  writeFile(projectDir, '02-spreadsheets-csv/06-excel-utf16le-tsv.tsv', buildExcelUtf16Tsv());
  writeFile(projectDir, '02-spreadsheets-csv/07-large-transactions.csv', buildLargeCsv(2500));

  // 03-presentations
  writeFile(projectDir, '03-presentations/01-quarterly-review.pptx', buildPptxDeck());
  writeFile(projectDir, '03-presentations/02-libreoffice-deck.odp', buildOdpDeck());

  // 04-pdf-and-ocr
  const pdfDir = path.join(projectDir, '04-pdf-and-ocr');
  fs.mkdirSync(pdfDir, { recursive: true });
  const pdfResult = generatePdfAndScanAssets(pdfDir);

  // 05-text-email-web
  writeFile(projectDir, '05-text-email-web/01-client-thread.eml', buildClientEml());
  writeFile(projectDir, '05-text-email-web/02-legacy-notes-win1252.txt', buildLegacyTxtWin1252());
  writeFile(projectDir, '05-text-email-web/03-legacy-notes-utf16le.txt', buildLegacyTxtUtf16());
  writeFile(projectDir, '05-text-email-web/04-saved-report-win1252.html', buildLegacyHtmlWin1252());
  writeFile(projectDir, '05-text-email-web/05-project-config.json', buildProjectJson());

  // 06-edge-and-broken
  writeFile(projectDir, '06-edge-and-broken/01-empty.docx', Buffer.alloc(0));
  writeFile(projectDir, '06-edge-and-broken/02-corrupted.xlsx', Buffer.from('not-a-valid-zip-spreadsheet-payload', 'utf8'));
  writeFile(projectDir, '06-edge-and-broken/03-corrupted.pdf', Buffer.from('%PDF-1.7\ncorrupted body without xref or trailer\n', 'utf8'));
  writeFile(projectDir, '06-edge-and-broken/04-encrypted-mock.ods', buildEncryptedMockOds());
  writeFile(projectDir, '06-edge-and-broken/05-oversized-grid.xlsx', buildOversizedXlsx());
  writeFile(projectDir, '06-edge-and-broken/~$locked-memo.docx', Buffer.from('Office lock placeholder', 'utf8'));
  writeFile(projectDir, '06-edge-and-broken/.~lock.budget.ods#', Buffer.from('User,host,2026-01-01,file:///tmp', 'utf8'));

  if (extraCorpusDir) {
    const resolved = path.resolve(extraCorpusDir);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Extra corpus directory not found: ${resolved}`);
    }
    copyDirectoryContents(resolved, path.join(projectDir, '99-custom'));
  }

  touchTree(projectDir);
  return {
    projectDir,
    files: OFFICE_CORPUS_FILES.filter((entry) => fs.existsSync(path.join(projectDir, entry.path))),
    lockFiles: LOCK_FILES,
    ...pdfResult,
  };
}
