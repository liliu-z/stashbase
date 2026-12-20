import { Readable } from 'node:stream';
import { extractSseData, type HostedAgentRequestDiagnostic } from './hosted-agent-diagnostics.ts';

const MAX_PREFIX_BYTES = 64 * 1024;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 45_000;
/** Hard ceiling on a stream that keeps delivering empty keepalive/heartbeat
 *  frames without producing any actual text, reasoning, or tool progress. */
export const DEFAULT_STREAM_STALL_TIMEOUT_MS = 180_000;

class StreamIdleTimeoutError extends Error {
  readonly status = 504;
  readonly code = 'ETIMEDOUT';
  constructor(readonly idleTimeoutMs: number) {
    super(`The agent model stream timed out after ${Math.round(idleTimeoutMs / 1000)} seconds without data.`);
  }
}

class StreamStallTimeoutError extends Error {
  readonly status = 504;
  readonly code = 'ETIMEDOUT';
  constructor(readonly stallTimeoutMs: number) {
    super(`The agent model stream stalled after ${Math.round(stallTimeoutMs / 1000)} seconds without output.`);
  }
}

type StreamReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>;

async function readChunkWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  timeoutMs?: number,
  stallDeadlineMs?: number,
): Promise<StreamReadResult> {
  signal.throwIfAborted();
  if (!timeoutMs || timeoutMs <= 0) return reader.read();
  return new Promise<StreamReadResult>((resolve, reject) => {
    let settled = false;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      complete();
    };
    const onAbort = () => finish(() => reject(signal.reason ?? new Error('The request was aborted.')));
    const timer = setTimeout(() => {
      finish(() => {
        const error = stallDeadlineMs === undefined
          ? new StreamIdleTimeoutError(timeoutMs)
          : new StreamStallTimeoutError(stallDeadlineMs);
        void reader.cancel(error.message).catch(() => {});
        reject(error);
      });
    }, timeoutMs);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (result) => finish(() => resolve(result)),
      (error) => finish(() => reject(error)),
    );
  });
}

export const INTERRUPTED_MODEL_RESPONSE = {
  // OpenCode retries unknown SSE errors whose serialized data contains
  // "unavailable"/"exhausted", calling them "Provider is overloaded". This
  // terminal envelope must not carry the gateway's retry-triggering code.
  code: 'agent_response_interrupted',
  message: 'The agent model response was interrupted. The task may be incomplete; completed file changes have been kept. Try again later.',
  type: 'stashbase_hosted_error',
};

export const STALLED_MODEL_RESPONSE = {
  code: 'agent_response_stalled',
  message: 'The agent model stopped responding with new output. Completed file changes have been kept. You can retry when ready.',
  type: 'stashbase_hosted_error',
};

type StreamFailure = 'interrupted' | 'terminal-interrupted' | 'stalled';
export type ModelStreamResult = Readable | 'empty' | StreamFailure;
type Frame = { text: string; empty: boolean; failure?: StreamFailure; outputText?: string };

