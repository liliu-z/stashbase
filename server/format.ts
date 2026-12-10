/**
 * Leaf module for file-format detection — and the home of the
 * structured-vs-unstructured model the whole ingestion pipeline rests on.
 *
 * The index unit is always markdown. Formats split two ways:
 *   - **Direct text** (`FileFormat`: md, html, json, txt): the source file is itself
 *     the single source of truth and is indexed directly — markdown
 *     as-is; HTML via a cheap in-memory "→ heading markdown" optimization
 *     at MFS-feed time (`analyzeHtml`), NOT materialized to disk.
 *   - **Convertible** (`UNSTRUCTURED_SOURCE_EXTS`: pdf, images, docx): a
 *     converter extracts text into an AppData-derived representation. That
 *     text layer feeds search; PDFs/DOCX also use it for Agent text
 *     reading, while images remain the read/view source.
 * MFS receives raw Markdown/JSON/TXT and markdown-shaped HTML plaintext; all format knowledge lives here / in
 * the converters, never in MFS.
 *
 * Keep this module free of `watcher.ts` / `state.ts` imports (`state.ts`
 * instantiates `MfsIndexer` at module top level). The MCP bundle entry only needs `detectFormat`, so
 * isolating it here keeps `mcp/server.ts` → `indexer.mfs.ts` from
 * pulling watcher/state into the bundle and creating an init-order
 * cycle that the packaged bundle can't resolve correctly.
 */

import {
  AUDIO_SOURCE_EXTENSION_ALTERNATION,
  CONVERTIBLE_SOURCE_EXTENSION_ALTERNATION,
  DELIMITED_TEXT_EXTENSIONS,
  DOCX_EXTENSIONS,
  DOCX_EXTENSION_ALTERNATION,
  HTML_NOTE_EXTENSIONS,
  IMAGE_SOURCE_EXTENSIONS,
  IMAGE_SOURCE_EXTENSION_ALTERNATION,
  LEGACY_DERIVED_SOURCE_EXTENSIONS,
  MARKDOWN_NOTE_EXTENSIONS,
  PDF_EXTENSIONS,
  PDF_EXTENSION_ALTERNATION,
  PLAIN_TEXT_EXTENSIONS,
  STRUCTURED_DATA_EXTENSIONS,
  type DirectTextFormat,
  type KnownViewerFormat,
} from '../shared/file-formats.ts';
import { SEARCH_TYPE_CATEGORIES, type SearchTypeCategory } from '../shared/search-types.ts';

/** Directly readable text formats — indexed directly (the file is the source). */
export type FileFormat = DirectTextFormat;

export type { KnownViewerFormat, ViewerFormat } from '../shared/file-formats.ts';

/** Recognised note extensions and how the rest of the pipeline should
 *  treat them. Adding a format = one line here + a chunker + a viewer —
 *  every note / derived-note / bundle regex elsewhere derives from this
 *  list (via `NOTE_EXTS` and the `isNoteName` / `matchNoteStem` /
 *  `matchDerivedNote` helpers), so the extension set has a single home. */
const NOTE_FORMATS: Array<{ exts: readonly string[]; format: FileFormat }> = [
  { exts: MARKDOWN_NOTE_EXTENSIONS, format: 'md' },
  { exts: HTML_NOTE_EXTENSIONS, format: 'html' },
];

const DIRECT_TEXT_FORMATS: Array<{ exts: readonly string[]; format: FileFormat }> = [
  ...NOTE_FORMATS,
  { exts: STRUCTURED_DATA_EXTENSIONS, format: 'json' },
  { exts: PLAIN_TEXT_EXTENSIONS, format: 'txt' },
];

/** Every note extension (no leading dot), e.g. `['md','markdown','html','htm']`.
 *  Single source for the alternation baked into the regexes below. */
export const NOTE_EXTS: readonly string[] = NOTE_FORMATS.flatMap((f) => f.exts);

/** Only formats that actually emitted sibling derived notes participate in
 * compatibility hiding. Current converted output lives in AppData. */
const LEGACY_DERIVED_SOURCE_EXTS = LEGACY_DERIVED_SOURCE_EXTENSIONS;

