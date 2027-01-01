import './isolated-home.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { WebSocket } from 'ws';
import { codexAccessOptions } from '../codex-approval.ts';
import { isStashbaseWorkspaceEdit, isWorkspaceFileChange } from '../agent-file-permissions.ts';
import { permanentlyDeleteCodexThread } from '../codex-history.ts';
import { CodexRpcPeer } from '../codex-rpc-transport.ts';
import { runtimeDescriptorFor } from '../agent-registry.ts';
import { BUILT_IN_AGENT_ADAPTERS } from '../agent-adapters.ts';
import { CodexSession } from '../codex-session-runtime.ts';
import { composeAgentRuntimeInstructions } from '../agent-runtime-instructions.ts';
import { clearCurrentFolder, runWithWindowId, openProjectFolder } from '../folder.ts';
import { attachAgentDiagnostics } from '../error-reporting.ts';
import { ownAgentProcess } from '../agent-process.ts';
import { errorDiagnostic, telemetryEventSchema, type TelemetryEvent } from '../../shared/protocols/http/telemetry.ts';
import { DIRECTORY_LINK } from './filesystem-links.ts';

class FakeCodexProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

class FakeWebSocket extends EventEmitter {
  readyState = 1;
  sent: string[] = [];

  send(value: string): void {
    this.sent.push(value);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }
}

test('Codex sends a structured scope-retirement exit before closing', () => {
  const ws = new FakeWebSocket();
  const session = new CodexSession(ws as unknown as WebSocket, 'scope-retirement-window');

  session.dispose({ kind: 'scope-removed', folder: '/workspace' });

  assert.deepEqual(ws.sent.map((value) => JSON.parse(value)), [
    { t: 'exit', reason: 'scope-removed', folder: '/workspace' },
  ]);
  assert.equal(ws.readyState, 3);
});

function catalogProcess(
  models: Array<Record<string, unknown>> = [{ id: 'native-model', displayName: 'Native model' }],
  options: {
    pages?: Array<Record<string, unknown>[]>;
    skills?: Array<Record<string, unknown>>;
    skillsListError?: string;
    initializeError?: string;
    threadModel?: string;
    threadEffort?: string;
    threadSandbox?: Record<string, unknown>;
    selectedTurnError?: string;
    interruptError?: string;
    turnIds?: string[];
    /** Answers `model/list` only once this settles, so a test can act while
     *  the catalog is still being read. */
    catalogGate?: Promise<void>;
    skillsGate?: Promise<void>;
  } = {},
): { proc: FakeCodexProcess; requests: Array<{ method: string; params: Record<string, unknown> }>; responses: Array<{ id: number; result: unknown }> } {
  const proc = new FakeCodexProcess();
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const responses: Array<{ id: number; result: unknown }> = [];
  let page = 0;
  let rejected = false;
  let turn = 0;
  proc.stdin.on('data', (chunk: Buffer) => {
    const request = JSON.parse(String(chunk)) as { id: number; method: string; params: Record<string, unknown> };
    if (!request.method) { responses.push(JSON.parse(String(chunk))); return; }
    requests.push({ method: request.method, params: request.params });
    const catalog = options.pages ?? [models];
    const result = request.method === 'model/list' ? { data: catalog[page] ?? [], ...(page++ < catalog.length - 1 ? { nextCursor: `page-${page}` } : {}) }
      : request.method === 'skills/list' ? { data: [{ cwd: Array.isArray(request.params.cwds) ? request.params.cwds[0] : undefined, skills: options.skills ?? [] }] }
      : request.method === 'thread/start' ? { thread: { id: 'thread-1' }, model: options.threadModel ?? 'runtime-default', sandbox: options.threadSandbox }
      : request.method === 'thread/resume' ? { thread: { id: 'thread-1' }, model: 'resumed-model', reasoningEffort: options.threadEffort }
        : request.method === 'turn/start' ? { turn: { id: options.turnIds?.[turn++] ?? 'turn-1' } } : {};
    if (request.method === 'initialize' && options.initializeError) {
      proc.stdout.write(`${JSON.stringify({ id: request.id, error: { code: -32000, message: options.initializeError } })}\n`);
    } else if (request.method === 'skills/list' && options.skillsListError) {
      proc.stdout.write(`${JSON.stringify({ id: request.id, error: { code: -32000, message: options.skillsListError } })}\n`);
    } else if (request.method === 'turn/start' && options.selectedTurnError && request.params.model && !rejected) {
      rejected = true;
      proc.stdout.write(`${JSON.stringify({ id: request.id, error: { code: -32000, message: options.selectedTurnError } })}\n`);
    } else if (request.method === 'turn/interrupt' && options.interruptError) {
      proc.stdout.write(`${JSON.stringify({ id: request.id, error: { code: -32000, message: options.interruptError } })}\n`);
    } else if (request.method === 'model/list' && options.catalogGate) {
      void options.catalogGate.then(() => proc.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`));
    } else if (request.method === 'skills/list' && options.skillsGate) {
      void options.skillsGate.then(() => proc.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`));
    } else {
      proc.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
    }
  });
  return { proc, requests, responses };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test('Codex reconnect waits for the previous thread writer to finish retiring', { skip: process.platform === 'win32', timeout: 10_000 }, async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-writer-'));
  const lock = path.join(folder, 'writer-test.lock');
  const release = path.join(folder, 'release');
  const stopping = path.join(folder, 'stopping');
  const nativeSource = `
    const fs = require('node:fs');
    const readline = require('node:readline');
    let ownedFile;
    process.on('SIGTERM', () => {
      fs.writeFileSync(${JSON.stringify(stopping)}, 'stopping');
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(release)})) return;
        clearInterval(timer);
        if (ownedFile) fs.rmSync(ownedFile, { force: true });
        process.exit(0);
      }, 5);
    });
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      if (request.id == null) return;
      let result = {};
      if (request.method === 'model/list' || request.method === 'skills/list') result = { data: [] };
      if (request.method === 'thread/resume') {
        const lock = require('node:path').join(${JSON.stringify(folder)}, request.params.threadId + '.lock');
        if (fs.existsSync(lock)) {
          process.stdout.write(JSON.stringify({ id: request.id, error: { code: -32600, message: 'thread writer-test already has an active writer' } }) + '\\n');
          return;
        }
        fs.writeFileSync(lock, 'owned');
        ownedFile = lock;
        result = { thread: { id: request.params.threadId } };
      }
      process.stdout.write(JSON.stringify({ id: request.id, result }) + '\\n');
    });
  `;
  await runWithWindowId('writer-window', () => openProjectFolder(folder));
  const children: ChildProcessWithoutNullStreams[] = [];
  const sessions: CodexSession[] = [];
  const createSession = (threadId = 'writer-test') => {
    const ws = new FakeWebSocket();
    const session = new CodexSession(ws as unknown as WebSocket, 'writer-window', undefined, threadId, undefined, undefined, folder, undefined,
      () => {
        const child = ownAgentProcess(spawn(process.execPath, ['-e', nativeSource], { detached: true, stdio: 'pipe' }), { runtime: 'codex', purpose: 'chat' });
        children.push(child);
        return child;
      });
    sessions.push(session);
    session.begin();
    return { session, ws };
  };
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 3000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(predicate(), 'native fixture did not reach the expected state');
  };
  t.after(async () => {
    fs.writeFileSync(release, 'release');
    for (const session of sessions) session.dispose();
    await Promise.all(children.map(child => child.exitCode != null ? undefined : new Promise(resolve => child.once('close', resolve))));
    runWithWindowId('writer-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const first = createSession();
  await waitFor(() => first.ws.sent.some(value => JSON.parse(value).t === 'ready'));
  const duplicate = createSession();
  await waitFor(() => duplicate.ws.sent.some(value => JSON.parse(value).t === 'exit'));
  assert.match(duplicate.ws.sent.join('\n'), /already open in another StashBase chat/);
  assert.ok(fs.existsSync(lock), 'an active writer must not be stopped or stolen');
  const unrelated = createSession('unrelated-thread');
  await waitFor(() => unrelated.ws.sent.some(value => JSON.parse(value).t === 'ready'));
  fs.rmSync(stopping, { force: true });
  first.ws.close();
  await waitFor(() => fs.existsSync(stopping));
  const replacement = createSession();
  await waitFor(() => replacement.ws.sent.some(value => JSON.parse(value).t === 'skills'));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(replacement.ws.sent.some(value => ['ready', 'exit'].includes(JSON.parse(value).t)), false,
    `replacement must wait instead of colliding with the retiring writer: ${replacement.ws.sent.join('\n')}`);
  fs.writeFileSync(release, 'release');
  await waitFor(() => replacement.ws.sent.some(value => JSON.parse(value).t === 'ready'));
  assert.equal(replacement.ws.sent.some(value => JSON.parse(value).t === 'exit'), false);
});

test('closing Codex during startup discovery stops work without a late skills failure', async (t) => {
  for (const method of ['model/list', 'skills/list']) await t.test(method, async (t) => {
    const { telemetry } = await import('../telemetry.ts');
    const captured: unknown[] = [];
    t.mock.method(telemetry, 'scoped', () => (event: unknown) => captured.push(event));
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-close-'));
    await runWithWindowId('catalog-close-window', () => openProjectFolder(folder));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const native = catalogProcess([], method === 'model/list' ? { catalogGate: gate } : { skillsGate: gate });
    const ws = new FakeWebSocket();
    const session = new CodexSession(ws as unknown as WebSocket, 'catalog-close-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
    t.after(() => {
      session.dispose();
      release();
      runWithWindowId('catalog-close-window', () => clearCurrentFolder());
      fs.rmSync(folder, { recursive: true, force: true });
    });
    session.begin();
    await settle();
    assert.ok(native.requests.some(request => request.method === method));
    const before = native.requests.length;
    ws.close();
    release();
    await settle();
    assert.equal(native.proc.killed, true);
    assert.equal(native.requests.length, before);
    assert.deepEqual(captured, []);
    assert.equal(ws.sent.some(value => JSON.parse(value).t === 'ready'), false);
  });
});

test('Codex process and socket exits retain one shared identity and pending RPC names without request content', async (t) => {
  for (const cause of ['process', 'socket', 'client'] as const) await t.test(cause, async (t) => {
    const { telemetry } = await import('../telemetry.ts');
    const captured: TelemetryEvent[] = [];
    t.mock.method(telemetry, 'scoped', () => (event: TelemetryEvent) => captured.push(telemetryEventSchema.parse(event)));
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-diagnostic-'));
    await runWithWindowId('diagnostic-window', () => openProjectFolder(folder));
    let release!: () => void;
    const native = catalogProcess([], { skillsGate: new Promise<void>(resolve => { release = resolve; }) });
    const ws = new FakeWebSocket();
    const connectionId = crypto.randomUUID();
    attachAgentDiagnostics(ws as unknown as WebSocket, 'codex', connectionId);
    const session = new CodexSession(ws as unknown as WebSocket, 'diagnostic-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
    t.after(() => {
      session.dispose(); release();
      runWithWindowId('diagnostic-window', () => clearCurrentFolder());
      fs.rmSync(folder, { recursive: true, force: true });
    });
    session.begin();
    await settle();
    assert.ok(native.requests.some(request => request.method === 'skills/list'));
    if (cause === 'process') {
      native.proc.stderr.write('failed native service token=PRIVATE_SECRET\n');
      native.proc.emit('close', 23, null);
    } else if (cause === 'socket') {
      ws.readyState = 3;
      ws.emit('close', 1006);
    } else {
      ws.emit('message', Buffer.from('{"t":"close"}'));
    }
    await settle();
    const closure = captured.find(event => event.event === 'agent_connection_closed');
    assert.ok(closure?.event === 'agent_connection_closed');
    assert.equal(closure.context?.connection_id, connectionId);
    assert.equal(closure.context?.process_generation, 1);
    assert.match(closure.context?.process_start_id ?? '', /^[0-9a-f-]{36}$/);
    assert.deepEqual(closure.context?.pending_rpc_methods, ['skills/list']);
    assert.equal(closure.context?.close_reason, cause === 'process' ? 'process_exit' : cause === 'client' ? 'client_close' : 'socket_closed');
    const errors = captured.filter(event => event.event === 'application_error');
    if (cause === 'process') {
      assert.equal(errors.length, 1);
      assert.equal(errors[0].context?.process_start_id, closure.context?.process_start_id);
      assert.equal(errors[0].context?.connection_id, connectionId);
      const diagnostic = errorDiagnostic(errors[0].diagnostic);
      assert.equal(diagnostic.causes?.[0]?.exit_code, 23);
      assert.match(diagnostic.causes?.[0]?.stderr ?? '', /failed native service/);
      assert.doesNotMatch(JSON.stringify(captured), /PRIVATE_SECRET/);
    } else assert.deepEqual(errors, [], 'idle or expected closure does not invent a failed turn');
    release(); await settle();
    assert.equal(captured.filter(event => event.event === 'application_error').length, errors.length);
    assert.equal(ws.sent.some(value => JSON.parse(value).t === 'ready'), false);
  });
});

function emitCodexError(proc: FakeCodexProcess, turnId: string, message: string, willRetry: boolean): void {
  proc.stdout.write(`${JSON.stringify({
    method: 'error',
    params: {
      threadId: 'thread-1',
      turnId,
      error: { message },
      willRetry,
    },
  })}\n`);
}

function emitCodexTurnCompleted(
  proc: FakeCodexProcess,
  turnId: string,
  status: 'completed' | 'interrupted' | 'failed',
  message?: string,
): void {
  proc.stdout.write(`${JSON.stringify({
    method: 'turn/completed',
    params: {
      threadId: 'thread-1',
      turn: {
        id: turnId,
        items: [],
        status,
        ...(message === undefined ? {} : { error: { message } }),
      },
    },
  })}\n`);
}

function manualRpcTimers() {
  const callbacks = new Map<ReturnType<typeof setTimeout>, () => void>();
  let cancelledCount = 0;
  return {
    scheduleTimeout(callback: () => void): ReturnType<typeof setTimeout> {
      const handle = { unref: () => handle } as unknown as ReturnType<typeof setTimeout>;
      callbacks.set(handle, callback);
      return handle;
    },
    cancelTimeout(handle: ReturnType<typeof setTimeout>): void {
      if (callbacks.delete(handle)) cancelledCount += 1;
    },
    expireNext(): void {
      const entry = callbacks.entries().next().value as [ReturnType<typeof setTimeout>, () => void] | undefined;
      assert.ok(entry, 'expected a pending RPC timeout');
      callbacks.delete(entry[0]);
      entry[1]();
    },
    activeCount: () => callbacks.size,
    cancelledCount: () => cancelledCount,
  };
}

test('Codex publishes its native model catalog before ready and forwards a selected model on the first turn', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-model-'));
  await runWithWindowId('model-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('model-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });
  const ws = new FakeWebSocket();
  const native = catalogProcess();
  const session = new CodexSession(ws as unknown as WebSocket, 'model-window', undefined, undefined, undefined, 'native-model', undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; models?: Array<{ id: string }>; activeModel?: string });
  assert.equal(events[0]?.t, 'models', JSON.stringify(events));
  assert.equal(events[0]?.models?.[0]?.id, 'native-model');
  assert.equal(events[0]?.activeModel, undefined, 'selection is not active until the native turn accepts it');
  assert.equal(events.some((event) => event.t === 'skills'), true);
  assert.equal(events.some((event) => event.t === 'ready'), true);

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();
  assert.equal(native.requests.find((request) => request.method === 'turn/start')?.params.model, 'native-model');
  const active = ws.sent
    .map((item) => JSON.parse(item) as { t: string; activeModel?: string })
    .filter((event) => event.t === 'models')
    .at(-1);
  assert.equal(active?.activeModel, 'native-model');
  session.dispose();
});

