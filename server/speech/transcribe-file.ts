/**
 * Streams a local audio recording in bounded 16 kHz mono PCM16 chunks through
 * `SpeechEngine`, coordinates preemption with live Voice typing, and stages
 * timestamped Markdown atomically to `<derivedNote>.partial` -> `<derivedNote>`.
 */
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { TranscriptSegment } from '../../shared/protocols/http/media-transcript.ts';
import type { SpeechCoordinator } from './coordinator.ts';
import {
  SPEECH_LEFT_CONTEXT_SAMPLES,
  SPEECH_RIGHT_CONTEXT_SAMPLES,
  SPEECH_SEGMENT_MAX_SAMPLES,
} from './model-manifest.ts';
import { decodeWavToPcm16Stream } from './wav-decoder.ts';
import { createSpeechEngine, type SpeechEngine } from './worker-client.ts';

export const AUDIO_COMPLETE_MARKER = '<!-- stashbase-audio-transcription: complete v1 -->';

export interface TranscribeAudioProgress {
  decodedMs: number;
  durationMs: number;
}

/** Streams an audio file as 16 kHz mono 16-bit LE PCM chunks to `onChunk`. */
type AudioDecoder = (
  filePath: string,
  onChunk: (pcm16: Buffer, progress: TranscribeAudioProgress) => Promise<void> | void,
  signal?: AbortSignal,
) => Promise<{ durationMs: number }>;

export interface TranscribeAudioOptions {
  absPath: string;
  notePath: string;
  modelPath: string;
  coordinator?: SpeechCoordinator;
  decodeAudio?: AudioDecoder;
  engine?: SpeechEngine;
  cpu?: boolean;
  signal?: AbortSignal;
  yieldLane?: (until?: Promise<unknown>) => Promise<void>;
  onProgress?: (progress: TranscribeAudioProgress) => void;
}

export interface TranscribeAudioResult {
  notePath: string;
  durationMs: number;
  segmentCount: number;
}

