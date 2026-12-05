import { expect, it, vi } from 'vite-plus/test';

import { AGENT_REATTACH_GRACE_MS } from '@/protocols/websocket/agent-session';
import { httpClient } from '@/test/fakes/http';

import { createAgentSessionAdapter } from './session-api';

type MessageListener = (event: { data: unknown }) => void;
type CloseListener = (event?: Pick<CloseEvent, 'code' | 'reason' | 'wasClean'>) => void;
class Socket {
  readyState = 1;
  send = vi.fn();
  close = vi.fn();
  removeEventListener = vi.fn();
  private message?: MessageListener;
  private closed?: CloseListener;

  addEventListener(type: 'message', listener: MessageListener): void;
  addEventListener(type: 'close', listener: CloseListener): void;
  addEventListener(type: string, listener: MessageListener | CloseListener) {
    if (type === 'message') this.message = listener as MessageListener;
    else this.closed = listener as CloseListener;
  }

  receive(data: unknown) {
    this.message?.({ data: JSON.stringify(data) });
  }

  drop() {
    this.closed?.({ code: 1006, reason: '', wasClean: false });
  }
}

it.each([true, false])(
  'reattaches only when the host received the active prompt (%s)',
  (received) => {
    const initial = new Socket();
    const socket = new Socket();
    const createSocket = vi
      .fn<(url: string) => Socket>()
      .mockReturnValueOnce(initial)
      .mockReturnValueOnce(socket);
    const port = createAgentSessionAdapter(httpClient(), 'http://localhost', createSocket);
    const events = vi.fn();
    const closed = vi.fn();
    const reattached = vi.fn();
    const refused = vi.fn();
    const invalid = vi.fn();
    const connection = port.connect(
      { agent: 'stashbase', scope: { kind: 'folder', path: '/Research' } },
      {
        onClose: closed,
        onEvent: events,
        onInvalidResponse: invalid,
        onReattached: reattached,
        onReattachRefused: refused,
      },
    );
    const ticket = crypto.randomUUID();
    initial.receive({ t: 'connection-ticket', ticket });
    initial.receive({ t: 'stream', sequence: 1, event: { t: 'ready' } });
    const turnId = crypto.randomUUID();
    expect(
      connection.send?.({
        kind: 'prompt',
        text: 'Continue the draft',
        skill: null,
        telemetryTurnId: turnId,
      }),
    ).toBe(true);
    const first = { t: 'stream', sequence: 2, event: { t: 'text', delta: 'First ' } };
    if (received) initial.receive(first);
    initial.drop();
    expect(closed).toHaveBeenCalledWith(AGENT_REATTACH_GRACE_MS);
    connection.reattach?.();
    const url = new URL(createSocket.mock.calls[1]?.[0] ?? '');
    expect(url.searchParams.get('ticket')).toBe(ticket);
    expect(url.searchParams.get('after')).toBe(received ? '2' : '1');
    socket.receive({
      t: 'reattached',
      through: received ? 4 : 1,
      ...(received ? { receivedTurnId: turnId } : {}),
    });
    if (received) {
      socket.receive(first);
      socket.receive({ t: 'stream', sequence: 3, event: { t: 'text', delta: 'reply' } });
      socket.receive({ t: 'stream', sequence: 4, event: { t: 'turn-end', isError: false } });
    }
    expect(reattached).toHaveBeenCalledTimes(received ? 1 : 0);
    expect(refused).toHaveBeenCalledTimes(received ? 0 : 1);
    const reply = [
      { kind: 'text', delta: 'First ' },
      { kind: 'text', delta: 'reply' },
      { kind: 'turn-ended', isError: false },
    ];
    expect(events.mock.calls.map(([event]) => event)).toEqual([
      { kind: 'ready' },
      ...(received ? reply : []),
    ]);
    expect(invalid).not.toHaveBeenCalled();
    expect(socket.send).not.toHaveBeenCalled();
    connection.close();
  },
);

it('confirms only received decisions and lets the user retry a lost decision after replay', () => {
  const initial = new Socket();
  const replacement = new Socket();
  const retire = new Socket();
  const factory = vi
    .fn<(url: string) => Socket>()
    .mockReturnValueOnce(initial)
    .mockReturnValueOnce(replacement)
    .mockReturnValueOnce(retire);
  const connection = createAgentSessionAdapter(httpClient(), 'http://localhost', factory).connect(
    { agent: 'stashbase', scope: { kind: 'folder', path: '/Research' } },
    { onClose: vi.fn(), onEvent: vi.fn(), onInvalidResponse: vi.fn() },
  );
  const ticket = crypto.randomUUID();
  initial.receive({ t: 'connection-ticket', ticket });
  initial.receive({ t: 'stream', sequence: 1, event: { t: 'ready' } });
  const confirmPermission = vi.fn();
  const confirmStop = vi.fn();
  const decision = {
    kind: 'reply-permission',
    id: 'review',
    allow: true,
    always: null,
    answers: null,
  } as const;
  expect(connection.sendConfirmed?.(decision, confirmPermission)).toBe(true);
  expect(connection.sendConfirmed?.({ kind: 'interrupt' }, confirmStop)).toBe(true);
  expect(connection.sendConfirmed?.(decision, confirmPermission)).toBe(false);
  expect(confirmPermission).not.toHaveBeenCalled();
  expect(confirmStop).not.toHaveBeenCalled();
  const { receipt } = JSON.parse(initial.send.mock.calls[0]?.[0] ?? '{}');
  initial.drop();
  connection.reattach?.();
  replacement.receive({ t: 'reattached', through: 2 });
  replacement.receive({ t: 'stream', sequence: 2, event: { t: 'command-received', receipt } });
  expect(confirmPermission).toHaveBeenCalledOnce();
  expect(confirmStop).not.toHaveBeenCalled();
  expect(replacement.send).not.toHaveBeenCalled();
  expect(connection.sendConfirmed?.({ kind: 'interrupt' }, confirmStop)).toBe(true);
  replacement.drop();
  connection.close();
  const retirement = new URL(factory.mock.calls[2]?.[0] ?? '');
  expect(retirement.searchParams.get('ticket')).toBe(ticket);
  expect(retirement.searchParams.get('retire')).toBe('1');
  retire.drop();
});
