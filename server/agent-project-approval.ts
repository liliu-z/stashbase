import { randomUUID } from 'node:crypto';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { agentClientEventSchema, type AgentServerEvent } from '../shared/protocols/websocket/agent-session.ts';

export type ProjectApproval = Pick<Extract<AgentServerEvent, { t: 'permission' }>, 'name' | 'title' | 'input' | 'approvalScopes'>;
export type ProjectApprovalDecision = { allowed: boolean; scope?: 'session' | 'always' | 'session-commands' };
export const PROJECT_APPROVAL_TIMEOUT_MS = 60_000;

/** Host operations resolve their own cards before reading any source data. */
export function createAgentProjectApproval(socket: AgentRuntimeSocket, turnInFlight: () => boolean) {
  const pending = new Map<string, (decision: ProjectApprovalDecision) => void>();
  const rememberedSensitivePaths = new Set<string>();
  const send = socket.send.bind(socket);
  let turn = new AbortController();
  const retire = () => {
    for (const finish of pending.values()) finish({ allowed: false });
    turn.abort();
  };
  const onMessage = (raw: unknown) => {
    const data = String(raw);
    if (!pending.size && !/"(?:close|interrupt|set-mode|switchToTurbo)"/.test(data)) return;
    try {
      const event = agentClientEventSchema.parse(JSON.parse(data));
      if (event.t === 'permission-reply') {
        if (event.allow && event.switchToTurbo) {
          rememberedSensitivePaths.clear();
          for (const finish of [...pending.values()]) finish({ allowed: true });
        } else {
          pending.get(event.id)?.({ allowed: event.allow, ...(event.scope ? { scope: event.scope } : {}) });
        }
      }
      if (event.t === 'close' || event.t === 'interrupt') retire();
      if (event.t === 'set-mode') {
        rememberedSensitivePaths.clear();
        if (!turn.signal.aborted) {
          retire();
          turn = new AbortController();
        }
      }
    } catch { /* The native adapter owns invalid input. */ }
  };
  socket.on('message', onMessage);
  const observeSend: typeof socket.send = (data, ...args: unknown[]) => {
    if (/^\{"t":"(?:turn-start|turn-end|exit)"/.test(data)) {
      retire();
      if (data.startsWith('{"t":"turn-start"')) turn = new AbortController();
    }
    (send as (data: string, ...args: unknown[]) => void)(data, ...args);
  };
  socket.send = observeSend;
  socket.once('close', retire);

  return {
    captureTurn: () => turn.signal,
    hasSensitiveReadGrant: (key: string) => rememberedSensitivePaths.has(key),
    grantSensitiveRead: (key: string) => { rememberedSensitivePaths.add(key); },
    request(approval: ProjectApproval, signal?: AbortSignal): Promise<ProjectApprovalDecision> {
      if (!turnInFlight() || signal?.aborted || socket.readyState !== socket.OPEN) return Promise.resolve({ allowed: false });
      const id = randomUUID();
      return new Promise<ProjectApprovalDecision>((resolve) => {
        const finish = (decision: ProjectApprovalDecision) => {
          if (!pending.delete(id)) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abandon);
          const allowed = decision.allowed && !signal?.aborted && turnInFlight();
          resolve(allowed ? decision : { allowed: false });
        };
        const abandon = () => {
          finish({ allowed: false });
          if (socket.readyState === socket.OPEN && turnInFlight()) {
            try {
              send(JSON.stringify({ t: 'tool-result', id, content: 'Approval expired or was withdrawn.', isError: true }));
            } catch { /* The socket may have closed. */ }
          }
        };
        const timer = setTimeout(abandon, PROJECT_APPROVAL_TIMEOUT_MS);
        timer.unref();
        pending.set(id, finish);
        signal?.addEventListener('abort', abandon, { once: true });
        try {
          send(JSON.stringify({ t: 'permission', id, toolUseId: id, ...approval }));
        } catch { finish({ allowed: false }); }
      });
    },
    dispose() {
      rememberedSensitivePaths.clear();
      retire();
      socket.off('message', onMessage);
      socket.off('close', retire);
      if (socket.send === observeSend) socket.send = send;
    },
  };
}
