/**
 * Bounded on-demand HEIC decoding for Documents image previews.
 *
 * Original `.heic` files are never modified and never enter background
 * preparation or OCR. Decoding delegates to the host OS's native image codec
 * (macOS ImageIO, Windows WIC/WinRT, or Linux `heif-convert` when installed)
 * with strict file-size, header, dimension, concurrency, and timeout bounds.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import { logger } from './log.ts';
import { rasterImageType } from './raster-image.ts';

const log = logger('heic-preview');

const MAX_HEIC_SOURCE_BYTES = RUNTIME_BUDGETS.heic.maxSourceBytes;
const MAX_HEIC_DIMENSION = 16_384;
const MAX_HEIC_PIXELS = 50_000_000;
const MAX_HEIC_PREVIEW_DIMENSION = 4_096;
const MAX_HEIC_PREVIEW_OUTPUT_BYTES = RUNTIME_BUDGETS.heic.maxPreviewOutputBytes;
const HEIC_DECODE_TIMEOUT_MS = RUNTIME_BUDGETS.heic.decodeTimeoutMs;

const MAX_CONCURRENT_DECODES = RUNTIME_BUDGETS.heic.maxConcurrentDecodes;
const CACHE_MAX_ENTRIES = RUNTIME_BUDGETS.heic.cacheMaxEntries;
const CACHE_MAX_BYTES = RUNTIME_BUDGETS.heic.cacheMaxBytes;
const HEADER_PROBE_BYTES = 512;
const MAX_CAPTURE_BYTES = 64 * 1024;

const HEIC_CONTAINER_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
]);

export type HeicPreviewErrorCode =
  | 'HEIC_CODEC_MISSING'
  | 'HEIC_CORRUPT'
  | 'HEIC_TOO_LARGE'
  | 'HEIC_DECODE_TIMEOUT'
  | 'HEIC_DECODE_FAILED';

export interface HeicPreviewResult {
  readonly bytes: Buffer;
  readonly mime: 'image/jpeg' | 'image/png';
}

export class HeicPreviewError extends Error {
  readonly code: HeicPreviewErrorCode;
  readonly status: number;

  constructor(code: HeicPreviewErrorCode, status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'HeicPreviewError';
    this.code = code;
    this.status = status;
  }
}

interface HeicCommandResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnErrorCode?: string;
}

export type HeicCommandRunner = (
  command: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    timeoutMs: number;
  },
) => Promise<HeicCommandResult>;

export interface DecodeHeicOptions {
  readonly version?: string;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
  readonly runCommand?: HeicCommandRunner;
  readonly maxSourceBytes?: number;
  readonly maxDimension?: number;
  readonly maxPixels?: number;
  readonly maxPreviewDimension?: number;
  readonly timeoutMs?: number;
  readonly bypassCache?: boolean;
}

/** Validate an ISO BMFF `ftyp` header carrying a recognized HEIC/HEIF brand. */
export function isHeicContainerHeader(bytes: Buffer): boolean {
  if (bytes.length < 16 || bytes.toString('ascii', 4, 8) !== 'ftyp') return false;
  const initialSize = bytes.readUInt32BE(0);
  const brandOffset = initialSize === 1 ? 16 : 8;
  if (bytes.length < brandOffset + 8) return false;
  let boxSize: number;
  if (initialSize === 1) {
    const bigSize = bytes.readBigUInt64BE(8);
    if (bigSize > BigInt(Number.MAX_SAFE_INTEGER)) return false;
    boxSize = Number(bigSize);
  } else {
    boxSize = initialSize === 0 ? bytes.length : initialSize;
  }
  if (boxSize < brandOffset + 8) return false;
  const scanEnd = Math.min(boxSize, bytes.length);
  const majorBrand = bytes.toString('ascii', brandOffset, brandOffset + 4);
  if (HEIC_CONTAINER_BRANDS.has(majorBrand)) return true;
  for (let offset = brandOffset + 8; offset + 4 <= scanEnd; offset += 4) {
    if (HEIC_CONTAINER_BRANDS.has(bytes.toString('ascii', offset, offset + 4))) {
      return true;
    }
  }
  return false;
}