test('Codex tool diagnostics preserve native failure evidence without copying command output to telemetry', async (t) => {
  const { telemetry } = await import('../telemetry.ts');
  const captured: TelemetryEvent[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: TelemetryEvent) => captured.push(telemetryEventSchema.parse(event)));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-tool-errors-'));
  await runWithWindowId('tool-errors-window', () => openProjectFolder(folder));
  const ws = new FakeWebSocket();
  const native = catalogProcess();
  attachAgentDiagnostics(ws as unknown as WebSocket, 'codex');
  const session = new CodexSession(ws as unknown as WebSocket, 'tool-errors-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  t.after(() => {
    session.dispose();
    runWithWindowId('tool-errors-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });
  session.begin();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'Try the tools' }));
  await settle();
  const notify = (method: string, item: Record<string, unknown>) => native.proc.stdout.write(`${JSON.stringify({
    method, params: { threadId: 'thread-1', turnId: 'turn-1', item },
  })}\n`);
  const complete = (item: Record<string, unknown>) => {
    notify('item/started', { ...item, status: 'inProgress' });
    notify('item/completed', item);
  };
  const command = { type: 'commandExecution', command: 'PRIVATE_COMMAND', cwd: folder };
  complete({ ...command, id: 'command', status: 'failed', exitCode: 1, aggregatedOutput: 'PRIVATE_OUTPUT with no error prefix' });
  complete({ ...command, id: 'legacy-exit', exitCode: 2, aggregatedOutput: 'PRIVATE_OUTPUT' });
  complete({ ...command, id: 'declined', status: 'declined', exitCode: null });
  complete({ ...command, id: 'timeout', status: 'failed', exitCode: 124, aggregatedOutput: 'Command timed out after 10 seconds: PRIVATE_OUTPUT' });
  complete({ ...command, id: 'uncertain', status: 'failed', exitCode: null, aggregatedOutput: 'PRIVATE_OUTPUT' });
  complete({ type: 'dynamicToolCall', id: 'dynamic', tool: 'fixture_tool', success: false, status: 'failed',
    contentItems: [{ type: 'inputText', text: 'Error: File not found: PRIVATE_PATH' }] });
  complete({ type: 'mcpToolCall', id: 'mcp', server: 'fixture', tool: 'read_file', status: 'failed',
    error: { code: 'EACCES', message: 'PRIVATE_PATH could not be opened' } });
  complete({ type: 'dynamicToolCall', id: 'successful', tool: 'fixture_tool', success: true, status: 'completed',
    contentItems: [{ type: 'inputText', text: 'Error: File not found: PRIVATE_PATH' }] });
  ws.emit('message', JSON.stringify({ t: 'interrupt' }));
  complete({ ...command, id: 'cancelled', status: 'failed', exitCode: 130, aggregatedOutput: 'PRIVATE_OUTPUT' });
  await settle();

  const diagnostics = captured.filter(event => (event.event === 'application_error' || event.event === 'application_warning') && event.operation === 'tool');
  assert.deepEqual(diagnostics.map(event => {
    assert.ok(event.event === 'application_error' || event.event === 'application_warning');
    return [event.context?.tool_call_id, event.event, event.context?.tool_failure_kind, event.diagnostic.exit_code, event.diagnostic.causes?.[0]?.code];
  }), [
    ['command', 'application_warning', 'command_failed', 1, undefined],
    ['legacy-exit', 'application_warning', 'command_failed', 2, undefined],
    ['declined', 'application_warning', 'permission_denied', undefined, undefined],
    ['timeout', 'application_error', 'timeout', 124, undefined],
    ['uncertain', 'application_error', 'unknown', undefined, undefined],
    ['dynamic', 'application_warning', 'not_found', undefined, undefined],
    ['mcp', 'application_warning', 'permission_denied', undefined, 'EACCES'],
    ['cancelled', 'application_warning', 'cancelled', 130, undefined],
  ]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_/);
  assert.deepEqual(ws.sent.map(value => JSON.parse(value)).find(event => event.t === 'tool-result' && event.id === 'command'),
    { t: 'tool-result', id: 'command', content: 'PRIVATE_OUTPUT with no error prefix', isError: true });
});

test("Codex injects the shared role and StashBase routing policy", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-instructions-'));
  await runWithWindowId('instructions-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('instructions-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const ws = new FakeWebSocket();
  const native = catalogProcess();
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'instructions-window',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => native.proc as unknown as ChildProcessWithoutNullStreams,
  );
  t.after(() => session.dispose());

  session.begin();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'summarize the PDFs' }));
  await settle();

  const developerInstructions = native.requests.find(
    (request) => request.method === 'thread/start',
  )?.params.developerInstructions;
  assert.equal(
    developerInstructions,
    composeAgentRuntimeInstructions(undefined, { setupMode: 'first-chat', runtime: 'codex' }),
  );

  // A subsequent new chat in the same folder drops the proactive offer and keeps only the quiet on-demand guide.
  const secondWs = new FakeWebSocket();
  const secondNative = catalogProcess();
  const secondSession = new CodexSession(
    secondWs as unknown as WebSocket,
    'instructions-window',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => secondNative.proc as unknown as ChildProcessWithoutNullStreams,
  );
  t.after(() => secondSession.dispose());
  secondSession.begin();
  await settle();
  secondWs.emit('message', JSON.stringify({ t: 'prompt', text: 'follow-up chat' }));
  await settle();
  const secondInstructions = secondNative.requests.find(
    (request) => request.method === 'thread/start',
  )?.params.developerInstructions;
  assert.equal(
    secondInstructions,
    composeAgentRuntimeInstructions(undefined, { setupMode: 'on-demand', runtime: 'codex' }),
  );
});

test('Codex holds a model chosen while its catalog is still being read and applies it to the first turn', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-model-hold-'));
  await runWithWindowId('model-hold-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('model-hold-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });
  const ws = new FakeWebSocket();
  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>((resolve) => { releaseCatalog = resolve; });
  const native = catalogProcess([
    { id: 'model-one', displayName: 'Model One', isDefault: true },
    { id: 'model-two', displayName: 'Model Two' },
  ], { catalogGate });
  const session = new CodexSession(ws as unknown as WebSocket, 'model-hold-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'set-model', model: 'model-two' }));
  await settle();
  const refused = ws.sent.map((item) => JSON.parse(item) as { fallback?: string }).some((event) => event.fallback);
  assert.equal(refused, false, 'a pick is not refused against a catalog that is not read yet');

  releaseCatalog();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'first turn' }));
  await settle();

  assert.equal(native.requests.find((request) => request.method === 'turn/start')?.params.model, 'model-two');
  session.dispose();
});

