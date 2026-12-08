import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import {
  openAgentSocket, reattachAgentSocket, type AgentRuntimeSocket,
} from './agent-socket-continuity.ts';
import { attachAgentDiagnostics } from './error-reporting.ts';
import { telemetry } from './telemetry.ts';
import type { TelemetryEvent } from '../shared/protocols/http/telemetry.ts';

test('real WebSockets can replace a stale leg and recover an exit more than once', { timeout: 5_000 }, async (t) => {
  const observed: TelemetryEvent[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: TelemetryEvent) => observed.push(event));
  const originalConnectionId = 'd810ad3c-1ad2-4169-99be-7755c336b617';
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const clients: WebSocket[] = [];
  let runtime: AgentRuntimeSocket | undefined;
  let closed = 0;
  t.after(async () => {
    runtime?.close();
    for (const client of clients) client.terminate();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `ws://127.0.0.1:${address.port}`;
  const binding = { agent: 'stashbase', folder: process.cwd(), windowId: 'original-window' };
  server.on('connection', (socket, request) => {
    const query = new URL(request.url!, origin).searchParams;
    const ticket = query.get('ticket');
    if (ticket) {
      reattachAgentSocket(socket, { ...binding, windowId: query.get('window') ?? binding.windowId }, {
        ticket, after: Number(query.get('after')), ...(query.has('retire') ? { retire: true } : {}),
      });
      return;
    }
    runtime = openAgentSocket(socket, binding);
    attachAgentDiagnostics(runtime, 'stashbase', originalConnectionId);
    runtime.once('close', () => { closed += 1; });
    runtime.send(JSON.stringify({ t: 'ready' }));
  });

  const connect = (path: string) => {
    const client = new WebSocket(origin + path);
    clients.push(client);
    const messages = on(client, 'message', { signal: t.signal });
    return { client, receive: async () => JSON.parse(String((await messages.next()).value![0])) };
  };
  const initial = connect('/');
  const { ticket, t: frameType } = await initial.receive();
  assert.equal(frameType, 'connection-ticket');
  assert.deepEqual(await initial.receive(), { t: 'stream', sequence: 1, event: { t: 'ready' } });
  assert.ok(runtime);

  const invalidCursor = connect(`/?ticket=${ticket}&after=5`);
  assert.deepEqual(await invalidCursor.receive(), { t: 'reconnect-expired' });
  assert.equal(initial.client.readyState, WebSocket.OPEN);
  assert.equal(closed, 0);

  // The new leg can reach the host before the old TCP connection reports loss.
  const oldClosed = once(initial.client, 'close');
  const replacement = connect(`/?ticket=${ticket}&after=1`);
  assert.deepEqual(await replacement.receive(), { t: 'reattached', through: 1 });
  assert.deepEqual(await oldClosed, [1000, Buffer.from('session_disposed')]);
  assert.equal(closed, 0);
  const recovery = observed.find(event => event.event === 'agent_connection_reattached');
  assert.equal(recovery?.previous_connection_id, originalConnectionId);
  assert.notEqual(recovery?.connection_id, originalConnectionId);
  assert.equal(recovery?.replayed_frames, 0);
  const input = new Promise<string>((resolve) => runtime?.once('message', (data) => resolve(String(data))));
  const receipt = '3b909c21-964f-4b12-a8f3-0d53131263ac';
  const command = { t: 'permission-reply', id: 'permission-1', allow: false, receipt };
  replacement.client.send(JSON.stringify(command));
  assert.deepEqual(JSON.parse(await input), command);
  assert.deepEqual(await replacement.receive(), { t: 'stream', sequence: 2, event: { t: 'command-received', receipt } });

  // Exit while the old leg still appears open to the host. The window may
  // already have lost the connection and never see these last frames.
  assert.equal(runtime.readyState, runtime.OPEN);
  const text = { t: 'text', delta: 'Partial output' };
  const exit = { t: 'exit', message: 'Native runtime failed.' };
  runtime.send(JSON.stringify(text));
  runtime.send(JSON.stringify(exit));
  runtime.close(1000, 'session_disposed');
  assert.equal(closed, 1);

  for (const after of [2, 3]) {
    const recovered = connect(`/?ticket=${ticket}&after=${after}`);
    const recoveredClosed = once(recovered.client, 'close');
    assert.deepEqual(await recovered.receive(), { t: 'reattached', through: 4 });
    if (after === 2) assert.deepEqual(await recovered.receive(), { t: 'stream', sequence: 3, event: text });
    assert.deepEqual(await recovered.receive(), { t: 'stream', sequence: 4, event: exit });
    assert.equal((await recoveredClosed)[0], 1000);
  }
  assert.equal(closed, 1);
  const retire = `/?ticket=${ticket}&after=4&retire=1`;
  assert.deepEqual(await connect(`${retire}&window=other`).receive(), { t: 'reconnect-expired' });
  assert.deepEqual(await once(connect(retire).client, 'close'), [1000, Buffer.from('session_disposed')]);
  assert.deepEqual(await connect(`/?ticket=${ticket}&after=4`).receive(), { t: 'reconnect-expired' });

  const departing = connect('/');
  const { ticket: departingTicket } = await departing.receive();
  await departing.receive();
  const dropped = once(departing.client, 'close');
  departing.client.terminate();
  await dropped;
  assert.equal(closed, 1);
  assert.deepEqual(await once(connect(`/?ticket=${departingTicket}&after=1&retire=1`).client, 'close'),
    [1000, Buffer.from('session_disposed')]);
  assert.equal(closed, 2);
});
