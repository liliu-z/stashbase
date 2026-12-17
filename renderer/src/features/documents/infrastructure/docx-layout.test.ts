import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, it, vi } from 'vite-plus/test';

import { layoutDocx } from './docx-layout';

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipEntries(entries: Record<string, string>): ArrayBuffer {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(content);
    const checksum = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + end.length);
  let cursor = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out.buffer;
}

function stubWorkerGlobals() {
  for (const key of ['document', 'Node', 'DOMParser', 'Range', 'requestAnimationFrame'] as const) {
    vi.stubGlobal(key, globalThis[key]);
  }
}

it('keeps the two-page board interview, its evidence and both Word comments together', async () => {
  const path = resolve(
    import.meta.dirname,
    '../../../../../scripts/fixtures/manual-test/template/project-a/sources/interview.docx',
  );
  const source = new Uint8Array(readFileSync(path));
  // Simulate the dedicated worker's own globals, never replacing the test DOM.
  stubWorkerGlobals();
  try {
    const { html, css } = await layoutDocx(source.buffer);
    const [cover, figures] = html.split('<aside>')[0]?.split('</section>') ?? [];
    expect(html.match(/<section\b/gu)).toHaveLength(2);
    expect(cover).toContain('width:595.30pt');
    expect(cover).toContain('min-height:841.90pt');
    expect(cover).toContain('cut our quarterly review prep time in half');
    expect(cover).toContain('href="#comment-0"');
    expect(figures).toContain('docx-searchable-token');
    expect(figures).toContain('colspan="4"');
    expect(figures).toContain('data:image/png;base64,');
    expect(figures).toContain('href="#comment-1"');
    expect(html).toContain('Aurora operations team');
    expect(html).toContain('account-level activity log');
    expect(html).not.toContain('>402<');
    expect(css).toContain('p.docx_heading1');
    expect(html).not.toContain('<style');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('renders VML shapes without scheduling deferred getBBox animation frames in the worker', async () => {
  const frames: FrameRequestCallback[] = [];
  const source = zipEntries({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
    'word/document.xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:v="urn:schemas-microsoft-com:vml">' +
      '<w:body><w:p><w:r><w:pict>' +
      '<v:shape style="width:120pt;height:40pt"><v:textbox><w:txbxContent>' +
      '<w:p><w:r><w:t>VML callout text</w:t></w:r></w:p>' +
      '</w:txbxContent></v:textbox></v:shape>' +
      '</w:pict></w:r></w:p></w:body></w:document>',
  });
  stubWorkerGlobals();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  try {
    const { html } = await layoutDocx(source);
    expect(html).toContain('VML callout text');
    expect(frames).toHaveLength(0);
    for (const frame of frames) frame(0);
  } finally {
    vi.unstubAllGlobals();
  }
});
