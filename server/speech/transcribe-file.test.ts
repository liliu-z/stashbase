import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSpeechCoordinator } from './coordinator.ts';
import {
  AUDIO_COMPLETE_MARKER,
  formatTranscriptTimestamp,
  transcribeAudioFile,
} from './transcribe-file.ts';
import type { SpeechEngine } from './worker-client.ts';

function writeMono16kWav(samples: Int16Array): Buffer {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16_000, 24);
  buf.writeUInt32LE(32_000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).copy(buf, 44);
  return buf;
}

test('formatTranscriptTimestamp formats mm:ss and hh:mm:ss cleanly', () => {
  assert.equal(formatTranscriptTimestamp(0), '00:00');
  assert.equal(formatTranscriptTimestamp(65_400), '01:05');
  assert.equal(formatTranscriptTimestamp(3_661_000), '01:01:01');
});

test('transcribeAudioFile streams multi-rollover WAV into atomic timestamped Markdown', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'transcribe-rollover-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // 45 seconds of non-silent audio -> triggers 40s rollover + final segment
  const totalSamples = 45 * 16_000;
  const samples = new Int16Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) samples[i] = i % 2 === 0 ? 5000 : -5000;
  const wavPath = path.join(dir, 'long.wav');
  const notePath = path.join(dir, 'long.md');
  await fs.writeFile(wavPath, writeMono16kWav(samples));

  let segmentIdx = 0;
  let closed = 0;
  const ranges: Array<{ startSample?: number; endSample?: number }> = [];
  const engine: SpeechEngine = {
    async load() {},
    async begin() {},
    async feed() {},
    async finish() { return ''; },
    async finishTimed(range = {}) {
      ranges.push(range);
      segmentIdx += 1;
      const startSample = range.startSample ?? 0;
      const startMs = Math.round(startSample / 16) + 500;
      return {
        text: `Segment ${segmentIdx}.`,
        segments: [{ startMs, endMs: startMs + 1000, text: `Segment ${segmentIdx}.` }],
      };
    },
    async close() { closed += 1; },
  };

  const progressEvents: number[] = [];
  const result = await transcribeAudioFile({
    absPath: wavPath,
    notePath,
    modelPath: '/model.gguf',
    engine,
    cpu: true,
    onProgress: (p) => progressEvents.push(p.decodedMs),
  });

  assert.equal(result.segmentCount, 2);
  assert.equal(result.durationMs, 45_000);
  assert.ok(progressEvents.length >= 45);
  assert.equal(closed >= 1, true);
  assert.equal(ranges[0]?.startSample, 0);
  assert.equal(ranges[0]?.endSample, 40 * 16_000 - 2 * 16_000);
  assert.equal(ranges[1]?.startSample, 6 * 16_000);
  assert.equal(ranges[1]?.endSample, undefined);

  const md = await fs.readFile(notePath, 'utf8');
  assert.match(md, /^\[00:00\] Segment 1\.\n\n\[00:38\] Segment 2\.\n\n<!-- stashbase-audio-transcription: complete v1 -->\n$/);
  assert.equal(await fs.access(`${notePath}.partial`).then(() => true, () => false), false);
});

test('transcribeAudioFile yields on Voice typing preemption, replays retained context, and falls back to CPU', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'transcribe-preempt-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const wavPath = path.join(dir, 'short.wav');
  const notePath = path.join(dir, 'short.md');
  await fs.writeFile(wavPath, writeMono16kWav(new Int16Array(3 * 16_000))); // 3 seconds

  const coordinator = createSpeechCoordinator();
  const events: string[] = [];
  let fedCount = 0;
  let failedMetalOnce = false;
  let yieldedCount = 0;

  const engine: SpeechEngine = {
    async load(_path, cpu) { events.push(`load:${cpu ? 'cpu' : 'metal'}`); },
    async begin() { events.push('begin'); },
    async feed() {
      fedCount += 1;
      events.push(`feed:${fedCount}`);
      if (!failedMetalOnce) {
        failedMetalOnce = true;
        throw new Error('metal fault');
      }
      if (fedCount === 3) {
        // Trigger Voice typing preemption while chunk 2 is running
        void coordinator.beginDictation('mic-job');
      }
    },
    async finish() { return ''; },
    async finishTimed() {
      return { text: 'Recovered.', segments: [{ startMs: 100, endMs: 900, text: 'Recovered.' }] };
    },
    async close() { events.push('close'); },
  };

  const result = await transcribeAudioFile({
    absPath: wavPath,
    notePath,
    modelPath: '/model.gguf',
    coordinator,
    engine,
    cpu: false,
    yieldLane: async (until) => {
      yieldedCount += 1;
      events.push('yield');
      coordinator.endDictation('mic-job');
      await until;
    },
  });

  assert.equal(result.segmentCount, 1);
  assert.equal(yieldedCount, 1);
  assert.ok(events.includes('load:metal'));
  assert.ok(events.includes('load:cpu'));
  assert.ok(events.includes('yield'));
  const md = await fs.readFile(notePath, 'utf8');
  assert.ok(md.includes('[00:00] Recovered.'));
  assert.ok(md.includes(AUDIO_COMPLETE_MARKER));
});