const NOTE_EXT_ALT = NOTE_EXTS.join('|');
const SRC_EXT_ALT = LEGACY_DERIVED_SOURCE_EXTS.join('|');
const NOTE_EXT_RE = new RegExp(`\\.(${NOTE_EXT_ALT})$`, 'i');
/** Legacy `<dir>/.<sourceBasename>.md` — an app-derived hidden note, where
 *  `sourceBasename` is the full source filename incl. extension. Capture
 *  1 = dir (trailing slash kept), capture 2 = the source basename. The
 *  required source extension is what keeps a user's own hidden `.foo.md`
 *  from being mistaken for a derived note. */
const DERIVED_NOTE_RE = new RegExp(`^(.*/)?\\.(.+\\.(?:${SRC_EXT_ALT}))\\.(?:${NOTE_EXT_ALT})$`, 'i');
/** `<dir>/<stem>.<noteExt>` — a visible note, captured for bundle naming. */
const NOTE_STEM_RE = new RegExp(`^(.*/)?([^/]+)\\.(${NOTE_EXT_ALT})$`, 'i');

/** True when `name` ends in a note extension (= the indexer would pick it
 *  up). Same set as `detectFormat(name) !== null`; use this for boolean
 *  "is it a note?" checks so the extension set isn't re-spelled. */
export function isNoteName(name: string): boolean {
  return NOTE_EXT_RE.test(name);
}

/** True when a path/basename has the legacy hidden-note shape
 *  (`.<sourceBasename>.md`, e.g. `.report.pdf.md`). Used for cleanup/remap
 *  so old on-disk derived notes do not leak. */
export function isDerivedNoteName(pathOrName: string): boolean {
  return DERIVED_NOTE_RE.test(pathOrName);
}

/** Split a derived-note relative path into `{ dir, source }` where
 *  `source` is the source file's relative path (dir + full basename, e.g.
 *  `sub/report.pdf`), or null if it isn't a derived note. The source is
 *  read straight from the name — no extension probing. */
export function matchDerivedNote(rel: string): { dir: string; source: string } | null {
  const m = rel.replace(/\\/g, '/').match(DERIVED_NOTE_RE);
  return m ? { dir: m[1] ?? '', source: `${m[1] ?? ''}${m[2]}` } : null;
}

/** Split a (visible) note relative path into `{ dir, stem }` for deriving
 *  the `<stem>_files/` bundle name, or null if it isn't a note. */
export function matchNoteStem(rel: string): { dir: string; stem: string } | null {
  const m = rel.replace(/\\/g, '/').match(NOTE_STEM_RE);
  return m ? { dir: m[1] ?? '', stem: m[2] } : null;
}

/** Image extensions we OCR + view. Deliberately narrow for V1
 *  (png / jpg / jpeg / webp) — the OCR pipeline and viewer are tested
 *  against these; widen here when we add gif / heic / etc. */
const PDF_PATTERN = new RegExp(`\\.(${PDF_EXTENSION_ALTERNATION})$`, 'i');
const IMAGE_PATTERN = new RegExp(`\\.(${IMAGE_SOURCE_EXTENSION_ALTERNATION})$`, 'i');
const DOCX_PATTERN = new RegExp(`\\.(${DOCX_EXTENSION_ALTERNATION})$`, 'i');
const AUDIO_PATTERN = new RegExp(`\\.(${AUDIO_SOURCE_EXTENSION_ALTERNATION})$`, 'i');
const DELIMITED_TEXT_PATTERN = new RegExp(`\\.(${DELIMITED_TEXT_EXTENSIONS.join('|')})$`, 'i');
const CONVERTIBLE_SOURCE_PATTERN = new RegExp(`\\.(${CONVERTIBLE_SOURCE_EXTENSION_ALTERNATION})$`, 'i');

const VIEWER_ONLY_FORMATS: Array<{ pattern: RegExp; format: KnownViewerFormat }> = [
  { pattern: DELIMITED_TEXT_PATTERN, format: 'csv' },
  { pattern: PDF_PATTERN, format: 'pdf' },
  { pattern: IMAGE_PATTERN, format: 'image' },
  { pattern: AUDIO_PATTERN, format: 'audio' },
];

/** True for the image extensions the OCR pipeline handles. Used by the
 *  upload route to decide whether to spawn `ocr_extract.py`, and by the
 *  derived-note remap to probe for an image original. */
export function isImageFile(name: string): boolean {
  return IMAGE_PATTERN.test(name);
}

export function isDocxFile(name: string): boolean {
  const base = pathBasename(name);
  return DOCX_PATTERN.test(base) && !base.startsWith('~$') && !base.startsWith('.~');
}