test('Codex changes the model for the next turn without replacing its thread', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-model-switch-'));
  await runWithWindowId('model-switch-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('model-switch-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });
  const ws = new FakeWebSocket();
  const native = catalogProcess([
    { id: 'model-one', displayName: 'Model One', isDefault: true },
    { id: 'model-two', displayName: 'Model Two' },
  ], { turnIds: ['turn-1', 'turn-2', 'turn-3'] });
  const session = new CodexSession(ws as unknown as WebSocket, 'model-switch-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'first turn' }));
  await settle();
  ws.emit('message', JSON.stringify({ t: 'set-model', model: 'model-two' }));
  emitCodexTurnCompleted(native.proc, 'turn-1', 'completed');
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'second turn' }));
  await settle();
  emitCodexTurnCompleted(native.proc, 'turn-2', 'completed');
  await settle();

  ws.emit('message', JSON.stringify({ t: 'set-model', model: 'model-two' }));
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'third turn' }));
  await settle();

  const turns = native.requests.filter((request) => request.method === 'turn/start');
  assert.equal(turns.length, 3);
  assert.equal(turns[0]?.params.threadId, 'thread-1');
  assert.equal('model' in (turns[0]?.params ?? {}), false);
  assert.equal(turns[1]?.params.threadId, 'thread-1');
  assert.equal('model' in (turns[1]?.params ?? {}), false, 'a busy model change must not affect the next turn');
  assert.equal(turns[2]?.params.threadId, 'thread-1');
  assert.equal(turns[2]?.params.model, 'model-two');
  session.dispose();
});

test('Codex keeps explicit selections through catalog omissions and reconnection', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-model-'));
  await runWithWindowId('stale-window', () => openProjectFolder(folder));
  await runWithWindowId('resume-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('stale-window', () => clearCurrentFolder()); runWithWindowId('resume-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });

  const staleWs = new FakeWebSocket();
  const staleNative = catalogProcess();
  const stale = new CodexSession(staleWs as unknown as WebSocket, 'stale-window', undefined, undefined, undefined, 'withdrawn-model', undefined, undefined, () => staleNative.proc as unknown as ChildProcessWithoutNullStreams);
  stale.begin();
  await settle();
  const staleModels = staleWs.sent.map((item) => JSON.parse(item) as { t: string; fallback?: string }).find((event) => event.t === 'models');
  assert.equal(staleModels?.fallback, undefined);
  staleWs.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();
  assert.equal(staleNative.requests.find((request) => request.method === 'turn/start')?.params.model, 'withdrawn-model');
  stale.dispose();

  const resumeWs = new FakeWebSocket();
  const resumeNative = catalogProcess();
  const resumed = new CodexSession(resumeWs as unknown as WebSocket, 'resume-window', 'high', 'thread-old', undefined, 'native-model', undefined, undefined, () => resumeNative.proc as unknown as ChildProcessWithoutNullStreams);
  resumed.begin();
  await settle();
  const resumedModels = resumeWs.sent.map((item) => JSON.parse(item) as { t: string; activeModel?: string }).filter((event) => event.t === 'models').at(-1);
  assert.equal(resumedModels?.activeModel, 'resumed-model');
  resumeWs.emit('message', JSON.stringify({ t: 'prompt', text: 'continue' }));
  await settle();
  assert.equal(resumeNative.requests.some((request) => request.method === 'thread/resume'), true);
  assert.equal(resumeNative.requests.find((request) => request.method === 'turn/start')?.params.model, 'native-model');
  assert.equal(resumeNative.requests.find((request) => request.method === 'turn/start')?.params.effort, 'high');
  resumed.dispose();
});

test('Codex publishes and retains the resumed native effort without a project override', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-resume-effort-'));
  await runWithWindowId('resume-effort-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('resume-effort-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });
  const ws = new FakeWebSocket();
  const native = catalogProcess(undefined, { threadEffort: 'high' });
  const session = new CodexSession(ws as unknown as WebSocket, 'resume-effort-window', undefined, 'thread-old', undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  t.after(() => session.dispose());
  session.begin();
  await settle();
  const reported = ws.sent.map((item) => JSON.parse(item)).filter((event) => event.t === 'models').at(-1);
  assert.equal(reported.effort, 'high');
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'continue' }));
  await settle();
  const turn = native.requests.find((request) => request.method === 'turn/start');
  assert.equal(turn?.params.effort, 'high');
  assert.equal('model' in (turn?.params ?? {}), false);
});

test('Codex reports the native Default model after starting a new thread', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-model-'));
  await runWithWindowId('default-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('default-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });
  const ws = new FakeWebSocket();
  const native = catalogProcess(undefined, { threadModel: 'runtime-default' });
  const session = new CodexSession(ws as unknown as WebSocket, 'default-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();
  const active = ws.sent.map((item) => JSON.parse(item) as { t: string; activeModel?: string }).filter((event) => event.t === 'models').at(-1);
  assert.equal(active?.activeModel, 'runtime-default');
  assert.equal('model' in (native.requests.find((request) => request.method === 'turn/start')?.params ?? {}), false);
  session.dispose();
});

test('Codex does not speculate about the active Default model before a new thread starts', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-default-truth-'));
  await runWithWindowId('default-truth-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('default-truth-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });
  const ws = new FakeWebSocket();
  const native = catalogProcess([
    { id: 'catalog-default', displayName: 'Catalog Default', isDefault: true },
    { id: 'thread-model', displayName: 'Thread Model' },
  ], { threadModel: 'thread-model' });
  const session = new CodexSession(ws as unknown as WebSocket, 'default-truth-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();

  const beforeTurn = ws.sent
    .map((item) => JSON.parse(item) as { t: string; activeModel?: string })
    .find((event) => event.t === 'models');
  assert.equal(beforeTurn?.activeModel, undefined, 'Default remains unnamed until the native thread reports its model');

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();
  const afterTurn = ws.sent
    .map((item) => JSON.parse(item) as { t: string; activeModel?: string })
    .filter((event) => event.t === 'models')
    .at(-1);
  assert.equal(afterTurn?.activeModel, 'thread-model');
  assert.equal('model' in (native.requests.find((request) => request.method === 'turn/start')?.params ?? {}), false);
  session.dispose();
});

test('Codex invokes an enabled selected skill and never publishes disabled skills', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-skills-'));
  await runWithWindowId('skills-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('skills-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });
  const ws = new FakeWebSocket();
  const native = catalogProcess(undefined, {
    skills: [
      { name: 'release-notes', path: '/skills/release-notes/SKILL.md', enabled: true },
      { name: 'disabled-skill', path: '/skills/disabled-skill/SKILL.md', enabled: false },
    ],
  });
  const session = new CodexSession(ws as unknown as WebSocket, 'skills-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();

  const skills = ws.sent.map((item) => JSON.parse(item) as { t: string; skills?: Array<{ id: string; label: string }> }).find((event) => event.t === 'skills');
  assert.deepEqual(skills?.skills?.map((skill) => skill.label), ['release-notes']);
  const skillId = skills?.skills?.[0]?.id;
  assert.ok(skillId);
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'prepare the release', skill: skillId }));
  await settle();

  assert.deepEqual(native.requests.find((request) => request.method === 'turn/start')?.params.input, [
    { type: 'text', text: '$release-notes prepare the release', text_elements: [] },
    { type: 'skill', name: 'release-notes', path: '/skills/release-notes/SKILL.md' },
  ]);
  session.dispose();
});

test('Codex reports an empty or failed skill catalog without blocking the session', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-skills-'));
  await runWithWindowId('empty-skills-window', () => openProjectFolder(folder));
  await runWithWindowId('failed-skills-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('empty-skills-window', () => clearCurrentFolder()); runWithWindowId('failed-skills-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });

  const emptyWs = new FakeWebSocket();
  const empty = new CodexSession(emptyWs as unknown as WebSocket, 'empty-skills-window', undefined, undefined, undefined, undefined, undefined, undefined, () => catalogProcess().proc as unknown as ChildProcessWithoutNullStreams);
  empty.begin();
  await settle();
  assert.equal(emptyWs.sent.map((item) => JSON.parse(item) as { t: string; state?: string }).find((event) => event.t === 'skills')?.state, 'empty');
  assert.equal(emptyWs.sent.some((item) => (JSON.parse(item) as { t: string }).t === 'ready'), true);
  empty.dispose();

  const failedWs = new FakeWebSocket();
  const failedNative = catalogProcess(undefined, { skillsListError: 'skills unavailable' });
  const failed = new CodexSession(failedWs as unknown as WebSocket, 'failed-skills-window', undefined, undefined, undefined, undefined, undefined, undefined, () => failedNative.proc as unknown as ChildProcessWithoutNullStreams);
  failed.begin();
  await settle();
  assert.equal(failedWs.sent.map((item) => JSON.parse(item) as { t: string; state?: string }).find((event) => event.t === 'skills')?.state, 'failed');
  assert.equal(failedWs.sent.some((item) => (JSON.parse(item) as { t: string }).t === 'ready'), true);
  failed.dispose();
});

test('Codex forwards a runtime-native effort identifier without remapping it', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-effort-'));
  await runWithWindowId('native-effort-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('native-effort-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });
  const ws = new FakeWebSocket();
  const native = catalogProcess([{ id: 'native-model', displayName: 'Native model', supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] }]);
  const session = new CodexSession(ws as unknown as WebSocket, 'native-effort-window', 'ultra', undefined, undefined, 'native-model', undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();

  assert.equal(native.requests.find((request) => request.method === 'turn/start')?.params.effort, 'ultra');
  session.dispose();
});

test('Codex reports a rejected selected model without retrying on a different model', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-model-'));
  await runWithWindowId('reject-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('reject-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });
  const ws = new FakeWebSocket();
  const native = catalogProcess(undefined, { selectedTurnError: 'model unavailable' });
  const session = new CodexSession(ws as unknown as WebSocket, 'reject-window', undefined, undefined, undefined, 'native-model', undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();
  const turns = native.requests.filter((request) => request.method === 'turn/start');
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.params.model, 'native-model');
  const fallback = ws.sent
    .map((item) => JSON.parse(item) as { t: string; activeModel?: string; fallback?: string })
    .find((event) => event.fallback);
  assert.equal(fallback, undefined);
  assert.ok(ws.sent.map((item) => JSON.parse(item)).some((event) => event.t === 'error' && event.message === 'model unavailable'));
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'retry my choice' }));
  await settle();
  assert.equal(native.requests.filter((request) => request.method === 'turn/start')[1]?.params.model, 'native-model');
  session.dispose();
});

test('Codex does not misclassify an unrelated turn failure as a model fallback', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-model-'));
  await runWithWindowId('turn-error-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('turn-error-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });
  const ws = new FakeWebSocket();
  const native = catalogProcess(undefined, { selectedTurnError: 'sandbox service unavailable' });
  const session = new CodexSession(ws as unknown as WebSocket, 'turn-error-window', undefined, undefined, undefined, 'native-model', undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();

  assert.equal(native.requests.filter((request) => request.method === 'turn/start').length, 1);
  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string; fallback?: string });
  assert.equal(events.some((event) => event.fallback), false);
  assert.match(events.find((event) => event.t === 'error')?.message ?? '', /sandbox service unavailable/);
  session.dispose();
});

test('Codex combines every catalog page and preserves advertised effort options', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-model-'));
  await runWithWindowId('pages-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('pages-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });
  const ws = new FakeWebSocket();
  const native = catalogProcess([], { pages: [
    [{ id: 'early-model', displayName: 'Early' }],
    [{ id: 'late-model', displayName: 'Late', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'xhigh' }] }],
  ] });
  const session = new CodexSession(ws as unknown as WebSocket, 'pages-window', undefined, undefined, undefined, 'late-model', undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();
  const modelsEvent = ws.sent.map((item) => JSON.parse(item) as { t: string; models?: Array<{ id: string; supportedEfforts?: string[] }>; activeModel?: string }).find((event) => event.t === 'models');
  assert.deepEqual(modelsEvent?.models?.map((model) => model.id), ['early-model', 'late-model']);
  assert.deepEqual(modelsEvent?.models?.[1]?.supportedEfforts, ['low', 'xhigh']);
  assert.equal(modelsEvent?.activeModel, undefined);
  assert.deepEqual(native.requests.filter((request) => request.method === 'model/list').map((request) => request.params), [{}, { cursor: 'page-1' }]);
  session.dispose();
});

