import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inflateRawSync } from 'node:zlib';
import express from 'express';

import {
  DOCUMENT_EXPORT_WARNINGS_HEADER,
  serverPdfHtmlResponseSchema,
} from '../../shared/protocols/http/document-export.ts';
import { EXTERNAL_FILE_REGISTRATION_TOKEN_HEADER } from '../../shared/protocols/http/external-files.ts';
import { registerProjectFolderAsync, removeRecentAsync } from '../folder.ts';
import { mountDocumentExportRoutes } from '../routes/export.ts';
import { getFsChangeCounter } from '../watcher.ts';

import {
  MarkdownExportComplexityError,
  exportMarkdownToDocx,
  exportMarkdownToPdfHtml,
  notifyExportPublished,
} from './index.ts';
import { parseExportMarkdown, type ExportMarkdownNode } from './markdown-ir.ts';

/** Minimal ZIP entry reader using Node's built-in zlib (avoids unlisted test deps). */
function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, 'valid ZIP EOCD');
  const total = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < total; n += 1) {
    assert.equal(buf.readUInt32LE(offset), 0x02014b50);
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    entries.set(name, method === 8 ? inflateRawSync(raw) : raw);
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN8sAAAAASUVORK5CYII=',
  'base64',
);

// Minimal valid JPEG with EXIF Orientation=6 (90° CW) and SOF0 400x200 raw -> display 200x400
function makeOrientation6Jpeg(rawWidth: number, rawHeight: number): Buffer {
  // TIFF header (big-endian MM), 1 IFD entry: tag 0x0112 (Orientation), type SHORT(3), count 1, value 6
  const tiff = Buffer.alloc(26);
  tiff.write('MM', 0, 'ascii');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8); // 1 entry
  tiff.writeUInt16BE(0x0112, 10); // Orientation
  tiff.writeUInt16BE(3, 12); // SHORT
  tiff.writeUInt32BE(1, 14); // count 1
  tiff.writeUInt16BE(6, 18); // value 6
  tiff.writeUInt32BE(0, 22); // next IFD

  const exifPayload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const app1 = Buffer.alloc(4 + exifPayload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(exifPayload.length + 2, 2);
  exifPayload.copy(app1, 4);

  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(11, 2);
  sof0[4] = 8; // precision
  sof0.writeUInt16BE(rawHeight, 5);
  sof0.writeUInt16BE(rawWidth, 7);
  sof0[9] = 1; // components
  sof0[10] = 1;
  sof0[11] = 0x11;
  sof0[12] = 0;

  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app1,
    sof0,
    Buffer.from([0xff, 0xd9]),
  ]);
}

