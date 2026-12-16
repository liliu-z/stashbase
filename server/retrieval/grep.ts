/**
 * Keyword search in Node, without an index.
 *
 * Searches direct text sources from disk (HTML flattened by
 * `htmlToPlaintext`) and the current, complete prepared text of PDF/image/DOCX
 * sources. Matching is literal, smart case, whole word decided after matching,
 * documents in folder-relative path order, with bounded work. Files are read
 * asynchronously and the event loop is yielded between files.
 */
import fs from 'node:fs';
import path from 'node:path';
import { rankFilePaths } from '../../shared/file-match.ts';
import { collectSourceCandidates } from '../source-walk.ts';
import { classifyUnpreparedSource, currentPreparedTextPathAsync, preparedTextCandidatePath } from '../conversion-dispatch.ts';
import { derivedNoteFor, existingDerivedFileNamesAsync } from '../derived-store.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { registeredFolderRootsAsync } from '../folder.ts';
import {
  detectFormat,
  isConvertibleSource,
  isDelimitedTextFile,
  isDerivedNoteName,
  isImageFile,
  isSearchableCandidateName,
  isSpreadsheetFile,
} from '../format.ts';
import { htmlToPlaintextWithLines } from '../html-plaintext.ts';
import { createEventLoopYielder, isRetrievalEligiblePath, MAX_INDEXABLE_BYTES } from '../indexable.ts';
import { spreadsheetSearchRows } from '../spreadsheet-preview.ts';
import type { PreparedTextUnavailableReason } from '../../shared/protocols/http/telemetry.ts';
import type { KeywordHitFile, ProjectFileMatch } from '../../shared/search-results.ts';
import { decodeDirectTextBytes } from '../text-decoding.ts';

export interface ExactSearchOptions {
  caseStrict: boolean;
  wholeWord: boolean;
  /** Absolute folder inside `folderRoot`; only sources under it are read. */
  pathPrefix?: string;
  /** Lowercase dot-prefixed source extensions. */
  extensions?: string[];
  /** Optional predicate excluding paths before budgeting (e.g. sensitive paths for Agents). */
  excludePath?: (sourcePath: string) => boolean;
  /** Include filename/path matches from the same directory walk. */
  includeFileMatches?: boolean;
  /** Maximum number of filename/path matches to return when `includeFileMatches` is true. */
  fileMatchLimit?: number;
  /** Stops the search between files, e.g. when the request closes. */
  signal?: AbortSignal;
}

export interface ExactSearchDiagnostics {
  scannedFiles: number;
  truncatedBy?: 'max_bytes' | 'max_documents' | 'max_matches' | 'max_file_bytes' | 'unreadable_dir';
  skippedUnpreparedTotal: number;
  skippedByReason: Partial<Record<PreparedTextUnavailableReason, number>>;
  sampleSkippedPaths: Array<{ path: string; reason: PreparedTextUnavailableReason }>;
  skippedOther: {
    too_large: number;
    decode_error: number;
    empty_file: number;
    un_ocred_images: number;
    unsupported_files: number;
  };
}

export interface ExactSearchResult {
  /** Folder-relative source paths, sorted. */
  files: KeywordHitFile[];
  /** Visible project files whose filename or path matches the query. */
  fileMatches?: ProjectFileMatch[];
  /** Optional 1-based `read_file` line numbers for matches whose UI locator
   *  differs from `read_file` output (e.g. XLSX/ODS worksheet rows vs derived
   *  Markdown lines). Kept out of `files` so HTTP wire schemas stay strict. */
  readLineByMatch?: ReadonlyMap<KeywordHitFile['matches'][number], number>;
  /** Number of auto-convertible PDF/DOCX sources skipped because prepared text
   *  was not ready or unavailable. */
  skippedUnpreparedCount?: number;
  /** Structured skip/truncation counts for host telemetry (never serialized to wire). */
  diagnostics?: ExactSearchDiagnostics;
  totalMatches: number;
  /** A budget was reached or a path could not be read. */
  truncated: boolean;
}

export const GREP_BUDGET = {
  maxDocuments: 10_000,
  maxBytes: 64 * 1024 * 1024,
  maxFileBytes: 5 * 1024 * 1024,
  maxMatches: 500,
} as const;

