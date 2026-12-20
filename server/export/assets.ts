/**
 * Server-owned image resolver for Markdown export.
 *
 * Reads project-local images directly from disk through `resolveSafeAsync`
 * (realpath-confined to the registered project root), validates magic bytes and
 * pixel/byte budgets, preserves original PNG/JPEG/GIF/WebP bytes without lossy
 * or bloating PNG re-encoding, parses JPEG EXIF orientation, and degrades
 * remote/missing/unsupported images into structured warnings instead of
 * aborting the whole document export.
 */
import path from 'node:path';

import { attachmentImageContentType } from '../../shared/file-formats.ts';
import {
  MAX_EXPORT_WARNINGS,
  type DocumentExportWarning,
  type DocumentExportWarningKind,
  type ExportFormat,
} from '../../shared/protocols/electron/document-export.ts';
import { readFileBytesBoundedAsync } from '../active-file-operations.ts';
import { resolveSafeAsync } from '../file-paths.ts';
import { exactRegisteredFolderRootAsync, runWithFolderRoot } from '../folder.ts';

import type { ExportDocument } from './markdown-ir.ts';

const MAX_EXPORT_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_EXPORT_TOTAL_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_EXPORT_IMAGES = 64;
const MAX_EXPORT_IMAGE_PIXELS = 20_000_000;

type ExportImageKind = 'png' | 'jpg' | 'gif' | 'webp';

export interface ResolvedExportImage {
  readonly kind: ExportImageKind;
  readonly mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  readonly data: Buffer;
  /** Display width after accounting for JPEG EXIF orientation. */
  readonly width: number;
  /** Display height after accounting for JPEG EXIF orientation. */
  readonly height: number;
  /** Raw EXIF orientation tag (1-8) when present on JPEG. */
  readonly orientation: number;
}

export interface ExportAssetsResult {
  readonly images: Map<string, ResolvedExportImage>;
  readonly warnings: DocumentExportWarning[];
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function clampTarget(raw: string): string {
  const trimmed = raw.trim() || '(empty image reference)';
  return trimmed.length > 512 ? `${trimmed.slice(0, 509)}...` : trimmed;
}

function isRemoteOrExternalUrl(raw: string): boolean {
  return /^[a-z][a-z\d+.-]*:/iu.test(raw) || raw.startsWith('//');
}

/** Resolve a Markdown relative image reference against `sourcePath` inside the project. */
function resolveRelativeProjectAssetPath(rawUrl: string, sourcePath: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || isRemoteOrExternalUrl(trimmed)) return null;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return null;

  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const queryIdx = beforeHash.indexOf('?');
  const pathPart = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
  if (!pathPart) return null;

  const normalizedSource = sourcePath.replace(/\\/gu, '/');
  const resolved = normalizedSource.split('/').slice(0, -1);

  for (const encodedSegment of pathPart.split('/')) {
    if (!encodedSegment) return null;
    if (encodedSegment === '.') continue;
    if (encodedSegment === '..') {
      if (resolved.length === 0) return null;
      resolved.pop();
      continue;
    }
    let segment: string;
    try {
      segment = decodeURIComponent(encodedSegment);
    } catch {
      return null;
    }
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      /[\\/]/u.test(segment) ||
      /[\u0000-\u001f\u007f]/u.test(segment)
    ) {
      return null;
    }
    resolved.push(segment);
  }
  return resolved.length > 0 ? resolved.join('/') : null;
}