test('Codex RPC peer correlates responses and dispatches inbound messages', async () => {
  const writes: string[] = [];
  const requests: string[] = [];
  const notifications: string[] = [];
  const peer = new CodexRpcPeer((line) => writes.push(line), {
    onRequest: ({ method }) => requests.push(method),
    onNotification: (method) => notifications.push(method),
  });

  const pending = peer.request('thread/read', { threadId: 'thread-123' });
  const request = JSON.parse(writes[0]!) as { id: number };
  peer.receiveLine(JSON.stringify({ id: request.id, result: { ok: true } }));
  peer.receiveLine(JSON.stringify({ id: 99, method: 'approval/request', params: {} }));
  peer.receiveLine(JSON.stringify({ method: 'turn/started', params: {} }));

  assert.deepEqual(await pending, { ok: true });
  assert.deepEqual(requests, ['approval/request']);
  assert.deepEqual(notifications, ['turn/started']);
});

test('Codex RPC peer rejects pending work when its owner closes', async () => {
  const peer = new CodexRpcPeer(() => {});
  const pending = peer.request('turn/start', {});
  peer.close(new Error('session closed'));
  await assert.rejects(pending, /session closed/);
});

test('stale Codex process events and stdout cannot affect a replacement generation', (t) => {

  const first = new FakeCodexProcess();
  const second = new FakeCodexProcess();
  const processes = [first, second];
  const session = new CodexSession(
    new FakeWebSocket() as unknown as WebSocket,
    'test-window',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => processes.shift() as unknown as ChildProcessWithoutNullStreams,
  );
  const runtime = session as unknown as {
    spawnAppServer(cwd: string): void;
    proc: ChildProcessWithoutNullStreams | null;
    rpc: CodexRpcPeer | null;
    busy: boolean;
    activeTurnId: string | null;
  };

  runtime.spawnAppServer(os.tmpdir());
  const staleRpc = runtime.rpc;
  runtime.spawnAppServer(os.tmpdir());
  const replacementRpc = runtime.rpc;
  runtime.busy = true;
  runtime.activeTurnId = 'replacement-turn';

  first.emit('error', new Error('first process failed'));
  staleRpc?.receiveLine(JSON.stringify({
    method: 'turn/completed',
    params: { turn: { id: 'stale-turn', status: 'completed' } },
  }));

  first.emit('close', 1, null);

  assert.equal(runtime.proc, second as unknown as ChildProcessWithoutNullStreams);
  assert.equal(runtime.rpc, replacementRpc);
  assert.equal(runtime.busy, true);
  assert.equal(runtime.activeTurnId, 'replacement-turn');
  session.dispose();
  assert.equal(second.killed, true);
});

test('Codex app-server exit after ready fatally ends an idle session once', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-exit-'));
  await runWithWindowId('idle-exit-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('idle-exit-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const ws = new FakeWebSocket();
  const native = catalogProcess();
  const session = new CodexSession(ws as unknown as WebSocket, 'idle-exit-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();

  native.proc.emit('close', 7, null);
  await settle();

  const terminal = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string }).filter((event) => event.t === 'exit');
  assert.deepEqual(terminal, [{ t: 'exit', message: 'Codex app-server exited with code 7.' }]);
  assert.equal(ws.sent.some((item) => (JSON.parse(item) as { t: string }).t === 'error'), false);
  assert.equal(ws.readyState, 3);
});

test('Codex app-server exit during startup retains its fatal cause on exit', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-exit-'));
  await runWithWindowId('startup-exit-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('startup-exit-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const ws = new FakeWebSocket();
  const native = new FakeCodexProcess();
  native.stdin.once('data', () => native.emit('close', 23, null));
  const session = new CodexSession(ws as unknown as WebSocket, 'startup-exit-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string });
  assert.deepEqual(events.filter((event) => event.t === 'exit'), [
    { t: 'exit', message: 'Codex app-server exited with code 23.' },
  ]);
  assert.equal(events.some((event) => event.t === 'error'), false);
  assert.equal(ws.readyState, 3);
});

test('Codex app-server exit while working emits no duplicate failed turn', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-exit-'));
  await runWithWindowId('busy-exit-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('busy-exit-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const ws = new FakeWebSocket();
  const native = catalogProcess();
  const session = new CodexSession(ws as unknown as WebSocket, 'busy-exit-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();

  native.proc.emit('close', null, 'SIGKILL');
  await settle();
  const adapter = BUILT_IN_AGENT_ADAPTERS.find((item) => item.id === 'codex')!;
  assert.equal(runtimeDescriptorFor(adapter, '/native/codex').state, 'available');

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string });
  assert.deepEqual(events.filter((event) => event.t === 'exit'), [
    { t: 'exit', message: 'Codex app-server exited with signal SIGKILL.' },
  ]);
  assert.equal(events.filter((event) => event.t === 'turn-end').length, 0);
  assert.equal(events.filter((event) => event.t === 'error').length, 0);
});

test('closed Codex RPC peers ignore inbound requests and notifications', () => {
  const received: string[] = [];
  const peer = new CodexRpcPeer(() => {}, {
    onRequest: ({ method }) => received.push(method),
    onNotification: (method) => received.push(method),
  });

  peer.close();
  peer.receiveLine(JSON.stringify({ id: 1, method: 'approval/request', params: {} }));
  peer.receiveLine(JSON.stringify({ method: 'turn/completed', params: {} }));

  assert.deepEqual(received, []);
});

test('Codex Delete Chat uses the native irreversible thread/delete operation', async () => {
  const requests: Array<{ method: string; params: unknown }> = [];

  await permanentlyDeleteCodexThread(async (method, params) => {
    requests.push({ method, params });
  }, 'thread-123');

  assert.deepEqual(requests, [{ method: 'thread/delete', params: { threadId: 'thread-123' } }]);
});

test('Codex Auto routes out-of-sandbox approvals to StashBase (user) and Turbo bypasses approvals', () => {
  assert.deepEqual(codexAccessOptions('auto'), {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: 'workspace-write',
  });
  assert.deepEqual(codexAccessOptions('turbo'), {
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    sandbox: 'danger-full-access',
  });
});

test('Codex applies permission mode changes to later turns on the same thread', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-mode-'));
  await runWithWindowId('mode-window', () => openProjectFolder(folder));
  const workspacePolicy = { type: 'workspaceWrite', writableRoots: [folder], networkAccess: true, excludeSlashTmp: true };
  const native = catalogProcess([], { turnIds: ['auto-turn', 'turbo-turn', 'auto-again-turn'], threadSandbox: workspacePolicy });
  const ws = new FakeWebSocket();
  const session = new CodexSession(ws as unknown as WebSocket, 'mode-window', undefined, undefined, 'auto', undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  t.after(() => {
    session.dispose();
    runWithWindowId('mode-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });
  session.begin();
  await settle();
  for (const [mode, turnId, policy, reviewer, expectedSandbox] of [
    ['auto', 'auto-turn', 'on-request', 'user', undefined],
    ['turbo', 'turbo-turn', 'never', 'user', { type: 'dangerFullAccess' }],
    ['auto', 'auto-again-turn', 'on-request', 'user', workspacePolicy],
  ] as const) {
    ws.emit('message', JSON.stringify({ t: 'set-mode', mode }));
    ws.emit('message', JSON.stringify({ t: 'prompt', text: 'Continue the task' }));
    await settle();
    const turn = native.requests.filter(request => request.method === 'turn/start').at(-1)!;
    assert.equal(turn.params.threadId, 'thread-1');
    assert.equal(turn.params.approvalsReviewer, reviewer);
    assert.equal(turn.params.approvalPolicy, policy);
    assert.deepEqual(turn.params.sandboxPolicy, expectedSandbox);
    emitCodexTurnCompleted(native.proc, turnId, 'completed');
    await settle();
  }
  assert.equal(native.requests.filter(request => request.method === 'thread/start').length, 1);
});

test('Codex carries native session grants, MCP approval choices, and Turbo auto-acceptance', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-approval-'));
  await runWithWindowId('approval-window', () => openProjectFolder(folder));
  const native = catalogProcess();
  const ws = new FakeWebSocket();
  const session = new CodexSession(ws as unknown as WebSocket, 'approval-window', undefined, undefined, 'auto', undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  t.after(() => {
    session.dispose();
    runWithWindowId('approval-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });
  session.begin();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'Inspect the project' }));
  await settle();
  let sequence = 100;
  const ask = async (method: string, params: Record<string, unknown>, reply: Record<string, unknown>) => {
    const id = ++sequence;
    native.proc.stdout.write(`${JSON.stringify({ id, method, params: { threadId: 'thread-1', turnId: 'turn-1', itemId: `item-${id}`, ...params } })}\n`);
    await settle();
    const permission = ws.sent.map(value => JSON.parse(value)).filter(event => event.t === 'permission').at(-1);
    assert.equal(permission.id, `codex-${id}`);
    ws.emit('message', JSON.stringify({ t: 'permission-reply', id: permission.id, ...reply }));
    await settle();
    return { permission, result: native.responses.find(response => response.id === id)?.result };
  };
  for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']) {
    const { permission, result } = await ask(method, {}, { allow: true, scope: 'session' });
    assert.deepEqual(permission.approvalScopes, ['session']);
    assert.deepEqual(result, { decision: 'acceptForSession' });
  }
  const limited = await ask('item/commandExecution/requestApproval', { availableDecisions: ['accept', 'decline'] }, { allow: true, always: true });
  assert.deepEqual(limited.permission.approvalScopes, []);
  assert.deepEqual(limited.result, { decision: 'accept' });
  const requested = { network: { enabled: true } };
  assert.deepEqual((await ask('item/permissions/requestApproval', { permissions: requested }, { allow: true, always: true })).result, { permissions: requested, scope: 'session' });

  // Codex's native approval form is empty; supported durations live in metadata.
  const params = {
    message: 'Allow Computer Use to use "Google Chrome"?',
    _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: 'computer_use', tool_params: { app: 'com.google.Chrome' } },
    requestedSchema: { type: 'object', properties: {} },
  };
  // Use distinct tool names so local session memory does not short-circuit the protocol matrix checks.
  const elicitation = (tool: string, persist: unknown) => ({
    ...params,
    _meta: { ...params._meta, tool_name: tool, persist },
  });
  for (const scope of ['session', 'always']) {
    const accepted = await ask('mcpServer/elicitation/request', elicitation(`tool_${scope}`, ['session', 'always']), { allow: true, scope });
    assert.deepEqual(accepted.permission.approvalScopes, ['session', 'always']);
    assert.deepEqual(accepted.result, { action: 'accept', content: null, _meta: { persist: scope } });
  }
  assert.deepEqual((await ask('mcpServer/elicitation/request', elicitation('tool_once', ['session', 'always']), { allow: true })).result, { action: 'accept', content: null, _meta: null });
  assert.deepEqual((await ask('mcpServer/elicitation/request', elicitation('tool_deny', ['session', 'always']), { allow: false, scope: 'always' })).result, { action: 'decline', content: null, _meta: null });
  const unavailable = await ask('mcpServer/elicitation/request', elicitation('tool_session_only', 'session'), { allow: true, scope: 'always' });
  assert.deepEqual(unavailable.permission.approvalScopes, ['session']);
  assert.deepEqual(unavailable.result, { action: 'accept', content: null, _meta: null });
  const fallbackSession = await ask('mcpServer/elicitation/request', elicitation('tool_local_mem', undefined), { allow: true, scope: 'session' });
  assert.deepEqual(fallbackSession.permission.approvalScopes, ['session']);
  assert.deepEqual(fallbackSession.result, { action: 'accept', content: null, _meta: null });

  // Unrecognized _meta on a non-form elicitation falls back to a generic confirmation card rather than cancelling.
  const unknownMeta = await ask('mcpServer/elicitation/request', {
    message: 'Allow external MCP action?',
    _meta: { future_approval_flag: true },
    requestedSchema: { type: 'object', properties: {} },
  }, { allow: true });
  assert.equal(unknownMeta.permission.name, 'MCP action');
  assert.deepEqual(unknownMeta.result, { action: 'accept', content: null, _meta: null });

  // Routine in-project shell commands auto-allow in Auto without prompting.
  const cardsBeforeRoutine = ws.sent.map(value => JSON.parse(value)).filter(event => event.t === 'permission').length;
  const routineId = ++sequence;
  native.proc.stdout.write(`${JSON.stringify({ id: routineId, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: `item-${routineId}`, command: 'python3 parse.py report.rtf' } })}\n`);
  for (let attempt = 0; attempt < 50 && !native.responses.some(response => response.id === routineId); attempt++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(native.responses.find(response => response.id === routineId)?.result, { decision: 'accept' });
  assert.equal(ws.sent.map(value => JSON.parse(value)).filter(event => event.t === 'permission').length, cardsBeforeRoutine);

  // Switching to Turbo from an approval card approves pending red-line cards immediately and stops prompts for the rest of the turn.
  const midTurnIdA = ++sequence;
  const midTurnIdB = ++sequence;
  native.proc.stdout.write(`${JSON.stringify({ id: midTurnIdA, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: `item-${midTurnIdA}`, command: 'curl https://example.com' } })}\n`);
  native.proc.stdout.write(`${JSON.stringify({ id: midTurnIdB, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: `item-${midTurnIdB}`, command: 'git push origin main' } })}\n`);
  await settle();
  const pendingCards = ws.sent.map(value => JSON.parse(value)).filter(event => event.t === 'permission');
  ws.emit('message', JSON.stringify({ t: 'permission-reply', id: pendingCards.at(-2).id, allow: true, switchToTurbo: true }));
  await settle();
  assert.deepEqual(native.responses.find(response => response.id === midTurnIdA)?.result, { decision: 'accept' });
  assert.deepEqual(native.responses.find(response => response.id === midTurnIdB)?.result, { decision: 'accept' });
  assert.deepEqual(ws.sent.map(value => JSON.parse(value)).filter(event => event.t === 'access-mode').at(-1), { t: 'access-mode', mode: 'turbo' });

  const cardsAfterSwitch = ws.sent.map(value => JSON.parse(value)).filter(event => event.t === 'permission').length;
  const sameTurnTurboId = ++sequence;
  native.proc.stdout.write(`${JSON.stringify({ id: sameTurnTurboId, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-same-turn-turbo', command: 'rm -rf tmp' } })}\n`);
  await settle();
  assert.deepEqual(native.responses.find(response => response.id === sameTurnTurboId)?.result, { decision: 'accept' });
  assert.equal(ws.sent.map(value => JSON.parse(value)).filter(event => event.t === 'permission').length, cardsAfterSwitch);

  // Next turn starts directly in Turbo with dangerFullAccess.
  emitCodexTurnCompleted(native.proc, 'turn-1', 'completed');
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'Run without prompts' }));
  await settle();
  const nextTurnStart = native.requests.filter(request => request.method === 'turn/start').at(-1);
  assert.equal(nextTurnStart?.params?.approvalPolicy, 'never');
  assert.deepEqual(nextTurnStart?.params?.sandboxPolicy, { type: 'dangerFullAccess' });
});

