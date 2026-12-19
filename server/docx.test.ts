import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { closeStateDb } from './state-db.ts';
import { extractDocxInWorker } from './docx.ts';
import { docxHtmlToMarkdown } from './docx-markdown.ts';
import {
  extractDocxRelationships,
  extractXmlText,
  readDocxPart,
  resolveDocxRelationshipTarget,
  extractDocxSections,
  resolveDocxSectionReferences,
  extractDocxSectionHeaderFooters,
  hasEvenAndOddHeaders,
  extractTrackedRevisionGroups,
} from './docx-xml.ts';
import { formatSectionList } from './docx-review.ts';

test('DOCX preparation recovers escaped text when an embedded style map hides the document', async () => {
  const zip = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(zip, 'word/document.xml', Buffer.from(
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body><w:p><w:r><w:t>Draft &lt;review&gt; &amp; notes</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p></w:body></w:document>',
  ));
  XLSX.CFB.utils.cfb_add(zip, 'mammoth/style-map', Buffer.from('p => !'));
  const source = XLSX.CFB.write(zip, { type: 'buffer', fileType: 'zip' }) as Buffer;

  const result = await extractDocxInWorker(source);
  assert.equal(result.markdown, 'Draft <review> & notes\n\nSecond paragraph');
  assert.match(result.messages[0] ?? '', /extracted plain text/);
});

// Edited Word drafts can keep a field end whose begin is gone. Mammoth 1.12.0
// threw on it, so such files were never prepared or previewed.
test('a DOCX with a stray field end still converts its text', async () => {
  const zip = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(zip, '/_rels/.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>'));
  XLSX.CFB.utils.cfb_add(zip, '/word/document.xml', Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + '<w:p><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p><w:p><w:r><w:t>Kept text</w:t></w:r></w:p>'
    + '</w:body></w:document>'));
  const { markdown } = await extractDocxInWorker(XLSX.CFB.write(zip, { fileType: 'zip', type: 'buffer' }) as Buffer);
  assert.match(markdown, /Kept text/);
});

test('DOCX preparation includes referenced comments and omits embedded image bytes', async () => {
  const zip = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(zip, '/_rels/.rels', Buffer.from(
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
  ));
  XLSX.CFB.utils.cfb_add(zip, '/word/_rels/document.xml.rels', Buffer.from(
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdComments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>' +
      '<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/large.png"/>' +
      '</Relationships>',
  ));
  XLSX.CFB.utils.cfb_add(zip, '/word/comments.xml', Buffer.from(
    '<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:comment w:id="0" w:initials="B"><w:p><w:r><w:t>Remove the customer name</w:t></w:r></w:p></w:comment></w:comments>',
  ));
  // Large embedded payload that would bloat AppData and exceed the 8 MiB text ceiling if base64-inlined.
  XLSX.CFB.utils.cfb_add(zip, '/word/media/large.png', Buffer.alloc(128 * 1024, 0x42));
  XLSX.CFB.utils.cfb_add(zip, '/word/document.xml', Buffer.from(
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
      ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' +
      ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"' +
      ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
      ' xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      '<w:body><w:p><w:r><w:t>Before image </w:t></w:r>' +
      '<w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      '<pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="large.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
      '<pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill></pic:pic>' +
      '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>' +
      '<w:r><w:t>after image</w:t></w:r><w:r><w:commentReference w:id="0"/></w:r></w:p></w:body></w:document>',
  ));
  const { markdown } = await extractDocxInWorker(XLSX.CFB.write(zip, { fileType: 'zip', type: 'buffer' }) as Buffer);
  assert.match(markdown, /Before image/);
  assert.match(markdown, /after image/);
  assert.match(markdown, /Comment .*Remove the customer name/s);
  assert.doesNotMatch(markdown, /data:image/i);
  assert.doesNotMatch(markdown, /<img\b/i);
  assert.ok(Buffer.byteLength(markdown, 'utf8') < 1024);
});

