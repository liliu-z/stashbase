import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { createClientErrorHandler } from './client-error.ts';
import { attachAgentDiagnostics, beginAgentDiagnosticTurn, observeAgentSocketDrop } from './error-reporting.ts';
import { createPowerLifecycle, powerLifecycle } from './power-lifecycle.ts';
import { mountInternalPowerLifecycleRoute } from './routes/internal-power-lifecycle.ts';
import { telemetry } from './telemetry.ts';

function fakeSocket(): AgentRuntimeSocket {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    OPEN: 1,
    readyState: 1,
    send() {},
    close(code?: number) { emitter.emit('close', code ?? 1000); },
  });
}

test('power lifecycle tracks suspend/resume windows, wake jumps, and missed-resume self-healing', () => {
  let clock = 100_000;
  const tracker = createPowerLifecycle({ now: () => clock, correlationWindowMs: 15_000, wakeGapThresholdMs: 15_000 });

  assert.equal(tracker.isSuspendWindow(), false);

  tracker.record('suspend');
  assert.equal(tracker.isSuspendWindow(), true);

  // Remains true across a 6-minute sleep before resume arrives.
  clock += 360_000;
  assert.equal(tracker.isSuspendWindow(), true);

  tracker.record('resume');
  assert.equal(tracker.isSuspendWindow(), true);
  clock += 14_999;
  assert.equal(tracker.isSuspendWindow(), true);
  clock += 2;
  assert.equal(tracker.isSuspendWindow(), false);

  // A large wall-clock wake jump marks a suspend window even without a suspend HTTP call.
  clock += 180_000;
  tracker.observeWakeTick(180_000);
  assert.equal(tracker.isSuspendWindow(), true);
  clock += 16_000;
  assert.equal(tracker.isSuspendWindow(), false);

  // A missed resume self-heals once normal ticks pass past the correlation window.
  tracker.record('suspend');
  clock += 20_000;
  tracker.observeWakeTick(5_000);
  assert.equal(tracker.isSuspendWindow(), false);
});

