import './__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { AUDIO_COMPLETE_MARKER } from './audio-transcription.ts';
import { nativeDerivedReadRedirect } from './claude-session-helpers.ts';
import { clearRecord, markCancelled, markFailed } from './conversion-status.ts';
import { cancelAllConversions, cancelConversionsUnderAndWait, maybeConvert } from './conversion.ts';
import { derivedNoteFor, registerDerivedSource } from './derived-store.ts';
import { DOCX_COMPLETE_MARKER } from './docx.ts';
import { registerProjectFolderAsync } from './folder.ts';
import { agentContextFile, applyLineRange, readProjectFile } from './project-file-reader.ts';
import { registerAttributedAgentSession, unregisterAttributedAgentSession } from './agent-session-registry.ts';
import { withAgentProjectScope } from './project-request-scope.ts';
import { filesystemPath } from './filesystem-path.ts';
import { fileSymlink } from './__tests__/filesystem-links.ts';
import { samplePptxFixture, SAMPLE_PNG } from './__tests__/pptx-fixtures.ts';
import { attachRoot, recordUploadedAttachments } from './transient-attachments.ts';

test('explicit generic context keeps exact source paths without reading their bytes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-generic-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await registerProjectFolderAsync(root);
  const names = ['build notes (local).mjs', '.env', 'Makefile'];
  for (const name of names) fs.writeFileSync(path.join(root, name), 'source text');
  const open = t.mock.method(fs.promises, 'open', async () => {
    throw new Error('Context resolution must not open source bytes.');
  });
  for (const name of names) {
    const source = path.join(root, name);
    const context = await agentContextFile(source);
    assert.equal(context.path, filesystemPath.absolute(source));
    assert.equal(context.sourcePath, name);
    assert.equal('readPath' in context, false);
    assert.equal(context.sourceFormat, 'generic');
    assert.equal(context.kind, 'direct');
    assert.equal(context.available, true);
    fs.unlinkSync(source);
    await assert.rejects(agentContextFile(source), { status: 404 });
  }
  assert.equal(open.mock.callCount(), 0);
});

