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
    sizeBytes: 970_345,
    sha256: '518217d4dbafd9171c153f660aa8eb068f463bdc0b775b0e4f522130ec88f555',
    binaryName: 'ffmpeg',
  },
  'darwin-x64': {
    url: `${base}/stashbase-ffmpeg-${FFMPEG_COMPONENT_VERSION}-darwin-x64.tar.gz`,
    sizeBytes: 1_009_228,
    sha256: 'db720512a2868b368d4bdbfdac12c93567b4a75d53f94ac49d6d6f942f42063d',
    binaryName: 'ffmpeg',
  },
  'linux-x64': {
    url: `${base}/stashbase-ffmpeg-${FFMPEG_COMPONENT_VERSION}-linux-x64.tar.gz`,
    sizeBytes: 969_269,
    sha256: '90f854141eaf42891e4a56c60a8c0d4aa4e90105817795a209de2df2cce00223',
    binaryName: 'ffmpeg',
  },
  'win32-x64': {
    url: `${base}/stashbase-ffmpeg-${FFMPEG_COMPONENT_VERSION}-win32-x64.tar.gz`,
    sizeBytes: 963_548,
    sha256: 'adb08f753847ef1d6646356b2f84740723acb48afb67fddb7102e90a1d080e77',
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
