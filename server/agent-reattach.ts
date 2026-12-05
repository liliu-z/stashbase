/**
 * A window's agent socket can drop without either side choosing to, most
 * likely around system sleep. Every runtime, the turn-change tracker and agent
 * diagnostics attach to this stand-in instead of the raw socket, so a running
 * turn keeps going through a short gap: its frames are held, and the window's
 * automatic reconnect takes the turn back with the frames it missed. A gap that
 * outlasts the grace period, or a drop with no turn running, closes the
 * stand-in exactly as the raw socket would have closed, so every listener
 * disposes as before.
 */
import { EventEmitter } from 'node:events';
import type { RawData, WebSocket } from 'ws';
import { filesystemPath } from './filesystem-path.ts';
import { recordAgentReattach, updateAgentDiagnosticContext } from './error-reporting.ts';

// ponytail: grace counts host time. macOS and Linux timers pause during sleep;
// a platform whose timers run through sleep needs a resume-aware deadline.
const GRACE_MS = 60_000;
// Frames that reached the dead socket's buffers are gone; the bound only stops
// a gap that keeps streaming from growing without limit.
const MAX_HELD_FRAMES = 10_000;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

export interface AgentSocketScope {
  agent: string;
  windowId: string;
  folder: string;
  resume?: string | undefined;
  /** The window's own automatic reconnect after a drop, not a fresh open. */
  reattach: boolean;
}

/** Stand-ins whose native session is known, by window, folder and session. */
const live = new Map<string, AgentConnection>();

const keyOf = (agent: string, windowId: string, folder: string, sessionId: string) =>
  [agent, windowId, filesystemPath.identity(folder), sessionId].join('\n');

/** The frame kinds that start or end the runtime's turn, or name its session.
 * A text delta that quotes one is escaped, so the cheap filter cannot match it. */
function frameKind(data: unknown): { t?: unknown; id?: unknown } | null {
  if (typeof data !== 'string' || !/"t":"(turn-start|turn-end|error|exit|session-id)"/.test(data)) return null;
  try { return JSON.parse(data) as { t?: unknown; id?: unknown }; } catch { return null; }
}

class AgentConnection extends EventEmitter {
  readonly OPEN = OPEN;
  readyState = OPEN;
  private socket: WebSocket | null = null;
  private unbind: (() => void) | undefined;
  private key: string | undefined;
  private turnActive = false;
  private closing = false;
  private held = false;
  private frames: string[] = [];
  private dropped: { code: number; reason: Buffer; error?: Error; at: number } | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly scope: AgentSocketScope, socket: WebSocket) {
    super();
    this.bind(socket);
  }

  /** A held gap, or a still-attached socket the same window already replaced. */
  turnRunning(): boolean { return this.held || this.turnActive; }

  isHeld(): boolean { return this.held; }

  send(data: string | Buffer, callback?: (error?: Error) => void): void {
    const kind = frameKind(typeof data === 'string' ? data : undefined);
    if (kind?.t === 'turn-start') this.turnActive = true;
    else if (kind?.t === 'turn-end' || kind?.t === 'error' || kind?.t === 'exit') this.turnActive = false;
    else if (kind?.t === 'session-id' && typeof kind.id === 'string') this.index(kind.id);
    if (this.socket?.readyState === OPEN) { this.socket.send(data, callback); return; }
    if (this.readyState !== OPEN) return;
    if (this.frames.length >= MAX_HELD_FRAMES) { this.expire(); return; }
    this.frames.push(String(data));
    callback?.();
  }

  close(code?: number, reason?: string): void {
    if (this.readyState !== OPEN) return;
    this.closing = true;
    this.readyState = CLOSING;
    if (this.socket) { this.socket.close(code, reason); return; }
    this.finish(code ?? 1006, Buffer.from(reason ?? ''));
  }

  /** The window reconnected: swap sockets, then deliver what it missed. */
  takeOver(socket: WebSocket): void {
    clearTimeout(this.timer);
    const previous = this.socket;
    const gapStartedAt = this.dropped?.at ?? Date.now();
    const closeCode = this.dropped?.code ?? 1006;
    this.held = false;
    this.dropped = undefined;
    this.unbind?.();
    previous?.terminate();
    this.bind(socket);
    socket.send(JSON.stringify({ t: 'ready', resumedTurn: true }));
    for (const frame of this.frames.splice(0)) socket.send(frame);
    recordAgentReattach(this, closeCode, Date.now() - gapStartedAt);
  }

  /** Close now, as the raw socket would have, ending the session's turn. */
  expire(): void {
    if (this.readyState === CLOSED) return;
    clearTimeout(this.timer);
    if (this.held) updateAgentDiagnosticContext(this, { reason: 'reattach_expired' });
    const dropped = this.dropped;
    this.finish(dropped?.code ?? 1006, dropped?.reason ?? Buffer.alloc(0), dropped?.error);
  }

  private bind(socket: WebSocket): void {
    this.socket = socket;
    const onMessage = (data: RawData, isBinary: boolean) => this.emit('message', data, isBinary);
    // ws always follows an error with close; the close decides whether to hold.
    const onError = (error: Error) => { this.dropped = { ...this.dropping(), error }; };
    const onClose = (code: number, reason: Buffer) => {
      this.unbind?.();
      this.socket = null;
      this.dropped = { ...this.dropping(), code, reason };
      if (this.closing || !this.turnActive || !this.key) { this.expire(); return; }
      this.held = true;
      this.timer = setTimeout(() => this.expire(), GRACE_MS);
      this.timer.unref();
    };
    socket.on('message', onMessage);
    socket.on('error', onError);
    socket.on('close', onClose);
    this.unbind = () => {
      socket.off('message', onMessage);
      socket.off('close', onClose);
      // Keep a listener: an unheard error event would throw in the host.
      socket.off('error', onError);
      socket.on('error', () => {});
      this.unbind = undefined;
    };
  }

  private dropping() { return this.dropped ?? { code: 1006, reason: Buffer.alloc(0), at: Date.now() }; }

  private index(sessionId: string): void {
    if (this.key) live.delete(this.key);
    this.key = keyOf(this.scope.agent, this.scope.windowId, this.scope.folder, sessionId);
    live.set(this.key, this);
  }

  private finish(code: number, reason: Buffer, error?: Error): void {
    this.readyState = CLOSED;
    this.held = false;
    this.frames = [];
    if (this.key && live.get(this.key) === this) live.delete(this.key);
    if (error && this.listenerCount('error')) this.emit('error', error);
    this.emit('close', code, reason);
  }
}

/**
 * The socket a runtime should attach to, or null when the window's reconnect
 * took back a turn that is still running. A fresh open of the same native
 * session first ends one still held, so two sessions never drive it at once.
 */
export function connectAgentSocket(socket: WebSocket, scope: AgentSocketScope): WebSocket | null {
  const previous = scope.resume ? live.get(keyOf(scope.agent, scope.windowId, scope.folder, scope.resume)) : undefined;
  if (previous && scope.reattach && previous.turnRunning()) { previous.takeOver(socket); return null; }
  if (previous?.isHeld()) previous.expire();
  // Runtimes are typed against ws; the stand-in implements the members they use.
  return new AgentConnection(scope, socket) as unknown as WebSocket;
}
