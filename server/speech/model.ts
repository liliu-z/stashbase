/** One resumable, verified model installation. Reads and app launch only check
 * local disk; explicit user commands from the mic entry or Settings start downloads. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { SpeechModelStatus } from '../../shared/protocols/http/speech.ts';
import { SPEECH_MODEL, speechPlatformSupported, type SpeechModelManifest, type SpeechModelPart } from './model-manifest.ts';

const RESERVE_BYTES = 256 * 1024 * 1024;
interface ModelOptions {
  root: string;
  paused(): boolean;
  setPaused(value: boolean): void;
  manifest?: SpeechModelManifest;
  fetch?: typeof fetch;
  supported?: boolean;
}

async function digest(file: string, start = 0, end?: number, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { start, end, signal })) hash.update(chunk);
  return hash.digest('hex');
}

export function createSpeechModel(options: ModelOptions) {
  const manifest = options.manifest ?? SPEECH_MODEL;
  const destination = path.join(options.root, `${manifest.sha256}.gguf`);
  const partial = `${destination}.partial`;
  const request = options.fetch ?? fetch;
  const supported = options.supported ?? speechPlatformSupported();
  let status: SpeechModelStatus = {
    phase: supported ? 'missing' : 'unsupported', downloadedBytes: 0,
    totalBytes: manifest.sizeBytes,
    error: supported ? null : 'Voice typing is unavailable on this operating system or processor.',
  };
  let initialized: Promise<void> | undefined;
  let active: { controller: AbortController; completion: Promise<void> } | undefined;
  let closed = false;
  let commands = Promise.resolve();
  const snapshot = (): SpeechModelStatus => ({ ...status });

  const readSize = async (file: string) => {
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile()) throw new Error('The voice model path is not a regular file.');
      return stat.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
  };
  const initialize = () => initialized ??= (async () => {
    if (!supported) return;
    try {
      await fs.mkdir(options.root, { recursive: true, mode: 0o700 });
      if (await readSize(destination)) {
        status = { ...status, phase: 'verifying' };
        if (await readSize(destination) !== manifest.sizeBytes || await digest(destination) !== manifest.sha256) {
          await fs.rm(destination);
          throw new Error('The installed voice model failed verification. Retry preparation in Settings.');
        }
        status = { ...status, phase: 'ready', downloadedBytes: manifest.sizeBytes, error: null };
        return;
      }
      let size = await readSize(partial);
      if (size > manifest.sizeBytes) {
        await fs.rm(partial);
        size = 0;
      }
      status = { ...status, phase: options.paused() ? 'paused' : 'missing', downloadedBytes: size };
    } catch {
      status = { ...status, phase: 'failed', error: 'The voice model could not be checked. Retry preparation in Settings.' };
    }
  })();

  // One contiguous partial file keeps existing downloads reusable across mirror changes.
  // HTTP byte ranges are relative to the current object, progress is relative to the GGUF.
  async function downloadPart(part: SpeechModelPart, start: number, offset: number, signal: AbortSignal) {
    const localOffset = offset - start;
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => controller.abort(new Error('The voice model download stalled. Check your connection and retry.')),
        30_000,
      );
      timer.unref();
    };
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let file: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      signal.throwIfAborted();
      arm();
      const response = await request(part.url, {
        signal: combined, redirect: 'error',
        headers: { 'Accept-Encoding': 'identity', ...(localOffset ? { Range: `bytes=${localOffset}-` } : {}) },
      }).catch((cause: unknown) => { throw new Error('The voice model could not be downloaded. Check your connection and retry in Settings.', { cause }); });
      if (response.status === 416) {
        await response.body?.cancel().catch(() => {});
        await (start ? fs.truncate(partial, start) : fs.rm(partial, { force: true })).catch(() => {});
        status = { ...status, downloadedBytes: start };
        throw new Error('The voice model partial download was out of range and has been reset. Retry preparation.');
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error('The voice model download failed. Check your connection and retry.');
      }
      reader = response.body.getReader();
      const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
      if (encoding && encoding !== 'identity') throw new Error('The voice model download returned encoded data.');
      let skip = 0;
      if (response.status === 206) {
        const range = response.headers.get('content-range') ?? '';
        const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(range.trim());
        const rangeStart = match ? Number(match[1]) : -1;
        const rangeEnd = match ? Number(match[2]) : -1;
        const rangeTotal = match ? Number(match[3]) : -1;
        if (!match || rangeStart !== localOffset || rangeEnd !== part.sizeBytes - 1 || rangeTotal !== part.sizeBytes) {
          throw new Error('The voice model download returned an invalid range. Retry preparation.');
        }
      } else if (response.status === 200) {
        if (response.headers.has('content-range'))
          throw new Error('The voice model download returned an invalid range. Retry preparation.');
        // Range was ignored. Keep the saved prefix even if this response stalls or is stopped.
        skip = localOffset;
      } else throw new Error('The voice model download returned an unexpected response.');
      const end = start + part.sizeBytes;
      const length = response.headers.get('content-length');
      if (length !== null && Number(length) !== end - offset + skip)
        throw new Error('The voice model download returned an invalid size. Retry preparation.');
      combined.throwIfAborted();
      file = await fs.open(partial, 'a', 0o600);
      status = { ...status, downloadedBytes: offset };
      for (;;) {
        const { done, value } = await reader.read();
        combined.throwIfAborted();
        if (done) break;
        arm();
        if (skip >= value.byteLength) {
          skip -= value.byteLength;
          continue;
        }
        const chunk = skip ? value.subarray(skip) : value;
        skip = 0;
        if (offset + chunk.byteLength > end) throw new Error('The voice model exceeds its expected size. Retry preparation.');
        let written = 0;
        while (written < chunk.byteLength) {
          const result = await file.write(chunk, written, chunk.byteLength - written);
          if (result.bytesWritten <= 0) throw new Error('The voice model download could not be written to disk. Retry preparation.');
          written += result.bytesWritten;
        }
        offset += chunk.byteLength;
        status = { ...status, downloadedBytes: offset };
      }
      if (offset !== end) throw new Error('The voice model download was interrupted. Retry preparation.');
      await file.sync();
    } finally {
      clearTimeout(timer);
      controller.abort();
      await reader?.cancel().catch(() => {});
      await file?.close();
    }
  }

  async function transfer(signal: AbortSignal): Promise<void> {
    let offset = await readSize(partial);
    const space = await fs.statfs(options.root);
    if (space.bavail * space.bsize < manifest.sizeBytes - offset + RESERVE_BYTES)
      throw new Error('Not enough free disk space for voice typing. Free some space and retry.');
    let start = 0;
    for (const part of manifest.parts) {
      signal.throwIfAborted();
      const end = start + part.sizeBytes;
      if (offset < end) {
        await downloadPart(part, start, offset, signal);
        offset = end;
      }
      if (await digest(partial, start, end - 1, signal) !== part.sha256) {
        if (start) await fs.truncate(partial, start);
        else await fs.rm(partial);
        status = { ...status, downloadedBytes: start };
        throw new Error('A voice model part failed verification. Retry preparation to download it again.');
      }
      start = end;
    }
    signal.throwIfAborted();
    status = { ...status, phase: 'verifying' };
    if (offset !== manifest.sizeBytes || await digest(partial, 0, undefined, signal) !== manifest.sha256) {
      await fs.rm(partial, { force: true });
      status = { ...status, downloadedBytes: 0 };
      throw new Error('The voice model failed verification. Retry preparation to download a fresh copy.');
    }
    signal.throwIfAborted();
    await fs.rename(partial, destination);
    status = { ...status, phase: 'ready', downloadedBytes: manifest.sizeBytes, error: null };
  }

  function startAttempt() {
    if (closed || active || !supported || status.phase === 'ready' || options.paused()) return;
    const flight = { controller: new AbortController(), completion: Promise.resolve() };
    active = flight;
    status = { ...status, phase: 'downloading', error: null };
    flight.completion = transfer(flight.controller.signal).catch((error: unknown) => {
      status = { ...status, phase: flight.controller.signal.aborted ? 'paused' : 'failed',
        error: flight.controller.signal.aborted ? null : error instanceof Error ? error.message : 'Voice model preparation failed. Retry in Settings.' };
    }).finally(() => { if (active === flight) active = undefined; });
  }

  return {
    initialize,
    status: snapshot,
    path: () => status.phase === 'ready' ? destination : null,
    async start() {
      await initialize();
      if (status.phase !== 'failed') startAttempt();
    },
    command(action: 'stop' | 'resume' | 'retry'): Promise<SpeechModelStatus> {
      const next = commands.catch(() => {}).then(async () => {
        await initialize();
        if (!supported || status.phase === 'ready') return;
        options.setPaused(action === 'stop');
        if (action === 'stop') {
          active?.controller.abort();
          await active?.completion;
          if (snapshot().phase !== 'ready') status = { ...status, phase: 'paused', error: null };
        } else startAttempt();
      });
      commands = next;
      return next.then(() => ({ ...status }));
    },
    async close() {
      closed = true;
      await initialized;
      active?.controller.abort();
      await active?.completion;
    },
  };
}
