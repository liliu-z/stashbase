/**
 * Pure-TS ISOBMFF container & EXIF orientation inspector for HEIC previews.
 * Enforces file-size and pixel bounds before decoding and supplies fallback
 * orientation transforms only when container `irot`/`imir` properties are absent.
 */
export const MAX_HEIC_FILE_BYTES = 48 * 1024 * 1024;
export const MAX_HEIC_DIMENSION = 16_384;
export const MAX_HEIC_PIXELS = 64_000_000;

export type HeicFailureKind = 'corrupt' | 'missing-codec' | 'oversized';

export type HeicInspection =
  | { status: 'ok'; hasContainerTransform: boolean; exifOrientation: number | null }
  | { status: 'error'; kind: HeicFailureKind; reason: string };

interface BoxRef {
  type: string;
  start: number;
  end: number;
}

interface ItemLocation {
  constructionMethod: number;
  baseOffset: number;
  extents: Array<{ offset: number; length: number }>;
}

const UNSUPPORTED_STILL_BRANDS = new Set(['avif', 'avis', 'j2ki', 'j2is', 'vvic', 'vvis']);
const VIDEO_ONLY_BRANDS = new Set(['mp41', 'mp42', 'isom', 'iso2', 'iso5', 'iso6', 'M4V ', 'qt  ']);
const UNSUPPORTED_ITEM_TYPES = new Set([
  'av01',
  'avc1',
  'j2k1',
  'jpeg',
  'mjpg',
  'rgan',
  'unci',
  'vvc1',
]);

function byte(d: Uint8Array | Uint8ClampedArray, p: number): number {
  return d[p] ?? 0;
}

function u16(d: Uint8Array, p: number): number {
  return (byte(d, p) << 8) | byte(d, p + 1);
}

function u32(d: Uint8Array, p: number): number {
  return (
    ((byte(d, p) << 24) | (byte(d, p + 1) << 16) | (byte(d, p + 2) << 8) | byte(d, p + 3)) >>> 0
  );
}

function uN(d: Uint8Array, p: number, bytes: number): number {
  if (bytes === 0) return 0;
  let value = 0;
  for (let i = 0; i < bytes; i++) value = value * 256 + byte(d, p + i);
  return value;
}

function fourcc(d: Uint8Array, p: number): string {
  return String.fromCharCode(byte(d, p), byte(d, p + 1), byte(d, p + 2), byte(d, p + 3));
}

function readBoxes(d: Uint8Array, start: number, end: number): BoxRef[] {
  const boxes: BoxRef[] = [];
  let p = start;
  while (p + 8 <= end) {
    const rawSize = u32(d, p);
    const type = fourcc(d, p + 4);
    let header = 8;
    let size = rawSize;
    if (rawSize === 1) {
      if (p + 16 > end) throw new Error('truncated box');
      header = 16;
      size = uN(d, p + 8, 8);
    } else if (rawSize === 0) {
      size = end - p;
    }
    if (size < header || p + size > end) throw new Error(`invalid box size (${type})`);
    boxes.push({ type, start: p + header, end: p + size });
    p += size;
  }
  return boxes;
}

function readFtypBrands(d: Uint8Array, box: BoxRef): string[] {
  const brands: string[] = [];
  for (let p = box.start; p + 4 <= box.end; p += 4) {
    if (p === box.start + 4) continue;
    brands.push(fourcc(d, p));
  }
  return brands;
}

function parseIloc(d: Uint8Array, box: BoxRef): Map<number, ItemLocation> {
  const locations = new Map<number, ItemLocation>();
  if (box.start + 8 > box.end) throw new Error('truncated iloc');
  const version = byte(d, box.start);
  let p = box.start + 4;
  const offsetSize = byte(d, p) >> 4;
  const lengthSize = byte(d, p) & 0x0f;
  p++;
  const baseOffsetSize = byte(d, p) >> 4;
  const indexSize = version >= 1 ? byte(d, p) & 0x0f : 0;
  p++;
  const count = version < 2 ? u16(d, p) : u32(d, p);
  p += version < 2 ? 2 : 4;
  const idSize = version < 2 ? 2 : 4;
  for (let i = 0; i < count; i++) {
    if (p + idSize > box.end) throw new Error('truncated iloc');
    const itemId = uN(d, p, idSize);
    p += idSize;
    const constructionMethod = version >= 1 ? u16(d, p) & 0x0f : 0;
    if (version >= 1) p += 2;
    p += 2; // data_reference_index
    const baseOffset = uN(d, p, baseOffsetSize);
    p += baseOffsetSize;
    const extentCount = u16(d, p);
    p += 2;
    const extents: Array<{ offset: number; length: number }> = [];
    for (let j = 0; j < extentCount; j++) {
      p += indexSize;
      const offset = uN(d, p, offsetSize);
      p += offsetSize;
      const length = uN(d, p, lengthSize);
      p += lengthSize;
      extents.push({ offset, length });
    }
    locations.set(itemId, { constructionMethod, baseOffset, extents });
  }
  return locations;
}