// Minimal VP8X WebP header (30 bytes, 100x50)
function makeTinyWebp(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

async function withRegisteredProject(fn: (projectDir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-export-srv-'));
  try {
    await registerProjectFolderAsync(dir);
    await fn(dir);
  } finally {
    await removeRecentAsync(dir).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('DOCX export preserves native JPEG, styles hyperlinks, handles <br> in tables, frontmatter metadata, and EXIF orientation', async () => {
  await withRegisteredProject(async (projectDir) => {
    await fs.mkdir(path.join(projectDir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(projectDir, 'assets', 'photo.jpg'), makeOrientation6Jpeg(400, 200));
    await fs.writeFile(path.join(projectDir, 'assets', 'pixel.png'), TINY_PNG);

    const markdown = [
      '---',
      'title: Q4 Advisory Memo',
      'author: Jane Consultant',
      '---',
      '# Executive Summary',
      '',
      'Read [our site](https://example.com) and price $5 and $10.',
      '',
      '- [x] Completed step',
      '- [ ] Pending step',
      '',
      '![Rotated photo](./assets/photo.jpg)',
      '![Remote badge](https://example.com/badge.png)',
      '![Missing local](./assets/nope.png)',
      '',
      '| Item | Notes |',
      '| - | -: |',
      '| Alpha | Line 1<br>Line 2 |',
      '',
      '```ts',
      'const total = 42;',
      '```',
    ].join('\n');

    const { bytes, warnings } = await exportMarkdownToDocx({
      folderPath: projectDir,
      sourcePath: 'memo.md',
      name: 'memo.md',
      markdown,
    });

    assert.equal(bytes.subarray(0, 2).toString(), 'PK');
    assert.deepEqual(warnings, [
      { kind: 'image-remote-skipped', target: 'https://example.com/badge.png' },
      { kind: 'image-missing-skipped', target: './assets/nope.png' },
    ]);

    const zip = readZipEntries(bytes);
    const mediaFiles = [...zip.keys()].filter((k) => k.startsWith('word/media/'));
    assert.ok(mediaFiles.some((f) => f.endsWith('.jpg')), 'JPEG must stay JPEG (no PNG re-encoding bloat)');

    const docXml = zip.get('word/document.xml')!.toString('utf8');
    assert.ok(docXml.includes('<w:hyperlink'), 'hyperlink emitted');
    assert.ok(docXml.includes('w:val="Hyperlink"'), 'hyperlink run carries Hyperlink style');
    assert.ok(docXml.includes('<w:br/>'), '<br> in table cell becomes a real Word line break');
    assert.ok(!docXml.includes('&lt;br&gt;'), '<br> must not leak as literal text');
    assert.ok(docXml.includes('[Image: Remote badge]'), 'skipped remote image falls back to placeholder');
    assert.ok(docXml.includes('☑ '), 'checked task item emitted');

    // EXIF orientation 6 swapped 400x200 raw into 200x400 display (aspect ratio cx < cy in EMUs)
    const extent = /<wp:extent cx="(\d+)" cy="(\d+)"/.exec(docXml);
    assert.ok(extent, 'image extent present');
    assert.ok(Number(extent[1]) < Number(extent[2]), 'EXIF orientation 6 swaps width and height');

    const coreXml = zip.get('docProps/core.xml')!.toString('utf8');
    assert.ok(coreXml.includes('Q4 Advisory Memo'), 'frontmatter title written to core properties');
    assert.ok(coreXml.includes('Jane Consultant'), 'frontmatter author written to core properties');

    const footerFiles = [...zip.keys()].filter((k) => k.startsWith('word/footer'));
    assert.ok(footerFiles.length > 0, 'page-number footer included');
    const footerXml = zip.get(footerFiles[0]!)!.toString('utf8');
    assert.ok(footerXml.includes('PAGE') && footerXml.includes('NUMPAGES'));
  });
});

test('PDF HTML export renders inline task checkboxes, <br> in tables, KaTeX MathML, literal prices, and WebP images', async () => {
  await withRegisteredProject(async (projectDir) => {
    await fs.writeFile(path.join(projectDir, 'diagram.webp'), makeTinyWebp(120, 80));

    const markdown = [
      '# Analysis',
      '',
      'Budget is $5 and $10, while formula $x^2 + y^2 = z^2$ holds.',
      '',
      '$$\\int_0^1 x\\,dx = \\frac{1}{2}$$',
      '',
      '- [x] Done item',
      '- [ ] Next item',
      '',
      '![Diagram](./diagram.webp)',
      '',
      '| A | B |',
      '| - | - |',
      '| row1<br>row2 | <script>alert(1)</script> |',
    ].join('\n');

    const { html, warnings } = await exportMarkdownToPdfHtml({
      folderPath: projectDir,
      sourcePath: 'analysis.md',
      name: 'analysis.md',
      markdown,
    });

    assert.deepEqual(warnings, []);
    assert.ok(html.includes('$5 and $10'), 'currency stays literal text');
    assert.ok(html.includes('<math '), 'KaTeX MathML emitted for formulas');
    assert.ok(
      html.includes('<li class="task-item"><p><span class="task-box">☑</span> Done item</p></li>'),
      'task checkbox stays inline inside first paragraph',
    );
    assert.ok(html.includes('row1<br>row2'), '<br> inside table becomes HTML line break');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'non-<br> raw HTML stays escaped');
    assert.ok(html.includes('data:image/webp;base64,'), 'WebP embedded natively for PDF');
  });
});

test('DOCX and PDF exports leave out HTML comments and keep the text around them', async () => {
  const input = {
    sourcePath: 'proposal.md',
    name: 'proposal.md',
    markdown: [
      '# Proposal',
      '',
      '<!-- PRIVATE block note -->',
      '',
      '<!-- PRIVATE note over',
      '',
      'several lines -->',
      '',
      '<!-- PRIVATE lead --> Text after a note',
      '',
      'Price is 500<!-- PRIVATE margin --> euros.',
      '',
      'Empty<!--> and <!---> comments stay hidden.',
      '',
      '- <!-- PRIVATE item --> First item',
      '',
      '| Item | Cost |',
      '| - | - |',
      '| Design<!-- PRIVATE cell --> | 200 |',
      '',
      'Keep <kbd>Ctrl</kbd> and `<!-- shown code -->`.',
    ].join('\n'),
  };

  const { bytes } = await exportMarkdownToDocx(input);
  const docXml = readZipEntries(bytes).get('word/document.xml')!.toString('utf8');
  const { html } = await exportMarkdownToPdfHtml(input);

  for (const output of [docXml, html]) {
    assert.ok(!output.includes('PRIVATE'), 'comments stay out of the export');
    assert.ok(!output.includes('several lines'), 'multi-line comments stay out of the export');
    const text = output.replace(/<[^>]+>/gu, '');
    for (const kept of ['Text after a note', 'Price is 500 euros.', 'Empty and  comments stay hidden.', 'First item', 'Design']) {
      assert.ok(text.includes(kept), `keeps "${kept}"`);
    }
    assert.ok(!output.includes('&lt;!--&gt;') && !output.includes('&lt;!---&gt;'), 'abbreviated comments stay out of the export');
    assert.ok(text.includes('&lt;kbd&gt;Ctrl&lt;/kbd&gt;'), 'other raw HTML is unchanged');
    assert.ok(text.includes('&lt;!-- shown code --&gt;'), 'a comment shown as code is kept');
  }
});

test('export strips real frontmatter only and keeps opening text between rules', async () => {
  const render = async (markdown: string) => {
    const input = { sourcePath: 'memo.md', name: 'memo.md', markdown };
    const { html } = await exportMarkdownToPdfHtml(input);
    const { bytes } = await exportMarkdownToDocx(input);
    const zip = readZipEntries(bytes);
    return {
      outputs: [html.slice(html.indexOf('<body')), zip.get('word/document.xml')!.toString('utf8')],
      core: zip.get('docProps/core.xml')!.toString('utf8'),
    };
  };

  for (const markdown of [
    '---\n\nOpening words.\n\n---\n\nBody',
    '---\n- Opening words.\n- Second\n---\n\nBody',
    '---\nNote: a: b\nOpening words. [x\n---\n\nBody',
  ]) {
    for (const output of (await render(markdown)).outputs) {
      assert.ok(output.includes('Opening words.'), `text is kept: ${markdown}`);
      assert.ok(output.includes('Body'));
    }
  }

  for (const markdown of [
    '---\ntitle: Q4 Memo\n---\nBody',
    '\uFEFF---\r\ntitle: Q4 Memo\r\n---\r\nBody',
    '---\ntitle: Q4 Memo\n...\nBody',
  ]) {
    const { outputs, core } = await render(markdown);
    for (const output of outputs) {
      assert.ok(!output.includes('Q4 Memo'), `metadata is not printed: ${JSON.stringify(markdown)}`);
      assert.ok(output.includes('Body'));
    }
    assert.ok(core.includes('Q4 Memo'), 'the title is still used');
  }
});

test('export classifies >20MP images as too-large-skipped, blocks path traversal, and supports external standalone Markdown', async () => {
  await withRegisteredProject(async (projectDir) => {
    const over20MpPng = Buffer.from(TINY_PNG);
    over20MpPng.writeUInt32BE(5000, 16);
    over20MpPng.writeUInt32BE(4500, 20);
    await fs.writeFile(path.join(projectDir, 'huge.png'), over20MpPng);

    const res = await exportMarkdownToPdfHtml({
      folderPath: projectDir,
      sourcePath: 'doc.md',
      name: 'doc.md',
      markdown: '![Huge](./huge.png)\n![Escape](../../etc/passwd.png)',
    });

    assert.deepEqual(res.warnings, [
      { kind: 'image-too-large-skipped', target: './huge.png' },
      { kind: 'image-unsupported-skipped', target: '../../etc/passwd.png' },
    ]);

    // External file (no folderPath) succeeds and warns on relative images without reading disk
    const external = await exportMarkdownToDocx({
      sourcePath: 'external.md',
      name: 'external.md',
      markdown: '# Standalone\n\n![Local](./pic.png)',
    });
    assert.equal(external.bytes.subarray(0, 2).toString(), 'PK');
    assert.deepEqual(external.warnings, [
      { kind: 'image-missing-skipped', target: './pic.png' },
    ]);

    // Deeply nested markdown throws complexity error
    const deeplyNested = `${'> '.repeat(70)}deep`;
    await assert.rejects(
      exportMarkdownToPdfHtml({
        sourcePath: 'deep.md',
        name: 'deep.md',
        markdown: deeplyNested,
      }),
      MarkdownExportComplexityError,
    );
  });
});

test('internal export routes enforce token auth, return DOCX/PDF-HTML, and notify project-internal publication', async () => {
  await withRegisteredProject(async (projectDir) => {
    const token = 'test-internal-export-token';
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    mountDocumentExportRoutes(app, { internalToken: token });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      const forbidden = await fetch(`${base}/api/internal/export/pdf-html`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sourcePath: 'a.md', name: 'a.md', markdown: '# Hi' }),
      });
      assert.equal(forbidden.status, 403);

      const pdfRes = await fetch(`${base}/api/internal/export/pdf-html`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [EXTERNAL_FILE_REGISTRATION_TOKEN_HEADER]: token,
        },
        body: JSON.stringify({
          folderPath: projectDir,
          sourcePath: 'a.md',
          name: 'a.md',
          markdown: '# Hello\n\n![Remote](https://example.com/a.png)',
        }),
      });
      assert.equal(pdfRes.status, 200);
      const parsedPdf = serverPdfHtmlResponseSchema.parse(await pdfRes.json());
      assert.ok(parsedPdf.html.includes('<h1>Hello</h1>'));
      assert.equal(parsedPdf.warnings.length, 1);

      const docxRes = await fetch(`${base}/api/internal/export/docx`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [EXTERNAL_FILE_REGISTRATION_TOKEN_HEADER]: token,
        },
        body: JSON.stringify({
          folderPath: projectDir,
          sourcePath: 'a.md',
          name: 'a.md',
          markdown: '# Hello',
        }),
      });
      assert.equal(docxRes.status, 200);
      const docxBuf = Buffer.from(await docxRes.arrayBuffer());
      assert.equal(docxBuf.subarray(0, 2).toString(), 'PK');
      assert.ok(docxRes.headers.get(DOCUMENT_EXPORT_WARNINGS_HEADER) !== null);

      const beforeCounter = getFsChangeCounter();
      const targetInProject = path.join(projectDir, 'deliverable.pdf');
      await fs.writeFile(targetInProject, '%PDF-1.4');
      const notified = await notifyExportPublished(targetInProject);
      assert.equal(notified.matchedProject, true);
      assert.equal(getFsChangeCounter(), beforeCounter + 1);
    } finally {
      server.close();
    }
  });
});