const SNIPPET_MAX_CHARS = 240;

interface Candidate {
  relative: string;
  absolute: string;
  kind: 'direct' | 'convertible' | 'delimited' | 'spreadsheet';
}

/** Python `str.isalnum()` or `_`, the word rule MFS applies around a match. */
const WORD_CHARACTER = /^[\p{L}\p{N}_]$/u;
const UPPERCASE = /\p{Uppercase}/u;

function isWordCharacter(character: string | undefined): boolean {
  return character !== undefined && WORD_CHARACTER.test(character);
}

function escapeRegExp(text: string): string {
  // Only syntax characters may be escaped in a `u` pattern.
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
}

/** Non-overlapping literal matches as UTF-16 [start, end) offsets. Whole-word
 * filtering happens after matching, as in MFS, so `art` in `artart art`
 * matches only the last word. */
export function literalMatches(
  text: string,
  query: string,
  options: { caseStrict: boolean; wholeWord: boolean },
  limit: number,
): Array<[number, number]> {
  const sensitive = options.caseStrict || UPPERCASE.test(query);
  const pattern = new RegExp(escapeRegExp(query), sensitive ? 'gu' : 'giu');
  const found: Array<[number, number]> = [];
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    if (options.wholeWord) {
      const before = start > 0 ? String.fromCodePoint(text.codePointAt(previousCodePointIndex(text, start))!) : undefined;
      const after = end < text.length ? String.fromCodePoint(text.codePointAt(end)!) : undefined;
      if (isWordCharacter(before) || isWordCharacter(after)) continue;
    }
    found.push([start, end]);
    if (found.length >= limit) break;
  }
  return found;
}

function previousCodePointIndex(text: string, index: number): number {
  const low = text.charCodeAt(index - 1);
  if (index >= 2 && low >= 0xdc00 && low <= 0xdfff) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) return index - 2;
  }
  return index - 1;
}

/** Overlapping or touching ranges become one, as in MFS `_merge_ranges`. */
function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

const LINE_BREAK = /\r\n|\r|\n/g;

function pdfPageMarkers(text: string): Array<{ line: number; page: number }> {
  const markers: Array<{ line: number; page: number }> = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const marker = line.match(/stashbase-pdf-pages?:\s*(\d+)(?:\s*-\s*(\d+))?/i);
    const pageHeading = line.match(/^#{1,6}\s+Page\s+(\d+)\b/i);
    const page = marker ? Number(marker[1]) : pageHeading ? Number(pageHeading[1]) : NaN;
    if (Number.isFinite(page) && page > 0) markers.push({ line: i + 1, page });
  }
  return markers;
}

function pdfPageForLine(markers: readonly { line: number; page: number }[], line: number): number | undefined {
  let page: number | undefined;
  for (const marker of markers) {
    if (marker.line > line) break;
    page = marker.page;
  }
  return page;
}

/** Split matches into 1-based lines with line-relative UTF-16 ranges. Lines
 * end at `\n`, `\r\n` or `\r`, like Python `bytes.splitlines`. The count is
 * taken before snippets drop ranges outside their window. */
function matchesByLine(
  text: string,
  ranges: Array<[number, number]>,
  includePdfPages: boolean,
  sourceLines?: readonly number[],
): { matches: KeywordHitFile['matches']; count: number } {
  const lines: Array<{ start: number; end: number }> = [];
  let offset = 0;
  for (const lineBreak of text.matchAll(LINE_BREAK)) {
    lines.push({ start: offset, end: lineBreak.index });
    offset = lineBreak.index + lineBreak[0].length;
  }
  if (offset < text.length || lines.length === 0) lines.push({ start: offset, end: text.length });

  const byLine = new Map<number, Array<[number, number]>>();
  let index = 0;
  for (const [start, end] of ranges) {
    while (index < lines.length - 1 && lines[index]!.end < start && lines[index + 1]!.start <= start) index += 1;
    for (let line = index; line < lines.length && lines[line]!.start < end; line += 1) {
      const { start: lineStart, end: lineEnd } = lines[line]!;
      if (start >= lineEnd || end <= lineStart) continue;
      const list = byLine.get(line) ?? [];
      list.push([Math.max(start, lineStart) - lineStart, Math.min(end, lineEnd) - lineStart]);
      byLine.set(line, list);
    }
  }
  const pageMarkers = includePdfPages ? pdfPageMarkers(text) : null;
  let count = 0;
  const matches = [...byLine.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([line, lineRanges]) => {
      count += lineRanges.length;
      const reportedLine = sourceLines?.[line] ?? (line + 1);
      const item = snippet(reportedLine, text.slice(lines[line]!.start, lines[line]!.end), lineRanges);
      if (!pageMarkers) return item;
      const pdfPage = pdfPageForLine(pageMarkers, line + 1);
      return pdfPage == null ? item : { ...item, pdfPage };
    });
  return { matches, count };
}