test('Codex Edit auto-accepts only physical file-change grants inside the open folder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-'));
  const folder = path.join(root, 'project');
  const outside = path.join(root, 'other');
  fs.mkdirSync(folder);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(folder, 'linked-outside'), DIRECTORY_LINK);
  try {
    assert.equal(isWorkspaceFileChange({ grantRoot: path.join(folder, 'src') }, folder), true);
    assert.equal(isWorkspaceFileChange({ grantRoot: folder }, folder), true);
    assert.equal(isWorkspaceFileChange({ grantRoot: outside }, folder), false);
    assert.equal(isWorkspaceFileChange({ grantRoot: root }, folder), false);
    assert.equal(isWorkspaceFileChange({ grantRoot: path.join(folder, 'linked-outside') }, folder), false);
    assert.equal(isWorkspaceFileChange({}, folder), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex Auto accepts in-project text edits and interactive note creation via StashBase MCP', () => {
  const folder = '/workspace/project';
  const approval = (tool: string, target: string, server = 'stashbase') => ({
    input: { server, tool, arguments: { path: target } },
  });

  assert.equal(isStashbaseWorkspaceEdit(approval('create_interactive_note', '/workspace/project'), folder), true);
  assert.equal(isStashbaseWorkspaceEdit(approval('create_interactive_note', '/workspace/project/notes'), folder), true);
  assert.equal(isStashbaseWorkspaceEdit(approval('edit_file', '/workspace/project/note.md'), folder), true);
  assert.equal(isStashbaseWorkspaceEdit(approval('write_file', '/workspace/project/new.md'), folder), true);
  assert.equal(isStashbaseWorkspaceEdit(approval('delete_file', '/workspace/project/note.md'), folder), false);
  assert.equal(isStashbaseWorkspaceEdit(approval('create_interactive_note', '/workspace/other'), folder), false);
  assert.equal(isStashbaseWorkspaceEdit(approval('create_interactive_note', '/workspace/project', 'other'), folder), false);

});

test('Codex RPC peer enforces request timeout, clears timers, and ignores late responses', async () => {
  let written = '';
  const timers = manualRpcTimers();
  const peer = new CodexRpcPeer((line) => { written = line; }, {
    requestTimeoutMs: 20,
    scheduleTimeout: timers.scheduleTimeout,
    cancelTimeout: timers.cancelTimeout,
  });
  const pending = peer.request('turn/start', { threadId: 't1' });
  const req = JSON.parse(written) as { id: number };
  assert.equal(timers.activeCount(), 1);
  timers.expireNext();

  await assert.rejects(pending, (err: Error) => {
    assert.match(err.message, /Codex app-server request timed out: turn\/start/);
    return true;
  });
  assert.equal(timers.activeCount(), 0);
  assert.equal(timers.cancelledCount(), 0, 'an expired timer should not be cancelled again');

  assert.doesNotThrow(() => {
    peer.receiveLine(JSON.stringify({ id: req.id, result: { turn: { id: 'late-turn' } } }));
  });
});

test('Codex RPC peer clears timers on response, write failure, and peer close', async () => {
  const successTimers = manualRpcTimers();
  const successPeer = new CodexRpcPeer(() => {}, {
    requestTimeoutMs: 100,
    scheduleTimeout: successTimers.scheduleTimeout,
    cancelTimeout: successTimers.cancelTimeout,
  });
  const p1 = successPeer.request('initialize', {});
  successPeer.receiveLine(JSON.stringify({ id: 1, result: { ok: true } }));
  assert.deepEqual(await p1, { ok: true });
  assert.equal(successTimers.activeCount(), 0);
  assert.equal(successTimers.cancelledCount(), 1);

  const failTimers = manualRpcTimers();
  const failPeer = new CodexRpcPeer(() => { throw new Error('write error'); }, {
    requestTimeoutMs: 100,
    scheduleTimeout: failTimers.scheduleTimeout,
    cancelTimeout: failTimers.cancelTimeout,
  });
  await assert.rejects(failPeer.request('initialize', {}), /write error/);
  assert.equal(failTimers.activeCount(), 0);
  assert.equal(failTimers.cancelledCount(), 1);

  const closeTimers = manualRpcTimers();
  const closePeer = new CodexRpcPeer(() => {}, {
    requestTimeoutMs: 100,
    scheduleTimeout: closeTimers.scheduleTimeout,
    cancelTimeout: closeTimers.cancelTimeout,
  });
  const p3 = closePeer.request('initialize', {});
  closePeer.close(new Error('connection closed'));
  await assert.rejects(p3, /connection closed/);
  assert.equal(closeTimers.activeCount(), 0);
  assert.equal(closeTimers.cancelledCount(), 1);
});

test('Codex Session handles startup timeout by reaching fatal error path', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-timeout-'));
  await runWithWindowId('startup-timeout-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('startup-timeout-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const proc = new FakeCodexProcess();
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'startup-timeout-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => proc as unknown as ChildProcessWithoutNullStreams,
    30,
  );

  session.begin();
  await new Promise((resolve) => setTimeout(resolve, 70));

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string });
  const exitEvent = events.find((e) => e.t === 'exit');
  assert.ok(exitEvent);
  assert.match(exitEvent.message ?? '', /request timed out: initialize/);
  assert.equal(ws.readyState, 3);
  session.dispose();
});

test('Codex Session handles turn/start timeout by sending error and clearing busy state', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-turn-timeout-'));
  await runWithWindowId('turn-timeout-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('turn-timeout-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const proc = new FakeCodexProcess();
  proc.stdin.on('data', (chunk: Buffer) => {
    const req = JSON.parse(String(chunk)) as { id: number; method: string };
    if (req.method === 'initialize') proc.stdout.write(`${JSON.stringify({ id: req.id, result: {} })}\n`);
    else if (req.method === 'model/list') proc.stdout.write(`${JSON.stringify({ id: req.id, result: { data: [] } })}\n`);
    else if (req.method === 'skills/list') proc.stdout.write(`${JSON.stringify({ id: req.id, result: { data: [] } })}\n`);
    else if (req.method === 'thread/start') proc.stdout.write(`${JSON.stringify({ id: req.id, result: { thread: { id: 'thread-1' } } })}\n`);
    // ignore turn/start
  });

  const session = new CodexSession(
    ws as unknown as WebSocket,
    'turn-timeout-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => proc as unknown as ChildProcessWithoutNullStreams,
    30,
  );
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await new Promise((resolve) => setTimeout(resolve, 70));

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string; isError?: boolean });
  const errorMsg = events.find((e) => e.t === 'error' && /request timed out: turn\/start/.test(e.message ?? ''));
  assert.ok(errorMsg, `Expected turn/start timeout error event, got: ${JSON.stringify(events)}`);

  const turnEnd = events.find((e) => e.t === 'turn-end');
  assert.ok(turnEnd);
  assert.equal(turnEnd.isError, true);

  const runtime = session as unknown as { busy: boolean; activeTurnId: string | null };
  assert.equal(runtime.busy, false);
  assert.equal(runtime.activeTurnId, null);
  session.dispose();
});