function inspectFrame(text: string, opaque = false, diagnostic?: HostedAgentRequestDiagnostic): Frame {
  const data = extractSseData(text);
  if (!data) return { text, empty: true };
  if (data === '[DONE]') {
    diagnostic?.observeParsedFrame(data, undefined);
    return { text, empty: true };
  }
  if (opaque) return { text, empty: false };
  try {
    const payload = JSON.parse(data);
    diagnostic?.observeParsedFrame(data, payload);
    const choices = Array.isArray(payload?.choices) ? payload.choices : [];
    const emptyDelta = (delta: Record<string, unknown>) => delta && typeof delta === 'object'
      && Object.entries(delta).every(([key, value]) => key === 'role'
        || (key === 'content' && (value == null || (typeof value === 'string' && !value.trim()))));
    const codes = [payload?.error, ...choices.map((choice: { error?: unknown }) => choice?.error)]
      .map(error => typeof error?.code === 'string' ? error.code as string : '');
    // Newer gateways explicitly end uncertain work. Keep the bounded recovery
    // for older provider-error frames, but never replay a terminal envelope.
    const failure = codes.includes(STALLED_MODEL_RESPONSE.code) ? 'stalled'
      : codes.includes(INTERRUPTED_MODEL_RESPONSE.code) ? 'terminal-interrupted'
        : codes.some(code => code.startsWith('agent_provider_')) ? 'interrupted' : undefined;
    if (failure) {
      const empty = choices.every((choice: { delta?: Record<string, unknown> }) => !choice?.delta || emptyDelta(choice.delta));
      // An error can share a frame with output. Preserve that delta, but never
      // allow its error finish to masquerade as successful completion.
      const outputText = empty ? undefined : `data: ${JSON.stringify({
        ...payload, error: undefined,
        choices: choices.map((choice: Record<string, unknown>) => ({ ...choice, error: undefined, finish_reason: null })),
      })}\n\n`;
      return { text, failure, empty, outputText };
    }
    const empty = payload && !payload.error && Array.isArray(payload.choices)
      && choices.every((choice: { delta: Record<string, unknown>; finish_reason?: string | null }) => choice
        && [undefined, null, 'stop', 'unknown'].includes(choice.finish_reason) && emptyDelta(choice.delta));
    return { text, empty: Boolean(empty) };
  } catch {
    diagnostic?.observeParsedFrame(data, 'malformed');
    return { text, empty: false };
  }
}

/** Bound inspection, not model output: oversized frames pass through opaquely.
 * Retain split CRLF delimiters and UTF-8 characters across transport chunks. */
async function* frames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  diagnostic?: HostedAgentRequestDiagnostic,
  idleTimeoutMs?: number,
  stallTimeoutMs?: number,
): AsyncGenerator<Frame> {
  const decoder = new TextDecoder();
  let pending = '';
  let opaque = false;
  let lastProgressAt = performance.now();
  const effectiveTimeout = () => {
    const hasIdle = typeof idleTimeoutMs === 'number' && idleTimeoutMs > 0;
    const hasStall = typeof stallTimeoutMs === 'number' && stallTimeoutMs > 0;
    if (!hasStall) return { waitMs: hasIdle ? idleTimeoutMs : undefined };
    const remainingStall = stallTimeoutMs - (performance.now() - lastProgressAt);
    if (remainingStall <= 0) {
      void reader.cancel('stream stall timeout').catch(() => {});
      throw new StreamStallTimeoutError(stallTimeoutMs);
    }
    // Keep the selected deadline's identity. A timer can fire just before the
    // wall clock reaches its deadline, so rechecking elapsed time in the catch
    // would intermittently misclassify a stall as an idle timeout.
    return !hasIdle || remainingStall <= idleTimeoutMs
      ? { waitMs: remainingStall, stallDeadlineMs: stallTimeoutMs }
      : { waitMs: idleTimeoutMs };
  };
  const checkStallAfterFrame = (frame: Frame) => {
    if (!frame.empty) {
      lastProgressAt = performance.now();
      return;
    }
    if (typeof stallTimeoutMs === 'number' && stallTimeoutMs > 0 && performance.now() - lastProgressAt >= stallTimeoutMs) {
      void reader.cancel('stream stall timeout').catch(() => {});
      const error = new StreamStallTimeoutError(stallTimeoutMs);
      diagnostic?.fail(error);
      throw error;
    }
  };
  while (true) {
    signal.throwIfAborted();
    let next: Awaited<ReturnType<typeof reader.read>>;
    try {
      const { waitMs, stallDeadlineMs } = effectiveTimeout();
      next = await readChunkWithTimeout(reader, signal, waitMs, stallDeadlineMs);
    } catch (error) {
      if (!signal.aborted) diagnostic?.fail(error);
      throw error;
    }
    signal.throwIfAborted();
    if (next.value) diagnostic?.observeBytes(next.value.byteLength);
    const text = decoder.decode(next.value, { stream: !next.done });
    for (let offset = 0; offset < text.length; offset += 4096) {
      pending += text.slice(offset, offset + 4096);
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        const end = boundary.index + boundary[0].length;
        const frame = inspectFrame(pending.slice(0, end), opaque, diagnostic);
        checkStallAfterFrame(frame);
        yield frame;
        pending = pending.slice(end);
        opaque = false;
      }
      if (pending.length > MAX_PREFIX_BYTES) {
        if (!opaque) diagnostic?.observeOversizedFrame();
        let cut = pending.length - 3;
        if (/[\uD800-\uDBFF]/.test(pending[cut - 1]!)) cut--;
        const frame = inspectFrame(pending.slice(0, cut), true, diagnostic);
        checkStallAfterFrame(frame);
        yield frame;
        pending = pending.slice(cut);
        opaque = true;
      }
    }
    if (next.done) {
      if (pending) yield inspectFrame(pending, opaque, diagnostic);
      diagnostic?.finishStream(true);
      return;
    }
  }
}

