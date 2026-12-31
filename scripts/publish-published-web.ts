/**
 * Packs the built `dist/published-web/` static bundle into an immutable
 * versioned `.tar.gz` archive + `.json` metadata descriptor and publishes
 * both to Cloudflare R2 (`assets.stashbase.ai/published-web/`).
 *
 * Usage:
 *   node --import tsx scripts/publish-published-web.ts [--dry-run] [--version <ver>] [--bundle-dir <dir>]
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export interface ViewerBuildManifest {
  assetPrefix: string;
  builtAt: string;
  entryHtml: string;
  version: string;
}

export interface PublishedWebReleaseMetadata {
  schema: 1;
  version: string;
  asset: string;
  url: string;
  sha256: string;
  sizeBytes: number;
  assetPrefix: string;
  entryHtml: string;
  commit: string;
  builtAt: string;
}

const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u;
const REQUIRED_BUNDLE_ENTRIES = [
  'index.html',
  'viewer-manifest.json',
  '__viewer/assets',
  '__viewer/pdfjs-assets',
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export function resolveShortCommit(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.GITHUB_SHA?.trim();
  if (fromEnv && /^[0-9a-f]{7,40}$/iu.test(fromEnv)) {
    return fromEnv.slice(0, 8).toLowerCase();
  }
  try {
    const out = execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[0-9a-f]{7,12}$/iu.test(out)) return out.toLowerCase();
  } catch {
    // Fall through to dev marker when git metadata is unavailable.
  }
  return 'local';
}

export function resolvePublishedWebVersion(options: {
  manifestVersion: string;
  explicitVersion?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  shortCommit?: string | undefined;
}): string {
  const env = options.env ?? process.env;
  const rawExplicit = options.explicitVersion?.trim() || env.PUBLISHED_WEB_VERSION?.trim();
  let version: string;
  if (rawExplicit) {
    version = rawExplicit.replace(/^v/iu, '');
  } else if (env.GITHUB_REF_TYPE === 'tag' && env.GITHUB_REF_NAME?.trim()) {
    version = env.GITHUB_REF_NAME.trim().replace(/^v/iu, '');
  } else {
    const shortCommit = options.shortCommit ?? resolveShortCommit(env);
    version = `${options.manifestVersion.trim()}-${shortCommit}`;
  }
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(`Invalid published-web version: "${version}"`);
  }
  return version;
}

export function readAndValidateBundle(bundleDir: string): ViewerBuildManifest {
  const resolved = path.resolve(bundleDir);
  for (const rel of REQUIRED_BUNDLE_ENTRIES) {
    const full = path.join(resolved, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing required published-web output: ${rel} (in ${resolved})`);
    }
  }
  const manifest = JSON.parse(
    fs.readFileSync(path.join(resolved, 'viewer-manifest.json'), 'utf8'),
  ) as Partial<ViewerBuildManifest>;
  if (
    typeof manifest.version !== 'string' ||
    typeof manifest.assetPrefix !== 'string' ||
    typeof manifest.entryHtml !== 'string' ||
    typeof manifest.builtAt !== 'string'
  ) {
    throw new Error('Invalid dist/published-web/viewer-manifest.json');
  }
  return manifest as ViewerBuildManifest;
}

export function packPublishedWebArchive(options: {
  bundleDir: string;
  version: string;
  cdnBaseUrl: string;
  commit: string;
  outDir: string;
}): {
  archivePath: string;
  metadata: PublishedWebReleaseMetadata;
} {
  const manifest = readAndValidateBundle(options.bundleDir);
  const asset = `v${options.version}.tar.gz`;
  const archivePath = path.join(options.outDir, asset);

  execFileSync(
    'tar',
    ['-czf', archivePath, '-C', path.resolve(options.bundleDir), 'index.html', 'viewer-manifest.json', '__viewer'],
    {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
      stdio: 'inherit',
    },
  );

  const archiveBytes = fs.readFileSync(archivePath);
  const sha256 = crypto.createHash('sha256').update(archiveBytes).digest('hex');
  const cdnBase = options.cdnBaseUrl.replace(/\/+$/u, '');
  const metadata: PublishedWebReleaseMetadata = {
    schema: 1,
    version: options.version,
    asset,
    url: `${cdnBase}/published-web/${asset}`,
    sha256,
    sizeBytes: archiveBytes.byteLength,
    assetPrefix: manifest.assetPrefix,
    entryHtml: manifest.entryHtml,
    commit: options.commit,
    builtAt: manifest.builtAt,
  };
  return { archivePath, metadata };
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

function parseArgs(argv: readonly string[]): {
  dryRun: boolean;
  version?: string;
  bundleDir: string;
} {
  let dryRun = false;
  let version: string | undefined;
  let bundleDir = path.resolve('dist/published-web');
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--version') {
      const value = argv[i + 1];
      if (!value) throw new Error('--version requires a value');
      version = value;
      i += 1;
    } else if (arg === '--bundle-dir') {
      const value = argv[i + 1];
      if (!value) throw new Error('--bundle-dir requires a value');
      bundleDir = path.resolve(value);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    dryRun,
    bundleDir,
    ...(version ? { version } : {}),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const manifest = readAndValidateBundle(args.bundleDir);
  const commit = process.env.GITHUB_SHA?.trim() || resolveShortCommit();
  const shortCommit = commit.slice(0, 8).toLowerCase();
  const version = resolvePublishedWebVersion({
    manifestVersion: manifest.version,
    explicitVersion: args.version,
    shortCommit,
  });
  const cdnBaseUrl =
    process.env.STASHBASE_ASSETS_CDN_BASE?.trim() || 'https://assets.stashbase.ai';
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-published-web-'));

  try {
    const { archivePath, metadata } = packPublishedWebArchive({
      bundleDir: args.bundleDir,
      version,
      cdnBaseUrl,
      commit,
      outDir,
    });

    if (args.dryRun) {
      console.log(JSON.stringify(metadata, null, 2));
      return;
    }

    const account = requiredEnv('CLOUDFLARE_ACCOUNT_ID');
    const bucket = process.env.R2_ASSETS_BUCKET?.trim() || 'stashbase-assets';
    const client = new S3Client({
      region: 'auto',
      endpoint: `https://${account}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: requiredEnv('R2_ACCESS_KEY_ID'),
        secretAccessKey: requiredEnv('R2_SECRET_ACCESS_KEY'),
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      maxAttempts: 4,
    });

    const archiveKey = `published-web/${metadata.asset}`;
    const metaKey = `published-web/v${metadata.version}.json`;
    const immutable = 'public, max-age=31536000, immutable';

    await uploadBuffer(
      client,
      bucket,
      archiveKey,
      fs.readFileSync(archivePath),
      'application/gzip',
      immutable,
    );
    await uploadBuffer(
      client,
      bucket,
      metaKey,
      Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`, 'utf8'),
      'application/json; charset=utf-8',
      immutable,
    );

    console.log(`Uploaded ${archiveKey} (${metadata.sizeBytes} bytes, sha256=${metadata.sha256})`);
    console.log(`Uploaded ${metaKey}`);
    console.log(JSON.stringify(metadata, null, 2));
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main();
}