/** A window of at most 240 characters around the first range. */
function snippet(line: number, text: string, ranges: Array<[number, number]>): KeywordHitFile['matches'][number] {
  let windowStart = 0;
  if (text.length > SNIPPET_MAX_CHARS && ranges.length > 0) {
    windowStart = Math.max(0, Math.min(text.length - SNIPPET_MAX_CHARS, (ranges[0]?.[0] ?? 0) - Math.floor(SNIPPET_MAX_CHARS / 3)));
  }
  const windowEnd = Math.min(text.length, windowStart + SNIPPET_MAX_CHARS);
  const leading = windowStart > 0 ? '…' : '';
  const trailing = windowEnd < text.length ? '…' : '';
  const shown = leading + text.slice(windowStart, windowEnd) + trailing;
  return {
    line,
    text: shown,
    ranges: ranges.flatMap(([start, end]) => {
      const localStart = start - windowStart + leading.length;
      const localEnd = end - windowStart + leading.length;
      if (localEnd <= leading.length || localStart >= shown.length - trailing.length) return [];
      return [[Math.max(leading.length, localStart), Math.min(shown.length - trailing.length, localEnd)] as [number, number]];
    }),
  };
}

/** UTF-16 code unit ranked so that string order equals UTF-8 byte order
 * (MFS sorts documents by their UTF-8 path): surrogates, which encode code
 * points above U+FFFF, rank after U+E000–U+FFFF. */
function codePointRank(unit: number): number {
  if (unit < 0xd800) return unit;
  return unit <= 0xdfff ? unit + 0x2000 : unit - 0x800;
}

/** Compare as UTF-8 bytes without encoding: sorting 10,000 paths by
 * encoding each pair blocked the event loop for about 45 ms. */
function compareBytes(left: string, right: string): number {
  if (left === right) return 0;
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const a = left.charCodeAt(index);
    const b = right.charCodeAt(index);
    if (a !== b) return codePointRank(a) - codePointRank(b);
  }
  return left.length - right.length;
}