test('prepared reads expose only source identity and require current complete output', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-prepared-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await registerProjectFolderAsync(root);
  for (const format of ['pdf', 'docx'] as const) {
    await t.test(format, async () => {
      const source = path.join(root, `document.${format}`);
      fs.writeFileSync(source, 'source bytes');
      fs.utimesSync(source, 100, 100);
      registerDerivedSource(source);
      const derived = derivedNoteFor(source);
      fs.mkdirSync(path.dirname(derived), { recursive: true });
      fs.writeFileSync(derived, format === 'docx'
        ? `prepared document\n\n${DOCX_COMPLETE_MARKER}`
        : 'prepared document\n<!-- stashbase-pdf-conversion: complete -->');
      const completed = fs.readFileSync(derived, 'utf8');
      const context = await agentContextFile(source);
      assert.equal(context.available, true);
      assert.equal('readPath' in context, false);
      assert.equal(context.reason.includes(derived), false);
      const read = await readProjectFile(source);
      assert.equal(read.content, completed);
      assert.equal(read.path, filesystemPath.absolute(source));
      assert.ok(read.version);
      assert.equal('readPath' in read, false);
      await assert.rejects(readProjectFile(derived), { code: 'PROJECT_PATH_OUTSIDE' });
      const window = await readProjectFile(source, { offset: 1, limit: 1 });
      assert.equal(window.partial, true);
      assert.equal(window.version, undefined);

      const unavailable = async (code = 'CONVERSION_NOT_READY', message = /(?:not ready|still being prepared); read the original file directly/) => {
        assert.equal((await agentContextFile(source)).available, false);
        await assert.rejects(readProjectFile(source), { status: 409, code, message });
      };
      const replacement = completed.replace('prepared document', 'new prepared document');
      const open = fs.promises.open;
      let swapped = false;
      t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (!swapped && args[0] === derived) {
          const close = handle.close.bind(handle);
          t.mock.method(handle, 'close', async () => {
            await close();
            swapped = true;
            fs.writeFileSync(derived, replacement);
          }, { times: 1 });
        }
        return handle;
      });
      try {
        await assert.rejects(readProjectFile(source), { code: 'CONVERSION_NOT_READY' });
        assert.equal(swapped, true, 'the artifact was replaced between the read and validation');
      } finally {
        t.mock.restoreAll();
      }
      assert.equal((await readProjectFile(source)).content, replacement);
      fs.writeFileSync(derived, 'partial output');
      // Bounded on-demand wait attempts preparation on invalid fixture bytes and surfaces the failure cleanly.
      assert.equal((await agentContextFile(source)).available, false);
      await assert.rejects(readProjectFile(source), {
        status: 409,
        code: /CONVERSION_(?:NOT_READY|FAILED)/,
        message: /read the original file directly/,
      });
      await cancelAllConversions();
      clearRecord(source);
      fs.writeFileSync(derived, completed);
      // A stopped conversion explains why and points the agent to read the original file directly.
      for (const [fail, reason] of [
        [() => markCancelled(source), 'preparation was cancelled'],
        [() => markFailed(source, 'Traceback (most recent call last):\nRuntimeError: OCR engine is missing\n    at convert (x.mjs:1:1)'), 'RuntimeError: OCR engine is missing'],
      ] as const) {
        fail();
        await unavailable('CONVERSION_FAILED', new RegExp(`\\(${reason}\\); read the original file directly`));
        clearRecord(source);
      }
      const escapedDerived = path.normalize(derived).replaceAll('\\', '\\\\');
      markFailed(source, `PermissionError: [Errno 13] Permission denied: '${escapedDerived}'`);
      await unavailable('CONVERSION_FAILED', /Permission denied: 'preparation output'/);
      clearRecord(source);
      assert.equal((await agentContextFile(source)).available, true);
      const future = new Date(Date.now() + 10_000);
      fs.utimesSync(source, future, future);
      assert.equal((await agentContextFile(source)).available, false);
      await assert.rejects(readProjectFile(source), {
        status: 409,
        code: /CONVERSION_(?:NOT_READY|FAILED)/,
        message: /read the original file directly/,
      });
      await cancelConversionsUnderAndWait(root);
      clearRecord(source);
      let finish!: () => void;
      const paused = new Promise<void>((resolve) => { finish = resolve; });
      const keepAlive = setInterval(() => {}, 1_000);
      const preparation = maybeConvert(source, {
        kind: 'read-preparation-fixture',
        lane: 'light',
        cost: 0,
        matches: () => true,
        derivedNote: () => derived,
        convert: () => paused,
      });
      assert.ok(preparation);
      try {
        await unavailable(
          'CONVERSION_NOT_READY',
          format === 'docx'
            ? /still being prepared; on-demand extraction is queued.*retry read_file instead of reading the raw binary DOCX directly/i
            : /still being prepared; on-demand extraction is queued.*retry read_file shortly.*read the original file directly/i,
        );
      } finally {
        clearInterval(keepAlive);
        finish();
        await preparation;
      }
      fs.unlinkSync(source);
      await assert.rejects(agentContextFile(source), { status: 404 });
      await assert.rejects(readProjectFile(source), { status: 404 });
    });
  }
});

