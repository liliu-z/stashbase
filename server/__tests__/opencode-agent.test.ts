import './isolated-home.ts';
import assert from 'node:assert/strict';
import { EventEmitter, on } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import type { Event } from '@opencode-ai/sdk';
import type { WebSocket } from 'ws';
import {
  blocksForMessage,
  OpenCodeEventTranslator,
  OpenCodePanelSession,
  openCodeSessionHasContent,
  sessionMessagesToBlocks,
} from '../opencode-agent.ts';
import { buildOpenCodeConfig, safeOpenCodeInheritedEnvironment, type OpenCodeSessionRuntime } from '../opencode-runtime.ts';
import { composeAgentRuntimeInstructions } from '../agent-runtime-instructions.ts';
import { agentProcessExitDiagnostic, ownAgentProcess, retireAgentProcess } from '../agent-process.ts';
import { waitForOpenCodeServer, retryOpenCodeHistoryStartup, retireFailedOpenCode } from '../opencode-startup.ts';
import { PassThrough } from 'node:stream';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { errorDiagnostic } from '../error-diagnostics.ts';
import { agentCliPath } from '../agent-cli.ts';
import type { HostedAgentTurnModel } from '../hosted-agent-broker.ts';
import type { HostedAgentProfile } from '../hosted-agent-models.ts';
import type { AgentAccessMode } from '../../shared/agent-runtime.ts';
import { DIRECTORY_LINK } from './filesystem-links.ts';
import { openAgentSocket, reattachAgentSocket, type AgentRuntimeSocket } from '../agent-socket-continuity.ts';
import { attachAgentDiagnostics } from '../error-reporting.ts';
import { telemetry } from '../telemetry.ts';
import { AGENT_REATTACH_GRACE_MS } from '../../shared/protocols/websocket/agent-session.ts';
import { PROJECT_APPROVAL_TIMEOUT_MS } from '../agent-project-approval.ts';

function modeHarness(access: AgentAccessMode, folder = '/workspace', nativeStart = true, abortFailure = false, diagnostic?: () => unknown,
  review?: (signal?: AbortSignal) => Promise<string>, abort?: () => Promise<void>,
  acknowledgePermission?: (id: string) => Promise<void>, attach?: (ws: WebSocket) => AgentRuntimeSocket,
  dispatch?: () => Promise<void>) {
  const ws = new FakeWebSocket();
  const feed = new EventEmitter();
  const prompts: Array<{ agent: string }> = [];
  const replies: Array<{ path: { permissionID: string }; body: { response: string } }> = [];
  const socket = ws as unknown as WebSocket;
  const session = new OpenCodePanelSession(attach?.(socket) ?? socket, {
    windowId: 'mode-window', folder, access,
  }, {
    async client(directory) {
      return {
        event: { subscribe: async ({ signal }: { signal: AbortSignal }) => ({
          stream: (async function* () {
            for await (const [event] of on(feed, 'event', { signal })) yield event;
          })(),
        }) },
        session: {
          create: async () => ({ data: { id: 'mode-session', title: 'New Chat', directory } }),
          promptAsync: async ({ body }: { body: { agent: string } }) => {
            prompts.push(body);
            await dispatch?.();
            if (nativeStart) feed.emit('event', { type: 'session.status', properties: { sessionID: 'mode-session', status: { type: 'busy' } } });
            return { data: true };
          },
          abort: async () => { if (abortFailure) throw new Error('Abort transport failed'); await abort?.(); return { data: true }; },
        },
        postSessionIdPermissionsPermissionId: async (reply: typeof replies[number]) => {
          replies.push(reply);
          await acknowledgePermission?.(reply.path.permissionID);
          return { data: true };
        },
      } as never;
    },
    models: async () => [],
    ...(diagnostic ? { diagnostic } : {}),
    beginTurn: () => {}, endTurn: () => {},
    onExit: () => () => {}, close: async () => {},
  });
  return { ws, feed, session, prompts, replies,
    send: (event: unknown) => ws.emit('message', Buffer.from(JSON.stringify(event))),
    events: () => ws.sent.map(value => JSON.parse(value)),
  };
}

class FakeWebSocket extends EventEmitter {
  OPEN = 1;
  readyState = this.OPEN;
  sent: string[] = [];

  send(value: string): void { this.sent.push(value); }
  close(): void {
    this.readyState = 3;
    this.emit('close');
  }
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

const reconnectBinding = { agent: 'stashbase', folder: '/workspace', windowId: 'mode-window' };

function resumableTurn() {
  let aborts = 0;
  const harness = modeHarness('auto', '/workspace', true, false, undefined, undefined, async () => { aborts++; }, undefined, (ws) => {
    const socket = openAgentSocket(ws, reconnectBinding);
    attachAgentDiagnostics(socket, 'stashbase');
    return socket;
  });
  return { ...harness, aborts: () => aborts };
}

test('an abnormal window disconnect preserves the OpenCode turn and replays only missed frames', async (t) => {
  const harness = resumableTurn();
  const turnId = '3b909c21-964f-4b12-a8f3-0d53131263ac';
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Finish the current draft', telemetryTurnId: turnId });
  await settle();
  assert.equal(harness.prompts.length, 1);
  assert.ok(harness.events().some((frame) => frame.event?.t === 'turn-start'));
  const ticket = harness.events()[0].ticket;
  const after = harness.events().at(-1).sequence;

  harness.ws.readyState = 3;
  harness.ws.emit('close', 1006, Buffer.alloc(0));
  await settle();
  assert.equal(harness.aborts(), 0, 'losing the window transport must not abort the native turn immediately');

  const part = { type: 'text', id: 'reply-part', sessionID: 'mode-session', messageID: 'reply', text: '', time: { start: 1 } };
  harness.feed.emit('event', { type: 'message.part.updated', properties: { part } });
  harness.feed.emit('event', { type: 'message.part.delta', properties: {
    sessionID: part.sessionID, messageID: part.messageID, partID: part.id, field: 'text', delta: 'Finished while offline.',
  } });
  harness.feed.emit('event', { type: 'session.idle', properties: { sessionID: 'mode-session' } });
  await settle();
  assert.equal(harness.events().at(-1).sequence, after, 'the dropped socket received no more frames');
  const otherWindow = new FakeWebSocket();
  reattachAgentSocket(otherWindow as unknown as WebSocket, { ...reconnectBinding, windowId: 'other' }, { ticket, after });
  assert.deepEqual(otherWindow.sent.map((message) => JSON.parse(message)), [{ t: 'reconnect-expired' }]);
  const resumed = new FakeWebSocket();
  reattachAgentSocket(resumed as unknown as WebSocket, reconnectBinding, { ticket, after });
  assert.deepEqual(resumed.sent.map((message) => JSON.parse(message)), [
    { t: 'reattached', through: after + 2, receivedTurnId: turnId },
    { t: 'stream', sequence: after + 1, event: { t: 'text', delta: 'Finished while offline.' } },
    { t: 'stream', sequence: after + 2, event: { t: 'turn-end', isError: false } },
  ]);
  assert.equal(harness.aborts(), 0);
  assert.equal(harness.prompts.length, 1, 'reattachment never resends the prompt');
});

test('an abandoned OpenCode turn expires and records one interruption after its socket drop', async (t) => {
  const captured: Array<Record<string, unknown>> = [];
  const outcomes: unknown[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: Record<string, unknown>) => captured.push(event));
  t.mock.method(telemetry, 'observeTurn', (_id: string, event: { outcome?: string }) => { if (event.outcome) outcomes.push(event.outcome); });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const harness = resumableTurn();
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Finish the current draft', telemetryTurnId: '3b909c21-964f-4b12-a8f3-0d53131263ac' });
  await settle();
  const ticket = harness.events()[0].ticket;
  const after = harness.events().at(-1).sequence;
  harness.ws.emit('error', Object.assign(new Error('transport lost'), { code: 'ECONNRESET' }));
  harness.ws.readyState = 3;
  harness.ws.emit('close', 1006, Buffer.alloc(0));
  t.mock.timers.tick(AGENT_REATTACH_GRACE_MS - 1);
  assert.equal(harness.aborts(), 0);
  assert.deepEqual(outcomes, []);
  t.mock.timers.tick(1);
  assert.equal(harness.aborts(), 1);
  assert.deepEqual(outcomes, ['interrupted']);
  const closure = captured.filter((event) => event.event === 'agent_connection_closed');
  assert.equal(closure.length, 1);
  assert.match(JSON.stringify(closure[0]), /"close_reason":"socket_error"/);
  assert.match(JSON.stringify(closure[0]), /"socket_error_code":"ECONNRESET"/);
  const resumed = new FakeWebSocket();
  reattachAgentSocket(resumed as unknown as WebSocket, reconnectBinding, { ticket, after });
  assert.deepEqual(resumed.sent.map((message) => JSON.parse(message)), [{ t: 'reconnect-expired' }]);
});

test('OpenCode startup exit retains its code or signal and bounded stderr', async (t) => {
  for (const killed of [false, true]) {
    const child = spawn(process.execPath, ['-e', "require('fs').writeSync(2, 'startup failure token=private-secret'); " +
      (killed ? 'setInterval(() => {}, 1000)' : 'process.exit(7)')], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { child.kill('SIGKILL'); });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    const waiting = waitForOpenCodeServer(child, 12345, agentProcessExitDiagnostic(child));
    if (killed) child.stderr.once('data', () => child.kill('SIGKILL'));
    await assert.rejects(waiting, error => {
      const diagnostic = errorDiagnostic(error);
      assert.match(diagnostic.message, /during startup/);
      if (!killed) assert.equal(diagnostic.exit_code, 7);
      else assert.equal(diagnostic.signal, 'SIGKILL');
      assert.match(diagnostic.stderr!, /startup failure/);
      assert.doesNotMatch(JSON.stringify(diagnostic), /private-secret/);
      return true;
    });
    await closed;
  }
});

test('OpenCode startup timeout preserves separate redacted output and releases every startup listener', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() }) as unknown as ChildProcessByStdio<null, Readable, Readable>;
  const diagnostic = agentProcessExitDiagnostic(child);
  let firstOutput = 0;
  const waiting = waitForOpenCodeServer(child, 12345, diagnostic, { timeoutMs: 10, onFirstOutput: () => firstOutput++ });
  (child.stdout as PassThrough).write('preparing state\n');
  (child.stderr as PassThrough).write('database busy token=SECRET\n');
  await assert.rejects(waiting, error => {
    const captured = errorDiagnostic(error);
    assert.equal(captured.code, 'OPENCODE_START_TIMEOUT');
    assert.match(captured.stdout!, /preparing state/);
    assert.match(captured.stderr!, /database busy/);
    assert.doesNotMatch(JSON.stringify(captured), /SECRET/);
    return true;
  });
  assert.equal(firstOutput, 1);
  assert.equal(child.stdout.listenerCount('data'), 0);
  assert.equal(child.stderr.listenerCount('data'), 1, 'only the lifetime stderr tail remains');
  assert.equal(child.listenerCount('error'), 0);
  assert.equal(child.listenerCount('exit'), 0);
});

