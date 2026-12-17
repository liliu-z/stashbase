/**
 * Stdio JSON-RPC 2.0 transport for `agy acp` (Agent Client Protocol).
 *
 * Correlates outbound client requests (`initialize`, `session/new`,
 * `session/resume`, `session/set_config_option`, `session/prompt`,
 * `session/close`), dispatches inbound server requests
 * (`session/request_permission`) and notifications (`session/update`), and
 * rejects pending calls cleanly when the process exits.
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  ANTIGRAVITY_ACP_PROTOCOL_VERSION,
  antigravityErrorFromStderr,
  objectValue,
  parseAcpInitializeResult,
  stringValue,
  type AcpInitializeResult,
  type AcpRpcId,
  type JsonObject,
} from './antigravity-protocol.ts';
import { logger } from './log.ts';

const log = logger('antigravity-acp');

const ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS = 30_000;

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface AntigravityAcpPeerOptions {
  requestTimeoutMs?: number;
  onRequest?: (message: { id: AcpRpcId; method: string; params: JsonObject }) => void;
  onNotification?: (method: string, params: JsonObject) => void;
}

function rpcErrorFromPayload(error: unknown): Error {
  if (error instanceof Error) return error;
  const record = objectValue(error);
  const message = stringValue(record.message) || 'Antigravity ACP request failed.';
  const err = new Error(message) as Error & { code?: number; data?: unknown };
  if (typeof record.code === 'number') err.code = record.code;
  if ('data' in record) err.data = record.data;
  return err;
}

/** Line-delimited JSON-RPC 2.0 peer for ACP. */
class AntigravityAcpPeer {
  private nextRequestId = 1;
  private pending = new Map<AcpRpcId, PendingRpc>();
  private closed = false;

  constructor(
    private writeLine: (line: string) => void,
    private options: AntigravityAcpPeerOptions = {},
  ) {}

  request(method: string, params: unknown, timeoutMs = this.options.requestTimeoutMs ?? ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('Antigravity ACP connection is closed.'));
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const pending: PendingRpc = { method, resolve, reject };
      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          pending.timer = undefined;
          this.pending.delete(id);
          reject(new Error(`Antigravity ACP request timed out: ${method}`));
        }, timeoutMs);
        pending.timer.unref?.();
      }
      this.pending.set(id, pending);
      try {
        this.writeLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (error: unknown) {
        this.pending.delete(id);
        this.clearTimer(pending);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    try {
      this.writeLine(JSON.stringify({ jsonrpc: '2.0', method, params }));
    } catch (error: unknown) {
      log.debug(`Antigravity ACP notify failed (${method}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  respond(id: AcpRpcId, result: unknown): void {
    if (this.closed) return;
    try {
      this.writeLine(JSON.stringify({ jsonrpc: '2.0', id, result }));
    } catch (error: unknown) {
      log.debug(`Antigravity ACP respond failed (${String(id)}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  reject(id: AcpRpcId, message: string, code = -32601): void {
    if (this.closed) return;
    try {
      this.writeLine(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
    } catch (error: unknown) {
      log.debug(`Antigravity ACP reject failed (${String(id)}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  receiveLine(line: string): void {
    if (this.closed) return;
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let message: JsonObject;
    try {
      message = objectValue(JSON.parse(trimmed));
    } catch {
      return;
    }
    if ('id' in message && message.id !== null && message.id !== undefined && !('method' in message)) {
      const id = message.id as AcpRpcId;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      this.clearTimer(pending);
      if ('error' in message && message.error !== undefined) pending.reject(rpcErrorFromPayload(message.error));
      else pending.resolve(message.result);
      return;
    }
    if (typeof message.method !== 'string') return;
    const params = objectValue(message.params);
    if ('id' in message && message.id !== null && message.id !== undefined) {
      this.options.onRequest?.({
        id: message.id as AcpRpcId,
        method: message.method,
        params,
      });
    } else {
      this.options.onNotification?.(message.method, params);
    }
  }

  close(error = new Error('Antigravity ACP connection closed.')): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      this.clearTimer(pending);
      pending.reject(error);
    }
    this.pending.clear();
  }

  isClosed(): boolean {
    return this.closed;
  }

  private clearTimer(pending: PendingRpc): void {
    if (!pending.timer) return;
    clearTimeout(pending.timer);
    pending.timer = undefined;
  }
}

export interface AntigravityAcpConnection {
  readonly rpc: AntigravityAcpPeer;
  readonly proc: ChildProcessWithoutNullStreams;
  initialize(timeoutMs?: number): Promise<AcpInitializeResult>;
  stderr(): string;
  close(error?: Error): void;
}

export interface ConnectAntigravityAcpOptions {
  requestTimeoutMs?: number;
  onRequest?: AntigravityAcpPeerOptions['onRequest'];
  onNotification?: AntigravityAcpPeerOptions['onNotification'];
  onExit?: (detail: { code: number | null; stderr: string; spawnError?: string }) => void;
}

/** Wire a spawned `agy acp` child process to a JSON-RPC 2.0 peer. */
export function connectAntigravityAcp(
  proc: ChildProcessWithoutNullStreams,
  options: ConnectAntigravityAcpOptions = {},
): AntigravityAcpConnection {
  let stdoutBuffer = '';
  let stderrTail = '';
  let explicitClose = false;
  let exitReported = false;

  const rpc = new AntigravityAcpPeer(
    (line) => { proc.stdin.write(`${line}\n`); },
    {
      requestTimeoutMs: options.requestTimeoutMs ?? ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS,
      onRequest: options.onRequest,
      onNotification: options.onNotification,
    },
  );

  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');

  const onStdoutData = (chunk: string) => {
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? '';
    for (const line of lines) rpc.receiveLine(line);
  };

  const onStderrData = (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-8_000);
  };

  const handleExit = (code: number | null, spawnError?: string) => {
    if (exitReported) return;
    exitReported = true;
    const unterminated = stdoutBuffer;
    stdoutBuffer = '';
    if (unterminated.trim()) rpc.receiveLine(unterminated);
    const reason = spawnError
      || antigravityErrorFromStderr(stderrTail)
      || `Antigravity exited unexpectedly (code ${code ?? 'unknown'}).`;
    rpc.close(new Error(reason));
    if (!explicitClose) {
      options.onExit?.({ code, stderr: stderrTail, ...(spawnError ? { spawnError } : {}) });
    }
  };

  proc.stdout.on('data', onStdoutData);
  proc.stderr.on('data', onStderrData);
  proc.stdin.on('error', (error) => log.debug(`Antigravity ACP stdin closed: ${error.message}`));
  proc.once('error', (error) => handleExit(null, error.message));
  proc.once('close', (code) => handleExit(code));

  return {
    rpc,
    proc,
    async initialize(timeoutMs?: number): Promise<AcpInitializeResult> {
      const raw = await rpc.request(
        'initialize',
        { protocolVersion: ANTIGRAVITY_ACP_PROTOCOL_VERSION, clientCapabilities: {} },
        timeoutMs,
      );
      return parseAcpInitializeResult(raw);
    },
    stderr: () => stderrTail,
    close(error?: Error): void {
      explicitClose = true;
      proc.stdout.off('data', onStdoutData);
      proc.stderr.off('data', onStderrData);
      rpc.close(error);
    },
  };
}