test('prepared source reads retain project scope, source containment, and the bounded-read limit', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-prepared-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const other = path.join(root, 'other');
  fs.mkdirSync(project); fs.mkdirSync(other);
  await registerProjectFolderAsync(project);
  await registerProjectFolderAsync(other);
  const source = path.join(project, 'document.pdf');
  fs.writeFileSync(source, 'source');
  registerDerivedSource(source);
  const derived = derivedNoteFor(source);
  fs.mkdirSync(path.dirname(derived), { recursive: true });
  fs.writeFileSync(derived, 'prepared\n<!-- stashbase-pdf-conversion: complete -->');
  registerAttributedAgentSession('other-project', {
    agentId: 'claude', windowId: 'scope', boundFolder: () => other, turnInFlight: () => true,});
  t.after(() => unregisterAttributedAgentSession('other-project'));
  await assert.rejects(withAgentProjectScope('other-project', () => readProjectFile(source)), { code: 'PROJECT_SCOPE_MISMATCH' });
  fs.truncateSync(derived, 8 * 1024 * 1024 + 1);
  await assert.rejects(readProjectFile(source, { limit: 1 }), { code: 'FILE_TOO_LARGE' });
  fs.unlinkSync(source);
  const outside = path.join(root, 'outside.pdf');
  fs.writeFileSync(outside, 'outside');
  if (fileSymlink(outside, source, t)) await assert.rejects(readProjectFile(source), { status: 404 });
});

test('media remains a project file but has no prepared content or Agent read path', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-media-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await registerProjectFolderAsync(root);
  const { listFilesAsync, listImmediateDirectoryAsync } = await import('./file-listing.ts');
  const { runWithFolderRoot } = await import('./folder.ts');
  const { reprocessFileInFolder } = await import('./routes/indexing.ts');
  const { queueConvertibleSource, currentPreparedTextPathAsync } = await import('./conversion-dispatch.ts');
  for (const name of ['recording.wav', 'movie.mp4']) {
    const source = path.join(root, name);
    const bytes = Buffer.from([0, 1, 2, 255]);
    fs.writeFileSync(source, bytes);
    assert.equal(queueConvertibleSource(source), false);
    assert.equal(await currentPreparedTextPathAsync(source), null);
    const mediaContext = await agentContextFile(source);
    assert.equal(mediaContext.kind, 'direct');
    assert.equal(mediaContext.available, true);
    assert.equal(mediaContext.sourceFormat, 'audio');
    await assert.rejects(readProjectFile(source), {
      status: 415,
      code: 'UNSUPPORTED_FORMAT',
      message: /has not been transcribed yet/,
    });
    await assert.rejects(reprocessFileInFolder(name, root), { status: 415 });
    assert.deepEqual(fs.readFileSync(source), bytes);
  }
  await runWithFolderRoot(root, async () => {
    assert.deepEqual((await listFilesAsync()).map((file) => file.name).sort(), ['movie.mp4', 'recording.wav']);
    assert.deepEqual((await listImmediateDirectoryAsync()).map((entry) => entry.name), ['movie.mp4', 'recording.wav']);
  });
});

test('an older non-UTF-8 export reads decoded and read-only; an old .doc says why it cannot', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-legacy-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await registerProjectFolderAsync(root);
  const page = path.join(root, 'results.htm');
  // Windows-1252: "–", "€" and "é" are single bytes that are not valid UTF-8.
  fs.writeFileSync(page, Buffer.from('<meta charset="windows-1252"><p>Regatta \x96 \x8012, caf\xe9</p>', 'latin1'));
  const openFile = fs.promises.open;
  let reads = 0;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof openFile>) => {
    if (typeof args[0] === 'string' && filesystemPath.equal(args[0], page)) reads++;
    return openFile(...args);
  });
  const read = await readProjectFile(page);
  assert.equal(read.content, '<meta charset="windows-1252"><p>Regatta – €12, café</p>');
  assert.equal(read.encoding, 'windows-1252');
  assert.equal(read.readOnly, true);
  // Without a version the read can't back an optimistic overwrite.
  assert.equal(read.version, undefined);
  assert.equal(reads, 1, 'legacy fallback decodes the original scoped snapshot');

  const doc = path.join(root, 'inventory.doc');
  fs.writeFileSync(doc, Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.from('Boat inventory \x96 sculls', 'latin1')]));
  await assert.rejects(readProjectFile(doc), { status: 415, code: 'UNSUPPORTED_FORMAT', message: /legacy Word \(\.doc\).*read the original file directly/ });

  // Line-window slicing aligns LF, CRLF, and standalone CR line numbers with retrieval/grep.ts.
  const crWindow = applyLineRange(
    { path: page, format: 'html', content: 'line1\rline2\rline3\r', encoding: 'utf8' },
    { offset: 2, limit: 1 },
  );
  assert.equal(crWindow.totalLines, 3);
  assert.equal(crWindow.content, 'line2\r');
  assert.equal(crWindow.nextOffset, 3);
  const crlfWindow = applyLineRange(
    { path: page, format: 'html', content: 'a\r\nb\r\nc', encoding: 'utf8' },
    { offset: 2, limit: 2 },
  );
  assert.equal(crlfWindow.totalLines, 3);
  assert.equal(crlfWindow.content, 'b\r\nc');
});

