/**
 * Cross-process file-extension vocabulary.
 *
 * Keep extension membership here so the Node server and renderer cannot drift
 * when a viewable/convertible format is added. Format-specific behavior
 * belongs to its owning module.
 */
export const MARKDOWN_NOTE_EXTENSIONS = ['md', 'markdown'] as const;
export const HTML_NOTE_EXTENSIONS = ['html', 'htm'] as const;
export const NOTE_EXTENSIONS = [...MARKDOWN_NOTE_EXTENSIONS, ...HTML_NOTE_EXTENSIONS] as const;
export const STRUCTURED_DATA_EXTENSIONS = ['json'] as const;
export const PLAIN_TEXT_EXTENSIONS = ['txt'] as const;
export const SUBTITLE_EXTENSIONS = ['srt', 'vtt'] as const;
/** Delimited tables. Editable as text, previewed as a table, and searchable
 *  directly by keyword; they stay out of automatic Chat context unless attached. */
export const DELIMITED_TEXT_EXTENSIONS = ['csv', 'tsv'] as const;
export const SPREADSHEET_EXTENSIONS = ['xlsx', 'ods'] as const;
export const DIRECT_TEXT_EXTENSIONS = [
  ...NOTE_EXTENSIONS,
  ...STRUCTURED_DATA_EXTENSIONS,
  ...PLAIN_TEXT_EXTENSIONS,
] as const;
export const PDF_EXTENSIONS = ['pdf'] as const;
export const BROWSER_IMAGE_SOURCE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'] as const;
/** Image formats that require bounded server-side decoding before browser preview. */
export const HEIC_IMAGE_EXTENSIONS = ['heic'] as const;
export const IMAGE_SOURCE_EXTENSIONS = [
  ...BROWSER_IMAGE_SOURCE_EXTENSIONS,
  ...HEIC_IMAGE_EXTENSIONS,
] as const;

/** Formats the chat attachment preview route can serve as an image. */
export function attachmentImageContentType(path: string): string | null {
  const name = path.split(/[\\/]/u).at(-1) ?? '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  switch (name.slice(dot + 1).toLowerCase()) {
    case 'avif': return 'image/avif';
    case 'gif': return 'image/gif';
    case 'jpeg':
    case 'jpg': return 'image/jpeg';
    case 'png': return 'image/png';
    case 'webp': return 'image/webp';
    default: return null;
  }
}
export const DOCX_EXTENSIONS = ['docx'] as const;
export const PPTX_EXTENSIONS = ['pptx'] as const;
export const AUDIO_ONLY_SOURCE_EXTENSIONS = [
  'mp3', 'wav', 'm4a', 'flac', 'ogg', 'opus', 'aac', 'aiff', 'aif',
] as const;
export const VIDEO_SOURCE_EXTENSIONS = [
  'mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi',
] as const;
export const AUDIO_SOURCE_EXTENSIONS = [
  ...AUDIO_ONLY_SOURCE_EXTENSIONS,
  ...VIDEO_SOURCE_EXTENSIONS,
] as const;
/** Known binary containers and compiled artifacts that cannot be read or
 *  searched as plain UTF-8 text. Unknown extensions get bounded byte
 *  inspection instead; this is not a whitelist of text extensions. */
export const KNOWN_BINARY_EXTENSIONS = [
  '7z', 'a', 'apk', 'app', 'avif', 'bin', 'bmp', 'bz2', 'class',
  'db', 'dll', 'dmg', 'dylib', 'eot', 'exe', 'gif', 'gz', 'heic',
  'ico', 'jar', 'jpeg', 'jpg', 'lib', 'o', 'ods', 'otf', 'pdb', 'png',
  'ppt', 'pptx', 'psd', 'pyc', 'rar', 'sqlite', 'sqlite3', 'tar',
  'tif', 'tiff', 'ttf', 'wasm', 'webp', 'woff', 'woff2', 'xls',
  'xlsx', 'xz', 'zip',
] as const;
/** Media extensions supported for explicit on-demand local transcription. */
export const TRANSCRIBABLE_MEDIA_EXTENSIONS = AUDIO_SOURCE_EXTENSIONS;

export const CONVERTIBLE_SOURCE_EXTENSIONS = [
  ...PDF_EXTENSIONS,
  ...DOCX_EXTENSIONS,
] as const;

/** Formats that historically wrote hidden sibling derived notes inside the
 * user folder. */
