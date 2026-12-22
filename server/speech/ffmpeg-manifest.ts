/**
 * Pinned, immutable FFmpeg audio-decoder component assets hosted on
 * `assets.stashbase.ai`. Built from official FFmpeg source with LGPL-2.1
 * audio-decode-only flags by `.github/workflows/ffmpeg-component.yml`.
 */

export interface FfmpegAsset {
  readonly url: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly binaryName: 'ffmpeg' | 'ffmpeg.exe';
}

type FfmpegTarget = 'darwin-arm64' | 'darwin-x64' | 'linux-x64' | 'win32-x64';

const FFMPEG_COMPONENT_VERSION = '7.1.1';

const base = `https://assets.stashbase.ai/speech/ffmpeg/${FFMPEG_COMPONENT_VERSION}`;

export const FFMPEG_ASSETS: Readonly<Record<FfmpegTarget, FfmpegAsset>> = {
  'darwin-arm64': {
    url: `${base}/stashbase-ffmpeg-${FFMPEG_COMPONENT_VERSION}-darwin-arm64.tar.gz`,
    sizeBytes: 0,
    sha256: '',
    binaryName: 'ffmpeg',
  },
  'darwin-x64': {
    url: `${base}/stashbase-ffmpeg-${FFMPEG_COMPONENT_VERSION}-darwin-x64.tar.gz`,
    sizeBytes: 0,
    sha256: '',
    binaryName: 'ffmpeg',
  },
  'linux-x64': {
    url: `${base}/stashbase-ffmpeg-${FFMPEG_COMPONENT_VERSION}-linux-x64.tar.gz`,
    sizeBytes: 0,
    sha256: '',
    binaryName: 'ffmpeg',
  },
  'win32-x64': {
    url: `${base}/stashbase-ffmpeg-${FFMPEG_COMPONENT_VERSION}-win32-x64.tar.gz`,
    sizeBytes: 0,
    sha256: '',
    binaryName: 'ffmpeg.exe',
  },
};

function ffmpegTargetFor(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): FfmpegTarget | null {
  const key = `${platform}-${arch}`;
  return key in FFMPEG_ASSETS ? (key as FfmpegTarget) : null;
}

export function ffmpegAssetForPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): FfmpegAsset | null {
  const target = ffmpegTargetFor(platform, arch);
  if (!target) return null;
  const asset = FFMPEG_ASSETS[target];
  return asset.sizeBytes > 0 && /^[a-f0-9]{64}$/u.test(asset.sha256) ? asset : null;
}
