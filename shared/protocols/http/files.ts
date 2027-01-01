import { z } from 'zod';
import { VIEWER_FORMATS } from '../../file-formats';

export const MAX_TEXT_SOURCE_BYTES = 8 * 1024 * 1024;

/** Exact UTF-8 byte length of a JS string without allocating an encoded buffer. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

const relativePathSchema = z.string().min(1).max(4096);
const folderPathSchema = z.string().trim().min(1).max(4096);
const sourceVersionSchema = z.string().trim().min(1).max(256);
const boundedSourceTextSchema = z
  .string()
  .max(MAX_TEXT_SOURCE_BYTES)
  .refine((value) => utf8ByteLength(value) <= MAX_TEXT_SOURCE_BYTES, {
    message: `Text content must be at most ${MAX_TEXT_SOURCE_BYTES} UTF-8 bytes.`,
  });

const viewerFormatSchema = z.enum(VIEWER_FORMATS);

export const WORKSPACE_FILE_KINDS = ['regular', 'symlink', 'special', 'cloud-placeholder'] as const;
export const WORKSPACE_ENTRY_AVAILABILITIES = ['available', 'unreadable'] as const;

const workspaceFileSchema = z
  .object({
    availability: z.enum(WORKSPACE_ENTRY_AVAILABILITIES).optional(),
    entryKind: z.enum(WORKSPACE_FILE_KINDS).optional(),
    format: viewerFormatSchema,
    name: relativePathSchema,
    size: z.number().finite().nonnegative(),
  })
  .strict();

const workspaceFolderSchema = z
  .object({
    kind: z.enum(['normal', 'excluded', 'unreadable']).optional(),
    /** True when this directory's children were deferred by a listing budget and should load on expand. */
    lazy: z.literal(true).optional(),
    path: relativePathSchema,
  })
  .strict();

export const workspaceFilesSchema = z
  .object({
    files: z.array(workspaceFileSchema),
    folder: z.string().trim().min(1).max(255),
    folders: z.array(workspaceFolderSchema),
    /** The visibility the server actually applied. Echoed so every window's
     * menu tracks server truth, including folder-explicit workspace listings. */
    showHiddenFiles: z.boolean(),
    /** True when the tree stopped at its scan budget or ran in shallow/expanded mode; deeper folders carry `lazy: true`. */
    truncated: z.literal(true).optional(),
  })
  .strict();

export const workspaceDirectoryChildrenSchema = z
  .object({
    dir: z.string().max(4096),
    files: z.array(workspaceFileSchema),
    folders: z.array(workspaceFolderSchema),
    showHiddenFiles: z.boolean(),
  })
  .strict();

export const workspaceFailureSchema = z
  .object({
    code: z.string().trim().min(1).max(64).optional(),
    error: z.string().trim().min(1).max(500),
  })
  .passthrough();

export const workspaceRevealResponseSchema = z.object({}).strict();

export const workspaceRevealRequestSchema = z
  .object({
    folderPath: folderPathSchema,
    path: relativePathSchema,
  })
  .strict();

/** One leaf name: no separators, no traversal, and something left once
 *  trimmed. Whether the server keeps or completes an extension is the
 *  server's rule; the wire only rules out names that could leave the parent. */
const workspaceEntryNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine((name) => !/[\\/]/u.test(name) && name !== '.' && name !== '..', {
    message: 'entry names cannot contain separators',
  });

const workspaceEntryKindSchema = z.enum(['file', 'folder']);

export const interactiveNoteCreateRequestSchema = z.object({
  parentPath: z.string().max(4096),
  name: workspaceEntryNameSchema.optional(),
}).strict();

export const interactiveNoteCreateResponseSchema = z.object({
  path: relativePathSchema,
  entryPath: relativePathSchema,
}).strict();

/** Identity of one file or folder inside an explicit member folder. */
export const workspaceEntryRequestSchema = z
  .object({
    folderPath: folderPathSchema,
    kind: workspaceEntryKindSchema,
    path: relativePathSchema,
  })
  .strict();

export const workspaceCreateEntryRequestSchema = z
  .object({
    folderPath: folderPathSchema,
    kind: workspaceEntryKindSchema,
    name: workspaceEntryNameSchema,
    /** Folder-relative parent; empty for the folder root. */
    parentPath: z.string().trim().max(4096),
  })
  .strict();

export const workspaceRenameEntryRequestSchema = z
  .object({
    folderPath: folderPathSchema,
    kind: workspaceEntryKindSchema,
    name: workspaceEntryNameSchema,
    path: relativePathSchema,
  })
  .strict();

/** A file or folder moving under its own name into another folder of the
 *  same project. Whether a folder would land inside itself is the server's
 *  rule. */
export const workspaceMoveEntryRequestSchema = z
  .object({
    folderPath: folderPathSchema,
    kind: workspaceEntryKindSchema,
    /** Folder-relative destination folder; empty for the folder root. */
    parentPath: z.string().max(4096),
    path: relativePathSchema,
  })
  .strict();