function getItemBytes(
  d: Uint8Array,
  locations: Map<number, ItemLocation>,
  idat: BoxRef | null,
  itemId: number,
): Uint8Array | null {
  const loc = locations.get(itemId);
  if (!loc) return null;
  const source = loc.constructionMethod === 1 && idat ? d.subarray(idat.start, idat.end) : d;
  if (loc.constructionMethod > 1) return null;
  let total = 0;
  for (const ext of loc.extents) total += ext.length;
  if (total > MAX_HEIC_FILE_BYTES) return null;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const ext of loc.extents) {
    const start = loc.baseOffset + ext.offset;
    const end = start + ext.length;
    if (start < 0 || end > source.length) return null;
    out.set(source.subarray(start, end), pos);
    pos += ext.length;
  }
  return out;
}

function parseExifOrientationFromPayload(payload: Uint8Array): number | null {
  if (payload.length < 12) return null;
  const tiffOffsetHeader = u32(payload, 0);
  const tiffStart = 4 + tiffOffsetHeader;
  if (tiffStart + 8 > payload.length) return null;
  const littleEndian = byte(payload, tiffStart) === 0x49 && byte(payload, tiffStart + 1) === 0x49;
  const bigEndian = byte(payload, tiffStart) === 0x4d && byte(payload, tiffStart + 1) === 0x4d;
  if (!littleEndian && !bigEndian) return null;
  const r16 = (p: number) =>
    littleEndian
      ? byte(payload, p) | (byte(payload, p + 1) << 8)
      : (byte(payload, p) << 8) | byte(payload, p + 1);
  const r32 = (p: number) =>
    littleEndian
      ? (byte(payload, p) |
          (byte(payload, p + 1) << 8) |
          (byte(payload, p + 2) << 16) |
          (byte(payload, p + 3) << 24)) >>>
        0
      : u32(payload, p);
  if (r16(tiffStart + 2) !== 42) return null;
  const ifdOffset = r32(tiffStart + 4);
  const ifdStart = tiffStart + ifdOffset;
  if (ifdStart + 2 > payload.length) return null;
  const entryCount = Math.min(r16(ifdStart), 256);
  for (let i = 0; i < entryCount; i++) {
    const entry = ifdStart + 2 + i * 12;
    if (entry + 12 > payload.length) break;
    const tag = r16(entry);
    if (tag !== 0x0112) continue;
    const type = r16(entry + 2);
    const count = r32(entry + 4);
    if (type !== 3 || count !== 1) return null;
    const orientation = r16(entry + 8);
    return orientation >= 1 && orientation <= 8 ? orientation : null;
  }
  return null;
}

function exceedsDimensions(width: number, height: number): boolean {
  return (
    width <= 0 ||
    height <= 0 ||
    width > MAX_HEIC_DIMENSION ||
    height > MAX_HEIC_DIMENSION ||
    width * height > MAX_HEIC_PIXELS
  );
}

