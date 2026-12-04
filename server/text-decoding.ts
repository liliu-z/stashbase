/** Strict decoding for source families whose contract requires safe UTF-8. */
const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });

export function unsupportedTextControl(content: string): string | undefined {
  return content.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u)?.[0];
}

/** Editable snapshots must round-trip bytes for every extension. The filename
 * determines presentation elsewhere, never permission to decode lossily. */
export function decodeTextSnapshotBytes(sourceName: string, bytes: Uint8Array): string {
  try { fatalUtf8.decode(bytes); }
  catch { throw unsupportedEncodingError(sourceName); }
  const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
  if (unsupportedTextControl(content) !== undefined) {
    throw Object.assign(new Error(`${sourceName} contains binary control characters; text tools cannot read or overwrite it.`), {
      code: 'UNSUPPORTED_FORMAT', status: 415,
    });
  }
  return content;
}

export function decodeDirectTextBytes(sourceName: string, bytes: Uint8Array): string {
  if (/\.txt$/iu.test(sourceName)) {
    try {
      // Validation is separate from Buffer decoding so a leading UTF-8 BOM
      // remains in the returned source string and can round-trip unchanged.
      fatalUtf8.decode(bytes);
    } catch {
      throw unsupportedEncodingError(sourceName);
    }
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
}

const OLE_SIGNATURE = Buffer.from('d0cf11e0a1b11ae1', 'hex');
/** Older exports come as HTML pages and plain text; code, configuration and
 *  Markdown that aren't UTF-8 stay refused. */
const LEGACY_EXPORT = /\.(?:html?|txt)$/iu;

/** Read-only fallback for older HTML and plain-text exports that aren't UTF-8:
 *  the charset the file declares (HTML `meta`) when the platform decoder knows
 *  it, else Windows-1252. Never used for writes, so a file is never re-encoded.
 *  Returns undefined for other file types, valid UTF-8, legacy Office
 *  containers (.doc/.xls) and binary content. */
export function decodeLegacyTextBytes(name: string, bytes: Uint8Array): { content: string; encoding: string } | undefined {
  if (!LEGACY_EXPORT.test(name)) return undefined;
  try { fatalUtf8.decode(bytes); return undefined; } catch { /* not UTF-8: try a legacy encoding */ }
  if (Buffer.from(bytes.subarray(0, OLE_SIGNATURE.length)).equals(OLE_SIGNATURE)) return undefined;
  const declared = Buffer.from(bytes.subarray(0, 4096)).toString('latin1')
    .match(/<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/iu)?.[1];
  let decoder: InstanceType<typeof TextDecoder> | undefined;
  if (declared && !/^utf-?8$/iu.test(declared)) {
    try { decoder = new TextDecoder(declared); } catch { /* unknown label: use Windows-1252 */ }
  }
  // Node's own windows-1252 decoder maps 0x80-0x9F like Latin-1, so map those here.
  const content = !decoder || decoder.encoding === 'windows-1252'
    ? Buffer.from(bytes).toString('latin1').replace(/[\u0080-\u009F]/gu, (c) => CP1252_80_9F[c.charCodeAt(0) - 0x80]!)
    : decoder.decode(bytes);
  if (unsupportedTextControl(content) !== undefined) return undefined;
  return { content, encoding: decoder?.encoding ?? 'windows-1252' };
}

/** Windows-1252 bytes 0x80-0x9F (the five undefined positions stay as they are). */
const CP1252_80_9F = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008DŽ\u008F\u0090‘’“”•–—˜™š›œ\u009DžŸ';

function unsupportedEncodingError(sourceName: string): Error {
  const err = new Error(
    `${sourceName} is not valid UTF-8. StashBase will not display, index, or rewrite unsupported text encodings.`,
  ) as Error & { code: string; status: number };
  err.code = 'UNSUPPORTED_ENCODING';
  err.status = 415;
  return err;
}
