/**
 * Leaf module for file-format detection — and the home of the
 * structured-vs-unstructured model the whole ingestion pipeline rests on.
 *
 * Formats split two ways:
 *   - **Direct text** (`FileFormat`: md, html, json, txt): the source file is itself
 *     the single source of truth and is searched directly — markdown
 *     as-is; HTML through its in-memory markdown-shaped text
 *     (`analyzeHtml`), NOT materialized to disk.
 *   - **Convertible** (`UNSTRUCTURED_SOURCE_EXTS`: pdf, images, docx): a
 *     converter extracts text into an AppData-derived representation. That
 *     text layer feeds search; PDFs/DOCX also use it for Agent text
 *     reading, while images remain the read/view source.
 * All format knowledge lives here and in the converters.
 *
 * Keep this module free of `watcher.ts` / `state.ts` imports. The MCP bundle
 * entry only needs `detectFormat`, so isolating it here keeps the bundle from
 * pulling in watcher/state and creating an init-order cycle that the packaged
 * bundle can't resolve correctly.
 */

import {
  AUDIO_SOURCE_EXTENSION_ALTERNATION,
  CONVERTIBLE_SOURCE_EXTENSION_ALTERNATION,
  FILE_FORMAT_REGISTRY,
  LEGACY_DERIVED_SOURCE_EXTENSIONS,
  NOTE_EXTENSIONS,
  fileCapabilitiesForPath,
  hasOnDemandDerivedSupport,
  isPptxPath,
  isSpreadsheetPath,
  type DirectTextFormat,
  type KnownViewerFormat,
} from '../shared/file-formats.ts';
import { SEARCH_TYPE_CATEGORIES, type SearchTypeCategory } from '../shared/search-types.ts';

/** Directly readable text formats — indexed directly (the file is the source). */
export type FileFormat = DirectTextFormat;

export type { KnownViewerFormat, ViewerFormat } from '../shared/file-formats.ts';

/** Every note extension (no leading dot), e.g. `['md','markdown','html','htm']`.
 *  Single source for the alternation baked into the regexes below. */
const NOTE_EXTS: readonly string[] = NOTE_EXTENSIONS;

/** Only formats that actually emitted sibling derived notes participate in
 * compatibility hiding. Current converted output lives in AppData. */
const LEGACY_DERIVED_SOURCE_EXTS = LEGACY_DERIVED_SOURCE_EXTENSIONS;

const NOTE_EXT_ALT = NOTE_EXTS.join('|');
const SRC_EXT_ALT = LEGACY_DERIVED_SOURCE_EXTS.join('|');
/** Legacy `<dir>/.<sourceBasename>.md` — an app-derived hidden note, where
 *  `sourceBasename` is the full source filename incl. extension. Capture
 *  1 = dir (trailing slash kept), capture 2 = the source basename. The
 *  required source extension is what keeps a user's own hidden `.foo.md`
 *  from being mistaken for a derived note. */
const DERIVED_NOTE_RE = new RegExp(`^(.*/)?\\.(.+\\.(?:${SRC_EXT_ALT}))\\.(?:${NOTE_EXT_ALT})$`, 'i');
/** `<dir>/<stem>.<noteExt>` — a visible note, captured for bundle naming. */
const NOTE_STEM_RE = new RegExp(`^(.*/)?([^/]+)\\.(${NOTE_EXT_ALT})$`, 'i');

/** True when `name` ends in a note extension (Markdown or HTML). */
export function isNoteName(name: string): boolean {
  return fileCapabilitiesForPath(name)?.isNote === true;
}

/** True when a path/basename has the legacy hidden-note shape
 *  (`.<sourceBasename>.md`, e.g. `.report.pdf.md`). Used for cleanup/remap
 *  so old on-disk derived notes do not leak. */
export function isDerivedNoteName(pathOrName: string): boolean {
  return DERIVED_NOTE_RE.test(pathOrName);
}

/** Split a (visible) note relative path into `{ dir, stem }` for deriving
 *  the `<stem>_files/` bundle name, or null if it isn't a note. */
export function matchNoteStem(rel: string): { dir: string; stem: string } | null {
  const m = rel.replace(/\\/g, '/').match(NOTE_STEM_RE);
  return m ? { dir: m[1] ?? '', stem: m[2] } : null;
}

const AUDIO_PATTERN = new RegExp(`\\.(${AUDIO_SOURCE_EXTENSION_ALTERNATION})$`, 'i');
const CONVERTIBLE_SOURCE_PATTERN = new RegExp(`\\.(${CONVERTIBLE_SOURCE_EXTENSION_ALTERNATION})$`, 'i');

