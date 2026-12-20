import './__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createNativeDiagnostics } from './native-diagnostics.ts';
import { createTelemetry } from './telemetry.ts';
import { randomUUID } from 'node:crypto';
import type { AppConfigFile } from './app-config.ts';
import { usageState } from './telemetry-state.ts';

test('one application process exit incident produces one severe alert after the native spool is drained', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-native-exit-group-'));
  let now = Date.now();
  const startedAt = now;
  let config: AppConfigFile = {};
  const read = () => structuredClone(config);
  const nativeOptions = { directory, available: true, distribution: 'packaged' as const, version: '2.22.5', now: () => now, read };
  const producer = createNativeDiagnostics(nativeOptions);
  // The host reader can belong to the next launch after all processes die.
  const host = createNativeDiagnostics({ ...nativeOptions, version: '2.22.14' });
  const sent: any[] = [];
  const service = createTelemetry({ ...nativeOptions, native: host, version: '2.22.14', os: process.platform,
    projectToken: 'fixture', host: 'https://example.invalid', write: value => { config = structuredClone(value); },
    fetch: async (_url, init) => { sent.push(...JSON.parse(String(init?.body)).batch); return new Response(null, { status: 200 }); } });
  const context = { app_session_id: randomUUID(), host_instance_id: randomUUID(), stage: 'exit' };
  const windowId = randomUUID();
  try {
    producer.record({ message: 'Renderer exited: killed', exitCode: 1 }, 'window-lifecycle',
      { ...context, process: 'renderer', reason: 'killed', window_id: windowId, pid: 10, web_contents_id: 1 });
    const first = JSON.parse(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'utf8'));
    // A drain can race the remaining exit notifications. Do not send the first
    // severe error before the correlation window has closed.
    t.mock.timers.tick(5000);
    await service.flush();
    assert.equal(sent.filter(row => row.event === 'application_error').length, 0);
    // A host can allocate the initial analytics identity between the first
    // and later observations of the same anonymous application session.
    const installationId = randomUUID();
    config = { telemetry: { enabled: true, installationId, anonymousId: randomUUID(), firstSeenAt: new Date(now).toISOString() } };
    now += 10;
    producer.record({ message: 'Host process exited unexpectedly', exitCode: 1, stderr: 'host tail token=private-token' },
      'host-lifecycle', { ...context, process: 'host', reason: 'unexpected_exit', pid: 11 });
    now += 21;
    producer.record({ message: 'Window closed' }, 'window-lifecycle',
      { ...context, process: 'renderer', reason: 'window_closed', stage: 'closed', window_id: windowId }, 'info');
    now += 35;
    producer.record({ message: 'Child process exited: killed', exitCode: 1 }, 'native', { ...context, process: 'network-service', reason: 'killed' });
    now += 8;
    producer.record({ message: 'Child process exited: killed', exitCode: 1 }, 'native', { ...context, process: 'GPU', reason: 'killed' });
    now = startedAt + 2500;
    t.mock.timers.tick(5000);
    await service.flush();

    const errors = sent.filter(row => row.event === 'application_error');
    assert.equal(errors.length, 1);
    const [incident] = errors;
    assert.equal(incident.uuid, first.uuid);
    assert.equal(incident.timestamp, first.timestamp);
    assert.equal(incident.properties.app_version, '2.22.5');
    assert.equal(incident.properties.installation_id, installationId);
    assert.equal(incident.properties.occurrences, 1);
    assert.equal(incident.properties.operation, 'host-lifecycle');
    assert.equal(incident.properties.diagnostic.code, 'NATIVE_PROCESS_EXIT_GROUP');
    assert.match(incident.properties.diagnostic.stderr, /host tail/);
    assert.doesNotMatch(JSON.stringify(incident), /private-token/);
    assert.equal(incident.properties.context.app_session_id, context.app_session_id);
    assert.deepEqual(incident.properties.context.process_exits.map((exit: any) => [exit.process, exit.reason, exit.exit_code, exit.offset_ms]), [
      ['renderer', 'killed', 1, 0],
      ['host', 'unexpected_exit', 1, 10],
      ['network-service', 'killed', 1, 66],
      ['GPU', 'killed', 1, 74],
    ]);
    assert.equal(incident.properties.context.process_exits[0].window_id, windowId);
    assert.equal(incident.properties.context.process_exits[0].pid, 10);
    assert.equal(incident.properties.context.process_exits[0].web_contents_id, 1);
    assert.equal(sent.filter(row => row.event === 'native_lifecycle').length, 1);
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally { service.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('native exit grouping isolates application sessions, host generations, accounts and fixed time windows', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-native-exit-boundaries-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const startedAt = Date.now();
  let now = startedAt;
  let config: AppConfigFile = {};
  const account = (userId: string) => {
    config = { account: { session: { userId } }, telemetry: { enabled: true, userId,
      installationId, anonymousId: randomUUID(), firstSeenAt: new Date(startedAt).toISOString() } } as AppConfigFile;
  };
  const installationId = randomUUID();
  const native = createNativeDiagnostics({ directory, available: true, distribution: 'source', version: 'test', now: () => now, read: () => config });
  const a = randomUUID(), b = randomUUID(), hostA = randomUUID(), hostB = randomUUID();
  const exit = (offset: number, appSessionId: string, hostId: string | undefined, process: string) => {
    now = startedAt + offset;
    native.record({ message: `${process} exited`, exitCode: 1 }, 'native',
      { app_session_id: appSessionId, host_instance_id: hostId, stage: 'exit', process, reason: 'killed' });
  };
  account('first-user');
  exit(0, a, hostA, 'GPU');
  exit(50, a, undefined, 'network-service'); // Host identity might be missing during exit.
  exit(100, a, hostB, 'other-host');
  exit(150, b, hostA, 'other-session');
  exit(1900, a, hostA, 'Utility');
  exit(2050, a, hostA, 'later-exit'); // Within two seconds of Utility, outside the first fixed window.
  account('second-user');
  exit(2100, a, hostA, 'other-account');
  now = startedAt + 5000;
  const records: import('./native-diagnostics.ts').NativeDiagnostic[] = [];
  native.drain(record => { records.push(record); return true; });
  assert.equal(records.length, 5);
  const [group, ...independent] = records;
  assert.equal(group!.identity?.userId, 'first-user');
  assert.deepEqual(group!.context.process_exits?.map(exit => exit.process), ['GPU', 'network-service', 'Utility']);
  assert.deepEqual(independent.map(record => record.context.process), ['other-host', 'other-session', 'later-exit', 'other-account']);
  assert.ok(independent.every(record => !record.context.process_exits));
  assert.equal(independent.at(-1)?.identity?.userId, 'second-user');
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('native exit groups retain the first UUID and original files on refused admission and interrupted cleanup', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-native-exit-retry-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = Date.now();
  const context = { app_session_id: randomUUID(), stage: 'exit', reason: 'killed' };
  const options = { directory, available: true, distribution: 'source' as const, version: 'test', now: () => now, read: () => ({}) };
  const producer = createNativeDiagnostics(options);
  for (const process of ['renderer', 'network-service', 'GPU']) {
    producer.record({ message: `${process} exited: killed`, exitCode: 1 }, 'native', { ...context, process });
    now += 10;
  }
  now += 2500;
  const reader = createNativeDiagnostics(options);
  let firstAttempt: import('./native-diagnostics.ts').NativeDiagnostic | undefined;
  reader.drain(record => { firstAttempt = record; return false; });
  assert.equal(firstAttempt?.context.process_exits?.length, 3);
  assert.equal(fs.readdirSync(directory).length, 3);
  const leaderFile = `${firstAttempt!.uuid}.json`;
  const rm = fs.rmSync;
  let removed = 0;
  const cleanup = t.mock.method(fs, 'rmSync', (...args: Parameters<typeof rm>) => {
    if (++removed === 2) throw new Error('interrupted cleanup');
    return rm(...args);
  });
  try {
    reader.drain(record => { assert.deepEqual(record, firstAttempt); return true; });
    assert.ok(fs.existsSync(path.join(directory, leaderFile)));
    assert.equal(fs.readdirSync(directory).length, 2);
  } finally { cleanup.mock.restore(); }
  const accepted: string[] = [];
  createNativeDiagnostics(options).drain(record => { accepted.push(record.uuid); return true; });
  assert.deepEqual(accepted, [firstAttempt!.uuid]);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('native failures survive host restart with original time/version/distribution, then opt-out erases them', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-native-diagnostics-'));
  let config: AppConfigFile = {};
  let now = Date.now();
  const read = () => structuredClone(config);
  const write = (value: AppConfigFile) => { config = structuredClone(value); };
  const native = createNativeDiagnostics({ directory, available: true, distribution: 'source', version: '2.15.10', now: () => now, read });
  try {
    native.record(Object.assign(new Error('Update download failed: checksum mismatch token=secret-value'), { code: 'ERR_SHA512' }), 'app-update', { stage: 'downloading', target_version: '2.15.11' });
    const files = fs.readdirSync(directory);
    assert.equal(files.length, 1);
    const pending = JSON.parse(fs.readFileSync(path.join(directory, files[0]), 'utf8'));
    assert.ok(!JSON.stringify(pending).includes('secret-value'));
    const sent: any[] = [];
    now += 60_000;
    const service = createTelemetry({ available: true, distribution: 'packaged', version: '2.15.11', os: 'darwin', projectToken: 'fixture', host: 'https://example.invalid',
      read, write, now: () => now, native, fetch: async (_url, init) => { sent.push(...JSON.parse(String(init?.body)).batch); return new Response(null, { status: 200 }); } });
    t.mock.timers.tick(5000);
    await service.flush();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].uuid, pending.uuid);
    assert.equal(sent[0].timestamp, pending.timestamp);
    assert.equal(sent[0].properties.app_version, '2.15.10');
    assert.equal(sent[0].properties.app_distribution, 'source');
    assert.equal(sent[0].properties.diagnostic.code, 'ERR_SHA512');
    assert.deepEqual(sent[0].properties.context, { stage: 'downloading', target_version: '2.15.11' });
    assert.deepEqual(fs.readdirSync(directory), []);
    native.record(new Error('Host crashed'), 'native');
    service.update({ enabled: false });
    native.record(new Error('Disabled'), 'native');
    assert.deepEqual(fs.readdirSync(directory), []);
    service.close();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('clock skew diagnostics retain measured offset and service time even when the user corrects the clock', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  for (const { seconds, correctBeforeDrain } of [
    { seconds: 10800, correctBeforeDrain: true },
    { seconds: 10800, correctBeforeDrain: false },
    { seconds: -10800, correctBeforeDrain: false },
  ]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-clock-diagnostics-'));
    const serviceTime = Date.now();
    let now = serviceTime + seconds * 1000;
    let config: AppConfigFile = {};
    const read = () => structuredClone(config);
    const write = (value: AppConfigFile) => { config = structuredClone(value); };
    const native = createNativeDiagnostics({ directory, available: true, distribution: 'packaged', version: 'test', now: () => now, read });
    native.record({ message: 'System clock differs from the authentication service time.', code: 'AUTH_CLOCK_SKEW' }, 'account-clock-skew', {
      reason: seconds > 0 ? 'clock_ahead' : 'clock_behind', clock_skew_seconds: seconds, occurred_at: new Date(serviceTime).toISOString(),
    }, 'warning');
    if (correctBeforeDrain) now = serviceTime + 5000;
    const sent: any[] = [];
    let release!: () => void;
    const delivery = new Promise<void>((resolve) => { release = resolve; });
    const service = createTelemetry({ available: true, distribution: 'packaged', version: 'test', os: 'win32',
      projectToken: 'fixture', host: 'https://example.invalid', native, now: () => now, read, write,
      fetch: async (_url, init) => { await delivery; sent.push(...JSON.parse(String(init?.body)).batch); return new Response(null, { status: 200 }); } });
    try {
      t.mock.timers.tick(5000);
      now = serviceTime + 10_000;
      assert.ok(usageState(config, now).queue?.some(entry => entry.event.event === 'application_warning'),
        'correcting the clock must not discard the warning from the spool or delivery queue');
      release();
      await service.flush();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].event, 'application_warning');
      assert.equal(sent[0].timestamp, new Date(serviceTime).toISOString());
      assert.equal(sent[0].properties.operation, 'account-clock-skew');
      assert.equal(sent[0].properties.diagnostic.code, 'AUTH_CLOCK_SKEW');
      assert.equal(sent[0].properties.context.clock_skew_seconds, seconds);
      assert.equal(sent[0].properties.context.reason, seconds > 0 ? 'clock_ahead' : 'clock_behind');
      assert.deepEqual(fs.readdirSync(directory), []);
    } finally { release(); service.close(); fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test('native suppression creates no files and an unowned startup failure cannot move to a later account', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-native-suppression-'));
  let config: AppConfigFile = {};
  try {
    createNativeDiagnostics({ directory, available: false, distribution: 'source', version: 'test', read: () => config }).record(new Error('suppressed'), 'startup');
    assert.deepEqual(fs.readdirSync(directory), []);
    const native = createNativeDiagnostics({ directory, available: true, distribution: 'source', version: 'test', read: () => config });
    native.record(new Error('before sign-in'), 'startup');
    config = { account: { session: { userId: 'later-user' } } } as AppConfigFile;
    native.drain(() => { assert.fail('must not attribute a first-launch failure to a different account'); });
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('native update warnings aggregate hourly across checks, preserve occurrence metadata and flush on shutdown', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-update-warnings-'));
  let now = Date.now();
  let config: AppConfigFile = { telemetry: { enabled: true, installationId: randomUUID(), anonymousId: randomUUID(), firstSeenAt: new Date(now).toISOString() } };
  const read = () => structuredClone(config);
  const write = (value: AppConfigFile) => { config = structuredClone(value); };
  const sent: any[] = [];
  const native = createNativeDiagnostics({ directory, available: true, distribution: 'packaged', version: '2.16.3', now: () => now, read });
  const options = { available: true, distribution: 'source' as const, version: '2.16.4', os: process.platform, projectToken: 'fixture', host: 'https://example.invalid',
    read, write, now: () => now, native, fetch: async (_url: unknown, init?: RequestInit) => { sent.push(...JSON.parse(String(init?.body)).batch); return new Response(null, { status: 200 }); } };
  const service = createTelemetry(options);
  const failure = new Error('net::ERR_INTERNET_DISCONNECTED');
  const record = () => native.record(failure, 'app-update', { stage: 'checking' }, 'warning');
  const drain = async () => { t.mock.timers.tick(5000); await service.flush(); };
  try {
    record();
    await drain();
    assert.deepEqual(sent.map((event) => [event.event, event.properties.occurrences]), [['application_warning', 1]]);
    now += 15 * 60_000;
    record();
    const repeated = JSON.parse(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'utf8'));
    await drain();
    now += 15 * 60_000;
    record();
    await drain();
    assert.equal(sent.length, 1);
    now += 30 * 60_000;
    t.mock.timers.tick(60_000);
    await service.flush();
    assert.equal(sent[1].event, 'application_warning');
    assert.equal(sent[1].properties.occurrences, 2);
    assert.equal(sent[1].uuid, repeated.uuid);
    assert.equal(sent[1].timestamp, repeated.timestamp);
    assert.equal(sent[1].properties.app_version, '2.16.3');
    assert.equal(sent[1].properties.app_distribution, 'packaged');
    record();
    await drain();
    now += 15 * 60_000;
    record(); // Close must drain this last native occurrence before releasing counts.
    service.close();
    assert.equal(config.telemetry?.queue?.length, 1);
    assert.equal((config.telemetry?.queue?.[0].event as any).occurrences, 1);
    assert.deepEqual(fs.readdirSync(directory), []);
    const restarted = createTelemetry(options);
    await restarted.flush();
    assert.equal(sent.reduce((total, event) => total + event.properties.occurrences, 0), 5);
    restarted.close();
  } finally { service.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('offline native warnings retain account boundaries and opt-out erases counted repeats', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-update-identity-'));
  let now = Date.now();
  let config: AppConfigFile = { account: { session: { userId: 'first-user' } }, telemetry: { enabled: true, installationId: randomUUID(), anonymousId: randomUUID(), firstSeenAt: new Date(now).toISOString(), userId: 'first-user' } } as AppConfigFile;
  const read = () => structuredClone(config);
  const write = (value: AppConfigFile) => { config = structuredClone(value); };
  const native = createNativeDiagnostics({ directory, available: true, distribution: 'source', version: 'test', now: () => now, read });
  const failure = new Error('net::ERR_NETWORK_CHANGED');
  const record = () => native.record(failure, 'app-update', { stage: 'checking' }, 'warning');
  // Deliberately reverse the spool order: filename ordering must not define windows.
  now += 15 * 60_000; record(); now -= 15 * 60_000; record(); now += 15 * 60_000;
  const sent: any[] = [];
  const service = createTelemetry({ available: true, distribution: 'source', version: 'test', os: 'win32', projectToken: 'fixture', host: 'https://example.invalid',
    read, write, now: () => now, native, fetch: async (_url, init) => { sent.push(...JSON.parse(String(init?.body)).batch); return new Response(null, { status: 200 }); } });
  try {
    t.mock.timers.tick(5000); await service.flush();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].properties.user_id, 'first-user');
    config.account!.session!.userId = 'second-user';
    service.identityChanged();
    record();
    t.mock.timers.tick(5000); await service.flush();
    const warnings = sent.filter((event) => event.event === 'application_warning');
    assert.deepEqual(warnings.map((event) => event.properties.user_id), ['first-user', 'second-user']);
    service.update({ enabled: false });
    record();
    service.close();
    assert.deepEqual(fs.readdirSync(directory), []);
    assert.equal(config.telemetry?.queue, undefined);
  } finally { service.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('socket loss joins native lifecycle observations without classifying normal closure as an error', async (t) => {
  const { EventEmitter } = await import('node:events');
  const { telemetry } = await import('./telemetry.ts');
  const { attachAgentDiagnostics } = await import('./error-reporting.ts');
  const { rendererTelemetryEventSchema } = await import('../shared/protocols/http/telemetry.ts');
  t.mock.timers.enable({ apis: ['setInterval'] });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-lifecycle-'));
  let config: AppConfigFile = {};
  const sent: any[] = [];
  const read = () => structuredClone(config);
  const native = createNativeDiagnostics({ directory, available: true, distribution: 'source', version: 'test', read });
  const service = createTelemetry({ available: true, distribution: 'source', version: 'test', os: process.platform,
    projectToken: 'fixture', host: 'https://example.invalid', read, write: value => { config = structuredClone(value); }, native,
    fetch: async (_url, init) => { sent.push(...JSON.parse(String(init?.body)).batch); return new Response(null, { status: 200 }); } });
  const windowId = randomUUID(), hostId = randomUUID(), connectionId = randomUUID();
  const previous = process.env.STASHBASE_SERVER_INSTANCE_ID;
  process.env.STASHBASE_SERVER_INSTANCE_ID = hostId;
  t.mock.method(telemetry, 'scoped', () => service.scoped());
  try {
    const connection = new EventEmitter();
    attachAgentDiagnostics(connection as any, 'stashbase', connectionId, windowId);
    connection.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET', errno: -54 }));
    connection.emit('close', 1006);
    native.record({ message: 'Window closed' }, 'window-lifecycle', { window_id: windowId, host_instance_id: hostId, stage: 'closed' }, 'info');
    native.record({ message: 'Renderer exited: oom', exitCode: -1 }, 'window-lifecycle', { window_id: windowId, host_instance_id: hostId, stage: 'exit' });
    native.record(new Error('The operation was aborted due to timeout'), 'scheduled-task', { action: 'list' });
    t.mock.timers.tick(5000);
    await service.flush();
    const closed = sent.find(row => row.event === 'agent_connection_closed').properties;
    assert.equal(closed.context.window_id, windowId);
    assert.equal(closed.context.host_instance_id, hostId);
    assert.equal(closed.context.connection_id, connectionId);
    assert.equal(closed.context.socket_error_code, 'ECONNRESET');
    assert.equal(closed.context.socket_error_errno, -54);
    const observation = sent.find(row => row.event === 'native_lifecycle').properties;
    assert.equal(observation.context.window_id, windowId);
    assert.equal(observation.context.host_instance_id, hostId);
    // Native operation names reach analytics instead of collapsing to `other`.
    assert.equal(observation.operation, 'window-lifecycle');
    assert.deepEqual(sent.filter(row => row.event === 'application_error').map(row => row.properties.operation).sort(),
      ['scheduled-task', 'window-lifecycle']);
    assert.equal(rendererTelemetryEventSchema.safeParse({ event: 'native_lifecycle', operation: 'window-lifecycle', diagnostic: { message: 'spoof' }, context: {} }).success, false);
    service.update({ enabled: false });
    native.record({ message: 'disabled' }, 'window-lifecycle', {}, 'info');
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    if (previous === undefined) delete process.env.STASHBASE_SERVER_INSTANCE_ID;
    else process.env.STASHBASE_SERVER_INSTANCE_ID = previous;
    service.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
