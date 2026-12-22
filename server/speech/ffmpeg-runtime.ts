/**
 * Lazy, SHA-256-verified installation of StashBase's audio-decode-only LGPL-2.1
 * FFmpeg component. Never downloads on app startup or for `.wav` files; installs
 * into a short AppData directory (`<appData>/ext/ff/<12-char-sha256>/`) on the
 * first explicit transcription of a compressed audio or video recording.
 */
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as tar from 'tar';
import { ffmpegAssetForPlatform, type FfmpegAsset } from './ffmpeg-manifest.ts';

const IDLE_TIMEOUT_MS = 30_000;
const RESERVE_DISK_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 32;
const MAX_EXPANDED_BYTES = 128 * 1024 * 1024;

export interface FfmpegDownloadProgress {
  readonly stage: 'downloading-decoder' | 'verifying-decoder';
  readonly downloadedBytes: number;
  readonly totalBytes: number;
}

export interface FfmpegRuntimeOptions {
  root: string;
  asset?: FfmpegAsset | null;
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
}

interface InstalledReceipt {
  schema: 1;
  sha256: string;
  binaryName: 'ffmpeg' | 'ffmpeg.exe';
}

export function ffmpegInstallDirName(sha256: string): string {
  return sha256.slice(0, 12);
}

async function sha256File(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(filePath, { signal })) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

/** Safely unpacks a SHA-256-verified `stashbase-ffmpeg` archive with strict
 *  entry, path-traversal, symlink, and byte-size checks. */
export async function unpackFfmpegArchive(archivePath: string, destination: string): Promise<void> {
  let bytes = 0;
  let entries = 0;
  let invalid: Error | undefined;
  await tar.x({
    file: archivePath,
    cwd: destination,
    strict: true,
    preservePaths: false,
    strip: 1,
    filter: (name, entry) => {
      if (invalid || !('type' in entry)) return false;
      try {
        const normalized = name.replace(/\/+$/u, '');
        const parts = normalized.split('/');
        if (
          parts[0] !== 'stashbase-ffmpeg'
          || parts.some((part) => !part || part === '.' || part === '..')
          || /[\\:\x00]/u.test(name)
        ) {
          throw new Error('Invalid FFmpeg archive entry path.');
        }
        if (parts.length === 2 && parts[1] === 'installed.json') {
          throw new Error('FFmpeg archive must not contain installed.json.');
        }
        if (entry.type !== 'File' && entry.type !== 'Directory') {
          throw new Error(`Unsupported FFmpeg archive entry type: ${entry.type}`);
        }
        if (++entries > MAX_ARCHIVE_ENTRIES || (bytes += entry.size) > MAX_EXPANDED_BYTES) {
          throw new Error('FFmpeg archive exceeds size or entry limits.');
        }
        return true;
      } catch (error) {
        invalid = error instanceof Error ? error : new Error(String(error));
        return false;
      }
    },
  });
  if (invalid) throw invalid;
}

