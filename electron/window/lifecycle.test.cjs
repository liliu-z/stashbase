'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  WINDOW_LIFECYCLE_CAPABILITY,
  registerWindowLifecycle,
} = require('../../dist/electron/window/lifecycle.cjs');

function harness({
  load = true,
  timeoutMs = 1_000,
  beforeClose,
  rendererRecovery,
  maxAutoReloads,
  autoReloadWindowMs,
  now,
} = {}) {
  const handlers = new Map();
  const windowHandlers = new Map();
  const webContentsHandlers = new Map();
  const sent = [];
  // The fullscreen mirror is its own stream, so the barrier tests below can
  // keep counting their own messages.
  const fullscreenSent = [];
  const frame = { url: 'app://renderer/' };
  let closeCalls = 0;
  let fullscreen = false;
  let focused = true;
  let visible = true;
  let enabled = true;
  let blocked = 0;
  const enabledChanges = [];
  const webContents = {
    id: 41,
    isDestroyed: () => false,
    mainFrame: frame,
    on: (event, handler) => webContentsHandlers.set(event, handler),
    send: (channel, payload) =>
      (channel === 'window:fullscreen' ? fullscreenSent : sent).push([channel, payload]),
  };
  const window = {
    close: () => {
      closeCalls += 1;
    },
    isDestroyed: () => false,
    isEnabled: () => enabled,
    setEnabled: (value) => {
      enabled = value;
      enabledChanges.push(value);
    },
    isFullScreen: () => fullscreen,
    isFocused: () => focused,
    isVisible: () => visible,
    on: (event, handler) => windowHandlers.set(event, handler),
    webContents,
  };
  const dependencies = {
    beforeClose,
    rendererRecovery,
    onCloseBlocked: () => { blocked += 1; },
    BrowserWindow: { fromWebContents: (candidate) => (candidate === webContents ? window : null) },
    expectedOrigins: new Set(['app://renderer']),
    hasCapability: (_window, capability) => capability === WINDOW_LIFECYCLE_CAPABILITY,
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    isLiveWindow: (candidate) => candidate === window,
  };
  const lifecycle = registerWindowLifecycle(dependencies, {
    createRequestId: () => `request-${sent.length + 1}`,
    timeoutMs,
    maxAutoReloads,
    autoReloadWindowMs,
    now,
  });
  lifecycle.attach(window);
  const finishLoad = () => webContentsHandlers.get('did-finish-load')();
  if (load) finishLoad();
  const event = { sender: webContents, senderFrame: frame };
  return {
    close: (payload) => windowHandlers.get('close')(payload),
    closeCalls: () => closeCalls,
    enabled: () => enabled,
    enabledChanges,
    blocked: () => blocked,
    event,
    finishLoad,
    crash: (details) => webContentsHandlers.get('render-process-gone')({}, details),
    fullscreenSent,
    handlers,
    lifecycle,
    sent,
    setFullScreen: (value) => {
      fullscreen = value;
      windowHandlers.get(value ? 'enter-full-screen' : 'leave-full-screen')();
    },
    window,
    input: (input) => webContentsHandlers.get('input-event')({}, input),
    setForeground: (nextFocused, nextVisible = true) => { focused = nextFocused; visible = nextVisible; },
  };
}

test('native activity reports only foreground input presence without raw fields', () => {
  const setup = harness();
  setup.input({ type: 'mouseMove', x: 123, y: 456 });
  setup.input({ type: 'keyUp', key: 'private text' });
  assert.deepEqual(setup.sent, []);
  setup.input({ type: 'keyDown', key: 'private text', modifiers: ['meta'] });
  setup.input({ type: 'mouseDown', x: 123, y: 456 });
  setup.input({ type: 'mouseWheel', x: 123, deltaY: 100 });
  setup.setForeground(false);
  setup.input({ type: 'keyDown' });
  setup.setForeground(true, false);
  setup.input({ type: 'mouseDown' });
  assert.deepEqual(setup.sent, [
    ['window:input-activity', 'keyboard'],
    ['window:input-activity', 'pointer'],
    ['window:input-activity', 'pointer'],
  ]);
});