export const LEGACY_DERIVED_SOURCE_EXTENSIONS = [
  ...PDF_EXTENSIONS,
  ...BROWSER_IMAGE_SOURCE_EXTENSIONS,
  ...DOCX_EXTENSIONS,
] as const;

export const VIEWABLE_FILE_EXTENSIONS = [
  ...DIRECT_TEXT_EXTENSIONS,
  ...SUBTITLE_EXTENSIONS,
  ...DELIMITED_TEXT_EXTENSIONS,
  ...CONVERTIBLE_SOURCE_EXTENSIONS,
  ...IMAGE_SOURCE_EXTENSIONS,
  ...PPTX_EXTENSIONS,
  ...AUDIO_SOURCE_EXTENSIONS,
  ...SPREADSHEET_EXTENSIONS,
] as const;

export const AUDIO_SOURCE_EXTENSION_ALTERNATION = extensionAlternation(AUDIO_SOURCE_EXTENSIONS);
export const PDF_EXTENSION_ALTERNATION = extensionAlternation(PDF_EXTENSIONS);
export const IMAGE_SOURCE_EXTENSION_ALTERNATION = extensionAlternation(IMAGE_SOURCE_EXTENSIONS);
export const DOCX_EXTENSION_ALTERNATION = extensionAlternation(DOCX_EXTENSIONS);
export const CONVERTIBLE_SOURCE_EXTENSION_ALTERNATION = extensionAlternation(CONVERTIBLE_SOURCE_EXTENSIONS);
export const LEGACY_DERIVED_SOURCE_EXTENSION_ALTERNATION = extensionAlternation(LEGACY_DERIVED_SOURCE_EXTENSIONS);
export const VIEWABLE_FILE_EXTENSION_ALTERNATION = extensionAlternation(VIEWABLE_FILE_EXTENSIONS);

