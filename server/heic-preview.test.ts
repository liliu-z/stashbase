import './__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clearHeicPreviewCache,
  decodeHeicPreviewAsync,
  HeicPreviewError,
  isHeicContainerHeader,
  type HeicCommandRunner,
} from './heic-preview.ts';

const ORIENTED_HEIC_FIXTURE = path.resolve(
  import.meta.dirname,
  '../scripts/fixtures/manual-test/template/drop-files/whiteboard-photo.heic',
);

const VALID_TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=',
  'base64',
);

function rasterDimensions(bytes: Buffer, mime: 'image/jpeg' | 'image/png'): { width: number; height: number } {
  if (mime === 'image/png') {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  for (let offset = 2; offset + 8 < bytes.length; ) {
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    const segmentLength = bytes.readUInt16BE(offset + 2);
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return {
        height: bytes.readUInt16BE(offset + 5),
        width: bytes.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + segmentLength;
  }
  throw new Error('Could not find SOF dimensions in decoded JPEG.');
}

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-heic-test-'));
  return fn(dir).finally(() => {
    clearHeicPreviewCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test('isHeicContainerHeader accepts valid HEIC/HEIF ftyp boxes and rejects other formats', () => {
  const fixtureBytes = fs.readFileSync(ORIENTED_HEIC_FIXTURE);
  assert.equal(isHeicContainerHeader(fixtureBytes), true);

  const mif1Compatible = Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // ftyp
    0x6d, 0x69, 0x66, 0x31, // mif1
    0x00, 0x00, 0x00, 0x00,
    0x68, 0x65, 0x69, 0x63, // heic
    0x6d, 0x69, 0x61, 0x66,
  ]);
  assert.equal(isHeicContainerHeader(mif1Compatible), true);

  const largesizeBox = Buffer.alloc(32);
  largesizeBox.writeUInt32BE(1, 0);
  largesizeBox.write('ftyp', 4, 'ascii');
  largesizeBox.writeBigUInt64BE(32n, 8);
  largesizeBox.write('heix', 16, 'ascii');
  assert.equal(isHeicContainerHeader(largesizeBox), true);

  assert.equal(isHeicContainerHeader(VALID_TINY_PNG), false);
  assert.equal(isHeicContainerHeader(Buffer.from('not an image')), false);
  assert.equal(isHeicContainerHeader(Buffer.alloc(0)), false);

  const mp4 = Buffer.from([
    0x00, 0x00, 0x00, 0x14,
    0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d,
    0x00, 0x00, 0x02, 0x00,
    0x6d, 0x70, 0x34, 0x31,
  ]);
  assert.equal(isHeicContainerHeader(mp4), false);
});

test('real oriented HEIC fixture decodes upright without modifying the original file', async () => {
  await withTempDir(async (dir) => {
    const target = path.join(dir, 'whiteboard-photo.heic');
    const originalBytes = fs.readFileSync(ORIENTED_HEIC_FIXTURE);
    fs.writeFileSync(target, originalBytes);

    try {
      const decoded = await decodeHeicPreviewAsync(target, { version: 'v1' });
      assert.ok(decoded.mime === 'image/jpeg' || decoded.mime === 'image/png');
      const dims = rasterDimensions(decoded.bytes, decoded.mime);
      assert.deepEqual(dims, { width: 32, height: 64 }, 'EXIF/irot orientation must render upright (32x64)');
      assert.deepEqual(fs.readFileSync(target), originalBytes, 'original HEIC must remain untouched');
      assert.deepEqual(fs.readdirSync(dir), ['whiteboard-photo.heic'], 'no temp files left in source dir');
    } catch (error) {
      if (process.platform === 'darwin') throw error;
      assert.ok(error instanceof HeicPreviewError);
      assert.equal(error.code, 'HEIC_CODEC_MISSING');
      assert.equal(error.status, 501);
      assert.deepEqual(fs.readFileSync(target), originalBytes);
    }
  });
});

test('preflight rejects empty, corrupt, and oversized files before spawning a decoder', async () => {
  await withTempDir(async (dir) => {
    let spawned = 0;
    const runCommand: HeicCommandRunner = async () => {
      spawned += 1;
      return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false };
    };

    const empty = path.join(dir, 'empty.heic');
    fs.writeFileSync(empty, Buffer.alloc(0));
    await assert.rejects(
      () => decodeHeicPreviewAsync(empty, { runCommand, bypassCache: true }),
      (err: unknown) => err instanceof HeicPreviewError && err.code === 'HEIC_CORRUPT' && err.status === 422,
    );

    const bogus = path.join(dir, 'bogus.heic');
    fs.writeFileSync(bogus, 'plain text pretending to be heic');
    await assert.rejects(
      () => decodeHeicPreviewAsync(bogus, { runCommand, bypassCache: true }),
      (err: unknown) => err instanceof HeicPreviewError && err.code === 'HEIC_CORRUPT' && err.status === 422,
    );

    const oversized = path.join(dir, 'large.heic');
    fs.writeFileSync(oversized, fs.readFileSync(ORIENTED_HEIC_FIXTURE));
    await assert.rejects(
      () => decodeHeicPreviewAsync(oversized, { runCommand, maxSourceBytes: 128, bypassCache: true }),
      (err: unknown) => err instanceof HeicPreviewError && err.code === 'HEIC_TOO_LARGE' && err.status === 413,
    );

    assert.equal(spawned, 0, 'preflight failures must not spawn OS decoders');
  });
});

test('classifies missing codec, corrupt payload, oversized dimensions, timeout, and Windows env safety', async () => {
  await withTempDir(async (dir) => {
    const sample = path.join(dir, "it's $(calc).heic");
    fs.writeFileSync(sample, fs.readFileSync(ORIENTED_HEIC_FIXTURE));

    // Windows missing codec + PowerShell non-blocking flags, proxy stripping, and env-only path passing
    const previousHttpProxy = process.env.HTTP_PROXY;
    const previousHttpsProxy = process.env.HTTPS_PROXY;
    process.env.HTTP_PROXY = 'http://127.0.0.1:1';
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
    try {
      await assert.rejects(
        () => decodeHeicPreviewAsync(sample, {
          platform: 'win32',
          bypassCache: true,
          runCommand: async (command, args, opts) => {
            assert.match(command, /powershell\.exe$/iu);
            const inputFormatIndex = args.indexOf('-InputFormat');
            assert.ok(inputFormatIndex >= 0 && args[inputFormatIndex + 1] === 'None', 'PowerShell must pass -InputFormat None to avoid GUI stdin hangs');
            assert.ok(args.includes('-MTA'), 'PowerShell must pass -MTA to avoid COM STA deadlocks on WinRT awaits');
            assert.equal(opts.env.HTTP_PROXY, undefined, 'local OS decoder must not inherit HTTP_PROXY');
            assert.equal(opts.env.HTTPS_PROXY, undefined, 'local OS decoder must not inherit HTTPS_PROXY');
            assert.equal(opts.env.STASHBASE_HEIC_IN, sample);
            assert.equal(args.join(' ').includes('$(calc)'), false, 'paths must never be interpolated into PowerShell');
            return { exitCode: 4, signal: null, stdout: 'ERR:CODEC_MISSING\n', stderr: '', timedOut: false };
          },
        }),
        (err: unknown) => err instanceof HeicPreviewError && err.code === 'HEIC_CODEC_MISSING' && err.status === 501,
      );
    } finally {
      if (previousHttpProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = previousHttpProxy;
      if (previousHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = previousHttpsProxy;
    }

    // Linux missing binary (ENOENT)
    await assert.rejects(
      () => decodeHeicPreviewAsync(sample, {
        platform: 'linux',
        bypassCache: true,
        runCommand: async () => ({
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: 'spawn heif-convert ENOENT',
          timedOut: false,
          spawnErrorCode: 'ENOENT',
        }),
      }),
      (err: unknown) => err instanceof HeicPreviewError && err.code === 'HEIC_CODEC_MISSING' && err.status === 501,
    );

    // Oversized image dimensions reported by decoder
    await assert.rejects(
      () => decodeHeicPreviewAsync(sample, {
        platform: 'darwin',
        bypassCache: true,
        runCommand: async () => ({
          exitCode: 2,
          signal: null,
          stdout: '',
          stderr: 'ERR:TOO_LARGE\n',
          timedOut: false,
        }),
      }),
      (err: unknown) => err instanceof HeicPreviewError && err.code === 'HEIC_TOO_LARGE' && err.status === 413,
    );

    // Corrupt payload reported by decoder
    await assert.rejects(
      () => decodeHeicPreviewAsync(sample, {
        platform: 'darwin',
        bypassCache: true,
        runCommand: async () => ({
          exitCode: 2,
          signal: null,
          stdout: '',
          stderr: 'ERR:CORRUPT\n',
          timedOut: false,
        }),
      }),
      (err: unknown) => err instanceof HeicPreviewError && err.code === 'HEIC_CORRUPT' && err.status === 422,
    );

    // Timeout
    await assert.rejects(
      () => decodeHeicPreviewAsync(sample, {
        platform: 'darwin',
        bypassCache: true,
        runCommand: async () => ({
          exitCode: null,
          signal: 'SIGKILL',
          stdout: '',
          stderr: '',
          timedOut: true,
        }),
      }),
      (err: unknown) => err instanceof HeicPreviewError && err.code === 'HEIC_DECODE_TIMEOUT' && err.status === 504,
    );
  });
});

test('caches decoded preview by version and deduplicates concurrent decodes', async () => {
  await withTempDir(async (dir) => {
    const sample = path.join(dir, 'photo.heic');
    fs.writeFileSync(sample, fs.readFileSync(ORIENTED_HEIC_FIXTURE));
    let calls = 0;

    const runCommand: HeicCommandRunner = async (_cmd, _args, opts) => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      fs.writeFileSync(opts.env.STASHBASE_HEIC_OUT!, VALID_TINY_PNG);
      return { exitCode: 0, signal: null, stdout: 'OK:image/png\n', stderr: '', timedOut: false };
    };

    const [first, second] = await Promise.all([
      decodeHeicPreviewAsync(sample, { version: 'v1', platform: 'darwin', runCommand }),
      decodeHeicPreviewAsync(sample, { version: 'v1', platform: 'darwin', runCommand }),
    ]);
    assert.equal(calls, 1, 'concurrent decodes for the same version share one worker');
    assert.deepEqual(first.bytes, VALID_TINY_PNG);
    assert.deepEqual(second.bytes, VALID_TINY_PNG);

    const cached = await decodeHeicPreviewAsync(sample, { version: 'v1', platform: 'darwin', runCommand });
    assert.equal(calls, 1, 'subsequent read for unchanged version hits LRU cache');
    assert.deepEqual(cached.bytes, VALID_TINY_PNG);

    await decodeHeicPreviewAsync(sample, { version: 'v2', platform: 'darwin', runCommand });
    assert.equal(calls, 2, 'new file version triggers fresh decode');
  });
});
