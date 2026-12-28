/**
 * Fast, dependency-free PDF page count inspection for Agent attachment guards.
 *
 * Parses PDF `/Type /Pages` page-tree dictionaries (both uncompressed top-level
 * objects and FlateDecode `/ObjStm` compressed object streams) plus linearized
 * `/N` headers. Returns `null` when a PDF is encrypted, synthetic, or otherwise
 * cannot be counted reliably so callers fail open rather than false-denying.
 */
import zlib from 'node:zlib';

const PDF_HEADER = Buffer.from('%PDF-');
const MAX_OBJ_STREAMS = 64;
const MAX_INFLATED_PER_STREAM = 2 * 1024 * 1024;
const MAX_TOTAL_INFLATED = 8 * 1024 * 1024;

interface ScanCounts {
  byObject: Map<string, number>;
  anonymous: number[];
  linearized: number | null;
}

/** Skip a PDF literal string `(...)` starting at `start` (pointing at `(`). */
function skipPdfString(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 0x5c /* \ */) { i++; continue; }
    if (ch === 0x28 /* ( */) depth++;
    else if (ch === 0x29 /* ) */) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

/** Skip a PDF `%` comment to end of line. */
function skipPdfComment(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 0x0a /* \n */ || ch === 0x0d /* \r */) return i;
  }
  return text.length;
}

/** Find the closing `>>` matching the `<<` at `start`, respecting nested `<< >>` and strings. */
function findDictEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length - 1; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 0x28 /* ( */) { i = skipPdfString(text, i); continue; }
    if (ch === 0x25 /* % */) { i = skipPdfComment(text, i); continue; }
    if (ch === 0x3c /* < */ && text.charCodeAt(i + 1) === 0x3c) {
      depth++;
      i++;
    } else if (ch === 0x3e /* > */ && text.charCodeAt(i + 1) === 0x3e) {
      depth--;
      i++;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function recordPagesDict(dict: string, objectId: string | null, out: ScanCounts): void {
  if (/\/Type\s*\/Pages(?![A-Za-z0-9_])/u.test(dict)) {
    const countMatch = /\/Count\s+(\d+)(?!\s+\d+\s+R)/u.exec(dict);
    if (countMatch) {
      const count = Number(countMatch[1]);
      if (Number.isInteger(count) && count > 0) {
        if (objectId) out.byObject.set(objectId, count);
        else out.anonymous.push(count);
      }
    }
  }
  if (out.linearized === null && /\/Linearized\b/u.test(dict)) {
    const nMatch = /\/N\s+(\d+)(?!\s+\d+\s+R)/u.exec(dict);
    if (nMatch) {
      const count = Number(nMatch[1]);
      if (Number.isInteger(count) && count > 0) out.linearized = count;
    }
  }
}

function scanDictionaries(text: string, out: ScanCounts, trackIndirectObjects: boolean): void {
  let i = 0;
  while (i < text.length - 1) {
    const ch = text.charCodeAt(i);
    if (ch === 0x28 /* ( */) { i = skipPdfString(text, i) + 1; continue; }
    if (ch === 0x25 /* % */) { i = skipPdfComment(text, i) + 1; continue; }
    if (ch === 0x3c /* < */ && text.charCodeAt(i + 1) === 0x3c) {
      const end = findDictEnd(text, i);
      if (end < 0) break;
      const dict = text.slice(i, end);
      let objectId: string | null = null;
      if (trackIndirectObjects) {
        const prefix = text.slice(Math.max(0, i - 32), i);
        const objMatch = /(\d+)\s+\d+\s+obj\s*$/u.exec(prefix);
        if (objMatch) objectId = objMatch[1];
      }
      recordPagesDict(dict, objectId, out);
      i = end;
      continue;
    }
    i++;
  }
}

function scanCompressedObjectStreams(bytes: Buffer, text: string, out: ScanCounts): void {
  let streamsInspected = 0;
  let totalInflated = 0;
  let i = 0;
  while (i < text.length - 1 && streamsInspected < MAX_OBJ_STREAMS && totalInflated < MAX_TOTAL_INFLATED) {
    const idx = text.indexOf('<<', i);
    if (idx < 0) break;
    const end = findDictEnd(text, idx);
    if (end < 0) break;
    const dict = text.slice(idx, end);
    i = end;
    if (!/\/Type\s*\/ObjStm(?![A-Za-z0-9_])/u.test(dict)) continue;
    if (!/\/Filter\s*(?:\[\s*)?\/FlateDecode(?![A-Za-z0-9_])(?:\s*\])?/u.test(dict)) continue;
    const streamHeader = /^\s*stream(?:\r\n|\n|\r)/u.exec(text.slice(end, end + 32));
    if (!streamHeader) continue;
    const streamStart = end + streamHeader[0].length;
    const lengthMatch = /\/Length\s+(\d+)(?!\s+\d+\s+R)/u.exec(dict);
    let streamEnd = lengthMatch ? streamStart + Number(lengthMatch[1]) : text.indexOf('endstream', streamStart);
    if (streamEnd <= streamStart || streamEnd > bytes.length) {
      streamEnd = text.indexOf('endstream', streamStart);
    }
    if (streamEnd <= streamStart || streamEnd > bytes.length) continue;
    streamsInspected++;
    const remainingBudget = Math.min(MAX_INFLATED_PER_STREAM, MAX_TOTAL_INFLATED - totalInflated);
    try {
      const inflated = zlib.inflateSync(bytes.subarray(streamStart, streamEnd), { maxOutputLength: remainingBudget });
      totalInflated += inflated.length;
      scanDictionaries(inflated.toString('latin1'), out, false);
    } catch {
      // Malformed, encrypted, or oversized stream — fail open.
    }
    i = streamEnd;
  }
}

/** Return the PDF's total page count when determinable, or `null` to fail open. */
export function countPdfPages(bytes: Buffer): number | null {
  if (bytes.length < PDF_HEADER.length || !bytes.subarray(0, PDF_HEADER.length).equals(PDF_HEADER)) {
    return null;
  }
  const text = bytes.toString('latin1');
  const out: ScanCounts = { byObject: new Map(), anonymous: [], linearized: null };
  scanDictionaries(text, out, true);
  if (out.byObject.size === 0 && out.anonymous.length === 0) {
    scanCompressedObjectStreams(bytes, text, out);
  }
  const counts = [...out.byObject.values(), ...out.anonymous];
  if (counts.length > 0) return Math.max(...counts);
  return out.linearized;
}