test('OpenCode readiness waits for the complete stdout address and removes listeners on success or refusal', async () => {
  for (const port of [12345, 12346]) {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() }) as unknown as ChildProcessByStdio<null, Readable, Readable>;
    let ready = false;
    const waiting = waitForOpenCodeServer(child, 12345, agentProcessExitDiagnostic(child));
    void waiting.then(() => { ready = true; }, () => {});
    (child.stderr as PassThrough).write('opencode server listening on http://127.0.0.1:12345\n');
    (child.stdout as PassThrough).write('opencode server listening on http://127.0.0.1:123');
    await settle();
    assert.equal(ready, false);
    (child.stdout as PassThrough).write(`${String(port).slice(3)}\n`);
    if (port === 12345) assert.equal(await waiting, 'http://127.0.0.1:12345');
    else await assert.rejects(waiting, /unexpected address/);
    assert.equal(child.stdout.listenerCount('data'), 0);
    assert.equal(child.listenerCount('exit'), 0);
  }
});

test('history startup retry cannot overtake retirement of the failed real child', async (t) => {
  const child = ownAgentProcess(spawn(process.execPath, ['-e', `
    process.on('SIGTERM', () => setTimeout(() => process.exit(0), 50));
    process.stderr.write('fixture ready'); setInterval(() => {}, 1000);
  `], { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }));
  t.after(() => retireAgentProcess(child));
  await new Promise<void>(resolve => child.stderr.once('data', () => resolve()));
  let closed = false;
  child.once('close', () => { closed = true; });
  const attempts: number[] = [];
  const result = await retryOpenCodeHistoryStartup(async attempt => {
    attempts.push(attempt);
    if (attempt === 0) {
      try { await waitForOpenCodeServer(child, 12345, agentProcessExitDiagnostic(child), { timeoutMs: 10 }); }
      catch (error) { return retireFailedOpenCode(child, error); }
    }
    assert.equal(closed, true, 'the first process and its pipes must have closed');
    return 'history readable';
  }, () => false);
  assert.equal(result, 'history readable');
  assert.deepEqual(attempts, [0, 1]);
});

test('history startup retry is bounded and excludes cancellation, cleanup and prerequisite failures', async () => {
  for (const [code, cancelled, count] of [
    ['OPENCODE_START_TIMEOUT', false, 2], ['AGENT_PROCESS_EXIT', false, 2],
    ['OPENCODE_START_TIMEOUT', true, 1], ['OPENCODE_CLEANUP_FAILED', false, 1], ['ENOENT', false, 1],
  ] as const) {
    let attempts = 0;
    const error = Object.assign(new Error(code), { code });
    await assert.rejects(retryOpenCodeHistoryStartup(async () => { attempts++; throw error; }, () => cancelled), error);
    assert.equal(attempts, count);
  }
});

test('Stop retires attachment preparation before another turn and does not report a cancelled read failure', async (t) => {
  const harness = modeHarness('auto');
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Read this', attachments: ['/unregistered/secret.txt'] });
  harness.send({ t: 'interrupt' });
  await settle();
  assert.equal(harness.prompts.length, 0);
  assert.equal(harness.events().some(event => event.t === 'error'), false);
  assert.ok(harness.events().some(event => event.t === 'turn-end'));
  harness.send({ t: 'prompt', text: 'Continue without the attachment' });
  await settle();
  assert.equal(harness.prompts.length, 1);
});

test('a failed Stop reports its cause and releases the Default turn for retry', async (t) => {
  const harness = modeHarness('auto', '/workspace', false, true);
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Start work' });
  await settle();
  harness.send({ t: 'interrupt' });
  await settle();
  assert.equal(harness.session.turnInFlight(), false);
  assert.ok(harness.events().some(event => event.t === 'error' && /Abort transport failed/.test(event.message)));
  harness.send({ t: 'prompt', text: 'Try another task' });
  await settle();
  assert.equal(harness.prompts.length, 2);
});

test('a stray native busy after Stop is aborted and never opens or fails a turn', async (t) => {
  let aborts = 0;
  const harness = modeHarness('auto', '/workspace', true, false, undefined, undefined, async () => { aborts++; });
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Start work' });
  await settle();
  assert.equal(harness.prompts.length, 1);
  harness.send({ t: 'interrupt' });
  await settle();
  assert.equal(harness.session.turnInFlight(), false);
  const before = harness.events().length;
  harness.feed.emit('event', { type: 'session.status', properties: { sessionID: 'mode-session', status: { type: 'busy' } } });
  await settle();
  assert.equal(harness.session.turnInFlight(), false, 'the stray busy must not open a turn');
  assert.equal(harness.events().length, before, 'the stray busy must not reach the UI');
  assert.equal(aborts, 2, 'Stop and the stray busy each abort the native run');
  assert.equal(harness.prompts.length, 1, 'the stray busy never sends another prompt');
  harness.feed.emit('event', { type: 'session.status', properties: { sessionID: 'mode-session', status: { type: 'busy' } } });
  await settle();
  assert.equal(aborts, 2, 'one stray run aborts once, not on every busy');
  assert.equal(harness.events().length, before);
  for (const error of [
    { name: 'MessageAbortedError', data: { message: 'Aborted' } },
    { name: 'UnknownError', data: { message: JSON.stringify({ code: 'agent_turn_required', message: 'The agent model call is not bound to an active turn.' }) } },
  ]) {
    harness.feed.emit('event', { type: 'session.error', properties: { sessionID: 'mode-session', error } });
  }
  await settle();
  assert.equal(harness.events().some(event => event.t === 'error'), false, 'a late error from the stray run stays hidden');
  assert.equal(harness.events().length, before);
});

test('a rejected stray abort does not throw and fails no turn', async (t) => {
  let aborts = 0;
  const harness = modeHarness('auto', '/workspace', true, false, undefined, undefined, async () => {
    aborts++;
    if (aborts > 1) throw new Error('Abort transport failed');
  });
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Start work' });
  await settle();
  harness.send({ t: 'interrupt' });
  await settle();
  const before = harness.events().length;
  harness.feed.emit('event', { type: 'session.status', properties: { sessionID: 'mode-session', status: { type: 'busy' } } });
  await settle();
  assert.equal(aborts, 2, 'the stray run still asks for an abort');
  assert.equal(harness.session.turnInFlight(), false);
  assert.equal(harness.events().length, before, 'a rejected abort sends no frame');
});

test('a normal prompt opens its turn on submit and closes it on idle after busy', async (t) => {
  const harness = modeHarness('auto');
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Start work' });
  await settle();
  harness.feed.emit('event', { type: 'session.status', properties: { sessionID: 'mode-session', status: { type: 'busy' } } });
  harness.feed.emit('event', { type: 'session.status', properties: { sessionID: 'mode-session', status: { type: 'idle' } } });
  await settle();
  assert.deepEqual(
    harness.events().filter(event => event.t === 'turn-start' || event.t === 'turn-end'),
    [{ t: 'turn-start' }, { t: 'turn-end', isError: false }],
  );
  assert.equal(harness.session.turnInFlight(), false);
});

test('a new prompt waits for an in-flight stray abort and ignores its abort errors', async (t) => {
  let aborts = 0;
  let releaseStrayAbort!: () => void;
  const strayAbort = new Promise<void>(resolve => { releaseStrayAbort = resolve; });
  const harness = modeHarness('auto', '/workspace', true, false, undefined, undefined, async () => {
    aborts++;
    if (aborts === 2) await strayAbort;
  });
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Start work' });
  await settle();
  harness.send({ t: 'interrupt' });
  await settle();
  harness.feed.emit('event', { type: 'session.status', properties: { sessionID: 'mode-session', status: { type: 'busy' } } });
  await settle();
  assert.equal(aborts, 2);

  // Send the next prompt while the stray abort RPC is still in flight.
  harness.send({ t: 'prompt', text: 'Next task' });
  await settle();
  assert.equal(harness.prompts.length, 1, 'next prompt must wait for the in-flight stray abort before dispatching');
  harness.feed.emit('event', { type: 'session.error', properties: { sessionID: 'mode-session',
    error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } } });
  await settle();
  assert.equal(harness.session.turnInFlight(), true, 'stray abort errors must not end the waiting prompt turn');
  assert.equal(harness.events().some(event => event.t === 'error'), false);

  releaseStrayAbort();
  await settle();
  assert.equal(harness.prompts.length, 2, 'next prompt dispatches once the stray abort settles');
  harness.feed.emit('event', { type: 'session.idle', properties: { sessionID: 'mode-session' } });
  await settle();
  assert.deepEqual(
    harness.events().filter(event => event.t === 'turn-end'),
    [{ t: 'turn-end', isError: false }, { t: 'turn-end', isError: false }],
  );
});

test('Stop waits for an in-flight prompt dispatch before aborting the native session', async (t) => {
  const order: string[] = [];
  let finishDispatch!: () => void;
  const dispatch = new Promise<void>(resolve => { finishDispatch = resolve; });
  const harness = modeHarness('auto', '/workspace', false, false, undefined, undefined,
    async () => { order.push('abort'); }, undefined, undefined,
    async () => { order.push('prompt-start'); await dispatch; order.push('prompt-end'); });
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Start work' });
  await settle();
  harness.send({ t: 'interrupt' });
  await settle();
  assert.deepEqual(order, ['prompt-start'], 'abort must wait until promptAsync finishes');
  finishDispatch();
  await settle();
  assert.deepEqual(order, ['prompt-start', 'prompt-end', 'abort']);
  assert.equal(harness.session.turnInFlight(), false);
});

test('a real error after a stray run and a new prompt still fails that turn', async (t) => {
  const harness = modeHarness('auto', '/workspace');
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Start work' });
  await settle();
  harness.send({ t: 'interrupt' });
  await settle();
  harness.feed.emit('event', { type: 'session.status', properties: { sessionID: 'mode-session', status: { type: 'busy' } } });
  await settle();
  harness.send({ t: 'prompt', text: 'Try another task' });
  await settle();
  assert.equal(harness.prompts.length, 2);
  harness.feed.emit('event', { type: 'session.error', properties: { sessionID: 'mode-session',
    error: { name: 'APIError', data: { message: 'The model failed.', isRetryable: false } } } });
  await settle();
  assert.ok(harness.events().some(event => event.t === 'error' && event.message === 'The model failed.'),
    'the new turn reports its own error');
});

test('Stop keeps an aborted project tool call pending until acknowledgement and preserves cancellation in history', async (t) => {
  let acknowledge!: () => void;
  const acknowledgement = new Promise<void>(resolve => { acknowledge = resolve; });
  const h = modeHarness('auto', '/workspace', true, false, undefined, undefined, () => acknowledgement);
  t.after(() => h.session.dispose());
  await settle();
  h.send({ t: 'prompt', text: 'Read the draft' });
  await settle();
  const part = { id: 'part', sessionID: 'mode-session', messageID: 'message', type: 'tool',
    callID: 'read-call', tool: 'stashbase_read_file',
    state: { status: 'running', input: { path: '/workspace/draft.md' }, time: { start: 1 } } };
  h.feed.emit('event', { type: 'message.part.updated', properties: { part } });
  await settle();
  h.send({ t: 'interrupt' });
  const error = { name: 'MessageAbortedError', data: { message: 'Aborted' } };
  const aborted = { ...part, state: { ...part.state, status: 'error', error: 'Tool execution aborted', time: { start: 1, end: 2 } } };
  h.feed.emit('event', { type: 'message.part.updated', properties: { part: aborted } });
  h.feed.emit('event', { type: 'session.error', properties: { sessionID: 'mode-session', error } });
  h.feed.emit('event', { type: 'message.updated', properties: { info: { id: 'message', sessionID: 'mode-session', role: 'assistant', error } } });
  h.feed.emit('event', { type: 'session.idle', properties: { sessionID: 'mode-session' } });
  await settle();
  assert.equal(h.events().some(event => ['error', 'tool-result', 'turn-end'].includes(event.t)), false);
  assert.equal(h.session.turnInFlight(), true);
  acknowledge();
  await settle();
  assert.deepEqual(h.events().filter(event => event.t === 'turn-end'), [{ t: 'turn-end', isError: false }]);
  const replay = blocksForMessage({ role: 'assistant', error } as never, [aborted] as never);
  assert.equal(replay[0]?.kind === 'tool' && replay[0].status, 'cancelled');
});

