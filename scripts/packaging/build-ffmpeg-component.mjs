/**
 * Builds a minimal, LGPL-2.1 audio-decode-only FFmpeg binary for StashBase's
 * on-demand compressed media transcription, signs/notarizes on macOS, and packs
 * an immutable `.tar.gz` archive + JSON metadata into `release.nosync/`.
 *
 * Usage:
 *   node scripts/packaging/build-ffmpeg-component.mjs [--skip-sign] [--out-dir <dir>]
 */
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as tar from 'tar';
import { signExtractorComponent } from './sign-extractor.mjs';

const FFMPEG_VERSION = '7.1.1';
const FFMPEG_SOURCE_URL = `https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz`;
const FFMPEG_SOURCE_SHA256 = '733984395e0dbbe5c046abda2dc49a5544e7e0e1e2366bba849222ae9e3a03b1';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const FFMPEG_CONFIGURE_FLAGS = [
  '--disable-everything',
  '--disable-gpl',
  '--disable-nonfree',
  '--disable-autodetect',
  '--disable-doc',
  '--disable-ffplay',
  '--disable-ffprobe',
  '--disable-network',
  '--disable-devices',
  '--disable-avdevice',
  '--disable-swscale',
  '--disable-postproc',
  '--disable-debug',
  '--disable-x86asm',
  '--enable-ffmpeg',
  '--enable-small',
  '--enable-protocol=file',
  '--enable-protocol=pipe',
  '--enable-demuxer=wav,mp3,mov,ogg,flac,aac,aiff,matroska,avi',
  '--enable-parser=aac,flac,mpegaudio,opus,vorbis',
  '--enable-decoder=mp3,mp3float,aac,aac_fixed,alac,flac,opus,vorbis,pcm_s8,pcm_u8,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_f32be,pcm_f64le,pcm_f64be,pcm_alaw,pcm_mulaw,adpcm_ms,adpcm_ima_wav',
  '--enable-muxer=pcm_s16le',
  '--enable-encoder=pcm_s16le',
  '--enable-filter=abuffer,abuffersink,aformat,anull,aresample',
];