/** Hold empty framing until output or a known hosted interruption. Only the
 * latter is normalized; unknown provider extensions retain their own meaning. */
export async function modelStream(
  upstream: Response,
  signal: AbortSignal,
  diagnostic?: HostedAgentRequestDiagnostic,
  options?: { idleTimeoutMs?: number; stallTimeoutMs?: number; onTerminal?: (error: typeof INTERRUPTED_MODEL_RESPONSE) => void },
): Promise<ModelStreamResult> {
  const idleTimeoutMs = options?.idleTimeoutMs;
  const stallTimeoutMs = options?.stallTimeoutMs;
  if (!upstream.body) {
    diagnostic?.finishStream(true);
    return 'empty';
  }
  if (!upstream.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
    if (!idleTimeoutMs || idleTimeoutMs <= 0) return Readable.fromWeb(upstream.body);
    const reader = upstream.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    const cleanup = () => {
      signal.removeEventListener('abort', cancel);
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    };
    const stream = Readable.from((async function* () {
      try {
        while (true) {
          const next = await readChunkWithTimeout(reader, signal, idleTimeoutMs);
          if (next.done) return;
          yield next.value;
        }
      } finally { cleanup(); }
    })());
    stream.once('close', cleanup);
    return stream;
  }
  const reader = upstream.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => cleanupPromise ??= (async () => {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    diagnostic?.finishStream(false);
  })();
  const iterator = frames(reader, signal, diagnostic, idleTimeoutMs, stallTimeoutMs);
  let handedOff = false;
  const prefix: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      let next: IteratorResult<Frame>;
      try {
        next = await iterator.next();
      } catch (error) {
        if (!signal.aborted && (error instanceof StreamStallTimeoutError || error instanceof StreamIdleTimeoutError)) return 'stalled';
        throw error;
      }
      if (next.done) return 'empty';
      const frame = next.value;
      if (frame.failure && frame.empty) return frame.failure;
      if (!frame.empty) {
        const output = (async function* () {
          try {
            yield* prefix;
            let current = frame;
            while (true) {
              signal.throwIfAborted();
              if (current.failure) {
                if (current.outputText) yield current.outputText;
                const terminalError = current.failure === 'stalled' ? STALLED_MODEL_RESPONSE : INTERRUPTED_MODEL_RESPONSE;
                options?.onTerminal?.(terminalError);
                yield `data: ${JSON.stringify({ error: terminalError })}\n\n`;
                return;
              }
              yield current.text;
              let next: IteratorResult<Frame>;
              try {
                next = await iterator.next();
              } catch (error) {
                // Once model output has started reaching OpenCode, a mid-stream
                // disconnect or idle timeout must end cleanly with our terminal
                // envelope rather than dropping the socket and triggering an
                // automatic retry that could duplicate work.
                if (signal.aborted) throw error;
                options?.onTerminal?.(INTERRUPTED_MODEL_RESPONSE);
                yield `data: ${JSON.stringify({ error: INTERRUPTED_MODEL_RESPONSE })}\n\n`;
                return;
              }
              if (next.done) return;
              current = next.value;
            }
          } finally { await cleanup(); }
        })();
        const stream = Readable.from(output);
        stream.once('close', () => { void cleanup(); });
        handedOff = true;
        return stream;
      }
      prefix.push(frame.text);
      bytes += Buffer.byteLength(frame.text);
      if (bytes > MAX_PREFIX_BYTES) throw Object.assign(new Error('The agent model returned too much data without a reply.'), { status: 422 });
    }
  } finally {
    if (!handedOff) await cleanup();
  }
}
