'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createProjectPreload,
} = require('../../dist/electron/project/preload.cjs');

function createIpc(response) {
  const invocations = [];
  const listeners = new Map();
  return {
    invocations,
    emit(channel, payload) {
      listeners.get(channel)?.({}, payload);
    },
    async invoke(channel, payload) {
      invocations.push([channel, payload]);
      if (response instanceof Error) throw response;
      return typeof response === 'function' ? response(channel, payload) : response;
    },
    on(channel, listener) {
      listeners.set(channel, listener);
    },
  };
}

test('project preload validates requests and main-process responses', async () => {
  const ipc = createIpc({ ok: true, folderPath: '/workspace/notes', future: true });
  const api = createProjectPreload(ipc);
  assert.deepEqual(await api.chooseFolder(), { ok: true, folderPath: '/workspace/notes' });
  assert.deepEqual(ipc.invocations, [[
    'project:choose-folder',
    { allowCreateDirectory: true },
  ]]);

  await assert.rejects(() => api.chooseFolder({ defaultPath: '' }));
  assert.equal(ipc.invocations.length, 1);

  const malformed = createProjectPreload(createIpc({ ok: true, folderPath: 42 }));
  assert.deepEqual(await malformed.chooseFolder(), {
    ok: false,
    failure: {
      kind: 'invalid-response',
      message: 'The folder picker returned an invalid response.',
    },
  });

  const unavailable = createProjectPreload(createIpc(new Error('private detail')));
  assert.deepEqual(await unavailable.chooseFolder(), {
    ok: false,
    failure: { kind: 'unavailable', message: 'The folder picker is unavailable.' },
  });
});