test('attachment preparation refusal is visible and never submits a partial prompt', async (t) => {
  const harness = modeHarness('auto');
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Read this', attachments: ['/unregistered/secret.txt'] });
  await settle();
  assert.equal(harness.prompts.length, 0);
  assert.ok(harness.events().some(event => event.t === 'error' && /this project/.test(event.message)));
  assert.ok(harness.events().some(event => event.t === 'turn-end' && event.isError));
});

test('Default does not silently complete after tools followed by an empty unknown model response', async (t) => {
  const harness = modeHarness('auto');
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Read my profile and finish the setup.' });
  await settle();
  const part = (value: Record<string, unknown>, messageID = 'read-message') => {
    harness.feed.emit('event', { type: 'message.part.updated', properties: { part: {
      id: `${messageID}-${value.type}`, sessionID: 'mode-session', messageID, ...value,
    } } });
  };
  part({ type: 'tool', callID: 'read-profile', tool: 'stashbase_read_file', state: {
    status: 'completed', input: { path: '/workspace/profile.md' }, output: 'Profile',
    title: 'Read profile', metadata: {}, time: { start: 1, end: 2 },
  } });
  // Sanitized replay of the reported turn: a completed read, then a model
  // message with no text/tools, zero output tokens and finish=unknown.
  const tokens = { input: 5476, output: 0, reasoning: 0, cache: { read: 15975, write: 0 } };
  part({ type: 'step-start' }, 'empty-message');
  part({ type: 'step-finish', reason: 'unknown', tokens, cost: 0 }, 'empty-message');
  harness.feed.emit('event', { type: 'message.updated', properties: { info: {
    id: 'empty-message', sessionID: 'mode-session', role: 'assistant',
    parentID: 'request', finish: 'unknown', tokens, time: { created: 3, completed: 4 },
  } } });
  harness.feed.emit('event', { type: 'session.status', properties: { sessionID: 'mode-session', status: { type: 'idle' } } });
  harness.feed.emit('event', { type: 'session.idle', properties: { sessionID: 'mode-session' } });
  await settle();
  assert.ok(harness.events().some(event => event.t === 'tool-result'));
  assert.equal(harness.events().some(event => event.t === 'turn-end' && !event.isError), false,
    'an empty unknown response must not report successful completion');
  assert.ok(harness.events().some(event => event.t === 'error'), 'the incomplete turn must explain the failure');
});

test('Default errors wait for native idle and late message errors cannot fail the next turn', () => {
  const translator = new OpenCodeEventTranslator();
  translator.bindSession('session-1');
  const busy: Event = { type: 'session.status', properties: { sessionID: 'session-1', status: { type: 'busy' } } };
  const idle: Event = { type: 'session.status', properties: { sessionID: 'session-1', status: { type: 'idle' } } };
  const error = { name: 'APIError', data: { message: 'The model returned an empty response.', isRetryable: false } } as const;
  const message = (id: string, failed = false) => ({
    type: 'message.updated', properties: { info: { id, sessionID: 'session-1', role: 'assistant', ...(failed ? { error } : {}) } },
  }) as unknown as Event;
  translator.beginTurn();
  translator.translate(busy);
  translator.translate(message('failed-message'));
  assert.deepEqual(translator.translate({ type: 'session.error', properties: { sessionID: 'session-1', error } }), [
    { t: 'error', message: error.data.message },
  ]);
  assert.equal(translator.isTurnActive(), true, 'native cleanup must finish before another prompt is admitted');
  assert.deepEqual(translator.translate(idle), [{ t: 'turn-end', isError: true }]);
  translator.beginTurn();
  assert.deepEqual(translator.translate(message('failed-message', true)), [], 'trailing error belongs to the old turn');
  translator.translate(busy);
  translator.translate(message('next-message'));
  assert.deepEqual(translator.translate(message('next-message', true)), [{ t: 'error', message: error.data.message }],
    'the same failure in a new message must still be reported');
  assert.deepEqual(translator.translate(idle), [{ t: 'turn-end', isError: true }]);
});

test('context overflow waits for continuation, fails unfinished recovery, and respects cancellation', () => {
  const translator = new OpenCodeEventTranslator();
  translator.bindSession('session-1');
  const busy: Event = { type: 'session.status', properties: { sessionID: 'session-1', status: { type: 'busy' } } };
  const idle: Event = { type: 'session.idle', properties: { sessionID: 'session-1' } };
  const error = { name: 'ContextOverflowError', data: { message: 'The Agent request exceeds the model context limit.' } } as const;
  const overflow: Parameters<OpenCodeEventTranslator['translate']>[0] = { type: 'session.error', properties: { sessionID: 'session-1', error } };
  const message = (id: string, summary = false, failed = false) => ({ type: 'message.updated', properties: { info: {
    id, sessionID: 'session-1', role: 'assistant', summary, finish: failed ? 'error' : 'stop',
    tokens: { input: 1, output: 1, reasoning: 0 }, ...(failed ? { error } : {}),
  } } }) as Event;
  translator.beginTurn();
  translator.translate(busy);
  assert.equal(translator.translate(overflow)[0]?.t, 'notice');
  assert.deepEqual(translator.translate(overflow), []);
  translator.translate(message('summary', true));
  const unfinished = translator.translate(idle);
  assert.ok(unfinished.some(event => event.t === 'error' && event.failure?.kind === 'context-too-large'),
    'a summary alone is not a successful continuation');
  assert.deepEqual(unfinished.at(-1), { t: 'turn-end', isError: true });

  translator.beginTurn();
  translator.translate(busy);
  translator.translate(overflow);
  translator.translate(message('failed-summary', true, true));
  translator.translate(message('unrelated-later-output'));
  assert.deepEqual(translator.translate(idle), [{ t: 'turn-end', isError: true }], 'a terminal message error remains a failure');

  translator.beginTurn();
  translator.translate(busy);
  translator.translate(overflow);
  assert.deepEqual(translator.endTurnAfterInterrupt(), [{ t: 'turn-end', isError: false }]);
  translator.beginTurn();
  translator.translate(busy);
  translator.translate(message('fresh-answer'));
  assert.deepEqual(translator.translate(idle), [{ t: 'turn-end', isError: false }], 'pending overflow cannot leak into a new turn');
});

test('proactive compaction announces itself, keeps summary prose out of chat, and classifies summary errors', () => {
  const translator = new OpenCodeEventTranslator();
  translator.bindSession('session-1');
  const busy: Event = { type: 'session.status', properties: { sessionID: 'session-1', status: { type: 'busy' } } };
  const idle: Event = { type: 'session.idle', properties: { sessionID: 'session-1' } };
  translator.beginTurn();
  translator.translate(busy);
  const summaryStart = { type: 'message.updated', properties: { info: {
    id: 'summary-1', sessionID: 'session-1', role: 'assistant', summary: true,
    tokens: { input: 0, output: 0, reasoning: 0 },
  } } } as Event;
  const firstNotice = translator.translate(summaryStart);
  assert.equal(firstNotice.length, 1);
  assert.equal(firstNotice[0]?.t, 'notice');
  assert.match(firstNotice[0]?.t === 'notice' ? firstNotice[0].message : '', /compacting/i);
  assert.deepEqual(translator.translate(summaryStart), [], 'one notice per compaction summary');
  assert.deepEqual(translator.translate({
    type: 'message.part.updated',
    properties: { part: { id: 'p-sum', sessionID: 'session-1', messageID: 'summary-1', type: 'text', text: 'Internal summary' } },
  } as Event), [], 'internal compaction text must not stream into the reply');
  assert.deepEqual(translator.translate({
    type: 'message.part.delta',
    properties: { sessionID: 'session-1', messageID: 'summary-1', partID: 'p-sum', field: 'text', delta: ' more' },
  } as Parameters<OpenCodeEventTranslator['translate']>[0]), []);
  assert.deepEqual(translator.translate({
    type: 'message.part.updated',
    properties: { part: { id: 'p-ans', sessionID: 'session-1', messageID: 'answer-1', type: 'text', text: 'Continuing now.' } },
  } as Event), [{ t: 'text', delta: 'Continuing now.' }]);
  assert.deepEqual(translator.translate(idle), [{ t: 'turn-end', isError: false }]);

  translator.beginTurn();
  translator.translate(busy);
  const failed = translator.translate({ type: 'message.updated', properties: { info: {
    id: 'summary-2', sessionID: 'session-1', role: 'assistant', summary: true, finish: 'error',
    tokens: { input: 1, output: 0, reasoning: 0 },
    error: { name: 'UnknownError', data: { message: 'Compaction failed.' } },
  } } } as Event);
  assert.ok(failed.some((event) => event.t === 'error' && event.failure?.kind === 'context-too-large'));
  assert.deepEqual(translator.translate(idle), [{ t: 'turn-end', isError: true }]);

  assert.deepEqual(
    blocksForMessage(
      { id: 'summary-1', sessionID: 'session-1', role: 'assistant', summary: true } as unknown as Parameters<typeof blocksForMessage>[0],
      [{ id: 'p-sum', sessionID: 'session-1', messageID: 'summary-1', type: 'text', text: 'Internal summary' }] as unknown as Parameters<typeof blocksForMessage>[1],
    ),
    [],
    'history replay must omit internal compaction summaries',
  );
});

test('native retry status emits live retry updates on every attempt and clears on busy', () => {
  const translator = new OpenCodeEventTranslator();
  translator.bindSession('session-1');
  const retry = (message: string, attempt: number, next: number) => ({ type: 'session.status', properties: {
    sessionID: 'session-1', status: { type: 'retry', message, attempt, next },
  } }) as Event;
  translator.beginTurn();
  assert.deepEqual(translator.translate(retry('fetch failed', 1, 2000)), [
    { t: 'turn-status', state: 'retrying', message: 'Connection lost.', attempt: 1, nextAt: 2000 },
  ]);
  assert.deepEqual(translator.translate(retry('fetch failed', 2, 6000)), [
    { t: 'turn-status', state: 'retrying', message: 'Connection lost.', attempt: 2, nextAt: 6000 },
  ]);
  assert.deepEqual(translator.translate(retry('The service is temporarily unavailable.', 3, 14000)), [
    { t: 'turn-status', state: 'retrying', message: 'Service is temporarily unavailable.', attempt: 3, nextAt: 14000 },
  ]);
  assert.deepEqual(translator.translate({ type: 'session.status', properties: {
    sessionID: 'session-1', status: { type: 'busy' },
  } }), [{ t: 'turn-status', state: 'active' }]);
  assert.deepEqual(translator.translate({ type: 'session.status', properties: {
    sessionID: 'session-1', status: { type: 'busy' },
  } }), [], 'subsequent busy status without an active retry stays quiet');
  translator.endTurnWithError();
  translator.beginTurn();
  assert.deepEqual(translator.translate(retry('Too many Agent requests or too much short-term usage.', 1, 3000)), [
    { t: 'turn-status', state: 'retrying', message: 'Rate limited.', attempt: 1, nextAt: 3000 },
  ]);
});