test('nested DOCX HTML tables preserve outer rows and inner table text', () => {
  const md = docxHtmlToMarkdown(
    '<table><tr><th>Section</th><th>Detail</th></tr>' +
    '<tr><td>Row 1</td><td>Outer before <table><tr><td>Inner A</td><td>Inner B</td></tr></table> outer after</td></tr>' +
    '<tr><td>Row 2</td><td>Still preserved</td></tr></table>',
  );
  assert.match(md, /Row 1/);
  assert.match(md, /Inner A \\\| Inner B/);
  assert.match(md, /Row 2/);
  assert.match(md, /Still preserved/);
});


test("readDocxPart reads XML files from a DOCX archive", () => {
  const zip = XLSX.CFB.utils.cfb_new();

  XLSX.CFB.utils.cfb_add(
    zip,
    "word/document.xml",
    Buffer.from("<w:document>hello</w:document>"),
  );

  const buffer = XLSX.CFB.write(zip, {
    type: "buffer",
    fileType: "zip",
  }) as Buffer;

  assert.equal(
    readDocxPart(buffer, "word/document.xml"),
    "<w:document>hello</w:document>",
  );

  assert.equal(readDocxPart(buffer, "word/header1.xml"), null);
});
test("extractXmlText reads text from Word XML", () => {
  const xml = `
    <w:p>
      <w:r><w:t>Hello</w:t></w:r>
      <w:r><w:t> World</w:t></w:r>
    </w:p>
  `;

  assert.equal(extractXmlText(xml), "Hello World");
});
test("extractXmlText preserves paragraph breaks", () => {
  const xml = `
    <w:document>
      <w:p><w:r><w:t>First paragraph</w:t></w:r></w:p>
      <w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p>
    </w:document>
  `;

  assert.equal(extractXmlText(xml), "First paragraph\nSecond paragraph");
});
test("inspect Mammoth handling of tracked changes", async () => {
  const xml = `
    <w:document
      xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p>
          <w:r><w:t>I like</w:t></w:r>
          <w:del>
            <w:r><w:delText> old</w:delText></w:r>
          </w:del>
          <w:ins>
            <w:r><w:t> new</w:t></w:r>
          </w:ins>
        </w:p>
      </w:body>
    </w:document>
  `;

  const zip = XLSX.CFB.utils.cfb_new();

  XLSX.CFB.utils.cfb_add(zip, "word/document.xml", Buffer.from(xml));

  const buffer = XLSX.CFB.write(zip, {
    type: "buffer",
    fileType: "zip",
  }) as Buffer;

  const result = await extractDocxInWorker(buffer);

  assert.match(result.markdown, /^I like new/);
  assert.doesNotMatch(result.markdown.split("\n\n## ")[0] ?? "", /old/);
});


test("extractDocxRelationships reads header and footer relationships", () => {
  const xml = `
    <Relationships
      xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship
        Id="rId1"
        Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header"
        Target="header1.xml"/>
      <Relationship
        Id="rId2"
        Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer"
        Target="footer1.xml"/>
    </Relationships>
  `;

  assert.deepEqual(extractDocxRelationships(xml), [
    {
      id: "rId1",
      type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/header",
      target: "header1.xml",
    },
    {
      id: "rId2",
      type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer",
      target: "footer1.xml",
    },
  ]);
});
test("resolveDocxRelationshipTarget resolves relative paths", () => {
  assert.equal(
    resolveDocxRelationshipTarget("word/document.xml", "header1.xml"),
    "word/header1.xml",
  );
});

test("resolveDocxRelationshipTarget resolves parent directory paths", () => {
  assert.equal(
    resolveDocxRelationshipTarget("word/document.xml", "../custom/header.xml"),
    "custom/header.xml",
  );
});

test("resolveDocxRelationshipTarget handles absolute package paths", () => {
  assert.equal(
    resolveDocxRelationshipTarget("word/document.xml", "/word/header1.xml"),
    "word/header1.xml",
  );
});