test('Codex Session fences a timed-out turn/start generation before accepting another turn', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-turn-timeout-fence-'));
  await runWithWindowId('turn-timeout-fence-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('turn-timeout-fence-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const first = new FakeCodexProcess();
  const second = new FakeCodexProcess();
  const processes = [first, second];
  let timedOutRequestId: number | null = null;

  const wireProcess = (proc: FakeCodexProcess, generation: number) => {
    proc.stdin.on('data', (chunk: Buffer) => {
      const req = JSON.parse(String(chunk)) as { id: number; method: string };
      const respond = (result: Record<string, unknown>) => {
        proc.stdout.write(`${JSON.stringify({ id: req.id, result })}\n`);
      };
      if (req.method === 'initialize') respond({});
      else if (req.method === 'model/list') respond({ data: [] });
      else if (req.method === 'skills/list') respond({ data: [] });
      else if (req.method === 'thread/start') respond({ thread: { id: 'thread-1' } });
      else if (req.method === 'thread/resume') respond({ thread: { id: 'thread-1' } });
      else if (req.method === 'turn/start' && generation === 1 && timedOutRequestId === null) {
        timedOutRequestId = req.id;
      } else if (req.method === 'turn/start') {
        respond({ turn: { id: 'turn-2' } });
      }
    });
  };
  wireProcess(first, 1);
  wireProcess(second, 2);

  const session = new CodexSession(
    ws as unknown as WebSocket,
    'turn-timeout-fence-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => processes.shift() as unknown as ChildProcessWithoutNullStreams,
    30,
  );
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'first' }));
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.notEqual(timedOutRequestId, null);

  first.stdout.write(`${JSON.stringify({ id: timedOutRequestId, result: { turn: { id: 'turn-1' } } })}\n`);
  first.stdout.write(`${JSON.stringify({ method: 'turn/started', params: { turn: { id: 'turn-1' } } })}\n`);
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'second' }));
  await settle();

  first.stdout.write(`${JSON.stringify({
    method: 'turn/completed',
    params: { turn: { id: 'turn-1', status: 'completed' } },
  })}\n`);
  await settle();

  const runtime = session as unknown as { busy: boolean; activeTurnId: string | null };
  assert.equal(first.killed, true, 'the generation with an ambiguous mutating request must be retired');
  assert.equal(runtime.busy, true);
  assert.equal(runtime.activeTurnId, 'turn-2');
  session.dispose();
  assert.equal(second.killed, true);
});

/** The turn's own prompt as Codex records it, under the id it was sent with
 *  when the app-server keeps client ids. */
function recordTurnPrompt(proc: FakeCodexProcess, clientId: string | null): void {
  proc.stdout.write(`${JSON.stringify({ method: 'item/started', params: {
    threadId: 'thread-1', turnId: 'turn-1',
    item: { type: 'userMessage', id: 'u1', clientId, content: [{ type: 'text', text: 'prompt' }] },
  } })}\n`);
}

test('Codex Session keeps a timed-out follow-up for the turn to decide', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-steer-timeout-'));
  await runWithWindowId('steer-timeout-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('steer-timeout-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const proc = new FakeCodexProcess();
  proc.stdin.on('data', (chunk: Buffer) => {
    const req = JSON.parse(String(chunk)) as { id: number; method: string; params?: { clientUserMessageId?: string } };
    if (req.method === 'initialize') proc.stdout.write(`${JSON.stringify({ id: req.id, result: {} })}\n`);
    else if (req.method === 'model/list') proc.stdout.write(`${JSON.stringify({ id: req.id, result: { data: [] } })}\n`);
    else if (req.method === 'skills/list') proc.stdout.write(`${JSON.stringify({ id: req.id, result: { data: [] } })}\n`);
    else if (req.method === 'thread/start') proc.stdout.write(`${JSON.stringify({ id: req.id, result: { thread: { id: 'thread-1' } } })}\n`);
    else if (req.method === 'turn/start') {
      proc.stdout.write(`${JSON.stringify({ id: req.id, result: { turn: { id: 'turn-1' } } })}\n`);
      recordTurnPrompt(proc, req.params?.clientUserMessageId ?? null);
    }
    // ignore turn/steer
  });

  const session = new CodexSession(
    ws as unknown as WebSocket,
    'steer-timeout-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => proc as unknown as ChildProcessWithoutNullStreams,
    30,
  );
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();

  const runtime = session as unknown as { busy: boolean; activeTurnId: string | null };
  assert.equal(runtime.busy, true);
  assert.equal(runtime.activeTurnId, 'turn-1');

  ws.emit('message', JSON.stringify({ t: 'steer', id: 'steer-1', text: 'focus on tests' }));
  await new Promise((resolve) => setTimeout(resolve, 70));

  const results = () => ws.sent
    .map((item) => JSON.parse(item) as { t: string })
    .filter((event) => event.t === 'steer-result' || event.t === 'turn-end');
  // A request that timed out may still have reached the turn.
  assert.deepEqual(results(), []);
  assert.equal(runtime.busy, true);
  assert.equal(runtime.activeTurnId, 'turn-1');

  proc.stdout.write(`${JSON.stringify({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } })}\n`);
  await settle();
  assert.deepEqual(results(), [
    { t: 'steer-result', id: 'steer-1', ok: false, message: 'Codex did not read this before the turn ended.' },
    { t: 'turn-end', isError: false },
  ]);
  session.dispose();
});

test('Codex confirms a follow-up only when the turn records it, and hands back one it never read', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-steer-read-'));
  await runWithWindowId('steer-read-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('steer-read-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const proc = new FakeCodexProcess();
  const steered: string[] = [];
  let promptId = '';
  const notify = (method: string, params: unknown) => proc.stdout.write(`${JSON.stringify({ method, params })}\n`);
  proc.stdin.on('data', (chunk: Buffer) => {
    const req = JSON.parse(String(chunk)) as { id: number; method: string; params?: { clientUserMessageId?: string } };
    const reply = (result: unknown) => proc.stdout.write(`${JSON.stringify({ id: req.id, result })}\n`);
    if (req.method === 'initialize') reply({});
    else if (req.method === 'model/list' || req.method === 'skills/list') reply({ data: [] });
    else if (req.method === 'thread/start') reply({ thread: { id: 'thread-1' } });
    else if (req.method === 'turn/start') {
      promptId = req.params?.clientUserMessageId ?? '';
      reply({ turn: { id: 'turn-1' } });
      recordTurnPrompt(proc, promptId);
    } else if (req.method === 'turn/steer') {
      steered.push(req.params?.clientUserMessageId ?? '');
      reply({ turnId: 'turn-1' });
    }
  });
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'steer-read-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => proc as unknown as ChildProcessWithoutNullStreams,
  );
  t.after(() => session.dispose());
  session.begin();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'What is the weather today?' }));
  await settle();
  assert.ok(promptId, 'the turn\'s own prompt carries an id Codex can record it under');

  const results = () => ws.sent
    .map((item) => JSON.parse(item) as { t: string })
    .filter((event) => event.t === 'steer-result' || event.t === 'turn-end');
  ws.emit('message', JSON.stringify({ t: 'steer', id: 'city', text: 'Shanghai' }));
  ws.emit('message', JSON.stringify({ t: 'steer', id: 'unread', text: 'In Celsius' }));
  await settle();
  assert.equal(steered.length, 2);
  assert.ok(steered.every(Boolean), 'each follow-up carries the id Codex records it under');
  assert.deepEqual(results(), [], 'accepting a follow-up is not reading it');

  notify('item/started', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'userMessage', id: 'u2', clientId: steered[0], content: [{ type: 'text', text: 'Shanghai' }] } });
  await settle();
  assert.deepEqual(results(), [{ t: 'steer-result', id: 'city', ok: true }]);

  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await settle();
  assert.deepEqual(results(), [
    { t: 'steer-result', id: 'city', ok: true },
    { t: 'steer-result', id: 'unread', ok: false, message: 'Codex did not read this before the turn ended.' },
    { t: 'turn-end', isError: false },
  ]);
});

test('Codex holds a follow-up that arrives before the turn has its id, then steers it', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-steer-early-'));
  await runWithWindowId('steer-early-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('steer-early-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const proc = new FakeCodexProcess();
  const methods: string[] = [];
  let startTurn!: () => void;
  proc.stdin.on('data', (chunk: Buffer) => {
    const req = JSON.parse(String(chunk)) as { id: number; method: string; params?: { clientUserMessageId?: string } };
    methods.push(req.method);
    const reply = (result: unknown) => proc.stdout.write(`${JSON.stringify({ id: req.id, result })}\n`);
    if (req.method === 'initialize') reply({});
    else if (req.method === 'model/list' || req.method === 'skills/list') reply({ data: [] });
    else if (req.method === 'thread/start') reply({ thread: { id: 'thread-1' } });
    // A fresh app-server takes its time to start the first turn.
    else if (req.method === 'turn/start') startTurn = () => {
      reply({ turn: { id: 'turn-1' } });
      recordTurnPrompt(proc, req.params?.clientUserMessageId ?? null);
    };
    else if (req.method === 'turn/steer') reply({ turnId: 'turn-1' });
  });
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'steer-early-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => proc as unknown as ChildProcessWithoutNullStreams,
  );
  t.after(() => session.dispose());
  session.begin();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'What is the weather today?' }));
  await settle();
  ws.emit('message', JSON.stringify({ t: 'steer', id: 'city', text: 'Shanghai' }));
  await settle();
  assert.ok(!methods.includes('turn/steer'), 'nothing can steer a turn Codex has not named');
  assert.ok(!ws.sent.some((item) => (JSON.parse(item) as { t: string }).t === 'steer-result'));
  startTurn();
  await settle();
  assert.equal(methods.filter((method) => method === 'turn/steer').length, 1);
});

test('Codex confirms a follow-up on acceptance when the app-server drops client ids, and never hands it back', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-steer-noid-'));
  await runWithWindowId('steer-noid-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('steer-noid-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const proc = new FakeCodexProcess();
  let steers = 0;
  const notify = (method: string, params: unknown) => proc.stdout.write(`${JSON.stringify({ method, params })}\n`);
  proc.stdin.on('data', (chunk: Buffer) => {
    const req = JSON.parse(String(chunk)) as { id: number; method: string };
    const reply = (result: unknown) => proc.stdout.write(`${JSON.stringify({ id: req.id, result })}\n`);
    if (req.method === 'initialize') reply({});
    else if (req.method === 'model/list' || req.method === 'skills/list') reply({ data: [] });
    else if (req.method === 'thread/start') reply({ thread: { id: 'thread-1' } });
    else if (req.method === 'turn/start') {
      reply({ turn: { id: 'turn-1' } });
      // An older app-server ignores the id it was sent.
      recordTurnPrompt(proc, null);
    } else if (req.method === 'turn/steer') {
      steers += 1;
      reply({ turnId: 'turn-1' });
    }
  });
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'steer-noid-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => proc as unknown as ChildProcessWithoutNullStreams,
  );
  t.after(() => session.dispose());
  session.begin();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'What is the weather today?' }));
  await settle();

  const results = () => ws.sent
    .map((item) => JSON.parse(item) as { t: string })
    .filter((event) => event.t === 'steer-result' || event.t === 'turn-end');
  ws.emit('message', JSON.stringify({ t: 'steer', id: 'city', text: 'Shanghai' }));
  await settle();
  assert.equal(steers, 1);
  assert.deepEqual(results(), [{ t: 'steer-result', id: 'city', ok: true }]);

  notify('item/started', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'userMessage', id: 'u2', clientId: null, content: [{ type: 'text', text: 'Shanghai' }] } });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await settle();
  assert.deepEqual(results(), [
    { t: 'steer-result', id: 'city', ok: true },
    { t: 'turn-end', isError: false },
  ], 'a follow-up Codex may have read is never sent again');
});