/** Parse EXIF Orientation tag (0x0112) from a JPEG APP1 segment if present. */
function parseExifOrientation(segment: Buffer): number {
  if (segment.length < 14) return 1;
  if (segment.subarray(0, 6).toString('ascii') !== 'Exif\0\0') return 1;
  const tiff = segment.subarray(6);
  const little = tiff.subarray(0, 2).toString('ascii') === 'II';
  const big = tiff.subarray(0, 2).toString('ascii') === 'MM';
  if (!little && !big) return 1;

  const readU16 = (off: number) => (little ? tiff.readUInt16LE(off) : tiff.readUInt16BE(off));
  const readU32 = (off: number) => (little ? tiff.readUInt32LE(off) : tiff.readUInt32BE(off));
  if (tiff.length < 8 || readU16(2) !== 42) return 1;

  const ifdOffset = readU32(4);
  if (ifdOffset < 8 || ifdOffset + 2 > tiff.length) return 1;
  const entries = readU16(ifdOffset);
  for (let i = 0; i < entries; i += 1) {
    const entryOffset = ifdOffset + 2 + i * 12;
    if (entryOffset + 12 > tiff.length) break;
    if (readU16(entryOffset) === 0x0112) {
      const value = readU16(entryOffset + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

function parseJpegInfo(data: Buffer): { width: number; height: number; orientation: number } | null {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) return null;
  let offset = 2;
  let orientation = 1;
  const sofMarkers = new Set([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
  ]);

  while (offset < data.length) {
    if (data[offset++] !== 0xff) return null;
    while (offset < data.length && data[offset] === 0xff) offset += 1;
    if (offset >= data.length) return null;
    const marker = data[offset++];

    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > data.length) return null;

    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) return null;

    if (marker === 0xe1 && length >= 10) {
      orientation = parseExifOrientation(data.subarray(offset + 2, offset + length));
    }

    if (sofMarkers.has(marker) && length >= 8) {
      const rawHeight = data.readUInt16BE(offset + 3);
      const rawWidth = data.readUInt16BE(offset + 5);
      if (!rawWidth || !rawHeight) return null;
      const swapped = orientation >= 5 && orientation <= 8;
      return {
        width: swapped ? rawHeight : rawWidth,
        height: swapped ? rawWidth : rawHeight,
        orientation,
      };
    }

    offset += length;
  }
  return null;
}

function parsePngInfo(data: Buffer): { width: number; height: number } | null {
  if (data.length < 24 || !data.subarray(0, 8).equals(PNG_SIG)) return null;
  if (data.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseGifInfo(data: Buffer): { width: number; height: number } | null {
  if (data.length < 10) return null;
  const sig = data.subarray(0, 6).toString('ascii');
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  const width = data.readUInt16LE(6);
  const height = data.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseWebpInfo(data: Buffer): { width: number; height: number } | null {
  if (data.length < 30) return null;
  if (data.subarray(0, 4).toString('ascii') !== 'RIFF') return null;
  if (data.subarray(8, 12).toString('ascii') !== 'WEBP') return null;
  const chunk = data.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8X' && data.length >= 30) {
    const width = 1 + (data[24]! | (data[25]! << 8) | (data[26]! << 16));
    const height = 1 + (data[27]! | (data[28]! << 8) | (data[29]! << 16));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8 ' && data.length >= 30 && data[23] === 0x9d && data[24] === 0x01 && data[25] === 0x2a) {
    const width = data.readUInt16LE(26) & 0x3fff;
    const height = data.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
    const bits = data.readUInt32LE(21);
    const width = 1 + (bits & 0x3fff);
    const height = 1 + ((bits >>> 14) & 0x3fff);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/** Detect and validate image magic bytes + pixel dimensions without decoding the full bitmap. */
function inspectExportImageBytes(data: Buffer): ResolvedExportImage | 'unsupported' | 'invalid' | 'too-large' {
  if (data.length > MAX_EXPORT_IMAGE_BYTES) return 'too-large';

  let kind: ExportImageKind | null = null;
  let mime: ResolvedExportImage['mime'] | null = null;
  let width = 0;
  let height = 0;
  let orientation = 1;

  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_SIG)) {
    const info = parsePngInfo(data);
    if (!info) return 'invalid';
    kind = 'png';
    mime = 'image/png';
    width = info.width;
    height = info.height;
  } else if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    const info = parseJpegInfo(data);
    if (!info) return 'invalid';
    kind = 'jpg';
    mime = 'image/jpeg';
    width = info.width;
    height = info.height;
    orientation = info.orientation;
  } else if (data.length >= 6 && (data.subarray(0, 6).toString('ascii') === 'GIF87a' || data.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    const info = parseGifInfo(data);
    if (!info) return 'invalid';
    kind = 'gif';
    mime = 'image/gif';
    width = info.width;
    height = info.height;
  } else if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') {
    const info = parseWebpInfo(data);
    if (!info) return 'invalid';
    kind = 'webp';
    mime = 'image/webp';
    width = info.width;
    height = info.height;
  } else {
    return 'unsupported';
  }

  if (width * height > MAX_EXPORT_IMAGE_PIXELS) return 'too-large';
  return { kind, mime, data, width, height, orientation };
}

export async function resolveExportAssets(
  doc: ExportDocument,
  options: {
    format: ExportFormat;
    folderPath?: string | undefined;
    sourcePath: string;
  },
): Promise<ExportAssetsResult> {
  const images = new Map<string, ResolvedExportImage>();
  const warnings: DocumentExportWarning[] = [];

  const warn = (kind: DocumentExportWarningKind, target: string) => {
    if (warnings.length < MAX_EXPORT_WARNINGS) {
      warnings.push({ kind, target: clampTarget(target) });
    }
  };

  if (doc.imageUrls.length === 0) return { images, warnings };

  let folderRoot: string | null = null;
  if (options.folderPath) {
    folderRoot = await exactRegisteredFolderRootAsync(options.folderPath);
  }

  let totalBytes = 0;
  let embeddedCount = 0;

  const resolveOne = async (rawUrl: string) => {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      warn('image-missing-skipped', rawUrl);
      return;
    }

    if (isRemoteOrExternalUrl(trimmed)) {
      warn('image-remote-skipped', trimmed);
      return;
    }

    if (!folderRoot) {
      // Standalone external Markdown grants cover that single file, never neighbours.
      warn('image-missing-skipped', trimmed);
      return;
    }

    const rel = resolveRelativeProjectAssetPath(trimmed, options.sourcePath);
    if (!rel) {
      warn('image-unsupported-skipped', trimmed);
      return;
    }

    // Consult shared format registry first (`attachmentImageContentType` covers png/jpg/jpeg/webp/gif/avif).
    const declaredMime = attachmentImageContentType(rel);
    if (!declaredMime || declaredMime === 'image/avif') {
      warn('image-unsupported-skipped', trimmed);
      return;
    }

    if (options.format === 'docx' && declaredMime === 'image/webp') {
      // OOXML `docx` supports png/jpg/gif/bmp natively; WebP works natively in PDF.
      warn('image-unsupported-skipped', trimmed);
      return;
    }

    if (embeddedCount >= MAX_EXPORT_IMAGES) {
      warn('image-too-large-skipped', trimmed);
      return;
    }

    let abs: string;
    try {
      abs = await resolveSafeAsync(rel, 'existing', 'file');
    } catch {
      warn('image-missing-skipped', trimmed);
      return;
    }

    let bytes: Buffer;
    try {
      bytes = await readFileBytesBoundedAsync(abs, MAX_EXPORT_IMAGE_BYTES);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === 'FILE_TOO_LARGE') {
        warn('image-too-large-skipped', trimmed);
      } else {
        warn('image-missing-skipped', trimmed);
      }
      return;
    }

    if (totalBytes + bytes.length > MAX_EXPORT_TOTAL_IMAGE_BYTES) {
      warn('image-too-large-skipped', trimmed);
      return;
    }

    const inspected = inspectExportImageBytes(bytes);
    if (inspected === 'too-large') {
      warn('image-too-large-skipped', trimmed);
      return;
    }
    if (inspected === 'invalid') {
      warn('image-invalid-skipped', trimmed);
      return;
    }
    if (inspected === 'unsupported') {
      warn('image-unsupported-skipped', trimmed);
      return;
    }
    if (options.format === 'docx' && inspected.kind === 'webp') {
      warn('image-unsupported-skipped', trimmed);
      return;
    }

    // Confirm extension-level vs content sanity (never embed a non-image masquerading as PNG).
    const ext = path.extname(rel).toLowerCase();
    if (!ext) {
      warn('image-unsupported-skipped', trimmed);
      return;
    }

    totalBytes += bytes.length;
    embeddedCount += 1;
    images.set(rawUrl, inspected);
  };

  if (folderRoot) {
    await runWithFolderRoot(folderRoot, async () => {
      for (const url of doc.imageUrls) {
        await resolveOne(url);
      }
    });
  } else {
    for (const url of doc.imageUrls) {
      await resolveOne(url);
    }
  }

  return { images, warnings };
}