test("resolveDocxRelationshipTarget rejects paths outside the archive", () => {
  assert.equal(
    resolveDocxRelationshipTarget("word/document.xml", "../../../outside.xml"),
    null,
  );
});

test("extractXmlText extracts text from header and footer XML", () => {
  const headerXml = `
    <w:hdr>
      <w:p>
        <w:r><w:t>Company Header</w:t></w:r>
      </w:p>
    </w:hdr>
  `;

  const footerXml = `
    <w:ftr>
      <w:p>
        <w:r><w:t>Confidential Document</w:t></w:r>
      </w:p>
    </w:ftr>
  `;

  assert.equal(extractXmlText(headerXml), "Company Header");
  assert.equal(extractXmlText(footerXml), "Confidential Document");
});



test("extractDocxSections identifies separate sections", () => {
  const xml = `
    <w:document>
      <w:body>
        <w:p>
          <w:pPr>
            <w:sectPr>
              <w:headerReference w:type="default" r:id="rId1"/>
            </w:sectPr>
          </w:pPr>
        </w:p>
        <w:sectPr>
          <w:footerReference w:type="default" r:id="rId2"/>
        </w:sectPr>
      </w:body>
    </w:document>
  `;

  assert.deepEqual(extractDocxSections(xml), [
    {
      references: [{ type: "header", id: "rId1", variant: "default" }],
      titlePage: false,
    },
    {
      references: [{ type: "footer", id: "rId2", variant: "default" }],
      titlePage: false,
    },
  ]);
});

test("extractDocxSections preserves sections with no explicit header or footer references", () => {
  const xml = `
    <w:document>
      <w:body>
        <w:sectPr>
          <w:headerReference w:type="default" r:id="rId1"/>
        </w:sectPr>
        <w:sectPr>
        </w:sectPr>
        <w:sectPr>
          <w:headerReference w:type="default" r:id="rId2"/>
        </w:sectPr>
      </w:body>
    </w:document>
  `;

  assert.deepEqual(extractDocxSections(xml), [
    {
      references: [{ type: "header", id: "rId1", variant: "default" }],
      titlePage: false,
    },
    {
      references: [],
      titlePage: false,
    },
    {
      references: [{ type: "header", id: "rId2", variant: "default" }],
      titlePage: false,
    },
  ]);
});

test("resolveDocxSectionReferences inherits and overrides references", () => {
  const sections = [
    {
      references: [
        { type: "header" as const, id: "rId1", variant: "default" as const },
      ],
      titlePage: false,
    },
    {
      references: [],
      titlePage: false,
    },
    {
      references: [
        { type: "header" as const, id: "rId2", variant: "default" as const },
      ],
      titlePage: false,
    },
  ];

  assert.deepEqual(resolveDocxSectionReferences(sections), [
    {
      references: [{ type: "header", id: "rId1", variant: "default" }],
      titlePage: false,
    },
    {
      references: [{ type: "header", id: "rId1", variant: "default" }],
      titlePage: false,
    },
    {
      references: [{ type: "header", id: "rId2", variant: "default" }],
      titlePage: false,
    },
  ]);
});

test("resolveDocxSectionReferences inherits headers and footers independently", () => {
  const sections = [
    {
      references: [
        { type: "header" as const, id: "rId1", variant: "default" as const },
        { type: "footer" as const, id: "rId2", variant: "default" as const },
      ],
      titlePage: false,
    },
    {
      references: [
        { type: "header" as const, id: "rId3", variant: "default" as const },
      ],
      titlePage: false,
    },
    {
      references: [
        { type: "footer" as const, id: "rId4", variant: "default" as const },
      ],
      titlePage: false,
    },
  ];

  assert.deepEqual(resolveDocxSectionReferences(sections), [
    {
      references: [
        { type: "header", id: "rId1", variant: "default" },
        { type: "footer", id: "rId2", variant: "default" },
      ],
      titlePage: false,
    },
    {
      references: [
        { type: "header", id: "rId3", variant: "default" },
        { type: "footer", id: "rId2", variant: "default" },
      ],
      titlePage: false,
    },
    {
      references: [
        { type: "header", id: "rId3", variant: "default" },
        { type: "footer", id: "rId4", variant: "default" },
      ],
      titlePage: false,
    },
  ]);
});