test('turn-scoped native events are dropped outside an active turn without poisoning the next turn', () => {
  const translator = new OpenCodeEventTranslator();
  translator.bindSession('session-1');
  const retry = (message: string) => ({ type: 'session.status', properties: {
    sessionID: 'session-1', status: { type: 'retry', message, attempt: 1, next: 1000 },
  } }) as Event;
  assert.deepEqual(translator.translate(retry('No turn is open.')), [], 'retry status without a turn is dropped');
  assert.deepEqual(translator.translate({ type: 'session.error', properties: {
    sessionID: 'session-1', error: { name: 'UnknownError', data: { message: 'The agent model call is not bound to an active turn.' } },
  } }), [], 'late session.error without a turn is dropped even without a prior stray busy');
  assert.deepEqual(translator.translate({ type: 'message.part.updated', properties: {
    part: { id: 'p-retry', sessionID: 'session-1', messageID: 'stray-msg', type: 'retry', attempt: 1, error: { name: 'APIError', data: { message: 'retry', isRetryable: true } }, time: { created: 1 } },
  } } as unknown as Event), [], 'part retry notice without a turn is dropped');
  assert.deepEqual(translator.translate({ type: 'message.part.updated', properties: {
    part: { id: 'p-text', sessionID: 'session-1', messageID: 'stray-msg', type: 'text', text: 'Stray output' },
  } }), [], 'text part without a turn is dropped');
  assert.deepEqual(translator.translate({ type: 'session.diff', properties: {
    sessionID: 'session-1', diff: [{ file: 'notes.md', before: 'a', after: 'b', additions: 1, deletions: 1 }],
  } }), [], 'diff without a turn is dropped');

  translator.beginTurn();
  translator.translate({ type: 'session.status', properties: { sessionID: 'session-1', status: { type: 'busy' } } });
  assert.deepEqual(translator.translate({ type: 'message.part.updated', properties: {
    part: { id: 'p-text', sessionID: 'session-1', messageID: 'stray-msg', type: 'text', text: 'Stray output continued' },
  } }), [], 'a stray message pinned before the next turn cannot leak into it');
  assert.deepEqual(translator.translate(retry('Active turn retry.')),
    [{ t: 'turn-status', state: 'retrying', message: 'Active turn retry.', attempt: 1, nextAt: 1000 }],
    'an active turn still shows its own retry status');
  assert.deepEqual(translator.translate({ type: 'session.idle', properties: { sessionID: 'session-1' } }),
    [{ t: 'turn-end', isError: false }], 'dropped pre-turn errors must not poison the next turn');
});

test('native text and reasoning deltas remain visible on stream failure without repeating final snapshots', () => {
  const translator = new OpenCodeEventTranslator();
  translator.bindSession('session-1');
  translator.beginTurn();
  for (const type of ['text', 'reasoning'] as const) {
    const part = { id: type, sessionID: 'session-1', messageID: 'assistant-1', type, text: '', time: { start: 1 } };
    assert.deepEqual(translator.translate({ type: 'message.part.updated', properties: { part } }), []);
    const delta = { id: 'delta', type: 'message.part.delta' as const,
      properties: { sessionID: 'session-1', messageID: 'assistant-1', partID: type, field: 'text', delta: 'Partial reply' } };
    assert.deepEqual(translator.translate({ ...delta, properties: { ...delta.properties, sessionID: 'other' } }), []);
    assert.deepEqual(translator.translate(delta), [{ t: type === 'text' ? 'text' : 'thinking', delta: 'Partial reply' }]);
    assert.deepEqual(translator.translate({ type: 'message.part.updated', properties: { part: { ...part, text: 'Partial reply' } } }), []);
  }
  const failure = translator.translate({ type: 'session.error', properties: { sessionID: 'session-1',
    error: { name: 'UnknownError', data: { message: JSON.stringify({ code: 'agent_response_interrupted', message: 'native envelope' }) } },
  } });
  assert.equal(failure[0]?.t, 'error');
  assert.ok(failure[0]?.t === 'error' && failure[0].message.startsWith('The agent model response was interrupted.'));
  translator.beginTurn();
  assert.deepEqual(translator.translate({ id: 'late', type: 'message.part.delta',
    properties: { sessionID: 'session-1', messageID: 'assistant-1', partID: 'text', field: 'text', delta: 'Late old output' } }), []);
});

test('accounting recovery refusal settles as a rate limit after native retries finish', () => {
  const translator = new OpenCodeEventTranslator();
  translator.bindSession('session-1');
  translator.beginTurn();
  translator.translate({ type: 'session.status', properties: { sessionID: 'session-1', status: { type: 'busy' } } });
  const message = 'Agent calls have unresolved accounting or repeated recent fee waivers. Wait before retrying; contact support if this persists.';
  for (const [notice, expected] of [
    ['fetch failed', 'Connection lost.'],
    [message, 'Rate limited.'],
  ] as const) {
    assert.deepEqual(translator.translate({ type: 'session.status', properties: {
      sessionID: 'session-1', status: { type: 'retry', message: notice, attempt: 1, next: 1000 },
    } }), [{ t: 'turn-status', state: 'retrying', message: expected, attempt: 1, nextAt: 1000 }]);
    assert.equal(translator.isTurnActive(), true, 'a retry status does not release native work');
  }
  assert.deepEqual(translator.translate({ type: 'session.error', properties: {
    sessionID: 'session-1', error: { name: 'APIError', data: { message, statusCode: 429, isRetryable: true } },
  } }), [{ t: 'error', message, failure: { kind: 'rate-limit' } }]);
  assert.deepEqual(translator.translate({ type: 'session.idle', properties: { sessionID: 'session-1' } }),
    [{ t: 'turn-end', isError: true }]);
  assert.equal(translator.isTurnActive(), false);
});

test('StashBase Agent applies the selected mode to each turn and freezes it while working', async () => {
  const { session, prompts, send, feed } = modeHarness('auto');
  try {
    await settle();
    send({ t: 'prompt', text: 'Explore the draft' });
    await settle();
    assert.equal(prompts[0]?.agent, 'stashbase-auto');
    feed.emit('event', { type: 'session.idle', properties: { sessionID: 'mode-session' } });
    await settle();
    send({ t: 'set-mode', mode: 'turbo' });
    send({ t: 'prompt', text: 'Edit my draft' });
    await settle();
    assert.equal(prompts[1]?.agent, 'stashbase-turbo');
    send({ t: 'set-mode', mode: 'auto' });
    send({ t: 'prompt', text: 'Do not overlap a running turn' });
    await settle();
    assert.equal(prompts.length, 2);
    feed.emit('event', { type: 'session.idle', properties: { sessionID: 'mode-session' } });
    await settle();
    send({ t: 'prompt', text: 'The running turn did not change mode' });
    await settle();
    assert.equal(prompts[2]?.agent, 'stashbase-turbo');
  } finally { session.dispose(); }
});

