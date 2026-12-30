'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createWindowLifecyclePreload } = require('../../dist/electron/window/preload.cjs');

function ipcFixture() {
  const invocations = [];
  const listeners = new Map();
  return {
    invocations,
    emit(channel, payload) {
      listeners.get(channel)?.({}, payload);
    },
    async invoke(channel, payload) {
      invocations.push([channel, payload]);
      return { ok: true };
    },
    on(channel, listener) {
      listeners.set(channel, listener);
    },
  };
}

test('window preload flushes registered barriers and refuses release after unsubscription', async () => {
  const ipc = ipcFixture();
  const preload = createWindowLifecyclePreload(ipc);
  const reasons = [];
  const unsubscribe = preload.onPrepareContextRelease(async (reason) => {
    reasons.push(reason);
    return true;
  });

  ipc.emit('window:prepare-context-release', {
    reason: 'window-close',
    requestId: 'close-1',
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(reasons, ['window-close']);
  assert.deepEqual(ipc.invocations.at(-1), [
    'window:context-release-ready',
    { ready: true, reason: 'window-close', requestId: 'close-1' },
  ]);

  unsubscribe();
  ipc.emit('window:prepare-context-release', {
    reason: 'window-close',
    requestId: 'close-2',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ipc.invocations.at(-1), [
    'window:context-release-ready',
    { ready: false, reason: 'window-close', requestId: 'close-2' },
  ]);

  assert.deepEqual(Object.keys(preload), ['onSyncCheck', 'onInputActivity', 'onPrepareContextRelease', 'setAppearance']);
});

test('native input subscription admits presence only and stops on disposal', () => {
  const ipc = ipcFixture();
  const preload = createWindowLifecyclePreload(ipc);
  const kinds = [];
  const release = preload.onInputActivity(kind => kinds.push(kind));
  ipc.emit('window:input-activity', { type: 'keyDown', key: 'private text' });
  ipc.emit('window:input-activity', 'focus');
  ipc.emit('window:input-activity', 'keyboard');
  ipc.emit('window:input-activity', 'pointer');
  release();
  ipc.emit('window:input-activity', 'keyboard');
  assert.deepEqual(kinds, ['keyboard', 'pointer']);
  assert.deepEqual(ipc.invocations, []);
});

test('interactive close keeps the request alive only while its decision is pending', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const ipc = ipcFixture();
  const preload = createWindowLifecyclePreload(ipc);
  let decide;
  preload.onPrepareContextRelease(() => new Promise(resolve => { decide = resolve; }), { interactive: true });
  ipc.emit('window:prepare-context-release', { reason: 'window-close', requestId: 'interactive' });
  t.mock.timers.tick(6000);
  assert.ok(ipc.invocations.length >= 7);
  assert.ok(ipc.invocations.every(([channel, payload]) => channel === 'window:context-release-pending' && payload.requestId === 'interactive'));
  decide(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ipc.invocations.at(-1), ['window:context-release-ready', { ready: false, reason: 'window-close', requestId: 'interactive' }]);
  const count = ipc.invocations.length;
  t.mock.timers.tick(6000);
  assert.equal(ipc.invocations.length, count);
});

test('window preload carries an update install release across the boundary', async () => {
  const ipc = ipcFixture();
  const preload = createWindowLifecyclePreload(ipc);
  const reasons = [];
  preload.onPrepareContextRelease(async (reason) => {
    reasons.push(reason);
    return true;
  });

  ipc.emit('window:prepare-context-release', {
    reason: 'update-install',
    requestId: 'install-7',
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(reasons, ['update-install']);
  assert.deepEqual(ipc.invocations.at(-1), [
    'window:context-release-ready',
    { ready: true, reason: 'update-install', requestId: 'install-7' },
  ]);
});

test('window preload sends only a valid appearance record to the desktop', async () => {
  const ipc = ipcFixture();
  const preload = createWindowLifecyclePreload(ipc);
  const appearance = {
    readingTextSize: 3, readingFont: 'serif', spellcheck: true, spellcheckLanguage: null,
    focusMode: false, typewriterScrolling: false, wordCount: true,
  };

  await preload.setAppearance(appearance);
  assert.deepEqual(ipc.invocations.at(-1), ['window:appearance', appearance]);

  await assert.rejects(preload.setAppearance({ ...appearance, readingFont: 'custom' }));
  assert.equal(ipc.invocations.length, 1);
});

test('window preload runs interactive confirmations before non-interactive locks and cancels on refusal or main cancellation', async () => {
  const ipc = ipcFixture();
  const preload = createWindowLifecyclePreload(ipc);
  const order = [];
  let cancelled = 0;

  preload.onPrepareContextRelease(
    async () => {
      order.push('docs');
      return true;
    },
    { onCancel: () => { cancelled += 1; } },
  );
  preload.onPrepareContextRelease(
    async () => {
      order.push('voice');
      return false;
    },
    { interactive: true },
  );

  ipc.emit('window:prepare-context-release', { reason: 'window-close', requestId: 'c1' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['voice'], 'a cancelled interactive barrier skips locking documents');
  assert.deepEqual(ipc.invocations.at(-1), [
    'window:context-release-ready',
    { ready: false, reason: 'window-close', requestId: 'c1' },
  ]);

  ipc.emit('window:context-release-cancelled', { reason: 'update-install', requestId: 'cancelled' });
  assert.equal(cancelled, 1, 'main cancellation unlocks document barriers');
});