test("resolveDocxSectionReferences inherits header variants independently", () => {
  const sections = [
    {
      references: [
        { type: "header" as const, id: "rId1", variant: "default" as const },
        { type: "header" as const, id: "rId2", variant: "first" as const },
        { type: "header" as const, id: "rId3", variant: "even" as const },
      ],
      titlePage: false,
    },
    {
      references: [
        { type: "header" as const, id: "rId4", variant: "first" as const },
      ],
      titlePage: false,
    },
  ];

  assert.deepEqual(resolveDocxSectionReferences(sections), [
    {
      references: [
        { type: "header", id: "rId1", variant: "default" },
        { type: "header", id: "rId2", variant: "first" },
        { type: "header", id: "rId3", variant: "even" },
      ],
      titlePage: false,
    },
    {
      references: [
        { type: "header", id: "rId1", variant: "default" },
        { type: "header", id: "rId4", variant: "first" },
        { type: "header", id: "rId3", variant: "even" },
      ],
      titlePage: false,
    },
  ]);
});




// ---- Headers, footers and tracked changes in prepared DOCX output ----

const WORD_NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
  ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL_BASE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

function wordDocx(options: {
  body: string;
  sectPr?: string;
  headerTexts?: [string, string];
  footerText?: string;
  settings?: string;
}): Buffer {
  const [header1, header2] = options.headerTexts ?? ["InternalOnly", "InternalOnly"];
  const sectPr =
    options.sectPr ??
    '<w:sectPr><w:headerReference w:type="default" r:id="rIdH1"/>' +
      '<w:footerReference w:type="default" r:id="rIdF1"/></w:sectPr>';
  const part = (root: string, text: string) =>
    `<w:${root} ${WORD_NS}><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:${root}>`;

  const parts: Record<string, string> = {
    "/_rels/.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      `<Relationship Id="rId1" Type="${REL_BASE}/officeDocument" Target="word/document.xml"/></Relationships>`,
    "/word/_rels/document.xml.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      `<Relationship Id="rIdH1" Type="${REL_BASE}/header" Target="header1.xml"/>` +
      `<Relationship Id="rIdH2" Type="${REL_BASE}/header" Target="header2.xml"/>` +
      `<Relationship Id="rIdF1" Type="${REL_BASE}/footer" Target="footer1.xml"/></Relationships>`,
    "/word/document.xml": `<w:document ${WORD_NS}><w:body>${options.body}${sectPr}</w:body></w:document>`,
    "/word/header1.xml": part("hdr", header1),
    "/word/header2.xml": part("hdr", header2),
    "/word/footer1.xml": part("ftr", options.footerText ?? "FooterOnly"),
  };
  if (options.settings) {
    parts["/word/settings.xml"] = `<w:settings ${WORD_NS}>${options.settings}</w:settings>`;
  }

  const zip = XLSX.CFB.utils.cfb_new();
  for (const [name, xml] of Object.entries(parts)) {
    XLSX.CFB.utils.cfb_add(zip, name, Buffer.from(xml));
  }
  return XLSX.CFB.write(zip, { fileType: "zip", type: "buffer" }) as Buffer;
}

const PENDING_PRICE_PARAGRAPH =
  '<w:p><w:r><w:t xml:space="preserve">The price is </w:t></w:r>' +
  '<w:del w:id="1" w:author="Jane" w:date="2026-12-01T10:00:00Z"><w:r><w:delText>OldQuote</w:delText></w:r></w:del>' +
  '<w:ins w:id="2" w:author="Jane" w:date="2026-12-01T10:00:00Z"><w:r><w:t>NewQuote</w:t></w:r></w:ins>' +
  '<w:r><w:t xml:space="preserve"> for all scope.</w:t></w:r></w:p>';
