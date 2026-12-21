import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { TranscriptSegment } from '../../shared/protocols/http/media-transcript.ts';
import { logger } from '../log.ts';

const log = logger('speech-worker');
const MAX_STDERR_CHARS = 4_096;

type Call = { kind: 'load'; path: string; cpu: boolean }
  | { kind: 'begin' | 'reset' }
  | { kind: 'finish'; startSample?: number; endSample?: number; timestamps?: boolean }
  | { kind: 'feed'; pcm: Uint8Array };

export interface SpeechEngine {
  load(modelPath: string, cpu: boolean): Promise<void>;
  begin(): Promise<void>;
  feed(pcm: Uint8Array): Promise<void>;
  finish(range?: { startSample?: number; endSample?: number }): Promise<string>;
  finishTimed?(range?: { startSample?: number; endSample?: number }): Promise<{ text: string; segments: TranscriptSegment[] }>;
  close(): Promise<void>;
}

/** One worker, no renderer-selected executable or library. Timeout, crash,
 * cancellation and shutdown all retire its pending calls before replacement. */
export function createSpeechEngine(): SpeechEngine {
  let child: ChildProcess | undefined;
  let sequence = 0;
  let generation = 0;
  let retiring = Promise.resolve();
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();

  function fail() {
    for (const pending of waiting.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Local speech recognition stopped. Retry transcription.'));
    }
    waiting.clear();
  }

  function stopChild(owned: ChildProcess): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(safetyTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try { owned.kill('SIGKILL'); } catch { /* exited */ }
      }, 1500);
      killTimer.unref();
      // Guard against a failed spawn with no PID that never emits `close`.
      const safetyTimer = setTimeout(done, 2500);
      safetyTimer.unref();
      owned.once('close', done);
      owned.once('error', done);
      if (owned.exitCode !== null || owned.signalCode !== null || !owned.pid) {
        done();
      } else {
        try { owned.kill(); } catch { done(); }
      }
    });
  }

  function retireChild(owned: ChildProcess) {
    if (child !== owned) return;
    child = undefined;
    generation++;
    fail();
    retiring = Promise.all([retiring, stopChild(owned)]).then(() => {});
  }

  async function ensureChild(version: number): Promise<ChildProcess> {
    await retiring;
    if (version !== generation) throw new Error('Local speech recognition was cancelled.');
    if (child) return child;
    const built = import.meta.url.endsWith('.mjs');
    const environment = { ...process.env };
    for (const key of Object.keys(environment)) {
      if (/^(TRANSCRIBE|GGML|KOFFI)_/u.test(key) || key === 'NODE_OPTIONS' || key === 'NODE_PATH') delete environment[key];
    }
    const owned = spawn(process.execPath, [
      ...(built ? [] : ['--import', 'tsx']),
      fileURLToPath(new URL(built ? './speech-worker.mjs' : './worker.ts', import.meta.url)),
    ], {
      serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: environment, windowsHide: true,
    });
    let stderrTail = '';
    owned.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = `${stderrTail}${String(chunk)}`.slice(-MAX_STDERR_CHARS);
    });
    child = owned;
    owned.on('message', (message: unknown) => {
      if (!message || typeof message !== 'object') return;
      const reply = message as { id?: unknown; ok?: unknown; result?: unknown };
      if (typeof reply.id !== 'number') return;
      const pending = waiting.get(reply.id);
      if (!pending) return;
      waiting.delete(reply.id);
      clearTimeout(pending.timer);
      if (reply.ok === true) pending.resolve(reply.result);
      else pending.reject(new Error('Local speech recognition failed. Retry transcription.'));
    });
    owned.once('error', (error) => {
      log.warn(`Speech worker spawn/process error: ${error.message}`);
      retireChild(owned);
    });
    owned.once('exit', (code, signal) => {
      if (child === owned && (code !== 0 || signal !== null)) {
        const reason = code !== null ? `code ${code}` : `signal ${signal}`;
        const detail = stderrTail.trim().split(/\r?\n/).slice(-5).join(' | ');
        log.warn(`Speech worker exited unexpectedly (${reason})${detail ? `: ${detail}` : ''}`);
      }
      retireChild(owned);
    });
    return owned;
  }

  async function call(command: Call): Promise<unknown> {
    const process = await ensureChild(generation);
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        retireChild(process);
      }, 120_000);
      timer.unref();
      waiting.set(id, { resolve, reject, timer });
      process.send({ ...command, id }, (error) => {
        if (error) retireChild(process);
      });
    });
  }

  return {
    async load(path, cpu) { await call({ kind: 'load', path, cpu }); },
    async begin() { await call({ kind: 'begin' }); },
    async feed(pcm) { await call({ kind: 'feed', pcm }); },
    async finish(range = {}) {
      const result = await call({ kind: 'finish', ...range });
      if (!result || typeof result !== 'object' || !('text' in result)
        || typeof result.text !== 'string' || result.text.length > 262144)
        throw new Error('Local speech recognition returned an invalid result.');
      return result.text;
    },
    async finishTimed(range = {}) {
      const result = await call({ kind: 'finish', ...range, timestamps: true });
      if (!result || typeof result !== 'object' || !('text' in result)
        || typeof result.text !== 'string' || result.text.length > 262144
        || !('segments' in result) || !Array.isArray(result.segments)) {
        throw new Error('Local speech recognition returned an invalid result.');
      }
      const segments: TranscriptSegment[] = [];
      for (const item of result.segments) {
        if (!item || typeof item !== 'object') {
          throw new Error('Local speech recognition returned an invalid segment.');
        }
        const row = item as { startMs?: unknown; endMs?: unknown; text?: unknown };
        if (
          typeof row.startMs !== 'number' || !Number.isFinite(row.startMs) || row.startMs < 0
          || typeof row.endMs !== 'number' || !Number.isFinite(row.endMs) || row.endMs < row.startMs
          || typeof row.text !== 'string' || row.text.length > 16384
        ) {
          throw new Error('Local speech recognition returned an invalid segment.');
        }
        segments.push({ startMs: row.startMs, endMs: row.endMs, text: row.text });
      }
      return { text: result.text, segments };
    },
    async close() {
      const owned = child;
      if (owned) retireChild(owned);
      else { generation++; fail(); }
      await retiring;
    },
  };
}
