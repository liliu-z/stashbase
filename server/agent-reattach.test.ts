import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import type { WebSocket } from 'ws';
import { connectAgentSocket } from './agent-reattach.ts';

/** The raw-socket surface the stand-in drives. */
function rawSocket() {
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    sent: [] as string[],
    send(data: string) { socket.sent.push(data); },
    close() { socket.drop(1000); },
    terminate() { socket.readyState = 3; },
    drop(code = 1006) { socket.readyState = 3; socket.emit('close', code, Buffer.alloc(0)); },
  });
  return socket;
}

const scope = (resume?: string, reattach = false) => ({ agent: 'stashbase', windowId: 'w1', folder: os.tmpdir(), resume, reattach });

function runningTurn(sessionId: string) {
  const first = rawSocket();
  const connection = connectAgentSocket(first as unknown as WebSocket, scope())!;
  const closes: number[] = [];
  const received: string[] = [];
  connection.on('close', (code: number) => closes.push(code));
  connection.on('message', (data: Buffer) => received.push(String(data)));
  connection.send(JSON.stringify({ t: 'session-id', id: sessionId }));
  connection.send('{"t":"turn-start"}');
  return { first, connection, closes, received };
}

test('a running turn outlives a dropped window socket and the reconnect receives what it missed', () => {
  const { first, connection, closes, received } = runningTurn('s-resumed');
  first.drop();
  assert.equal(connection.readyState, 1, 'the runtime still sees an open socket');
  connection.send('{"t":"text","delta":"later"}');
  connection.send('{"t":"turn-end","isError":false}');

  const second = rawSocket();
  assert.equal(connectAgentSocket(second as unknown as WebSocket, scope('s-resumed', true)), null);
  assert.deepEqual(second.sent, ['{"t":"ready","resumedTurn":true}', '{"t":"text","delta":"later"}', '{"t":"turn-end","isError":false}']);
  second.emit('message', Buffer.from('{"t":"interrupt"}'), false);
  assert.deepEqual(received, ['{"t":"interrupt"}']);
  connection.send('{"t":"notice","message":"live"}');
  assert.equal(second.sent.at(-1), '{"t":"notice","message":"live"}');
  assert.deepEqual(closes, []);
});

test('an idle drop, an expired gap and a fresh open of the chat close as the raw socket would', (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());

  const idle = rawSocket();
  const idleConnection = connectAgentSocket(idle as unknown as WebSocket, scope())!;
  const idleCloses: number[] = [];
  idleConnection.on('close', (code: number) => idleCloses.push(code));
  idleConnection.send(JSON.stringify({ t: 'session-id', id: 's-idle' }));
  idle.drop();
  assert.deepEqual(idleCloses, [1006], 'no turn: nothing to keep');

  const expired = runningTurn('s-expired');
  expired.first.drop();
  mock.timers.tick(59_000);
  assert.deepEqual(expired.closes, []);
  mock.timers.tick(1_000);
  assert.deepEqual(expired.closes, [1006], 'the session disposes once the grace period ends');
  assert.notEqual(connectAgentSocket(rawSocket() as unknown as WebSocket, scope('s-expired', true)), null);

  const replaced = runningTurn('s-replaced');
  replaced.first.drop();
  assert.notEqual(connectAgentSocket(rawSocket() as unknown as WebSocket, scope('s-replaced')), null);
  assert.deepEqual(replaced.closes, [1006], 'a fresh open never runs beside a held turn');

  const stopped = runningTurn('s-stopped');
  stopped.first.drop();
  stopped.connection.close(1000, 'session_disposed');
  assert.deepEqual(stopped.closes, [1000], 'the runtime can still end a held session');
});
