'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  SERVER_PORT_BIND_EXIT_CODE,
  developmentSyncNativeBridgePath,
  probeServerHealth,
  reserveAvailablePort,
  createServerArguments,
  createServerSpawn,
  isCompatibleServerHealth,
  startServer,
  createServerChildEnvironment,
  readDevelopmentExternalFileToken,
  removeDevelopmentSyncNativeBridge,
  waitForStableServerProbe,
  serverStartupTimeoutMs,
  writeDevelopmentSyncNativeBridge,
} = require('./main-probe.cjs');

const identity = { protocolVersion: 1, appRoot: '/app', resourcesPath: '/resources' };
const health = (instanceId) => ({ app: 'stashbase', ok: true, ...identity, instanceId });

function startupFixture({ existing, afterSpawn, packaged = true } = {}) {
  let now = 0;
  let spawnedId;
  let probesAfterSpawn = 0;
  const child = Object.assign(new EventEmitter(), { pid: 42, exitCode: null, signalCode: null });
  const options = {
    packaged,
    port: 8090,
    timeoutMs: 500,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    probeOptions: {
      timeoutMs: 500,
      retryMs: 100,
      now: () => now,
      sleep: async (ms) => { now += ms; },
    },
    probe: async (instanceId) => {
      if (instanceId === undefined) return existing ?? { compatible: false, occupied: false };
      probesAfterSpawn += 1;
      const body = afterSpawn
        ? await afterSpawn({ instanceId, child, probe: probesAfterSpawn })
        : health(instanceId);
      return { compatible: isCompatibleServerHealth(body, { ...identity, instanceId }) };
    },
    spawn: (instanceId) => {
      spawnedId = instanceId;
      return child;
    },
  };
  return { options, child, spawnedId: () => spawnedId, elapsed: () => now, probes: () => probesAfterSpawn };
}

test('packaged relaunch waits for the previous server to release the port before spawning', async () => {
  const fixture = startupFixture({
    existing: { compatible: true, occupied: true },
    afterSpawn: ({ instanceId }) => health(instanceId),
  });
  let oldProbes = 0;
  fixture.options.probe = async (instanceId) => {
    if (instanceId === undefined) {
      oldProbes += 1;
      return oldProbes < 3
        ? { compatible: true, occupied: true }
        : { compatible: false, occupied: false };
    }
    assert.equal(oldProbes, 3, 'new server must not bind while the old one owns the port');
    return { compatible: isCompatibleServerHealth(health(instanceId), { ...identity, instanceId }) };
  };
  assert.equal(await startServer(fixture.options), fixture.child);
  assert.equal(oldProbes, 3);
  assert.ok(fixture.spawnedId());
});

test('a permanently unresponsive listener reaches child-side reclaim only after the bounded re-probe', async () => {
  const fixture = startupFixture({ existing: { compatible: false, occupied: true, transient: true } });
  assert.equal(await startServer(fixture.options), fixture.child);
  assert.equal(fixture.elapsed(), 500);
});

test('a responsive foreign listener is rejected without spawning', async () => {
  const fixture = startupFixture({ existing: { compatible: false, occupied: true, transient: false } });
  await assert.rejects(startServer(fixture.options), /another local service/);
  assert.equal(fixture.spawnedId(), undefined);
});

test('only source launches reuse a compatible server without launching a child', async () => {
  const fixture = startupFixture({ packaged: false, existing: { compatible: true, occupied: true } });
  assert.equal(await startServer(fixture.options), null);
  assert.equal(fixture.spawnedId(), undefined);
});

test('source readiness follows the instance ID even when a watch wrapper has a different PID', async () => {
  const fixture = startupFixture({
    packaged: false,
    afterSpawn: ({ instanceId, child }) => ({ ...health(instanceId), pid: child.pid + 1 }),
  });
  assert.equal(await startServer(fixture.options), fixture.child);
});