export function inspectHeicContainer(data: Uint8Array): HeicInspection {
  if (data.length > MAX_HEIC_FILE_BYTES) {
    return {
      status: 'error',
      kind: 'oversized',
      reason: `HEIC file size (${data.length} bytes) exceeds limit`,
    };
  }
  if (data.length < 16) {
    return { status: 'error', kind: 'corrupt', reason: 'HEIC file is truncated' };
  }
  let topBoxes: BoxRef[];
  try {
    topBoxes = readBoxes(data, 0, data.length);
  } catch (err) {
    return {
      status: 'error',
      kind: 'corrupt',
      reason: err instanceof Error ? err.message : 'invalid ISOBMFF boxes',
    };
  }
  const ftyp = topBoxes.find((b) => b.type === 'ftyp');
  if (!ftyp) {
    return { status: 'error', kind: 'corrupt', reason: 'missing ftyp header' };
  }
  const brands = readFtypBrands(data, ftyp);
  const meta = topBoxes.find((b) => b.type === 'meta');
  if (!meta) {
    const kind = brands.some((b) => UNSUPPORTED_STILL_BRANDS.has(b) || VIDEO_ONLY_BRANDS.has(b))
      ? 'missing-codec'
      : 'corrupt';
    return { status: 'error', kind, reason: `missing meta container (${brands.join(',')})` };
  }
  let metaBoxes: BoxRef[];
  try {
    metaBoxes = readBoxes(data, meta.start + 4, meta.end);
  } catch (err) {
    return {
      status: 'error',
      kind: 'corrupt',
      reason: err instanceof Error ? err.message : 'invalid meta boxes',
    };
  }
  const hdlr = metaBoxes.find((b) => b.type === 'hdlr');
  if (!hdlr || hdlr.start + 12 > hdlr.end || fourcc(data, hdlr.start + 8) !== 'pict') {
    return {
      status: 'error',
      kind: 'missing-codec',
      reason: 'container is not a still-image HEIF',
    };
  }

  const iinf = metaBoxes.find((b) => b.type === 'iinf');
  if (!iinf) return { status: 'error', kind: 'corrupt', reason: 'missing item info table' };
  const itemTypes = new Map<number, string>();
  const hiddenIds = new Set<number>();
  const exifIds: number[] = [];
  try {
    const iinfVer = byte(data, iinf.start);
    const iinfHeader = iinfVer === 0 ? 6 : 8;
    for (const child of readBoxes(data, iinf.start + iinfHeader, iinf.end)) {
      if (child.type !== 'infe' || child.start + 4 > child.end) continue;
      const ver = byte(data, child.start);
      const flags =
        (byte(data, child.start + 1) << 16) |
        (byte(data, child.start + 2) << 8) |
        byte(data, child.start + 3);
      if (ver < 2) continue;
      const id = ver === 2 ? u16(data, child.start + 4) : u32(data, child.start + 4);
      const typeOffset = ver === 2 ? 8 : 10;
      if (child.start + typeOffset + 4 > child.end) continue;
      const itemType = fourcc(data, child.start + typeOffset);
      itemTypes.set(id, itemType);
      if ((flags & 1) !== 0) hiddenIds.add(id);
      if (itemType === 'Exif') exifIds.push(id);
    }
  } catch (err) {
    return {
      status: 'error',
      kind: 'corrupt',
      reason: err instanceof Error ? err.message : 'invalid iinf box',
    };
  }

  const pitm = metaBoxes.find((b) => b.type === 'pitm');
  let primaryId = pitm
    ? byte(data, pitm.start) === 0
      ? u16(data, pitm.start + 4)
      : u32(data, pitm.start + 4)
    : undefined;

  const iref = metaBoxes.find((b) => b.type === 'iref');
  const dimgRefs = new Map<number, number[]>();
  const cdscRefs = new Map<number, number[]>();
  if (iref) {
    try {
      const idBytes = byte(data, iref.start) === 0 ? 2 : 4;
      for (const ref of readBoxes(data, iref.start + 4, iref.end)) {
        let p = ref.start;
        if (p + idBytes + 2 > ref.end) continue;
        const from = uN(data, p, idBytes);
        p += idBytes;
        const toCount = u16(data, p);
        p += 2;
        const targets: number[] = [];
        for (let i = 0; i < toCount && p + idBytes <= ref.end; i++, p += idBytes) {
          targets.push(uN(data, p, idBytes));
        }
        if (ref.type === 'dimg') dimgRefs.set(from, targets);
        if (ref.type === 'cdsc') cdscRefs.set(from, targets);
      }
    } catch {
      return { status: 'error', kind: 'corrupt', reason: 'invalid iref box' };
    }
  }

  if (primaryId === undefined) {
    for (const [id, type] of itemTypes) {
      if (
        !hiddenIds.has(id) &&
        (type === 'hvc1' ||
          type === 'grid' ||
          type === 'iovl' ||
          type === 'iden' ||
          UNSUPPORTED_ITEM_TYPES.has(type))
      ) {
        primaryId = id;
        break;
      }
    }
  }
  if (primaryId === undefined) {
    const unsupportedBrand = brands.some((b) => UNSUPPORTED_STILL_BRANDS.has(b));
    return {
      status: 'error',
      kind: unsupportedBrand ? 'missing-codec' : 'corrupt',
      reason: 'no primary image item found',
    };
  }
  const resolvedPrimaryId = primaryId;

  const properties: BoxRef[] = [];
  const associations = new Map<number, number[]>();
  const iprp = metaBoxes.find((b) => b.type === 'iprp');
  if (iprp) {
    try {
      const iprpChildren = readBoxes(data, iprp.start, iprp.end);
      const ipco = iprpChildren.find((b) => b.type === 'ipco');
      if (ipco) properties.push(...readBoxes(data, ipco.start, ipco.end));
      for (const ipma of iprpChildren.filter((b) => b.type === 'ipma')) {
        const ver = byte(data, ipma.start);
        const flags =
          (byte(data, ipma.start + 1) << 16) |
          (byte(data, ipma.start + 2) << 8) |
          byte(data, ipma.start + 3);
        let p = ipma.start + 4;
        const entryCount = u32(data, p);
        p += 4;
        const idSize = ver < 1 ? 2 : 4;
        for (let i = 0; i < entryCount && p + idSize < ipma.end; i++) {
          const itemId = uN(data, p, idSize);
          p += idSize;
          const assocCount = byte(data, p);
          p += 1;
          const indices: number[] = [];
          for (let j = 0; j < assocCount; j++) {
            const idx = (flags & 1) !== 0 ? u16(data, p) & 0x7fff : byte(data, p) & 0x7f;
            p += (flags & 1) !== 0 ? 2 : 1;
            if (idx > 0) indices.push(idx);
          }
          associations.set(itemId, indices);
        }
      }
    } catch {
      return { status: 'error', kind: 'corrupt', reason: 'invalid iprp properties' };
    }
  }

  const ilocBox = metaBoxes.find((b) => b.type === 'iloc');
  const idatBox = metaBoxes.find((b) => b.type === 'idat') ?? null;
  let locations = new Map<number, ItemLocation>();
  if (ilocBox) {
    try {
      locations = parseIloc(data, ilocBox);
    } catch {
      return { status: 'error', kind: 'corrupt', reason: 'invalid iloc box' };
    }
  }

  const propsFor = (id: number): BoxRef[] =>
    (associations.get(id) ?? [])
      .map((idx) => properties[idx - 1])
      .filter((b): b is BoxRef => Boolean(b));

  const checkItem = (
    id: number,
    depth: number,
  ): { error?: { kind: HeicFailureKind; reason: string }; hasTransform: boolean } => {
    if (depth > 8) {
      return {
        error: { kind: 'corrupt', reason: 'cyclic image item reference' },
        hasTransform: false,
      };
    }
    const type = itemTypes.get(id);
    if (!type)
      return { error: { kind: 'corrupt', reason: `missing item ${id}` }, hasTransform: false };
    if (UNSUPPORTED_ITEM_TYPES.has(type)) {
      return {
        error: { kind: 'missing-codec', reason: `unsupported image codec (${type})` },
        hasTransform: false,
      };
    }
    if (type !== 'hvc1' && type !== 'grid' && type !== 'iovl' && type !== 'iden') {
      return {
        error: { kind: 'missing-codec', reason: `unsupported item type (${type})` },
        hasTransform: false,
      };
    }
    const itemProps = propsFor(id);
    for (const prop of itemProps) {
      if (prop.type === 'ispe' && prop.start + 12 <= prop.end) {
        const w = u32(data, prop.start + 4);
        const h = u32(data, prop.start + 8);
        if (exceedsDimensions(w, h)) {
          return {
            error: { kind: 'oversized', reason: `image dimensions ${w}x${h} exceed limit` },
            hasTransform: false,
          };
        }
      }
    }
    const ownTransform = itemProps.some(
      (prop) =>
        (prop.type === 'irot' && (byte(data, prop.start) & 3) !== 0) || prop.type === 'imir',
    );
    if (type === 'hvc1') {
      if (!itemProps.some((p) => p.type === 'hvcC')) {
        return {
          error: { kind: 'missing-codec', reason: 'missing hvcC codec config' },
          hasTransform: ownTransform,
        };
      }
      return { hasTransform: ownTransform };
    }
    if (type === 'grid') {
      const gridBytes = getItemBytes(data, locations, idatBox, id);
      if (gridBytes && gridBytes.length >= 8) {
        const flags = byte(gridBytes, 1);
        const w =
          (flags & 1) !== 0 && gridBytes.length >= 12 ? u32(gridBytes, 4) : u16(gridBytes, 4);
        const h =
          (flags & 1) !== 0 && gridBytes.length >= 12 ? u32(gridBytes, 8) : u16(gridBytes, 6);
        if (exceedsDimensions(w, h)) {
          return {
            error: { kind: 'oversized', reason: `grid dimensions ${w}x${h} exceed limit` },
            hasTransform: ownTransform,
          };
        }
      }
    }
    const children = dimgRefs.get(id) ?? [];
    if (type === 'iden' && children.length !== 1) {
      return {
        error: { kind: 'corrupt', reason: 'iden item without source' },
        hasTransform: ownTransform,
      };
    }
    let childTransform = ownTransform;
    for (const childId of children) {
      const childResult = checkItem(childId, depth + 1);
      if (childResult.error) return childResult;
      childTransform ||= childResult.hasTransform;
    }
    return { hasTransform: childTransform };
  };

  const checked = checkItem(resolvedPrimaryId, 0);
  if (checked.error) {
    return { status: 'error', kind: checked.error.kind, reason: checked.error.reason };
  }

  let exifOrientation: number | null = null;
  const cdscExifId =
    exifIds.find((eid) => (cdscRefs.get(eid) ?? []).includes(resolvedPrimaryId)) ??
    (exifIds.length === 1 ? exifIds[0] : undefined);
  if (cdscExifId !== undefined) {
    const exifBytes = getItemBytes(data, locations, idatBox, cdscExifId);
    if (exifBytes) exifOrientation = parseExifOrientationFromPayload(exifBytes);
  }

  return { status: 'ok', hasContainerTransform: checked.hasTransform, exifOrientation };
}