async function candidates(
  folderRoot: string,
  query: string,
  options: ExactSearchOptions,
): Promise<{
  list: Candidate[];
  fileMatches?: ProjectFileMatch[];
  unreadable: boolean;
  derivedFiles: Set<string> | null;
  unOcredImages: number;
  unsupportedFiles: number;
}> {
  options.signal?.throwIfAborted();
  const unreadableDirectories: string[] = [];
  const owner = filesystemPath.absolute(folderRoot);
  const prefix = options.pathPrefix ? await filesystemPath.relativeAsync(owner, options.pathPrefix) : '';
  options.signal?.throwIfAborted();
  if (prefix === null) throw new Error('Search scope is outside the bound folder.');
  const scopePrefix = prefix ? `${await filesystemPath.canonicalRelativeAsync(owner, prefix)}/` : '';
  options.signal?.throwIfAborted();
  const extensions = options.extensions?.map((extension) => extension.toLowerCase());
  // A nested registered project owns its own files.
  const nested = (await registeredFolderRootsAsync()).filter((root) => !filesystemPath.equal(root, owner) && filesystemPath.contains(owner, root));
  options.signal?.throwIfAborted();
  const includeFileMatches = options.includeFileMatches === true;
  const paths = await collectSourceCandidates(
    owner,
    includeFileMatches ? (name) => !isDerivedNoteName(name) : isSearchableCandidateName,
    (directory) => { unreadableDirectories.push(directory.path); },
    options.signal,
  );
  options.signal?.throwIfAborted();
  // Only an unreadable folder this search would have read leaves it
  // incomplete: one inside the scope or above it, outside nested projects.
  const unreadable = unreadableDirectories.some((directory) => {
    if (nested.some((root) => filesystemPath.contains(root, directory))) return false;
    if (!scopePrefix) return true;
    const relative = `${path.relative(owner, directory).replace(/\\/g, '/')}/`;
    return relative.startsWith(scopePrefix) || scopePrefix.startsWith(relative);
  });
  const list: Candidate[] = [];
  const fileMatchCandidates: ProjectFileMatch[] = [];
  const needsDerivedSnapshot = paths.some((absolute) => isConvertibleSource(absolute));
  const derivedFiles = needsDerivedSnapshot
    ? await existingDerivedFileNamesAsync()
    : null;
  options.signal?.throwIfAborted();
  let unOcredImages = 0;
  let unsupportedFiles = 0;
  const maybeYield = createEventLoopYielder();
  for (const rawAbsolute of paths) {
    options.signal?.throwIfAborted();
    const wait = maybeYield();
    if (wait) {
      await wait;
      options.signal?.throwIfAborted();
    }
    const absolute = filesystemPath.absolute(rawAbsolute);
    const relative = path.relative(owner, rawAbsolute).replace(/\\/g, '/');
    if (!relative || relative.startsWith('../')) continue;
    // Scope filters apply before any budget is spent.
    if (scopePrefix && !relative.startsWith(scopePrefix)) continue;
    if (extensions && !extensions.some((extension) => relative.toLowerCase().endsWith(extension))) continue;
    if (nested.some((root) => filesystemPath.contains(root, absolute))) continue;
    if (options.excludePath?.(absolute)) continue;
    if (includeFileMatches) {
      fileMatchCandidates.push({ fileName: absolute, folder: owner, path: relative });
    }
    // Filename matching covers all visible project files; content search
    // reads only searchable, retrieval-eligible sources.
    if (includeFileMatches && !isSearchableCandidateName(rawAbsolute)) {
      unsupportedFiles += 1;
      continue;
    }
    if (!isRetrievalEligiblePath(relative)) continue;
    // Standalone images are only OCR'd on demand; skip un-OCR'd images in O(1)
    // before stat calls so photo/asset drives never slow search.
    if (isImageFile(rawAbsolute) && !derivedFiles?.has(path.basename(derivedNoteFor(rawAbsolute)))) {
      unOcredImages += 1;
      continue;
    }
    const kind: Candidate['kind'] = isConvertibleSource(rawAbsolute)
      ? 'convertible'
      : isSpreadsheetFile(rawAbsolute)
        ? 'spreadsheet'
        : isDelimitedTextFile(rawAbsolute)
          ? 'delimited'
          : 'direct';
    list.push({ relative, absolute: rawAbsolute, kind });
  }
  options.signal?.throwIfAborted();
  list.sort((left, right) => compareBytes(left.relative, right.relative));
  const fileMatches = includeFileMatches
    ? rankFilePaths(fileMatchCandidates, (item) => item.path, query, { limit: options.fileMatchLimit ?? 20 })
    : undefined;
  return { list, fileMatches, unreadable, derivedFiles, unOcredImages, unsupportedFiles };
}

interface ReadScratch {
  buffer: Buffer;
}

/** Read at most `maximum` bytes of `file`, with its full size.
 *  Reuses a per-search scratch buffer so scanning thousands of files does not
 *  allocate one Buffer per file and spike RSS with uncollected garbage. Callers
 *  must decode or copy `bytes` before the next read using the same scratch. */
async function readBounded(
  file: string,
  maximum: number,
  scratch: ReadScratch,
): Promise<{ bytes: Buffer; cut: boolean; size: number }> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maximum);
    if (scratch.buffer.length < length) {
      scratch.buffer = Buffer.allocUnsafe(length);
    }
    const bytes = scratch.buffer;
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(bytes, read, length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return { bytes: bytes.subarray(0, read), cut: size > maximum, size };
  } finally {
    await handle.close();
  }
}

/** Drop a UTF-8 character split by a byte limit. */
function trimPartialCharacter(bytes: Buffer): Buffer {
  let end = bytes.length;
  let continuation = 0;
  while (end > 0 && continuation < 3 && (bytes[end - 1]! & 0xc0) === 0x80) { end -= 1; continuation += 1; }
  if (end === 0) return bytes;
  const lead = bytes[end - 1]!;
  const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return expected > continuation + 1 ? bytes.subarray(0, end - 1) : bytes;
}

