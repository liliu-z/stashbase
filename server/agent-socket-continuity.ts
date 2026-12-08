import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { RawData, WebSocket } from 'ws';
import { AGENT_REATTACH_GRACE_MS, AGENT_SESSION_CLOSE, agentClientEventSchema, type AgentReattach } from '../shared/protocols/websocket/agent-session.ts';
import { filesystemPath } from './filesystem-path.ts';
import { observeAgentSocketDrop, agentSocketReattached, markAgentDiagnosticClosing, updateAgentDiagnosticContext } from './error-reporting.ts';

/** Native runtimes see one connection for their whole lifetime. */
export interface AgentRuntimeSocket extends Pick<EventEmitter, 'on' | 'once' | 'off' | 'emit'> {
  readonly readyState: number;
  readonly OPEN: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

interface Binding {
  agent: string;
  folder: string;
  windowId: string;
}

const MAX_REPLAY_BYTES = 16 * 1024 * 1024;
const MAX_REPLAY_FRAMES = 4096;
const sockets = new Map<string, ResumableAgentSocket>();

class ResumableAgentSocket extends EventEmitter implements AgentRuntimeSocket {
  readonly OPEN = 1;
  readonly ticket = randomUUID();
  private transport?: WebSocket;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private deadline?: number;
  private sequence = 0;
  private ready = false;
  private runtimeExited = false;
  private receivedTurnId?: string;
  private replayBytes = 0;
  private readonly replay: { sequence: number; data: string; bytes: number }[] = [];

  constructor(private readonly binding: Binding, transport: WebSocket) {
    super();
    sockets.set(this.ticket, this);
    this.bind(transport);
    transport.send(JSON.stringify({ t: 'connection-ticket', ticket: this.ticket }));
  }

  get readyState(): number { return this.closed ? 3 : this.OPEN; }