export function classifyHeicDecodeFailure(
  cause: unknown,
  inspection?: HeicInspection,
): HeicFailureKind {
  if (inspection?.status === 'error') return inspection.kind;
  const msg = cause instanceof Error ? cause.message : String(cause);
  if (/unsupported HEVC feature|unsupported image|format not supported/iu.test(msg)) {
    return 'missing-codec';
  }
  if (/exceeds limit|oversized|too large/iu.test(msg)) {
    return 'oversized';
  }
  return 'corrupt';
}

export function applyExifOrientation(
  width: number,
  height: number,
  data: Uint8ClampedArray<ArrayBuffer>,
  orientation: number,
): { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> } {
  if (orientation <= 1 || orientation > 8) return { width, height, data };
  const swapAxes = orientation >= 5;
  const outWidth = swapAxes ? height : width;
  const outHeight = swapAxes ? width : height;
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let nx: number;
      let ny: number;
      switch (orientation) {
        case 2:
          nx = width - 1 - x;
          ny = y;
          break;
        case 3:
          nx = width - 1 - x;
          ny = height - 1 - y;
          break;
        case 4:
          nx = x;
          ny = height - 1 - y;
          break;
        case 5:
          nx = y;
          ny = x;
          break;
        case 6:
          nx = height - 1 - y;
          ny = x;
          break;
        case 7:
          nx = height - 1 - y;
          ny = width - 1 - x;
          break;
        case 8:
          nx = y;
          ny = width - 1 - x;
          break;
        default:
          nx = x;
          ny = y;
      }
      const srcIdx = (y * width + x) * 4;
      const dstIdx = (ny * outWidth + nx) * 4;
      out[dstIdx] = byte(data, srcIdx);
      out[dstIdx + 1] = byte(data, srcIdx + 1);
      out[dstIdx + 2] = byte(data, srcIdx + 2);
      out[dstIdx + 3] = byte(data, srcIdx + 3);
    }
  }
  return { width: outWidth, height: outHeight, data: out };
}