test('internal power lifecycle route requires the process-private token and validates stage', async (t) => {
  const recorded: string[] = [];
  const app = express();
  app.use(express.json());
  mountInternalPowerLifecycleRoute(app, { token: 'secret-token', record: (stage) => recorded.push(stage) });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  const forbidden = await fetch(`${base}/api/internal/power-lifecycle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-stashbase-shutdown-token': 'wrong' },
    body: JSON.stringify({ stage: 'suspend' }),
  });
  assert.equal(forbidden.status, 403);

  const invalid = await fetch(`${base}/api/internal/power-lifecycle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-stashbase-shutdown-token': 'secret-token' },
    body: JSON.stringify({ stage: 'hibernate' }),
  });
  assert.equal(invalid.status, 400);

  const ok = await fetch(`${base}/api/internal/power-lifecycle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-stashbase-shutdown-token': 'secret-token' },
    body: JSON.stringify({ stage: 'suspend' }),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(recorded, ['suspend']);
});

test('suspend-induced agent socket 1006 omits application_error and classifies the turn as system_suspended', (t) => {
  t.after(() => powerLifecycle.reset());
  const events: Array<Record<string, unknown>> = [];
  const turnObservations: Array<[string | undefined, Record<string, unknown>]> = [];
  t.mock.method(telemetry, 'scoped', () => (event: Record<string, unknown>) => events.push(event));
  t.mock.method(telemetry, 'observeTurn', (turnId: string | undefined, observation: Record<string, unknown>) => {
    turnObservations.push([turnId, observation]);
  });

  // Scenario 1: socket drops during suspend, then grace expires long after resume.
  const turnId = '11111111-1111-4111-8111-111111111111';
  const suspendedSocket = fakeSocket();
  attachAgentDiagnostics(suspendedSocket, 'antigravity');
  beginAgentDiagnosticTurn(suspendedSocket, turnId);
  powerLifecycle.record('suspend', Date.now() - 360_000);
  observeAgentSocketDrop(suspendedSocket, 1006);
  powerLifecycle.record('resume', Date.now() - 60_000);
  assert.equal(powerLifecycle.isSuspendWindow(), false);
  suspendedSocket.emit('close', 1006);

  assert.equal(events.some((e) => e.event === 'application_error'), false);
  assert.equal(
    (events.find((e) => e.event === 'agent_connection_closed')?.context as { close_reason?: string } | undefined)?.close_reason,
    'system_suspended',
  );
  assert.deepEqual(turnObservations.at(-1), [turnId, { outcome: 'interrupted', reason: 'system_suspended' }]);

  // Scenario 2: normal unexpected 1006 outside any suspend window still records application_error.
  const normalTurnId = '22222222-2222-4222-8222-222222222222';
  const normalSocket = fakeSocket();
  attachAgentDiagnostics(normalSocket, 'antigravity');
  beginAgentDiagnosticTurn(normalSocket, normalTurnId);
  observeAgentSocketDrop(normalSocket, 1006);
  normalSocket.emit('close', 1006);

  assert.equal(events.some((e) => e.event === 'application_error'), true);
  assert.deepEqual(turnObservations.at(-1), [normalTurnId, { outcome: 'interrupted', reason: 'connection_lost' }]);
});

test('renderer client-error skips application_error only for suspend-window transport disconnects', (t) => {
  t.after(() => powerLifecycle.reset());
  const captured: Array<{ operation: string }> = [];
  t.mock.method(telemetry, 'captureError', (_body: unknown, ctx: { operation: string }) => captured.push(ctx));
  const handler = createClientErrorHandler({ warn() {} });
  const send = (body: Record<string, unknown>) => handler(
    { body } as never,
    { json() { return this; } } as never,
    (() => {}) as never,
  );

  powerLifecycle.record('suspend');
  // Unclean WS close and HTTP transport abort during suspend are not application_error.
  send({
    operation: 'agent-connection',
    message: 'Agent connection closed unexpectedly (code 1006, clean false).',
    context: { close_code: 1006, was_clean: false, close_initiator: 'unknown', close_reason: 'socket_closed' },
  });
  send({
    operation: 'http-transport',
    message: 'Failed to fetch',
    context: { method: 'GET', route: '/api/projects', elapsed_ms: 42 },
  });
  assert.equal(captured.length, 0);

  // Protocol bugs (no close_reason) and React render crashes still report even during a suspend window.
  send({
    operation: 'agent-connection',
    message: 'Agent returned an invalid frame.',
    context: { connection_id: '33333333-3333-4333-8333-333333333333' },
  });
  send({ operation: 'render', message: 'Cannot read properties of undefined' });
  assert.deepEqual(captured.map((entry) => entry.operation), ['agent-connection', 'render']);

  // Outside a suspend window, WS 1006 still reports as application_error.
  powerLifecycle.reset();
  send({
    operation: 'agent-connection',
    message: 'Agent connection closed unexpectedly (code 1006, clean false).',
    context: { close_code: 1006, was_clean: false, close_initiator: 'unknown', close_reason: 'socket_closed' },
  });
  assert.deepEqual(captured.map((entry) => entry.operation), ['agent-connection', 'render', 'agent-connection']);
});

test('powerLifecycle clears suspended state if wall clock steps backwards on wake (NTP sync)', () => {
  const lifecycle = createPowerLifecycle({ correlationWindowMs: 15_000, wakeGapThresholdMs: 15_000 });
  lifecycle.record('suspend', 100_000);
  assert.equal(lifecycle.isSuspendWindow(100_000), true);
  // Wall clock jumped backwards on wake, followed by a normal 5s tick.
  lifecycle.observeWakeTick(5_000, 90_000);
  assert.equal(lifecycle.isSuspendWindow(90_000), false);
});
