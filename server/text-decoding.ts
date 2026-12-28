import type { TableEncoding } from '../shared/protocols/http/files.ts';
import { HttpError } from './http-error.ts';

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
/** Older exports come as HTML pages, plain text, and delimited tables; code,
 *  configuration and Markdown that aren't UTF-8 stay refused. */
const LEGACY_EXPORT = /\.(?:html?|txt|csv|tsv)$/iu;
const DELIMITED_EXPORT = /\.(?:csv|tsv)$/iu;
const DELIMITED_SAMPLE_BYTES = 64 * 1024;
const fatalWindows1252 = new TextDecoder('windows-1252', { fatal: true });
/** C1 control characters include the five undefined Windows-1252 bytes
 *  (0x81, 0x8D, 0x8F, 0x90, 0x9D) that WHATWG decoders keep verbatim. */
const C1_CONTROL = /[\u0080-\u009F]/u;

export function hasOleSignature(bytes: Uint8Array): boolean {
  return bytes.length >= OLE_SIGNATURE.length
    && Buffer.from(bytes.subarray(0, OLE_SIGNATURE.length)).equals(OLE_SIGNATURE);
}

/** Whether most non-ASCII bytes look like accents inside Western words. An
 *  accented letter and the letter after it often form a valid GB18030
 *  character, but accents stand alone or as a pair such as `çã`, while Chinese
 *  text comes in longer runs. */
function looksLikeAccentedText(sample: Uint8Array): boolean {
  const runs = Buffer.from(sample).toString('latin1').match(/[\u0080-\u00ff]+/gu) ?? [];
  const accents = runs.filter((run) => run.length === 1 || /^[à-ÿ]{2}$/u.test(run)).length;
  return accents > runs.length / 2;
}

/** What the bytes most likely are when they are not UTF-8, so a caller can
 *  name UTF-16 or GB18030 cleanly instead of guessing Windows-1252. */
export function guessLegacyTableEncoding(sample: Uint8Array): TableEncoding | null {
  if (sample[0] === 0xff && sample[1] === 0xfe) return 'utf-16le';
  if (sample[0] === 0xfe && sample[1] === 0xff) return 'utf-16be';
  let evenZeros = 0;
  let oddZeros = 0;
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) {
      if (i % 2) oddZeros += 1;
      else evenZeros += 1;
    }
  }
  const half = sample.length / 2;
  if (half >= 2 && oddZeros / half > 0.3 && evenZeros / half < 0.05) return 'utf-16le';
  if (half >= 2 && evenZeros / half > 0.3 && oddZeros / half < 0.05) return 'utf-16be';
  try {
    // `stream` tolerates a character cut in two at the end of the sample.
    const text = new TextDecoder('gb18030', { fatal: true }).decode(sample, { stream: true });
    const wide = text.match(/[^\u0000-\u007f]/gu)?.length ?? 0;
    const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
    if (wide > 0 && han / wide > 0.6 && !looksLikeAccentedText(sample)) return 'gb18030';
  } catch {
    // Either not GB18030 or a runtime without that decoder; offer no guess.
  }
  return null;
}

/** Decode bytes strictly as non-control Windows-1252, returning null for NULs,
 *  OLE containers (when `checkOle` is true), ASCII/C1 control characters, or
 *  undefined CP1252 bytes. */
export function decodeStrictWindows1252(bytes: Uint8Array, checkOle = true): string | null {
  if (bytes.includes(0) || (checkOle && hasOleSignature(bytes))) return null;
  let content: string;
  try { content = fatalWindows1252.decode(bytes); } catch { return null; }
  if (unsupportedTextControl(content) !== undefined || C1_CONTROL.test(content)) return null;
  return content;
}

/** Sample the file's non-ASCII region so late-appearing UTF-16 or GB18030
 *  bytes past an ASCII header are classified the same way as streaming scans. */
export function delimitedEncodingSample(bytes: Uint8Array): Uint8Array {
  const head = bytes.subarray(0, DELIMITED_SAMPLE_BYTES);
  if (bytes.length <= DELIMITED_SAMPLE_BYTES) return head;
  for (let i = 0; i < head.length; i += 1) {
    if (head[i]! >= 0x80) return head;
  }
  for (let i = head.length; i < bytes.length; i += 1) {
    if (bytes[i]! >= 0x80) {
      return bytes.subarray(i, Math.min(bytes.length, i + DELIMITED_SAMPLE_BYTES));
    }
  }
  return head;
}

/** Read-only fallback for older exports that aren't UTF-8: HTML/TXT honor any
 *  declared charset or UTF-16 BOM before Windows-1252, while CSV/TSV only
 *  fall back to unambiguous Windows-1252 (never UTF-16 or GB18030). Never
 *  used for writes, so a file is never re-encoded. */
export function decodeLegacyTextBytes(name: string, bytes: Uint8Array): { content: string; encoding: string } | undefined {
  if (!LEGACY_EXPORT.test(name)) return undefined;
  try { fatalUtf8.decode(bytes); return undefined; } catch { /* not UTF-8: try a legacy encoding */ }
  if (hasOleSignature(bytes)) return undefined;
  if (DELIMITED_EXPORT.test(name)) {
    if (bytes.includes(0)) return undefined;
    if (guessLegacyTableEncoding(delimitedEncodingSample(bytes)) !== null) return undefined;
    const content = decodeStrictWindows1252(bytes);
    return content !== null ? { content, encoding: 'windows-1252' } : undefined;
  }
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

function unsupportedEncodingError(sourceName: string): HttpError {
  return new HttpError(
    `${sourceName} is not valid UTF-8. StashBase will not display, index, or rewrite unsupported text encodings.`,
    415,
    'UNSUPPORTED_ENCODING',
  );
}
