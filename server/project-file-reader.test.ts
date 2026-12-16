import './__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { cancelAllConversions } from './conversion.ts';
import { clearRecord, markCancelled, markFailed } from './conversion-status.ts';
import { maybeConvert } from './conversion.ts';
import { derivedNoteFor, registerDerivedSource } from './derived-store.ts';
import { DOCX_COMPLETE_MARKER } from './docx.ts';
import { registerProjectFolderAsync } from './folder.ts';
import { agentContextFile, applyLineRange, readProjectFile } from './project-file-reader.ts';
import { registerAttributedAgentSession, unregisterAttributedAgentSession } from './agent-session-registry.ts';
import { withAgentProjectScope } from './project-request-scope.ts';
import { filesystemPath } from './filesystem-path.ts';
import { fileSymlink } from './__tests__/filesystem-links.ts';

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
      await cancelAllConversions();
      clearRecord(source);
      let finish!: () => void;
      const paused = new Promise<void>((resolve) => { finish = resolve; });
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
        await unavailable('CONVERSION_NOT_READY', /still being prepared/);
      } finally {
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
    await assert.rejects(readProjectFile(source), { status: 415, code: 'UNSUPPORTED_FORMAT', message: /read this binary file directly/ });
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
});
