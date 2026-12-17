import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { extractDocxInWorker } from './docx.ts';
import { docxHtmlToMarkdown } from './docx-markdown.ts';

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