test('project preload validates lifecycle calls and owns subscription cleanup', async () => {
  const ipc = createIpc((channel) => (
    channel === 'project:prepare-folder-removal'
      ? { ok: true, ready: true }
      : { ok: true }
  ));
  const api = createProjectPreload(ipc);

  assert.deepEqual(await api.setActiveFolder('/workspace/notes'), { ok: true });
  assert.deepEqual(await api.prepareFolderRemoval('/workspace/notes'), {
    ok: true,
    ready: true,
  });
  assert.deepEqual(await api.notifyFolderRemoved('/workspace/notes'), { ok: true });

  const removed = [];
  const unsubscribeRemoved = api.onFolderRemoved((folder) => removed.push(folder));
  ipc.emit('project:folder-removed', { folderPath: '/workspace/notes' });
  ipc.emit('project:folder-removed', { folderPath: 42 });
  unsubscribeRemoved();
  ipc.emit('project:folder-removed', { folderPath: '/workspace/writing' });
  assert.deepEqual(removed, ['/workspace/notes']);

  api.onPrepareFolderRemoval(async (folder) => folder === '/workspace/notes');
  ipc.emit('project:folder-removal-requested', {
    folderPath: '/workspace/notes',
    requestId: 'request-1',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ipc.invocations.at(-1), [
    'project:folder-removal-ready',
    { folderPath: '/workspace/notes', ready: true, requestId: 'request-1' },
  ]);
});

test('project preload validates the folder-window call and its answer', async () => {
  const ipc = createIpc({ action: 'focused', ok: true });
  const api = createProjectPreload(ipc);

  assert.deepEqual(await api.openFolderWindow('/workspace/notes'), {
    action: 'focused',
    ok: true,
  });
  assert.deepEqual(ipc.invocations.at(-1), [
    'project:open-folder-window',
    { folderPath: '/workspace/notes' },
  ]);

  // A shape this build does not understand and a bridge that threw both read
  // as a refusal rather than reaching the renderer as a success. The answer is
  // strict: main and this preload ship together, so an unknown action or an
  // unknown field is a bug rather than a newer peer.
  const wrong = createProjectPreload(createIpc({ action: 'teleported', ok: true }));
  assert.equal((await wrong.openFolderWindow('/workspace/notes')).ok, false);
  const extra = createProjectPreload(createIpc({ action: 'opened', ok: true, surprise: 1 }));
  assert.equal((await extra.openFolderWindow('/workspace/notes')).ok, false);
  const broken = createProjectPreload(createIpc(new Error('no bridge')));
  assert.deepEqual(await broken.openFolderWindow('/workspace/notes'), {
    failure: { kind: 'unavailable', message: 'The folder lifecycle is unavailable.' },
    ok: false,
  });
});

test('a new renderer claims a missed entry event and acknowledges only after readiness', async () => {
  const request = { requestId: 'd876e56e-d2e6-4786-ad71-702ea9fb6330', folderPath: '/projects/Notes' };
  const ipc = createIpc((channel) => channel === 'project:entry-pending' ? request : { ok: true });
  const api = createProjectPreload(ipc);
  let ready;
  let calls = 0;
  const unsubscribe = api.onEnterFolder(async () => { calls++; return new Promise((resolve) => { ready = resolve; }); });
  await new Promise(setImmediate);
  ipc.emit('project:entry-requested', request);
  assert.equal(calls, 1);
  assert.equal(ipc.invocations.some(([channel]) => channel === 'project:entry-finished'), false);
  ready(null);
  await new Promise(setImmediate);
  assert.deepEqual(ipc.invocations.at(-1), ['project:entry-finished', { ...request, failure: null }]);
  unsubscribe();
});

test('detaching onEnterFolder mid-flight hands the pending entry to the replacement handler without failing main', async () => {
  const request = { requestId: 'd876e56e-d2e6-4786-ad71-702ea9fb6331', folderPath: '/projects/Founder' };
  let pending = request;
  const ipc = createIpc((channel, payload) => {
    if (channel === 'project:entry-pending') return pending;
    if (channel === 'project:entry-finished') {
      pending = null;
      return { ok: true, payload };
    }
    return { ok: true };
  });
  const api = createProjectPreload(ipc);
  let settleFirst;
  let secondCalls = 0;

  const unsubscribeFirst = api.onEnterFolder(async () => new Promise((resolve) => {
    settleFirst = resolve;
  }));
  await new Promise(setImmediate);
  assert.equal(typeof settleFirst, 'function');

  // StrictMode unmounts the first subscriber and immediately mounts a second.
  unsubscribeFirst();
  const unsubscribeSecond = api.onEnterFolder(async (incoming) => {
    secondCalls += 1;
    assert.deepEqual(incoming, request);
    return null;
  });
  await new Promise(setImmediate);

  // The detached first handler resolves with an interruption error; preload
  // must not report that failure to main and must let the second handler claim.
  settleFirst('Opening was interrupted.');
  await new Promise(setImmediate);
  await new Promise(setImmediate);

  assert.equal(secondCalls, 1);
  const finished = ipc.invocations.filter(([channel]) => channel === 'project:entry-finished');
  assert.deepEqual(finished, [['project:entry-finished', { ...request, failure: null }]]);
  unsubscribeSecond();
});

test('project preload resolves dropped folders via pathForFile and validates responses', async () => {
  const ipc = createIpc({ ok: true, folderPath: '/workspace/notes' });
  const file = { name: 'notes' };
  const api = createProjectPreload(ipc, (candidate) => (candidate === file ? '/workspace/notes' : ''));
  assert.deepEqual(await api.resolveDroppedFolder(file), { ok: true, folderPath: '/workspace/notes' });
  assert.deepEqual(ipc.invocations, [['project:resolve-dropped-folder', { folderPath: '/workspace/notes' }]]);

  assert.deepEqual(await api.resolveDroppedFolder({ name: 'virtual' }), {
    ok: false,
    failure: { kind: 'invalid-request', message: 'That item has no folder path on disk.' },
  });
  assert.equal(ipc.invocations.length, 1);

  const malformed = createProjectPreload(createIpc({ ok: true, folderPath: 42 }), () => '/workspace/notes');
  assert.deepEqual(await malformed.resolveDroppedFolder(file), {
    ok: false,
    failure: { kind: 'invalid-response', message: 'The folder response was invalid.' },
  });

  const unavailable = createProjectPreload(createIpc(new Error('ipc down')), () => '/workspace/notes');
  assert.deepEqual(await unavailable.resolveDroppedFolder(file), {
    ok: false,
    failure: { kind: 'unavailable', message: 'That folder could not be opened.' },
  });
});