// ── Bounded LRU cache & concurrency control ────────────────────────────────

interface CacheEntry {
  readonly result: HeicPreviewResult;
  readonly bytes: number;
}

const previewCache = new Map<string, CacheEntry>();
let cachedBytes = 0;

interface InFlightDecode {
  promise: Promise<HeicPreviewResult>;
  readonly controller: AbortController;
  waiters: number;
}

const inFlight = new Map<string, InFlightDecode>();

let activeDecodes = 0;
const slotQueue: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];

export function clearHeicPreviewCache(): void {
  previewCache.clear();
  cachedBytes = 0;
}

function cacheGet(key: string): HeicPreviewResult | null {
  const entry = previewCache.get(key);
  if (!entry) return null;
  previewCache.delete(key);
  previewCache.set(key, entry);
  return entry.result;
}

function cacheSet(key: string, result: HeicPreviewResult): void {
  if (result.bytes.length > CACHE_MAX_BYTES) return;
  const existing = previewCache.get(key);
  if (existing) {
    previewCache.delete(key);
    cachedBytes -= existing.bytes;
  }
  while (
    previewCache.size >= CACHE_MAX_ENTRIES ||
    (previewCache.size > 0 && cachedBytes + result.bytes.length > CACHE_MAX_BYTES)
  ) {
    const oldestKey = previewCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = previewCache.get(oldestKey);
    previewCache.delete(oldestKey);
    if (oldest) cachedBytes -= oldest.bytes;
  }
  previewCache.set(key, { result, bytes: result.bytes.length });
  cachedBytes += result.bytes.length;
}

