/** Identify supported raster formats by their file signatures. */
export function rasterImageType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return isAvif(bytes) ? 'image/avif' : null;
}

function isAvif(bytes: Buffer): boolean {
  if (bytes.length < 16 || bytes.toString('ascii', 4, 8) !== 'ftyp') return false;
  const initialSize = bytes.readUInt32BE(0);
  const brandOffset = initialSize === 1 ? 16 : 8;
  if (bytes.length < brandOffset + 8) return false;
  const size = initialSize === 1 ? Number(bytes.readBigUInt64BE(8)) : initialSize || bytes.length;
  if (size > bytes.length || size < brandOffset + 8) return false;
  const avifBrand = (offset: number) => ['avif', 'avis'].includes(bytes.toString('ascii', offset, offset + 4));
  if (avifBrand(brandOffset)) return true;
  for (let offset = brandOffset + 8; offset + 4 <= size; offset += 4) {
    if (avifBrand(offset)) return true;
  }
  return false;
}