test('transcribeAudioFile cleans up partial output on cancellation and empty speech', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'transcribe-cancel-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const wavPath = path.join(dir, 'clip.wav');
  const notePath = path.join(dir, 'clip.md');
  await fs.writeFile(wavPath, writeMono16kWav(new Int16Array(2 * 16_000)));

  const controller = new AbortController();
  const cancelEngine: SpeechEngine = {
    async load() {},
    async begin() {},
    async feed() { controller.abort(new Error('user cancelled')); },
    async finish() { return ''; },
    async finishTimed() { return { text: '', segments: [] }; },
    async close() {},
  };
  await assert.rejects(
    transcribeAudioFile({
      absPath: wavPath,
      notePath,
      modelPath: '/model.gguf',
      engine: cancelEngine,
      cpu: true,
      signal: controller.signal,
    }),
    /user cancelled/u,
  );
  assert.equal(await fs.access(notePath).then(() => true, () => false), false);
  assert.equal(await fs.access(`${notePath}.partial`).then(() => true, () => false), false);

  const emptyEngine: SpeechEngine = {
    async load() {},
    async begin() {},
    async feed() {},
    async finish() { return ''; },
    async finishTimed() { return { text: '', segments: [] }; },
    async close() {},
  };
  await assert.rejects(
    transcribeAudioFile({
      absPath: wavPath,
      notePath,
      modelPath: '/model.gguf',
      engine: emptyEngine,
      cpu: true,
    }),
    /No speech was detected/u,
  );
  assert.equal(await fs.access(notePath).then(() => true, () => false), false);
  assert.equal(await fs.access(`${notePath}.partial`).then(() => true, () => false), false);
});

test('transcribeAudioFile aborts in-flight finishTimed immediately when signal aborts', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'transcribe-instant-abort-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const wavPath = path.join(dir, 'clip.wav');
  const notePath = path.join(dir, 'clip.md');
  await fs.writeFile(wavPath, writeMono16kWav(new Int16Array(2 * 16_000)));

  const controller = new AbortController();
  let closeCalls = 0;
  let markEnteredFinish!: () => void;
  const enteredFinish = new Promise<void>((resolve) => { markEnteredFinish = resolve; });
  let rejectFinish!: (err: Error) => void;
  const finishPromise = new Promise<{ text: string; segments: Array<{ startMs: number; endMs: number; text: string }> }>((_, reject) => {
    rejectFinish = reject;
  });

  const engine: SpeechEngine = {
    async load() {},
    async begin() {},
    async feed() {},
    async finish() { return ''; },
    async finishTimed() {
      markEnteredFinish();
      return await finishPromise;
    },
    async close() {
      closeCalls += 1;
      await enteredFinish;
      rejectFinish(new Error('engine closed'));
    },
  };

  const task = transcribeAudioFile({
    absPath: wavPath,
    notePath,
    modelPath: '/model.gguf',
    engine,
    cpu: true,
    signal: controller.signal,
  });

  await enteredFinish;
  controller.abort(new Error('cancelled while transcribing'));

  await assert.rejects(task, /cancelled while transcribing|engine closed/u);
  assert.ok(closeCalls >= 1, 'abort listener must close the engine during finishTimed without waiting for inference');
  assert.equal(await fs.access(`${notePath}.partial`).then(() => true, () => false), false);
});