const ACCEPTED_PRICE_PARAGRAPH =
  "<w:p><w:r><w:t>The price is NewQuote for all scope.</w:t></w:r></w:p>";

test("extractDocxSectionHeaderFooters shows shared header and footer text once", () => {
  const buffer = wordDocx({
    body:
      '<w:p><w:pPr><w:sectPr><w:headerReference w:type="default" r:id="rIdH1"/>' +
      '<w:footerReference w:type="default" r:id="rIdF1"/></w:sectPr></w:pPr><w:r><w:t>One</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:sectPr><w:headerReference w:type="default" r:id="rIdH2"/></w:sectPr></w:pPr><w:r><w:t>Two</w:t></w:r></w:p>',
    sectPr: "<w:sectPr/>",
  });
  const documentXml = readDocxPart(buffer, "word/document.xml") ?? "";

  // Header 1 and header 2 are different parts with the same text, and the
  // footer is inherited by sections 2 and 3, so each text appears once.
  assert.deepEqual(extractDocxSectionHeaderFooters(buffer, documentXml), [
    {
      type: "header",
      variant: "default",
      text: "InternalOnly",
      partPath: "word/header1.xml",
      sections: [1, 2, 3],
    },
    {
      type: "footer",
      variant: "default",
      text: "FooterOnly",
      partPath: "word/footer1.xml",
      sections: [1, 2, 3],
    },
  ]);
});

test("extractDocxSectionHeaderFooters only shows first-page and even headers when Word does", () => {
  const sectPr = (titlePage: boolean) =>
    '<w:sectPr><w:headerReference w:type="default" r:id="rIdH1"/>' +
    '<w:headerReference w:type="first" r:id="rIdH2"/>' +
    '<w:headerReference w:type="even" r:id="rIdH2"/>' +
    (titlePage ? "<w:titlePg/>" : "") +
    "</w:sectPr>";
  const texts = (buffer: Buffer) =>
    extractDocxSectionHeaderFooters(
      buffer,
      readDocxPart(buffer, "word/document.xml") ?? "",
    ).map((item) => `${item.variant}:${item.text}`);
  const headerTexts: [string, string] = ["Default head", "Other head"];

  assert.deepEqual(
    texts(wordDocx({ body: "<w:p/>", sectPr: sectPr(false), headerTexts })),
    ["default:Default head"],
  );
  assert.deepEqual(
    texts(wordDocx({ body: "<w:p/>", sectPr: sectPr(true), headerTexts })),
    ["default:Default head", "first:Other head"],
  );
  assert.deepEqual(
    texts(
      wordDocx({
        body: "<w:p/>",
        sectPr: sectPr(true),
        headerTexts,
        settings: "<w:evenAndOddHeaders/>",
      }),
    ),
    ["default:Default head", "first:Other head", "even:Other head"],
  );
});