async function withDecodeSlot<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (activeDecodes >= MAX_CONCURRENT_DECODES) {
    await new Promise<void>((resolve, reject) => {
      const entry = {
        resolve: () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      const onAbort = () => {
        const index = slotQueue.indexOf(entry);
        if (index >= 0) slotQueue.splice(index, 1);
        reject(signal.reason ?? new Error('HEIC decode cancelled.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      slotQueue.push(entry);
    });
  }
  activeDecodes += 1;
  try {
    return await fn();
  } finally {
    activeDecodes -= 1;
    const next = slotQueue.shift();
    if (next) next.resolve();
  }
}

// ── OS-native scripts & runner ─────────────────────────────────────────────

const MACOS_IMAGEIO_SCRIPT = `
ObjC.import('stdlib');
ObjC.import('ImageIO');
ObjC.import('CoreGraphics');
ObjC.import('Foundation');

function fail(tag) {
  console.log('ERR:' + tag);
  $.exit(2);
}

try {
  const env = $.NSProcessInfo.processInfo.environment;
  const inPath = env.objectForKey('STASHBASE_HEIC_IN');
  const outPath = env.objectForKey('STASHBASE_HEIC_OUT');
  const maxDim = Number(ObjC.unwrap(env.objectForKey('STASHBASE_HEIC_MAX_DIM')) || 16384);
  const maxPixels = Number(ObjC.unwrap(env.objectForKey('STASHBASE_HEIC_MAX_PIXELS')) || 50000000);
  const maxPreviewDim = Number(ObjC.unwrap(env.objectForKey('STASHBASE_HEIC_MAX_PREVIEW_DIM')) || 4096);
  if (!inPath || !outPath) fail('FAILED');

  const url = $.NSURL.fileURLWithPath(inPath);
  const src = $.CGImageSourceCreateWithURL(url, $());
  if (!src || Number($.CGImageSourceGetCount(src)) < 1) fail('CORRUPT');

  const rawProps = $.CGImageSourceCopyPropertiesAtIndex(src, 0, $());
  const props = rawProps ? ObjC.deepUnwrap(ObjC.castRefToObject(rawProps)) : null;
  const pw = Number(props && props.PixelWidth ? props.PixelWidth : 0);
  const ph = Number(props && props.PixelHeight ? props.PixelHeight : 0);
  const hasAlpha = Boolean(props && props.HasAlpha);
  if (pw <= 0 || ph <= 0) fail('CORRUPT');
  if (pw > maxDim || ph > maxDim || pw * ph > maxPixels) fail('TOO_LARGE');

  const targetMax = Math.min(Math.max(pw, ph), maxPreviewDim);
  const opts = $.NSMutableDictionary.dictionary;
  opts.setObjectForKey($(true), $('kCGImageSourceCreateThumbnailFromImageAlways'));
  opts.setObjectForKey($(true), $('kCGImageSourceCreateThumbnailWithTransform'));
  opts.setObjectForKey($(targetMax), $('kCGImageSourceThumbnailMaxPixelSize'));

  const img = $.CGImageSourceCreateThumbnailAtIndex(src, 0, opts);
  if (!img || Number($.CGImageGetWidth(img)) <= 0 || Number($.CGImageGetHeight(img)) <= 0) {
    fail('CORRUPT');
  }

  const outUrl = $.NSURL.fileURLWithPath(outPath);
  const uti = hasAlpha ? 'public.png' : 'public.jpeg';
  const dest = $.CGImageDestinationCreateWithURL(outUrl, $(uti), 1, $());
  if (!dest) fail('FAILED');

  const destOpts = $.NSMutableDictionary.dictionary;
  if (!hasAlpha) {
    destOpts.setObjectForKey($(0.92), $('kCGImageDestinationLossyCompressionQuality'));
  }
  $.CGImageDestinationAddImage(dest, img, destOpts);
  if (!Boolean($.CGImageDestinationFinalize(dest))) fail('FAILED');

  console.log('OK:' + (hasAlpha ? 'image/png' : 'image/jpeg'));
} catch (error) {
  console.log('ERR:CORRUPT');
  $.exit(2);
}
`.trim();

const WINDOWS_WIC_SCRIPT = `
$ErrorActionPreference = 'Stop'
$codecHResults = @(
  -2003292336, # WINCODEC_ERR_COMPONENTNOTFOUND (0x88982F50)
  -2003292320, # WINCODEC_ERR_CODECNOTHUMBNAIL / missing codec (0x88982F60)
  -2003292277, # WINCODEC_ERR_UNSUPPORTEDOPERATION (0x88982F8B)
  -2003292409, # WINCODEC_ERR_COMPONENTINITIALIZEFAILURE (0x88982F07)
  -1072868846, # MF_E_TOPO_CODEC_NOT_FOUND (0xC00D5212)
  -1072875836  # MF_E_UNSUPPORTED_BYTESTREAM_TYPE (0xC00D36C4)
)

function Test-MissingCodec($err) {
  $cur = $err
  while ($null -ne $cur) {
    if ($codecHResults -contains $cur.HResult) { return $true }
    $msg = [string]$cur.Message
    if ($msg -match 'codec|component cannot be found|HEVC|HEIF') { return $true }
    $cur = $cur.InnerException
  }
  return $false
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
  })[0]
  $asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
  })[0]

  function Await-Op($op, $resultType) {
    $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op)).GetAwaiter().GetResult()
  }
  function Await-Act($op) {
    $asTaskAction.Invoke($null, @($op)).GetAwaiter().GetResult()
  }

  [void][Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
  [void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapEncoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapTransform, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  [void][Windows.Graphics.Imaging.ExifOrientationMode, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  [void][Windows.Graphics.Imaging.ColorManagementMode, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  [void][Windows.Graphics.Imaging.PixelDataProvider, Windows.Graphics.Imaging, ContentType=WindowsRuntime]

  $inPath = $env:STASHBASE_HEIC_IN
  $outPath = $env:STASHBASE_HEIC_OUT
  $maxDim = [uint64]$env:STASHBASE_HEIC_MAX_DIM
  $maxPixels = [uint64]$env:STASHBASE_HEIC_MAX_PIXELS
  $maxPreviewDim = [uint64]$env:STASHBASE_HEIC_MAX_PREVIEW_DIM

  $netIn = [System.IO.File]::Open($inPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
  try {
    $inStream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($netIn)
    try {
    $decoder = Await-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($inStream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $unorientedW = [uint64]$decoder.PixelWidth
    $unorientedH = [uint64]$decoder.PixelHeight
    $orientedW = [uint64]$decoder.OrientedPixelWidth
    $orientedH = [uint64]$decoder.OrientedPixelHeight
    if ($orientedW -le 0 -or $orientedH -le 0) {
      Write-Output 'ERR:CORRUPT'
      exit 2
    }
    if ($orientedW -gt $maxDim -or $orientedH -gt $maxDim -or ($orientedW * $orientedH) -gt $maxPixels) {
      Write-Output 'ERR:TOO_LARGE'
      exit 3
    }

    $transform = New-Object Windows.Graphics.Imaging.BitmapTransform
    $swapped = ($unorientedW -ne $orientedW) -and ($unorientedW -eq $orientedH)
    $longest = [Math]::Max($unorientedW, $unorientedH)
    if ($longest -gt $maxPreviewDim) {
      $scale = [double]$maxPreviewDim / [double]$longest
      $scaledW = [uint32][Math]::Max(1, [Math]::Round($unorientedW * $scale))
      $scaledH = [uint32][Math]::Max(1, [Math]::Round($unorientedH * $scale))
      $transform.ScaledWidth = $scaledW
      $transform.ScaledHeight = $scaledH
      if ($swapped) {
        $outW = $scaledH
        $outH = $scaledW
      } else {
        $outW = $scaledW
        $outH = $scaledH
      }
    } else {
      $outW = [uint32]$orientedW
      $outH = [uint32]$orientedH
    }

    $hasAlpha = ($decoder.BitmapAlphaMode -ne [Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore)
    $pixelFormat = [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8
    $alphaMode = if ($hasAlpha) { [Windows.Graphics.Imaging.BitmapAlphaMode]::Straight } else { [Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore }
    $provider = Await-Op ($decoder.GetPixelDataAsync(
      $pixelFormat,
      $alphaMode,
      $transform,
      [Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation,
      [Windows.Graphics.Imaging.ColorManagementMode]::ColorManageToSRgb
    )) ([Windows.Graphics.Imaging.PixelDataProvider])
    $pixels = $provider.DetachPixelData()

    $memStream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    try {
      $encoderId = if ($hasAlpha) { [Windows.Graphics.Imaging.BitmapEncoder]::PngEncoderId } else { [Windows.Graphics.Imaging.BitmapEncoder]::JpegEncoderId }
      $encoder = Await-Op ([Windows.Graphics.Imaging.BitmapEncoder]::CreateAsync($encoderId, $memStream)) ([Windows.Graphics.Imaging.BitmapEncoder])
      $encoder.SetPixelData($pixelFormat, $alphaMode, $outW, $outH, 96.0, 96.0, $pixels)
      Await-Act ($encoder.FlushAsync())
      $memStream.Seek(0)
      $netStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($memStream)
      try {
        $fileStream = [System.IO.File]::Open($outPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        try {
          $netStream.CopyTo($fileStream)
        } finally {
          $fileStream.Dispose()
        }
      } finally {
        $netStream.Dispose()
      }
    } finally {
      $memStream.Dispose()
    }
    if ($hasAlpha) { Write-Output 'OK:image/png' } else { Write-Output 'OK:image/jpeg' }
    exit 0
    } finally {
      $inStream.Dispose()
    }
  } finally {
    $netIn.Dispose()
  }
} catch {
  if (Test-MissingCodec $_.Exception) {
    Write-Output 'ERR:CODEC_MISSING'
    exit 4
  }
  Write-Output 'ERR:CORRUPT'
  exit 2
}
`.trim();

function defaultRunCommand(
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; signal: AbortSignal; timeoutMs: number },
): Promise<HeicCommandResult> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(options.signal.reason ?? new Error('HEIC decode cancelled.'));
      return;
    }
    const child = spawn(command, args, {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const killChild = () => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      killChild();
      if (!settled) {
        settled = true;
        cleanup();
        reject(options.signal.reason ?? new Error('HEIC decode cancelled.'));
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, options.timeoutMs);
    timer.unref();

    options.signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE_BYTES) {
        stdout += chunk.toString('utf8', 0, Math.min(chunk.length, MAX_CAPTURE_BYTES - stdout.length));
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE_BYTES) {
        stderr += chunk.toString('utf8', 0, Math.min(chunk.length, MAX_CAPTURE_BYTES - stderr.length));
      }
    });

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: null,
        signal: null,
        stdout,
        stderr: stderr || error.message,
        timedOut,
        spawnErrorCode: error.code,
      });
    });

    child.once('close', (exitCode, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ exitCode, signal, stdout, stderr, timedOut });
    });
  });
}

