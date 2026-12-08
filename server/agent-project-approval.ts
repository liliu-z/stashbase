import { randomUUID } from 'node:crypto';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { agentClientEventSchema, type AgentServerEvent } from '../shared/protocols/websocket/agent-session.ts';

export type ProjectApproval = Pick<Extract<AgentServerEvent, { t: 'permission' }>, 'name' | 'title' | 'input'>;

/** Host operations resolve their own cards before reading any source data. */
export function createAgentProjectApproval(socket: AgentRuntimeSocket, turnInFlight: () => boolean) {
  const pending = new Map<string, (allowed: boolean) => void>();
  const send = socket.send.bind(socket);
  const cancel = () => {
    for (const finish of pending.values()) finish(false);
  };
  const onMessage = (raw: unknown) => {
    if (!pending.size) return;
    try {
      const event = agentClientEventSchema.parse(JSON.parse(String(raw)));
      if (event.t === 'permission-reply') pending.get(event.id)?.(event.allow);
      if (event.t === 'close' || event.t === 'interrupt' || event.t === 'set-mode') cancel();
    } catch { /* The native adapter owns invalid input. */ }
  };
  socket.on('message', onMessage);
  const observeSend: typeof socket.send = (data, ...args: unknown[]) => {
    if (pending.size && /^\{"t":"(?:turn-end|exit)"/.test(data)) cancel();
    (send as (data: string, ...args: unknown[]) => void)(data, ...args);
  };
  socket.send = observeSend;
  socket.once('close', cancel);

  return {
    request(approval: ProjectApproval, signal?: AbortSignal): Promise<boolean> {
      if (!turnInFlight() || signal?.aborted || socket.readyState !== socket.OPEN) return Promise.resolve(false);
      const id = randomUUID();
      return new Promise<boolean>((resolve) => {
        const finish = (allowed: boolean) => {
          if (!pending.delete(id)) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abandon);
          resolve(allowed && !signal?.aborted && turnInFlight());
        };
        const abandon = () => {
          finish(false);
          if (socket.readyState === socket.OPEN && turnInFlight()) {
            try {
              send(JSON.stringify({ t: 'tool-result', id, content: 'Approval expired or was withdrawn.', isError: true }));
            } catch { /* The socket may have closed. */ }
          }
        };
        const timer = setTimeout(abandon, 60_000);
        timer.unref();
        pending.set(id, finish);
        signal?.addEventListener('abort', abandon, { once: true });
        try {
          send(JSON.stringify({ t: 'permission', id, toolUseId: id, ...approval }));
        } catch { finish(false); }
      });
    },
    dispose() {
      cancel();
      socket.off('message', onMessage);
      socket.off('close', cancel);
      if (socket.send === observeSend) socket.send = send;
    },
  };
}