function collectMathNodes(node: ExportMarkdownNode): Array<{ value: string; display: boolean }> {
  const found: Array<{ value: string; display: boolean }> = [];
  const visit = (current: ExportMarkdownNode) => {
    if (current.type === 'math') {
      found.push({ value: current.value ?? '', display: current.display === true });
    }
    for (const child of current.children ?? []) visit(child);
  };
  visit(node);
  return found;
}

test('export preserves TeX math before CommonMark escapes and emphasis while keeping prices and escaped dollars literal', async () => {
  const markdown = [
    'Multiplication $a*b + c*d$, set $\\{x, y\\}$, and price inside $\\text{\\$5}$.',
    '',
    'Paren \\(a*b + c*d\\) and trailing slash $a\\\\$.',
    '',
    '\\[E = mc^2\\]',
    '',
    '$$\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}$$',
    '',
    '$$',
    'a = 1',
    '- b = 2',
    '',
    'c = 3',
    '$$',
    '',
    '\\[',
    'p = 1',
    '- q = 2',
    '\\]',
    '',
    '> $$',
    '> u = 1',
    '> - v = 2',
    '> $$',
    '',
    'Literal \\$x\\$, escaped paren \\\\(z\\\\), prices $5 and $10 ($5-$10), and code `$a*b$`.',
  ].join('\n');

  const doc = parseExportMarkdown(markdown);
  const mathNodes = collectMathNodes(doc.root);
  assert.deepEqual(mathNodes, [
    { value: 'a*b + c*d', display: false },
    { value: '\\{x, y\\}', display: false },
    { value: '\\text{\\$5}', display: false },
    { value: 'a*b + c*d', display: false },
    { value: 'a\\\\', display: false },
    { value: 'E = mc^2', display: true },
    { value: '\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}', display: true },
    { value: 'a = 1\n- b = 2\n\nc = 3', display: true },
    { value: 'p = 1\n- q = 2', display: true },
    { value: 'u = 1\n- v = 2', display: true },
  ]);

  // Verify standalone display math nodes were promoted to block level, not wrapped in paragraphs.
  const topTypes = (doc.root.children ?? []).map((child) => child.type);
  assert.deepEqual(topTypes, [
    'paragraph',
    'paragraph',
    'math',
    'math',
    'math',
    'math',
    'blockquote',
    'paragraph',
  ]);

  const input = { sourcePath: 'math.md', name: 'math.md', markdown };
  const { html } = await exportMarkdownToPdfHtml(input);
  assert.ok(!html.includes('<em>'), 'asterisks inside math must not render as emphasis');
  assert.equal((html.match(/<mtr>/gu) ?? []).length, 2, 'matrix row break \\\\ produces two MathML rows');
  assert.ok(
    /<mo\b[^>]*>\{<\/mo>/u.test(html) && /<mo\b[^>]*>\}<\/mo>/u.test(html),
    'escaped set braces render as braces',
  );
  assert.ok(
    html.includes('Literal $x$, escaped paren \\(z\\), prices $5 and $10 ($5-$10), and code <code>$a*b$</code>.'),
    'escaped dollars, escaped parens, currency prices, and code spans stay literal',
  );

  const { bytes } = await exportMarkdownToDocx(input);
  const docXml = readZipEntries(bytes).get('word/document.xml')!.toString('utf8');
  assert.ok(docXml.includes('a*b + c*d'), 'DOCX keeps multiplication formula intact');
  assert.ok(docXml.includes('\\{x, y\\}'), 'DOCX keeps escaped TeX braces intact');
  assert.ok(docXml.includes('1 &amp; 2 \\\\ 3 &amp; 4'), 'DOCX keeps matrix line break \\\\ intact');
  assert.ok(docXml.includes('Literal $x$'), 'DOCX keeps escaped dollars literal');
});