type SearchableText = {
  text: string | null;
  cut: boolean;
  used: number;
  sourceLines?: readonly number[];
};

type SearchableSkipKind = 'unprepared' | 'too_large' | 'decode_error' | 'empty_file';
type SearchableOutcome =
  | { kind: 'ok'; value: SearchableText }
  | { kind: 'skip'; reason: SearchableSkipKind };

const HAS_TEXT = /\S/u;

/** Cut a projection to the bytes the budget still allows, as MFS's grep read did. */
function withinBudget(
  text: string,
  limit: number,
  sourceLines?: readonly number[],
): SearchableOutcome {
  if (!HAS_TEXT.test(text)) return { kind: 'skip', reason: 'empty_file' };
  const length = Buffer.byteLength(text, 'utf8');
  if (length <= limit) return { kind: 'ok', value: { text, cut: false, used: length, ...(sourceLines ? { sourceLines } : {}) } };
  return {
    kind: 'ok',
    value: {
      text: trimPartialCharacter(Buffer.from(text, 'utf8').subarray(0, limit)).toString('utf8'),
      cut: true,
      used: limit,
      ...(sourceLines ? { sourceLines } : {}),
    },
  };
}

/** The searchable text of one source, or a classified skip reason when MFS
 * would not have indexed it (unsupported, too large, undecodable, not prepared, empty). */
async function searchableText(
  candidate: Candidate,
  remaining: number,
  scratch: ReadScratch,
): Promise<SearchableOutcome> {
  const limit = Math.min(GREP_BUDGET.maxFileBytes, remaining);
  if (candidate.kind === 'convertible') {
    const prepared = await currentPreparedTextPathAsync(candidate.absolute, candidate.absolute);
    if (!prepared) return { kind: 'skip', reason: 'unprepared' };
    if (/\.html?$/i.test(prepared)) {
      // DOCX: the projection is the body text of the prepared HTML, retaining
      // original prepared-HTML line numbers so read_file offsets match.
      const { bytes, size } = await readBounded(prepared, MAX_INDEXABLE_BYTES, scratch);
      if (size === 0) return { kind: 'skip', reason: 'empty_file' };
      if (size > MAX_INDEXABLE_BYTES) return { kind: 'skip', reason: 'too_large' };
      const extracted = htmlToPlaintextWithLines(bytes.toString('utf8'));
      return withinBudget(extracted.text, limit, extracted.sourceLines);
    }
    // Prepared Markdown is the projection; read only what the budget allows.
    const { bytes, cut, size } = await readBounded(prepared, limit, scratch);
    if (size === 0) return { kind: 'skip', reason: 'empty_file' };
    if (size > MAX_INDEXABLE_BYTES) return { kind: 'skip', reason: 'too_large' };
    const text = (cut ? trimPartialCharacter(bytes) : bytes).toString('utf8');
    const hasText = HAS_TEXT.test(text);
    if (!hasText && !cut) return { kind: 'skip', reason: 'empty_file' };
    return { kind: 'ok', value: { text: hasText ? text : null, cut, used: bytes.length } };
  }
  if (candidate.kind === 'delimited') {
    const { bytes, cut, size } = await readBounded(candidate.absolute, limit, scratch);
    if (size === 0) return { kind: 'skip', reason: 'empty_file' };
    const slice = cut ? trimPartialCharacter(bytes) : bytes;
    let text: string;
    try {
      text = decodeDirectTextBytes(candidate.relative, slice);
    } catch {
      // Count the bytes we scanned and warn that this table could not be searched.
      return { kind: 'ok', value: { text: null, cut: true, used: bytes.length } };
    }
    const hasText = HAS_TEXT.test(text);
    if (!hasText && !cut) return { kind: 'skip', reason: 'empty_file' };
    return { kind: 'ok', value: { text: hasText ? text : null, cut, used: bytes.length } };
  }
  // Direct text: MFS limited the decoded text. Legacy UTF-16 and
  // Windows-1252 exports decode to between half and three times their size.
  const { bytes, size } = await readBounded(candidate.absolute, 2 * MAX_INDEXABLE_BYTES, scratch);
  if (size === 0) return { kind: 'skip', reason: 'empty_file' };
  if (size > 2 * MAX_INDEXABLE_BYTES) return { kind: 'skip', reason: 'too_large' };
  let text: string;
  try {
    text = decodeDirectTextBytes(candidate.relative, bytes);
  } catch {
    return { kind: 'skip', reason: 'decode_error' };
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_INDEXABLE_BYTES) return { kind: 'skip', reason: 'too_large' };
  if (detectFormat(candidate.relative) === 'html') {
    const extracted = htmlToPlaintextWithLines(text);
    return withinBudget(extracted.text, limit, extracted.sourceLines);
  }
  return withinBudget(text, limit);
}