function parseArgs(argv) {
  let skipSign = false;
  let outDir = path.join(REPO_ROOT, 'release.nosync');
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-sign') skipSign = true;
    else if (arg === '--out-dir' && argv[i + 1]) {
      outDir = path.resolve(argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { skipSign, outDir };
}

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: options.capture ? 'utf8' : undefined,
    cwd: options.cwd,
    env: options.env ?? process.env,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.capture ? `\n${String(result.stderr ?? '').trim()}` : '';
    throw new Error(`${cmd} ${args.join(' ')} exited with status ${result.status}${detail}`);
  }
  return result;
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function downloadSourceTarball(destination) {
  const response = await fetch(FFMPEG_SOURCE_URL, {
    redirect: 'follow',
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download ${FFMPEG_SOURCE_URL}: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  await fs.writeFile(destination, bytes);
  const actual = await sha256File(destination);
  if (actual !== FFMPEG_SOURCE_SHA256) {
    throw new Error(`FFmpeg source SHA-256 mismatch: expected ${FFMPEG_SOURCE_SHA256}, got ${actual}`);
  }
}

function platformConfigureFlags(platform) {
  if (platform === 'darwin') {
    return [
      '--extra-cflags=-mmacosx-version-min=12.0',
      '--extra-ldflags=-mmacosx-version-min=12.0',
    ];
  }
  if (platform === 'linux') {
    return ['--extra-ldflags=-static-libgcc'];
  }
  if (platform === 'win32') {
    return ['--extra-ldflags=-static'];
  }
  throw new Error(`Unsupported platform: ${platform}`);
}

function toPosixShellPath(filePath) {
  if (process.platform !== 'win32') return filePath;
  const normalized = filePath.replaceAll('\\', '/');
  return normalized.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
}

function resolveShellExecutable() {
  if (process.platform !== 'win32') return '/bin/sh';
  return process.env.MSYS2_BASH || 'bash';
}

function runShellCommand(command, cwd) {
  const shell = resolveShellExecutable();
  const args = process.platform === 'win32' ? ['-lc', command] : ['-ec', command];
  const env = process.platform === 'win32'
    ? { ...process.env, MSYSTEM: 'MINGW64', CHERE_INVOKING: '1' }
    : process.env;
  run(shell, args, { cwd, env });
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function verifyBuiltBinary(binaryPath) {
  const versionOut = run(binaryPath, ['-version'], { capture: true }).stdout;
  if (/--enable-gpl|--enable-nonfree/u.test(versionOut)) {
    throw new Error(`Built FFmpeg binary unexpectedly enabled GPL/nonfree:\n${versionOut}`);
  }
  const licenseOut = run(binaryPath, ['-L'], { capture: true }).stdout;
  if (!/Lesser General Public License/iu.test(licenseOut)) {
    throw new Error(`Built FFmpeg binary does not advertise LGPL:\n${licenseOut}`);
  }

  // Decode the bundled JFK WAV fixture through the exact runtime flags StashBase uses.
  const fixture = path.join(REPO_ROOT, 'scripts', 'fixtures', 'speech', 'jfk.wav');
  const decode = spawnSync(
    binaryPath,
    [
      '-nostdin', '-hide_banner', '-loglevel', 'info',
      '-i', fixture,
      '-vn', '-sn', '-dn',
      '-ac', '1', '-ar', '16000',
      '-f', 's16le', '-acodec', 'pcm_s16le',
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 },
  );
  if (decode.error) throw decode.error;
  if (decode.status !== 0) {
    throw new Error(`Smoke decode failed (exit ${decode.status}): ${decode.stderr.toString('utf8')}`);
  }
  if (decode.stdout.length < 32_000 || decode.stdout.length % 2 !== 0) {
    throw new Error(`Unexpected PCM16 output length from smoke decode: ${decode.stdout.length}`);
  }
  if (!/Duration:\s*\d{2}:\d{2}:\d{2}/u.test(decode.stderr.toString('utf8'))) {
    throw new Error(`Expected Duration line in FFmpeg stderr:\n${decode.stderr.toString('utf8')}`);
  }

  if (process.platform === 'darwin') {
    const otool = run('otool', ['-L', binaryPath], { capture: true }).stdout;
    for (const line of otool.split('\n').slice(1)) {
      const lib = line.trim().split(' ')[0];
      if (!lib) continue;
      if (!lib.startsWith('/usr/lib/') && !lib.startsWith('/System/Library/')) {
        throw new Error(`macOS FFmpeg binary links non-system library: ${lib}`);
      }
    }
  } else if (process.platform === 'linux') {
    const ldd = run('ldd', [binaryPath], { capture: true }).stdout;
    for (const line of ldd.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.includes('linux-vdso') || trimmed.includes('ld-linux')) continue;
      if (!/(libc\.so|libm\.so|libpthread\.so|libdl\.so|librt\.so|libatomic\.so)/u.test(trimmed)) {
        throw new Error(`Linux FFmpeg binary links unexpected shared library: ${trimmed}`);
      }
    }
  }
}

function noticeText() {
  return [
    `StashBase Audio Decoder Component (FFmpeg ${FFMPEG_VERSION})`,
    '',
    'This component is an audio-decode-only build of FFmpeg licensed under the',
    'GNU Lesser General Public License version 2.1 (LGPL-2.1).',
    '',
    `Upstream source archive: ${FFMPEG_SOURCE_URL}`,
    `Upstream source SHA-256: ${FFMPEG_SOURCE_SHA256}`,
    '',
    'Configure flags:',
    `  ${FFMPEG_CONFIGURE_FLAGS.join(' ')}`,
    '',
    'See LICENSE.LGPLv2.1 in this directory for the full license text.',
    '',
  ].join('\n');
}

async function main() {
  const { skipSign, outDir } = parseArgs(process.argv.slice(2));
  const platform = process.platform;
  const arch = process.arch;
  const binaryName = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const assetName = `stashbase-ffmpeg-${FFMPEG_VERSION}-${platform}-${arch}.tar.gz`;
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-ffmpeg-build-'));

  try {
    const tarball = path.join(tempRoot, `ffmpeg-${FFMPEG_VERSION}.tar.xz`);
    console.log(`[ffmpeg-component] Downloading ${FFMPEG_SOURCE_URL}...`);
    await downloadSourceTarball(tarball);

    const extractDir = path.join(tempRoot, 'src');
    await fs.mkdir(extractDir, { recursive: true });
    if (platform === 'win32') {
      runShellCommand(
        `tar -xJf ${shellQuote(toPosixShellPath(tarball))} -C ${shellQuote(toPosixShellPath(extractDir))}`,
        tempRoot,
      );
    } else {
      run('tar', ['-xJf', tarball, '-C', extractDir]);
    }

    const sourceDir = path.join(extractDir, `ffmpeg-${FFMPEG_VERSION}`);
    const configureArgs = [...FFMPEG_CONFIGURE_FLAGS, ...platformConfigureFlags(platform)];
    const jobs = Math.max(1, os.cpus().length);

    console.log(`[ffmpeg-component] Configuring FFmpeg ${FFMPEG_VERSION} for ${platform}-${arch}...`);
    runShellCommand(
      `./configure ${configureArgs.map(shellQuote).join(' ')} && make -j${jobs} ${shellQuote(binaryName)}`,
      sourceDir,
    );

    const builtBinary = path.join(sourceDir, binaryName);
    const stageParent = path.join(tempRoot, 'stage');
    const stageDir = path.join(stageParent, 'stashbase-ffmpeg');
    await fs.mkdir(stageDir, { recursive: true });

    const stagedBinary = path.join(stageDir, binaryName);
    await fs.copyFile(builtBinary, stagedBinary);
    if (platform !== 'win32') {
      await fs.chmod(stagedBinary, 0o755);
    }
    await fs.copyFile(path.join(sourceDir, 'COPYING.LGPLv2.1'), path.join(stageDir, 'LICENSE.LGPLv2.1'));
    await fs.writeFile(path.join(stageDir, 'NOTICE.txt'), noticeText(), 'utf8');

    console.log('[ffmpeg-component] Verifying built binary...');
    verifyBuiltBinary(stagedBinary);

    if (platform === 'darwin' && !skipSign) {
      console.log('[ffmpeg-component] Signing and notarizing macOS binary...');
      await signExtractorComponent(stageDir);
    }

    await fs.mkdir(outDir, { recursive: true });
    const archivePath = path.join(outDir, assetName);
    await tar.c(
      {
        gzip: { level: 9 },
        file: archivePath,
        cwd: stageParent,
        portable: true,
      },
      ['stashbase-ffmpeg'],
    );

    const stat = await fs.stat(archivePath);
    const sha256 = await sha256File(archivePath);
    const metadata = {
      schema: 1,
      version: FFMPEG_VERSION,
      platform,
      arch,
      asset: assetName,
      binaryName,
      sha256,
      sizeBytes: stat.size,
    };
    const metaPath = path.join(outDir, `${assetName.replace(/\.tar\.gz$/u, '')}.json`);
    await fs.writeFile(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');

    console.log(`[ffmpeg-component] Built ${archivePath} (${stat.size} bytes, sha256=${sha256})`);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error) => {
    console.error('[ffmpeg-component] Failed:', error);
    process.exitCode = 1;
  });
}
