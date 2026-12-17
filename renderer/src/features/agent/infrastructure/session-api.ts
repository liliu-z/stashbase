/** Owns the live WebSocket and HTTP conversation history. Wire translation stays
 * in session-wire; this adapter validates frames and classifies transport failures. */
import type { AgentHistoryExtra } from '@/features/agent/application/failure-messages';
import {
  AgentHistoryError,
  type AgentConnectionListener,
  type AgentSessionPort,
} from '@/features/agent/application/ports';
import type { AgentHistoryEntry } from '@/features/agent/domain/conversation-history';
import type { AgentId, AgentScope, AgentSessionEvent } from '@/features/agent/domain/session';
import { replayedBlock } from '@/features/agent/infrastructure/session-replay';
import { clientEvent, sessionEvent, socketUrl } from '@/features/agent/infrastructure/session-wire';
import { request as httpRequest, type TransportRequest } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import {
  agentSessionEmptyResponseSchema,
  agentSessionFailureSchema,
  agentSessionInfoSchema,
  agentSessionListResponseSchema,
  agentSessionRenameRequestSchema,
  agentSessionReplaySchema,
  type AgentSessionInfoWire,
} from '@/protocols/http/agent-sessions';
import {
  AGENT_REATTACH_GRACE_MS,
  AGENT_SESSION_CLOSE,
  agentClientEventSchema,
  agentContinuityFrameSchema,
  agentServerEventSchema,
  type AgentReattach,
} from '@/protocols/websocket/agent-session';

interface SocketLike {
  readonly readyState: number;
  addEventListener(
    type: 'close',
    listener: (event?: Pick<CloseEvent, 'code' | 'reason' | 'wasClean'>) => void,
  ): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  removeEventListener(
    type: 'close',
    listener: (event?: Pick<CloseEvent, 'code' | 'reason' | 'wasClean'>) => void,
  ): void;
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  close(): void;
  send(data: string): void;
}

type SocketFactory = (url: string) => SocketLike;

const SOCKET_OPEN = 1;

function scopeQuery(scope: AgentScope): URLSearchParams {
  const query = new URLSearchParams();
  query.set('folder', scope.path);
  return query;
}

function scopedPath(path: string, scope: AgentScope): string {
  return `${path}?${scopeQuery(scope)}`;
}

function historyEntry(
  row: AgentSessionInfoWire,
  agent: AgentId,
  requestedScope: AgentScope,
): AgentHistoryEntry {
  return {
    agent,
    hasContent: row.hasContent,
    id: row.id,
    lastModified: row.lastModified,
    scope: row.folder ? { kind: 'folder', path: row.folder } : requestedScope,
    title: row.title,
  };
}

function history(path: string, signal: AbortSignal): TransportRequest<AgentHistoryExtra> {
  return {
    error: AgentHistoryError,
    failure: ({ response, serverMessage }) => {
      const failure = agentSessionFailureSchema.safeParse(response.body);
      return response.status === 412 &&
        failure.success &&
        failure.data.code === 'AGENT_NOT_INSTALLED'
        ? new AgentHistoryError(
            'installation-required',
            'The agent is not installed.',
            serverMessage ? { cause: new Error(serverMessage) } : undefined,
          )
        : null;
    },
    failureSchema: agentSessionFailureSchema,
    path,
    signal,
  };
}

