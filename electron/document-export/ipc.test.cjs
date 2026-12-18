'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  DOCUMENT_EXPORT_CAPABILITY,
  createServerDocumentExportClient,
  normalizedTarget,
  publish,
  registerDocumentExport,
  suggestedExportName,
} = require('../../dist/electron/document-export/ipc.cjs');

const FIRST_OPERATION = '11111111-1111-4111-8111-111111111111';
const SECOND_OPERATION = '22222222-2222-4222-8222-222222222222';

function request(operationId = FIRST_OPERATION, format = 'docx', overrides = {}) {
  return {
    operationId,
    format,
    folderPath: path.resolve('/projects/client'),
    sourcePath: 'brief.md',
    markdown: '# Proposal',
    name: 'brief.md',
    ...overrides,
  };
}

function windowFixture(id) {
  const frame = { url: 'app://renderer/' };
  const window = {
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    webContents: { id, mainFrame: frame },
  };
  return { event: { sender: window.webContents, senderFrame: frame }, window };
}

function harness(overrides = {}) {
  const handlers = new Map();
  const primary = windowFixture(1);
  const secondary = windowFixture(2);
  const windows = new Map([
    [primary.window.webContents, primary.window],
    [secondary.window.webContents, secondary.window],
  ]);
  const dialogCalls = [];
  const published = [];
  const notified = [];
  const revealed = [];

  const dependencies = {
    BrowserWindow: { fromWebContents: (contents) => windows.get(contents) ?? null },
    dialog: {
      async showSaveDialog(...args) {
        dialogCalls.push(args);
        return { canceled: false, filePath: path.resolve('/exports/proposal') };
      },
    },
    expectedOrigins: new Set(['app://renderer']),
    folderFor: () => path.resolve('/projects/client'),
    convertDocx: async () => ({ ok: true, bytes: Buffer.from('docx'), warnings: [] }),
    convertPdfHtml: async () => ({ ok: true, html: '<html><body>pdf</body></html>', warnings: [] }),
    printPdf: async () => Buffer.from('%PDF-1.4'),
    hasCapability: (_window, capability) => capability === DOCUMENT_EXPORT_CAPABILITY,
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    isLiveWindow: () => true,
    publish: async (target, bytes) => { published.push([target, bytes.toString()]); },
    notifyPublished: async (target) => { notified.push(target); },
    revealInFolder: (target) => { revealed.push(target); },
    ...overrides,
  };
  registerDocumentExport(dependencies);
  return {
    dialogCalls,
    exportDocument: handlers.get('document:export'),
    revealExport: handlers.get('document:export-reveal'),
    notified,
    primary,
    published,
    revealed,
    secondary,
  };
}

test('document export authorizes the main frame, publishes, notifies, and scopes reveal to the owning window receipt', async () => {
  const setup = harness({
    convertDocx: async () => ({
      ok: true,
      bytes: Buffer.from('docx'),
      warnings: [{ kind: 'image-remote-skipped', target: 'https://example.com/a.png' }],
    }),
  });
  const result = await setup.exportDocument(setup.primary.event, request());

  assert.equal(result.status, 'success');
  assert.equal(result.name, 'proposal.docx');
  assert.equal(result.warnings.length, 1);
  assert.match(result.receiptId, /^[0-9a-f-]{36}$/u);
  assert.deepEqual(setup.published, [[path.resolve('/exports/proposal.docx'), 'docx']]);
  assert.deepEqual(setup.notified, [path.resolve('/exports/proposal.docx')]);

  // Owning window can reveal by receiptId; sibling window cannot.
  assert.deepEqual(
    await setup.revealExport(setup.primary.event, { receiptId: result.receiptId }),
    { ok: true },
  );
  assert.deepEqual(setup.revealed, [path.resolve('/exports/proposal.docx')]);
  assert.deepEqual(
    await setup.revealExport(setup.secondary.event, { receiptId: result.receiptId }),
    { ok: false },
  );

  // Foreign frame is refused.
  assert.deepEqual(
    await setup.exportDocument(
      { ...setup.primary.event, senderFrame: { url: 'https://example.com/' } },
      request(SECOND_OPERATION),
    ),
    { status: 'failed', kind: 'unauthorized' },
  );
});

test('document export retains receipts, refuses competing ops in one window, and keeps windows independent', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let conversions = 0;
  const setup = harness({
    convertDocx: async () => {
      conversions += 1;
      await held;
      return { ok: true, bytes: Buffer.from('docx'), warnings: [] };
    },
  });

  const first = setup.exportDocument(setup.primary.event, request());
  await Promise.resolve();
  const duplicate = setup.exportDocument(setup.primary.event, request());
  assert.deepEqual(
    await setup.exportDocument(setup.primary.event, request(SECOND_OPERATION)),
    { status: 'failed', kind: 'busy' },
  );

  const otherWindow = setup.exportDocument(setup.secondary.event, request(SECOND_OPERATION));
  release();
  const [r1, r2, r3] = await Promise.all([first, duplicate, otherWindow]);
  assert.equal(r1.status, 'success');
  assert.deepEqual(r1, r2);
  assert.equal(r3.status, 'success');
  assert.equal(conversions, 2);
});