test('a previous live StashBase server cannot trigger a competing packaged bind', async () => {
  const fixture = startupFixture({
    existing: { compatible: true, occupied: true },
  });
  await assert.rejects(startServer({ ...fixture.options, handoffTimeoutMs: 300 }), /previous StashBase instance/);
  assert.equal(fixture.spawnedId(), undefined);
});

test('a child that exits during a health request never becomes ready', async () => {
  const fixture = startupFixture({
    afterSpawn: ({ child, instanceId }) => { child.signalCode = 'SIGTERM'; return health(instanceId); },
  });
  await assert.rejects(startServer(fixture.options), /exited with signal SIGTERM/);
});

test('spawn failures reject with the cause and release the readiness listener', async () => {
  const fixture = startupFixture({
    afterSpawn: ({ child }) => { child.emit('error', new Error('ENOENT')); return null; },
  });
  await assert.rejects(startServer(fixture.options), /server spawn failed: ENOENT/);
  assert.equal(fixture.child.listenerCount('error'), 0);
});

test('readiness times out when only a prior instance answers', async () => {
  const fixture = startupFixture({ afterSpawn: () => health('old-instance') });
  await assert.rejects(startServer(fixture.options), /did not come up/);
  assert.equal(fixture.elapsed(), 500);
  assert.equal(fixture.child.listenerCount('error'), 0);
});

test('readiness timeout retains the last probe, count and elapsed time without relaxing identity', async () => {
  const fixture = startupFixture();
  const probe = fixture.options.probe;
  fixture.options.probe = async (instanceId) => instanceId ? {
    compatible: false, occupied: true, probe_result: 'identity_mismatch', probe_mismatch: 'instanceId',
    probe_duration_ms: 12, probe_http_status: 200,
  } : probe();
  await assert.rejects(startServer(fixture.options), error => {
    assert.equal(error.startupContext.probe_count, 4);
    assert.equal(error.startupContext.probe_result, 'identity_mismatch');
    assert.equal(error.startupContext.probe_mismatch, 'instanceId');
    assert.equal(error.startupContext.probe_duration_ms, 12);
    assert.equal(error.startupContext.elapsed_ms, 500);
    assert.equal(error.startupContext.process_start_id, fixture.spawnedId());
    return true;
  });
});

test('real loopback probes distinguish refusal, stalled response, bad HTTP, bad JSON and wrong identity', async (t) => {
  const http = require('node:http');
  let mode = 'ready';
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (mode === 'stall') return;
    if (mode === 'http') { res.writeHead(503); res.end('{}'); return; }
    if (mode === 'json') { res.end('not json'); return; }
    res.end(JSON.stringify(health(mode === 'identity' ? 'old-instance' : 'expected-instance')));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => { server.closeAllConnections(); server.close(); });
  for (const [nextMode, expectedResult] of [
    ['ready', 'ready'], ['stall', 'response_timeout'], ['http', 'http_error'],
    ['json', 'invalid_json'], ['identity', 'identity_mismatch'],
  ]) {
    mode = nextMode;
    const result = await probeServerHealth(port, 1000, { ...identity, instanceId: 'expected-instance' });
    assert.equal(result.probe_result, expectedResult);
    assert.equal(result.compatible, nextMode === 'ready');
    assert.ok(result.probe_duration_ms >= 0);
    if (nextMode === 'stall') { assert.equal(result.occupied, true); assert.equal(result.transient, true); }
    if (nextMode === 'identity') assert.equal(result.probe_mismatch, 'instanceId');
    assert.equal('body' in result, false);
  }
  const incompatible = await probeServerHealth(port, 1000, { ...identity, appRoot: '/another-build' });
  assert.equal(incompatible.compatible, false);
  assert.equal(incompatible.occupied, true);
  assert.ok(requests.every(url => url === '/api/health'));
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  const refused = await probeServerHealth(port, 100, identity);
  assert.equal(refused.probe_result, 'connection_refused');
  assert.equal(refused.occupied, false);
});

