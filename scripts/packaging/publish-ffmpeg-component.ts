/**
 * Publishes built per-platform FFmpeg audio-decoder archives and a consolidated
 * `manifest.json` to Cloudflare R2 (`assets.stashbase.ai/speech/ffmpeg/<version>/`).
 *
 * Usage:
 *   node --import tsx scripts/packaging/publish-ffmpeg-component.ts <artifacts-dir>
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

interface FfmpegBuildMeta {
  schema: 1;
  version: string;
  platform: 'darwin' | 'linux' | 'win32';
  arch: 'arm64' | 'x64';
  asset: string;
  binaryName: 'ffmpeg' | 'ffmpeg.exe';
  sha256: string;
  sizeBytes: number;
}

const REQUIRED_TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'] as const;

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function collectFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...collectFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function sha256Buffer(body: Buffer): string {
  return crypto.createHash('sha256').update(body).digest('hex');
}

async function uploadBuffer(
  client: S3Client,
  bucket: string,
  key: string,
  body: Buffer,
  contentType: string,
  cacheControl: string,
): Promise<void> {
  const md5Hex = crypto.createHash('md5').update(body).digest('hex');
  const md5Base64 = Buffer.from(md5Hex, 'hex').toString('base64');
  const result = await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
      CacheControl: cacheControl,
      ContentMD5: md5Base64,
    }),
  );
  if (result.ETag && result.ETag !== `"${md5Hex}"`) {
    throw new Error(`R2 upload checksum mismatch for ${key}`);
  }
}

async function main(): Promise<void> {
  const artifactsDir = process.argv[2];
  if (!artifactsDir) {
    throw new Error('Usage: publish-ffmpeg-component.ts <artifacts-dir>');
  }
  const account = required('CLOUDFLARE_ACCOUNT_ID');
  const bucket = process.env.R2_ASSETS_BUCKET?.trim() || 'stashbase-assets';
  const cdnBase = (process.env.STASHBASE_ASSETS_CDN_BASE?.trim() || 'https://assets.stashbase.ai').replace(/\/+$/u, '');

  const files = collectFiles(path.resolve(artifactsDir));
  const metaFiles = files.filter((file) => /stashbase-ffmpeg-.*\.json$/u.test(path.basename(file)));
  if (metaFiles.length === 0) {
    throw new Error(`No stashbase-ffmpeg metadata JSON files found under ${artifactsDir}`);
  }

  const byTarget = new Map<string, { meta: FfmpegBuildMeta; archivePath: string }>();
  let version: string | undefined;

  for (const metaPath of metaFiles) {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as FfmpegBuildMeta;
    const target = `${meta.platform}-${meta.arch}`;
    if (version && version !== meta.version) {
      throw new Error(`Mismatched FFmpeg versions: ${version} vs ${meta.version}`);
    }
    version = meta.version;
    const archivePath = path.join(path.dirname(metaPath), meta.asset);
    if (!fs.existsSync(archivePath)) {
      throw new Error(`Missing archive ${archivePath} referenced by ${metaPath}`);
    }
    const body = fs.readFileSync(archivePath);
    if (body.byteLength !== meta.sizeBytes) {
      throw new Error(`Size mismatch for ${meta.asset}: expected ${meta.sizeBytes}, got ${body.byteLength}`);
    }
    const actualSha = sha256Buffer(body);
    if (actualSha !== meta.sha256) {
      throw new Error(`SHA-256 mismatch for ${meta.asset}: expected ${meta.sha256}, got ${actualSha}`);
    }
    byTarget.set(target, { meta, archivePath });
  }

  for (const target of REQUIRED_TARGETS) {
    if (!byTarget.has(target)) {
      throw new Error(`Missing required FFmpeg target: ${target}`);
    }
  }

  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${account}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: required('R2_ACCESS_KEY_ID'),
      secretAccessKey: required('R2_SECRET_ACCESS_KEY'),
    },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    maxAttempts: 4,
  });

  const prefix = `speech/ffmpeg/${version}`;
  const manifestAssets: Record<string, {
    url: string;
    sizeBytes: number;
    sha256: string;
    binaryName: 'ffmpeg' | 'ffmpeg.exe';
  }> = {};

  for (const target of REQUIRED_TARGETS) {
    const { meta, archivePath } = byTarget.get(target)!;
    const key = `${prefix}/${meta.asset}`;
    const body = fs.readFileSync(archivePath);
    await uploadBuffer(
      client,
      bucket,
      key,
      body,
      'application/gzip',
      'public, max-age=31536000, immutable, no-transform',
    );
    const url = `${cdnBase}/${key}`;
    manifestAssets[target] = {
      url,
      sizeBytes: meta.sizeBytes,
      sha256: meta.sha256,
      binaryName: meta.binaryName,
    };
    console.log(`Uploaded ${url} (${meta.sizeBytes} bytes, sha256=${meta.sha256})`);
  }

  const manifest = {
    schema: 1,
    version,
    assets: manifestAssets,
  };
  const manifestKey = `${prefix}/manifest.json`;
  const manifestBody = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await uploadBuffer(
    client,
    bucket,
    manifestKey,
    manifestBody,
    'application/json; charset=utf-8',
    'public, max-age=31536000, immutable, no-transform',
  );
  console.log(`\nPublished ${cdnBase}/${manifestKey}:\n${JSON.stringify(manifest, null, 2)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main().catch((error) => {
    console.error('[publish-ffmpeg-component] Failed:', error);
    process.exitCode = 1;
  });
}