  send(event: string): void {
    if (this.closed) return;
    if (event === '{"t":"ready"}') this.ready = true;
    if (event.startsWith('{"t":"exit"')) {
      this.runtimeExited = (JSON.parse(event) as { reason?: string }).reason !== 'scope-removed';
    }
    const sequence = ++this.sequence;
    const data = `{"t":"stream","sequence":${sequence},"event":${event}}`;
    const bytes = Buffer.byteLength(data);
    this.replay.push({ sequence, data, bytes });
    this.replayBytes += bytes;
    while (this.replay.length > MAX_REPLAY_FRAMES || this.replayBytes > MAX_REPLAY_BYTES) {
      this.replayBytes -= this.replay.shift()!.bytes;
    }
    if (this.transport?.readyState === this.OPEN) this.transport.send(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    const transport = this.transport;
    this.transport = undefined;
    // The renderer may have lost the old leg before the host observed it.
    if (!this.runtimeExited || !this.ready || (this.deadline !== undefined && Date.now() >= this.deadline)) this.discardReplay();
    else if (this.deadline === undefined) this.armExpiry();
    transport?.close(code, reason);
    this.emit('close', code ?? 1000);
  }

  reattach(transport: WebSocket, binding: Binding, after: number, connectionId?: string): boolean {
    if (!this.ready || !this.owns(binding)) return false;
    const previous = this.transport;
    if (!previous && (this.deadline === undefined || Date.now() >= this.deadline)) {
      updateAgentDiagnosticContext(this, { action: 'reattach_grace_expired' });
      this.close(1006);
      return false;
    }
    if (after > this.sequence || after < (this.replay[0]?.sequence ?? this.sequence + 1) - 1) {
      // A refused cursor cannot evict a leg that still receives this turn.
      if (!previous) {
        updateAgentDiagnosticContext(this, { action: 'reattach_replay_unavailable' });
        this.close(1006);
      }
      return false;
    }
    // A renderer can see a drop before the host gets the old TCP close. Once
    // ownership is checked, fence that leg before accepting messages on the new one.
    if (previous) {
      this.transport = undefined;
      observeAgentSocketDrop(this);
      previous.close(AGENT_SESSION_CLOSE.code, AGENT_SESSION_CLOSE.reason);
    }
    if (!this.closed) {
      clearTimeout(this.timer);
      this.deadline = undefined;
      agentSocketReattached(this, connectionId, this.sequence - after);
      this.bind(transport);
    }
    transport.send(JSON.stringify({ t: 'reattached', through: this.sequence, receivedTurnId: this.receivedTurnId }));
    for (const frame of this.replay) if (frame.sequence > after) transport.send(frame.data);
    if (this.closed) transport.close(AGENT_SESSION_CLOSE.code, AGENT_SESSION_CLOSE.reason);
    return true;
  }

  retire(binding: Binding): boolean {
    if (!this.owns(binding)) return false;
    if (this.closed) this.discardReplay();
    else {
      this.runtimeExited = false;
      updateAgentDiagnosticContext(this, { close_initiator: 'client', close_reason: 'client_close' });
      markAgentDiagnosticClosing(this, 'client_close');
      this.close(AGENT_SESSION_CLOSE.code, AGENT_SESSION_CLOSE.reason);
    }
    return true;
  }

  private owns(binding: Binding): boolean {
    return binding.agent === this.binding.agent && binding.windowId === this.binding.windowId
      && filesystemPath.equal(binding.folder, this.binding.folder);
  }

  private armExpiry(): void {
    this.deadline = Date.now() + AGENT_REATTACH_GRACE_MS;
    this.timer = setTimeout(() => {
      if (this.closed) this.discardReplay();
      else {
        updateAgentDiagnosticContext(this, { action: 'reattach_grace_expired' });
        this.close(1006);
      }
    }, AGENT_REATTACH_GRACE_MS);
    this.timer.unref();
  }

  private discardReplay(): void {
    clearTimeout(this.timer);
    sockets.delete(this.ticket);
    this.replay.length = 0;
    this.replayBytes = 0;
  }

  private bind(transport: WebSocket): void {
    this.transport = transport;
    let failure: NodeJS.ErrnoException | undefined;
    transport.on('message', (raw: RawData, binary: boolean) => {
      if (this.transport !== transport) return;
      // A sent prompt is not necessarily received. Record it before the file
      // baseline can defer delivery to the native runtime.
      const data = raw.toString();
      if (data.includes('"telemetryTurnId"') || data.includes('"receipt"')) {
        try {
          const command = agentClientEventSchema.parse(JSON.parse(data));
          if (command.t === 'prompt' && command.telemetryTurnId) this.receivedTurnId = command.telemetryTurnId;
          if ((command.t === 'permission-reply' || command.t === 'interrupt') && command.receipt) {
            this.send(JSON.stringify({ t: 'command-received', receipt: command.receipt }));
          }
        } catch { /* Runtime owns invalid commands. */ }
      }
      this.emit('message', raw, binary);
    });
    transport.on('error', (error: NodeJS.ErrnoException) => { failure = error; });
    transport.once('close', (code) => {
      if (this.transport !== transport) return;
      this.transport = undefined;
      observeAgentSocketDrop(this, code, failure);
      if (!this.ready) {
        this.close(code);
        return;
      }
      this.armExpiry();
    });
  }
}

export function openAgentSocket(transport: WebSocket, binding: Binding): AgentRuntimeSocket {
  return new ResumableAgentSocket(binding, transport);
}

export function reattachAgentSocket(transport: WebSocket, binding: Binding, request: AgentReattach, connectionId?: string): void {
  const socket = sockets.get(request.ticket);
  if (request.retire && socket?.retire(binding)) {
    transport.close(AGENT_SESSION_CLOSE.code, AGENT_SESSION_CLOSE.reason);
    return;
  }
  if (!request.retire && socket?.reattach(transport, binding, request.after, connectionId)) return;
  transport.send(JSON.stringify({ t: 'reconnect-expired' }));
  transport.close();
}