function windowsPowerShellPath(): string {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const candidate = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    return fs.statSync(candidate).isFile() ? candidate : 'powershell.exe';
  } catch {
    return 'powershell.exe';
  }
}

function parseErrorMarker(output: string): string | null {
  const lines = output.split(/\r?\n/u).map((line) => line.trim());
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.startsWith('ERR:')) return line.slice('ERR:'.length).trim();
  }
  return null;
}

function throwForMarker(marker: string | null): never {
  if (marker === 'CODEC_MISSING') {
    throw new HeicPreviewError(
      'HEIC_CODEC_MISSING',
      501,
      'This system does not have an HEIC image codec installed. On Windows, install HEIF Image Extensions and HEVC Video Extensions, or open the photo in another app.',
    );
  }
  if (marker === 'TOO_LARGE') {
    throw new HeicPreviewError(
      'HEIC_TOO_LARGE',
      413,
      'This HEIC image exceeds StashBase preview dimension limits.',
    );
  }
  if (marker === 'CORRUPT') {
    throw new HeicPreviewError(
      'HEIC_CORRUPT',
      422,
      'This HEIC image appears to be corrupted or uses an unsupported variant.',
    );
  }
  throw new HeicPreviewError(
    'HEIC_DECODE_FAILED',
    500,
    'This HEIC image could not be decoded for preview.',
  );
}