export async function grepFolder(query: string, folderRoot: string, options: ExactSearchOptions): Promise<ExactSearchResult> {
  options.signal?.throwIfAborted();
  const text = query.trim();
  if (!text) return { files: [], totalMatches: 0, truncated: false };
  const { list, fileMatches, unreadable, derivedFiles, unOcredImages, unsupportedFiles } = await candidates(folderRoot, text, options);
  options.signal?.throwIfAborted();
  const files: KeywordHitFile[] = [];
  const readLineByMatch = new Map<KeywordHitFile['matches'][number], number>();
  let truncated = unreadable;
  let truncatedBy: ExactSearchDiagnostics['truncatedBy'] = unreadable ? 'unreadable_dir' : undefined;
  let bytesRead = 0;
  let matchesSeen = 0;
  let documentsSeen = 0;
  const skippedByReason: Partial<Record<PreparedTextUnavailableReason, number>> = {};
  const sampleSkippedPaths: Array<{ path: string; reason: PreparedTextUnavailableReason }> = [];
  let skippedUnpreparedTotal = 0;
  const skippedOther = {
    too_large: 0,
    decode_error: 0,
    empty_file: 0,
    un_ocred_images: unOcredImages,
    unsupported_files: unsupportedFiles,
  };
  const scratch: ReadScratch = { buffer: Buffer.allocUnsafe(0) };
  const maybeYield = createEventLoopYielder(8);
  for (const candidate of list) {
    options.signal?.throwIfAborted();
    const wait = maybeYield();
    if (wait) {
      await wait;
      options.signal?.throwIfAborted();
    }
    // With no bytes left, a prepared source would read as empty; stop here
    // so the result is reported as incomplete.
    if (bytesRead >= GREP_BUDGET.maxBytes) {
      truncated = true;
      truncatedBy ??= 'max_bytes';
      break;
    }
    if (candidate.kind === 'spreadsheet') {
      if (documentsSeen >= GREP_BUDGET.maxDocuments) {
        truncated = true;
        truncatedBy ??= 'max_documents';
        break;
      }
      const limit = Math.min(MAX_INDEXABLE_BYTES, GREP_BUDGET.maxBytes - bytesRead);
      let fileBytes: Buffer;
      let fileSize: number;
      try {
        const read = await readBounded(candidate.absolute, limit, scratch);
        options.signal?.throwIfAborted();
        if (read.size === 0) {
          skippedOther.empty_file += 1;
          continue;
        }
        if (read.cut) {
          truncated = true;
          truncatedBy ??= 'max_file_bytes';
          skippedOther.too_large += 1;
          continue;
        }
        fileBytes = Buffer.from(read.bytes);
        fileSize = read.size;
      } catch (error) {
        if (options.signal?.aborted) options.signal.throwIfAborted();
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          truncated = true;
          truncatedBy ??= 'unreadable_dir';
        }
        continue;
      }
      documentsSeen += 1;
      bytesRead += fileSize;
      const projected = await spreadsheetSearchRows(fileBytes, candidate.relative, text, options, GREP_BUDGET.maxMatches - matchesSeen);
      options.signal?.throwIfAborted();
      if (projected.truncated) {
        truncated = true;
        truncatedBy ??= 'max_file_bytes';
      }
      const fileMatches: KeywordHitFile['matches'] = [];
      let fileCount = 0;
      for (const entry of projected.rows) {
        const allowed = GREP_BUDGET.maxMatches - matchesSeen;
        if (allowed <= 0) {
          truncated = true;
          truncatedBy ??= 'max_matches';
          break;
        }
        const found = literalMatches(entry.text, text, options, allowed + 1);
        if (found.length > allowed) {
          truncated = true;
          truncatedBy ??= 'max_matches';
        }
        const kept = found.slice(0, allowed);
        if (kept.length === 0) continue;
        matchesSeen += kept.length;
        fileCount += kept.length;
        const matchEntry = { ...snippet(entry.row, entry.text, mergeRanges(kept)), sheet: entry.sheet, column: entry.column };
        if (entry.readLine != null) readLineByMatch.set(matchEntry, entry.readLine);
        fileMatches.push(matchEntry);
      }
      if (fileCount > 0) files.push({ path: candidate.relative, matches: fileMatches, totalMatches: fileCount });
      if (matchesSeen >= GREP_BUDGET.maxMatches) {
        truncated = true;
        truncatedBy ??= 'max_matches';
        break;
      }
      continue;
    }
    let outcome: SearchableOutcome;
    try {
      outcome = await searchableText(candidate, GREP_BUDGET.maxBytes - bytesRead, scratch);
      options.signal?.throwIfAborted();
    } catch (error) {
      if (options.signal?.aborted) options.signal.throwIfAborted();
      // A file removed since the listing is simply absent; any other read
      // failure leaves the result incomplete.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        truncated = true;
        truncatedBy ??= 'unreadable_dir';
      }
      continue;
    }
    if (outcome.kind === 'skip') {
      if (outcome.reason === 'unprepared') {
        if (!isImageFile(candidate.absolute)) {
          skippedUnpreparedTotal += 1;
          const derivedCandidate = preparedTextCandidatePath(candidate.absolute, candidate.relative);
          const derivedExists = Boolean(derivedCandidate && derivedFiles?.has(path.basename(derivedCandidate)));
          const gap = classifyUnpreparedSource(candidate.absolute, folderRoot, derivedExists);
          skippedByReason[gap.reason] = (skippedByReason[gap.reason] ?? 0) + 1;
          if (sampleSkippedPaths.length < 5) {
            sampleSkippedPaths.push({ path: candidate.relative, reason: gap.reason });
          }
        }
      } else {
        skippedOther[outcome.reason] += 1;
      }
      continue;
    }
    const source = outcome.value;
    if (documentsSeen >= GREP_BUDGET.maxDocuments) {
      truncated = true;
      truncatedBy ??= 'max_documents';
      break;
    }
    documentsSeen += 1;
    bytesRead += source.used;
    if (source.cut) {
      truncated = true;
      truncatedBy ??= 'max_file_bytes';
    }
    if (source.text !== null) {
      const allowed = GREP_BUDGET.maxMatches - matchesSeen;
      const found = literalMatches(source.text, text, options, allowed + 1);
      if (found.length > allowed) {
        truncated = true;
        truncatedBy ??= 'max_matches';
      }
      const kept = found.slice(0, allowed);
      matchesSeen += kept.length;
      if (kept.length > 0) {
        const { matches, count } = matchesByLine(
          source.text,
          mergeRanges(kept),
          candidate.kind === 'convertible' && /\.pdf$/i.test(candidate.relative),
          source.sourceLines,
        );
        if (count > 0) files.push({ path: candidate.relative, matches, totalMatches: count });
      }
    }
    if (matchesSeen >= GREP_BUDGET.maxMatches) {
      truncated = true;
      truncatedBy ??= 'max_matches';
      break;
    }
  }
  options.signal?.throwIfAborted();
  files.sort((left, right) => compareBytes(left.path, right.path));
  const diagnostics: ExactSearchDiagnostics = {
    scannedFiles: documentsSeen,
    ...(truncatedBy ? { truncatedBy } : {}),
    skippedUnpreparedTotal,
    skippedByReason,
    sampleSkippedPaths,
    skippedOther,
  };
  return {
    files,
    ...(fileMatches && fileMatches.length > 0 ? { fileMatches } : {}),
    ...(readLineByMatch.size > 0 ? { readLineByMatch } : {}),
    ...(skippedUnpreparedTotal > 0 ? { skippedUnpreparedCount: skippedUnpreparedTotal } : {}),
    diagnostics,
    totalMatches: files.reduce((sum, file) => sum + file.totalMatches, 0),
    truncated,
  };
}