test("DOCX preparation adds header, footer and pending revisions after the current text", async () => {
  const { markdown } = await extractDocxInWorker(
    wordDocx({ body: PENDING_PRICE_PARAGRAPH }),
  );

  const [current = "", review = ""] = markdown.split("## Headers and footers");
  assert.match(current, /The price is NewQuote for all scope\./);
  assert.doesNotMatch(current, /OldQuote/);

  assert.match(review, /### Header \(default\), section 1\s+InternalOnly/);
  assert.match(review, /### Footer \(default\), section 1\s+FooterOnly/);
  assert.match(review, /## Pending revisions \(tracked changes, not accepted\)/);
  assert.match(review, /### Revision 1 \(Document body\)/);
  assert.match(review, /- Deleted: OldQuote \(Jane, 2026-12-01\)/);
  assert.match(review, /- Inserted: NewQuote \(Jane, 2026-12-01\)/);
  assert.match(review, /- Current paragraph: The price is NewQuote for all scope\./);
});

test("DOCX preparation drops the revisions section once the change is accepted", async () => {
  const { markdown } = await extractDocxInWorker(
    wordDocx({ body: ACCEPTED_PRICE_PARAGRAPH }),
  );

  assert.match(markdown, /The price is NewQuote for all scope\./);
  assert.match(markdown, /InternalOnly/);
  assert.match(markdown, /FooterOnly/);
  assert.doesNotMatch(markdown, /OldQuote/);
  assert.doesNotMatch(markdown, /Pending revisions/);
});

test("DOCX preparation keeps referenced comments separate from tracked changes", async () => {
  const parts = wordDocx({ body: PENDING_PRICE_PARAGRAPH });
  const zip = XLSX.CFB.read(parts, { type: "buffer" });
  XLSX.CFB.utils.cfb_add(
    zip,
    "/word/comments.xml",
    Buffer.from(
      `<w:comments ${WORD_NS}><w:comment w:id="0" w:initials="B"><w:p><w:r><w:t>Check the quote</w:t></w:r></w:p></w:comment></w:comments>`,
    ),
  );
  const rels = readDocxPart(parts, "word/_rels/document.xml.rels") ?? "";
  XLSX.CFB.utils.cfb_add(
    zip,
    "/word/_rels/document.xml.rels",
    Buffer.from(
      rels.replace(
        "</Relationships>",
        `<Relationship Id="rIdC" Type="${REL_BASE}/comments" Target="comments.xml"/></Relationships>`,
      ),
    ),
  );
  const document = (readDocxPart(parts, "word/document.xml") ?? "").replace(
    "</w:p>",
    '<w:r><w:commentReference w:id="0"/></w:r></w:p>',
  );
  XLSX.CFB.utils.cfb_add(zip, "/word/document.xml", Buffer.from(document));

  const { markdown } = await extractDocxInWorker(
    XLSX.CFB.write(zip, { fileType: "zip", type: "buffer" }) as Buffer,
  );

  const [current = "", review = ""] = markdown.split("## Headers and footers");
  assert.match(current, /Comment .*Check the quote/s);
  assert.doesNotMatch(review, /Check the quote/);
});

test("DOCX preparation keeps header and footer text when the body is empty", async () => {
  const { markdown } = await extractDocxInWorker(wordDocx({ body: "" }));

  assert.match(markdown, /### Header \(default\), section 1\s+InternalOnly/);
  assert.match(markdown, /### Footer \(default\), section 1\s+FooterOnly/);
});
test("extractTrackedRevisionGroups shows a replacement next to its paragraph", () => {
  const xml = `
    <w:p>
      <w:r><w:t xml:space="preserve">The price is </w:t></w:r>
      <w:del w:id="1" w:author="Jane" w:date="2026-12-01T10:00:00Z">
        <w:r><w:delText>OldQuote</w:delText></w:r>
      </w:del>
      <w:ins w:id="2" w:author="Jane" w:date="2026-12-01T10:00:00Z">
        <w:r><w:t>NewQuote</w:t></w:r>
      </w:ins>
    </w:p>
  `;

  assert.deepEqual(extractTrackedRevisionGroups(xml), [
    {
      paragraph: 1,
      currentText: "The price is NewQuote",
      changes: [
        {
          kind: "deleted",
          text: "OldQuote",
          author: "Jane",
          date: "2026-12-01T10:00:00Z",
          id: "1",
        },
        {
          kind: "inserted",
          text: "NewQuote",
          author: "Jane",
          date: "2026-12-01T10:00:00Z",
          id: "2",
        },
      ],
    },
  ]);
});

test("extractTrackedRevisionGroups numbers paragraphs and skips unchanged ones", () => {
  const xml = `
    <w:p><w:r><w:t>Plain</w:t></w:r></w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">Keep </w:t></w:r>
      <w:ins w:id="1"><w:r><w:t>added</w:t></w:r></w:ins>
    </w:p>
  `;

  assert.deepEqual(extractTrackedRevisionGroups(xml), [
    {
      paragraph: 2,
      currentText: "Keep added",
      changes: [{ kind: "inserted", text: "added", id: "1" }],
    },
  ]);
});

test("extractTrackedRevisionGroups ignores paragraph-mark revisions without text", () => {
  const xml = `
    <w:p>
      <w:pPr><w:rPr><w:ins w:id="1" w:author="Jane"/></w:rPr></w:pPr>
      <w:r><w:t>Plain</w:t></w:r>
    </w:p>
  `;

  assert.deepEqual(extractTrackedRevisionGroups(xml), []);
});

test("extractTrackedRevisionGroups treats moves as deletion and insertion", () => {
  const xml = `
    <w:p>
      <w:moveFrom w:id="1"><w:r><w:t>Moved away</w:t></w:r></w:moveFrom>
      <w:moveTo w:id="2"><w:r><w:t>Moved here</w:t></w:r></w:moveTo>
    </w:p>
  `;

  assert.deepEqual(extractTrackedRevisionGroups(xml), [
    {
      paragraph: 1,
      currentText: "Moved here",
      changes: [
        { kind: "deleted", text: "Moved away", id: "1" },
        { kind: "inserted", text: "Moved here", id: "2" },
      ],
    },
  ]);
});

test("extractTrackedRevisionGroups counts inserted-then-deleted text as deleted once", () => {
  const xml = `
    <w:p>
      <w:ins w:id="1"><w:del w:id="2"><w:r><w:delText>gone</w:delText></w:r></w:del></w:ins>
    </w:p>
  `;

  assert.deepEqual(extractTrackedRevisionGroups(xml), [
    {
      paragraph: 1,
      currentText: "",
      changes: [{ kind: "deleted", text: "gone", id: "2" }],
    },
  ]);
});

test("extractXmlText keeps real tabs but not tab stops", () => {
  const xml = `
    <w:p>
      <w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>
      <w:r><w:t>Name</w:t><w:tab/><w:t>Date</w:t></w:r>
    </w:p>
  `;

  assert.equal(extractXmlText(xml), "Name\tDate");
});

test("extractXmlText does not repeat text box content from mc:Fallback", () => {
  const xml = `
    <mc:AlternateContent>
      <mc:Choice><w:p><w:r><w:t>Box</w:t></w:r></w:p></mc:Choice>
      <mc:Fallback><w:p><w:r><w:t>Box</w:t></w:r></w:p></mc:Fallback>
    </mc:AlternateContent>
  `;

  assert.equal(extractXmlText(xml), "Box");
});

test("extractDocxSections ignores old properties inside sectPrChange", () => {
  const xml = `
    <w:sectPr>
      <w:headerReference w:type="default" r:id="rId1"/>
      <w:titlePg/>
      <w:sectPrChange w:id="1">
        <w:sectPr>
          <w:headerReference w:type="default" r:id="rIdOld"/>
        </w:sectPr>
      </w:sectPrChange>
    </w:sectPr>
  `;

  assert.deepEqual(extractDocxSections(xml), [
    {
      references: [{ type: "header", id: "rId1", variant: "default" }],
      titlePage: true,
    },
  ]);
});

test("extractDocxSections reads titlePg set to off", () => {
  const xml = `<w:sectPr><w:titlePg w:val="0"/></w:sectPr>`;

  assert.deepEqual(extractDocxSections(xml), [
    { references: [], titlePage: false },
  ]);
});

test("hasEvenAndOddHeaders reads the settings flag", () => {
  assert.equal(hasEvenAndOddHeaders(`<w:settings><w:evenAndOddHeaders/></w:settings>`), true);
  assert.equal(
    hasEvenAndOddHeaders(`<w:settings><w:evenAndOddHeaders w:val="false"/></w:settings>`),
    false,
  );
  assert.equal(hasEvenAndOddHeaders(`<w:settings></w:settings>`), false);
});

test("formatSectionList writes compact section labels", () => {
  assert.equal(formatSectionList([1]), "section 1");
  assert.equal(formatSectionList([2, 2]), "section 2");
  assert.equal(formatSectionList([1, 2]), "sections 1-2");
  assert.equal(formatSectionList([1, 2, 3]), "sections 1-3");
  assert.equal(formatSectionList([6, 1, 3, 4]), "sections 1, 3-4, 6");
});
// ---- Re-preparing after the file changes ----

test("saving a DOCX with its tracked change accepted rebuilds the prepared text without the revisions", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-docx-reprepare-"));
  const previousDataRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(root, "data");
  try {
    const { maybeConvert, derivedIsFreshAsync } = await import("./conversion.ts");
    const { DOCX_SPEC } = await import("./docx.ts");
    const source = path.join(root, "proposal.docx");

    // 1. Prepare the file while the change is still pending.
    fs.writeFileSync(source, wordDocx({ body: PENDING_PRICE_PARAGRAPH }));
    const firstRun = maybeConvert(source, DOCX_SPEC);
    assert.ok(firstRun);
    await firstRun;
    const derived = DOCX_SPEC.derivedNote(source);
    const before = fs.readFileSync(derived, "utf8");
    assert.match(before, /InternalOnly/);
    assert.match(before, /- Deleted: OldQuote/);
    assert.match(before, /- Inserted: NewQuote/);

    // 2. Word saves the accepted version over the same file. The source is
    // now newer than the prepared text, so it must count as stale.
    const originalBytes = wordDocx({ body: ACCEPTED_PRICE_PARAGRAPH });
    fs.writeFileSync(source, originalBytes);
    fs.utimesSync(derived, new Date(1_000), new Date(1_000));
    fs.utimesSync(source, new Date(2_000), new Date(2_000));
    assert.equal(await derivedIsFreshAsync(DOCX_SPEC, source), false);

    // 3. Preparing again refreshes the searchable text.
    const secondRun = maybeConvert(source, DOCX_SPEC);
    assert.ok(secondRun);
    await secondRun;
    const after = fs.readFileSync(derived, "utf8");
    assert.match(after, /The price is NewQuote for all scope\./);
    assert.match(after, /InternalOnly/);
    assert.match(after, /FooterOnly/);
    assert.doesNotMatch(after, /OldQuote/);
    assert.doesNotMatch(after, /Pending revisions/);

    // The original file is never touched by preparation.
    assert.deepEqual(fs.readFileSync(source), originalBytes);
  } finally {
    closeStateDb();
    if (previousDataRoot == null) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("prepared DOCX text from before headers, footers and revisions were added is rebuilt", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-docx-marker-"));
  const previousDataRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(root, "data");
  try {
    const { derivedIsFreshAsync } = await import("./conversion.ts");
    const { DOCX_SPEC, DOCX_COMPLETE_MARKER } = await import("./docx.ts");
    const source = path.join(root, "old.docx");
    fs.writeFileSync(source, wordDocx({ body: PENDING_PRICE_PARAGRAPH }));
    fs.utimesSync(source, new Date(1_000), new Date(1_000));

    const derived = DOCX_SPEC.derivedNote(source);
    fs.mkdirSync(path.dirname(derived), { recursive: true });

    // Newer than the source and complete, but written by the previous version.
    fs.writeFileSync(
      derived,
      "The price is NewQuote for all scope.\n\n<!-- stashbase-docx-conversion: complete v3 -->\n",
    );
    assert.equal(await derivedIsFreshAsync(DOCX_SPEC, source), false);

    // The same text with the current marker counts as up to date.
    fs.writeFileSync(
      derived,
      `The price is NewQuote for all scope.\n\n${DOCX_COMPLETE_MARKER}\n`,
    );
    assert.equal(await derivedIsFreshAsync(DOCX_SPEC, source), true);
  } finally {
    closeStateDb();
    if (previousDataRoot == null) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
