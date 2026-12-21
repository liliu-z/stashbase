import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decodeWavToPcm16Stream, SPEECH_CHUNK_BYTES, SPEECH_SAMPLE_RATE } from './wav-decoder.ts';

function buildWav(opts: {
  formatTag?: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  samples: number[];
  extensibleSubFormat?: number;
  extraChunks?: Array<{ id: string; data: Buffer }>;
}): Buffer {
  const bytesPerSample = opts.bitsPerSample / 8;
  const blockAlign = opts.channels * bytesPerSample;
  const dataBytes = Buffer.alloc(opts.samples.length * bytesPerSample);
  for (let i = 0; i < opts.samples.length; i++) {
    const v = opts.samples[i]!;
    const offset = i * bytesPerSample;
    if (opts.formatTag === 3 || opts.extensibleSubFormat === 3) {
      if (opts.bitsPerSample === 32) dataBytes.writeFloatLE(v, offset);
      else dataBytes.writeDoubleLE(v, offset);
    } else if (opts.bitsPerSample === 8) {
      dataBytes.writeUInt8(Math.round(v * 127 + 128), offset);
    } else if (opts.bitsPerSample === 16) {
      dataBytes.writeInt16LE(Math.round(v * 32767), offset);
    } else if (opts.bitsPerSample === 24) {
      const int24 = Math.round(v * 8_388_607);
      const u24 = int24 < 0 ? int24 + 0x1000000 : int24;
      dataBytes[offset] = u24 & 0xff;
      dataBytes[offset + 1] = (u24 >> 8) & 0xff;
      dataBytes[offset + 2] = (u24 >> 16) & 0xff;
    } else {
      dataBytes.writeInt32LE(Math.round(v * 2_147_483_647), offset);
    }
  }

  const fmtSize = opts.extensibleSubFormat !== undefined ? 40 : 16;
  const fmt = Buffer.alloc(8 + fmtSize);
  fmt.write('fmt ', 0, 'ascii');
  fmt.writeUInt32LE(fmtSize, 4);
  fmt.writeUInt16LE(opts.extensibleSubFormat !== undefined ? 0xfffe : (opts.formatTag ?? 1), 8);
  fmt.writeUInt16LE(opts.channels, 10);
  fmt.writeUInt32LE(opts.sampleRate, 12);
  fmt.writeUInt32LE(opts.sampleRate * blockAlign, 16);
  fmt.writeUInt16LE(blockAlign, 20);
  fmt.writeUInt16LE(opts.bitsPerSample, 22);
  if (opts.extensibleSubFormat !== undefined) {
    fmt.writeUInt16LE(22, 24);
    fmt.writeUInt16LE(opts.bitsPerSample, 26);
    fmt.writeUInt16LE(opts.extensibleSubFormat, 32);
    Buffer.from([0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71])
      .copy(fmt, 34);
  }

  const extras = (opts.extraChunks ?? []).map(({ id, data }) => {
    const pad = data.length % 2;
    const chunk = Buffer.alloc(8 + data.length + pad);
    chunk.write(id.slice(0, 4), 0, 'ascii');
    chunk.writeUInt32LE(data.length, 4);
    data.copy(chunk, 8);
    return chunk;
  });

  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 'ascii');
  dataHeader.writeUInt32LE(dataBytes.length, 4);
  const body = Buffer.concat([fmt, ...extras, dataHeader, dataBytes, ...(dataBytes.length % 2 ? [Buffer.alloc(1)] : [])]);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WAVE', 8, 'ascii');
  return Buffer.concat([riff, body]);
}

async function collectChunks(filePath: string, signal?: AbortSignal) {
  const chunks: Buffer[] = [];
  const result = await decodeWavToPcm16Stream(filePath, (chunk) => { chunks.push(chunk); }, signal);
  return { result, pcm: Buffer.concat(chunks), chunks };
}

test('decodes 16 kHz mono WAV passthrough in bounded 1-second chunks', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wav-pass-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const jfk = path.resolve(import.meta.dirname, '../../scripts/fixtures/speech/jfk.wav');
  const { result, chunks, pcm } = await collectChunks(jfk);
  assert.equal(result.sampleRate, SPEECH_SAMPLE_RATE);
  assert.equal(result.channels, 1);
  assert.ok(result.durationMs > 10_000);
  assert.equal(pcm.length, result.totalPcmBytes);
  for (let i = 0; i < chunks.length - 1; i++) {
    assert.equal(chunks[i]!.length, SPEECH_CHUNK_BYTES);
  }
  assert.ok(chunks.at(-1)!.length > 0 && chunks.at(-1)!.length <= SPEECH_CHUNK_BYTES);
});

