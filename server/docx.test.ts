import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { extractDocxInWorker } from './docx.ts';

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
  assert.equal(result.html, '<p>Draft &lt;review&gt; &amp; notes</p><p>Second paragraph</p>');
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
  const { html } = await extractDocxInWorker(XLSX.CFB.write(zip, { fileType: 'zip', type: 'buffer' }) as Buffer);
  assert.match(html, /Kept text/);
});