/** True for an unstructured **convertible source** — files
 *  whose searchable text comes from an app-data derived note and are
 *  indexed under their own path. They are NOT directly index-readable
 *  (raw bytes would be garbage), so reconcile must not treat them as plain
 *  notes; it lets the conversion path own their index entry. */
export function isConvertibleSource(name: string): boolean {
  const base = pathBasename(name);
  if (!CONVERTIBLE_SOURCE_PATTERN.test(base)) return false;
  // Office lock files share the `.docx` suffix but are never user documents.
  return !DOCX_PATTERN.test(base) || isDocxFile(base);
}

const SEARCH_TYPE_EXTENSIONS: Record<SearchTypeCategory, readonly string[]> = {
  notes: [...NOTE_EXTS, ...PLAIN_TEXT_EXTENSIONS],
  data: STRUCTURED_DATA_EXTENSIONS,
  pdf: PDF_EXTENSIONS,
  image: IMAGE_SOURCE_EXTENSIONS,
  docx: DOCX_EXTENSIONS,
};

/** Lowercase dot-prefixed source extensions for a set of search
 *  categories. Returns null when the set is empty or covers every
 *  category — both mean "no extension filter". */
export function searchExtensionsForTypes(types: readonly SearchTypeCategory[]): string[] | null {
  const unique = [...new Set(types)];
  if (unique.length === 0 || unique.length === SEARCH_TYPE_CATEGORIES.length) return null;
  return unique.flatMap((t) => SEARCH_TYPE_EXTENSIONS[t].map((ext) => `.${ext}`));
}

function pathBasename(name: string): string {
  return name.replace(/\\/g, '/').split('/').pop() ?? name;
}

const DIRECT_TEXT_FORMAT_RES: Array<{ re: RegExp; format: FileFormat }> = DIRECT_TEXT_FORMATS.map((f) => ({
  re: new RegExp(`\\.(${f.exts.join('|')})$`, 'i'),
  format: f.format,
}));

export function detectFormat(name: string): FileFormat | null {
  for (const { re, format } of DIRECT_TEXT_FORMAT_RES) {
    if (re.test(name)) return format;
  }
  return null;
}

/** Formats Documents edits as source text. CSV and TSV save like plain text
 *  but are tables of data, not prose, so they stay outside `detectFormat`,
 *  which is also the indexing and retrieval test. */
export type EditableTextFormat = FileFormat | 'csv';

export function detectEditableTextFormat(name: string): EditableTextFormat | null {
  return detectFormat(name) ?? (DELIMITED_TEXT_PATTERN.test(name) ? 'csv' : null);
}

export function isDelimitedTextFile(name: string): boolean {
  return DELIMITED_TEXT_PATTERN.test(name);
}

/** Like `detectFormat` but also recognises viewer-only formats.
 *  Used by the sidebar / file tree which surfaces every viewable file
 *  to the user, even ones that don't go through indexing. */
export function detectViewerFormat(name: string): KnownViewerFormat | null {
  const note = detectFormat(name);
  if (note) return note;
  if (isDocxFile(name)) return 'docx';
  for (const { pattern, format } of VIEWER_ONLY_FORMATS) {
    if (pattern.test(name)) return format;
  }
  return null;
}

/** Known containers cannot be created or overwritten through text tools even
 * when empty or containing an ASCII-only header. Unknown names get byte
 * inspection instead; this is not a whitelist of text extensions. */
const BINARY_EXTENSIONS = new Set([
  '7z', 'a', 'apk', 'app', 'avif', 'bin', 'bmp', 'bz2', 'class',
  'db', 'dll', 'dmg', 'dylib', 'eot', 'exe', 'gif', 'gz', 'heic',
  'ico', 'jar', 'lib', 'o', 'ods', 'otf', 'pdb', 'ppt', 'pptx', 'psd',
  'pyc', 'rar', 'sqlite', 'sqlite3', 'tar', 'tif', 'tiff', 'ttf',
  'wasm', 'woff', 'woff2', 'xls', 'xlsx', 'xz', 'zip',
]);

export function isKnownBinaryFile(name: string): boolean {
  const basename = pathBasename(name);
  const dot = basename.lastIndexOf('.');
  const extension = dot > 0 ? basename.slice(dot + 1).toLowerCase() : '';
  return BINARY_EXTENSIONS.has(extension)
    || CONVERTIBLE_SOURCE_PATTERN.test(basename)
    || AUDIO_PATTERN.test(basename);
}
