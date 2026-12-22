// Minimal bounded ZIP reader for OOXML (.pptx / .docx) archives.
// Reads only the central directory from a file descriptor or Buffer without
// loading unrelated media entries into memory, bounding entry counts and
// inflated bytes.
import fs from 'node:fs';
import { inflateRawSync } from 'node:zlib';

const COMPOUND_FILE_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;

export const DEFAULT_MAX_OOXML_FILE_BYTES = 256 * 1024 * 1024;
const MAX_CENTRAL_DIR_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 20_000;

export function normalizeZipEntryName(raw) {
  return String(raw).replace(/\\/g, '/').replace(/^\/+/, '');
}

function readUInt64LEAsSafeNumber(buf, offset, label) {
  const value = buf.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`This ${label} archive exceeds supported size limits.`);
  }
  return Number(value);
}

/**
 * Open an OOXML ZIP archive from a file path or in-memory bytes.
 * Callers must call `close()` in a `finally` block when finished.
 */
export function openOoxmlArchive(source, options = {}) {
  const label = options.label ?? 'archive';
  const formatName = options.formatName ?? 'OOXML';
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_OOXML_FILE_BYTES;
  const tooLargeMessage =
    options.tooLargeMessage ?? `This ${label} is too large to read.`;
  const legacyMessage =
    options.legacyMessage ??
    `This ${label} is password-protected or uses an older format.`;

  let fd = null;
  let buffer = null;
  let size = 0;

  if (typeof source === 'string') {
    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    fd = fs.openSync(source, fs.constants.O_RDONLY | noFollow);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      fs.closeSync(fd);
      throw new Error(`This ${label} is not a regular file.`);
    }
    size = stat.size;
  } else {
    buffer = Buffer.isBuffer(source) ? source : Buffer.from(source);
    size = buffer.length;
  }

  const close = () => {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      fd = null;
    }
  };

  const readRange = (offset, length) => {
    if (offset < 0 || length < 0 || offset + length > size) {
      throw new Error(`This ${label} archive is damaged.`);
    }
    if (buffer !== null) {
      return buffer.subarray(offset, offset + length);
    }
    const out = Buffer.allocUnsafe(length);
    let done = 0;
    while (done < length) {
      const n = fs.readSync(fd, out, done, length - done, offset + done);
      if (n === 0) throw new Error(`This ${label} archive ended unexpectedly.`);
      done += n;
    }
    return out;
  };

  try {
    if (size === 0) {
      throw new Error(`This ${label} file is empty.`);
    }
    if (size > maxFileBytes) {
      throw new Error(tooLargeMessage);
    }
    if (size >= 8 && readRange(0, 8).equals(COMPOUND_FILE_SIGNATURE)) {
      throw new Error(legacyMessage);
    }
    if (size < 22) {
      throw new Error(`This file is not a valid ${formatName} ${label}.`);
    }

    const tailLen = Math.min(size, 22 + 65_535);
    const tailOffset = size - tailLen;
    const tail = readRange(tailOffset, tailLen);

    let eocdPos = tailLen - 22;
    while (eocdPos >= 0 && tail.readUInt32LE(eocdPos) !== EOCD_SIGNATURE) {
      eocdPos -= 1;
    }
    if (eocdPos < 0) {
      throw new Error(`This file is not a valid ${formatName} ${label}.`);
    }
    const commentLen = tail.readUInt16LE(eocdPos + 20);
    if (eocdPos + 22 + commentLen !== tailLen) {
      throw new Error(`This file is not a valid ${formatName} ${label}.`);
    }

    const diskNumber = tail.readUInt16LE(eocdPos + 4);
    const cdStartDisk = tail.readUInt16LE(eocdPos + 6);
    if (diskNumber !== 0 && diskNumber !== 0xffff) {
      throw new Error('Multi-disk archives are not supported.');
    }
    if (cdStartDisk !== 0 && cdStartDisk !== 0xffff) {
      throw new Error('Multi-disk archives are not supported.');
    }

    let entryCount = tail.readUInt16LE(eocdPos + 10);
    let cdSize = tail.readUInt32LE(eocdPos + 12);
    let cdOffset = tail.readUInt32LE(eocdPos + 16);

    const eocdAbs = tailOffset + eocdPos;
    if (
      entryCount === 0xffff ||
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff ||
      diskNumber === 0xffff ||
      cdStartDisk === 0xffff
    ) {
      if (eocdAbs < 20) throw new Error(`This ${label} archive is damaged.`);
      const locator = readRange(eocdAbs - 20, 20);
      if (locator.readUInt32LE(0) !== ZIP64_LOCATOR_SIGNATURE) {
        throw new Error(`This ${label} archive uses an unsupported ZIP64 layout.`);
      }
      const z64Offset = readUInt64LEAsSafeNumber(locator, 8, label);
      if (z64Offset + 56 > eocdAbs - 20) {
        throw new Error(`This ${label} archive is damaged.`);
      }
      const z64 = readRange(z64Offset, 56);
      if (z64.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE) {
        throw new Error(`This ${label} archive is damaged.`);
      }
      entryCount = readUInt64LEAsSafeNumber(z64, 32, label);
      cdSize = readUInt64LEAsSafeNumber(z64, 40, label);
      cdOffset = readUInt64LEAsSafeNumber(z64, 48, label);
    }

    if (entryCount > MAX_ZIP_ENTRIES) {
      throw new Error(`This ${label} is too complex to read.`);
    }
    if (cdSize > MAX_CENTRAL_DIR_BYTES || cdOffset + cdSize > eocdAbs) {
      throw new Error(`This ${label} archive is damaged.`);
    }

    const cd = readRange(cdOffset, cdSize);
    const entries = new Map();
    const originalNames = new Map();
    let cursor = 0;

    for (let i = 0; i < entryCount; i += 1) {
      if (cursor + 46 > cd.length || cd.readUInt32LE(cursor) !== CENTRAL_DIR_SIGNATURE) {
        throw new Error(`This ${label} archive is damaged.`);
      }
      const flags = cd.readUInt16LE(cursor + 8);
      if (flags & 1) {
        throw new Error(`This ${label} is password-protected.`);
      }
      const method = cd.readUInt16LE(cursor + 10);
      let compressed = cd.readUInt32LE(cursor + 20);
      let uncompressed = cd.readUInt32LE(cursor + 24);
      const nameLen = cd.readUInt16LE(cursor + 28);
      const extraLen = cd.readUInt16LE(cursor + 30);
      const entryCommentLen = cd.readUInt16LE(cursor + 32);
      let localOffset = cd.readUInt32LE(cursor + 42);

      const nameStart = cursor + 46;
      const extraStart = nameStart + nameLen;
      const nextCursor = extraStart + extraLen + entryCommentLen;
      if (nextCursor > cd.length) {
        throw new Error(`This ${label} archive is damaged.`);
      }

      if (uncompressed === 0xffffffff || compressed === 0xffffffff || localOffset === 0xffffffff) {
        let ex = extraStart;
        const exEnd = extraStart + extraLen;
        while (ex + 4 <= exEnd) {
          const headerId = cd.readUInt16LE(ex);
          const dataSize = cd.readUInt16LE(ex + 2);
          ex += 4;
          if (ex + dataSize > exEnd) break;
          if (headerId === 0x0001) {
            let p = ex;
            if (uncompressed === 0xffffffff && p + 8 <= ex + dataSize) {
              uncompressed = readUInt64LEAsSafeNumber(cd, p, label);
              p += 8;
            }
            if (compressed === 0xffffffff && p + 8 <= ex + dataSize) {
              compressed = readUInt64LEAsSafeNumber(cd, p, label);
              p += 8;
            }
            if (localOffset === 0xffffffff && p + 8 <= ex + dataSize) {
              localOffset = readUInt64LEAsSafeNumber(cd, p, label);
            }
            break;
          }
          ex += dataSize;
        }
      }

      const rawName = cd.toString('utf8', nameStart, nameStart + nameLen);
      const normalized = normalizeZipEntryName(rawName);
      const key = normalized.toLowerCase();
      if (normalized && !normalized.endsWith('/')) {
        entries.set(key, {
          name: normalized,
          method,
          compressed,
          uncompressed,
          localOffset,
        });
        originalNames.set(key, normalized);
      }
      cursor = nextCursor;
    }

    const readEntry = (entryName, maxBytes) => {
      const key = normalizeZipEntryName(entryName).toLowerCase();
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.method !== 0 && entry.method !== 8) {
        throw new Error(`This ${label} uses unsupported archive compression.`);
      }
      if (entry.uncompressed > maxBytes) {
        throw new Error(`This ${label} entry exceeds size limits.`);
      }
      const header = readRange(entry.localOffset, 30);
      if (header.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) {
        throw new Error(`This ${label} archive is damaged.`);
      }
      if (header.readUInt16LE(8) !== entry.method) {
        throw new Error(`This ${label} archive is damaged.`);
      }
      const localNameLen = header.readUInt16LE(26);
      const localExtraLen = header.readUInt16LE(28);
      const dataStart = entry.localOffset + 30 + localNameLen + localExtraLen;
      if (dataStart + entry.compressed > cdOffset) {
        throw new Error(`This ${label} archive is damaged.`);
      }
      const packed = readRange(dataStart, entry.compressed);
      if (entry.method === 0) {
        if (packed.length !== entry.uncompressed) {
          throw new Error(`This ${label} archive is damaged.`);
        }
        return packed;
      }
      const unpacked = inflateRawSync(packed, { maxOutputLength: Math.max(1, Math.min(entry.uncompressed, maxBytes)) });
      if (unpacked.length !== entry.uncompressed) {
        throw new Error(`This ${label} archive is damaged.`);
      }
      return unpacked;
    };

    return {
      size,
      hasEntry: (entryName) => entries.has(normalizeZipEntryName(entryName).toLowerCase()),
      listEntries: () => Array.from(originalNames.values()),
      readEntry,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