test('child environment replaces inherited instance identity and health rejects missing ownership', () => {
  const environment = createServerChildEnvironment({
    baseEnv: { STASHBASE_SERVER_INSTANCE_ID: 'old-instance' },
    packaged: true,
    instanceId: 'new-instance',
  });
  assert.equal(environment.STASHBASE_SERVER_INSTANCE_ID, 'new-instance');
  assert.equal(isCompatibleServerHealth(health(), identity), true);
  assert.equal(isCompatibleServerHealth(health(), { ...identity, instanceId: 'new-instance' }), false);
});

test('Electron-owned source server does not enable the Vite proxy without an inherited Vite marker', () => {
  const environment = createServerChildEnvironment({
    baseEnv: { PATH: '/test/bin' },
    packaged: false,
    packagedEnv: { STASHBASE_APP_ROOT: '/repo' },
    shutdownToken: 'shutdown-token',
    oauthReturnToken: 'oauth-token',
  });

  assert.equal(environment.STASHBASE_DEV_RUNTIME, '1');
  assert.equal(environment.STASHBASE_DEV_VITE, undefined);
  assert.equal(environment.STASHBASE_APP_ROOT, '/repo');
  assert.equal(environment.STASHBASE_SHUTDOWN_TOKEN, 'shutdown-token');
  assert.equal(environment.STASHBASE_OAUTH_RETURN_TOKEN, 'oauth-token');
});

test('Electron-owned source server preserves an explicit Vite proxy marker', () => {
  const environment = createServerChildEnvironment({
    baseEnv: { STASHBASE_DEV_VITE: '1' },
    packaged: false,
    packagedEnv: { STASHBASE_APP_ROOT: '/repo' },
    shutdownToken: 'shutdown-token',
    oauthReturnToken: 'oauth-token',
  });

  assert.equal(environment.STASHBASE_DEV_RUNTIME, '1');
  assert.equal(environment.STASHBASE_DEV_VITE, '1');
});

test('packaged server environment cannot inherit development runtime flags', () => {
  const environment = createServerChildEnvironment({
    baseEnv: {
      STASHBASE_DEV_RUNTIME: '1',
      STASHBASE_DEV_VITE: '1',
    },
    packaged: true,
    packagedEnv: { ELECTRON_RUN_AS_NODE: '1' },
    shutdownToken: 'shutdown-token',
    oauthReturnToken: 'oauth-token',
  });

  assert.equal(environment.STASHBASE_DEV_RUNTIME, undefined);
  assert.equal(environment.STASHBASE_DEV_VITE, undefined);
  assert.equal(environment.ELECTRON_RUN_AS_NODE, '1');
});

test('Electron-owned server uses a single process unless Vite explicitly needs watch mode', () => {
  const direct = createServerArguments({
    entry: '/repo/server/index.ts',
    portArgs: ['--port=4200'],
    packaged: false,
    vite: false,
  });
  const vite = createServerArguments({
    entry: '/repo/server/index.ts',
    portArgs: ['--port=4200'],
    packaged: false,
    vite: true,
  });
  const packaged = createServerArguments({
    entry: '/app/dist/server/index.mjs',
    portArgs: [],
    packaged: true,
    vite: false,
  });
  const packagedWithPort = createServerArguments({
    entry: '/app/dist/server/index.mjs',
    portArgs: ['--port=4200'],
    packaged: true,
    vite: false,
  });

  assert.deepEqual(direct, ['/repo/server/index.ts', '--port=4200']);
  assert.deepEqual(vite, ['watch', '/repo/server/index.ts', '--port=4200']);
  assert.deepEqual(packaged, ['--use-system-ca', '/app/dist/server/index.mjs']);
  assert.deepEqual(packagedWithPort, ['--use-system-ca', '/app/dist/server/index.mjs', '--port=4200']);
});