test('transcribeAudioFile routes decoding through an injected AudioDecoder seam', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'transcribe-decoder-seam-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const sourcePath = path.join(dir, 'recording.bin');
  const notePath = path.join(dir, 'recording.md');
  await fs.writeFile(sourcePath, 'not-a-wav-header');

  const controller = new AbortController();
  const decodedCalls: Array<{ filePath: string; signal: AbortSignal | undefined }> = [];
  const fedBytes: number[] = [];
  const progressUpdates: Array<{ decodedMs: number; durationMs: number }> = [];

  const decodeAudio = async (
    filePath: string,
    onChunk: (pcm16: Buffer, progress: { decodedMs: number; durationMs: number }) => Promise<void> | void,
    signal?: AbortSignal,
  ) => {
    decodedCalls.push({ filePath, signal });
    const chunk = Buffer.alloc(32_000, 1);
    await onChunk(chunk, { decodedMs: 1_000, durationMs: 2_000 });
    await onChunk(chunk, { decodedMs: 2_000, durationMs: 2_000 });
    return { durationMs: 2_000 };
  };

  const engine: SpeechEngine = {
    async load() {},
    async begin() {},
    async feed(pcm) { fedBytes.push(pcm.length); },
    async finish() { return ''; },
    async finishTimed() {
      return {
        text: 'Decoded via seam.',
        segments: [{ startMs: 0, endMs: 1_800, text: 'Decoded via seam.' }],
      };
    },
    async close() {},
  };

  const result = await transcribeAudioFile({
    absPath: sourcePath,
    notePath,
    modelPath: '/model.gguf',
    decodeAudio,
    engine,
    cpu: true,
    signal: controller.signal,
    onProgress: (p) => progressUpdates.push(p),
  });

  assert.deepEqual(decodedCalls, [{ filePath: sourcePath, signal: controller.signal }]);
  assert.deepEqual(fedBytes, [32_000, 32_000]);
  assert.deepEqual(progressUpdates, [
    { decodedMs: 1_000, durationMs: 2_000 },
    { decodedMs: 2_000, durationMs: 2_000 },
  ]);
  assert.equal(result.durationMs, 2_000);
  assert.equal(result.segmentCount, 1);
  const md = await fs.readFile(notePath, 'utf8');
  assert.ok(md.includes('[00:00] Decoded via seam.'));
  assert.ok(md.includes(AUDIO_COMPLETE_MARKER));
});

test('transcribeAudioFile does not load a competing worker if Voice typing begins during idle-worker release', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'transcribe-race-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const wavPath = path.join(dir, 'clip.wav');
  const notePath = path.join(dir, 'clip.md');
  await fs.writeFile(wavPath, writeMono16kWav(new Int16Array(16_000)));

  const coordinator = createSpeechCoordinator();
  let enteredRelease!: () => void;
  const releaseEntered = new Promise<void>((resolve) => { enteredRelease = resolve; });
  let finishRelease!: () => void;
  const releaseGate = new Promise<void>((resolve) => { finishRelease = resolve; });
  const unregisterIdle = coordinator.registerIdleDictationRelease(async () => {
    enteredRelease();
    await releaseGate;
  });
  t.after(() => {
    unregisterIdle();
    finishRelease();
    coordinator.endDictation('live-mic');
  });

  let loadedWhileDictationActive = false;
  let fedWhileDictationActive = false;
  let yieldCount = 0;
  const engine: SpeechEngine = {
    async load() {
      if (coordinator.isDictationActive()) loadedWhileDictationActive = true;
    },
    async begin() {},
    async feed() {
      if (coordinator.isDictationActive()) fedWhileDictationActive = true;
    },
    async finish() { return ''; },
    async finishTimed() {
      return {
        text: 'Resumed safely.',
        segments: [{ startMs: 0, endMs: 900, text: 'Resumed safely.' }],
      };
    },
    async close() {},
  };

  const task = transcribeAudioFile({
    absPath: wavPath,
    notePath,
    modelPath: '/model.gguf',
    coordinator,
    engine,
    cpu: true,
    yieldLane: async (until) => {
      yieldCount += 1;
      await until;
    },
  });

  await releaseEntered;
  await coordinator.beginDictation('live-mic');
  finishRelease();
  await new Promise<void>((resolve) => setTimeout(resolve, 25));

  assert.equal(loadedWhileDictationActive, false);
  assert.equal(fedWhileDictationActive, false);

  coordinator.endDictation('live-mic');
  const result = await task;
  assert.equal(yieldCount, 1);
  assert.equal(result.segmentCount, 1);
  assert.match(await fs.readFile(notePath, 'utf8'), /Resumed safely\./u);
});