test('a live interactive barrier extends only its current request and still expires when heartbeats stop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const setup = harness();
  let settled = false;
  const pending = setup.lifecycle.requestContextRelease(setup.window, 'window-close').then(value => { settled = true; return value; });
  const payload = setup.sent[0][1];
  t.mock.timers.tick(900);
  setup.handlers.get('window:context-release-pending')(setup.event, payload);
  t.mock.timers.tick(900);
  await Promise.resolve();
  assert.equal(settled, false, 'a visible confirmation can outlive the normal close deadline');
  setup.handlers.get('window:context-release-pending')({ ...setup.event, senderFrame: { url: 'app://renderer/' } }, payload);
  t.mock.timers.tick(101);
  assert.equal(await pending, false, 'a subframe cannot extend the deadline and lost heartbeats refuse close');
  setup.handlers.get('window:context-release-pending')(setup.event, payload);
  setup.handlers.get('window:context-release-ready')(setup.event, { ...payload, ready: true });
  assert.equal(setup.closeCalls(), 0, 'late consent cannot resurrect a timed-out request');
});

test('native fullscreen is mirrored to the renderer on load and on every change', () => {
  const setup = harness({ load: false });
  assert.deepEqual(setup.fullscreenSent, []);
  setup.finishLoad();
  assert.deepEqual(setup.fullscreenSent, [['window:fullscreen', { fullscreen: false }]]);
  setup.setFullScreen(true);
  setup.setFullScreen(false);
  assert.deepEqual(setup.fullscreenSent.slice(1), [
    ['window:fullscreen', { fullscreen: true }],
    ['window:fullscreen', { fullscreen: false }],
  ]);
  // The barrier's own stream saw none of it.
  assert.deepEqual(setup.sent, []);
});