test('Codex model compatibility recovery correlates metadata warnings with the rejected model', async (t) => {
  const model = 'gpt-6.1-sol';
  const rejection = JSON.stringify({ type: 'error', status: 400, error: {
    type: 'invalid_request_error',
    message: `The '${model}' model is not supported when using Codex with a ChatGPT account.`,
  } });
  const warning = (id: string) => `Model metadata for \`${id}\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.`;
  const cases = [
    { name: 'terminal notification', warning: warning(model), terminal: 'error', update: true },
    { name: 'failed completion', warning: warning(model), terminal: 'completed', update: true },
    { name: 'start rejection', warning: warning(model), terminal: 'rpc', update: true },
    { name: 'no metadata warning', terminal: 'error', update: false },
    { name: 'another model warning', warning: warning('another-model'), terminal: 'error', update: false },
    { name: 'service tier warning alone', warning: `Configured service tier \`priority\` is not advertised as supported for model \`${model}\` and will be omitted from requests.`, terminal: 'error', update: false },
    { name: 'unrelated failure', warning: warning(model), terminal: 'error', message: 'sandbox service offline', update: false },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-model-recovery-'));
      const windowId = 'model-recovery-window';
      await runWithWindowId(windowId, () => openProjectFolder(folder));
      const ws = new FakeWebSocket();
      const native = catalogProcess([{ id: model }], { threadModel: model,
        ...(scenario.terminal === 'rpc' ? { selectedTurnError: rejection } : {}),
      });
      const session = new CodexSession(
        ws as unknown as WebSocket, windowId,
        undefined, undefined, undefined, scenario.terminal === 'rpc' ? model : undefined, undefined, undefined,
        () => native.proc as unknown as ChildProcessWithoutNullStreams,
      );
      t.after(() => {
        session.dispose();
        runWithWindowId(windowId, () => clearCurrentFolder());
        fs.rmSync(folder, { recursive: true, force: true });
      });
      session.begin();
      await settle();
      if (scenario.warning) native.proc.stdout.write(`${JSON.stringify({ method: 'warning', params: { message: scenario.warning } })}\n`);
      await settle();
      const events = () => ws.sent.map((item) => JSON.parse(item));
      assert.deepEqual(events().filter((event) => event.t === 'error' || event.t === 'turn-end'), []);
      if (scenario.warning) assert.ok(events().some((event) => event.t === 'notice' && event.message === scenario.warning));

      ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
      await settle();
      const message = scenario.message ?? rejection;
      if (scenario.terminal === 'error') emitCodexError(native.proc, 'turn-1', message, false);
      if (scenario.terminal !== 'rpc') emitCodexTurnCompleted(native.proc, 'turn-1', 'failed', message);
      await settle();

      assert.deepEqual(events().filter((event) => event.t === 'error'), [{
        t: 'error', message,
        ...(scenario.update ? { failure: { kind: 'runtime-outdated' } } : {}),
      }]);
      assert.deepEqual(events().filter((event) => event.t === 'turn-end'), [{ t: 'turn-end', isError: true }]);
      assert.equal(native.requests.filter((request) => request.method === 'turn/start').length, 1);
      assert.equal(ws.readyState, 1);
    });
  }
});

test('Codex Session failed turn completed with message preserves it', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-err-preserve-'));
  await runWithWindowId('err-preserve-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('err-preserve-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const native = catalogProcess();
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'err-preserve-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => native.proc as unknown as ChildProcessWithoutNullStreams,
  );
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();

  emitCodexTurnCompleted(native.proc, 'turn-1', 'failed', 'sandbox service offline');
  await settle();

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string; isError?: boolean });
  assert.deepEqual(events.filter((event) => event.t === 'error'), [
    { t: 'error', message: 'sandbox service offline' },
  ]);
  assert.deepEqual(events.filter((event) => event.t === 'turn-end'), [
    { t: 'turn-end', isError: true },
  ]);
  session.dispose();
});

test('Codex Session suppresses successful automatic approval reviews but preserves actionable native warnings', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-notice-'));
  await runWithWindowId('notice-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('notice-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const native = catalogProcess();
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'notice-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => native.proc as unknown as ChildProcessWithoutNullStreams,
  );
  session.begin();
  await settle();

  assert.deepEqual(
    (native.requests.find((request) => request.method === 'initialize')?.params.capabilities as Record<string, unknown>)
      ?.optOutNotificationMethods,
    ['guardianWarning'],
    'the structured auto-review event replaces the duplicate prose summary',
  );
  native.proc.stdout.write(`${JSON.stringify({
    method: 'item/autoApprovalReview/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-1',
      review: {
        status: 'approved',
        riskLevel: 'low',
        userAuthorization: 'high',
        rationale: 'The user explicitly requested this reversible documentation edit.',
      },
    },
  })}\n`);
  native.proc.stdout.write(`${JSON.stringify({
    method: 'item/autoApprovalReview/completed',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-1',
      review: {
        status: 'denied',
        riskLevel: 'high',
        userAuthorization: 'low',
        rationale: 'The requested action could remove unrelated files.',
      },
    },
  })}\n`);
  native.proc.stdout.write(`${JSON.stringify({
    method: 'guardianWarning',
    params: {
      threadId: 'thread-1',
      message: 'Legacy automatic approval review denied an unsafe action.',
    },
  })}\n`);
  native.proc.stdout.write(`${JSON.stringify({
    method: 'warning',
    params: {
      threadId: 'thread-1',
      message: 'Skill descriptions were shortened to fit the skills context budget.',
    },
  })}\n`);
  native.proc.stdout.write(`${JSON.stringify({
    method: 'configWarning',
    params: {
      summary: 'Configuration needs attention.',
      details: 'One setting was ignored.',
    },
  })}\n`);
  await settle();

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string });
  assert.deepEqual(events.filter((event) => event.t === 'notice'), [
    { t: 'notice', message: 'Automatic approval blocked an action.\n\nThe requested action could remove unrelated files.' },
    { t: 'notice', message: 'Legacy automatic approval review denied an unsafe action.' },
    { t: 'notice', message: 'Skill descriptions were shortened to fit the skills context budget.' },
    { t: 'notice', message: 'Configuration needs attention.\n\nOne setting was ignored.' },
  ]);
  assert.deepEqual(events.filter((event) => event.t === 'error'), []);
  session.dispose();
});

test('Codex Session classified turn failure carries its failure kind', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-err-kind-'));
  await runWithWindowId('err-kind-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('err-kind-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const native = catalogProcess();
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'err-kind-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => native.proc as unknown as ChildProcessWithoutNullStreams,
  );
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();

  emitCodexTurnCompleted(native.proc, 'turn-1', 'failed', '401 Unauthorized: token expired');
  await settle();

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string; failure?: unknown });
  assert.deepEqual(events.filter((event) => event.t === 'error'), [
    { t: 'error', message: '401 Unauthorized: token expired', failure: { kind: 'auth-expired' } },
  ]);
  session.dispose();
});

test('Codex Session failed turn completed without message uses fallback', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-err-fallback-'));
  await runWithWindowId('err-fallback-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('err-fallback-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const native = catalogProcess();
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'err-fallback-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => native.proc as unknown as ChildProcessWithoutNullStreams,
  );
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();

  emitCodexTurnCompleted(native.proc, 'turn-1', 'failed');
  await settle();

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string; isError?: boolean });
  assert.deepEqual(events.filter((event) => event.t === 'error'), [
    { t: 'error', message: 'Codex failed before completing the turn.' },
  ]);
  assert.deepEqual(events.filter((event) => event.t === 'turn-end'), [
    { t: 'turn-end', isError: true },
  ]);
  session.dispose();
});

test('Codex Session failed turn completed with a blank message uses fallback', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-err-blank-'));
  await runWithWindowId('err-blank-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('err-blank-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const native = catalogProcess();
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'err-blank-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => native.proc as unknown as ChildProcessWithoutNullStreams,
  );
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();

  emitCodexTurnCompleted(native.proc, 'turn-1', 'failed', '   ');
  await settle();

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string; isError?: boolean });
  assert.deepEqual(events.filter((event) => event.t === 'error'), [
    { t: 'error', message: 'Codex failed before completing the turn.' },
  ]);
  assert.deepEqual(events.filter((event) => event.t === 'turn-end'), [
    { t: 'turn-end', isError: true },
  ]);
  session.dispose();
});

test('Codex Session error with willRetry: true stays active through successful completion', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-willretry-true-'));
  await runWithWindowId('willretry-true-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('willretry-true-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const native = catalogProcess();
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'willretry-true-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => native.proc as unknown as ChildProcessWithoutNullStreams,
  );
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();

  emitCodexError(native.proc, 'turn-1', 'transient rate limit', true);
  await settle();

  const runtime = session as unknown as { busy: boolean };
  let events = ws.sent.map((item) => JSON.parse(item) as { t: string; state?: string; message?: string; isError?: boolean });
  assert.deepEqual(events.filter((event) => event.t === 'error'), []);
  assert.deepEqual(events.filter((event) => event.t === 'turn-end'), []);
  assert.deepEqual(events.filter((event) => event.t === 'turn-status'), [
    { t: 'turn-status', state: 'retrying', message: 'Rate limited.' },
  ]);
  assert.equal(runtime.busy, true);

  emitCodexTurnCompleted(native.proc, 'turn-1', 'completed');
  await settle();

  events = ws.sent.map((item) => JSON.parse(item) as { t: string; isError?: boolean });
  assert.deepEqual(events.filter((event) => event.t === 'error'), []);
  assert.deepEqual(events.filter((event) => event.t === 'turn-end'), [
    { t: 'turn-end', isError: false },
  ]);
  assert.equal(runtime.busy, false);
  session.dispose();
});

test('Codex Session terminal errors settle only their matching active turn once', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-willretry-false-'));
  await runWithWindowId('willretry-false-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('willretry-false-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const native = catalogProcess(undefined, { turnIds: ['turn-1', 'turn-2'] });
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'willretry-false-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => native.proc as unknown as ChildProcessWithoutNullStreams,
  );
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();

  emitCodexError(native.proc, 'turn-1', 'fatal crash', false);
  await settle();

  let events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string; isError?: boolean });
  assert.deepEqual(events.filter((event) => event.t === 'error'), [
    { t: 'error', message: 'fatal crash' },
  ]);
  assert.deepEqual(events.filter((event) => event.t === 'turn-end'), [
    { t: 'turn-end', isError: true },
  ]);

  ws.sent = [];
  emitCodexError(native.proc, 'turn-1', 'fatal crash', false);
  emitCodexTurnCompleted(native.proc, 'turn-1', 'failed', 'fatal crash');
  await settle();

  events = ws.sent.map((item) => JSON.parse(item) as { t: string });
  assert.deepEqual(events.filter((event) => event.t === 'error' || event.t === 'turn-end'), []);

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'next turn' }));
  await settle();

  const runtime = session as unknown as { busy: boolean; activeTurnId: string | null };
  assert.equal(runtime.busy, true);
  assert.equal(runtime.activeTurnId, 'turn-2');

  ws.sent = [];
  emitCodexError(native.proc, 'turn-1', 'late fatal crash', false);
  emitCodexTurnCompleted(native.proc, 'turn-1', 'failed', 'late fatal crash');
  await settle();

  events = ws.sent.map((item) => JSON.parse(item) as { t: string });
  assert.deepEqual(events.filter((event) => event.t === 'error' || event.t === 'turn-end'), []);
  assert.equal(runtime.busy, true);
  assert.equal(runtime.activeTurnId, 'turn-2');

  emitCodexTurnCompleted(native.proc, 'turn-2', 'completed');
  await settle();

  events = ws.sent.map((item) => JSON.parse(item) as { t: string; isError?: boolean });
  assert.deepEqual(events.filter((event) => event.t === 'error'), []);
  assert.deepEqual(events.filter((event) => event.t === 'turn-end'), [
    { t: 'turn-end', isError: false },
  ]);
  session.dispose();
});