export function createAgentSessionAdapter(
  client: HttpClient,
  serverOrigin: string,
  createSocket: SocketFactory = (url) => new WebSocket(url),
): AgentSessionPort {
  return {
    connect(request, listener: AgentConnectionListener) {
      let activeTurnId: string | undefined;
      let ticket: string | undefined;
      let sequence = 0;
      let runtimeReady = false;
      let settledByServer = false;
      let socket: SocketLike | null = null;
      let unlisten: (() => void) | undefined;
      let attached = false;
      let replayThrough: number | undefined;
      const receipts = new Map<string, { key: string; received(): void }>();

      function open(recovery?: AgentReattach) {
        const connectionId = crypto.randomUUID();
        const physical = createSocket(socketUrl(serverOrigin, request, connectionId, recovery));
        socket = physical;
        attached = !recovery;
        replayThrough = undefined;
        const connectionError = (
          message: string,
          close?: Pick<CloseEvent, 'code' | 'wasClean'>,
          severity?: 'error' | 'warning',
        ) => {
          const turnId = listener.telemetryTurnId?.() ?? activeTurnId;
          client.reportError?.(new Error(message), 'agent-connection', {
            ...(severity ? { severity } : {}),
            connection_id: connectionId,
            ...(turnId ? { turn_id: turnId } : {}),
            ...(close
              ? {
                  close_code: close.code,
                  was_clean: close.wasClean,
                  close_initiator: 'unknown',
                  close_reason: 'socket_closed',
                }
              : {}),
          });
        };
        const onMessage = (message: { data: unknown }) => {
          if (socket !== physical) return;
          let event: AgentSessionEvent | undefined | null;
          let reattached = false;
          let refused = false;
          let receipt: string | undefined;
          try {
            if (typeof message.data !== 'string') throw new Error('Expected a text frame.');
            const data: unknown = JSON.parse(message.data);
            const result = agentContinuityFrameSchema.safeParse(data);
            if (result.success) {
              const frame = result.data;
              if (frame.t === 'connection-ticket') {
                if (ticket || recovery) throw new Error('Unexpected connection ticket.');
                ticket = frame.ticket;
              } else if (frame.t === 'reattached') {
                if (!recovery || attached || frame.through < sequence)
                  throw new Error('Unexpected reattachment.');
                attached = true;
                replayThrough = frame.through;
                refused = activeTurnId !== undefined && frame.receivedTurnId !== activeTurnId;
                reattached = !refused;
              } else if (frame.t === 'reconnect-expired') {
                if (!recovery || attached) throw new Error('Unexpected reattachment refusal.');
                refused = true;
              } else {
                if (!ticket || !attached) throw new Error('Frame arrived before attachment.');
                if (frame.sequence <= sequence) return;
                if (frame.sequence !== sequence + 1)
                  throw new Error('Missing agent stream events.');
                sequence = frame.sequence;
                if (frame.event.t === 'command-received') receipt = frame.event.receipt;
                else event = sessionEvent(frame.event);
              }
            } else {
              if (ticket || recovery) throw new Error('Expected a continuity frame.');
              event = sessionEvent(agentServerEventSchema.parse(data));
            }
          } catch {
            connectionError(
              typeof message.data === 'string'
                ? 'Agent returned an invalid frame.'
                : 'Agent returned a non-text frame.',
            );
            listener.onInvalidResponse();
            return;
          }
          // Keep consumer failures outside wire validation.
          if (receipt) {
            const callback = receipts.get(receipt);
            receipts.delete(receipt);
            callback?.received();
          }
          if (sequence === replayThrough) {
            // The host finished replay. Any outstanding command was lost on
            // the prior transport and can be chosen again by the user.
            replayThrough = undefined;
            receipts.clear();
          }
          if (reattached) listener.onReattached?.();
          if (refused) listener.onReattachRefused?.();
          if (!event) return;
          if (event.kind === 'ready') runtimeReady = true;
          if (event.kind === 'exited' || event.kind === 'scope-retired') runtimeReady = false;
          if (event.kind === 'failed' || event.kind === 'exited' || event.kind === 'scope-retired')
            settledByServer = true;
          if (event.kind === 'turn-ended') activeTurnId = undefined;
          listener.onEvent(event);
        };
        const onClose = (event?: Pick<CloseEvent, 'code' | 'reason' | 'wasClean'>) => {
          if (socket !== physical) return;
          unlisten?.();
          socket = null;
          const retired =
            event?.wasClean &&
            event.code === AGENT_SESSION_CLOSE.code &&
            event.reason === AGENT_SESSION_CLOSE.reason;
          if (retired && (!settledByServer || runtimeReady)) {
            settledByServer = true;
            runtimeReady = false;
            listener.onEvent({ kind: 'exited', message: null });
          }
          const recoverable = Boolean(ticket && runtimeReady && !retired);
          if (!settledByServer || recoverable)
            connectionError(
              `Agent connection closed unexpectedly (code ${event?.code ?? 'unknown'}, clean ${event?.wasClean ?? false}).`,
              event,
              recoverable ? 'warning' : undefined,
            );
          listener.onClose(recoverable ? AGENT_REATTACH_GRACE_MS : undefined);
        };
        physical.addEventListener('message', onMessage);
        physical.addEventListener('close', onClose);
        unlisten = () => {
          physical.removeEventListener('message', onMessage);
          physical.removeEventListener('close', onClose);
          unlisten = undefined;
        };
      }

      function retireDetached(recovery: AgentReattach) {
        try {
          const retirement = createSocket(
            socketUrl(serverOrigin, request, crypto.randomUUID(), recovery),
          );
          const timeout = setTimeout(() => retirement.close(), AGENT_REATTACH_GRACE_MS);
          const done = () => {
            clearTimeout(timeout);
            retirement.removeEventListener('close', done);
          };
          retirement.addEventListener('close', done);
        } catch {
          /* The host retires an unreachable session at its deadline. */
        }
      }

      open();
      return {
        reattach() {
          if (socket || !ticket) return;
          try {
            open({ ticket, after: sequence });
          } catch {
            listener.onClose(AGENT_REATTACH_GRACE_MS);
          }
        },
        send(command) {
          if (socket?.readyState !== SOCKET_OPEN || !attached) return false;
          try {
            socket.send(JSON.stringify(agentClientEventSchema.parse(clientEvent(command))));
            if (command.kind === 'prompt') {
              settledByServer = false;
              activeTurnId = command.telemetryTurnId;
            }
            return true;
          } catch {
            // A refused frame tells the runtime to reconnect and
            // resend, which is a better recovery than any sentence here.
            return false;
          }
        },
        sendConfirmed(command, received) {
          if (!ticket || (command.kind !== 'reply-permission' && command.kind !== 'interrupt')) {
            const sent = this.send?.(command) ?? false;
            if (sent) received();
            return sent;
          }
          if (socket?.readyState !== SOCKET_OPEN || !attached || replayThrough !== undefined)
            return false;
          const key = command.kind === 'interrupt' ? command.kind : `permission:${command.id}`;
          if ([...receipts.values()].some((entry) => entry.key === key)) return false;
          const receipt = crypto.randomUUID();
          try {
            socket.send(
              JSON.stringify(agentClientEventSchema.parse({ ...clientEvent(command), receipt })),
            );
            receipts.set(receipt, { key, received });
            return true;
          } catch {
            return false;
          }
        },
        close() {
          unlisten?.();
          const current = socket;
          socket = null;
          const recovery =
            ticket && runtimeReady ? { ticket, after: sequence, retire: true as const } : undefined;
          ticket = undefined;
          receipts.clear();
          if (current?.readyState === SOCKET_OPEN) {
            try {
              current.send(JSON.stringify({ t: 'close' }));
            } catch {
              /* already closing */
            }
          } else if (recovery) retireDetached(recovery);
          current?.close();
        },
      };
    },
    async list(agent, scope, signal) {
      const rows = await httpRequest(client, {
        ...history(scopedPath(`/api/agents/${agent}/sessions`, scope), signal),
        schema: agentSessionListResponseSchema,
      });
      return rows.map((row) => historyEntry(row, agent, scope));
    },
    async replay(entry, signal) {
      const replay = await httpRequest(client, {
        ...history(
          scopedPath(
            `/api/agents/${entry.agent}/sessions/${encodeURIComponent(entry.id)}/replay`,
            entry.scope,
          ),
          signal,
        ),
        schema: agentSessionReplaySchema,
      });
      const transcript = replay.messages.map((block) =>
        replayedBlock(block, entry.scope, serverOrigin),
      );
      return { effort: replay.effort, transcript };
    },
    async rename(entry, title, signal) {
      const row = await httpRequest(client, {
        ...history(
          scopedPath(
            `/api/agents/${entry.agent}/sessions/${encodeURIComponent(entry.id)}`,
            entry.scope,
          ),
          signal,
        ),
        body: agentSessionRenameRequestSchema.parse({ title }),
        method: 'PATCH',
        schema: agentSessionInfoSchema,
      });
      return historyEntry(row, entry.agent, entry.scope);
    },
    async remove(entry, signal) {
      await httpRequest(client, {
        ...history(
          scopedPath(
            `/api/agents/${entry.agent}/sessions/${encodeURIComponent(entry.id)}`,
            entry.scope,
          ),
          signal,
        ),
        method: 'DELETE',
        schema: agentSessionEmptyResponseSchema,
      });
    },
  };
}