test('downmixes stereo and resamples 48 kHz / 8 kHz across PCM 8/24/32-bit, Float32, and WAVE_FORMAT_EXTENSIBLE', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wav-formats-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // 48 kHz stereo 24-bit extensible PCM -> 16 kHz mono (exact 3:1 ratio)
  const frames48k = 4800; // 100 ms -> 1600 samples at 16 kHz
  const stereo24 = [];
  for (let i = 0; i < frames48k; i++) {
    const sample = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
    stereo24.push(sample, sample); // L, R
  }
  const wav24 = path.join(dir, 'stereo24.wav');
  await fs.writeFile(wav24, buildWav({
    extensibleSubFormat: 1,
    channels: 2,
    sampleRate: 48_000,
    bitsPerSample: 24,
    samples: stereo24,
    extraChunks: [{ id: 'JUNK', data: Buffer.from('odd') }],
  }));
  const res24 = await collectChunks(wav24);
  assert.equal(res24.result.durationMs, 100);
  assert.equal(res24.pcm.length, 1600 * 2);

  // 8 kHz mono 32-bit IEEE float -> 16 kHz mono (1:2 upsample)
  const frames8k = 800; // 100 ms -> ~1599 samples at 16 kHz
  const float32Samples = Array.from({ length: frames8k }, (_, i) => (i % 2 === 0 ? 0.25 : -0.25));
  const wavFloat = path.join(dir, 'float32.wav');
  await fs.writeFile(wavFloat, buildWav({
    formatTag: 3,
    channels: 1,
    sampleRate: 8_000,
    bitsPerSample: 32,
    samples: float32Samples,
  }));
  const resFloat = await collectChunks(wavFloat);
  assert.equal(resFloat.result.durationMs, 100);
  assert.ok(resFloat.pcm.length >= 1598 * 2 && resFloat.pcm.length <= 1600 * 2);

  // 16 kHz mono 8-bit unsigned + 32-bit signed PCM
  const wav8 = path.join(dir, 'pcm8.wav');
  await fs.writeFile(wav8, buildWav({ channels: 1, sampleRate: 16_000, bitsPerSample: 8, samples: [0.5, -0.5, 0] }));
  assert.equal((await collectChunks(wav8)).pcm.length, 6);

  const wav32 = path.join(dir, 'pcm32.wav');
  await fs.writeFile(wav32, buildWav({ channels: 1, sampleRate: 16_000, bitsPerSample: 32, samples: [0.5, -0.5, 0] }));
  assert.equal((await collectChunks(wav32)).pcm.length, 6);
});

test('rejects unsupported WAV codecs, corrupt headers, empty audio, and mid-stream aborts', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wav-err-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const adpcm = path.join(dir, 'adpcm.wav');
  await fs.writeFile(adpcm, buildWav({ formatTag: 2, channels: 1, sampleRate: 16_000, bitsPerSample: 16, samples: [0, 0] }));
  await assert.rejects(collectChunks(adpcm), /not supported/u);

  const badHeader = path.join(dir, 'not-wav.wav');
  await fs.writeFile(badHeader, 'OggSinvalid');
  await assert.rejects(collectChunks(badHeader), /not a valid WAV/u);

  const emptyData = path.join(dir, 'empty.wav');
  await fs.writeFile(emptyData, buildWav({ channels: 1, sampleRate: 16_000, bitsPerSample: 16, samples: [] }));
  await assert.rejects(collectChunks(emptyData), /contains no audio/u);

  const controller = new AbortController();
  const jfk = path.resolve(import.meta.dirname, '../../scripts/fixtures/speech/jfk.wav');
  await assert.rejects(
    decodeWavToPcm16Stream(jfk, () => { controller.abort(new Error('cancelled')); }, controller.signal),
    /cancelled/u,
  );

  // Truncated fmt chunk (declares 16 bytes, EOF after 10) must reject cleanly instead of throwing RangeError.
  const truncFmt = path.join(dir, 'truncated-fmt.wav');
  const truncBuf = Buffer.alloc(12 + 8 + 10);
  truncBuf.write('RIFF', 0, 'ascii');
  truncBuf.writeUInt32LE(22, 4);
  truncBuf.write('WAVE', 8, 'ascii');
  truncBuf.write('fmt ', 12, 'ascii');
  truncBuf.writeUInt32LE(16, 16);
  await fs.writeFile(truncFmt, truncBuf);
  await assert.rejects(collectChunks(truncFmt), /truncated or corrupt/u);

  // Padded 16 kHz mono 16-bit PCM (blockAlign > 2) must not bypass frame-aligned decoding.
  const padded = path.join(dir, 'padded-block-align.wav');
  const paddedBuf = Buffer.alloc(44 + 8);
  paddedBuf.write('RIFF', 0, 'ascii');
  paddedBuf.writeUInt32LE(36 + 8, 4);
  paddedBuf.write('WAVE', 8, 'ascii');
  paddedBuf.write('fmt ', 12, 'ascii');
  paddedBuf.writeUInt32LE(16, 16);
  paddedBuf.writeUInt16LE(1, 20);
  paddedBuf.writeUInt16LE(1, 22);
  paddedBuf.writeUInt32LE(16_000, 24);
  paddedBuf.writeUInt32LE(64_000, 28);
  paddedBuf.writeUInt16LE(4, 32);
  paddedBuf.writeUInt16LE(16, 34);
  paddedBuf.write('data', 36, 'ascii');
  paddedBuf.writeUInt32LE(8, 40);
  paddedBuf.writeInt16LE(1000, 44);
  paddedBuf.writeInt16LE(9999, 46);
  paddedBuf.writeInt16LE(2000, 48);
  paddedBuf.writeInt16LE(9999, 50);
  await fs.writeFile(padded, paddedBuf);
  const paddedResult = await collectChunks(padded);
  assert.equal(paddedResult.pcm.length, 4);
  assert.deepEqual(
    [paddedResult.pcm.readInt16LE(0), paddedResult.pcm.readInt16LE(2)],
    [1000, 2000],
  );
});