function extensionAlternation(extensions: readonly string[]): string {
  return extensions.map(escapeRegExp).join('|');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Directly readable text formats — the source file is itself the indexed
 * and editable text.
 */
export type DirectTextFormat = 'md' | 'html' | 'json' | 'txt';

/**
 * Everything the renderer can open in the file tree: the direct text
 * formats, convertible binaries (PDF, image, DOCX), and direct-playback media.
 * Playback alone never grants retrieval access.
 *
 * Deliberately wider than `DirectTextFormat` so a convertible source cannot
 * enter the direct-text path. This is the `format` field on the wire — the
 * server's file listing emits it and the renderer routes tabs on it, so the
 * two must agree value for value.
 */
export type KnownViewerFormat = Exclude<ViewerFormat, 'generic'>;

/**
 * The complete workspace-tree format vocabulary. `generic` is deliberately
 * not a known/indexable format: it means only that the source exists and can
 * be selected in the workbench. Opening it performs bounded content
 * inspection and may produce read-only text, a spreadsheet worksheet preview, or
 * a binary/unavailable placeholder. Preview support does not grant retrieval.
 */
export const VIEWER_FORMATS = [
  'md',
  'html',
  'json',
  'txt',
  'csv',
  'pdf',
  'image',
  'docx',
  'pptx',
  'audio',
  'generic',
] as const;

export type ViewerFormat = (typeof VIEWER_FORMATS)[number];

/** The viewer format a file name's extension claims; an unclaimed name is
 *  `generic`. The server's listing reaches the same answer for every name it
 *  shows, so a tab and a tree row agree. */
export type FormatPreparationMode = 'none' | 'auto' | 'on-demand';
export type FormatSearchKind = 'none' | 'direct' | 'delimited' | 'spreadsheet' | 'presentation' | 'convertible' | 'on-demand';
export type FormatSearchCategory = 'notes' | 'data' | 'pdf' | 'docx' | 'pptx';

export interface FileFormatCapability {
  readonly id:
    | 'markdown'
    | 'html'
    | 'json'
    | 'plain-text'
    | 'subtitle'
    | 'delimited'
    | 'spreadsheet'
    | 'pdf'
    | 'image'
    | 'docx'
    | 'pptx'
    | 'audio-video';
  readonly extensions: readonly string[];
  readonly viewerFormat: ViewerFormat;
  /** Direct text formats owned by `detectFormat` (md, html, json, txt). */
  readonly directTextFormat: DirectTextFormat | null;
  /** Editable as text in Documents (md, json, txt, csv/tsv). */
  readonly editableInDocuments: boolean;
  /** Note-bundle (`<stem>_files`) & cross-note link rewrite family. */
  readonly isNote: boolean;
  /** Keyword search participation and extraction strategy. */
  readonly searchKind: FormatSearchKind;
  readonly searchCategory: FormatSearchCategory | null;
  /** AppData preparation cadence (`auto` = PDF/DOCX). */
  readonly preparation: FormatPreparationMode;
  /** Office temporary lock files (`~$...`, `.~...`) sharing this suffix are ignored. */
  readonly excludeOfficeLocks: boolean;
  /** Eligible for in-place external file preview when dropped outside a project. */
  readonly externalPreview: boolean;
}

/**
 * Single cross-process capability registry for all recognized project file formats.
 *
 * Adding or changing a format updates one row here; server format detection,
 * search category mapping, folder source discovery, and renderer Quick Open
 * all derive from this table instead of maintaining parallel extension checks.
 */
export const FILE_FORMAT_REGISTRY = [
  {
    id: 'markdown',
    extensions: MARKDOWN_NOTE_EXTENSIONS,
    viewerFormat: 'md',
    directTextFormat: 'md',
    editableInDocuments: true,
    isNote: true,
    searchKind: 'direct',
    searchCategory: 'notes',
    preparation: 'none',
    excludeOfficeLocks: false,
    externalPreview: true,
  },
  {
    id: 'html',
    extensions: HTML_NOTE_EXTENSIONS,
    viewerFormat: 'html',
    directTextFormat: 'html',
    editableInDocuments: false,
    isNote: true,
    searchKind: 'direct',
    searchCategory: 'notes',
    preparation: 'none',
    excludeOfficeLocks: false,
    externalPreview: false,
  },
  {
    id: 'json',
    extensions: STRUCTURED_DATA_EXTENSIONS,
    viewerFormat: 'json',
    directTextFormat: 'json',
    editableInDocuments: true,
    isNote: false,
    searchKind: 'direct',
    searchCategory: 'data',
    preparation: 'none',
    excludeOfficeLocks: false,
    externalPreview: true,
  },
  {
    id: 'plain-text',
    extensions: PLAIN_TEXT_EXTENSIONS,
    viewerFormat: 'txt',
    directTextFormat: 'txt',
    editableInDocuments: true,
    isNote: false,
    searchKind: 'direct',
    searchCategory: 'notes',
    preparation: 'none',
    excludeOfficeLocks: false,
    externalPreview: true,
  },
  {
    // Search the UTF-8 source by line so timestamps and cue text keep their
    // positions in the read-only preview and read_file.
    id: 'subtitle',
    extensions: SUBTITLE_EXTENSIONS,
    viewerFormat: 'generic',
    directTextFormat: null,
    editableInDocuments: false,
    isNote: false,
    searchKind: 'direct',
    searchCategory: 'notes',
    preparation: 'none',
    excludeOfficeLocks: false,
    externalPreview: true,
  },
  {
    id: 'delimited',
    extensions: DELIMITED_TEXT_EXTENSIONS,
    viewerFormat: 'csv',
    directTextFormat: null,
    editableInDocuments: true,
    isNote: false,
    searchKind: 'delimited',
    searchCategory: 'data',
    preparation: 'none',
    excludeOfficeLocks: false,
    externalPreview: true,
  },
  {
    id: 'spreadsheet',
    extensions: SPREADSHEET_EXTENSIONS,
    viewerFormat: 'generic',
    directTextFormat: null,
    editableInDocuments: false,
    isNote: false,
    searchKind: 'spreadsheet',
    searchCategory: 'data',
    preparation: 'none',
    excludeOfficeLocks: true,
    externalPreview: true,
  },
  {
    id: 'pdf',
    extensions: PDF_EXTENSIONS,
    viewerFormat: 'pdf',
    directTextFormat: null,
    editableInDocuments: false,
    isNote: false,
    searchKind: 'convertible',
    searchCategory: 'pdf',
    preparation: 'auto',
    excludeOfficeLocks: false,
    externalPreview: true,
  },
  {
    id: 'image',
    extensions: IMAGE_SOURCE_EXTENSIONS,
    viewerFormat: 'image',
    directTextFormat: null,
    editableInDocuments: false,
    isNote: false,
    searchKind: 'none',
    searchCategory: null,
    preparation: 'none',
    excludeOfficeLocks: false,
    externalPreview: true,
  },
  {
    id: 'docx',
    extensions: DOCX_EXTENSIONS,
    viewerFormat: 'docx',
    directTextFormat: null,
    editableInDocuments: false,
    isNote: false,
    searchKind: 'convertible',
    searchCategory: 'docx',
    preparation: 'auto',
    excludeOfficeLocks: true,
    externalPreview: false,
  },
  {
    id: 'pptx',
    extensions: PPTX_EXTENSIONS,
    viewerFormat: 'pptx',
    directTextFormat: null,
    editableInDocuments: false,
    isNote: false,
    searchKind: 'presentation',
    searchCategory: 'pptx',
    preparation: 'none',
    excludeOfficeLocks: true,
    externalPreview: true,
  },
  {
    id: 'audio-video',
    extensions: AUDIO_SOURCE_EXTENSIONS,
    viewerFormat: 'audio',
    directTextFormat: null,
    editableInDocuments: false,
    isNote: false,
    searchKind: 'on-demand',
    searchCategory: null,
    preparation: 'on-demand',
    excludeOfficeLocks: false,
    externalPreview: false,
  },
] as const satisfies readonly FileFormatCapability[];

const CAPABILITY_BY_EXTENSION = new Map<string, FileFormatCapability>(
  FILE_FORMAT_REGISTRY.flatMap((entry) =>
    entry.extensions.map((extension) => [extension, entry] as const),
  ),
);

function basenameOfPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').split('/').pop() ?? filePath;
}