test('export math keeps unclosed/empty fences, multiline prices, code spans, and LaTeX quotes safe in linear time', async () => {
  const unclosedDoc = parseExportMarkdown([
    '\\[',
    'Regular **bold** paragraph after an unclosed bracket.',
    '',
    '$$',
    'Second **bold** paragraph after an unclosed double dollar.',
  ].join('\n'));
  assert.deepEqual(collectMathNodes(unclosedDoc.root), []);

  const emptyFenceDoc = parseExportMarkdown('$$\n$$\n\n\\[\n\\]');
  assert.deepEqual(collectMathNodes(emptyFenceDoc.root), []);

  const markdown = [
    '预算$5',
    '公式$x^2$',
    '',
    'Price is $10 and code ``$a*b$`` here.',
    '',
    "Quotes $\\text{`hi'}$ and $\\text{``hello''}$.",
  ].join('\n');

  const doc = parseExportMarkdown(markdown);
  assert.deepEqual(collectMathNodes(doc.root), [
    { value: 'x^2', display: false },
    { value: "\\text{`hi'}", display: false },
    { value: "\\text{``hello''}", display: false },
  ]);

  const { html: unclosedHtml } = await exportMarkdownToPdfHtml({
    sourcePath: 'unclosed.md',
    name: 'unclosed.md',
    markdown: '\\[\nRegular **bold** paragraph.\n\n$$\nSecond **bold** paragraph.',
  });
  assert.equal((unclosedHtml.match(/<strong>bold<\/strong>/gu) ?? []).length, 2, 'unclosed \\[ and $$ do not swallow later Markdown');

  const { html } = await exportMarkdownToPdfHtml({
    sourcePath: 'edge-math.md',
    name: 'edge-math.md',
    markdown,
  });
  assert.ok(html.includes('预算$5\n公式'), 'single-dollar price on prior line does not capture next line formula');
  assert.ok(
    html.includes('Price is $10 and code <code>$a*b$</code> here.'),
    'unclosed currency amount does not swallow double-backtick inline code spans',
  );

  // Repeated unclosed `\(` / `\[` delimiters must fail fast without quadratic backtracking.
  const startedAt = performance.now();
  const unclosed = parseExportMarkdown('\\( '.repeat(2_000) + '\n\n' + '\\[ '.repeat(2_000));
  assert.deepEqual(collectMathNodes(unclosed.root), []);
  assert.ok(performance.now() - startedAt < 2_000, 'unclosed math delimiters parse in linear time');
});