test('Windows source launch keeps a spaced checkout path intact through cmd.exe', async () => {
  const windows = createServerSpawn({
    command: 'C:\\My Projects\\stashbase\\node_modules\\.bin\\tsx.cmd',
    args: ['C:\\My Projects\\stashbase\\server\\index.ts', '--port=4200'],
    platform: 'win32',
  });
  assert.deepEqual(windows, {
    command: '"C:\\My Projects\\stashbase\\node_modules\\.bin\\tsx.cmd"',
    args: ['"C:\\My Projects\\stashbase\\server\\index.ts"', '"--port=4200"'],
    shell: true,
  });

  const posix = createServerSpawn({
    command: '/My Projects/stashbase/node_modules/.bin/tsx',
    args: ['/My Projects/stashbase/server/index.ts'],
    platform: 'darwin',
  });
  assert.deepEqual(posix, {
    command: '/My Projects/stashbase/node_modules/.bin/tsx',
    args: ['/My Projects/stashbase/server/index.ts'],
    shell: false,
  });

  if (process.platform !== 'win32') return;
  // Exercise the real cmd.exe path: a spaced directory with a .cmd shim must
  // receive its spaced argument as one value.
  const { spawnSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase spawn '));
  try {
    const shim = path.join(root, 'echo args.cmd');
    fs.writeFileSync(shim, '@echo off\r\necho [%~1]\r\n');
    const real = createServerSpawn({ command: shim, args: [path.join(root, 'server index.ts')] });
    const result = spawnSync(real.command, real.args, { shell: real.shell, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `[${path.join(root, 'server index.ts')}]`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server startup covers cold source loading and slow packaged Windows starts', () => {
  assert.equal(serverStartupTimeoutMs({ packaged: false }), 30_000);
  assert.equal(serverStartupTimeoutMs({ packaged: true }), 30_000);
});

test('Electron waits through a temporarily unresponsive server instead of spawning a competitor', async () => {
  const probes = [
    { compatible: false, occupied: true, transient: true },
    { compatible: false, occupied: true, transient: true },
    { compatible: true, occupied: true, transient: false },
  ];
  let now = 0;
  let waits = 0;

  const result = await waitForStableServerProbe(
    async () => probes.shift(),
    {
      timeoutMs: 1_000,
      retryMs: 100,
      now: () => now,
      sleep: async (ms) => { now += ms; waits += 1; },
    },
  );

  assert.equal(result.compatible, true);
  assert.equal(waits, 2);
});

test('Electron stops waiting when the transient port holder exits', async () => {
  const probes = [
    { compatible: false, occupied: true, transient: true },
    { compatible: false, occupied: false, transient: false },
  ];
  let now = 0;

  const result = await waitForStableServerProbe(
    async () => probes.shift(),
    {
      timeoutMs: 1_000,
      retryMs: 100,
      now: () => now,
      sleep: async (ms) => { now += ms; },
    },
  );

  assert.equal(result.occupied, false, 'Electron may now start the one owned server');
});

test('Electron does not delay a responsive incompatible service', async () => {
  let probes = 0;
  let waits = 0;
  const result = await waitForStableServerProbe(
    async () => {
      probes += 1;
      return { compatible: false, occupied: true, transient: false };
    },
    {
      timeoutMs: 1_000,
      retryMs: 100,
      sleep: async () => { waits += 1; },
    },
  );

  assert.equal(result.compatible, false);
  assert.equal(probes, 1);
  assert.equal(waits, 0);
});


test('host startup diagnostics retain a bounded log tail and tolerate unavailable logs', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { readServerLogTail } = require('./main-probe.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-host-log-'));
  const file = path.join(directory, 'server.log');
  try {
    fs.writeFileSync(file, 'x'.repeat(20000) + '\nError: missing startup module\n at bootstrap:10:4');
    const tail = readServerLogTail(file);
    assert.ok(Buffer.byteLength(tail) <= 8000);
    assert.match(tail, /missing startup module/);
    assert.match(tail, /bootstrap:10:4$/);
    assert.equal(readServerLogTail(path.join(directory, 'absent')), undefined);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});


test('storage warning crosses a verified health probe without blocking source reuse or owned startup', async (t) => {
  const http = require('node:http');
  const warning = 'Preparation status is unavailable. Repair local storage and restart.';
  let currentInstance;
  let body = { ...health(), preparationStorage: {
    ok: false, code: 'PREPARATION_STORAGE_UNAVAILABLE', message: warning,
  } };
  const server = http.createServer((_req, res) => res.end(JSON.stringify({ ...body, instanceId: currentInstance })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const ready = [];
  const shared = {
    port,
    probe: (instanceId) => probeServerHealth(port, 1000, { ...identity, instanceId }),
    onReady: (result) => ready.push(result.preparationStorageWarning),
  };
  assert.equal(await startServer({ ...shared, packaged: false, spawn: () => assert.fail('must reuse') }), null);
  assert.deepEqual(ready, [warning]);
  const fixture = startupFixture();
  let spawned = false;
  assert.equal(await startServer({ ...fixture.options, ...shared,
    probe: (instanceId) => spawned ? shared.probe(instanceId) : { compatible: false, occupied: false },
    spawn: (instanceId) => { spawned = true; currentInstance = instanceId; return fixture.child; },
  }), fixture.child);
  assert.deepEqual(ready, [warning, warning]);
  assert.equal((await shared.probe(currentInstance)).instanceId, currentInstance,
    'verified identity must reach window lifecycle correlation');

  body = { ...body, appRoot: '/foreign' };
  assert.equal((await shared.probe(currentInstance)).preparationStorageWarning, undefined);
  body = { ...body, appRoot: identity.appRoot, preparationStorage: { ok: true } };
  assert.equal((await shared.probe(currentInstance)).preparationStorageWarning, undefined);
  body.preparationStorage = { ok: false, code: 'UNRECOGNIZED', message: warning };
  assert.equal((await shared.probe(currentInstance)).preparationStorageWarning, undefined);
});

test('main reads a development server\'s registration token only when it is well formed', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-dev-token-'));
  try {
    assert.equal(readDevelopmentExternalFileToken(home), null);
    fs.mkdirSync(path.join(home, '.stashbase'));
    const file = path.join(home, '.stashbase', 'dev-external-file-token');
    fs.writeFileSync(file, 'not-a-token');
    assert.equal(readDevelopmentExternalFileToken(home), null);
    const token = 'a'.repeat(64);
    fs.writeFileSync(file, `${token}\n`);
    assert.equal(readDevelopmentExternalFileToken(home), token);
  } finally {
    fs.rmSync(home, { force: true, recursive: true });
  }
});

test('development sync-native bridge writes atomically, honors isolated data root, and removes only matching token', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-dev-sync-bridge-'));
  try {
    const tokenA = 'a'.repeat(64);
    const tokenB = 'b'.repeat(64);
    assert.equal(writeDevelopmentSyncNativeBridge({ port: 0, token: tokenA, appRoot: '/app' }, { homeDir: home, env: {} }), false);
    assert.equal(writeDevelopmentSyncNativeBridge({ port: 9001, token: 'short', appRoot: '/app' }, { homeDir: home, env: {} }), false);
    assert.equal(writeDevelopmentSyncNativeBridge({ port: 9001, token: tokenA, appRoot: '' }, { homeDir: home, env: {} }), false);

    assert.equal(writeDevelopmentSyncNativeBridge({ port: 9001, token: tokenA, appRoot: '/app' }, { homeDir: home, env: {} }), true);
    const defaultFile = developmentSyncNativeBridgePath(home, {});
    assert.equal(defaultFile, path.join(home, '.stashbase', 'dev-sync-native-bridge.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(defaultFile, 'utf8')), {
      port: 9001,
      token: tokenA,
      appRoot: path.resolve('/app'),
    });

    // A stale Electron shutdown must not remove a newer launch's bridge file.
    removeDevelopmentSyncNativeBridge(tokenB, { homeDir: home, env: {} });
    assert.equal(fs.existsSync(defaultFile), true);
    removeDevelopmentSyncNativeBridge(tokenA, { homeDir: home, env: {} });
    assert.equal(fs.existsSync(defaultFile), false);

    const isolated = path.join(home, 'isolated-data');
    const env = { STASHBASE_LOCAL_DATA_ROOT: isolated };
    assert.equal(writeDevelopmentSyncNativeBridge({ port: 9002, token: tokenB, appRoot: '/app' }, { homeDir: home, env }), true);
    const isolatedFile = developmentSyncNativeBridgePath(home, env);
    assert.equal(isolatedFile, path.join(path.resolve(isolated), 'dev-sync-native-bridge.json'));
    assert.equal(fs.existsSync(isolatedFile), true);
    removeDevelopmentSyncNativeBridge(tokenB, { homeDir: home, env });
    assert.equal(fs.existsSync(isolatedFile), false);
  } finally {
    fs.rmSync(home, { force: true, recursive: true });
  }
});

test('owned startup accepts a healthy response slower than the short port probe', async (t) => {
  const http = require('node:http');
  let ownedInstance;
  let requests = 0;
  const timers = new Set();
  const server = http.createServer((_req, res) => {
    requests++;
    const timer = setTimeout(() => {
      timers.delete(timer);
      res.end(JSON.stringify(health(ownedInstance)));
    }, 450);
    timers.add(timer);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const timer of timers) clearTimeout(timer); server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const result = await startServer({
    packaged: true, port, timeoutMs: 1600,
    spawn(instanceId) { ownedInstance = instanceId; return child; },
    probe: (instanceId, timeoutMs = 300) => instanceId
      ? probeServerHealth(port, timeoutMs, { ...identity, instanceId })
      : { compatible: false, occupied: false },
  });
  assert.equal(result, child);
  assert.equal(requests, 1, 'a healthy response should not be repeatedly abandoned');
});

test('owned startup retries a slow connected health endpoint with a longer response budget', async (t) => {
  const http = require('node:http');
  let ownedInstance;
  let readyContext;
  const timers = new Set();
  const server = http.createServer((_req, res) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      res.end(JSON.stringify(health(ownedInstance)));
    }, 1200);
    timers.add(timer);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const timer of timers) clearTimeout(timer); server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const result = await startServer({
    packaged: true, port, timeoutMs: 4500,
    spawn(instanceId) { ownedInstance = instanceId; return child; },
    probe: (instanceId, timeoutMs = 300) => instanceId
      ? probeServerHealth(port, timeoutMs, { ...identity, instanceId })
      : { compatible: false, occupied: false },
    onReady: (_health, _port, context) => { readyContext = context; },
  });
  assert.equal(result, child);
  assert.equal(readyContext.probe_result, 'ready');
  assert.ok(readyContext.probe_results.response_timeout >= 1);
  assert.equal(readyContext.probe_results.ready, 1);
  assert.ok(readyContext.probe_max_timeout_ms >= 2000);
  assert.ok(readyContext.probe_first_connected_ms < readyContext.probe_first_response_ms);
});

test('startup host timings are retained only from a compatible health response', async (t) => {
  const http = require('node:http');
  const validStartup = { listen_ms: 730, first_health_ms: 1600, event_loop_delay_ms: 840 };
  let instanceId = 'expected-instance';
  let startup = { ...validStartup, detail: 'PRIVATE_DATA' };
  const server = http.createServer((_req, res) => {
    res.end(JSON.stringify({ ...health(instanceId), startup }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const probe = () => probeServerHealth(port, 1000, { ...identity, instanceId: 'expected-instance' });
  const valid = await probe();
  assert.equal(valid.compatible, true);
  assert.deepEqual(valid.startupHost, validStartup);
  startup = { listen_ms: 730, first_health_ms: -1, event_loop_delay_ms: 'PRIVATE_DATA' };
  const invalidTimings = await probe();
  assert.equal(invalidTimings.compatible, true);
  assert.deepEqual(invalidTimings.startupHost, { listen_ms: 730 });
  instanceId = 'old-instance';
  const foreign = await probe();
  assert.equal(foreign.compatible, false);
  assert.equal(foreign.startupHost, undefined);
});

test('a connected but stalled owned server receives bounded longer probes and still times out', async () => {
  const fixture = startupFixture();
  fixture.options.timeoutMs = 30_000;
  const budgets = [];
  fixture.options.probe = async (instanceId, timeoutMs) => {
    if (!instanceId) return { compatible: false, occupied: false };
    budgets.push(timeoutMs);
    await fixture.options.sleep(timeoutMs);
    return { compatible: false, occupied: true, probe_result: 'response_timeout' };
  };
  await assert.rejects(startServer(fixture.options), error => {
    assert.equal(error.startupContext.probe_results.response_timeout, budgets.length);
    assert.equal(error.startupContext.probe_max_timeout_ms, 5000);
    assert.equal(error.startupContext.probe_timeout_ms, budgets.at(-1));
    assert.equal(error.startupContext.elapsed_ms, 30_000);
    return true;
  });
  assert.deepEqual(budgets.slice(0, 4), [1000, 2000, 4000, 5000]);
  assert.ok(budgets.every(budget => budget <= 5000));
  assert.equal(fixture.elapsed(), 30_000);
});

test('a child exiting during a longer health probe cancels the request immediately', async t => {
  const http = require('node:http');
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  let requests = 0;
  const server = http.createServer(() => {
    if (++requests === 2) {
      child.exitCode = 1;
      child.emit('exit', 1, null);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  await assert.rejects(startServer({
    packaged: true, port, timeoutMs: 5000,
    spawn: () => child,
    probe: (instanceId, timeoutMs, _targetPort, signal) => instanceId
      ? probeServerHealth(port, timeoutMs, { ...identity, instanceId }, signal)
      : { compatible: false, occupied: false },
  }), error => {
    assert.match(error.message, /exited with code 1/);
    assert.equal(error.startupContext.probe_result, 'cancelled');
    assert.equal(error.startupContext.probe_timeout_ms, 2000);
    return true;
  });
  assert.equal(requests, 2);
  assert.equal(child.listenerCount('exit'), 0);
});


test('owned readiness clamps a stalled probe to the remaining startup budget', async () => {
  const fixture = startupFixture();
  const budgets = [];
  fixture.options.probe = async (instanceId, timeoutMs) => {
    if (!instanceId) return { compatible: false, occupied: false };
    budgets.push(timeoutMs);
    await fixture.options.sleep(timeoutMs);
    return { compatible: false, occupied: true, probe_result: 'response_timeout' };
  };
  await assert.rejects(startServer(fixture.options), /did not come up/);
  assert.deepEqual(budgets, [500]);
  assert.equal(fixture.elapsed(), 500);
});

test('a foreign local service on the default port falls back to an available loopback port', async (t) => {
  const http = require('node:http');
  const foreign = http.createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not stashbase');
  });
  await new Promise((resolve) => foreign.listen(0, '127.0.0.1', resolve));
  t.after(() => { foreign.closeAllConnections(); foreign.close(); });
  const preferredPort = foreign.address().port;

  let ownedServer;
  let ownedPort;
  let ownedInstance;
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const selected = [];
  const stages = [];
  t.after(() => { ownedServer?.closeAllConnections(); ownedServer?.close(); });

  const result = await startServer({
    packaged: true,
    port: preferredPort,
    timeoutMs: 2_000,
    reserveFallbackPort: reserveAvailablePort,
    onPortSelected: (port, fallbackUsed) => selected.push({ port, fallbackUsed }),
    onStage: (stage, context) => stages.push({ stage, context }),
    probe: (instanceId, timeoutMs = 300, targetPort = preferredPort) => (
      probeServerHealth(targetPort, timeoutMs, { ...identity, instanceId })
    ),
    spawn: (instanceId, targetPort) => {
      ownedInstance = instanceId;
      ownedPort = targetPort;
      ownedServer = http.createServer((_req, res) => {
        res.end(JSON.stringify(health(ownedInstance)));
      });
      ownedServer.listen(targetPort, '127.0.0.1');
      return child;
    },
  });

  assert.equal(result, child);
  assert.notEqual(ownedPort, preferredPort);
  assert.deepEqual(selected, [{ port: ownedPort, fallbackUsed: true }]);
  const spawnStage = stages.find((entry) => entry.stage === 'spawn');
  assert.equal(spawnStage.context.reason, 'port_fallback');
});

test('a child bind failure (unresponsive foreign service or Windows excluded port) falls back to a free port', async () => {
  let now = 0;
  const portsTried = [];
  const children = [];
  const fallbackPorts = [49152, 49153];
  const result = await startServer({
    packaged: true,
    port: 8090,
    timeoutMs: 500,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    reserveFallbackPort: async () => fallbackPorts.shift(),
    probe: async (instanceId, _timeoutMs, targetPort) => {
      if (instanceId === undefined) return { compatible: false, occupied: false, stashbase: false };
      if (targetPort === 8090) {
        children[0].exitCode = SERVER_PORT_BIND_EXIT_CODE;
        return { compatible: false, occupied: false };
      }
      return { compatible: true, occupied: true, stashbase: true, instanceId };
    },
    spawn: (_instanceId, targetPort) => {
      portsTried.push(targetPort);
      const proc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
      children.push(proc);
      return proc;
    },
  });

  assert.equal(result, children[1]);
  assert.deepEqual(portsTried, [8090, 49152]);
  assert.equal(children[0].listenerCount('error'), 0);
  assert.equal(children[1].listenerCount('error'), 0);
});

test('another StashBase build on the default port waits for handoff and never spawns a competing fallback instance', async () => {
  const fixture = startupFixture({
    existing: { compatible: false, occupied: true, transient: false, stashbase: true, probe_mismatch: 'appRoot' },
  });
  let fallbackCalled = false;
  await assert.rejects(
    startServer({
      ...fixture.options,
      handoffTimeoutMs: 300,
      reserveFallbackPort: async () => { fallbackCalled = true; return 49999; },
    }),
    /previous StashBase instance/,
  );
  assert.equal(fallbackCalled, false);
  assert.equal(fixture.spawnedId(), undefined);

  // If the prior build finishes shutting down during handoff, packaged startup takes the default port.
  let probes = 0;
  const handoff = startupFixture();
  handoff.options.probe = async (instanceId) => {
    if (instanceId === undefined) {
      probes += 1;
      return probes < 3
        ? { compatible: false, occupied: true, transient: false, stashbase: true, probe_mismatch: 'appRoot' }
        : { compatible: false, occupied: false };
    }
    return { compatible: true, occupied: true, stashbase: true, instanceId };
  };
  assert.equal(
    await startServer({
      ...handoff.options,
      handoffTimeoutMs: 600,
      reserveFallbackPort: async () => { assert.fail('must take released default port'); },
    }),
    handoff.child,
  );
  assert.equal(probes, 3);
});

test('bind failure does not fall back if a live StashBase instance now holds the preferred port', async () => {
  let now = 0;
  let spawned = 0;
  let fallbackCalled = false;
  let child;
  await assert.rejects(
    startServer({
      packaged: true,
      port: 8090,
      timeoutMs: 500,
      now: () => now,
      sleep: async (ms) => { now += ms; },
      reserveFallbackPort: async () => { fallbackCalled = true; return 49152; },
      probe: async (instanceId) => {
        if (instanceId === undefined) {
          return spawned === 0
            ? { compatible: false, occupied: false }
            : { compatible: true, occupied: true, stashbase: true };
        }
        child.exitCode = SERVER_PORT_BIND_EXIT_CODE;
        return { compatible: false, occupied: false };
      },
      spawn: () => {
        spawned += 1;
        child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
        return child;
      },
    }),
    /previous StashBase instance/,
  );
  assert.equal(spawned, 1);
  assert.equal(fallbackCalled, false);
});