test('suggested names, 255-char names, and dotted save targets normalize cleanly while rejecting mismatched extensions', async () => {
  assert.equal(suggestedExportName('Résumé 2026.markdown', 'pdf'), 'Résumé 2026.pdf');
  assert.equal(suggestedExportName('CON.md', 'docx'), 'document.docx');
  assert.equal(suggestedExportName('bad:name?.md', 'pdf'), 'bad_name_.pdf');

  assert.equal(
    normalizedTarget(path.resolve('/exports/Proposal v1.2'), 'docx'),
    path.resolve('/exports/Proposal v1.2.docx'),
  );
  assert.equal(
    normalizedTarget(path.resolve('/exports/report.DOCX'), 'docx'),
    path.resolve('/exports/report.DOCX'),
  );
  assert.throws(
    () => normalizedTarget(path.resolve('/exports/notes.md'), 'docx'),
    (error) => error.kind === 'destination-invalid',
  );
  assert.throws(
    () => normalizedTarget(path.resolve('/exports/report.pdf'), 'docx'),
    (error) => error.kind === 'destination-invalid',
  );

  const setup = harness();
  const longName = `${'a'.repeat(245)}.md`;
  const res = await setup.exportDocument(
    setup.primary.event,
    request(FIRST_OPERATION, 'pdf', { name: longName, sourcePath: longName }),
  );
  assert.equal(res.status, 'success');
});

test('export publication preserves normal permissions, refuses .git/.hg/.stashbase/symlinks, and maps EBUSY to destination-unwritable', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-export-pub-'));
  try {
    const freshTarget = path.join(root, 'fresh.pdf');
    await publish(freshTarget, Buffer.from('%PDF-new'));
    if (process.platform !== 'win32') {
      const freshMode = (await fs.stat(freshTarget)).mode & 0o777;
      assert.notEqual(freshMode, 0o600, 'new deliverables must not be forced to 0600');
    }

    const existingTarget = path.join(root, 'existing.pdf');
    await fs.writeFile(existingTarget, 'old', { mode: 0o644 });
    await fs.chmod(existingTarget, 0o644);
    await publish(existingTarget, Buffer.from('updated'));
    assert.equal(await fs.readFile(existingTarget, 'utf8'), 'updated');
    if (process.platform !== 'win32') {
      assert.equal((await fs.stat(existingTarget)).mode & 0o777, 0o644);
    }

    for (const protectedName of ['.git', '.hg', '.stashbase']) {
      const dir = path.join(root, protectedName);
      await fs.mkdir(dir);
      await assert.rejects(
        publish(path.join(dir, 'proposal.pdf'), Buffer.from('private')),
        (error) => error.kind === 'destination-protected',
      );
    }

    const linkTarget = path.join(root, 'link.pdf');
    await fs.symlink(existingTarget, linkTarget);
    await assert.rejects(
      publish(linkTarget, Buffer.from('nope')),
      (error) => error.kind === 'destination-invalid',
    );

    const setup = harness({
      publish: async () => {
        const err = new Error('file busy');
        err.code = 'EBUSY';
        throw err;
      },
    });
    assert.deepEqual(await setup.exportDocument(setup.primary.event, request()), {
      status: 'failed',
      kind: 'destination-unwritable',
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('server export HTTP client retries with fallback dev token and parses DOCX warnings header', async () => {
  let seenTokens = [];
  const server = http.createServer((req, res) => {
    const token = req.headers['x-stashbase-external-file-token'];
    seenTokens.push(token);
    if (token !== 'dev-token') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden' }));
      return;
    }
    const warnings = [{ kind: 'image-missing-skipped', target: './missing.png' }];
    res.writeHead(200, {
      'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'x-stashbase-export-warnings': Buffer.from(JSON.stringify(warnings)).toString('base64url'),
    });
    res.end(Buffer.from('PK-fake-docx'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const client = createServerDocumentExportClient({
      getPort: () => port,
      internalToken: 'stale-token',
      readFallbackToken: () => 'dev-token',
    });
    const result = await client.convertDocx({
      sourcePath: 'a.md',
      name: 'a.md',
      markdown: '# Hi',
    });
    assert.equal(result.ok, true);
    assert.equal(result.bytes.toString(), 'PK-fake-docx');
    assert.deepEqual(result.warnings, [{ kind: 'image-missing-skipped', target: './missing.png' }]);
    assert.deepEqual(seenTokens, ['stale-token', 'dev-token']);
  } finally {
    server.close();
  }
});
