import { randomUUID } from 'node:crypto';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { AgentApprovalGate } from './agent-approval-gate.ts';
import { agentClientEventSchema, clampAgentServerEvent, type AgentServerEvent } from '../shared/protocols/websocket/agent-session.ts';

export type ProjectApproval = Pick<Extract<AgentServerEvent, { t: 'permission' }>, 'name' | 'title' | 'input' | 'approvalScopes'>;
export type ProjectApprovalDecision = { allowed: boolean };
export type ProjectApprovalOutcome = 'card_shown' | 'card_allow' | 'card_deny' | 'card_switch_turbo' | 'card_cancelled' | 'card_timeout';
export const PROJECT_APPROVAL_TIMEOUT_MS = 60_000;

/** Host operations resolve their own cards before reading any source data. */
export function createAgentProjectApproval(
  socket: AgentRuntimeSocket,
  turnInFlight: () => boolean,
  hooks?: {
    onWaiting?: () => void;
    onDecision?: (decision: ProjectApprovalOutcome) => void;
  },
) {
  const gate = new AgentApprovalGate<{ resolve: (decision: ProjectApprovalDecision, outcome?: ProjectApprovalOutcome) => void }>();
  const send = socket.send.bind(socket);
  let turn = new AbortController();
  const retire = () => {
    for (const entry of gate.drain()) entry.resolve({ allowed: false }, 'card_cancelled');
    turn.abort();
  };
  const onMessage = (raw: unknown) => {
    const data = String(raw);
    if (!gate.size && !/"(?:close|interrupt|set-mode|switchToTurbo)"/.test(data)) return;
    try {
      const event = agentClientEventSchema.parse(JSON.parse(data));
      if (event.t === 'permission-reply') {
        if (event.allow && event.switchToTurbo) {
          gate.switchToTurbo((entry) => entry.resolve({ allowed: true }, 'card_switch_turbo'));
        } else {
          gate.take(event.id)?.resolve({ allowed: event.allow }, event.allow ? 'card_allow' : 'card_deny');
        }
      }
      if (event.t === 'close' || event.t === 'interrupt') retire();
      if (event.t === 'set-mode') {
        if (event.mode === 'turbo') {
          gate.switchToTurbo((entry) => entry.resolve({ allowed: true }, 'card_switch_turbo'));
        } else if (!turn.signal.aborted) {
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
    request(approval: ProjectApproval, signal?: AbortSignal): Promise<ProjectApprovalDecision> {
      if (!turnInFlight() || signal?.aborted || socket.readyState !== socket.OPEN) return Promise.resolve({ allowed: false });
      const id = randomUUID();
      return new Promise<ProjectApprovalDecision>((resolve) => {
        let settled = false;
        const settle = (decision: ProjectApprovalDecision, outcome?: ProjectApprovalOutcome) => {
          if (settled) return;
          settled = true;
          if (outcome) hooks?.onDecision?.(outcome);
          const allowed = decision.allowed && !signal?.aborted && turnInFlight();
          resolve({ allowed });
        };
        const abandon = (outcome: 'card_cancelled' | 'card_timeout') => {
          settle({ allowed: false }, outcome);
          if (socket.readyState === socket.OPEN && turnInFlight()) {
            try {
              send(JSON.stringify({ t: 'tool-result', id, content: 'Approval expired or was withdrawn.', isError: true }));
            } catch { /* The socket may have closed. */ }
          }
        };
        gate.add(id, { resolve: settle }, {
          signal,
          timeoutMs: PROJECT_APPROVAL_TIMEOUT_MS,
          onAbort: () => abandon('card_cancelled'),
          onTimeout: () => abandon('card_timeout'),
        });
        if (!gate.has(id)) return;
        try {
          hooks?.onWaiting?.();
          hooks?.onDecision?.('card_shown');
          send(JSON.stringify(clampAgentServerEvent({ t: 'permission', id, toolUseId: id, ...approval })));
        } catch {
          gate.take(id)?.resolve({ allowed: false }, 'card_cancelled');
        }
      });
    },
    dispose() {
      retire();
      socket.off('message', onMessage);
      socket.off('close', retire);
      if (socket.send === observeSend) socket.send = send;
    },
  };
}
