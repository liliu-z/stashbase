import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { prepareAgentAttachments } from './agent-attachments.ts';
import { classifyToolFailure } from './agent-tool-failure.ts';
import { diagnosticOperation } from './error-diagnostics.ts';
import { countPdfPages } from './pdf-page-count.ts';
import { classifyPiLengthStop, piTurnErrorEvent } from './pi-agent.ts';
import { PiNativeMediaBudget, piContextHasUnreadMedia, readPiPdf } from './pi-attachments.ts';
import { assertPiNativeReadable, piShellTimeoutSeconds, truncatePiMcpOutput } from './pi-tools.ts';
import { attachRoot, recordUploadedAttachments } from './transient-attachments.ts';

function fakePdf(body: string): Buffer {
  return Buffer.from(`%PDF-1.4\n${body}\n%%EOF\n`, 'latin1');
}

function pdfWithPages(count: number): Buffer {
  return fakePdf(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count ${count} >>\nendobj`);
}

test('countPdfPages parses classic, nested, incremental, compressed, linearized, and fixture PDFs', () => {
  assert.equal(countPdfPages(pdfWithPages(1)), 1);
  assert.equal(countPdfPages(pdfWithPages(100)), 100);
  assert.equal(countPdfPages(pdfWithPages(118)), 118);

  // Nested dictionary inside /Pages before /Count.
  assert.equal(
    countPdfPages(fakePdf('2 0 obj\n<< /Type /Pages /Resources << /Font << /F1 3 0 R >> >> /Count 42 >>\nendobj')),
    42,
  );

  // Page tree with intermediate node and root node returns root (max) count.
  assert.equal(
    countPdfPages(fakePdf(
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 118 >>\nendobj\n'
      + '3 0 obj\n<< /Type /Pages /Parent 2 0 R /Count 60 >>\nendobj',
    )),
    118,
  );

  // Incremental update replacing the same /Pages object id uses the latest revision.
  assert.equal(
    countPdfPages(fakePdf(
      '2 0 obj\n<< /Type /Pages /Count 120 >>\nendobj\n'
      + '2 0 obj\n<< /Type /Pages /Count 85 >>\nendobj',
    )),
    85,
  );

  // PDF 1.5+ FlateDecode /ObjStm compressed object stream.
  const inner = Buffer.from('2 0 << /Type /Pages /Kids [] /Count 132 >>', 'latin1');
  const deflated = zlib.deflateSync(inner);
  const objStmPdf = Buffer.concat([
    Buffer.from(`%PDF-1.5\n10 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${deflated.length} >>\nstream\n`, 'latin1'),
    deflated,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
  assert.equal(countPdfPages(objStmPdf), 132);

  // Linearized header fallback when no /Pages dict is visible.
  assert.equal(
    countPdfPages(fakePdf('1 0 obj\n<< /Linearized 1 /L 1024 /N 105 /T 512 >>\nendobj')),
    105,
  );

  // Real repository PDF fixtures.
  const report = fs.readFileSync('scripts/fixtures/manual-test/template/project-a/sources/report.pdf');
  const scanned = fs.readFileSync('scripts/fixtures/manual-test/template/project-a/sources/scanned.pdf');
  assert.ok((countPdfPages(report) ?? 0) >= 1);
  assert.ok((countPdfPages(scanned) ?? 0) >= 1);

  // Fail-open on synthetic, non-PDF, or corrupt inputs.
  assert.equal(countPdfPages(Buffer.from('%PDF-1.4\nFixture PDF')), null);
  assert.equal(countPdfPages(Buffer.from('not a pdf')), null);
  assert.equal(
    countPdfPages(fakePdf('10 0 obj\n<< /Type /ObjStm /Filter /FlateDecode /Length 5 >>\nstream\nnotzl\nendstream\nendobj')),
    null,
  );
});

test('prepareAgentAttachments enforces 100-page PDF limit per file and per message while failing open on synthetic PDFs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pdf-attach-'));
  const uploadDir = path.join(attachRoot(), `test-pdf-pages-${randomUUID()}`);
  fs.mkdirSync(uploadDir, { recursive: true });
  const register = (name: string, bytes: Buffer): string => {
    const file = path.join(uploadDir, name);
    fs.writeFileSync(file, bytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    recordUploadedAttachments(root, new Map([[file, digest]]));
    return file;
  };
  try {
    const ok100 = register('ok-100.pdf', pdfWithPages(100));
    const prepared = await prepareAgentAttachments([ok100], root, AbortSignal.timeout(5000));
    assert.equal(prepared.length, 1);
    assert.equal(prepared[0].mime, 'application/pdf');

    const synthetic = register('synthetic.pdf', Buffer.from('%PDF-1.4\nFixture PDF'));
    const preparedSynthetic = await prepareAgentAttachments([synthetic], root, AbortSignal.timeout(5000));
    assert.equal(preparedSynthetic.length, 1);

    const tooMany = register('book.pdf', pdfWithPages(118));
    await assert.rejects(
      prepareAgentAttachments([tooMany], root, AbortSignal.timeout(5000)),
      /book\.pdf has 118 pages.*100-page PDF attachment limit.*project folder/i,
    );

    const partA = register('part-a.pdf', pdfWithPages(60));
    const partB = register('part-b.pdf', pdfWithPages(50));
    await assert.rejects(
      prepareAgentAttachments([partA, partB], root, AbortSignal.timeout(5000)),
      /total 110 pages.*100-page limit per message/i,
    );

    // Native Pi PDF tool read enforces the same limit with a project-tool hint.
    const realTooMany = await fs.promises.realpath(tooMany);
    const realOk100 = await fs.promises.realpath(ok100);
    await assert.rejects(
      readPiPdf(realTooMany, AbortSignal.timeout(5000)),
      /book\.pdf has 118 pages.*100-page PDF limit.*stashbase_read_file/i,
    );
    const readOk = await readPiPdf(realOk100, AbortSignal.timeout(5000));
    assert.equal(readOk.content[1]?.type, 'image');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
});

test('piTurnErrorEvent unwraps hosted JSON envelopes and preserves failure classifications', () => {
  // Unclassified provider rejection shows clean message without status/JSON chrome.
  assert.deepEqual(
    piTurnErrorEvent('422: {"message":"The Agent model provider rejected the request.","type":"stashbase_hosted_error","code":"agent_provider_rejected"}'),
    { t: 'error', message: 'The Agent model provider rejected the request.' },
  );

  // Attachment / upload size refusals restore `context-too-large` classification.
  assert.deepEqual(
    piTurnErrorEvent('422: {"message":"This request is too large for the model to read the attached files. Start a new chat with a shorter message or fewer files.","type":"stashbase_hosted_error","code":"agent_attachment_recovery_required"}'),
    {
      t: 'error',
      message: 'This request is too large for the model to read the attached files. Start a new chat with a shorter message or fewer files.',
      failure: { kind: 'context-too-large' },
    },
  );
  assert.deepEqual(
    piTurnErrorEvent('422: {"message":"This request exceeds the upload size limit. Open a new chat and shorten the request before sending.","type":"stashbase_broker_error","code":"agent_request_size_limit"}'),
    {
      t: 'error',
      message: 'This request exceeds the upload size limit. Open a new chat and shorten the request before sending.',
      failure: { kind: 'context-too-large' },
    },
  );

  // Rate-limit and allowance classifications survive even when prose alone is terse.
  assert.deepEqual(
    piTurnErrorEvent('429: {"message":"Please slow down.","type":"stashbase_hosted_error","code":"agent_rate_limited"}'),
    { t: 'error', message: 'Please slow down.', failure: { kind: 'rate-limit' } },
  );
  assert.deepEqual(
    piTurnErrorEvent('402: {"message":"Available base and bonus credits cannot cover this request.","type":"stashbase_hosted_error","code":"agent_allowance_exhausted"}'),
    { t: 'error', message: 'Available base and bonus credits cannot cover this request.', failure: { kind: 'allowance-exhausted' } },
  );
  assert.deepEqual(
    piTurnErrorEvent('422: {"message":"The selected model is no longer available. Refresh the models, then retry this turn.","type":"stashbase_hosted_error","code":"agent_model_unavailable"}'),
    { t: 'error', message: 'The selected model is no longer available. Refresh the models, then retry this turn.', failure: { kind: 'model-changed' } },
  );

  // Handles trailing metadata lines and nested `{ error: { ... } }` envelopes.
  assert.deepEqual(
    piTurnErrorEvent('422: {"error":{"message":"Provider rejected.","type":"stashbase_hosted_error","code":"agent_provider_rejected"}}\nrequest_id=req_123'),
    { t: 'error', message: 'Provider rejected.' },
  );

  // Ordinary non-JSON errors pass through unchanged.
  assert.deepEqual(
    piTurnErrorEvent('book.pdf has 118 pages, which exceeds the 100-page limit.'),
    { t: 'error', message: 'book.pdf has 118 pages, which exceeds the 100-page limit.' },
  );
});

test('assertPiNativeReadable blocks binary Office/media/ZIP files while allowing text and raster images', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pi-read-guard-'));
  try {
    // Real spreadsheet fixture must be rejected with stashbase_read_file guidance.
    const realXlsx = await fs.promises.realpath('scripts/fixtures/manual-test/template/project-a/sources/data.xlsx');
    await assert.rejects(
      assertPiNativeReadable(realXlsx, AbortSignal.timeout(5000)),
      /Cannot read binary \.xlsx file.*stashbase_read_file/i,
    );

    for (const [name, ext] of [['notes.docx', '.docx'], ['deck.pptx', '.pptx'], ['sheet.ods', '.ods'], ['clip.mp3', '.mp3']] as const) {
      const file = path.join(root, name);
      fs.writeFileSync(file, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]));
      await assert.rejects(
        assertPiNativeReadable(await fs.promises.realpath(file), AbortSignal.timeout(5000)),
        new RegExp(`Cannot read binary \\${ext} file.*stashbase_read_file`, 'i'),
      );
    }

    // Legacy binary / unknown NUL-containing binary is also rejected rather than dumping garbage.
    const legacyDoc = path.join(root, 'legacy.doc');
    fs.writeFileSync(legacyDoc, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x00, 0x01]));
    await assert.rejects(
      assertPiNativeReadable(await fs.promises.realpath(legacyDoc), AbortSignal.timeout(5000)),
      /Cannot read binary file "legacy\.doc".*stashbase_read_file/i,
    );

    // UTF-8 text/Markdown/CSV and supported raster images stay readable via native read.
    const md = path.join(root, 'readme.md');
    fs.writeFileSync(md, '# Hello\n\nPlain UTF-8 Markdown.\n');
    await assert.doesNotReject(assertPiNativeReadable(await fs.promises.realpath(md), AbortSignal.timeout(5000)));

    const csv = path.join(root, 'table.csv');
    fs.writeFileSync(csv, 'a,b\n1,2\n');
    await assert.doesNotReject(assertPiNativeReadable(await fs.promises.realpath(csv), AbortSignal.timeout(5000)));

    const png = await fs.promises.realpath('build/icons/16x16.png');
    await assert.doesNotReject(assertPiNativeReadable(png, AbortSignal.timeout(5000)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Pi history scopes and native PDF/binary tool failures classify into telemetry operations cleanly', () => {
  assert.equal(diagnosticOperation('background.pi-import-history'), 'background.pi-import-history');
  assert.equal(diagnosticOperation('background.pi-history'), 'background.pi-history');
  assert.equal(
    classifyToolFailure('book.pdf has 118 pages, which exceeds the Agent’s 100-page PDF limit. Use stashbase_read_file to read extracted text from large project PDFs in sections.').kind,
    'unsupported_file',
  );
  assert.equal(
    classifyToolFailure('The PDF is larger than the Agent’s 8 MiB attachment limit. Use stashbase_read_file to read extracted text from large project PDFs in sections.').kind,
    'unsupported_file',
  );
  assert.equal(
    classifyToolFailure('Cannot read binary file "legacy.doc" with the raw read tool. Use stashbase_read_file for supported project documents.').kind,
    'unsupported_file',
  );
  assert.equal(
    classifyToolFailure('The image is larger than the Agent’s 8 MiB attachment limit. Resize or export a smaller image before reading it.').kind,
    'unsupported_file',
  );
  assert.equal(
    classifyToolFailure('Cannot load tender.pdf (60 pages) directly: the active conversation already holds 60 pages of raw PDFs (limit 100 pages). Use stashbase_read_file to read extracted text from project PDFs in sections, or finish working with the loaded PDFs first.').kind,
    'unsupported_file',
  );
});

test('classifyPiLengthStop and piTurnErrorEvent distinguish context exhaustion from genuine output truncation', () => {
  // Exact incident shape: huge input, 1 output token -> context-too-large even if 1 char was emitted.
  const exhausted = classifyPiLengthStop(
    {
      usage: { input: 4, output: 1, cacheRead: 666_692, cacheWrite: 270_002 },
      content: [{ type: 'text', text: ' ' }],
    },
    { contextWindow: 200_000, outputTokenLimit: 16_000 },
  );
  assert.equal(exhausted.failureKind, 'context-too-large');
  assert.match(exhausted.message, /context limit/i);

  // Genuine long answer hitting outputTokenLimit keeps output-limit wording without context-too-large.
  const genuine = classifyPiLengthStop(
    {
      usage: { input: 12_000, output: 16_000, cacheRead: 0, cacheWrite: 0 },
      content: [{ type: 'text', text: 'A long drafted chapter...' }],
    },
    { contextWindow: 200_000, outputTokenLimit: 16_000 },
  );
  assert.equal(genuine.failureKind, undefined);
  assert.match(genuine.message, /output limit/i);

  // Pi overflow recovery exhaustion prose also classifies as context-too-large.
  assert.deepEqual(
    piTurnErrorEvent('Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.'),
    {
      t: 'error',
      message: 'Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.',
      failure: { kind: 'context-too-large' },
    },
  );
});

test('Pi tool guardrails truncate oversized read_file output, bound shell timeouts, and cap oversized images', async () => {
  const bigLines = Array.from({ length: 2_000 }, (_, i) => `Line ${i + 1}: ${'x'.repeat(60)}\n`).join('');
  const rawRead = JSON.stringify({
    path: '/project/long.md',
    format: 'md',
    content: bigLines,
    version: 'sha256:abc',
  }, null, 2);
  const truncated = JSON.parse(truncatePiMcpOutput('read_file', rawRead, 1)) as Record<string, unknown>;
  assert.equal(truncated.partial, true);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.version, undefined, 'truncated read must not expose a full-file overwrite version');
  assert.equal(truncated.totalLines, 2_000);
  assert.ok(typeof truncated.nextOffset === 'number' && truncated.nextOffset > 1 && truncated.nextOffset < 2_000);
  assert.match(String(truncated.truncationNotice), /stashbase_read_file with offset=/);

  const hugeOther = 'a'.repeat(200_000);
  const cappedOther = truncatePiMcpOutput('search_project', hugeOther);
  assert.ok(cappedOther.length < hugeOther.length);
  assert.match(cappedOther, /\[output truncated\]$/);

  assert.equal(piShellTimeoutSeconds(undefined), 120);
  assert.equal(piShellTimeoutSeconds(45), 45);
  assert.equal(piShellTimeoutSeconds(9_999), 600);
  assert.equal(piShellTimeoutSeconds(-1), undefined);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pi-img-guard-'));
  try {
    const hugePng = path.join(root, 'huge.png');
    fs.writeFileSync(hugePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.truncateSync(hugePng, 5 * 1024 * 1024 + 1);
    await assert.rejects(
      assertPiNativeReadable(await fs.promises.realpath(hugePng), AbortSignal.timeout(5000)),
      /image is larger than the Agent[’']s 5 MiB image limit/i,
    );

    // Oversized PNG dimensions (> 8000 px) rejected before reaching Claude API.
    const widePng = path.join(root, 'wide.png');
    const ihdr = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(ihdr, 0);
    ihdr.writeUInt32BE(13, 8);
    ihdr.write('IHDR', 12, 'ascii');
    ihdr.writeUInt32BE(9000, 16);
    ihdr.writeUInt32BE(100, 20);
    fs.writeFileSync(widePng, ihdr);
    await assert.rejects(
      assertPiNativeReadable(await fs.promises.realpath(widePng), AbortSignal.timeout(5000)),
      /exceeds the Agent[’']s 8000 px dimension limit/i,
    );

    // Animated PNG (acTL chunk before IDAT) rejected instead of falling through to UTF-8 text read.
    const apng = path.join(root, 'anim.png');
    const apngBuf = Buffer.alloc(8 + 25 + 20);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(apngBuf, 0);
    apngBuf.writeUInt32BE(13, 8);
    apngBuf.write('IHDR', 12, 'ascii');
    apngBuf.writeUInt32BE(16, 16);
    apngBuf.writeUInt32BE(16, 20);
    apngBuf.writeUInt32BE(8, 33);
    apngBuf.write('acTL', 37, 'ascii');
    fs.writeFileSync(apng, apngBuf);
    await assert.rejects(
      assertPiNativeReadable(await fs.promises.realpath(apng), AbortSignal.timeout(5000)),
      /animated PNG/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PiNativeMediaBudget caps cumulative PDF pages/bytes, releases after context_edit, and toolResult media never blocks piContextHasUnreadMedia', async () => {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pi-budget-'));
  try {
    const manager = SessionManager.inMemory(root);
    const budget = new PiNativeMediaBudget(manager);
    const pdfA = path.join(root, 'part-a.pdf');
    const pdfB = path.join(root, 'part-b.pdf');
    fs.writeFileSync(pdfA, pdfWithPages(60));
    fs.writeFileSync(pdfB, pdfWithPages(50));
    const realA = await fs.promises.realpath(pdfA);
    const realB = await fs.promises.realpath(pdfB);

    // Concurrent reads cannot race past the 100-page cumulative ceiling.
    const [first, second] = await Promise.allSettled([
      readPiPdf(realA, AbortSignal.timeout(5000), { budget, toolCallId: 'call_a' }),
      readPiPdf(realB, AbortSignal.timeout(5000), { budget, toolCallId: 'call_b' }),
    ]);
    const fulfilled = [first, second].filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof readPiPdf>>> => r.status === 'fulfilled');
    const rejected = [first, second].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.match(String(rejected[0]!.reason), /limit 100 pages/i);

    // Persist the accepted toolResult and verify piContextHasUnreadMedia ignores toolResult media.
    const entryId = manager.appendMessage({
      role: 'toolResult',
      toolCallId: first.status === 'fulfilled' ? 'call_a' : 'call_b',
      toolName: 'read',
      content: fulfilled[0]!.value.content,
      details: fulfilled[0]!.value.details,
      isError: false,
      timestamp: Date.now(),
    });
    budget.clearPending();
    assert.equal(piContextHasUnreadMedia(manager), false, 'toolResult PDFs must never lock out compaction');

    // Pruning the committed toolResult via context_edit immediately releases the cumulative PDF budget.
    manager.appendContextEdit(entryId, { content: [{ type: 'text', text: '[Earlier media omitted]' }] });
    const afterPrune = await readPiPdf(realB, AbortSignal.timeout(5000), { budget, toolCallId: 'call_c' });
    assert.equal(afterPrune.content[1]?.type, 'image');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