function isOfficeLockBasename(name: string): boolean {
  return name.startsWith('~$') || name.startsWith('.~');
}

/** Resolve the declared capability entry for `filePath`, or `null` for generic /
 *  unrecognized files and ignored Office lock files (`~$...`, `.~...`). */
export function fileCapabilitiesForPath(filePath: string): FileFormatCapability | null {
  const name = basenameOfPath(filePath);
  const dot = name.lastIndexOf('.');
  if (dot < 0) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  const entry = CAPABILITY_BY_EXTENSION.get(extension) ?? null;
  if (!entry) return null;
  if (entry.excludeOfficeLocks && isOfficeLockBasename(name)) return null;
  return entry;
}

export function viewerFormatOfPath(path: string): ViewerFormat {
  return fileCapabilitiesForPath(path)?.viewerFormat ?? 'generic';
}

/** Search reaches these viewer formats directly or through prepared text. */
export function isRetrievableViewerFormat(
  format: ViewerFormat,
): format is Exclude<KnownViewerFormat, 'audio' | 'image'> {
  return format !== 'generic' && format !== 'audio' && format !== 'image';
}

const TRANSCRIBABLE_MEDIA_SET = new Set<string>(TRANSCRIBABLE_MEDIA_EXTENSIONS);

/** True when `filePath` uses an extension supported by explicit local
 *  on-demand media transcription. */
export function isTranscribableMediaPath(filePath: string): boolean {
  const name = basenameOfPath(filePath);
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  return TRANSCRIBABLE_MEDIA_SET.has(name.slice(dot + 1).toLowerCase());
}

/** True when `filePath` supports explicit on-demand derived Markdown
 *  transcription (never automatic background preparation). */
export function hasOnDemandDerivedSupport(filePath: string): boolean {
  return fileCapabilitiesForPath(filePath)?.preparation === 'on-demand';
}

/** True for supported spreadsheet workbooks (`.xlsx`, `.ods`), excluding Office
 *  temporary lock files (`~$...`, `.~...`). */
export function isSpreadsheetPath(filePath: string): boolean {
  return fileCapabilitiesForPath(filePath)?.id === 'spreadsheet';
}

const HEIC_IMAGE_SET = new Set<string>(HEIC_IMAGE_EXTENSIONS);

/** True when `filePath` is an HEIC photo that Documents previews via bounded
 *  on-demand server decoding without modifying the original file. */
export function isHeicImagePath(filePath: string): boolean {
  const name = basenameOfPath(filePath);
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  return HEIC_IMAGE_SET.has(name.slice(dot + 1).toLowerCase());
}

/** True for supported PowerPoint presentations (`.pptx`), excluding Office
 *  temporary lock files (`~$...`, `.~...`). */
export function isPptxPath(filePath: string): boolean {
  return fileCapabilitiesForPath(filePath)?.id === 'pptx';
}

const KNOWN_BINARY_EXTENSION_SET = new Set<string>(KNOWN_BINARY_EXTENSIONS);
const CONVERTIBLE_OR_AUDIO_EXTENSION_SET = new Set<string>([
  ...CONVERTIBLE_SOURCE_EXTENSIONS,
  ...AUDIO_SOURCE_EXTENSIONS,
]);