/** The created or renamed entry's settled folder-relative path. File
 *  routes answer with `name`, folder routes with `path`; both may carry
 *  extra detail such as an index warning. */
export const workspaceEntryPathResponseSchema = z
  .object({
    name: relativePathSchema.optional(),
    path: relativePathSchema.optional(),
    linksSkipped: z.array(relativePathSchema).optional(),
  })
  .passthrough()
  .refine((body) => body.name !== undefined || body.path !== undefined, {
    message: 'name or path required',
  });

export const workspaceDeleteEntryResponseSchema = z
  .object({ alreadyGone: z.boolean().optional() })
  .passthrough();

export const documentTextSourceRequestSchema = z
  .object({
    folderPath: folderPathSchema,
    path: relativePathSchema,
  })
  .strict();

const documentTextSourceBaseSchema = {
  content: boundedSourceTextSchema,
  format: z.enum(['md', 'html', 'json', 'txt', 'csv']),
  name: relativePathSchema,
  version: sourceVersionSchema,
};

export const documentTextSourceResponseSchema = z.union([
  z.object(documentTextSourceBaseSchema).strict(),
  // An older non-UTF-8 export, decoded for reading only (never saved back).
  z
    .object({
      ...documentTextSourceBaseSchema,
      format: z.enum(['html', 'txt', 'csv']),
      encoding: z.string().trim().min(1).max(40),
    })
    .strict(),
  z
    .object({
      ...documentTextSourceBaseSchema,
      content: z.literal(''),
      format: z.enum(['txt', 'csv']),
      error: z
        .object({
          code: z.literal('UNSUPPORTED_ENCODING'),
          message: z.string().trim().min(1).max(500),
        })
        .strict(),
    })
    .strict(),
]);

export const documentTextSourceFailureSchema = z
  .object({
    code: z.string().trim().min(1).max(64).optional(),
    error: z.string().trim().min(1).max(500),
  })
  .strict();

const genericFilePreviewBaseSchema = {
  name: relativePathSchema,
  size: z.number().finite().nonnegative().optional(),
};

export const spreadsheetViewSchema = z.union([
  z.object({
    sheet: z.string().min(1).max(255),
    top: z.number().int().min(0).max(1048575),
    left: z.number().int().min(0).max(16383),
    rows: z.number().int().min(1).max(1000),
    columns: z.number().int().min(1).max(64),
  }).strict().refine(v => v.top + v.rows <= 1048576 && v.left + v.columns <= 16384),
  z.object({
    query: z.string().trim().min(1).max(4096),
    caseSensitive: z.boolean(),
    wholeWord: z.boolean(),
  }).strict(),
]);

export const spreadsheetPreviewSchema = z.object({
  sheets: z.array(z.object({
    name: z.string().max(255),
    firstRow: z.number().int().nonnegative(),
    firstColumn: z.number().int().nonnegative(),
    rowCount: z.number().int().nonnegative(),
    columnCount: z.number().int().nonnegative(),
    rows: z.array(z.array(z.string().max(32_767)).max(64)).max(1_000),
    /** Formula cells among `rows`, by their index there. The value shown is
     *  the result saved in the file; StashBase does not recalculate it. */
    formulas: z.array(z.object({
      row: z.number().int().nonnegative().max(999),
      column: z.number().int().nonnegative().max(63),
      formula: z.string().min(1).max(8_192),
    }).strict()).max(2_000),
  }).strict()).max(10_000).refine(sheets =>
    sheets.slice(20).every(sheet => sheet.rows.length === 0 && sheet.formulas.length === 0)),
  matches: z.array(z.object({
    sheet: z.string().min(1).max(255),
    row: z.number().int().nonnegative(),
    column: z.number().int().nonnegative(),
    text: z.string().max(32767),
  }).strict()).max(2000).optional(),
  incomplete: z.boolean().optional(),
  sheetCount: z.number().int().nonnegative(),
  hasFormulas: z.boolean(),
}).strict();

export const genericFilePreviewResponseSchema = z.union([
  z.object({
    ...genericFilePreviewBaseSchema,
    kind: z.literal('spreadsheet'),
    workbook: spreadsheetPreviewSchema,
    size: z.number().finite().nonnegative(),
    version: sourceVersionSchema,
  }).strict(),
  z
    .object({
      ...genericFilePreviewBaseSchema,
      content: boundedSourceTextSchema,
      kind: z.literal('text'),
      size: z.number().finite().nonnegative(),
      version: sourceVersionSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...genericFilePreviewBaseSchema,
      kind: z.enum([
        'binary',
        'too-large',
        'unreadable',
        'symlink',
        'special',
        'cloud-placeholder',
        'invalid-spreadsheet',
      ]),
      message: z.string().trim().min(1).max(500).optional(),
    })
    .strict(),
]);

const pptxBlockSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('paragraph'),
      text: z.string().max(32_768),
      level: z.number().int().min(0).max(8).optional(),
      bullet: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('table'),
      rows: z.array(z.array(z.string().max(16_384)).max(64)).max(200),
    })
    .strict(),
]);

