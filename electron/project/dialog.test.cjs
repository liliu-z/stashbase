'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  PROJECT_FOLDER_DIALOG_CAPABILITY,
  authorizeSender,
  registerDialog,
} = require('../../dist/electron/project/dialog.cjs');

function harness(overrides = {}) {
  const handlers = new Map();
  const frame = { url: 'app://renderer/' };
  const sender = { mainFrame: frame };
  const window = { name: 'main-window' };
  const dialogCalls = [];
  const dependencies = {
    BrowserWindow: { fromWebContents: () => window },
    dialog: {
      async showOpenDialog(...args) {
        dialogCalls.push(args);
        return { canceled: false, filePaths: ['/workspace/notes'] };
      },
    },
    ipcMain: { handle(channel, handler) { handlers.set(channel, handler); } },
    expectedOrigins: new Set(['app://renderer']),
    isLiveWindow: () => true,
    hasCapability: (_window, capability) => capability === PROJECT_FOLDER_DIALOG_CAPABILITY,
    ...overrides,
  };
  const event = { sender, senderFrame: frame };
  return { dependencies, dialogCalls, event, handlers, window };
}

test('folder-dialog authorization binds live main frame, origin, and capability', () => {
  const setup = harness();
  assert.equal(
    authorizeSender(setup.event, setup.dependencies),
    setup.window,
  );

  assert.equal(
    authorizeSender(
      { ...setup.event, senderFrame: { url: 'app://renderer/frame' } },
      setup.dependencies,
    ),
    null,
  );
  setup.event.senderFrame.url = 'https://example.com/';
  assert.equal(authorizeSender(setup.event, setup.dependencies), null);
  setup.event.senderFrame.url = 'app://renderer/';
  assert.equal(
    authorizeSender(
      setup.event,
      { ...setup.dependencies, hasCapability: () => false },
    ),
    null,
  );
});

test('authorized folder-dialog handler validates payload and returns producer-validated success', async () => {
  const setup = harness();
  registerDialog(setup.dependencies);
  const handler = setup.handlers.get('project:choose-folder');

  assert.deepEqual(
    await handler(setup.event, { allowCreateDirectory: false, defaultPath: '/workspace' }),
    { ok: true, folderPath: '/workspace/notes' },
  );
  assert.deepEqual(setup.dialogCalls, [[setup.window, {
    title: 'Choose a folder',
    properties: ['openDirectory'],
    defaultPath: '/workspace',
  }]]);

  assert.deepEqual(await handler(setup.event, { title: 'Unowned title' }), {
    ok: false,
    failure: { kind: 'invalid-response', message: 'The folder request was invalid.' },
  });
  assert.equal(setup.dialogCalls.length, 1);
});

test('folder-dialog handler denies unauthorized senders before invoking native UI', async () => {
  const setup = harness({ isLiveWindow: () => false });
  registerDialog(setup.dependencies);
  const result = await setup.handlers.get('project:choose-folder')(setup.event, {});
  assert.deepEqual(result, {
    ok: false,
    failure: {
      kind: 'unauthorized',
      message: 'This window cannot open the folder picker.',
    },
  });
  assert.deepEqual(setup.dialogCalls, []);
});

test('native picker preserves the exact spelling of a folder ending in a space', async () => {
  const folderPath = '/workspace/notes ';
  const setup = harness({
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [folderPath] }) },
  });
  registerDialog(setup.dependencies);
  assert.deepEqual(await setup.handlers.get('project:choose-folder')(setup.event, {}), {
    ok: true, folderPath,
  });
});

test('dropped folder handler authorizes sender, verifies directory status, and refuses files', async () => {
  const path = require('node:path');
  const folderPath = path.resolve('/workspace/notes');
  const filePath = path.resolve('/workspace/draft.md');
  const setup = harness({
    statPath: async (target) => {
      if (target === folderPath) return { isDirectory: () => true };
      if (target === filePath) return { isDirectory: () => false };
      throw new Error('ENOENT');
    },
  });
  registerDialog(setup.dependencies);
  const handler = setup.handlers.get('project:resolve-dropped-folder');

  assert.deepEqual(await handler(setup.event, { folderPath }), { ok: true, folderPath });
  assert.deepEqual(await handler(setup.event, { folderPath: filePath }), {
    ok: false,
    failure: { kind: 'not-directory', message: 'Drop a folder, not a file.' },
  });
  assert.deepEqual(await handler(setup.event, { folderPath: 'relative/path' }), {
    ok: false,
    failure: { kind: 'invalid-request', message: 'That item has no folder path on disk.' },
  });
  assert.deepEqual(await handler(setup.event, { folderPath: path.resolve('/workspace/missing') }), {
    ok: false,
    failure: { kind: 'unavailable', message: 'That folder could not be opened.' },
  });
  assert.deepEqual(await handler({ ...setup.event, senderFrame: { url: 'https://example.com/' } }, { folderPath }), {
    ok: false,
    failure: { kind: 'unauthorized', message: 'This window cannot open folders.' },
  });
});