test('reading a line window stays fast when the last line is very long', () => {
  // Minified JSON and HTML are often one huge line with no final newline.
  const longLine = 'x'.repeat(100_000);
  const started = performance.now();
  const window = applyLineRange(
    { path: 'data.json', format: 'json', content: `{\n${longLine}`, encoding: 'utf8' },
    { offset: 2, limit: 1 },
  );
  const elapsedMs = performance.now() - started;
  assert.equal(window.totalLines, 2);
  assert.equal(window.content, longLine);
  assert.equal(window.nextOffset, undefined);
  assert.ok(elapsedMs < 1000, `took ${Math.round(elapsedMs)} ms`);
});

test('read_file waits briefly for a small unprepared DOCX and returns extracted Markdown directly', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-read-bounded-wait-'));
  t.after(async () => {
    await cancelAllConversions();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await registerProjectFolderAsync(root);
  const zip = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(zip, '/_rels/.rels', Buffer.from(
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
      + '</Relationships>',
  ));
  XLSX.CFB.utils.cfb_add(zip, '/word/document.xml', Buffer.from(
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
      + '<w:p><w:r><w:t>Immediate bounded wait result</w:t></w:r></w:p>'
      + '</w:body></w:document>',
  ));
  const docxPath = path.join(root, 'quick.docx');
  fs.writeFileSync(docxPath, XLSX.CFB.write(zip, { type: 'buffer', fileType: 'zip' }) as Buffer);

  const read = await readProjectFile(docxPath);
  assert.equal(read.format, 'docx-derived-md');
  assert.match(read.content, /Immediate bounded wait result/);

  // Windows-1252 CSV exports read read-only with original encoding metadata and no version token.
  const cp1252Csv = Buffer.concat([
    Buffer.from('Client;Amount\r\nCaf', 'ascii'),
    Buffer.from([0xe9]),
    Buffer.from(';', 'ascii'),
    Buffer.from([0x80]),
    Buffer.from(' 120,45\r\n', 'ascii'),
  ]);
  const csvPath = path.join(root, 'export.csv');
  fs.writeFileSync(csvPath, cp1252Csv);
  const csvRead = await readProjectFile(csvPath);
  assert.equal(csvRead.content, 'Client;Amount\r\nCafé;€ 120,45\r\n');
  assert.equal(csvRead.encoding, 'windows-1252');
  assert.equal(csvRead.readOnly, true);
  assert.equal(csvRead.version, undefined);
});

test('built-in agent read_file reads digest-verified live transient attachments read-only and enforces project scope', async (t) => {
  const projectA = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-transient-read-a-'));
  const projectB = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-transient-read-b-'));
  const batchRoot = attachRoot();
  fs.mkdirSync(batchRoot, { recursive: true, mode: 0o700 });
  const batchDir = fs.mkdtempSync(path.join(batchRoot, 'read-test-'));
  const sessionA = 'transient-read-session-a';
  const sessionB = 'transient-read-session-b';
  t.after(() => {
    unregisterAttributedAgentSession(sessionA);
    unregisterAttributedAgentSession(sessionB);
    fs.rmSync(batchDir, { recursive: true, force: true });
    fs.rmSync(projectA, { recursive: true, force: true });
    fs.rmSync(projectB, { recursive: true, force: true });
  });

  await registerProjectFolderAsync(projectA);
  await registerProjectFolderAsync(projectB);
  registerAttributedAgentSession(sessionA, {
    agentId: 'claude',
    windowId: 'transient-a',
    boundFolder: () => projectA,
    turnInFlight: () => true,
  });
  registerAttributedAgentSession(sessionB, {
    agentId: 'claude',
    windowId: 'transient-b',
    boundFolder: () => projectB,
    turnInFlight: () => true,
  });

  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const published = new Map<string, string>();
  const stageFile = (name: string, bytes: Buffer): string => {
    const filePath = path.join(batchDir, name);
    fs.writeFileSync(filePath, bytes);
    published.set(filePath, sha256(bytes));
    return filePath;
  };

  const pptxPath = stageFile('Presentation1.pptx', samplePptxFixture());

  const docxZip = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(docxZip, '/_rels/.rels', Buffer.from(
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
      + '</Relationships>',
  ));
  XLSX.CFB.utils.cfb_add(docxZip, '/word/document.xml', Buffer.from(
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
      + '<w:p><w:r><w:t>Transient Word brief</w:t></w:r></w:p>'
      + '</w:body></w:document>',
  ));
  const docxPath = stageFile('Brief.docx', XLSX.CFB.write(docxZip, { type: 'buffer', fileType: 'zip' }) as Buffer);

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Item', 'Cost'], ['Hosting', 42]]), 'Budget');
  const xlsxPath = stageFile('Sheet.xlsx', XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer);

  const txtPath = stageFile('notes.txt', Buffer.from('Line 1\nLine 2\n', 'utf8'));
  const reportPdfBytes = fs.readFileSync(path.resolve('scripts/fixtures/manual-test/template/project-a/sources/report.pdf'));
  const scannedPdfBytes = fs.readFileSync(path.resolve('scripts/fixtures/manual-test/template/project-a/sources/scanned.pdf'));
  const pdfPath = stageFile('report.pdf', reportPdfBytes);
  const scannedPdfPath = stageFile('scanned.pdf', scannedPdfBytes);
  const brokenPdfPath = stageFile('handout.pdf', Buffer.from('%PDF-1.4\n%%EOF\n', 'utf8'));
  const pngPath = stageFile('shot.png', SAMPLE_PNG);
  const unregisteredPath = path.join(batchDir, 'unregistered.pptx');
  fs.writeFileSync(unregisteredPath, samplePptxFixture());

  recordUploadedAttachments(projectA, published);

  // Attributed session in projectA reads PPTX, DOCX, XLSX (including A1 range), and text read-only.
  await withAgentProjectScope(sessionA, async () => {
    const pptx = await readProjectFile(pptxPath);
    assert.equal(pptx.format, 'pptx-derived-md');
    assert.equal(pptx.sourceFormat, 'pptx');
    assert.equal(pptx.derived, true);
    assert.equal(pptx.readOnly, true);
    assert.equal(pptx.version, undefined);
    assert.match(pptx.content, /Q4 Launch Roadmap/);
    assert.match(pptx.content, /Budget Summary/);

    // Realpath spelling (e.g. /private/var on macOS) and line windowing both work.
    const pptxWindow = await readProjectFile(fs.realpathSync(pptxPath), { offset: 1, limit: 2 });
    assert.equal(pptxWindow.partial, true);
    assert.equal(pptxWindow.readOnly, true);

    const docx = await readProjectFile(docxPath);
    assert.equal(docx.format, 'docx-derived-md');
    assert.equal(docx.readOnly, true);
    assert.match(docx.content, /Transient Word brief/);

    const xlsx = await readProjectFile(xlsxPath);
    assert.equal(xlsx.format, 'xlsx-derived-md');
    assert.equal(xlsx.readOnly, true);
    assert.match(xlsx.content, /Hosting/);
    const xlsxRange = await readProjectFile(xlsxPath, { sheet: 'Budget', range: 'A2:B2' });
    assert.equal(xlsxRange.partial, true);
    assert.match(xlsxRange.content, /42/);

    const txt = await readProjectFile(txtPath);
    assert.equal(txt.format, 'txt');
    assert.equal(txt.readOnly, true);
    assert.equal(txt.content, 'Line 1\nLine 2\n');

    // Text-layer PDF attachments extract Markdown on demand without touching AppData derived state.
    const pdf = await readProjectFile(pdfPath);
    assert.equal(pdf.format, 'pdf-derived-md');
    assert.equal(pdf.sourceFormat, 'pdf');
    assert.equal(pdf.derived, true);
    assert.equal(pdf.readOnly, true);
    assert.equal(pdf.version, undefined);
    assert.match(pdf.content, /^# report\n\n<!-- stashbase-pdf-page: 1 -->/m);
    const pdfWindow = await readProjectFile(pdfPath, { offset: 1, limit: 3 });
    assert.equal(pdfWindow.partial, true);
    assert.equal(pdfWindow.readOnly, true);

    // Scanned (no text layer), broken PDF, and image attachments return graceful errors pointing at the attached path.
    await assert.rejects(readProjectFile(scannedPdfPath), { status: 422, code: 'UNSUPPORTED_FORMAT', message: /no embedded text layer/ });
    await assert.rejects(readProjectFile(brokenPdfPath), { status: 422, code: 'UNSUPPORTED_FORMAT', message: /Read the original file directly/ });
    await assert.rejects(readProjectFile(pngPath), { status: 415, code: 'UNSUPPORTED_FORMAT', message: /read this image directly/ });

    // Unregistered files under stashbase-attachments stay refused.
    await assert.rejects(readProjectFile(unregisteredPath), { code: 'PROJECT_PATH_OUTSIDE' });
  }, 'mcp');

  // External / unattributed MCP callers cannot read transient chat attachments.
  await assert.rejects(readProjectFile(pptxPath), { code: 'PROJECT_PATH_OUTSIDE' });

  // A different project's agent session cannot read projectA's transient attachments.
  await withAgentProjectScope(sessionB, async () => {
    await assert.rejects(readProjectFile(pptxPath), { code: 'PROJECT_PATH_OUTSIDE' });
  }, 'mcp');

  // Tampering with an uploaded attachment fails the digest check.
  fs.writeFileSync(txtPath, 'tampered bytes');
  await withAgentProjectScope(sessionA, async () => {
    await assert.rejects(readProjectFile(txtPath), { status: 409, code: 'ATTACHMENT_CHANGED' });
  }, 'mcp');
});

test('on-demand audio transcripts require ready complete output and redirect native Read only when transcribed', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-audio-read-'));
  const wav = path.join(root, 'interview.wav');
  const mp3 = path.join(root, 'clip.mp3');
  t.after(() => {
    deleteDerivedForSourceOrCleanup(wav);
    fs.rmSync(root, { recursive: true, force: true });
  });
  function deleteDerivedForSourceOrCleanup(src: string): void {
    const derived = derivedNoteFor(src);
    if (fs.existsSync(derived)) fs.rmSync(derived, { force: true });
  }
  await registerProjectFolderAsync(root);
  fs.writeFileSync(wav, 'RIFFwav');
  fs.utimesSync(wav, 100, 100);
  fs.writeFileSync(mp3, 'MP3bytes');

  // Untranscribed WAV reports direct context (not prepared) and rejects read_file with 415 without enqueueing.
  const untranscribedContext = await agentContextFile(wav);
  assert.equal(untranscribedContext.kind, 'direct');
  assert.equal(untranscribedContext.available, true);
  await assert.rejects(readProjectFile(wav), { status: 415, code: 'UNSUPPORTED_FORMAT' });
  await assert.rejects(readProjectFile(mp3), { status: 415, code: 'UNSUPPORTED_FORMAT' });

  const redirected = new Set<string>();
  assert.equal(await nativeDerivedReadRedirect('Read', { file_path: wav }, root, redirected), null);

  // Ready WAV transcript reads back as audio-derived-md and redirects native Read once.
  registerDerivedSource(wav);
  const derived = derivedNoteFor(wav);
  fs.mkdirSync(path.dirname(derived), { recursive: true });
  const transcript = `[00:00] First line\n[00:05] Second line\n\n${AUDIO_COMPLETE_MARKER}`;
  fs.writeFileSync(derived, transcript);
  fs.utimesSync(derived, 200, 200);

  const context = await agentContextFile(wav);
  assert.equal(context.available, true);
  assert.equal(context.sourceFormat, 'audio');
  const read = await readProjectFile(wav);
  assert.equal(read.format, 'audio-derived-md');
  assert.equal(read.sourceFormat, 'audio');
  assert.equal(read.derived, true);
  assert.ok(read.version);
  assert.equal(read.content, transcript);

  const window = await readProjectFile(wav, { offset: 2, limit: 1 });
  assert.equal(window.partial, true);
  assert.match(window.content, /\[00:05\] Second line/);

  const firstRedirect = await nativeDerivedReadRedirect('Read', { file_path: wav }, root, redirected);
  assert.equal(firstRedirect?.behavior, 'deny');
  assert.match(firstRedirect?.behavior === 'deny' ? firstRedirect.message : '', /mcp__stashbase__read_file/);
  assert.equal(await nativeDerivedReadRedirect('Read', { file_path: wav }, root, redirected), null);

  // Newer source makes the transcript stale -> 409 CONVERSION_NOT_READY.
  fs.utimesSync(wav, 300, 300);
  await assert.rejects(readProjectFile(wav), { status: 409, code: 'CONVERSION_NOT_READY' });
});

test('read_file falls back to fast JS text extraction for pending text PDFs and keeps 409 for scanned PDFs', { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-pdf-fast-fallback-'));
  t.after(async () => {
    await cancelConversionsUnderAndWait(root);
    fs.rmSync(root, { recursive: true, force: true });
  });
  await registerProjectFolderAsync(root);
  const textPdf = path.join(root, 'report.pdf');
  const scannedPdf = path.join(root, 'scanned.pdf');
  fs.copyFileSync('scripts/fixtures/manual-test/template/project-a/sources/report.pdf', textPdf);
  fs.copyFileSync('scripts/fixtures/manual-test/template/project-a/sources/scanned.pdf', scannedPdf);

  let releaseJobs!: () => void;
  const paused = new Promise<void>((resolve) => { releaseJobs = resolve; });
  const pendingSpec = (source: string) => maybeConvert(source, {
    kind: 'pdf-fast-fallback-fixture',
    lane: 'heavy',
    cost: 0,
    matches: () => true,
    derivedNote: () => derivedNoteFor(source),
    convert: () => paused,
  });
  const textJob = pendingSpec(textPdf);
  const scannedJob = pendingSpec(scannedPdf);
  assert.ok(textJob && scannedJob);
  try {
    // Text-layer PDF blocked behind the busy heavy lane succeeds via bounded JS fallback without writing derived files.
    const read = await readProjectFile(textPdf);
    assert.equal(read.format, 'pdf-derived-md');
    assert.equal(read.sourceFormat, 'pdf');
    assert.equal(read.derived, true);
    assert.equal(read.readOnly, true);
    assert.ok(read.content.trim().length > 0);
    assert.equal(fs.existsSync(derivedNoteFor(textPdf)), false);

    // Line-window slicing works on top of the fast fallback result.
    const window = await readProjectFile(textPdf, { offset: 1, limit: 1 });
    assert.equal(window.partial, true);
    assert.equal(window.version, undefined);

    // Scanned PDF (no embedded text layer) still returns 409 with on-demand retry + anti-bulk-native-read guidance.
    await assert.rejects(readProjectFile(scannedPdf), {
      status: 409,
      code: 'CONVERSION_NOT_READY',
      message: /still being prepared; on-demand extraction is queued.*retry read_file shortly.*read the original file directly.*do not bulk-read multiple pending files/i,
    });
  } finally {
    releaseJobs();
    await Promise.all([textJob, scannedJob]);
  }
});