test('native close waits for the renderer barrier and remains open after failure', async () => {
  const setup = harness();
  let prevented = 0;
  setup.close({
    preventDefault: () => {
      prevented += 1;
    },
  });
  const request = setup.sent.at(-1)[1];
  setup.close({
    preventDefault: () => {
      prevented += 1;
    },
  });
  assert.equal(prevented, 2);
  assert.equal(setup.sent.length, 1);
  assert.equal(setup.closeCalls(), 0);

  const ready = setup.handlers.get('window:context-release-ready');
  await ready(setup.event, { ...request, ready: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(setup.closeCalls(), 0);
  assert.equal(setup.blocked(), 1, 'a refusal revokes pending app-quit intent');

  setup.close({
    preventDefault: () => {
      prevented += 1;
    },
  });
  const retry = setup.sent.at(-1)[1];
  await ready(setup.event, { ...retry, ready: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(setup.closeCalls(), 1);
  assert.equal(setup.blocked(), 1, 'a successful retry does not revoke quit intent');
});

test('host retirement happens after accepted saves and before window sockets disappear', async () => {
  let retired = 0;
  let release;
  const setup = harness({ beforeClose: async () => {
    retired++;
    await new Promise(resolve => { release = resolve; });
  } });
  const closeEvent = { preventDefault() {} };
  const ready = setup.handlers.get('window:context-release-ready');
  setup.close(closeEvent);
  await ready(setup.event, { ...setup.sent.at(-1)[1], ready: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retired, 0, 'a refused save must preserve the live host sessions');
  setup.close(closeEvent);
  await ready(setup.event, { ...setup.sent.at(-1)[1], ready: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retired, 1);
  assert.equal(setup.closeCalls(), 0, 'the renderer remains alive until host retirement answers');
  setup.close(closeEvent);
  assert.equal(retired, 1, 'repeat close requests share the pending retirement');
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(setup.closeCalls(), 1);
  setup.close({ preventDefault: () => assert.fail('the final native close must proceed') });
});

test('an update-approved close retires the host once and a failed host cannot pin the window', async () => {
  let retired = 0;
  const setup = harness({ beforeClose: async () => { retired++; throw new Error('host unavailable'); } });
  setup.lifecycle.approveClose(setup.window);
  setup.close({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(setup.sent.length, 0, 'the update already settled the save barrier');
  assert.equal(retired, 1);
  assert.equal(setup.closeCalls(), 1);
  setup.close({ preventDefault: () => assert.fail('retirement is not repeated') });
});

test('the active save barrier rejects mismatched senders, request IDs, and reasons', async () => {
  const setup = harness();
  const releasing = setup.lifecycle.requestContextRelease(setup.window, 'window-close');
  const request = setup.sent.at(-1)[1];
  const ready = setup.handlers.get('window:context-release-ready');
  let settled = false;
  void releasing.then(() => { settled = true; });
  await ready({ ...setup.event, sender: { id: 99 } }, { ...request, ready: true });
  await ready(setup.event, { ...request, requestId: 'stale-request', ready: true });
  await ready(setup.event, { ...request, reason: 'update-install', ready: true });
  assert.equal(settled, false);
  await ready(setup.event, { ...request, ready: true });
  assert.equal(await releasing, true);
});

test('native close remains blocked when its save barrier times out', async () => {
  const setup = harness({ timeoutMs: 10 });
  let prevented = false;
  setup.close({ preventDefault: () => { prevented = true; } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(prevented, true);
  assert.equal(setup.closeCalls(), 0);
  assert.equal(setup.handlers.has('window:safe-reload'), false);
  assert.equal(setup.enabled(), true, 'a timed-out close keeps the window enabled');
  assert.equal(setup.sent.at(-1)[0], 'window:context-release-cancelled');
});

test('normal close locks native window input as soon as ready ACK lands and unlocks on refusal or update revoke', async () => {
  let releaseHost;
  const setup = harness({
    beforeClose: () => new Promise((resolve) => { releaseHost = resolve; }),
  });
  const closeEvent = { preventDefault() {} };
  const ready = setup.handlers.get('window:context-release-ready');

  setup.close(closeEvent);
  await ready(setup.event, { ...setup.sent.at(-1)[1], ready: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(setup.enabled(), true);
  assert.equal(setup.sent.at(-1)[0], 'window:context-release-cancelled');

  setup.lifecycle.approveClose(setup.window);
  setup.lifecycle.revokeCloseApproval(setup.window);
  assert.equal(setup.sent.at(-1)[0], 'window:context-release-cancelled');
  assert.equal(setup.enabled(), true);

  setup.close(closeEvent);
  const req = setup.sent.findLast(([ch]) => ch === 'window:prepare-context-release')[1];
  await ready(setup.event, { ...req, ready: true });
  assert.equal(setup.enabled(), false, 'window input is locked immediately after ready ACK before host retirement');
  await new Promise((resolve) => setImmediate(resolve));
  releaseHost();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(setup.closeCalls(), 1);
});

test('the lifecycle service reports renderer readiness only after the first load', () => {
  const setup = harness({ load: false });
  assert.equal(setup.lifecycle.hasLoadedRenderer(setup.window), false);
  setup.finishLoad();
  assert.equal(setup.lifecycle.hasLoadedRenderer(setup.window), true);
});

test('an update install release crosses the same renderer barrier', async () => {
  const setup = harness();
  const releasing = setup.lifecycle.requestContextRelease(setup.window, 'update-install');
  assert.deepEqual(setup.sent.at(-1), [
    'window:prepare-context-release',
    { reason: 'update-install', requestId: 'request-1' },
  ]);

  const ready = setup.handlers.get('window:context-release-ready');
  await ready(setup.event, { ...setup.sent.at(-1)[1], ready: true });
  assert.equal(await releasing, true);
  assert.equal(setup.closeCalls(), 0);
});

test('an approved close skips the barrier until the approval is revoked', async () => {
  const setup = harness();
  let prevented = 0;
  const closeEvent = {
    preventDefault: () => {
      prevented += 1;
    },
  };

  setup.lifecycle.approveClose(setup.window);
  setup.close(closeEvent);
  assert.equal(prevented, 0);
  assert.equal(setup.sent.length, 0);

  setup.lifecycle.revokeCloseApproval(setup.window);
  setup.close(closeEvent);
  assert.equal(prevented, 1);
  assert.equal(setup.sent.filter(([ch]) => ch === 'window:prepare-context-release').length, 1);
  assert.equal(setup.sent.at(-1)[1].reason, 'window-close');

  const ready = setup.handlers.get('window:context-release-ready');
  await ready(setup.event, { ...setup.sent.at(-1)[1], ready: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(setup.closeCalls(), 0);
});


test('a gone renderer releases an outstanding close and a reloaded renderer needs saving again', async () => {
  const setup = harness();
  const release = setup.lifecycle.requestContextRelease(setup.window, 'window-close');
  setup.crash();
  assert.equal(await release, true);
  assert.equal(setup.lifecycle.hasLoadedRenderer(setup.window), false);
  setup.close({ preventDefault: () => assert.fail('a crashed renderer cannot acknowledge') });
  setup.finishLoad();
  assert.equal(setup.lifecycle.hasLoadedRenderer(setup.window), true);
  const next = setup.lifecycle.requestContextRelease(setup.window, 'window-close');
  const request = setup.sent.at(-1)[1];
  await setup.handlers.get('window:context-release-ready')(setup.event, { ...request, ready: false });
  assert.equal(await next, false);
});

test('a reloaded renderer must confirm Sync again after a crash', async () => {
  const setup = harness();
  const file = { root: '/project', path: 'a.md' };
  const original = setup.lifecycle.checkSyncEditors(setup.window, file);
  const stale = setup.sent.at(-1)[1];
  setup.crash();
  setup.finishLoad();
  const next = setup.lifecycle.checkSyncEditors(setup.window, file);
  const current = setup.sent.at(-1)[1];
  assert.notEqual(current.requestId, stale.requestId);
  const ready = setup.handlers.get('window:sync-ready');
  await ready(setup.event, { ...stale, ready: true });
  await ready(setup.event, { ...current, ready: false });
  assert.equal(await original, false);
  assert.equal(await next, false);
});

test('sync native checks all editor acknowledgements and aborts Trash before OS invocation', async () => {
  const setup=harness();
  const query=setup.lifecycle.checkSyncEditors(setup.window,{root:'/project',path:'a.md'});
  const [channel,payload]=setup.sent.at(-1);
  assert.equal(channel,'window:sync-check');
  await setup.handlers.get('window:sync-ready')(setup.event,{...payload,ready:false});
  assert.equal(await query,false);
  const {createSyncNative}=require('../../dist/electron/window/lifecycle.cjs');
  const fs=require('node:fs'), os=require('node:os'), path=require('node:path'), crypto=require('node:crypto');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'sync-native-'));
  try{
    const file=path.join(root,'a.md');
    fs.writeFileSync(file,'local');
    const physical=stat=>[stat.dev,stat.ino,...(['darwin','win32'].includes(process.platform)&&stat.birthtimeNs>0n?[stat.birthtimeNs]:[])].join(':');
    const stat=fs.lstatSync(file,{bigint:true});
    let checks=0,trashed=false;
    const controller=new AbortController();
    const native=createSyncNative({cleanEditors:async()=>{
      if(++checks===2) controller.abort();
      return true;
    },trashItem:async()=>{trashed=true;}});
    const ok=await native({kind:'trash',root,path:'a.md',physical:physical(fs.statSync(root,{bigint:true})),
      identity:physical(stat),version:[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':'),
      digest:crypto.createHash('sha256').update('local').digest('hex')},controller.signal);
    assert.equal(ok,false);assert.equal(trashed,false);assert.equal(fs.readFileSync(file,'utf8'),'local');
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('an unexpected renderer crash auto-reloads up to its budget, then prompts before reloading or closing', async () => {
  let clock = 1_000;
  let reloads = 0;
  const prompts = [];
  let nextPromptAction = 'reload';
  const setup = harness({
    maxAutoReloads: 2,
    autoReloadWindowMs: 30_000,
    now: () => clock,
    rendererRecovery: {
      reload: async () => { reloads += 1; },
      promptOnRepeatedCrash: async (_win, details) => {
        prompts.push(details);
        return nextPromptAction;
      },
    },
  });

  // First two crashes within the window auto-reload without interrupting the user.
  setup.crash({ reason: 'crashed', exitCode: 11 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reloads, 1);
  assert.equal(prompts.length, 0);

  clock += 5_000;
  setup.crash({ reason: 'oom', exitCode: -536870904 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reloads, 2);
  assert.equal(prompts.length, 0);

  // Third rapid crash opens the prompt; choosing reload resets the budget.
  clock += 5_000;
  setup.crash({ reason: 'crashed', exitCode: 11 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prompts.length, 1);
  assert.deepEqual(prompts[0], { reason: 'crashed', exitCode: 11 });
  assert.equal(reloads, 3);

  // Crashes spaced beyond the window do not trip the repeated-crash prompt.
  clock += 40_000;
  setup.crash({ reason: 'crashed', exitCode: 11 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reloads, 4);
  assert.equal(prompts.length, 1);

  // Exhaust the budget again and choose Close Window.
  clock += 1_000;
  setup.crash({ reason: 'crashed', exitCode: 11 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reloads, 5);
  nextPromptAction = 'close';
  clock += 1_000;
  setup.crash({ reason: 'crashed', exitCode: 11 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prompts.length, 2);
  assert.equal(setup.closeCalls(), 1);
});

test('clean renderer exits, closing windows, and blocked app phases never trigger crash recovery', async () => {
  let reloads = 0;
  let canRecover = true;
  const setup = harness({
    rendererRecovery: {
      canRecover: () => canRecover,
      reload: async () => { reloads += 1; },
      promptOnRepeatedCrash: async () => 'reload',
    },
  });

  setup.crash({ reason: 'clean-exit', exitCode: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reloads, 0);

  canRecover = false;
  setup.crash({ reason: 'crashed', exitCode: 11 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reloads, 0);

  canRecover = true;
  setup.lifecycle.approveClose(setup.window);
  setup.crash({ reason: 'crashed', exitCode: 11 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reloads, 0);
});
