/**
 * Streaming RIFF/WAVE decoder and resampler to 16 kHz mono signed 16-bit LE PCM.
 *
 * Reads source bytes sequentially through a bounded 64 KiB buffer so multi-hour
 * recordings transcribe with O(1) memory and clean AbortSignal cancellation.
 */
import fs, { type FileHandle } from 'node:fs/promises';

export const SPEECH_SAMPLE_RATE = 16_000;
export const SPEECH_CHUNK_BYTES = 32_000; // 1 second of 16 kHz mono 16-bit PCM

const READ_BUFFER_BYTES = 64 * 1024;
const EXTENSIBLE_GUID_SUFFIX = Buffer.from([
  0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);

type WavEncoding = 'pcm' | 'float';

interface WavFormat {
  encoding: WavEncoding;
  channels: number;
  sampleRate: number;
  blockAlign: number;
  bitsPerSample: number;
  bytesPerSample: number;
}

export interface WavDecodeProgress {
  decodedMs: number;
  durationMs: number;
}

export interface WavDecodeResult {
  durationMs: number;
  sampleRate: number;
  channels: number;
  totalPcmBytes: number;
}

async function readExact(
  handle: FileHandle,
  buffer: Buffer,
  length: number,
  position: number,
  signal?: AbortSignal,
): Promise<number> {
  let offset = 0;
  while (offset < length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset;
}

function parseFmtChunk(buf: Buffer, size: number): WavFormat {
  const available = Math.min(size, buf.length);
  if (size < 16) throw new Error('This WAV file has an invalid format header.');
  if (available < 16) throw new Error('This WAV file is truncated or corrupt.');
  const rawTag = buf.readUInt16LE(0);
  const channels = buf.readUInt16LE(2);
  const sampleRate = buf.readUInt32LE(4);
  const blockAlign = buf.readUInt16LE(12);
  const bitsPerSample = buf.readUInt16LE(14);

  let effectiveTag = rawTag;
  if (rawTag === 0xfffe) {
    if (size >= 40 && available < 40) {
      throw new Error('This WAV file is truncated or corrupt.');
    }
    if (size < 40 || !buf.subarray(26, 40).equals(EXTENSIBLE_GUID_SUFFIX)) {
      throw new Error('This WAV encoding is not supported for local transcription (PCM and IEEE Float WAV only).');
    }
    effectiveTag = buf.readUInt16LE(24);
  }

  let encoding: WavEncoding;
  if (effectiveTag === 1) {
    if (bitsPerSample !== 8 && bitsPerSample !== 16 && bitsPerSample !== 24 && bitsPerSample !== 32) {
      throw new Error(`Unsupported PCM bit depth (${bitsPerSample}-bit) in WAV file.`);
    }
    encoding = 'pcm';
  } else if (effectiveTag === 3) {
    if (bitsPerSample !== 32 && bitsPerSample !== 64) {
      throw new Error(`Unsupported IEEE Float bit depth (${bitsPerSample}-bit) in WAV file.`);
    }
    encoding = 'float';
  } else {
    throw new Error('This WAV encoding is not supported for local transcription (PCM and IEEE Float WAV only).');
  }

  const bytesPerSample = bitsPerSample / 8;
  if (
    channels < 1 || channels > 32
    || sampleRate < 1000 || sampleRate > 384_000
    || blockAlign < channels * bytesPerSample
  ) {
    throw new Error('This WAV file has an invalid audio stream geometry.');
  }

  return { encoding, channels, sampleRate, blockAlign, bitsPerSample, bytesPerSample };
}

function readNormalizedSample(
  buf: Buffer,
  offset: number,
  encoding: WavEncoding,
  bitsPerSample: number,
): number {
  if (encoding === 'pcm') {
    if (bitsPerSample === 8) return (buf.readUInt8(offset) - 128) / 128;
    if (bitsPerSample === 16) return buf.readInt16LE(offset) / 32768;
    if (bitsPerSample === 24) {
      let value = buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16);
      if (value & 0x800000) value -= 0x1000000;
      return value / 8_388_608;
    }
    return buf.readInt32LE(offset) / 2_147_483_648;
  }
  const value = bitsPerSample === 32 ? buf.readFloatLE(offset) : buf.readDoubleLE(offset);
  return Number.isFinite(value) ? value : 0;
}

function writeInt16Sample(out: Buffer, byteOffset: number, value: number): void {
  const clamped = Math.max(-1, Math.min(1, value));
  const scaled = Math.round(clamped * (clamped < 0 ? 32768 : 32767));
  out.writeInt16LE(Math.max(-32768, Math.min(32767, scaled)), byteOffset);
}

/** Decode a local `.wav` file into 16 kHz mono Int16LE PCM chunks. */
export async function decodeWavToPcm16Stream(
  filePath: string,
  onChunk: (pcm16: Buffer, progress: WavDecodeProgress) => Promise<void> | void,
  signal?: AbortSignal,
): Promise<WavDecodeResult> {
  signal?.throwIfAborted();
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 12) {
      throw new Error('This file is not a valid WAV recording.');
    }
    const header = Buffer.allocUnsafe(12);
    if (await readExact(handle, header, 12, 0, signal) < 12) {
      throw new Error('This file is not a valid WAV recording.');
    }
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('This file is not a valid RIFF/WAVE recording.');
    }

    let format: WavFormat | null = null;
    let dataOffset = -1;
    let dataSize = 0;
    const chunkHeader = Buffer.allocUnsafe(8);
    let pos = 12;

    while (pos + 8 <= stat.size) {
      signal?.throwIfAborted();
      if (await readExact(handle, chunkHeader, 8, pos, signal) < 8) break;
      const id = chunkHeader.toString('ascii', 0, 4);
      const size = chunkHeader.readUInt32LE(4);
      const payloadStart = pos + 8;
      if (payloadStart > stat.size) {
        throw new Error('This WAV file is truncated or corrupt.');
      }

      if (id === 'fmt ') {
        const expected = Math.min(size, 64);
        if (stat.size - payloadStart < expected) {
          throw new Error('This WAV file is truncated or corrupt.');
        }
        const fmtBuf = Buffer.allocUnsafe(expected);
        if (await readExact(handle, fmtBuf, expected, payloadStart, signal) < expected) {
          throw new Error('This WAV file is truncated or corrupt.');
        }
        format = parseFmtChunk(fmtBuf, size);
      } else if (id === 'data') {
        dataOffset = payloadStart;
        dataSize = Math.min(size, stat.size - payloadStart);
        if (format) break;
      }

      const padded = size + (size % 2);
      const next = payloadStart + padded;
      if (next <= pos || next > stat.size && id !== 'data') {
        if (id === 'data') break;
        throw new Error('This WAV file is truncated or corrupt.');
      }
      pos = next;
    }

    if (!format) throw new Error('This WAV file is missing its format header.');
    if (dataOffset < 0 || dataSize < format.blockAlign) {
      throw new Error('This WAV file contains no audio.');
    }

    const totalFrames = Math.floor(dataSize / format.blockAlign);
    const totalDataBytes = totalFrames * format.blockAlign;
    const durationMs = Math.round((totalFrames / format.sampleRate) * 1000);
    const readBuf = Buffer.allocUnsafe(READ_BUFFER_BYTES);
    const outBuf = Buffer.allocUnsafe(SPEECH_CHUNK_BYTES);
    let outUsed = 0;
    let totalPcmBytes = 0;
    let filePos = dataOffset;
    const dataEnd = dataOffset + totalDataBytes;
    let leftover = 0;

    const flushOut = async () => {
      if (outUsed === 0) return;
      const chunk = Buffer.from(outBuf.subarray(0, outUsed));
      totalPcmBytes += chunk.length;
      outUsed = 0;
      const decodedMs = Math.round((totalPcmBytes / 2 / SPEECH_SAMPLE_RATE) * 1000);
      await onChunk(chunk, { decodedMs: Math.min(durationMs, decodedMs), durationMs });
    };

    const isPassthrough =
      format.encoding === 'pcm'
      && format.bitsPerSample === 16
      && format.channels === 1
      && format.blockAlign === 2
      && format.sampleRate === SPEECH_SAMPLE_RATE;

    if (isPassthrough) {
      while (filePos < dataEnd) {
        signal?.throwIfAborted();
        const want = Math.min(SPEECH_CHUNK_BYTES - outUsed, dataEnd - filePos);
        const alignedWant = want - (want % 2);
        if (alignedWant <= 0) break;
        const n = await readExact(handle, outBuf.subarray(outUsed, outUsed + alignedWant), alignedWant, filePos, signal);
        if (n === 0) break;
        const usable = n - (n % 2);
        outUsed += usable;
        filePos += usable;
        if (outUsed === SPEECH_CHUNK_BYTES) await flushOut();
      }
      await flushOut();
      return { durationMs, sampleRate: format.sampleRate, channels: format.channels, totalPcmBytes };
    }

    const step = format.sampleRate / SPEECH_SAMPLE_RATE;
    let srcPos = 0;
    let frameIndex = 0;
    let prevSample = 0;

    while (filePos < dataEnd) {
      signal?.throwIfAborted();
      const maxRead = Math.min(READ_BUFFER_BYTES - leftover, dataEnd - filePos);
      const bytesRead = await readExact(handle, readBuf.subarray(leftover, leftover + maxRead), maxRead, filePos, signal);
      if (bytesRead === 0) break;
      filePos += bytesRead;
      const available = leftover + bytesRead;
      const frames = Math.floor(available / format.blockAlign);
      const consumedBytes = frames * format.blockAlign;

      for (let f = 0; f < frames; f++) {
        const frameOffset = f * format.blockAlign;
        let mono = 0;
        for (let ch = 0; ch < format.channels; ch++) {
          mono += readNormalizedSample(
            readBuf,
            frameOffset + ch * format.bytesPerSample,
            format.encoding,
            format.bitsPerSample,
          );
        }
        mono /= format.channels;

        if (frameIndex === 0) {
          prevSample = mono;
          writeInt16Sample(outBuf, outUsed, mono);
          outUsed += 2;
          srcPos += step;
          if (outUsed === SPEECH_CHUNK_BYTES) await flushOut();
        } else {
          while (srcPos <= frameIndex) {
            const frac = srcPos - (frameIndex - 1);
            const interpolated = prevSample + (mono - prevSample) * frac;
            writeInt16Sample(outBuf, outUsed, interpolated);
            outUsed += 2;
            srcPos += step;
            if (outUsed === SPEECH_CHUNK_BYTES) await flushOut();
          }
          prevSample = mono;
        }
        frameIndex += 1;
      }

      leftover = available - consumedBytes;
      if (leftover > 0) {
        readBuf.copy(readBuf, 0, consumedBytes, available);
      }
    }

    await flushOut();
    return { durationMs, sampleRate: format.sampleRate, channels: format.channels, totalPcmBytes };
  } finally {
    await handle.close();
  }
}