export function isDocxFile(name: string): boolean {
  return fileCapabilitiesForPath(name)?.id === 'docx';
}

export function isDelimitedTextFile(name: string): boolean {
  return fileCapabilitiesForPath(name)?.id === 'delimited';
}

export function isSpreadsheetFile(name: string): boolean {
  return isSpreadsheetPath(name);
}

export function isPptxFile(name: string): boolean {
  return isPptxPath(name);
}

/** Single source of truth for file names eligible for keyword search discovery
 *  (direct text, convertible PDF/DOCX, CSV/TSV, XLSX/ODS), derived directly
 *  from `FILE_FORMAT_REGISTRY`. */
export function isSearchableCandidateName(name: string): boolean {
  if (hasOnDemandDerivedSupport(name)) return true;
  const capability = fileCapabilitiesForPath(name);
  return capability !== null && capability.searchKind !== 'none';
}

/** True for an unstructured **convertible source** — files
 *  whose searchable text comes from an app-data derived note and are
 *  indexed under their own path. They are NOT directly index-readable
 *  (raw bytes would be garbage), so reconcile must not treat them as plain
 *  notes; it lets the conversion path own their index entry. */
export function isConvertibleSource(name: string): boolean {
  return fileCapabilitiesForPath(name)?.searchKind === 'convertible';
}

/** True for formats that generate derived Markdown transcripts only on
 *  explicit user request (never in automatic background preparation). */
export function isOnDemandDerivedSource(name: string): boolean {
  return hasOnDemandDerivedSupport(name);
}

/** True for any source format that stores a derived Markdown artifact under
 *  AppData (`derived.nosync/`). */
export function supportsDerivedNote(name: string): boolean {
  return isConvertibleSource(name) || isOnDemandDerivedSource(name);
}

function extensionsForSearchCategory(category: SearchTypeCategory): readonly string[] {
  return FILE_FORMAT_REGISTRY
    .filter((entry) => entry.searchCategory === category)
    .flatMap((entry) => entry.extensions);
}

const SEARCH_TYPE_EXTENSIONS: Record<SearchTypeCategory, readonly string[]> = {
  notes: extensionsForSearchCategory('notes'),
  data: extensionsForSearchCategory('data'),
  pdf: extensionsForSearchCategory('pdf'),
  docx: extensionsForSearchCategory('docx'),
  pptx: extensionsForSearchCategory('pptx'),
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

export function detectFormat(name: string): FileFormat | null {
  return fileCapabilitiesForPath(name)?.directTextFormat ?? null;
}

/** Formats Documents edits as source text. CSV and TSV save like plain text
 *  but are tables of data, not prose, so they stay outside `detectFormat`,
 *  which is also the direct-document test. */
export type EditableTextFormat = FileFormat | 'csv';

export function detectEditableTextFormat(name: string): EditableTextFormat | null {
  const capability = fileCapabilitiesForPath(name);
  if (!capability?.editableInDocuments) return null;
  return capability.directTextFormat ?? (capability.id === 'delimited' ? 'csv' : null);
}

/** Like `detectFormat` but also recognises viewer-only formats.
 *  Used by the sidebar / file tree which surfaces every viewable file
 *  to the user, even ones that don't go through indexing. */
export function detectViewerFormat(name: string): KnownViewerFormat | null {
  const viewer = fileCapabilitiesForPath(name)?.viewerFormat;
  return viewer && viewer !== 'generic' ? viewer : null;
}

/** Known containers cannot be created or overwritten through text tools even
 * when empty or containing an ASCII-only header. Unknown names get byte
 * inspection instead; this is not a whitelist of text extensions. */
const BINARY_EXTENSIONS = new Set([
  '7z', 'a', 'apk', 'app', 'avif', 'bin', 'bmp', 'bz2', 'class',
  'db', 'dll', 'dmg', 'dylib', 'eot', 'exe', 'gif', 'gz', 'heic',
  'ico', 'jar', 'jpeg', 'jpg', 'lib', 'o', 'ods', 'otf', 'pdb', 'png',
  'ppt', 'pptx', 'psd', 'pyc', 'rar', 'sqlite', 'sqlite3', 'tar',
  'tif', 'tiff', 'ttf', 'wasm', 'webp', 'woff', 'woff2', 'xls',
  'xlsx', 'xz', 'zip',
]);

export function isKnownBinaryFile(name: string): boolean {
  const basename = pathBasename(name);
  const dot = basename.lastIndexOf('.');
  const extension = dot > 0 ? basename.slice(dot + 1).toLowerCase() : '';
  return BINARY_EXTENSIONS.has(extension)
    || CONVERTIBLE_SOURCE_PATTERN.test(basename)
    || AUDIO_PATTERN.test(basename);
}
