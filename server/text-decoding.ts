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

export function decodeReadableTextBytes(
  sourceName: string,
  bytes: Uint8Array,
): { content: string; encoding?: string } {
  try {
    return { content: decodeTextSnapshotBytes(sourceName, bytes) };
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'UNSUPPORTED_ENCODING') throw error;
    const decoded = decodeLegacyTextBytes(sourceName, bytes);
    if (!decoded) throw error;
    return decoded;
  }
}

export function decodeDirectTextBytes(sourceName: string, bytes: Uint8Array): string {
  return decodeReadableTextBytes(sourceName, bytes).content;
}

const OLE_SIGNATURE = Buffer.from('d0cf11e0a1b11ae1', 'hex');
/** Older exports come as HTML pages and plain text; code, configuration and
 *  Markdown that aren't UTF-8 stay refused. */
const LEGACY_EXPORT = /\.(?:html?|txt)$/iu;
const fatalWindows1252 = new TextDecoder('windows-1252', { fatal: true });
/** C1 control characters include the five undefined Windows-1252 bytes
 *  (0x81, 0x8D, 0x8F, 0x90, 0x9D) that WHATWG decoders keep verbatim. */
const C1_CONTROL = /[\u0080-\u009F]/u;

/** Read-only fallback for older HTML and plain-text exports that aren't UTF-8:
 *  the charset the file declares (HTML `meta`) when the platform decoder knows
 *  it, else Windows-1252. Never used for writes, so a file is never re-encoded.
 *  Returns undefined for other file types, valid UTF-8, legacy Office
 *  containers (.doc/.xls), invalid declared-charset bytes, and binary/control content. */
export function decodeLegacyTextBytes(name: string, bytes: Uint8Array): { content: string; encoding: string } | undefined {
  if (!LEGACY_EXPORT.test(name)) return undefined;
  try { fatalUtf8.decode(bytes); return undefined; } catch { /* not UTF-8: try a legacy encoding */ }
  if (Buffer.from(bytes.subarray(0, OLE_SIGNATURE.length)).equals(OLE_SIGNATURE)) return undefined;
  const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined;
  const declared = bom ?? (/\.html?$/iu.test(name)
    ? Buffer.from(bytes.subarray(0, 4096)).toString('latin1')
      .match(/<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/iu)?.[1]
    : undefined);
  let decoder = fatalWindows1252;
  if (declared && !/^utf-?8$/iu.test(declared)) {
    try { decoder = new TextDecoder(declared, { fatal: true }); } catch { /* unknown label: use Windows-1252 */ }
  }
  let content: string;
  try { content = decoder.decode(bytes); } catch { return undefined; }
  if (unsupportedTextControl(content) !== undefined || C1_CONTROL.test(content)) return undefined;
  return { content, encoding: decoder.encoding };
}

function unsupportedEncodingError(sourceName: string): Error {
  const err = new Error(
    `${sourceName} is not valid UTF-8. StashBase will not display, index, or rewrite unsupported text encodings.`,
  ) as Error & { code: string; status: number };
  err.code = 'UNSUPPORTED_ENCODING';
  err.status = 415;
  return err;
}