/** Known binary containers, images, Office archives, convertible sources, and
 *  audio/video files that cannot be created, overwritten, or searched as raw
 *  UTF-8 text. Unknown extensions get bounded byte inspection instead. */
export function isKnownBinaryPath(filePath: string): boolean {
  const name = basenameOfPath(filePath);
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  const extension = name.slice(dot + 1).toLowerCase();
  return (dot > 0 && KNOWN_BINARY_EXTENSION_SET.has(extension))
    || CONVERTIBLE_OR_AUDIO_EXTENSION_SET.has(extension);
}

/** True when an unrecognized (`generic`) project path is eligible for
 *  second-pass bounded UTF-8 text search — excluding registered formats
 *  (owned by their declared `searchKind`), Office temporary lock files, known
 *  binary containers, and legacy binary `.doc` files. */
export function isGenericTextSearchCandidatePath(filePath: string): boolean {
  const name = basenameOfPath(filePath);
  if (isOfficeLockBasename(name)) return false;
  const dot = name.lastIndexOf('.');
  const extension = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (dot >= 0 && CAPABILITY_BY_EXTENSION.has(extension)) return false;
  if (dot > 0 && (extension === 'doc' || KNOWN_BINARY_EXTENSION_SET.has(extension))) return false;
  return true;
}

/** True when keyword search can inspect a visible project file — derived from
 *  the shared capability registry plus bounded generic UTF-8 text fallback.
 *  Keeps images, known binary containers, legacy binary `.doc`, and Office
 *  lock files excluded while admitting registered formats and generic text. */
export function isSearchableProjectFile(
  filePath: string,
  format: ViewerFormat = viewerFormatOfPath(filePath),
): boolean {
  const capability = fileCapabilitiesForPath(filePath);
  if (capability) return capability.searchKind !== 'none';
  return isRetrievableViewerFormat(format) || isGenericTextSearchCandidatePath(filePath);
}

/**
 * Formats an external file (one outside the project, dropped on the document
 * pane) may open in place. Only a preview that needs nothing but the file
 * itself qualifies: no prepared output and no neighbouring files. DOCX falls
 * back to prepared output and HTML loads relative resources, so both must be
 * copied into the project; audio and video qualify but are not needed.
 * `generic` opens for UTF-8 text and self-contained XLSX/ODS previews.
 */
export type ExternalFileViewerFormat =
  | Extract<(typeof FILE_FORMAT_REGISTRY)[number], { externalPreview: true }>['viewerFormat']
  | 'generic';

export const EXTERNAL_FILE_VIEWER_FORMATS: readonly ExternalFileViewerFormat[] = Array.from(
  new Set<ExternalFileViewerFormat>([
    ...FILE_FORMAT_REGISTRY.filter(
      (entry): entry is Extract<(typeof FILE_FORMAT_REGISTRY)[number], { externalPreview: true }> =>
        entry.externalPreview,
    ).map((entry) => entry.viewerFormat),
    'generic',
  ]),
);

const EXTERNAL_PREVIEW_VIEWER_SET = new Set<ViewerFormat>(EXTERNAL_FILE_VIEWER_FORMATS);

export function isExternalFileViewerFormat(format: ViewerFormat): format is ExternalFileViewerFormat {
  return EXTERNAL_PREVIEW_VIEWER_SET.has(format);
}

export type ProjectFileEntryKind = 'regular' | 'symlink' | 'special' | 'cloud-placeholder';

export interface ProjectFileCapabilities {
  readonly canOpen: boolean;
  readonly canAttachToAgent: boolean;
  readonly canSearch: boolean;
  readonly canEditInDocuments: boolean;
  readonly canMutate: boolean;
}

/**
 * Pure capability query shared by Files, Quick Open, Project Search, Chat `@`,
 * and Host context checks. Permission and sensitivity rules remain enforced by
 * the Host (e.g. a person may see `.env` in Files while Agent reads still
 * require authorization).
 */
export function projectFileCapabilities(
  filePath: string,
  viewerFormat: ViewerFormat = viewerFormatOfPath(filePath),
  kind: ProjectFileEntryKind = 'regular',
): ProjectFileCapabilities {
  const restricted = kind !== 'regular';
  const entry = fileCapabilitiesForPath(filePath);
  return {
    canOpen: !restricted,
    canAttachToAgent: !restricted,
    canSearch: !restricted && isSearchableProjectFile(filePath, viewerFormat),
    canEditInDocuments: !restricted && entry?.editableInDocuments === true,
    canMutate: !restricted,
  };
}