async function readBoundedOutput(filePath: string): Promise<HeicPreviewResult> {
  const stat = await fs.promises.stat(filePath).catch(() => null);
  if (!stat?.isFile() || stat.size <= 0) {
    throw new HeicPreviewError('HEIC_CORRUPT', 422, 'The HEIC decoder produced no image output.');
  }
  if (stat.size > MAX_HEIC_PREVIEW_OUTPUT_BYTES) {
    throw new HeicPreviewError('HEIC_TOO_LARGE', 413, 'The decoded HEIC preview exceeded memory limits.');
  }
  const bytes = await fs.promises.readFile(filePath);
  const mime = rasterImageType(bytes);
  if (mime !== 'image/jpeg' && mime !== 'image/png') {
    throw new HeicPreviewError('HEIC_DECODE_FAILED', 500, 'The HEIC decoder returned an unexpected image format.');
  }
  return { bytes, mime };
}

async function decodeWithOsCodec(
  absPath: string,
  options: {
    platform: NodeJS.Platform;
    runCommand: HeicCommandRunner;
    signal: AbortSignal;
    maxDimension: number;
    maxPixels: number;
    maxPreviewDimension: number;
    timeoutMs: number;
  },
): Promise<HeicPreviewResult> {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'stashbase-heic-'));
  const outputPath = path.join(tempDir, options.platform === 'linux' ? 'preview.jpg' : 'preview.img');
  try {
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      STASHBASE_HEIC_IN: absPath,
      STASHBASE_HEIC_OUT: outputPath,
      STASHBASE_HEIC_MAX_DIM: String(options.maxDimension),
      STASHBASE_HEIC_MAX_PIXELS: String(options.maxPixels),
      STASHBASE_HEIC_MAX_PREVIEW_DIM: String(options.maxPreviewDimension),
    };
    // Local OS image decoding never uses network proxies; strip proxy vars
    // (case-insensitively on Windows) so a dead loopback proxy cannot stall
    // runtime initialization.
    for (const key of Object.keys(baseEnv)) {
      if (/^(?:HTTP|HTTPS|ALL|NO)_PROXY$/iu.test(key)) {
        delete baseEnv[key];
      }
    }

    let result: HeicCommandResult;
    if (options.platform === 'darwin') {
      result = await options.runCommand(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', MACOS_IMAGEIO_SCRIPT],
        { env: baseEnv, signal: options.signal, timeoutMs: options.timeoutMs },
      );
    } else if (options.platform === 'win32') {
      // -InputFormat None prevents PowerShell 5.1 from blocking on redirected/NUL
      // stdin when spawned from a GUI subsystem app (packaged Electron); -MTA
      // avoids COM STA deadlocks on synchronous WinRT BitmapDecoder awaits.
      result = await options.runCommand(
        windowsPowerShellPath(),
        [
          '-NoProfile',
          '-NonInteractive',
          '-InputFormat',
          'None',
          '-MTA',
          '-WindowStyle',
          'Hidden',
          '-Command',
          WINDOWS_WIC_SCRIPT,
        ],
        { env: baseEnv, signal: options.signal, timeoutMs: options.timeoutMs },
      );
    } else if (options.platform === 'linux') {
      result = await options.runCommand(
        'heif-convert',
        ['-q', '92', absPath, outputPath],
        { env: baseEnv, signal: options.signal, timeoutMs: options.timeoutMs },
      );
    } else {
      throw new HeicPreviewError(
        'HEIC_CODEC_MISSING',
        501,
        'HEIC image preview is not supported on this operating system.',
      );
    }

    if (result.timedOut) {
      log.warn('HEIC OS codec timed out', {
        platform: options.platform,
        timeoutMs: options.timeoutMs,
        stdout: result.stdout.trim().slice(0, 500),
        stderr: result.stderr.trim().slice(0, 500),
      });
      throw new HeicPreviewError(
        'HEIC_DECODE_TIMEOUT',
        504,
        'Decoding this HEIC image timed out.',
      );
    }
    if (result.spawnErrorCode === 'ENOENT') {
      throw new HeicPreviewError(
        'HEIC_CODEC_MISSING',
        501,
        'This system does not have an HEIC image decoder installed.',
      );
    }
    if (result.exitCode !== 0) {
      const combined = `${result.stdout}\n${result.stderr}`;
      const marker = parseErrorMarker(combined);
      if (marker) throwForMarker(marker);
      if (
        options.platform === 'linux' &&
        /no decoding plugin|unsupported|codec|not supported/iu.test(combined)
      ) {
        throwForMarker('CODEC_MISSING');
      }
      throwForMarker('CORRUPT');
    }

    if (options.platform === 'linux' && !fs.existsSync(outputPath)) {
      // Multi-image HEIC files cause `heif-convert` to write `preview-1.jpg`.
      const entries = await fs.promises.readdir(tempDir);
      const firstImage = entries.find((name) => /^preview-\d+\.jpg$/iu.test(name));
      if (firstImage) {
        return await readBoundedOutput(path.join(tempDir, firstImage));
      }
    }
    return await readBoundedOutput(outputPath);
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function preflightHeicFile(
  absPath: string,
  maxSourceBytes: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(absPath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw Object.assign(new Error('source file not found'), { status: 404, code: 'ENOENT' });
    }
    throw error;
  }
  if (!stat.isFile()) {
    throw Object.assign(new Error('source file not found'), { status: 404, code: 'ENOENT' });
  }
  if (stat.size === 0) {
    throw new HeicPreviewError('HEIC_CORRUPT', 422, 'This HEIC image is empty.');
  }
  if (stat.size > maxSourceBytes) {
    throw new HeicPreviewError(
      'HEIC_TOO_LARGE',
      413,
      'This HEIC image exceeds the 32 MB preview size limit.',
    );
  }
  const handle = await fs.promises.open(absPath, 'r');
  try {
    const header = Buffer.alloc(Math.min(HEADER_PROBE_BYTES, stat.size));
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (!isHeicContainerHeader(header.subarray(0, bytesRead))) {
      throw new HeicPreviewError(
        'HEIC_CORRUPT',
        422,
        'This file does not have a valid HEIC image header.',
      );
    }
  } finally {
    await handle.close();
  }
}

