import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as tar from 'tar';
import {
  createFfmpegRuntime,
  ffmpegInstallDirName,
  unpackFfmpegArchive,
  type FfmpegDownloadProgress,
} from './ffmpeg-runtime.ts';
import type { FfmpegAsset } from './ffmpeg-manifest.ts';

async function buildFakeArchive(
  tempDir: string,
  entries: Record<string, string>,
  wrapper = 'stashbase-ffmpeg',
): Promise<{ archiveBytes: Buffer; sha256: string }> {
  const stage = path.join(tempDir, `stage-${crypto.randomBytes(4).toString('hex')}`);
  const root = path.join(stage, wrapper);
  await fs.mkdir(root, { recursive: true });
  for (const [rel, content] of Object.entries(entries)) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }
  const archivePath = path.join(tempDir, `archive-${crypto.randomBytes(4).toString('hex')}.tar.gz`);
  await tar.c({ gzip: true, file: archivePath, cwd: stage, portable: true }, [wrapper]);
  const archiveBytes = await fs.readFile(archivePath);
  const sha256 = crypto.createHash('sha256').update(archiveBytes).digest('hex');
  return { archiveBytes, sha256 };
}

function streamResponse(bytes: Buffer, chunkSize = 1024, headers: Record<string, string> = {}): Response {
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const next = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
      offset += next.length;
      controller.enqueue(new Uint8Array(next));
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'content-length': String(bytes.length),
      ...headers,
    },
  });
}

test('ffmpegRuntime downloads, verifies SHA-256, unpacks to short path, and reuses cached binary', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-ffmpeg-rt-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));

  const { archiveBytes, sha256 } = await buildFakeArchive(tempDir, {
    ffmpeg: '#!/bin/sh\necho ok\n',
    'LICENSE.LGPLv2.1': 'LGPL 2.1',
    'NOTICE.txt': 'FFmpeg notice',
  });
  const asset: FfmpegAsset = {
    url: 'https://assets.stashbase.ai/speech/ffmpeg/test/ffmpeg.tar.gz',
    sizeBytes: archiveBytes.length,
    sha256,
    binaryName: 'ffmpeg',
  };

  let fetchCount = 0;
  const runtime = createFfmpegRuntime({
    root: path.join(tempDir, 'ext', 'ff'),
    asset,
    platform: 'linux',
    fetch: async () => {
      fetchCount += 1;
      return streamResponse(archiveBytes, 256);
    },
  });
  t.after(() => runtime.close());

  assert.equal(await runtime.installedBinaryPath(), null);

  const progressEvents: FfmpegDownloadProgress[] = [];
  const binaryPath = await runtime.ensureInstalled(undefined, (p) => progressEvents.push(p));

  assert.equal(fetchCount, 1);
  assert.ok(binaryPath.includes(path.join('ext', 'ff', ffmpegInstallDirName(sha256))));
  assert.equal(path.basename(binaryPath), 'ffmpeg');
  assert.ok(progressEvents.some((p) => p.stage === 'downloading-decoder'));
  assert.ok(progressEvents.some((p) => p.stage === 'verifying-decoder'));

  // Subsequent calls hit disk cache without fetching.
  const cachedPath = await runtime.ensureInstalled();
  assert.equal(cachedPath, binaryPath);
  assert.equal(fetchCount, 1);
});

test('ffmpegRuntime rejects corrupted SHA-256 and leaves no installed receipt', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-ffmpeg-badhash-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));

  const { archiveBytes } = await buildFakeArchive(tempDir, { ffmpeg: 'binary' });
  const asset: FfmpegAsset = {
    url: 'https://assets.stashbase.ai/speech/ffmpeg/test/ffmpeg.tar.gz',
    sizeBytes: archiveBytes.length,
    sha256: '0'.repeat(64),
    binaryName: 'ffmpeg',
  };
  const runtime = createFfmpegRuntime({
    root: path.join(tempDir, 'ext', 'ff'),
    asset,
    fetch: async () => streamResponse(archiveBytes),
  });

  await assert.rejects(
    () => runtime.ensureInstalled(),
    /SHA-256 verification/u,
  );
  assert.equal(await runtime.installedBinaryPath(), null);
});

test('ffmpegRuntime cancels cleanly via AbortSignal without leaving partial artifacts', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-ffmpeg-abort-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));

  const controller = new AbortController();
  const asset: FfmpegAsset = {
    url: 'https://assets.stashbase.ai/speech/ffmpeg/test/ffmpeg.tar.gz',
    sizeBytes: 1024,
    sha256: 'a'.repeat(64),
    binaryName: 'ffmpeg',
  };
  const runtime = createFfmpegRuntime({
    root: path.join(tempDir, 'ext', 'ff'),
    asset,
    fetch: async (_url, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(new Uint8Array(64));
          init?.signal?.addEventListener('abort', () => {
            streamController.error(new Error('aborted'));
          });
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-length': '1024' } });
    },
  });

  const promise = runtime.ensureInstalled(controller.signal);
  setTimeout(() => controller.abort(new Error('user cancelled')), 20);
  await assert.rejects(() => promise, /user cancelled|aborted|cancelled/iu);

  const entries = await fs.readdir(path.join(tempDir, 'ext', 'ff'));
  assert.deepEqual(entries, []);
});

test('ffmpegRuntime fails cleanly when platform asset is unsupported', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-ffmpeg-unsup-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));

  const runtime = createFfmpegRuntime({
    root: path.join(tempDir, 'ext', 'ff'),
    asset: null,
  });
  assert.equal(runtime.available(), false);
  await assert.rejects(() => runtime.ensureInstalled(), /unavailable on this operating system/u);
});

test('unpackFfmpegArchive rejects archives with unexpected wrapper or installed.json', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-ffmpeg-unpack-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));

  const badWrapper = await buildFakeArchive(tempDir, { ffmpeg: 'x' }, 'evil-root');
  const badWrapperFile = path.join(tempDir, 'bad-wrapper.tar.gz');
  await fs.writeFile(badWrapperFile, badWrapper.archiveBytes);
  const dest1 = path.join(tempDir, 'dest1');
  await fs.mkdir(dest1, { recursive: true });
  await assert.rejects(() => unpackFfmpegArchive(badWrapperFile, dest1), /Invalid FFmpeg archive entry path/u);

  const withReceipt = await buildFakeArchive(tempDir, { ffmpeg: 'x', 'installed.json': '{}' });
  const withReceiptFile = path.join(tempDir, 'with-receipt.tar.gz');
  await fs.writeFile(withReceiptFile, withReceipt.archiveBytes);
  const dest2 = path.join(tempDir, 'dest2');
  await fs.mkdir(dest2, { recursive: true });
  await assert.rejects(() => unpackFfmpegArchive(withReceiptFile, dest2), /must not contain installed\.json/u);
});
