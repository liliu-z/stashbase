/**
 * Packs validated `modules/` and publishes immutable module archives, hashed
 * covers, and the final `gallery.json` index to Cloudflare R2 (`assets.stashbase.ai`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { packModules } from './pack.ts';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function contentTypeFor(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.tar.gz')) return 'application/gzip';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

async function uploadFile(
  client: S3Client,
  bucket: string,
  key: string,
  filePath: string,
  cacheControl: string,
): Promise<void> {
  const body = fs.readFileSync(filePath);
  const md5Hex = crypto.createHash('md5').update(body).digest('hex');
  const md5Base64 = Buffer.from(md5Hex, 'hex').toString('base64');
  const result = await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentTypeFor(filePath),
      CacheControl: cacheControl,
      ContentMD5: md5Base64,
    }),
  );
  if (result.ETag && result.ETag !== `"${md5Hex}"`) {
    throw new Error(`R2 upload checksum mismatch for ${key}`);
  }
}

async function main(): Promise<void> {
  const account = required('CLOUDFLARE_ACCOUNT_ID');
  const bucket = process.env.R2_ASSETS_BUCKET?.trim() || 'stashbase-assets';
  const cdnBaseUrl = process.env.STASHBASE_MODULES_CDN_BASE?.trim() || 'https://assets.stashbase.ai';
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-modules-publish-'));

  try {
    const packed = await packModules({
      modulesRoot: path.resolve('modules'),
      outDir,
      cdnBaseUrl,
    });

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

    // Upload immutable content-hashed assets before updating `modules.json`.
    for (const folder of ['modules', 'covers'] as const) {
      const dir = path.join(outDir, folder);
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir).sort()) {
        const key = `${folder}/${file}`;
        await uploadFile(
          client,
          bucket,
          key,
          path.join(dir, file),
          'public, max-age=31536000, immutable',
        );
        console.log(`Uploaded ${key}`);
      }
    }

    await uploadFile(
      client,
      bucket,
      'modules.json',
      path.join(outDir, 'modules.json'),
      'public, max-age=60',
    );
    console.log(`Published modules.json (${packed.modules.length} module(s))`);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main();
}