/** Decode a local `.heic` file on demand into bounded browser-renderable bytes
 *  without modifying the source file on disk. */
export async function decodeHeicPreviewAsync(
  absPath: string,
  options: DecodeHeicOptions = {},
): Promise<HeicPreviewResult> {
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();

  const maxSourceBytes = options.maxSourceBytes ?? MAX_HEIC_SOURCE_BYTES;
  const maxDimension = options.maxDimension ?? MAX_HEIC_DIMENSION;
  const maxPixels = options.maxPixels ?? MAX_HEIC_PIXELS;
  const maxPreviewDimension = options.maxPreviewDimension ?? MAX_HEIC_PREVIEW_DIMENSION;
  const timeoutMs = options.timeoutMs ?? HEIC_DECODE_TIMEOUT_MS;
  const platform = options.platform ?? process.platform;
  const runCommand = options.runCommand ?? defaultRunCommand;

  const cacheKey = !options.bypassCache && options.version ? `${absPath}\0${options.version}` : null;
  if (cacheKey) {
    const hit = cacheGet(cacheKey);
    if (hit) return hit;
  }

  const runDecode = async (decodeSignal: AbortSignal): Promise<HeicPreviewResult> => {
    await preflightHeicFile(absPath, maxSourceBytes, decodeSignal);
    return await withDecodeSlot(decodeSignal, async () => {
      const decoded = await decodeWithOsCodec(absPath, {
        platform,
        runCommand,
        signal: decodeSignal,
        maxDimension,
        maxPixels,
        maxPreviewDimension,
        timeoutMs,
      });
      if (cacheKey) cacheSet(cacheKey, decoded);
      return decoded;
    });
  };

  if (!cacheKey) {
    return await runDecode(signal);
  }

  let flight = inFlight.get(cacheKey);
  if (!flight) {
    const controller = new AbortController();
    const state: InFlightDecode = {
      promise: Promise.resolve({ bytes: Buffer.alloc(0), mime: 'image/jpeg' }),
      controller,
      waiters: 0,
    };
    state.promise = runDecode(controller.signal).finally(() => {
      if (inFlight.get(cacheKey) === state) inFlight.delete(cacheKey);
    });
    inFlight.set(cacheKey, state);
    flight = state;
  }

  const current = flight;
  current.waiters += 1;
  return await new Promise<HeicPreviewResult>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      current.waiters -= 1;
      const reason = signal.reason ?? new Error('HEIC decode cancelled.');
      if (current.waiters <= 0) {
        current.controller.abort(reason);
      }
      reject(reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    current.promise.then(
      (result) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        current.waiters -= 1;
        resolve(result);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        current.waiters -= 1;
        reject(error);
      },
    );
  });
}
