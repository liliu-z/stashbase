import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  classifyFfmpegError,
  createFfmpegAudioDecoder,
  parseFfmpegDurationMs,
} from './ffmpeg-decoder.ts';

async function writeFakeFfmpeg(tempDir: string, scriptBody: string): Promise<string> {
  const scriptPath = path.join(tempDir, 'fake-ffmpeg.mjs');
  await fs.writeFile(scriptPath, scriptBody, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(tempDir, 'fake-ffmpeg.cmd');
    await fs.writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = path.join(tempDir, 'fake-ffmpeg.sh');
  await fs.writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  await fs.chmod(shPath, 0o755);
  return shPath;
}

test('parseFfmpegDurationMs parses HH:MM:SS.xx strings accurately', () => {
  assert.equal(parseFfmpegDurationMs('  Duration: 00:01:23.45, start: 0.000000'), 83_450);
  assert.equal(parseFfmpegDurationMs('  Duration: 01:02:03.5, bitrate: 128 kb/s'), 3_723_500);
  assert.equal(parseFfmpegDurationMs('  Duration: N/A, bitrate: N/A'), 0);
});

test('classifyFfmpegError maps missing audio track and corrupt media to actionable messages', () => {
  assert.match(
    classifyFfmpegError('Output file #0 does not contain any stream'),
    /does not contain an audio track/u,
  );
  assert.match(
    classifyFfmpegError('test.mp4: Invalid data found when processing input'),
    /could not be decoded/u,
  );
});

test('createFfmpegAudioDecoder streams aligned 16 kHz PCM16 chunks and reports duration progress', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-ffmpeg-dec-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));

  // Emit 2.5 seconds (80,000 bytes) in uneven odd-sized writes to verify chunk alignment.
  const fakeBin = await writeFakeFfmpeg(
    tempDir,
    `
process.stderr.write('Input #0, mp3, from "demo.mp3":\\n  Duration: 00:00:02.50, bitrate: 128 kb/s\\n');
const total = 80000;
const buf = Buffer.alloc(total);
for (let i = 0; i < total; i += 2) buf.writeInt16LE((i % 1000) - 500, i);
process.stdout.write(buf.subarray(0, 15001));
process.stdout.write(buf.subarray(15001, 50003));
process.stdout.write(buf.subarray(50003));
`,
  );

  const decoder = createFfmpegAudioDecoder({
    resolveBinary: async () => fakeBin,
  });

  const chunks: number[] = [];
  const progresses: Array<{ decodedMs: number; durationMs: number }> = [];
  const result = await decoder(path.join(tempDir, 'demo.mp3'), async (pcm, progress) => {
    assert.equal(pcm.length % 2, 0);
    chunks.push(pcm.length);
    progresses.push(progress);
  });

  assert.deepEqual(chunks, [32_000, 32_000, 16_000]);
  assert.equal(result.durationMs, 2500);
  assert.equal(progresses[0]?.decodedMs, 1000);
  assert.equal(progresses[0]?.durationMs, 2500);
  assert.equal(progresses.at(-1)?.decodedMs, 2500);
});

test('createFfmpegAudioDecoder surfaces actionable error when file has no audio track', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-ffmpeg-noaudio-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));

  const fakeBin = await writeFakeFfmpeg(
    tempDir,
    `
process.stderr.write('Output file #0 does not contain any stream\\n');
process.exit(1);
`,
  );
  const decoder = createFfmpegAudioDecoder({
    resolveBinary: async () => fakeBin,
  });

  await assert.rejects(
    () => decoder(path.join(tempDir, 'silent.mp4'), () => {}),
    /does not contain an audio track/u,
  );
});

test('createFfmpegAudioDecoder kills child process immediately when AbortSignal fires', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-ffmpeg-kill-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));

  const fakeBin = await writeFakeFfmpeg(
    tempDir,
    `
process.stdout.write(Buffer.alloc(32000));
setInterval(() => {}, 1000);
`,
  );
  const decoder = createFfmpegAudioDecoder({
    resolveBinary: async () => fakeBin,
  });

  const controller = new AbortController();
  let seenChunk = false;
  await assert.rejects(
    () =>
      decoder(
        path.join(tempDir, 'long.mp3'),
        async () => {
          seenChunk = true;
          controller.abort(new Error('cancelled by user'));
        },
        controller.signal,
      ),
    /cancelled by user/u,
  );
  assert.equal(seenChunk, true);
});
