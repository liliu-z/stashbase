/**
 * Keyword search in Node, without an index.
 *
 * Searches direct text sources from disk (HTML flattened by
 * `htmlToPlaintext`) and the current, complete prepared Markdown of PDF/DOCX
 * sources. Supports quoted exact phrases, multi-term same-document AND,
 * smart case, whole word, per-file match quotas, and bounded work.
 */
import fs from 'node:fs';
import path from 'node:path';
import { rankFilePaths } from '../../shared/file-match.ts';
import { RUNTIME_BUDGETS } from '../../shared/runtime-budgets.ts';
import { collectSourceCandidates } from '../source-walk.ts';
import { classifyUnpreparedSource, currentPreparedTextPathAsync, preparedTextCandidatePath } from '../conversion-dispatch.ts';
import { existingDerivedFileNamesAsync } from '../derived-store.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { registeredFolderRootsAsync } from '../folder.ts';
import {
  detectFormat,
  isConvertibleSource,
  isDelimitedTextFile,
  isDerivedNoteName,
  isGenericTextSearchCandidate,
  isOnDemandDerivedSource,
  isPptxFile,
  isSearchableCandidateName,
  isSpreadsheetFile,
  supportsDerivedNote,
} from '../format.ts';
import { htmlToPlaintextWithLines } from '../html-plaintext.ts';
import { createEventLoopYielder, isRetrievalEligiblePath, MAX_INDEXABLE_BYTES } from '../indexable.ts';
import { pptxSearchLines } from '../pptx-preview.ts';
import {
  cachedCompleteSpreadsheetByStat,
  searchCachedSpreadsheetWorkbook,
  spreadsheetSearchRows,
} from '../spreadsheet-preview.ts';
import type { PreparedTextUnavailableReason } from '../../shared/protocols/http/telemetry.ts';
import type { KeywordHitFile, ProjectFileMatch } from '../../shared/search-results.ts';
import { decodeDirectTextBytes, decodeLegacyTextBytes, decodeTextSnapshotBytes } from '../text-decoding.ts';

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
  /** Overall wall-clock budget in milliseconds before returning partial hits. */
  maxElapsedMs?: number;
  /** Maximum number of cache-miss spreadsheets parsed on demand in one search. */
  maxUncachedSpreadsheets?: number;
  /** Maximum cumulative bytes of cache-miss spreadsheets parsed on demand in one search. */
  maxUncachedSpreadsheetBytes?: number;
  /** Maximum unrecognized (`generic`) files probed during second-pass UTF-8 text search. */
  genericMaxDocuments?: number;
  /** Maximum cumulative bytes read during second-pass generic UTF-8 text search. */
  genericMaxBytes?: number;
}