const pptxSlideImageSchema = z
  .object({
    id: z.string().min(1).max(256),
    name: z.string().min(1).max(256),
    alt: z.string().max(2_000).optional(),
    supported: z.boolean(),
  })
  .strict();

export const pptxSlideSchema = z
  .object({
    number: z.number().int().positive(),
    title: z.string().max(2_000).optional(),
    blocks: z.array(pptxBlockSchema).max(500),
    notes: z.string().max(100_000).optional(),
    images: z.array(pptxSlideImageSchema).max(64),
  })
  .strict();

export const pptxPresentationSchema = z
  .object({
    slideCount: z.number().int().nonnegative(),
    slides: z.array(pptxSlideSchema).max(500),
    truncated: z.boolean().optional(),
  })
  .strict();

export const pptxPreviewResponseSchema = z.union([
  z
    .object({
      kind: z.literal('pptx'),
      name: relativePathSchema,
      size: z.number().finite().nonnegative(),
      version: sourceVersionSchema,
      presentation: pptxPresentationSchema,
    })
    .strict(),
  z
    .object({
      kind: z.enum([
        'invalid-pptx',
        'too-large',
        'unreadable',
        'symlink',
        'special',
        'cloud-placeholder',
      ]),
      name: relativePathSchema,
      size: z.number().finite().nonnegative().optional(),
      message: z.string().trim().min(1).max(500).optional(),
    })
    .strict(),
]);

const TABLE_DELIMITERS = [',', '\t', ';', '|'] as const;
const TABLE_ENCODINGS = ['utf-16le', 'utf-16be', 'gb18030'] as const;
const TABLE_READ_ENCODINGS = ['windows-1252'] as const;
export type TableDelimiter = (typeof TABLE_DELIMITERS)[number];
export type TableEncoding = (typeof TABLE_ENCODINGS)[number];
export type TableReadEncoding = (typeof TABLE_READ_ENCODINGS)[number];

export const delimitedTableRequestSchema = z
  .object({
    count: z.coerce.number().int().min(1).max(500),
    encoding: z.enum(TABLE_READ_ENCODINGS).optional(),
    start: z.coerce.number().int().nonnegative(),
  })
  .strict();

/** One page of a CSV/TSV table, read in segments. `rowCount` counts records
 *  including the first; `columnCount` is the widest record, capped, and
 *  `totalColumns` is the uncapped width. `editable` says whether the source
 *  is within the ceiling for opening it as text. */
export const delimitedTableResponseSchema = z.discriminatedUnion('kind', [
  z
    .object({
      columnCount: z.number().int().nonnegative(),
      delimiter: z.enum(TABLE_DELIMITERS),
      editable: z.boolean(),
      encoding: z.enum(TABLE_READ_ENCODINGS).optional(),
      kind: z.literal('table'),
      name: relativePathSchema,
      rowCount: z.number().int().nonnegative(),
      rows: z.array(z.array(z.string().max(32_768))).max(500),
      size: z.number().finite().nonnegative(),
      start: z.number().int().nonnegative(),
      totalColumns: z.number().int().nonnegative(),
      version: sourceVersionSchema,
    })
    .strict(),
  z
    .object({
      canOpenWindows1252: z.boolean().optional(),
      encoding: z.enum(TABLE_ENCODINGS).nullable(),
      kind: z.literal('unsupported-encoding'),
      name: relativePathSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('too-large'),
      name: relativePathSchema,
      size: z.number().finite().nonnegative(),
    })
    .strict(),
  z.object({ kind: z.literal('binary'), name: relativePathSchema }).strict(),
]);

export type DelimitedTable = z.infer<typeof delimitedTableResponseSchema>;

export const documentTextSaveRequestSchema = z
  .object({
    baseVersion: sourceVersionSchema,
    content: boundedSourceTextSchema,
    folderPath: folderPathSchema,
    path: relativePathSchema,
  })
  .strict();

export const documentTextOverwriteRequestSchema = z
  .object({
    content: boundedSourceTextSchema,
    folderPath: folderPathSchema,
    overwrite: z.literal(true),
    path: relativePathSchema,
  })
  .strict();

export const documentTextSaveResponseSchema = z
  .object({
    content: boundedSourceTextSchema,
    format: z.enum(['json', 'md', 'txt', 'csv']),
    indexWarning: z.string().trim().min(1).max(1_000).optional(),
    name: relativePathSchema,
    version: sourceVersionSchema,
  })
  .strict();

export const documentTextSaveFailureSchema = z
  .object({
    code: z.string().trim().min(1).max(64).optional(),
    currentVersion: sourceVersionSchema.nullable().optional(),
    error: z.string().trim().min(1).max(500),
  })
  .strict();

export type WorkspaceFilesWire = z.infer<typeof workspaceFilesSchema>;

/** Original JSON response of a file mutation, queried without replaying it. */
export const fileOperationReceiptSchema = z.object({
  status: z.number().int().min(200).max(599),
  body: z.unknown(),
}).strict();
