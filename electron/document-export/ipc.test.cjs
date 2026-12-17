'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  DOCUMENT_EXPORT_CAPABILITY,
  publish,
  registerDocumentExport,
  suggestedExportName,
} = require('../../dist/electron/document-export/ipc.cjs');

const FIRST_OPERATION = '11111111-1111-4111-8111-111111111111';
const SECOND_OPERATION = '22222222-2222-4222-8222-222222222222';

function request(operationId = FIRST_OPERATION, format = 'docx') {
  return { operationId, format, images: [], markdown: '# Proposal', name: 'brief.md' };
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
    generateDocx: async () => Buffer.from('docx'),
    generatePdf: async () => Buffer.from('pdf'),
    hasCapability: (_window, capability) => capability === DOCUMENT_EXPORT_CAPABILITY,
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    isLiveWindow: () => true,
    publish: async (target, bytes) => published.push([target, bytes.toString()]),
    ...overrides,
  };
  registerDocumentExport(dependencies);
  return {
    dialogCalls,
    exportDocument: handlers.get('document:export'),
    primary,
    published,
    secondary,
  };
}

test('document export authorizes the main frame and publishes an extension-normalized snapshot', async () => {
  const setup = harness();
  const result = await setup.exportDocument(setup.primary.event, request());

  assert.deepEqual(result, { status: 'success', name: 'proposal.docx' });
  assert.deepEqual(setup.published, [[path.resolve('/exports/proposal.docx'), 'docx']]);
  assert.equal(
    setup.dialogCalls[0][1].defaultPath,
    path.join(path.resolve('/projects/client'), 'brief.docx'),
  );

  assert.deepEqual(
    await setup.exportDocument(
      { ...setup.primary.event, senderFrame: { url: 'https://example.com/' } },
      request(SECOND_OPERATION),
    ),
    { status: 'failed', kind: 'unauthorized' },
  );
});

test('document export retains receipts, refuses a competing operation in one window, and keeps windows independent', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let conversions = 0;
  const setup = harness({
    generateDocx: async () => {
      conversions += 1;
      await held;
      return Buffer.from('docx');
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
  assert.deepEqual(await first, { status: 'success', name: 'proposal.docx' });
  assert.deepEqual(await duplicate, { status: 'success', name: 'proposal.docx' });
  assert.deepEqual(await otherWindow, { status: 'success', name: 'proposal.docx' });
  assert.equal(conversions, 2);
});

test('document export treats native cancellation as cancellation and validates requests before opening a dialog', async () => {
  const setup = harness({
    dialog: { showSaveDialog: async () => ({ canceled: true, filePath: undefined }) },
  });
  assert.deepEqual(await setup.exportDocument(setup.primary.event, request()), {
    status: 'cancelled',
  });
  assert.deepEqual(await setup.exportDocument(setup.primary.event, { format: 'pdf' }), {
    status: 'failed',
    kind: 'invalid-request',
  });
});

test('suggested export names preserve useful Unicode and avoid Windows device names', () => {
  assert.equal(suggestedExportName('Résumé 2026.markdown', 'pdf'), 'Résumé 2026.pdf');
  assert.equal(suggestedExportName('CON.md', 'docx'), 'document.docx');
  assert.equal(suggestedExportName('bad:name?.md', 'pdf'), 'bad_name_.pdf');
});

test('DOCX conversion produces a real Office package for representative Markdown', async () => {
  let output = null;
  const setup = harness({
    generateDocx: null,
    publish: async (_target, bytes) => { output = bytes; },
  });
  const rich = request();
  rich.markdown = '# Proposal\n\n**Bold** and [link](https://example.com).\n\n- One\n- Two\n\n| A | B |\n| - | - |\n| 1 | 2 |';
  assert.equal((await setup.exportDocument(setup.primary.event, rich)).status, 'success');
  assert.equal(output.subarray(0, 2).toString(), 'PK');
  assert.ok(output.length > 1000);
});

test('document export rejects incomplete or invalid image snapshots before conversion', async () => {
  let conversions = 0;
  const setup = harness({
    generateDocx: async () => {
      conversions += 1;
      return Buffer.from('docx');
    },
  });

  const missing = request();
  missing.markdown = '![Chart](./chart.png)';
  assert.deepEqual(await setup.exportDocument(setup.primary.event, missing), {
    status: 'failed',
    kind: 'image-missing',
  });

  const unsupported = request(SECOND_OPERATION);
  unsupported.markdown = '![Chart](./chart.png)';
  unsupported.images = [{ url: './chart.png', base64: 'bm90IGFuIGltYWdl' }];
  assert.deepEqual(await setup.exportDocument(setup.primary.event, unsupported), {
    status: 'failed',
    kind: 'image-unsupported',
  });

  assert.equal(conversions, 0);
  assert.deepEqual(setup.published, []);
});

test('export publication replaces regular files from a same-directory stage and refuses metadata paths', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-export-test-'));
  try {
    const target = path.join(root, 'proposal.pdf');
    await fs.writeFile(target, 'old');
    await publish(target, Buffer.from('new'));
    assert.equal(await fs.readFile(target, 'utf8'), 'new');
    assert.deepEqual(
      (await fs.readdir(root)).filter((name) => name.startsWith('.stashbase-export-')),
      [],
    );

    const protectedDirectory = path.join(root, '.git');
    await fs.mkdir(protectedDirectory);
    await assert.rejects(
      publish(path.join(protectedDirectory, 'proposal.pdf'), Buffer.from('private')),
      (error) => error.kind === 'destination-protected',
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
