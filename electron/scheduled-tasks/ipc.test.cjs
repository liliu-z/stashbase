'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const {
  SCHEDULED_TASKS_CAPABILITY,
  registerScheduledTasksIpc,
} = require('../../dist/electron/scheduled-tasks/ipc.cjs');

function windowFixture(id) {
  const frame = { url: 'app://renderer/' };
  const window = new EventEmitter();
  window.destroyed = false;
  window.isDestroyed = () => window.destroyed;
  window.webContents = {
    id,
    isDestroyed: () => window.destroyed,
    mainFrame: frame,
  };
  return { event: { sender: window.webContents, senderFrame: frame }, window };
}

test('Run now is refused to a window that shows another project', async () => {
  const handlers = new Map();
  const project = windowFixture(3);
  const asked = [];
  registerScheduledTasksIpc({
    BrowserWindow: { fromWebContents: (contents) => (contents === project.window.webContents ? project.window : null) },
    expectedOrigins: new Set(['app://renderer']),
    hasCapability: (_window, capability) => capability === SCHEDULED_TASKS_CAPABILITY,
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    isLiveWindow: () => true,
    runNow: async (folderPath, taskId) => {
      asked.push([folderPath, taskId]);
      return { agent: 'codex', sessionId: 'native-3', status: 'sent' };
    },
    showsFolder: async (_window, folderPath) => folderPath === '/projects/brief',
  });
  const runNow = handlers.get('scheduled-tasks:run-now');
  assert.deepEqual(await runNow(project.event, { folderPath: '/projects/other', taskId: 'brief' }), {
    failure: { kind: 'unauthorized', message: 'This window shows a different project.' },
    ok: false,
  });
  assert.equal((await runNow(project.event, { folderPath: '/projects/brief' })).failure.kind, 'invalid-request');
  assert.deepEqual(await runNow(project.event, { folderPath: '/projects/brief', taskId: 'brief' }), {
    ok: true,
    outcome: { agent: 'codex', sessionId: 'native-3', status: 'sent' },
  });
  assert.deepEqual(asked, [['/projects/brief', 'brief']]);
  const stranger = windowFixture(4);
  assert.equal((await runNow(stranger.event, { folderPath: '/projects/brief', taskId: 'brief' })).failure.kind, 'unauthorized');
});
