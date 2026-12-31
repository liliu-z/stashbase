/** Pure-browser Store-mode ZIP builder for downloading published snapshots without Worker buffering. */
import type { PublishedManifestFile } from '@/features/documents/public';

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let bit = 0; bit < 8; bit += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = (CRC_TABLE[(crc ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function buildBrowserZip(entries: ReadonlyArray<{ path: string; bytes: Uint8Array }>): Blob {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.path.replace(/^\/+/u, ''));
    const data = entry.bytes;
    const checksum = crc32(data);
    const size = data.byteLength;

    const localHeader = new Uint8Array(30);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8
    lv.setUint16(8, 0, true); // Store
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    localParts.push(localHeader, nameBytes, data);

    const centralHeader = new Uint8Array(46);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    centralParts.push(centralHeader, nameBytes);

    offset += localHeader.byteLength + nameBytes.byteLength + size;
  }

  const centralDir = concatBytes(centralParts);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralDir.byteLength, true);
  ev.setUint32(16, offset, true);

  return new Blob([concatBytes([...localParts, centralDir, eocd])], { type: 'application/zip' });
}

function encodeSegments(filePath: string): string {
  return filePath.split('/').map(encodeURIComponent).join('/');
}

/** Downloads all files sequentially (respecting API reader concurrency caps) and triggers a ZIP save. */
export async function downloadPublishedZipInBrowser(
  normalizedBase: string,
  title: string,
  files: readonly PublishedManifestFile[],
  options?: {
    readBytes?: ((filePath: string, signal?: AbortSignal) => Promise<Uint8Array>) | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<void> {
  const signal = options?.signal;
  const entries: Array<{ path: string; bytes: Uint8Array }> = [];
  for (const file of files) {
    signal?.throwIfAborted();
    let bytes: Uint8Array;
    if (options?.readBytes) {
      bytes = await options.readBytes(file.path, signal);
    } else {
      const response = await fetch(
        `${normalizedBase}/__raw/${encodeSegments(file.path)}`,
        signal ? { signal } : undefined,
      );
      if (!response.ok) {
        throw new Error(`File unavailable: ${file.path} (${response.status})`);
      }
      bytes = new Uint8Array(await response.arrayBuffer());
    }
    if (bytes.byteLength !== file.size) {
      throw new Error(`Incomplete file: ${file.path}`);
    }
    entries.push({ path: file.path, bytes });
  }
  const blob = buildBrowserZip(entries);
  const objectUrl = URL.createObjectURL(blob);
  const filename =
    title
      .replace(/[^\p{L}\p{N}._-]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 64) || 'project';
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = `${filename}.zip`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
}