test('Codex Session retains a terminal error received before its turn/start continuation', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-early-terminal-'));
  await runWithWindowId('early-terminal-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('early-terminal-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const native = catalogProcess();
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'early-terminal-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => native.proc as unknown as ChildProcessWithoutNullStreams,
  );
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  native.proc.stdout.write(`${JSON.stringify({ method: 'error', params: {
    threadId: 'thread-1', turnId: 'turn-1', willRetry: false, error: { message: 'early fatal crash' },
  } })}\n`);
  await settle();

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string; isError?: boolean });
  assert.deepEqual(events.filter((event) => event.t === 'error'), [{ t: 'error', message: 'early fatal crash' }]);
  assert.deepEqual(events.filter((event) => event.t === 'turn-end'), [{ t: 'turn-end', isError: true }]);
  session.dispose();
});

test('Codex Session user interruption stays non-error across terminal notification forms', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-cancel-'));
  await runWithWindowId('cancel-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('cancel-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const native = catalogProcess(undefined, { turnIds: ['turn-1', 'turn-2'] });
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'cancel-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => native.proc as unknown as ChildProcessWithoutNullStreams,
  );
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();

  ws.emit('message', JSON.stringify({ t: 'interrupt' }));
  await settle();

  emitCodexTurnCompleted(native.proc, 'turn-1', 'interrupted');
  await settle();

  let events = ws.sent.map((item) => JSON.parse(item) as { t: string; isError?: boolean });
  assert.deepEqual(events.filter((event) => event.t === 'error'), []);
  assert.deepEqual(events.filter((event) => event.t === 'turn-end'), [
    { t: 'turn-end', isError: false },
  ]);

  ws.sent = [];
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'try again' }));
  await settle();
  ws.emit('message', JSON.stringify({ t: 'interrupt' }));
  await settle();

  emitCodexError(native.proc, 'turn-2', 'turn interrupted', false);
  await settle();

  events = ws.sent.map((item) => JSON.parse(item) as { t: string; isError?: boolean });
  assert.deepEqual(events.filter((event) => event.t === 'error'), []);
  assert.deepEqual(events.filter((event) => event.t === 'turn-end'), [
    { t: 'turn-end', isError: false },
  ]);

  session.dispose();
});

test('Codex Session treats an already-idle interrupt rejection as a completed stop', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-already-idle-'));
  await runWithWindowId('already-idle-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('already-idle-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const native = catalogProcess(undefined, { interruptError: 'no active turn to interrupt' });
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'already-idle-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => native.proc as unknown as ChildProcessWithoutNullStreams,
  );
  session.begin();
  await settle();

  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();
  ws.sent = [];

  ws.emit('message', JSON.stringify({ t: 'interrupt' }));
  await settle();

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string; isError?: boolean });
  assert.deepEqual(events.filter((event) => event.t === 'error'), []);
  assert.deepEqual(events.filter((event) => event.t === 'turn-end'), [{ t: 'turn-end', isError: false }]);
  const runtime = session as unknown as { busy: boolean; activeTurnId: string | null };
  assert.equal(runtime.busy, false);
  assert.equal(runtime.activeTurnId, null);
  session.dispose();
});

test('Codex Session keeps other interrupt rejections visible', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-interrupt-failure-'));
  await runWithWindowId('interrupt-failure-window', () => openProjectFolder(folder));
  t.after(() => {
    runWithWindowId('interrupt-failure-window', () => clearCurrentFolder());
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const ws = new FakeWebSocket();
  const native = catalogProcess(undefined, { interruptError: 'interrupt transport unavailable' });
  const session = new CodexSession(
    ws as unknown as WebSocket,
    'interrupt-failure-window',
    undefined, undefined, undefined, undefined, undefined, undefined,
    () => native.proc as unknown as ChildProcessWithoutNullStreams,
  );
  session.begin();
  await settle();
  ws.emit('message', JSON.stringify({ t: 'prompt', text: 'hello' }));
  await settle();
  ws.sent = [];

  ws.emit('message', JSON.stringify({ t: 'interrupt' }));
  await settle();

  const events = ws.sent.map((item) => JSON.parse(item) as { t: string; message?: string });
  assert.deepEqual(events.filter((event) => event.t === 'error'), [
    { t: 'error', message: 'interrupt transport unavailable' },
  ]);
  assert.deepEqual(events.filter((event) => event.t === 'turn-end'), []);
  assert.equal((session as unknown as { busy: boolean }).busy, true);
  session.dispose();
});

test('Codex forwards which model and level run by default and drops hidden entries', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-catalog-default-'));
  await runWithWindowId('catalog-default-window', () => openProjectFolder(folder));
  t.after(() => { runWithWindowId('catalog-default-window', () => clearCurrentFolder()); fs.rmSync(folder, { recursive: true, force: true }); });
  const ws = new FakeWebSocket();
  const native = catalogProcess([
    { id: 'newest', displayName: 'Newest', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
    // A declared default the model cannot run is not repeated as one.
    { id: 'odd', displayName: 'Odd', isDefault: false, defaultReasoningEffort: 'max', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
    { id: 'retired', displayName: 'Retired', hidden: true },
  ]);
  const session = new CodexSession(ws as unknown as WebSocket, 'catalog-default-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
  session.begin();
  await settle();

  const models = ws.sent
    .map((item) => JSON.parse(item) as { t: string; models?: Array<Record<string, unknown>> })
    .find((event) => event.t === 'models')?.models;
  assert.deepEqual(models, [
    { id: 'newest', label: 'Newest', supportedEfforts: ['low', 'medium'], defaultEffort: 'medium', isDefault: true },
    { id: 'odd', label: 'Odd', supportedEfforts: ['low'] },
  ]);
  session.dispose();
});


test('Codex startup refusals retain actionable classification and invalidate refused sign-in', async (t) => {
  const { agentBootstrapCoordinator } = await import('../agent-runtime-installer.ts');
  for (const [message, kind, signIns] of [
    ['workspace routing discovery unauthorized (401)', 'auth-expired', 1],
    ['Run codex update', 'runtime-outdated', 0],
  ] as const) await t.test(kind, async (t) => {
    const requireSignIn = t.mock.method(agentBootstrapCoordinator, 'requireSignIn', () => undefined);
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-startup-refusal-'));
    await runWithWindowId('startup-refusal-window', () => openProjectFolder(folder));
    const native = catalogProcess([], { initializeError: message });
    const ws = new FakeWebSocket();
    const session = new CodexSession(ws as unknown as WebSocket, 'startup-refusal-window', undefined, undefined, undefined, undefined, undefined, undefined, () => native.proc as unknown as ChildProcessWithoutNullStreams);
    t.after(() => {
      session.dispose();
      runWithWindowId('startup-refusal-window', () => clearCurrentFolder());
      fs.rmSync(folder, { recursive: true, force: true });
    });
    session.begin();
    await settle();
    const events = ws.sent.map(value => JSON.parse(value));
    assert.equal(events.some(event => event.t === 'ready'), false);
    assert.deepEqual(events.filter(event => event.t === 'exit'), [{ t: 'exit', message, failure: { kind } }]);
    assert.equal(requireSignIn.mock.callCount(), signIns);
  });
});

test('Codex forward-compatibility: preserves unknown permission keys, tolerates cancelled status, and falls back on initialize param rejection', async () => {
  const { requestedPermissions } = await import('../codex-approval.ts');
  const { codexTurnStatus } = await import('../codex-protocol.ts');
  const { connectCodexAppServer } = await import('../codex-rpc-transport.ts');

  assert.deepEqual(requestedPermissions({
    permissions: { network: { enabled: true }, clipboard: { read: true }, disabled: false },
  }), {
    network: { enabled: true },
    clipboard: { read: true },
  });
  assert.equal(codexTurnStatus('cancelled'), 'interrupted');
  assert.equal(codexTurnStatus('canceled'), 'interrupted');
  assert.equal(codexTurnStatus('error'), 'failed');

  // Verify initialize retries with minimal payload if experimental capability fields are rejected.
  const proc = new FakeCodexProcess();
  const seenParams: Array<Record<string, unknown>> = [];
  proc.stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as { jsonrpc?: string; id: number; method: string; params: Record<string, unknown> };
      assert.equal(msg.jsonrpc, '2.0');
      seenParams.push(msg.params);
      if (seenParams.length === 1) {
        proc.stdout.write(`${JSON.stringify({ id: msg.id, error: { code: -32602, message: 'unknown field `requestAttestation`' } })}\n`);
      } else {
        proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { userAgent: 'codex/next' } })}\n`);
      }
    }
  });
  const connection = connectCodexAppServer(proc as unknown as ChildProcessWithoutNullStreams);
  const initialized = await connection.initialize();
  assert.deepEqual(initialized, { userAgent: 'codex/next' });
  assert.equal(seenParams.length, 2);
  assert.equal('requestAttestation' in (seenParams[0]?.capabilities as Record<string, unknown>), true);
  assert.deepEqual(seenParams[1]?.capabilities, { experimentalApi: true });
  connection.close();
});

test('Codex retries thread/resume once on transient active-writer conflict and explains persistent conflicts', async (t) => {
  for (const persistent of [false, true]) await t.test(persistent ? 'persistent conflict' : 'transient conflict recovers', async (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-writer-retry-'));
    await runWithWindowId('writer-retry-window', () => openProjectFolder(folder));
    let resumeAttempts = 0;
    const proc = new FakeCodexProcess();
    proc.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        const req = JSON.parse(line) as { id?: number; method: string; params?: { threadId?: string } };
        if (req.id == null) continue;
        if (req.method === 'initialize') {
          proc.stdout.write(`${JSON.stringify({ id: req.id, result: { userAgent: 'codex/test' } })}\n`);
        } else if (req.method === 'model/list' || req.method === 'skills/list') {
          proc.stdout.write(`${JSON.stringify({ id: req.id, result: { data: [] } })}\n`);
        } else if (req.method === 'thread/resume') {
          resumeAttempts += 1;
          if (persistent || resumeAttempts === 1) {
            proc.stdout.write(`${JSON.stringify({ id: req.id, error: { code: -32600, message: `thread ${req.params?.threadId} already has an active writer` } })}\n`);
          } else {
            proc.stdout.write(`${JSON.stringify({ id: req.id, result: { thread: { id: req.params?.threadId, cwd: folder } } })}\n`);
          }
        }
      }
    });
    const ws = new FakeWebSocket();
    const session = new CodexSession(
      ws as unknown as WebSocket,
      'writer-retry-window',
      undefined,
      'thread-conflict-1',
      undefined,
      undefined,
      folder,
      undefined,
      () => proc as unknown as ChildProcessWithoutNullStreams,
      undefined,
      10,
    );
    t.after(() => {
      session.dispose();
      runWithWindowId('writer-retry-window', () => clearCurrentFolder());
      fs.rmSync(folder, { recursive: true, force: true });
    });
    session.begin();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const events = ws.sent.map(value => JSON.parse(value));
      if (events.some(event => event.t === 'ready' || event.t === 'exit')) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const events = ws.sent.map(value => JSON.parse(value));
    assert.equal(resumeAttempts, 2);
    if (persistent) {
      const exit = events.find(event => event.t === 'exit');
      assert.ok(exit, 'persistent active writer should exit cleanly with guidance');
      assert.match(exit.message, /currently in use by another Codex process/i);
    } else {
      assert.equal(events.some(event => event.t === 'ready'), true);
      assert.equal(events.some(event => event.t === 'exit'), false);
    }
  });
});
