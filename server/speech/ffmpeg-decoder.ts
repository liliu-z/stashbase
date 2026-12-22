/**
 * Streams compressed audio or video files through StashBase's verified
 * audio-decode-only FFmpeg binary into bounded 16 kHz mono 16-bit LE PCM chunks
 * for `transcribeAudioFile`.
 */
import { spawn, type ChildProcessByStdio, type SpawnOptionsWithStdioTuple, type StdioNull, type StdioPipe } from 'node:child_process';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { TranscribeAudioProgress } from './transcribe-file.ts';

const TARGET_SAMPLE_RATE = 16_000;
const CHUNK_BYTES = TARGET_SAMPLE_RATE * 2; // 1 second of 16 kHz mono Int16LE
const MAX_STDERR_BYTES = 16_384;
const DURATION_RE = /Duration:\s*(\d+):(\d{2}):(\d{2})(?:\.(\d+))?/u;

export interface FfmpegDecoderOptions {
  resolveBinary: (signal?: AbortSignal) => Promise<string>;
  spawnProcess?: (binary: string, args: string[], options: SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe>) => ChildProcessByStdio<null, Readable, Readable>;
}

export function parseFfmpegDurationMs(stderr: string): number {
  const match = DURATION_RE.exec(stderr);
  if (!match) return 0;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const fracRaw = match[4] ?? '';
  const fracMs = fracRaw ? Math.round(Number(`0.${fracRaw}`) * 1000) : 0;
  const totalMs = (hours * 3600 + minutes * 60 + seconds) * 1000 + fracMs;
  return Number.isFinite(totalMs) && totalMs > 0 ? totalMs : 0;
}

export function classifyFfmpegError(stderr: string): string {
  if (/does not contain any stream|matches no streams/iu.test(stderr)) {
    return 'This file does not contain an audio track to transcribe.';
  }
  if (/invalid data found|moov atom not found|could not find codec|unsupported codec|error opening input|no such file/iu.test(stderr)) {
    return 'This media file could not be decoded. It may be damaged or use an unsupported codec.';
  }
  return 'Failed to decode audio from this media file.';
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Audio decoding cancelled.');
  err.name = 'AbortError';
  return err;
}

function killProcess(child: ChildProcessByStdio<null, Readable, Readable>): void {
  try {
    if (process.platform === 'win32') {
      child.kill();
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    // Process may already have exited.
  }
}

export function createFfmpegAudioDecoder(options: FfmpegDecoderOptions) {
  return async function decodeWithFfmpeg(
    filePath: string,
    onChunk: (pcm16: Buffer, progress: TranscribeAudioProgress) => Promise<void> | void,
    signal?: AbortSignal,
  ): Promise<{ durationMs: number }> {
    signal?.throwIfAborted();
    const absPath = path.resolve(filePath);
    const binaryPath = await options.resolveBinary(signal);
    signal?.throwIfAborted();

    const child = (options.spawnProcess ?? spawn)(
      binaryPath,
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel', 'info',
        '-i', absPath,
        '-vn', '-sn', '-dn',
        '-ac', '1',
        '-ar', String(TARGET_SAMPLE_RATE),
        '-f', 's16le',
        '-acodec', 'pcm_s16le',
        'pipe:1',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    let stderrTail = '';
    let parsedDurationMs = 0;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text: string) => {
      stderrTail += text;
      if (stderrTail.length > MAX_STDERR_BYTES) {
        stderrTail = stderrTail.slice(stderrTail.length - MAX_STDERR_BYTES);
      }
      if (parsedDurationMs === 0) {
        parsedDurationMs = parseFfmpegDurationMs(stderrTail);
      }
    });

    const exitPromise = new Promise<{ code: number | null; sig: NodeJS.Signals | null; err?: Error }>((resolve) => {
      child.once('error', (err) => resolve({ code: null, sig: null, err }));
      child.once('close', (code, sig) => resolve({ code, sig }));
    });

    const onAbort = () => {
      killProcess(child);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let decodedSamples = 0;
    let remainder: Buffer = Buffer.alloc(0);

    try {
      for await (const raw of child.stdout) {
        if (signal?.aborted) throw abortError(signal);
        const piece = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
        const combined = remainder.length > 0 ? Buffer.concat([remainder, piece]) : piece;
        let offset = 0;
        while (combined.length - offset >= CHUNK_BYTES) {
          const slice = Buffer.from(combined.subarray(offset, offset + CHUNK_BYTES));
          offset += CHUNK_BYTES;
          decodedSamples += slice.length / 2;
          const decodedMs = Math.round(decodedSamples / 16);
          const durationMs = Math.max(parsedDurationMs, decodedMs);
          await onChunk(slice, { decodedMs, durationMs });
          if (signal?.aborted) throw abortError(signal);
        }
        remainder = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
      }

      if (signal?.aborted) throw abortError(signal);

      // Flush remaining complete 16-bit samples.
      const evenBytes = remainder.length - (remainder.length % 2);
      if (evenBytes >= 2) {
        const tail = Buffer.from(remainder.subarray(0, evenBytes));
        decodedSamples += tail.length / 2;
        const decodedMs = Math.round(decodedSamples / 16);
        const durationMs = Math.max(parsedDurationMs, decodedMs);
        await onChunk(tail, { decodedMs, durationMs });
      }

      const exit = await exitPromise;
      if (signal?.aborted) throw abortError(signal);
      if (exit.err) {
        throw new Error(`Could not start local audio decoder: ${exit.err.message}`);
      }
      if (exit.code !== 0) {
        throw new Error(classifyFfmpegError(stderrTail));
      }
      if (decodedSamples === 0) {
        throw new Error('No audio could be decoded from this file.');
      }

      const finalDurationMs = Math.max(parsedDurationMs, Math.round(decodedSamples / 16));
      return { durationMs: finalDurationMs };
    } catch (error) {
      killProcess(child);
      await exitPromise;
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  };
}