export function createFfmpegRuntime(options: FfmpegRuntimeOptions) {
  const asset = options.asset === undefined ? ffmpegAssetForPlatform() : options.asset;
  const request = options.fetch ?? fetch;
  const platform = options.platform ?? process.platform;
  let closed = false;
  let active: {
    promise: Promise<string>;
    controller: AbortController;
    waiters: number;
    listeners: Set<(progress: FfmpegDownloadProgress) => void>;
    lastProgress?: FfmpegDownloadProgress;
  } | undefined;

  async function installedBinaryPath(): Promise<string | null> {
    if (!asset) return null;
    const installDir = path.join(options.root, ffmpegInstallDirName(asset.sha256));
    const receiptPath = path.join(installDir, 'installed.json');
    const binaryPath = path.join(installDir, asset.binaryName);
    try {
      const raw = await fs.readFile(receiptPath, 'utf8');
      const receipt = JSON.parse(raw) as Partial<InstalledReceipt>;
      if (
        receipt.schema !== 1
        || receipt.sha256 !== asset.sha256
        || receipt.binaryName !== asset.binaryName
      ) {
        return null;
      }
      const stat = await fs.lstat(binaryPath);
      return stat.isFile() ? binaryPath : null;
    } catch {
      return null;
    }
  }

  async function downloadAndInstall(
    target: FfmpegAsset,
    signal: AbortSignal,
    emit: (progress: FfmpegDownloadProgress) => void,
  ): Promise<string> {
    signal.throwIfAborted();
    await fs.mkdir(options.root, { recursive: true, mode: 0o700 });

    const space = await fs.statfs(options.root).catch(() => null);
    if (space && space.bavail * space.bsize < target.sizeBytes * 4 + RESERVE_DISK_BYTES) {
      throw new Error('Not enough free disk space to install the local audio decoder.');
    }

    const token = crypto.randomBytes(6).toString('hex');
    const archivePath = path.join(options.root, `.download-${token}.tar.gz`);
    const stageDir = path.join(options.root, `.stage-${token}`);
    const installDir = path.join(options.root, ffmpegInstallDirName(target.sha256));
    const finalBinary = path.join(installDir, target.binaryName);

    const idleController = new AbortController();
    const combined = AbortSignal.any([signal, idleController.signal]);
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => idleController.abort(new Error('Audio decoder download stalled. Check your connection and retry.')),
        IDLE_TIMEOUT_MS,
      );
      idleTimer.unref();
    };

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let fileHandle: Awaited<ReturnType<typeof fs.open>> | undefined;

    try {
      armIdle();
      const response = await request(target.url, {
        signal: combined,
        redirect: 'error',
        headers: { 'Accept-Encoding': 'identity' },
      }).catch((cause: unknown) => {
        if (signal.aborted) throw signal.reason ?? cause;
        if (idleController.signal.aborted) throw idleController.signal.reason ?? cause;
        throw new Error('Could not download the local audio decoder. Check your connection and retry.', { cause });
      });

      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Audio decoder download failed (HTTP ${response.status}). Check your connection and retry.`);
      }
      const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
      if (encoding && encoding !== 'identity') {
        await response.body.cancel().catch(() => {});
        throw new Error('Audio decoder download returned unexpected content encoding.');
      }
      const lengthHeader = response.headers.get('content-length');
      if (lengthHeader !== null && Number(lengthHeader) !== target.sizeBytes) {
        await response.body.cancel().catch(() => {});
        throw new Error('Audio decoder download size did not match expected manifest.');
      }

      fileHandle = await fs.open(archivePath, 'w', 0o600);
      reader = response.body.getReader();
      let downloadedBytes = 0;
      emit({ stage: 'downloading-decoder', downloadedBytes: 0, totalBytes: target.sizeBytes });

      for (;;) {
        const { done, value } = await reader.read();
        combined.throwIfAborted();
        if (done) break;
        armIdle();
        if (downloadedBytes + value.byteLength > target.sizeBytes) {
          throw new Error('Audio decoder download exceeded expected size.');
        }
        let written = 0;
        while (written < value.byteLength) {
          const result = await fileHandle.write(value, written, value.byteLength - written);
          if (result.bytesWritten <= 0) {
            throw new Error('Could not write the audio decoder download to disk.');
          }
          written += result.bytesWritten;
        }
        downloadedBytes += value.byteLength;
        emit({ stage: 'downloading-decoder', downloadedBytes, totalBytes: target.sizeBytes });
      }
      if (downloadedBytes !== target.sizeBytes) {
        throw new Error('Audio decoder download was interrupted. Retry transcription.');
      }
      await fileHandle.sync();
      await fileHandle.close();
      fileHandle = undefined;
      clearTimeout(idleTimer);

      emit({ stage: 'verifying-decoder', downloadedBytes: target.sizeBytes, totalBytes: target.sizeBytes });
      const actualSha = await sha256File(archivePath, signal);
      if (actualSha !== target.sha256) {
        throw new Error('Downloaded audio decoder failed SHA-256 verification.');
      }

      await fs.mkdir(stageDir, { recursive: true, mode: 0o700 });
      await unpackFfmpegArchive(archivePath, stageDir);

      const stagedBinary = path.join(stageDir, target.binaryName);
      const binStat = await fs.lstat(stagedBinary).catch(() => null);
      if (!binStat?.isFile()) {
        throw new Error('Audio decoder archive did not contain the expected binary.');
      }
      if (platform !== 'win32') {
        await fs.chmod(stagedBinary, 0o755);
      }

      const receipt: InstalledReceipt = {
        schema: 1,
        sha256: target.sha256,
        binaryName: target.binaryName,
      };
      await fs.writeFile(path.join(stageDir, 'installed.json'), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');

      try {
        await fs.rename(stageDir, installDir);
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM') {
          const existing = await installedBinaryPath();
          if (existing) return existing;
          await fs.rm(installDir, { recursive: true, force: true });
          await fs.rename(stageDir, installDir);
        } else {
          throw err;
        }
      }

      return finalBinary;
    } finally {
      clearTimeout(idleTimer);
      idleController.abort();
      await reader?.cancel().catch(() => {});
      await fileHandle?.close().catch(() => {});
      await fs.rm(archivePath, { force: true }).catch(() => {});
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function ensureInstalled(
    signal?: AbortSignal,
    onProgress?: (progress: FfmpegDownloadProgress) => void,
  ): Promise<string> {
    if (closed) throw new Error('Audio decoder runtime has been closed.');
    signal?.throwIfAborted();
    if (!asset) {
      throw new Error('Local audio decoding is unavailable on this operating system or processor.');
    }

    const existing = await installedBinaryPath();
    if (existing) return existing;

    if (!active) {
      const controller = new AbortController();
      const listeners = new Set<(progress: FfmpegDownloadProgress) => void>();
      const state = {
        promise: Promise.resolve(''),
        controller,
        waiters: 0,
        listeners,
        lastProgress: undefined as FfmpegDownloadProgress | undefined,
      };
      const emit = (progress: FfmpegDownloadProgress) => {
        state.lastProgress = progress;
        for (const listener of listeners) listener(progress);
      };
      state.promise = downloadAndInstall(asset, controller.signal, emit).finally(() => {
        if (active === state) active = undefined;
      });
      active = state;
    }

    const current = active;
    current.waiters += 1;
    if (onProgress) {
      current.listeners.add(onProgress);
      if (current.lastProgress) onProgress(current.lastProgress);
    }

    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (onProgress) current.listeners.delete(onProgress);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        current.waiters -= 1;
        const reason = signal?.reason ?? new Error('Audio decoder installation cancelled.');
        if (current.waiters <= 0) {
          current.controller.abort(reason);
          void current.promise.catch(() => {}).finally(() => {
            reject(reason);
          });
          return;
        }
        reject(reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      current.promise.then(
        (binaryPath) => {
          if (settled) return;
          settled = true;
          cleanup();
          current.waiters -= 1;
          resolve(binaryPath);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          current.waiters -= 1;
          reject(error);
        },
      );
    });
  }

  async function close(): Promise<void> {
    closed = true;
    const current = active;
    if (current) {
      current.controller.abort(new Error('Audio decoder runtime closed.'));
      await current.promise.catch(() => {});
    }
  }

  return {
    available: () => asset !== null,
    installedBinaryPath,
    ensureInstalled,
    close,
  };
}