export interface ExactSearchDiagnostics {
  scannedFiles: number;
  truncatedBy?: 'max_bytes' | 'max_documents' | 'max_matches' | 'max_file_bytes' | 'unreadable_dir' | 'timeout';
  skippedUnpreparedTotal: number;
  skippedByReason: Partial<Record<PreparedTextUnavailableReason, number>>;
  sampleSkippedPaths: Array<{ path: string; reason: PreparedTextUnavailableReason }>;
  skippedOther: {
    too_large: number;
    decode_error: number;
    empty_file: number;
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

export const GREP_BUDGET = RUNTIME_BUDGETS.search;

const SNIPPET_MAX_CHARS = 240;

interface Candidate {
  relative: string;
  absolute: string;
  kind: 'direct' | 'convertible' | 'on-demand-derived' | 'delimited' | 'spreadsheet' | 'presentation' | 'generic-text';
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

interface ParsedSearchQuery {
  /** Original trimmed query (or unquoted single phrase when wrapped in quotes). */
  exactPhrase: string;
  /** True when the user explicitly quoted phrases (`"..."`). */
  hasQuotes: boolean;
  /** Distinct AND terms parsed from quoted phrases and whitespace-separated tokens. */
  terms: string[];
}

/** Parse quoted phrases (`"exact phrase"`) and whitespace-separated AND terms.
 *  A single unquoted token or a single quoted phrase has `terms.length === 1`. */
function parseSearchQuery(raw: string): ParsedSearchQuery {
  const trimmed = raw.trim();
  const terms: string[] = [];
  let hasQuotes = false;
  const seen = new Set<string>();
  const tokenPattern = /"([^"]+)"|(\S+)/gu;
  for (const match of trimmed.matchAll(tokenPattern)) {
    const quoted = match[1];
    const bare = match[2];
    if (quoted !== undefined) hasQuotes = true;
    const value = (quoted ?? bare ?? '').trim();
    if (!value) continue;
    // Uppercase tokens are case-sensitive even in smart-case mode.
    if (!seen.has(value)) {
      seen.add(value);
      terms.push(value);
    }
  }
  const exactPhrase = hasQuotes && terms.length === 1 ? terms[0]! : trimmed;
  return {
    exactPhrase,
    hasQuotes,
    terms: terms.length > 0 ? terms : [trimmed],
  };
}

/** Match a literal phrase, optionally tolerating PDF soft line-wraps and
 *  hyphenation (`foo-\nbar` / `foo\nbar`) across whitespace in the phrase. */
function phraseMatches(
  text: string,
  phrase: string,
  options: { caseStrict: boolean; wholeWord: boolean; softLineBreaks?: boolean },
  limit: number,
): Array<[number, number]> {
  if (!options.softLineBreaks || !/\s/u.test(phrase)) {
    return literalMatches(text, phrase, options, limit);
  }
  const parts = phrase.trim().split(/\s+/u).filter(Boolean).map(escapeRegExp);
  if (parts.length <= 1) return literalMatches(text, phrase, options, limit);
  const sensitive = options.caseStrict || UPPERCASE.test(phrase);
  const pattern = new RegExp(parts.join('(?:-?\\r?\\n[ \\t]*|[ \\t]+)'), sensitive ? 'gu' : 'giu');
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

/** Find matches for a parsed query in one document:
 *  - Single-term or exact-phrase match wins first (preserving single highlight spans).
 *  - Multi-term queries fall back to same-document AND across all terms,
 *    prioritizing lines where multiple terms co-occur. */
function documentQueryMatches(
  text: string,
  parsed: ParsedSearchQuery,
  options: { caseStrict: boolean; wholeWord: boolean; softLineBreaks?: boolean },
  limit: number,
): { ranges: Array<[number, number]>; more: boolean } {
  if (parsed.terms.length <= 1) {
    const found = phraseMatches(text, parsed.exactPhrase, options, limit + 1);
    return { ranges: found.slice(0, limit), more: found.length > limit };
  }
  if (!parsed.hasQuotes) {
    const exact = phraseMatches(text, parsed.exactPhrase, options, limit + 1);
    if (exact.length > 0) {
      return { ranges: exact.slice(0, limit), more: exact.length > limit };
    }
  }
  // Multi-term AND: every term must occur at least once in this document.
  const perTerm: Array<Array<[number, number]>> = [];
  let anyMore = false;
  for (const term of parsed.terms) {
    const hits = phraseMatches(text, term, options, limit + 1);
    if (hits.length === 0) return { ranges: [], more: false };
    if (hits.length > limit) anyMore = true;
    perTerm.push(hits.slice(0, limit));
  }
  // Rank lines that contain multiple distinct terms ahead of single-term lines.
  const lineStarts: number[] = [0];
  for (const br of text.matchAll(LINE_BREAK)) {
    lineStarts.push(br.index + br[0].length);
  }
  const lineIndexOf = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const lineTermSet = new Map<number, Set<number>>();
  const lineRanges = new Map<number, Array<[number, number]>>();
  perTerm.forEach((hits, termIdx) => {
    for (const range of hits) {
      const lineIdx = lineIndexOf(range[0]);
      let termsOnLine = lineTermSet.get(lineIdx);
      if (!termsOnLine) {
        termsOnLine = new Set();
        lineTermSet.set(lineIdx, termsOnLine);
      }
      termsOnLine.add(termIdx);
      let list = lineRanges.get(lineIdx);
      if (!list) {
        list = [];
        lineRanges.set(lineIdx, list);
      }
      list.push(range);
    }
  });
  const orderedLines = [...lineRanges.keys()].sort((a, b) => (
    (lineTermSet.get(b)?.size ?? 0) - (lineTermSet.get(a)?.size ?? 0) || a - b
  ));
  // Ensure at least one representative line per distinct term is included
  // before filling remaining slots, so one high-frequency term never crowds out
  // evidence for the other query terms in the same document.
  const pickedLines: number[] = [];
  const pickedSet = new Set<number>();
  const coveredTerms = new Set<number>();
  for (const lineIdx of orderedLines) {
    const termsOnLine = lineTermSet.get(lineIdx);
    if (!termsOnLine) continue;
    let coversNew = false;
    for (const t of termsOnLine) {
      if (!coveredTerms.has(t)) coversNew = true;
    }
    if (coversNew) {
      pickedLines.push(lineIdx);
      pickedSet.add(lineIdx);
      for (const t of termsOnLine) coveredTerms.add(t);
      if (coveredTerms.size >= parsed.terms.length) break;
    }
  }
  for (const lineIdx of orderedLines) {
    if (!pickedSet.has(lineIdx)) pickedLines.push(lineIdx);
  }
  const selected: Array<[number, number]> = [];
  for (const lineIdx of pickedLines) {
    const mergedLine = mergeRanges(lineRanges.get(lineIdx) ?? []);
    for (const range of mergedLine) {
      if (selected.length >= limit) {
        anyMore = true;
        break;
      }
      selected.push(range);
    }
    if (selected.length >= limit && anyMore) break;
  }
  selected.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { ranges: selected, more: anyMore };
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

const TRANSCRIPT_TIMESTAMP_RE = /^\[(?:(\d+):)?(\d{2}):(\d{2})\]\s/u;

function transcriptTimestampMarkers(text: string): Array<{ line: number; timestampMs: number }> {
  const markers: Array<{ line: number; timestampMs: number }> = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = TRANSCRIPT_TIMESTAMP_RE.exec(lines[i]!);
    if (!match) continue;
    const hours = match[1] ? Number(match[1]) : 0;
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    if (Number.isFinite(hours) && Number.isFinite(minutes) && Number.isFinite(seconds)) {
      markers.push({ line: i + 1, timestampMs: (hours * 3600 + minutes * 60 + seconds) * 1000 });
    }
  }
  return markers;
}

function transcriptTimestampForLine(markers: readonly { line: number; timestampMs: number }[], line: number): number | undefined {
  let timestampMs: number | undefined;
  for (const marker of markers) {
    if (marker.line > line) break;
    timestampMs = marker.timestampMs;
  }
  return timestampMs;
}

/** Split matches into 1-based lines with line-relative UTF-16 ranges. Lines
 * end at `\n`, `\r\n` or `\r`, like Python `bytes.splitlines`. The count is
 * taken before snippets drop ranges outside their window. */
function matchesByLine(
  text: string,
  ranges: Array<[number, number]>,
  includePdfPages: boolean,
  sourceLines?: readonly number[],
  includeTranscriptTimestamps = false,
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
  const timeMarkers = includeTranscriptTimestamps ? transcriptTimestampMarkers(text) : null;
  let count = 0;
  const matches = [...byLine.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([line, lineRanges]) => {
      count += lineRanges.length;
      const reportedLine = sourceLines?.[line] ?? (line + 1);
      const item = snippet(reportedLine, text.slice(lines[line]!.start, lines[line]!.end), lineRanges);
      if (pageMarkers) {
        const pdfPage = pdfPageForLine(pageMarkers, line + 1);
        if (pdfPage != null) return { ...item, pdfPage };
      }
      if (timeMarkers) {
        const timestampMs = transcriptTimestampForLine(timeMarkers, line + 1);
        if (timestampMs != null) return { ...item, timestampMs };
      }
      return item;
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
  genericList: Candidate[];
  fileMatches?: ProjectFileMatch[];
  unreadable: boolean;
  derivedFiles: Set<string> | null;
  unsupportedFiles: number;
}> {
  options.signal?.throwIfAborted();
  const unreadableDirectories: string[] = [];
  const owner = filesystemPath.absolute(folderRoot);
  const prefix = options.pathPrefix ? await filesystemPath.relativeAsync(owner, options.pathPrefix) : '';
  options.signal?.throwIfAborted();
  if (prefix === null) throw new Error('Search scope is outside the bound folder.');
  // The scope names one folder or one file.
  const scopePath = prefix ? await filesystemPath.canonicalRelativeAsync(owner, prefix) : '';
  const scopePrefix = scopePath ? `${scopePath}/` : '';
  options.signal?.throwIfAborted();
  const extensions = options.extensions?.map((extension) => extension.toLowerCase());
  const allowGenericFallback = !extensions;
  // A nested registered project owns its own files.
  const nested = (await registeredFolderRootsAsync()).filter((root) => !filesystemPath.equal(root, owner) && filesystemPath.contains(owner, root));
  options.signal?.throwIfAborted();
  const includeFileMatches = options.includeFileMatches === true;
  const paths = await collectSourceCandidates(
    owner,
    includeFileMatches
      ? (name) => !isDerivedNoteName(name)
      : allowGenericFallback
        ? (name) => !isDerivedNoteName(name) && (isSearchableCandidateName(name) || isGenericTextSearchCandidate(name))
        : isSearchableCandidateName,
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
  const genericList: Candidate[] = [];
  const fileMatchCandidates: ProjectFileMatch[] = [];
  const needsDerivedSnapshot = paths.some((absolute) => supportsDerivedNote(absolute));
  const derivedFiles = needsDerivedSnapshot
    ? await existingDerivedFileNamesAsync()
    : null;
  options.signal?.throwIfAborted();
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
    if (scopePrefix && relative !== scopePath && !relative.startsWith(scopePrefix)) continue;
    if (extensions && !extensions.some((extension) => relative.toLowerCase().endsWith(extension))) continue;
    if (nested.some((root) => filesystemPath.contains(root, absolute))) continue;
    if (options.excludePath?.(absolute)) continue;
    if (includeFileMatches) {
      fileMatchCandidates.push({ fileName: absolute, folder: owner, path: relative });
    }
    // Filename matching covers all visible project files; content search
    // reads registered sources in phase 1 and falls back to bounded UTF-8
    // sniffing for non-binary generic files in phase 2.
    if (isSearchableCandidateName(rawAbsolute)) {
      if (!isRetrievalEligiblePath(relative)) continue;
      const kind: Candidate['kind'] = isConvertibleSource(rawAbsolute)
        ? 'convertible'
        : isOnDemandDerivedSource(rawAbsolute)
          ? 'on-demand-derived'
          : isSpreadsheetFile(rawAbsolute)
            ? 'spreadsheet'
            : isPptxFile(rawAbsolute)
              ? 'presentation'
              : isDelimitedTextFile(rawAbsolute)
                ? 'delimited'
                : 'direct';
      list.push({ relative, absolute: rawAbsolute, kind });
      continue;
    }
    if (allowGenericFallback && isGenericTextSearchCandidate(rawAbsolute)) {
      if (!isRetrievalEligiblePath(relative)) continue;
      genericList.push({ relative, absolute: rawAbsolute, kind: 'generic-text' });
      continue;
    }
    if (includeFileMatches) {
      unsupportedFiles += 1;
    }
  }
  options.signal?.throwIfAborted();
  list.sort((left, right) => compareBytes(left.relative, right.relative));
  genericList.sort((left, right) => compareBytes(left.relative, right.relative));
  const fileMatches = includeFileMatches
    ? rankFilePaths(fileMatchCandidates, (item) => item.path, query, { limit: options.fileMatchLimit ?? 20 })
    : undefined;
  return { list, genericList, fileMatches, unreadable, derivedFiles, unsupportedFiles };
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
  decodeError?: true;
  sourceLines?: readonly number[];
};

type SearchableSkipKind = 'unprepared' | 'not_transcribed' | 'too_large' | 'decode_error' | 'empty_file' | 'unsupported_binary';
type SearchableOutcome =
  | { kind: 'ok'; value: SearchableText }
  | { kind: 'skip'; reason: SearchableSkipKind };

const HAS_TEXT = /\S/u;

/** Sniff the leading bytes of an unrecognized (`generic`) file before reading
 *  the rest so unknown binary formats are rejected in O(1) without allocating
 *  megabytes. Validated strictly as UTF-8 with no binary control characters
 *  to stay consistent with `read_file`. */
async function readGenericTextCandidate(
  file: string,
  relative: string,
  remaining: number,
  scratch: ReadScratch,
): Promise<SearchableOutcome> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size === 0) return { kind: 'skip', reason: 'empty_file' };

    const sniffLength = Math.min(size, GREP_BUDGET.genericSniffBytes);
    if (scratch.buffer.length < sniffLength) {
      scratch.buffer = Buffer.allocUnsafe(sniffLength);
    }
    let headRead = 0;
    while (headRead < sniffLength) {
      const { bytesRead } = await handle.read(scratch.buffer, headRead, sniffLength - headRead, headRead);
      if (bytesRead === 0) break;
      headRead += bytesRead;
    }
    if (headRead === 0) return { kind: 'skip', reason: 'empty_file' };
    const head = scratch.buffer.subarray(0, headRead);
    if (head.includes(0)) return { kind: 'skip', reason: 'unsupported_binary' };
    const headSlice = size > headRead ? trimPartialCharacter(head) : head;
    let headText: string;
    try {
      headText = decodeTextSnapshotBytes(relative, headSlice);
    } catch {
      return { kind: 'skip', reason: 'unsupported_binary' };
    }

    if (size <= headRead) {
      return withinBudget(headText, Math.min(GREP_BUDGET.genericMaxFileBytes, remaining));
    }
    if (size > GREP_BUDGET.genericMaxFileBytes) {
      return { kind: 'skip', reason: 'too_large' };
    }
    const targetLength = Math.min(size, remaining);
    if (targetLength <= 0) {
      return { kind: 'skip', reason: 'too_large' };
    }
    if (targetLength <= headRead) {
      const sliced = trimPartialCharacter(head.subarray(0, targetLength)).toString('utf8');
      return {
        kind: 'ok',
        value: {
          text: HAS_TEXT.test(sliced) ? sliced : null,
          cut: true,
          used: targetLength,
        },
      };
    }
    if (scratch.buffer.length < targetLength) {
      const next = Buffer.allocUnsafe(targetLength);
      scratch.buffer.copy(next, 0, 0, headRead);
      scratch.buffer = next;
    }
    let totalRead = headRead;
    while (totalRead < targetLength) {
      const { bytesRead } = await handle.read(scratch.buffer, totalRead, targetLength - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    const fullBytes = scratch.buffer.subarray(0, totalRead);
    if (fullBytes.includes(0)) return { kind: 'skip', reason: 'unsupported_binary' };
    const cut = size > targetLength;
    const decodedSlice = cut ? trimPartialCharacter(fullBytes) : fullBytes;
    let text: string;
    try {
      text = decodeTextSnapshotBytes(relative, decodedSlice);
    } catch {
      return { kind: 'skip', reason: 'unsupported_binary' };
    }
    const hasText = HAS_TEXT.test(text);
    if (!hasText && !cut) return { kind: 'skip', reason: 'empty_file' };
    return {
      kind: 'ok',
      value: {
        text: hasText ? text : null,
        cut,
        used: totalRead,
      },
    };
  } finally {
    await handle.close();
  }
}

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
  if (candidate.kind === 'convertible' || candidate.kind === 'on-demand-derived') {
    const prepared = await currentPreparedTextPathAsync(candidate.absolute, candidate.absolute);
    if (!prepared) return { kind: 'skip', reason: candidate.kind === 'on-demand-derived' ? 'not_transcribed' : 'unprepared' };
    // All prepared sources (PDF, DOCX, and transcribed audio) are stored as clean Markdown.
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
      text = decodeTextSnapshotBytes(candidate.relative, slice);
    } catch (error) {
      if ((error as { code?: unknown }).code === 'UNSUPPORTED_ENCODING') {
        const legacy = decodeLegacyTextBytes(candidate.relative, bytes);
        if (legacy) {
          const hasText = HAS_TEXT.test(legacy.content);
          if (!hasText && !cut) return { kind: 'skip', reason: 'empty_file' };
          return { kind: 'ok', value: { text: hasText ? legacy.content : null, cut, used: bytes.length } };
        }
      }
      // Count the bytes we scanned and warn that this table could not be searched.
      return { kind: 'ok', value: { text: null, cut: true, decodeError: true, used: bytes.length } };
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
  const startedAt = performance.now();
  const maxElapsedMs = options.maxElapsedMs ?? GREP_BUDGET.maxElapsedMs;
  const maxUncachedSpreadsheets = options.maxUncachedSpreadsheets ?? GREP_BUDGET.maxUncachedSpreadsheets;
  const maxUncachedSpreadsheetBytes = options.maxUncachedSpreadsheetBytes ?? GREP_BUDGET.maxUncachedSpreadsheetBytes;
  const remainingElapsedMs = () => maxElapsedMs - (performance.now() - startedAt);
  const parsedQuery = parseSearchQuery(text);
  const preferExact = !parsedQuery.hasQuotes || parsedQuery.terms.length === 1;
  const { list, genericList, fileMatches, unreadable, derivedFiles, unsupportedFiles } = await candidates(folderRoot, text, options);
  options.signal?.throwIfAborted();
  const files: KeywordHitFile[] = [];
  const readLineByMatch = new Map<KeywordHitFile['matches'][number], number>();
  let truncated = unreadable;
  let truncatedBy: ExactSearchDiagnostics['truncatedBy'] = unreadable ? 'unreadable_dir' : undefined;
  let phase1Exhausted = false;
  let bytesRead = 0;
  let matchesSeen = 0;
  let documentsSeen = 0;
  let uncachedSpreadsheets = 0;
  let uncachedSpreadsheetBytes = 0;
  const skippedByReason: Partial<Record<PreparedTextUnavailableReason, number>> = {};
  const sampleSkippedPaths: Array<{ path: string; reason: PreparedTextUnavailableReason }> = [];
  let skippedUnpreparedTotal = 0;
  const skippedOther = {
    too_large: 0,
    decode_error: 0,
    empty_file: 0,
    unsupported_files: unsupportedFiles,
  };
  const scratch: ReadScratch = { buffer: Buffer.allocUnsafe(0) };
  const maybeYield = createEventLoopYielder(8);
  for (const candidate of list) {
    options.signal?.throwIfAborted();
    if (remainingElapsedMs() <= 0) {
      truncated = true;
      truncatedBy = 'timeout';
      phase1Exhausted = true;
      break;
    }
    const wait = maybeYield();
    if (wait) {
      await wait;
      options.signal?.throwIfAborted();
      if (remainingElapsedMs() <= 0) {
        truncated = true;
        truncatedBy = 'timeout';
        phase1Exhausted = true;
        break;
      }
    }
    // With no bytes left, a prepared source would read as empty; stop here
    // so the result is reported as incomplete.
    if (bytesRead >= GREP_BUDGET.maxBytes) {
      truncated = true;
      truncatedBy ??= 'max_bytes';
      phase1Exhausted = true;
      break;
    }
    if (candidate.kind === 'spreadsheet') {
      if (documentsSeen >= GREP_BUDGET.maxDocuments) {
        truncated = true;
        truncatedBy ??= 'max_documents';
        phase1Exhausted = true;
        break;
      }
      const limit = Math.min(MAX_INDEXABLE_BYTES, GREP_BUDGET.maxBytes - bytesRead);
      const perFileLimit = Math.min(GREP_BUDGET.maxMatchesPerFile, GREP_BUDGET.maxMatches - matchesSeen);
      let projected: { rows: Awaited<ReturnType<typeof spreadsheetSearchRows>>['rows']; truncated: boolean };
      let timedOut = false;
      try {
        const stat = await fs.promises.stat(candidate.absolute);
        options.signal?.throwIfAborted();
        if (stat.size === 0) {
          skippedOther.empty_file += 1;
          continue;
        }
        if (stat.size > limit) {
          truncated = true;
          truncatedBy ??= 'max_file_bytes';
          skippedOther.too_large += 1;
          continue;
        }
        const statKey = `${candidate.absolute}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        const cached = cachedCompleteSpreadsheetByStat(statKey);
        if (cached) {
          documentsSeen += 1;
          bytesRead += stat.size;
          projected = searchCachedSpreadsheetWorkbook(
            cached.workbook,
            candidate.relative,
            parsedQuery.exactPhrase,
            { ...options, preferExact },
            perFileLimit,
            parsedQuery.terms,
          );
        } else {
          if (
            uncachedSpreadsheets >= maxUncachedSpreadsheets ||
            uncachedSpreadsheetBytes + stat.size > maxUncachedSpreadsheetBytes
          ) {
            truncated = true;
            truncatedBy ??= 'max_bytes';
            continue;
          }
          const leftMs = remainingElapsedMs();
          if (leftMs <= 0) {
            truncated = true;
            truncatedBy = 'timeout';
            phase1Exhausted = true;
            break;
          }
          const read = await readBounded(candidate.absolute, limit, scratch);
          options.signal?.throwIfAborted();
          if (read.cut) {
            truncated = true;
            truncatedBy ??= 'max_file_bytes';
            skippedOther.too_large += 1;
            continue;
          }
          documentsSeen += 1;
          bytesRead += stat.size;
          uncachedSpreadsheets += 1;
          uncachedSpreadsheetBytes += read.bytes.length;
          const fileBytes = Buffer.from(read.bytes);
          const budgetController = new AbortController();
          const budgetTimer = setTimeout(
            () => budgetController.abort(new Error('Search time budget reached.')),
            Math.max(1, Math.ceil(leftMs)),
          );
          budgetTimer.unref?.();
          const parseSignal = options.signal
            ? AbortSignal.any([options.signal, budgetController.signal])
            : budgetController.signal;
          try {
            projected = await spreadsheetSearchRows(
              fileBytes,
              candidate.relative,
              parsedQuery.exactPhrase,
              {
                ...options,
                signal: parseSignal,
                statKey,
                preferExact,
                terms: parsedQuery.terms,
              },
              perFileLimit,
            );
          } catch (parseError) {
            if (budgetController.signal.aborted && !options.signal?.aborted) {
              timedOut = true;
            }
            throw parseError;
          } finally {
            clearTimeout(budgetTimer);
          }
        }
      } catch (error) {
        if (options.signal?.aborted) options.signal.throwIfAborted();
        if (timedOut) {
          truncated = true;
          truncatedBy = 'timeout';
          phase1Exhausted = true;
          break;
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          truncated = true;
          truncatedBy ??= 'unreadable_dir';
        }
        continue;
      }
      options.signal?.throwIfAborted();
      if (projected.truncated) {
        truncated = true;
        truncatedBy ??= projected.rows.length >= perFileLimit ? 'max_matches' : 'max_file_bytes';
      }
      const fileMatches: KeywordHitFile['matches'] = [];
      let fileCount = 0;
      for (const entry of projected.rows) {
        const allowed = Math.min(perFileLimit - fileCount, GREP_BUDGET.maxMatches - matchesSeen);
        if (allowed <= 0) {
          truncated = true;
          truncatedBy ??= 'max_matches';
          break;
        }
        const exactFound = preferExact ? literalMatches(entry.text, parsedQuery.exactPhrase, options, allowed + 1) : [];
        let kept: Array<[number, number]>;
        if (exactFound.length > 0) {
          if (exactFound.length > allowed) {
            truncated = true;
            truncatedBy ??= 'max_matches';
          }
          kept = exactFound.slice(0, allowed);
        } else {
          const termRanges: Array<[number, number]> = [];
          for (const term of parsedQuery.terms) {
            termRanges.push(...literalMatches(entry.text, term, options, allowed));
          }
          const merged = mergeRanges(termRanges);
          if (merged.length > allowed) {
            truncated = true;
            truncatedBy ??= 'max_matches';
          }
          kept = merged.slice(0, allowed);
        }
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
        phase1Exhausted = true;
        break;
      }
      continue;
    }
    if (candidate.kind === 'presentation') {
      if (documentsSeen >= GREP_BUDGET.maxDocuments) {
        truncated = true;
        truncatedBy ??= 'max_documents';
        phase1Exhausted = true;
        break;
      }
      const leftMs = remainingElapsedMs();
      if (leftMs <= 0) {
        truncated = true;
        truncatedBy = 'timeout';
        phase1Exhausted = true;
        break;
      }
      let projected: Awaited<ReturnType<typeof pptxSearchLines>>;
      const budgetController = new AbortController();
      const budgetTimer = setTimeout(
        () => budgetController.abort(new Error('Search time budget reached.')),
        Math.max(1, Math.ceil(leftMs)),
      );
      budgetTimer.unref?.();
      const parseSignal = options.signal
        ? AbortSignal.any([options.signal, budgetController.signal])
        : budgetController.signal;
      try {
        projected = await pptxSearchLines(candidate.absolute, candidate.relative, parseSignal);
        options.signal?.throwIfAborted();
      } catch (error) {
        if (options.signal?.aborted) options.signal.throwIfAborted();
        if (budgetController.signal.aborted) {
          truncated = true;
          truncatedBy = 'timeout';
          phase1Exhausted = true;
          break;
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          truncated = true;
          truncatedBy ??= 'unreadable_dir';
        }
        continue;
      } finally {
        clearTimeout(budgetTimer);
      }
      if (!projected) {
        skippedOther.decode_error += 1;
        continue;
      }
      if (projected.lines.length === 0) {
        skippedOther.empty_file += 1;
        continue;
      }
      const remainingBytes = GREP_BUDGET.maxBytes - bytesRead;
      if (projected.textBytes > remainingBytes) {
        truncated = true;
        truncatedBy ??= 'max_bytes';
        skippedOther.too_large += 1;
        continue;
      }
      documentsSeen += 1;
      bytesRead += projected.textBytes;
      if (projected.truncated) {
        truncated = true;
        truncatedBy ??= 'max_file_bytes';
      }
      const sourceLines = projected.lines.map((entry) => entry.line);
      const slideByLine = new Map(projected.lines.map((entry) => [entry.line, entry.slide] as const));
      const text = projected.lines.map((entry) => entry.text).join('\n');
      const allowed = Math.min(GREP_BUDGET.maxMatchesPerFile, GREP_BUDGET.maxMatches - matchesSeen);
      const { ranges: kept, more } = documentQueryMatches(
        text,
        parsedQuery,
        { ...options, softLineBreaks: false },
        allowed,
      );
      if (more) {
        truncated = true;
        truncatedBy ??= 'max_matches';
      }
      matchesSeen += kept.length;
      if (kept.length > 0) {
        const { matches, count } = matchesByLine(text, mergeRanges(kept), false, sourceLines);
        const slideMatches = matches.map((entry) => {
          const slide = slideByLine.get(entry.line);
          return slide ? { ...entry, slide } : entry;
        });
        if (count > 0) files.push({ path: candidate.relative, matches: slideMatches, totalMatches: count });
      }
      if (matchesSeen >= GREP_BUDGET.maxMatches) {
        truncated = true;
        truncatedBy ??= 'max_matches';
        phase1Exhausted = true;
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
      if (outcome.reason === 'not_transcribed') {
        continue;
      }
      if (outcome.reason === 'unprepared') {
        skippedUnpreparedTotal += 1;
        const derivedCandidate = preparedTextCandidatePath(candidate.absolute, candidate.relative);
        const derivedExists = Boolean(derivedCandidate && derivedFiles?.has(path.basename(derivedCandidate)));
        const gap = classifyUnpreparedSource(candidate.absolute, folderRoot, derivedExists);
        skippedByReason[gap.reason] = (skippedByReason[gap.reason] ?? 0) + 1;
        if (sampleSkippedPaths.length < 5) {
          sampleSkippedPaths.push({ path: candidate.relative, reason: gap.reason });
        }
      } else if (outcome.reason === 'unsupported_binary') {
        skippedOther.unsupported_files += 1;
      } else {
        skippedOther[outcome.reason] += 1;
      }
      continue;
    }
    const source = outcome.value;
    if (documentsSeen >= GREP_BUDGET.maxDocuments) {
      truncated = true;
      truncatedBy ??= 'max_documents';
      phase1Exhausted = true;
      break;
    }
    documentsSeen += 1;
    bytesRead += source.used;
    if (source.cut) {
      truncated = true;
      truncatedBy ??= 'max_file_bytes';
    }
    if (source.decodeError) skippedOther.decode_error += 1;
    if (source.text !== null) {
      const isPdf = candidate.kind === 'convertible' && /\.pdf$/i.test(candidate.relative);
      const allowed = Math.min(GREP_BUDGET.maxMatchesPerFile, GREP_BUDGET.maxMatches - matchesSeen);
      const { ranges: kept, more } = documentQueryMatches(
        source.text,
        parsedQuery,
        { ...options, softLineBreaks: isPdf },
        allowed,
      );
      if (more) {
        truncated = true;
        truncatedBy ??= 'max_matches';
      }
      matchesSeen += kept.length;
      if (kept.length > 0) {
        const { matches, count } = matchesByLine(
          source.text,
          mergeRanges(kept),
          isPdf,
          source.sourceLines,
          candidate.kind === 'on-demand-derived',
        );
        if (count > 0) files.push({ path: candidate.relative, matches, totalMatches: count });
      }
    }
    if (matchesSeen >= GREP_BUDGET.maxMatches) {
      truncated = true;
      truncatedBy ??= 'max_matches';
      phase1Exhausted = true;
      break;
    }
  }
  // Phase 2: scan unrecognized (`generic`) non-binary files as strict UTF-8
  // text using remaining budget plus separate generic caps so large code or
  // engineering folders never starve registered document matches.
  if (!phase1Exhausted && genericList.length > 0) {
    const maxGenericDocuments = options.genericMaxDocuments ?? GREP_BUDGET.genericMaxDocuments;
    const maxGenericBytes = options.genericMaxBytes ?? GREP_BUDGET.genericMaxBytes;
    let genericProbed = 0;
    let genericBytesRead = 0;
    for (const candidate of genericList) {
      options.signal?.throwIfAborted();
      if (remainingElapsedMs() <= 0) {
        truncated = true;
        truncatedBy = 'timeout';
        break;
      }
      const wait = maybeYield();
      if (wait) {
        await wait;
        options.signal?.throwIfAborted();
        if (remainingElapsedMs() <= 0) {
          truncated = true;
          truncatedBy = 'timeout';
          break;
        }
      }
      const remainingBytes = Math.min(GREP_BUDGET.maxBytes - bytesRead, maxGenericBytes - genericBytesRead);
      if (remainingBytes <= 0) {
        truncated = true;
        truncatedBy ??= 'max_bytes';
        break;
      }
      if (documentsSeen >= GREP_BUDGET.maxDocuments || genericProbed >= maxGenericDocuments) {
        truncated = true;
        truncatedBy ??= 'max_documents';
        break;
      }
      genericProbed += 1;
      let outcome: SearchableOutcome;
      try {
        outcome = await readGenericTextCandidate(candidate.absolute, candidate.relative, remainingBytes, scratch);
        options.signal?.throwIfAborted();
      } catch (error) {
        if (options.signal?.aborted) options.signal.throwIfAborted();
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          truncated = true;
          truncatedBy ??= 'unreadable_dir';
        }
        continue;
      }
      if (outcome.kind === 'skip') {
        if (outcome.reason === 'unsupported_binary') {
          skippedOther.unsupported_files += 1;
        } else if (outcome.reason !== 'unprepared' && outcome.reason !== 'not_transcribed') {
          skippedOther[outcome.reason] += 1;
        }
        continue;
      }
      const source = outcome.value;
      documentsSeen += 1;
      bytesRead += source.used;
      genericBytesRead += source.used;
      if (source.cut) {
        truncated = true;
        truncatedBy ??= 'max_file_bytes';
      }
      if (source.text !== null) {
        const allowed = Math.min(GREP_BUDGET.maxMatchesPerFile, GREP_BUDGET.maxMatches - matchesSeen);
        const { ranges: kept, more } = documentQueryMatches(
          source.text,
          parsedQuery,
          { ...options, softLineBreaks: false },
          allowed,
        );
        if (more) {
          truncated = true;
          truncatedBy ??= 'max_matches';
        }
        matchesSeen += kept.length;
        if (kept.length > 0) {
          const { matches, count } = matchesByLine(source.text, mergeRanges(kept), false);
          if (count > 0) files.push({ path: candidate.relative, matches, totalMatches: count });
        }
      }
      if (matchesSeen >= GREP_BUDGET.maxMatches) {
        truncated = true;
        truncatedBy ??= 'max_matches';
        break;
      }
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