export function formatTranscriptTimestamp(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export async function transcribeAudioFile(options: TranscribeAudioOptions): Promise<TranscribeAudioResult> {
  options.signal?.throwIfAborted();
  const decodeAudio = options.decodeAudio ?? decodeWavToPcm16Stream;
  const engine = options.engine ?? createSpeechEngine();
  if (!engine.finishTimed) {
    throw new Error('Speech engine does not support timestamped transcription.');
  }
  const finishTimed = engine.finishTimed.bind(engine);
  const coordinator = options.coordinator;
  let cpu = options.cpu ?? !(process.platform === 'darwin' && process.arch === 'arm64');
  let preempted = false;

  const unregister = coordinator?.registerFileTranscription(async () => {
    preempted = true;
    await engine.close();
  });
  const onAbort = () => {
    void engine.close().catch(() => {});
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const partialPath = `${options.notePath}.partial`;
  await fs.mkdir(path.dirname(options.notePath), { recursive: true });
  await fs.rm(partialPath, { force: true }).catch(() => {});

  let partialHandle: FileHandle | undefined;
  let published = false;

  let windowChunks: Buffer[] = [];
  let windowSamples = 0;
  let streamOriginSample = 0;
  let skipSamples = 0;
  let nativeStarted = false;
  let segmentCount = 0;

  function throwIfPreempted(): void {
    if (preempted || coordinator?.isDictationActive()) {
      throw new Error('File transcription preempted by active Voice typing.');
    }
  }

  async function waitIfDictationActive(): Promise<void> {
    while (preempted || coordinator?.isDictationActive()) {
      preempted = false;
      nativeStarted = false;
      await engine.close();
      if (options.yieldLane) {
        await options.yieldLane(coordinator!.whenDictationIdle());
      } else if (coordinator) {
        await coordinator.whenDictationIdle();
      }
      options.signal?.throwIfAborted();
    }
  }

  async function ensureStartedAndReplay(): Promise<void> {
    if (nativeStarted) return;
    await coordinator?.releaseIdleDictation();
    options.signal?.throwIfAborted();
    throwIfPreempted();
    await engine.load(options.modelPath, cpu);
    options.signal?.throwIfAborted();
    throwIfPreempted();
    await engine.begin();
    options.signal?.throwIfAborted();
    throwIfPreempted();
    for (const retained of windowChunks) {
      options.signal?.throwIfAborted();
      throwIfPreempted();
      await engine.feed(retained);
    }
    throwIfPreempted();
    nativeStarted = true;
  }

  async function runWithRecovery<T>(fn: () => Promise<T>): Promise<T> {
    for (;;) {
      options.signal?.throwIfAborted();
      await waitIfDictationActive();
      try {
        await ensureStartedAndReplay();
        return await fn();
      } catch (err) {
        nativeStarted = false;
        if (options.signal?.aborted) throw err;
        if (preempted || coordinator?.isDictationActive()) {
          nativeStarted = false;
          continue;
        }
        if (!cpu) {
          await engine.close();
          cpu = true;
          nativeStarted = false;
          continue;
        }
        throw err;
      }
    }
  }

  async function commitWindow(final: boolean): Promise<void> {
    if (windowSamples <= skipSamples) {
      if (final) {
        windowChunks = [];
        windowSamples = 0;
        nativeStarted = false;
      }
      return;
    }

    const ownedEnd = final ? undefined : windowSamples - SPEECH_RIGHT_CONTEXT_SAMPLES;
    const { segments } = await runWithRecovery(() =>
      finishTimed({
        startSample: skipSamples,
        ...(ownedEnd === undefined ? {} : { endSample: ownedEnd }),
      }),
    );

    const originMs = streamOriginSample / 16;
    const shifted: TranscriptSegment[] = [];
    for (const seg of segments) {
      const text = seg.text.trim();
      if (!text) continue;
      const startMs = Math.max(0, Math.round(originMs + seg.startMs));
      const endMs = Math.max(startMs, Math.round(originMs + seg.endMs));
      shifted.push({ startMs, endMs, text });
    }

    if (shifted.length > 0 && partialHandle) {
      const lines = shifted.map((seg) => `[${formatTranscriptTimestamp(seg.startMs)}] ${seg.text}\n\n`).join('');
      await partialHandle.write(lines, undefined, 'utf8');
      segmentCount += shifted.length;
    }

    nativeStarted = false;
    if (final) {
      windowChunks = [];
      windowSamples = 0;
      return;
    }

    // Retain left acoustic context + uncommitted right tail across the rollover.
    let retainedStart = windowChunks.length;
    let retainedSamples = 0;
    const needed = SPEECH_LEFT_CONTEXT_SAMPLES + SPEECH_RIGHT_CONTEXT_SAMPLES;
    while (retainedStart > 0 && retainedSamples < needed) {
      retainedStart -= 1;
      retainedSamples += windowChunks[retainedStart]!.length / 2;
    }
    const droppedSamples = windowSamples - retainedSamples;
    streamOriginSample += droppedSamples;
    skipSamples = retainedSamples - SPEECH_RIGHT_CONTEXT_SAMPLES;
    windowChunks = windowChunks.slice(retainedStart);
    windowSamples = retainedSamples;
  }

  async function processChunk(pcm16: Buffer, progress: TranscribeAudioProgress): Promise<void> {
    options.signal?.throwIfAborted();
    options.onProgress?.(progress);

    await runWithRecovery(async () => {
      await engine.feed(pcm16);
    });

    windowChunks.push(pcm16);
    windowSamples += pcm16.length / 2;

    let energy = 0;
    const from = Math.max(0, pcm16.length - 12800);
    for (let i = from; i < pcm16.length; i += 2) {
      energy += (pcm16.readInt16LE(i) / 32768) ** 2;
    }
    const quiet = energy / Math.max(1, (pcm16.length - from) / 2) < 0.000064;
    if (windowSamples >= SPEECH_SEGMENT_MAX_SAMPLES || (windowSamples >= 480_000 && quiet)) {
      await commitWindow(false);
    }
  }

  try {
    partialHandle = await fs.open(partialPath, 'w', 0o600);
    const decoded = await decodeAudio(options.absPath, processChunk, options.signal);
    await commitWindow(true);

    if (segmentCount === 0) {
      throw new Error('No speech was detected in this recording.');
    }

    await partialHandle.write(`${AUDIO_COMPLETE_MARKER}\n`, undefined, 'utf8');
    await partialHandle.sync();
    await partialHandle.close();
    partialHandle = undefined;

    await fs.rename(partialPath, options.notePath);
    published = true;
    return { notePath: options.notePath, durationMs: decoded.durationMs, segmentCount };
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    unregister?.();
    await engine.close().catch(() => {});
    await partialHandle?.close().catch(() => {});
    if (!published) {
      await fs.rm(partialPath, { force: true }).catch(() => {});
    }
  }
}