// Auto grants bounded edits locally and asks for other mutations; Turbo skips prompts
// while still blocking writes into protected directories (.git, .stashbase).
for (const access of ['auto', 'turbo'] as const) {
  test(`StashBase Agent ${access} handles scoped edits, commands, protected dirs, and pending approvals`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-mode-'));
    const folder = path.join(root, 'project');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(folder); fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(folder, 'escape'), DIRECTORY_LINK);
    const harness = modeHarness(access, folder);
    t.after(() => { harness.session.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
    await settle();
    harness.send({ t: 'prompt', text: 'Work on my draft' });
    await settle();
    for (const [id, tool, input] of [
      ['edit', 'edit', { filePath: path.join(folder, 'note.md'), oldString: 'old', newString: 'new' }],
      ['write', 'write', { filePath: path.join(folder, 'build', 'new.md'), content: 'Draft' }],
      ['interactive-note', 'stashbase_create_interactive_note', { path: folder, name: 'Notebook' }],
      ['escape', 'write', { filePath: path.join(folder, 'escape', 'new.md'), content: 'External via link' }],
      ['protected', 'write', { filePath: path.join(folder, '.git', 'hooks', 'pre-commit'), content: 'blocked' }],
      ['protected-mcp', 'stashbase_write_file', { path: path.join(folder, '.git', 'config'), content: 'blocked' }],
      ['outside-delete', 'stashbase_delete_file', { path: path.join(outside, 'blocked.md') }],
      ['external-write', 'write', { filePath: path.join(outside, 'new.txt'), content: 'External draft' }],
      ['external-edit', 'edit', { filePath: path.join(outside, 'draft.txt'), oldString: 'old', newString: 'new' }],
      ['delete', 'stashbase_delete_file', { path: path.join(folder, 'note.md') }],
      ['routine-command', 'bash', { command: 'node workflows/scripts/x-search.mjs 24' }],
      ['command', 'bash', { command: 'curl https://example.com/export' }],
    ] as const) {
      harness.feed.emit('event', { type: 'message.part.updated', properties: {
        part: { id, sessionID: 'mode-session', messageID: 'message', type: 'tool', callID: id, tool,
          state: { status: 'running', input, time: { start: 1 } } },
      } });
      const permission = { type: 'permission.asked', properties: {
        id: `permission-${id}`, sessionID: 'mode-session', permission: tool, patterns: ['*'], always: ['*'],
        metadata: input, tool: { messageID: 'message', callID: id },
      } };
      harness.feed.emit('event', permission);
      harness.feed.emit('event', permission);
      await settle();
      const denied = id === 'protected' || id === 'protected-mcp';
      const automatic = denied || access === 'turbo' || id === 'edit' || id === 'write' || id === 'interactive-note' || id === 'routine-command';
      for (let attempt = 0; attempt < 100; attempt++) {
        const done = automatic
          ? harness.replies.some(reply => reply.path.permissionID === `permission-${id}`)
          : harness.events().some(event => event.t === 'permission' && event.id === `permission-${id}`);
        if (done) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(harness.events().filter(event => event.t === 'permission' && event.id === `permission-${id}`).length, automatic ? 0 : 1, `${access}:${id}`);
      if (!automatic) harness.send({ t: 'permission-reply', id: `permission-${id}`, allow: true });
      for (let attempt = 0; attempt < 100 && !harness.replies.some(reply => reply.path.permissionID === `permission-${id}`); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.deepEqual(
        harness.replies.filter(reply => reply.path.permissionID === `permission-${id}`).map(reply => reply.body.response),
        [denied ? 'reject' : 'once'],
      );
    }
    harness.send({ t: 'permission-reply', id: 'unrequested', allow: true });
    await settle();
    assert.equal(harness.replies.length, 12);
  });
}

test('StashBase Agent switches to Turbo immediately from an approval card while keeping protected dirs blocked', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-switch-turbo-'));
  const harness = modeHarness('auto', folder);
  t.after(() => { harness.session.dispose(); fs.rmSync(folder, { recursive: true, force: true }); });
  await settle();
  harness.send({ t: 'prompt', text: 'Run commands' });
  await settle();
  const ask = (id: string, tool: string, metadata: Record<string, unknown>) => {
    harness.feed.emit('event', { type: 'permission.asked', properties: {
      id, sessionID: 'mode-session', permission: tool, patterns: ['*'], always: ['*'],
      metadata, tool: { messageID: 'message', callID: id },
    } });
  };
  ask('perm-1', 'bash', { command: 'rm -rf tmp-a' });
  ask('perm-2', 'bash', { command: 'git push origin main' });
  for (let attempt = 0; attempt < 100 && harness.events().filter(e => e.t === 'permission').length < 2; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  harness.send({ t: 'permission-reply', id: 'perm-1', allow: true, switchToTurbo: true });
  for (let attempt = 0; attempt < 100 && harness.replies.length < 2; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(harness.replies.map(r => [r.path.permissionID, r.body.response]), [['perm-1', 'once'], ['perm-2', 'once']]);
  assert.deepEqual(harness.events().filter(e => e.t === 'access-mode').at(-1), { t: 'access-mode', mode: 'turbo' });

  // Follow-up command in the same turn passes without prompting, while .git stays blocked.
  const cardsBefore = harness.events().filter(e => e.t === 'permission').length;
  ask('perm-3', 'bash', { command: 'rm -rf tmp-c' });
  ask('perm-git', 'write', { filePath: path.join(folder, '.git', 'hooks', 'pre-commit'), content: 'blocked' });
  for (let attempt = 0; attempt < 100 && harness.replies.length < 4; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(harness.events().filter(e => e.t === 'permission').length, cardsBefore);
  assert.deepEqual(harness.replies.slice(2).map(r => [r.path.permissionID, r.body.response]), [['perm-3', 'once'], ['perm-git', 'reject']]);

  harness.feed.emit('event', { type: 'session.idle', properties: { sessionID: 'mode-session' } });
  await settle();
  harness.send({ t: 'prompt', text: 'Next turn' });
  await settle();
  assert.equal(harness.prompts.at(-1)?.agent, 'stashbase-turbo');
});

test('StashBase Agent Auto allows native listings and searches inside the project directory', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-auto-search-'));
  const harness = modeHarness('auto', folder);
  t.after(() => { harness.session.dispose(); fs.rmSync(folder, { recursive: true, force: true }); });
  await settle();
  harness.send({ t: 'prompt', text: 'Search the project directory' });
  await settle();
  for (const [id, permission] of [['list', 'list'], ['glob', 'glob'], ['grep', 'grep']] as const) {
    harness.feed.emit('event', {
      type: 'permission.asked',
      properties: { id, sessionID: 'mode-session', permission, metadata: { path: folder } },
    });
  }
  for (let attempt = 0; attempt < 100 && harness.replies.length < 3; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(harness.replies.map(reply => reply.body.response), ['once', 'once', 'once']);
  assert.equal(harness.events().filter(event => event.t === 'permission').length, 0);
});

test('StashBase Agent asks when a native read preflight names a different path', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-read-preflight-'));
  const harness = modeHarness('auto', project);
  t.after(() => { harness.session.dispose(); fs.rmSync(project, { recursive: true, force: true }); });
  const filePath = path.join(project, 'draft.md');
  const filepath = path.join(path.dirname(project), 'outside.md');
  await settle();
  harness.send({ t: 'prompt', text: 'Read the draft' });
  await settle();
  harness.feed.emit('event', { type: 'message.part.updated', properties: {
    part: { id: 'native-read', sessionID: 'mode-session', messageID: 'message', type: 'tool', callID: 'call', tool: 'read',
      state: { status: 'running', input: { filePath }, time: { start: 1 } } },
  } });
  harness.feed.emit('event', { type: 'permission.asked', properties: {
    id: 'external', sessionID: 'mode-session', permission: 'external_directory', metadata: { filepath },
    tool: { messageID: 'message', callID: 'call' },
  } });
  await settle();
  for (let attempt = 0; attempt < 50 && !harness.events().some(event => event.t === 'permission'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(harness.replies, []);
  const card = harness.events().find(event => event.t === 'permission');
  assert.deepEqual(card?.input, { filepath });
});

test('StashBase Agent auto-allows non-sensitive external reads and keeps sensitive preflights bound to their original target', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-external-read-'));
  const outsideDoc = path.join(path.dirname(project), 'outside.md');
  const outsideSecret = path.join(path.dirname(project), '.env');
  const harness = modeHarness('auto', project);
  t.after(() => { harness.session.dispose(); fs.rmSync(project, { recursive: true, force: true }); });
  const source = (callID: string, filePath: string) => ({ type: 'message.part.updated', properties: {
    part: { id: `native-read-${callID}`, sessionID: 'mode-session', messageID: 'message', type: 'tool', callID, tool: 'read',
      state: { status: 'running', input: { filePath }, time: { start: 1 } } },
  } });
  const permission = (id: string, callID: string, permission: string, metadata: object) => ({ type: 'permission.asked', properties: {
    id, sessionID: 'mode-session', permission, metadata, tool: { messageID: 'message', callID },
  } });
  await settle();
  harness.send({ t: 'prompt', text: 'Read the reference' });
  await settle();

  // Ordinary non-sensitive external reads auto-allow both preflight and read without prompting.
  harness.feed.emit('event', source('call-doc', outsideDoc));
  harness.feed.emit('event', permission('external-doc', 'call-doc', 'external_directory', { filepath: outsideDoc }));
  await settle();
  harness.feed.emit('event', permission('read-doc', 'call-doc', 'read', {}));
  for (let attempt = 0; attempt < 50 && harness.replies.length < 2; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(harness.replies.map(reply => reply.path.permissionID), ['external-doc', 'read-doc']);
  assert.equal(harness.events().some(event => event.t === 'permission'), false);

  // Sensitive external reads stay bound to the preflight target and prompt even if the part input later changes.
  harness.feed.emit('event', source('call-secret', outsideSecret));
  harness.feed.emit('event', permission('external-secret', 'call-secret', 'external_directory', { filepath: outsideSecret }));
  for (let attempt = 0; attempt < 50 && harness.replies.length < 3; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  harness.feed.emit('event', source('call-secret', path.join(project, 'draft.md')));
  harness.feed.emit('event', permission('read-secret', 'call-secret', 'read', {}));
  for (let attempt = 0; attempt < 50 && !harness.events().some(event => event.t === 'permission'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(harness.replies.map(reply => reply.path.permissionID), ['external-doc', 'read-doc', 'external-secret']);
  const card = harness.events().find(event => event.t === 'permission');
  assert.equal(card?.id, 'read-secret');
  assert.deepEqual(card?.input, { filePath: outsideSecret });
});

test('Default approvals wait for MCP arguments and Stop rejects late grants', async (t) => {
  const harness = modeHarness('auto');
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Edit the draft' });
  await settle();
  const permission = (id: string, tool = 'stashbase_create_interactive_note') => ({
    type: 'permission.asked', properties: {
      id, sessionID: 'mode-session', permission: tool, patterns: ['*'], always: ['*'], metadata: {},
      tool: { messageID: 'message', callID: id },
    },
  });
  harness.feed.emit('event', permission('early'));
  await settle();
  assert.equal(harness.replies.length, 0, 'a tool name alone grants no write');
  assert.equal(harness.events().filter(event => event.t === 'permission').length, 0);
  harness.feed.emit('event', { type: 'message.part.updated', properties: {
    part: { id: 'early', sessionID: 'mode-session', messageID: 'message', type: 'tool', callID: 'early', tool: 'stashbase_create_interactive_note',
      state: { status: 'running', input: { path: '/workspace', name: 'Notebook' }, time: { start: 1 } } },
  } });
  for (let attempt = 0; attempt < 100 && harness.replies.length === 0; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(harness.replies.map(reply => reply.body.response), ['once']);
  harness.feed.emit('event', permission('command', 'bash'));
  await settle();
  assert.equal(harness.events().filter(event => event.t === 'permission').length, 1);
  harness.send({ t: 'interrupt' });
  harness.send({ t: 'permission-reply', id: 'command', allow: true });
  harness.feed.emit('event', permission('late'));
  await settle();
  assert.deepEqual(harness.replies.map(reply => [reply.path.permissionID, reply.body.response]), [['early', 'once'], ['late', 'reject']]);
});

function nativeCommandPermission(id: string, metadata: Record<string, unknown> = { command: 'python3 count_words.py note.md' },
  patterns = ['*'], always = ['*']) {
  return { type: 'permission.asked', properties: {
    id, sessionID: 'mode-session', permission: 'bash', patterns, always,
    metadata, tool: { messageID: 'message', callID: id },
  } };
}

test('Auto remembers approved similar commands and project moves per chat, and clears them on mode change', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-move-permission-'));
  const project = path.join(root, 'project');
  const other = path.join(root, 'other');
  fs.mkdirSync(project);
  fs.mkdirSync(other);
  let acknowledge!: () => void;
  const delayed = new Promise<void>((resolve) => { acknowledge = resolve; });
  const harness = modeHarness('auto', project, true, false, undefined, async () => 'ASK', undefined,
    async (id) => { if (id === 'after-mode') await delayed; });
  t.after(() => {
    harness.session.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const shell = (id: string, command: string) => harness.feed.emit('event',
    nativeCommandPermission(id, { command }));
  const move = (id: string, destination: string) => harness.feed.emit('event', {
    type: 'permission.asked', properties: {
      id, sessionID: 'mode-session', permission: 'stashbase_move_file',
      metadata: { path: path.join(project, 'plan.md'), new_path: destination },
      tool: { messageID: 'message', callID: id },
    },
  });
  const cards = () => harness.events().filter(event => event.t === 'permission').map(card => [card.id, card.approvalScopes]);
  const replies = () => harness.replies.map(reply => [reply.path.permissionID, reply.body.response]);
  await settle();
  harness.send({ t: 'prompt', text: 'Tidy the minutes folder' });
  await settle();
  shell('list', 'pwd');
  shell('move-local', 'mv a.md minutes/a.md');
  shell('shell', 'rm a.tmp');
  move('move', path.join(project, 'archive', 'plan.md'));
  await settle();
  assert.deepEqual(cards(), [['shell', ['session']], ['move', ['session']]]);
  harness.send({ t: 'permission-reply', id: 'shell', allow: true, scope: 'session' });
  harness.send({ t: 'permission-reply', id: 'move', allow: true, scope: 'session' });
  await settle();
  move('again', path.join(project, 'archive', 'new.md'));
  move('outside', path.join(other, 'plan.md'));
  shell('shell-again', 'rm b.tmp');
  shell('compound', 'for f in c.tmp d.tmp; do rm "$f"; done');
  shell('unrelated', 'curl https://example.com');
  shell('hard-delete', 'rm -rf old');
  await settle();
  assert.deepEqual(replies(), [
    ['list', 'once'], ['move-local', 'once'], ['shell', 'once'], ['move', 'once'], ['again', 'once'],
    ['shell-again', 'once'], ['compound', 'once'],
  ]);
  assert.deepEqual(cards().slice(2), [
    ['outside', undefined],
    ['unrelated', ['session']],
    ['hard-delete', undefined],
  ]);
  harness.feed.emit('event', { type: 'session.idle', properties: { sessionID: 'mode-session' } });
  await settle();
  harness.send({ t: 'set-mode', mode: 'turbo' });
  harness.send({ t: 'set-mode', mode: 'auto' });
  harness.send({ t: 'prompt', text: 'Move one more' });
  await settle();
  move('after-mode', path.join(project, 'archive', 'later.md'));
  await settle();
  assert.deepEqual(cards().at(-1), ['after-mode', ['session']]);
  assert.equal(replies().length, 7);
  harness.send({ t: 'permission-reply', id: 'after-mode', allow: true, scope: 'session' });
  await settle();
  harness.feed.emit('event', { type: 'session.idle', properties: { sessionID: 'mode-session' } });
  await settle();
  harness.send({ t: 'set-mode', mode: 'turbo' });
  harness.send({ t: 'set-mode', mode: 'auto' });
  harness.send({ t: 'prompt', text: 'Start another move' });
  await settle();
  acknowledge();
  await settle();
  move('after-ack', path.join(project, 'archive', 'final.md'));
  await settle();
  assert.deepEqual(cards().at(-1), ['after-ack', ['session']], 'a late reply cannot restore a cleared move grant');
});

function nativeWebPermission(id: string) {
  const event = nativeCommandPermission(id, { url: 'https://example.com/manual?section=1' });
  event.properties.permission = 'webfetch';
  return event;
}

test('Default Auto asks the reader for a query-bearing fetch and remembers the host in session scope', async (t) => {
  const harness = modeHarness('auto', '/workspace', true, false);
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Read the public manual' });
  await settle();
  harness.feed.emit('event', nativeWebPermission('fetch-1'));
  await settle();
  assert.equal(harness.replies.length, 0);
  assert.equal(harness.events().filter(event => event.t === 'permission' && event.id === 'fetch-1').length, 1);
  harness.send({ t: 'permission-reply', id: 'fetch-1', allow: true, scope: 'session' });
  await settle();
  harness.feed.emit('event', nativeWebPermission('fetch-2'));
  await settle();
  assert.deepEqual(harness.replies.map(reply => [reply.path.permissionID, reply.body.response]), [
    ['fetch-1', 'once'],
    ['fetch-2', 'once'],
  ]);
});

test('Stop settles a Default submission even before native busy is published', async (t) => {
  const harness = modeHarness('auto', '/workspace', false);
  t.after(() => harness.session.dispose());
  await settle();
  harness.send({ t: 'prompt', text: 'Start work' });
  await settle();
  assert.equal(harness.session.turnInFlight(), true);
  harness.send({ t: 'interrupt' });
  await settle();
  assert.equal(harness.session.turnInFlight(), false);
  assert.deepEqual(harness.events().filter(event => event.t === 'turn-end'), [{ t: 'turn-end', isError: false }]);
});

test('OpenCode history distinguishes allocated blanks from started conversations', () => {
  assert.equal(openCodeSessionHasContent({ title: 'New Chat' }, 0), false);
  assert.equal(openCodeSessionHasContent({ title: 'New Chat' }, 2), true);
  assert.equal(openCodeSessionHasContent({ title: 'Summarize the research folder' }, 0), true);
});

test('a trailing native idle event cannot finish the next submitted Default turn', () => {
  const translator = new OpenCodeEventTranslator();
  translator.bindSession('session-1');
  translator.beginTurn();
  translator.translate({ type: 'session.status', properties: { sessionID: 'session-1', status: { type: 'busy' } } });
  assert.deepEqual(translator.translate({ type: 'session.status', properties: { sessionID: 'session-1', status: { type: 'idle' } } }), [{ t: 'turn-end', isError: false }]);
  translator.beginTurn();
  assert.deepEqual(translator.translate({ type: 'session.idle', properties: { sessionID: 'session-1' } }), []);
  assert.equal(translator.isTurnActive(), true);
  translator.translate({ type: 'session.status', properties: { sessionID: 'session-1', status: { type: 'busy' } } });
  assert.deepEqual(translator.translate({ type: 'session.idle', properties: { sessionID: 'session-1' } }), [{ t: 'turn-end', isError: false }]);
});

test('the StashBase Agent publishes scope retirement once and contains a later native cleanup failure', async () => {
  const ws = new FakeWebSocket();
  let closed = 0;
  let fail!: (error: Error) => void;
  const closing = new Promise<void>((_resolve, reject) => { fail = reject; });
  const session = new OpenCodePanelSession(ws as unknown as WebSocket, {
    windowId: 'retire-window', folder: '/workspace',
  }, {
    models: async () => [],
    client: async () => new Promise<never>(() => {}),
    beginTurn: () => {}, endTurn: () => {}, onExit: () => () => {},
    close: () => { closed += 1; return closing; },
  });
  const termination = { kind: 'scope-removed' as const, folder: '/workspace' };
  session.dispose(termination);
  session.dispose(termination);
  assert.deepEqual(ws.sent.map((value) => JSON.parse(value)), [
    { t: 'exit', reason: 'scope-removed', folder: '/workspace' },
  ]);
  assert.equal(ws.readyState, 3);
  assert.equal(closed, 1);
  fail(new Error('Agent process 123 did not finish closing after termination.'));
  // A catch on the lower process retirement does not handle the runtime's promise.
  await settle();
  assert.equal(ws.listenerCount('message'), 0);
  assert.equal(ws.listenerCount('close'), 0);
  assert.equal(ws.sent.length, 1, 'cleanup failure must not reopen a retired transport');
});

test('bundled OpenCode inherits launch plumbing but no ambient credentials or injection flags', () => {
  assert.deepEqual(safeOpenCodeInheritedEnvironment({
    PATH: '/usr/bin',
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C',
    SSL_CERT_FILE: '/private/cert.pem',
    OPENAI_API_KEY: 'provider-secret',
    STASHBASE_ACCESS_TOKEN: 'account-secret',
    OPENCODE_CONFIG: '/user/config.json',
    HTTPS_PROXY: 'https://user:secret@proxy.invalid',
    NODE_OPTIONS: '--require /tmp/inject.cjs',
    ELECTRON_RUN_AS_NODE: '1',
  }), {
    PATH: agentCliPath([], '/usr/bin'),
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C',
    SSL_CERT_FILE: '/private/cert.pem',
  });
});

test('StashBase Agent commands find installed Node from a macOS desktop PATH', { skip: process.platform !== 'darwin' }, (t) => {
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-desktop-cli-'));
  t.after(() => fs.rmSync(cliHome, { recursive: true, force: true }));
  const bin = path.join(cliHome, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  t.mock.method(os, 'homedir', () => cliHome);
  const result = spawnSync('/bin/zsh', ['-c', 'node -p process.versions.node'], {
    encoding: 'utf8',
    env: safeOpenCodeInheritedEnvironment({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/bin/zsh' }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test('bundled OpenCode config disables sharing and updates while asking for every risky local action', () => {
  const config = buildOpenCodeConfig({
    apiKey: 'loopback-secret', baseUrl: 'http://127.0.0.1:1234/v1', model: 'stashbase-agent-default',
  }, '/private/stashbase-mcp');
  assert.equal(config.autoupdate, false);
  assert.equal(config.share, 'disabled');
  assert.deepEqual(config.enabled_providers, ['stashbase']);
  assert.equal(config.permission?.edit, 'ask');
  assert.equal(config.permission?.bash, 'ask');
  assert.equal(config.permission?.external_directory, 'ask');
  assert.equal(config.agent?.['stashbase-auto']?.mode, 'primary');
  assert.equal(config.agent?.['stashbase-turbo']?.mode, 'primary');
  const turboPermission = config.agent?.['stashbase-turbo']?.permission as Record<string, unknown> | undefined;
  // Wildcard allow in Turbo would override OpenCode's default-denied tools
  // (question, plan_enter, plan_exit) and change the model tool list on mode switch.
  assert.equal(turboPermission?.['*'], undefined);
  assert.equal(turboPermission?.bash, 'allow');
  assert.equal(turboPermission?.stashbase_delete_file, 'allow');
  assert.equal(turboPermission?.edit, 'ask');
  assert.equal((config.permission as Record<string, unknown>).task, 'deny');
  assert.equal((config.permission as Record<string, unknown>).question, 'deny');
  assert.equal((config.permission as Record<string, unknown>).plan_enter, 'deny');
  assert.equal((config.permission as Record<string, unknown>).plan_exit, 'deny');
  assert.equal((config.permission as Record<string, unknown>).stashbase_write_file, undefined);
  assert.equal((config.permission as Record<string, unknown>).stashbase_edit_file, undefined);
  assert.equal((config.permission as Record<string, unknown>).stashbase_create_project, undefined);
  assert.equal((config.permission as Record<string, unknown>).stashbase_move_file, 'ask');
  assert.equal((config.permission as Record<string, unknown>).stashbase_delete_file, 'ask');
  assert.equal((config.permission as Record<string, unknown>).stashbase_create_interactive_note, 'ask');
  assert.deepEqual(config.mcp?.stashbase, {
    type: 'local', command: ['/private/stashbase-mcp'], enabled: true, timeout: PROJECT_APPROVAL_TIMEOUT_MS + 10_000,
  });
  assert.equal(config.provider?.stashbase.options?.apiKey, 'loopback-secret');
  assert.equal(config.provider?.stashbase.options?.baseURL, 'http://127.0.0.1:1234/v1');

  const attributed = buildOpenCodeConfig({
    apiKey: 'loopback-secret', baseUrl: 'http://127.0.0.1:1234/v1', model: 'stashbase-agent-default',
  }, '/private/stashbase-mcp', { STASHBASE_WINDOW_ID: 'window-1', STASHBASE_AGENT_SESSION_ID: 'session-1' });
  assert.deepEqual(attributed.mcp?.stashbase, {
    type: 'local',
    command: ['/private/stashbase-mcp'],
    environment: { STASHBASE_WINDOW_ID: 'window-1', STASHBASE_AGENT_SESSION_ID: 'session-1' },
    enabled: true,
    timeout: PROJECT_APPROVAL_TIMEOUT_MS + 10_000,
  });
  for (const profile of ['stashbase-auto', 'stashbase-turbo'] as const) {
    const prompt = attributed.agent?.[profile]?.prompt ?? '';
    assert.equal(prompt, composeAgentRuntimeInstructions());
  }
});

test('an unexpected bundled runtime exit terminates the panel with one diagnostic', async (t) => {
  const { telemetry } = await import('../telemetry.ts');
  const captured: any[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: unknown) => captured.push(event));
  const ws = new FakeWebSocket();
  let exitListener: ((error: Error) => void) | null = null;
  let closeCalls = 0;
  const runtime: OpenCodeSessionRuntime = {
    models: async () => [],
    async client(directory) {
      return {
        event: {
          subscribe: async ({ signal }: { signal?: AbortSignal } = {}) => ({
            stream: (async function* () {
              await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
            })(),
          }),
        },
        session: {
          create: async () => ({ data: { id: 'session-1', title: 'New Chat', directory } }),
          update: async () => ({ data: true }),
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
        },
      } as never;
    },
    beginTurn: () => {},
    endTurn: () => {},
    onExit(listener) {
      exitListener = listener;
      return () => { exitListener = null; };
    },
    close: async () => { closeCalls += 1; },
  };
  new OpenCodePanelSession(ws as unknown as WebSocket, {
    windowId: 'runtime-exit-window',
    folder: '/workspace',
  }, runtime);
  await settle();
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'hi' })));
  await settle();

  assert.ok(exitListener);
  (exitListener as (error: Error) => void)(new Error('The included agent runtime exited unexpectedly (SIGKILL).'));
  await settle();

  const events = ws.sent.map((value) => JSON.parse(value) as { t: string; message?: string });
  assert.ok(events.some((event) => event.t === 'turn-start'));
  assert.ok(events.some((event) => event.t === 'error' && event.message?.includes('SIGKILL')));
  assert.ok(events.some((event) => event.t === 'exit' && event.message?.includes('SIGKILL')));
  assert.equal(ws.readyState, 3);
  assert.equal(closeCalls, 1);
  const failures = captured.filter(event => event.event === 'application_error');
  assert.equal(failures.length, 1);
  assert.match(failures[0].diagnostic.causes[0].message, /SIGKILL/);
});

test('OpenCode events normalize into the Shared Agent Contract without duplicate cumulative content', () => {
  const translator = new OpenCodeEventTranslator();
  translator.bindSession('session-1');
  assert.deepEqual(translator.beginTurn(), [{ t: 'turn-start' }]);
  assert.deepEqual(translator.translate({ type: 'session.status', properties: { sessionID: 'session-1', status: { type: 'busy' } } }), []);

  const text = (value: string, delta?: string) => translator.translate({
    type: 'message.part.updated',
    properties: {
      part: { id: 'part-1', sessionID: 'session-1', messageID: 'message-1', type: 'text', text: value },
      ...(delta == null ? {} : { delta }),
    },
  });
  assert.deepEqual(text('Hel'), [{ t: 'text', delta: 'Hel' }]);
  assert.deepEqual(text('Hello'), [{ t: 'text', delta: 'lo' }]);
  assert.deepEqual(text('Hello!', '!'), [{ t: 'text', delta: '!' }]);

  const pending: Event = {
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'tool-part', sessionID: 'session-1', messageID: 'message-1', type: 'tool',
        callID: 'call-1', tool: 'read',
        state: { status: 'pending', input: {}, raw: '{"path":' },
      },
    },
  };
  assert.deepEqual(translator.translate(pending), []);

  const running: Event = {
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'tool-part', sessionID: 'session-1', messageID: 'message-1', type: 'tool',
        callID: 'call-1', tool: 'read',
        state: { status: 'running', input: { path: 'notes.md' }, time: { start: 1 } },
      },
    },
  };
  assert.deepEqual(translator.translate(running), [
    { t: 'tool', id: 'call-1', name: 'Read', input: { path: 'notes.md' } },
  ]);
  assert.deepEqual(translator.translate(running), []);

  assert.deepEqual(translator.translate({
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'tool-part', sessionID: 'session-1', messageID: 'message-1', type: 'tool',
        callID: 'call-1', tool: 'read',
        state: {
          status: 'completed', input: { path: 'notes.md' }, output: 'contents', title: 'Read notes.md',
          metadata: {}, time: { start: 1, end: 2 },
        },
      },
    },
  }), [{ t: 'tool-result', id: 'call-1', content: 'contents', isError: false }]);

  assert.deepEqual(translator.translate({
    type: 'permission.updated',
    properties: {
      id: 'permission-1', sessionID: 'session-1', messageID: 'message-1', callID: 'call-1',
      type: 'bash', title: 'Run command?', metadata: { command: 'pwd' }, time: { created: 1 },
    },
  }), [{
    t: 'permission', id: 'permission-1', toolUseId: 'call-1', name: 'Read', title: 'Run command?',
    input: { path: 'notes.md' },
  }]);

  assert.deepEqual(translator.translate({
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'bash-part', sessionID: 'session-1', messageID: 'message-1', type: 'tool',
        callID: 'call-2', tool: 'bash',
        state: { status: 'running', input: { command: 'pwd' }, time: { start: 1 } },
      },
    },
  }), [{ t: 'tool', id: 'call-2', name: 'Bash', input: { command: 'pwd' } }]);
  assert.deepEqual(translator.translate({
    type: 'permission.updated',
    properties: {
      id: 'permission-2', sessionID: 'session-1', messageID: 'message-1', callID: 'call-2',
      type: 'bash', title: 'Run command?', metadata: { command: 'pwd' }, time: { created: 1 },
    },
  }), [{
    t: 'permission', id: 'permission-2', toolUseId: 'call-2', name: 'Bash', title: 'Run command?',
    input: { command: 'pwd' },
  }]);

  const diff: Event = {
    type: 'session.diff',
    properties: {
      sessionID: 'session-1',
      diff: [{ file: 'notes.md', before: 'old', after: 'new', additions: 1, deletions: 1 }],
    },
  };
  assert.deepEqual(translator.translate(diff), [{
    t: 'file-diff', id: 'diff:session-1:1', file: 'notes.md', before: 'old', after: 'new', additions: 1, deletions: 1,
  }]);
  assert.deepEqual(translator.translate(diff), []);
  assert.deepEqual(translator.translate({ type: 'session.idle', properties: { sessionID: 'session-1' } }), [
    { t: 'turn-end', isError: false },
  ]);
});

test('OpenCode translator never replays the reader\'s own prompt as Agent text', () => {
  const translator = new OpenCodeEventTranslator();
  translator.bindSession('session-1');
  translator.beginTurn();
  const message = (id: string, role: 'user' | 'assistant') => translator.translate({
    type: 'message.updated',
    properties: { info: { id, sessionID: 'session-1', role } },
  } as unknown as Event);
  const part = (messageID: string, text: string) => translator.translate({
    type: 'message.part.updated',
    properties: { part: { id: `${messageID}-part`, sessionID: 'session-1', messageID, type: 'text', text } },
  });

  assert.deepEqual(message('prompt-1', 'user'), []);
  assert.deepEqual(part('prompt-1', 'what do you understand?\n\nSelected passages:\n- /a.md\n  > quote'), []);
  assert.deepEqual(message('reply-1', 'assistant'), []);
  assert.deepEqual(part('reply-1', 'The passage says…'), [{ t: 'text', delta: 'The passage says…' }]);
});

test('OpenCode history returns a prompt\'s passage to its chip instead of raw text', () => {
  const quoted = 'what do you understand?\n\nSelected passages:\n- /home/me/notes/essay.md\n  > The tide rises.';
  const blocks = blocksForMessage(
    { id: 'prompt-1', sessionID: 'session-1', role: 'user' } as unknown as Parameters<typeof blocksForMessage>[0],
    [{ id: 'part-1', sessionID: 'session-1', messageID: 'prompt-1', type: 'text', text: quoted }] as unknown as Parameters<typeof blocksForMessage>[1],
  );
  assert.deepEqual(blocks, [{
    kind: 'user',
    id: 'prompt-1',
    text: 'what do you understand?',
    attachments: [{ path: '/home/me/notes/essay.md', name: 'essay.md', quote: 'The tide rises.' }],
  }]);
});

test('a table selection replays as its passage chip, for CSV and XLSX alike', () => {
  const table = 'Sheet 销售, cells A2:B3 (2 rows × 2 columns).\n\n| Row | A | B |\n| --- | --- | --- |\n| 2 | Pro | 12 |';
  const quoted = (file: string) =>
    `explain the change\n\nSelected passages:\n- ${file}\n${table.split('\n').map((line) => (line ? `  > ${line}` : '  >')).join('\n')}`;
  for (const file of ['/home/me/data/sales.xlsx', '/home/me/data/sales.csv']) {
    const blocks = blocksForMessage(
      { id: 'prompt-1', sessionID: 'session-1', role: 'user' } as unknown as Parameters<typeof blocksForMessage>[0],
      [{ id: 'part-1', sessionID: 'session-1', messageID: 'prompt-1', type: 'text', text: quoted(file) }] as unknown as Parameters<typeof blocksForMessage>[1],
    );
    assert.deepEqual(blocks, [{
      kind: 'user',
      id: 'prompt-1',
      text: 'explain the change',
      attachments: [{ path: file, name: path.basename(file), quote: table }],
    }]);
  }
});

test('OpenCode translator isolates sessions and classifies hosted allowance failures', () => {
  const translator = new OpenCodeEventTranslator();
  translator.bindSession('ours');
  assert.deepEqual(translator.translate({ type: 'session.idle', properties: { sessionID: 'other' } }), []);
  translator.beginTurn();
  const events = translator.translate({
    type: 'session.error',
    properties: {
      sessionID: 'ours',
      error: { name: 'APIError', data: { message: 'Free Agent credits are exhausted', isRetryable: false } },
    },
  });
  assert.deepEqual(events, [
    { t: 'error', message: 'Free Agent credits are exhausted', failure: { kind: 'allowance-exhausted' } },
    { t: 'turn-end', isError: true },
  ]);
});

test('OpenCode forwards current external-directory permission requests to the reader', () => {
  const translator = new OpenCodeEventTranslator();
  translator.bindSession('session-1');
  const event = {
    id: 'event-1', type: 'permission.asked' as const,
    properties: {
      id: 'permission-1', sessionID: 'session-1', permission: 'external_directory',
      patterns: ['/outside/*'], always: ['/outside/*'],
      metadata: { filepath: '/outside/reference.txt' },
      tool: { messageID: 'message-1', callID: 'call-1' },
    },
  };
  assert.deepEqual(translator.translate(event), [{
    t: 'permission', id: 'permission-1', toolUseId: 'call-1',
    name: 'external_directory', title: null, input: { filepath: '/outside/reference.txt' },
  }]);
  assert.deepEqual(translator.translate({
    ...event, properties: { ...event.properties, sessionID: 'other-session' },
  }), []);
});

test('Default streamed provider errors retain status, request ID and bounded response details on their turn', async (t) => {
  const { telemetry } = await import('../telemetry.ts');
  const captured: any[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: unknown) => captured.push(event));
  for (const type of ['session.error', 'message.updated']) {
    const h = modeHarness('auto');
    t.after(() => h.session.dispose());
    await settle();
    const turnId = '3b909c21-964f-4b12-a8f3-0d53131263ac';
    h.send({ t: 'prompt', text: 'Fixture', telemetryTurnId: turnId });
    await settle();
    const error = { name: 'APIError', data: { message: 'Daily limit reached', statusCode: 429,
      responseHeaders: { 'x-request-id': 'provider-42', authorization: 'must-not-serialize' }, responseBody: 'retry tomorrow token=secret-token' } };
    h.feed.emit('event', { type, properties: type === 'session.error' ? { sessionID: 'mode-session', error }
      : { info: { id: 'message-42', sessionID: 'mode-session', role: 'assistant', error } } });
    await settle();
    const failure = captured.pop();
    assert.equal(failure.turn_id, turnId);
    assert.equal(failure.diagnostic.causes[0].http_status, 429);
    assert.equal(failure.diagnostic.causes[0].request_id, 'provider-42');
    assert.match(failure.diagnostic.causes[0].response_body, /retry tomorrow/);
    assert.ok(!JSON.stringify(failure).includes('secret-token'));
    assert.ok(!JSON.stringify(failure).includes('must-not-serialize'));
    h.session.dispose();
  }
  assert.equal(safeOpenCodeInheritedEnvironment({ STASHBASE_TELEMETRY_DISABLED: '1' }).STASHBASE_TELEMETRY_DISABLED, '1');
});

const PROFILES: HostedAgentProfile[] = [
  { id: 'writer-fast', version: 3, displayName: 'Writer Fast', contextTokenLimit: 1_000_000, outputTokenLimit: 65_536, isDefault: true },
  { id: 'writer-pro', version: 7, displayName: 'Writer Pro', contextTokenLimit: 200_000, outputTokenLimit: 32_000, isDefault: false },
];

function modelHarness(options: {
  profiles?: HostedAgentProfile[] | Error;
  resume?: string;
  model?: string;
  storedModel?: string;
  beforeCreate?: () => Promise<void>;
} = {}) {
  const ws = new FakeWebSocket();
  const feed = new EventEmitter();
  const prompts: Array<{ model: { providerID: string; modelID: string } }> = [];
  const turns: Array<HostedAgentTurnModel | undefined> = [];
  const session = new OpenCodePanelSession(ws as unknown as WebSocket, {
    windowId: 'model-window', folder: '/workspace', access: 'auto',
    ...(options.resume ? { resume: options.resume } : {}),
    ...(options.model ? { model: options.model } : {}),
  }, {
    models: async () => {
      if (options.profiles instanceof Error) throw options.profiles;
      return options.profiles ?? PROFILES;
    },
    async client(directory) {
      return {
        event: { subscribe: async ({ signal }: { signal: AbortSignal }) => ({
          stream: (async function* () {
            for await (const [event] of on(feed, 'event', { signal })) {
              if (event === null) return;
              yield event;
            }
          })(),
        }) },
        session: {
          create: async () => {
            await options.beforeCreate?.();
            return { data: { id: 'model-session', title: 'New Chat', directory } };
          },
          get: async () => ({ data: { id: options.resume, title: 'Earlier', directory } }),
          messages: async () => ({ data: options.storedModel ? [
            { info: { id: 'u1', role: 'user', model: { providerID: 'stashbase', modelID: 'writer-fast' } }, parts: [] },
            { info: { id: 'a1', role: 'assistant' }, parts: [] },
            { info: { id: 'u2', role: 'user', model: { providerID: 'stashbase', modelID: options.storedModel } }, parts: [] },
          ] : [] }),
          promptAsync: async ({ body }: { body: typeof prompts[number] }) => {
            prompts.push(body);
            feed.emit('event', { type: 'session.status', properties: { sessionID: 'model-session', status: { type: 'busy' } } });
            return { data: true };
          },
          abort: async () => ({ data: true }),
        },
      } as never;
    },
    beginTurn: (_turnId, model) => { turns.push(model); },
    endTurn: () => {}, onExit: () => () => {}, close: async () => {},
  });
  return { ws, feed, session, prompts, turns,
    send: (event: unknown) => ws.emit('message', Buffer.from(JSON.stringify(event))),
    finishTurn: () => feed.emit('event', { type: 'session.status', properties: { sessionID: 'model-session', status: { type: 'idle' } } }),
    events: () => ws.sent.map(value => JSON.parse(value) as { t: string; [key: string]: unknown }),
  };
}

test('an ended native event stream fails the active turn and releases the session without replay', async (t) => {
  const h = modelHarness();
  t.after(() => h.session.dispose());
  await settle();
  h.send({ t: 'prompt', text: 'Keep this turn once' });
  await settle();
  assert.ok(h.events().some(event => event.t === 'turn-start'));
  h.feed.emit('event', null);
  await settle();
  assert.equal(h.ws.readyState, 3, 'an ended stream must not leave a seemingly live panel');
  assert.equal(h.events().filter(event => event.t === 'error').length, 1);
  assert.equal(h.events().filter(event => event.t === 'exit').length, 1);
  assert.match(String(h.events().find(event => event.t === 'error')?.message), /event stream ended/i);
  assert.equal(h.feed.listenerCount('event'), 0);
  assert.equal(h.prompts.length, 1, 'a transport failure must not replay a submitted turn');
});

test('stream EOF during initialization reports once even if native creation then rejects', async (t) => {
  let rejectCreate!: (error: Error) => void;
  const h = modelHarness({ beforeCreate: () => new Promise<void>((_, reject) => { rejectCreate = reject; }) });
  t.after(() => h.session.dispose());
  await settle();
  h.feed.emit('event', null);
  await settle();
  rejectCreate(new Error('Late native creation failure'));
  await settle();
  assert.equal(h.events().filter(event => event.t === 'error').length, 1);
  assert.equal(h.events().filter(event => event.t === 'exit').length, 1);
  assert.equal(h.events().filter(event => event.t === 'ready').length, 0);
});

test('a Default chat runs its main agent on the service default, whatever model is asked for', async (t) => {
  const harness = modelHarness({ model: 'writer-pro' });
  t.after(() => harness.session.dispose());
  await settle();
  assert.deepEqual(harness.events().find((event) => event.t === 'models'), {
    t: 'models',
    activeModel: 'writer-fast',
    models: [{ id: 'writer-fast', label: 'Writer Fast', description: '1M context · 64K output', isDefault: true }],
  });
  assert.ok(harness.events().findIndex((event) => event.t === 'models') < harness.events().findIndex((event) => event.t === 'ready'));

  harness.send({ t: 'prompt', text: 'First' });
  await settle();
  harness.finishTurn();
  await settle();
  // Models are chosen per role in Settings; a picked model is not a role.
  harness.send({ t: 'set-model', model: 'writer-pro' });
  await settle();
  harness.send({ t: 'prompt', text: 'Second' });
  await settle();

  assert.deepEqual(harness.turns, [{ profile: 'writer-fast' }, { profile: 'writer-fast' }]);
  assert.deepEqual(harness.prompts.map((prompt) => prompt.model.modelID), ['writer-fast', 'writer-fast']);
});

test('a resumed Default chat that last ran on another model continues on the service default', async (t) => {
  const harness = modelHarness({ resume: 'earlier', storedModel: 'retired-model' });
  t.after(() => harness.session.dispose());
  await settle();
  assert.equal(harness.events().find((event) => event.t === 'models')?.activeModel, 'writer-fast');
  harness.send({ t: 'prompt', text: 'Continue' });
  await settle();
  assert.deepEqual(harness.turns, [{ profile: 'writer-fast' }]);
});

test('an unreadable model list leaves the StashBase Agent on its unversioned default', async (t) => {
  const harness = modelHarness({ profiles: new Error('offline') });
  t.after(() => harness.session.dispose());
  await settle();
  assert.deepEqual(harness.events().find((event) => event.t === 'models'), { t: 'models', models: [] });
  harness.send({ t: 'prompt', text: 'Hello' });
  await settle();
  assert.deepEqual(harness.turns, [undefined]);
  assert.deepEqual(harness.prompts[0]?.model, { providerID: 'stashbase', modelID: 'stashbase-agent-default' });
});

test('OpenCode config lists one model per hosted profile and caps local compaction context at 200K', () => {
  const smaller: HostedAgentProfile = {
    id: 'writer-compact', version: 1, displayName: 'Writer Compact', contextTokenLimit: 128_000, outputTokenLimit: 16_000, isDefault: false,
  };
  const config = buildOpenCodeConfig({ apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1', model: 'stashbase-agent-default' }, '/mcp', {}, [...PROFILES, smaller]);
  assert.equal(config.model, 'stashbase/writer-fast');
  const models = config.provider!.stashbase!.models!;
  assert.deepEqual(Object.keys(models), ['writer-fast', 'writer-pro', 'writer-compact']);
  assert.deepEqual(models['writer-fast']!.limit, { context: 200_000, output: 65_536 });
  assert.deepEqual(models['writer-pro']!.limit, { context: 200_000, output: 32_000 });
  assert.deepEqual(models['writer-compact']!.limit, { context: 128_000, output: 16_000 });
  const legacy = buildOpenCodeConfig({ apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1', model: 'stashbase-agent-default' }, '/mcp');
  assert.equal(legacy.model, 'stashbase/stashbase-agent-default');
  assert.deepEqual(Object.keys(legacy.provider!.stashbase!.models!), ['stashbase-agent-default']);
  assert.deepEqual(legacy.provider!.stashbase!.models!['stashbase-agent-default']!.limit, { context: 200_000, output: 32_000 });
});

test('unknown model completion retains native finish evidence and the upstream stream failure on its turn', async (t) => {
  const { telemetry } = await import('../telemetry.ts');
  const captured: any[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: unknown) => captured.push(event));
  const h = modeHarness('auto', '/workspace', true, false, () => ({
    message: 'Model stream: done=false, finish_reason=missing', request_id: 'gateway-request-42',
    cause: Object.assign(new Error('terminated'), { code: 'UND_ERR_SOCKET' }),
  }));
  t.after(() => h.session.dispose());
  await settle();
  const turnId = '3b909c21-964f-4b12-a8f3-0d53131263ac';
  h.send({ t: 'prompt', text: 'PRIVATE PROMPT', telemetryTurnId: turnId });
  await settle();
  h.feed.emit('event', { type: 'message.part.updated', properties: { part: {
    id: 'finish-42', sessionID: 'mode-session', messageID: 'message-42', type: 'step-finish',
    reason: 'unknown', tokens: { input: 12, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0,
  } } });
  h.feed.emit('event', { type: 'session.idle', properties: { sessionID: 'mode-session' } });
  await settle();
  const failure = captured.find(event => event.event === 'application_error');
  assert.equal(failure.turn_id, turnId);
  assert.match(JSON.stringify(failure.diagnostic), /message-42/);
  assert.match(JSON.stringify(failure.diagnostic), /unknown/);
  assert.match(JSON.stringify(failure.diagnostic), /gateway-request-42/);
  assert.match(JSON.stringify(failure.diagnostic), /UND_ERR_SOCKET/);
  assert.doesNotMatch(JSON.stringify(failure.diagnostic), /PRIVATE PROMPT/);
});

test('OpenCode history replay marks aborted, errored, and orphaned tool-call turns as stopped', () => {
  const aborted = blocksForMessage(
    {
      id: 'm-abort',
      sessionID: 's1',
      role: 'assistant',
      error: { name: 'MessageAbortedError', data: { message: 'Aborted' } },
      time: { created: 1, completed: 2 },
    } as never,
    [{
      id: 'p1', sessionID: 's1', messageID: 'm-abort', type: 'tool', callID: 'c1', tool: 'read',
      state: { status: 'completed', input: { filePath: 'a.md' }, output: 'hello', title: 'Read', metadata: {}, time: { start: 1, end: 2 } },
    }] as never,
  );
  assert.deepEqual(aborted.map(b => [b.kind, b.kind === 'notice' ? b.text : b.kind === 'tool' ? b.status : undefined]), [
    ['tool', 'done'],
    ['notice', 'Stopped.'],
  ]);

  const interrupted = blocksForMessage(
    {
      id: 'm-drop',
      sessionID: 's1',
      role: 'assistant',
      error: {
        name: 'UnknownError',
        data: { message: JSON.stringify({ code: 'agent_response_interrupted', message: 'raw' }) },
      },
      time: { created: 1, completed: 2 },
    } as never,
    [{
      id: 'p2', sessionID: 's1', messageID: 'm-drop', type: 'tool', callID: 'c2', tool: 'read',
      state: { status: 'running', input: { filePath: 'b.md' }, time: { start: 1 } },
    }] as never,
  );
  assert.equal(interrupted[0]?.kind, 'tool');
  assert.equal(interrupted[0]?.kind === 'tool' && interrupted[0].status, 'cancelled');
  assert.equal(interrupted[1]?.kind, 'notice');
  assert.match(interrupted[1]?.kind === 'notice' ? interrupted[1].text : '', /^Stopped — The agent model response was interrupted\./u);

  const orphaned = sessionMessagesToBlocks(
    [
      { info: { id: 'u1', sessionID: 's1', role: 'user' } as never, parts: [{ id: 't0', sessionID: 's1', messageID: 'u1', type: 'text', text: 'Check files' } as never] },
      {
        info: { id: 'a1', sessionID: 's1', role: 'assistant', finish: 'tool-calls', time: { created: 1, completed: 2 } } as never,
        parts: [{
          id: 'p3', sessionID: 's1', messageID: 'a1', type: 'tool', callID: 'c3', tool: 'read',
          state: { status: 'completed', input: { filePath: 'c.md' }, output: 'ok', title: 'Read', metadata: {}, time: { start: 1, end: 2 } },
        } as never],
      },
    ],
    [{ file: 'c.md', before: 'old', after: 'new', additions: 1, deletions: 1 }],
  );
  assert.deepEqual(orphaned.map(b => b.kind), ['user', 'tool', 'tool', 'notice']);
  const trailing = orphaned.at(-1);
  assert.equal(trailing?.kind === 'notice' ? trailing.text : undefined, 'Stopped before finishing.');

  const orphanedUser = sessionMessagesToBlocks([
    { info: { id: 'u2', sessionID: 's1', role: 'user' } as never, parts: [{ id: 't1', sessionID: 's1', messageID: 'u2', type: 'text', text: 'Stopped before reply' } as never] },
  ]);
  assert.deepEqual(
    orphanedUser.map((b) => [b.kind, b.kind === 'user' || b.kind === 'notice' ? b.text : undefined]),
    [
      ['user', 'Stopped before reply'],
      ['notice', 'Stopped before finishing.'],
    ],
  );
});
