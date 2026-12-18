import { z } from 'zod';

export const DOCUMENT_EXPORT_CHANNEL = 'document:export';
export const DOCUMENT_EXPORT_REVEAL_CHANNEL = 'document:export-reveal';
export const DOCUMENT_EXPORT_CAPABILITY = 'document.export';

export const MAX_MARKDOWN_BYTES = 8 * 1024 * 1024;
export const MAX_EXPORT_WARNINGS = 64;

const exportFormatSchema = z.enum(['docx', 'pdf']);

const documentExportWarningKindSchema = z.enum([
  'image-remote-skipped',
  'image-missing-skipped',
  'image-unsupported-skipped',
  'image-invalid-skipped',
  'image-too-large-skipped',
]);

export const documentExportWarningSchema = z
  .object({
    kind: documentExportWarningKindSchema,
    target: z.string().min(1).max(512),
  })
  .strict();

const documentExportFailureKindSchema = z.enum([
  'busy',
  'conversion-failed',
  'destination-invalid',
  'destination-protected',
  'destination-unwritable',
  'invalid-request',
  'too-complex',
  'too-large',
  'unauthorized',
  'unavailable',
]);

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;

export const documentExportRequestSchema = z
  .object({
    operationId: z.string().uuid(),
    format: exportFormatSchema,
    name: z.string().min(1).max(512),
    /** Registered project root for project-scoped Markdown; omitted for standalone external files. */
    folderPath: z.string().min(1).max(4096).optional(),
    /** Path relative to `folderPath` (or filename for standalone external files). */
    sourcePath: z.string().min(1).max(4096),
    markdown: z
      .string()
      .max(MAX_MARKDOWN_BYTES)
      .refine((value) => utf8Bytes(value) <= MAX_MARKDOWN_BYTES),
  })
  .strict();

export const documentExportResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('success'),
      name: z.string().min(1).max(512),
      receiptId: z.string().uuid(),
      warnings: z.array(documentExportWarningSchema).max(MAX_EXPORT_WARNINGS),
    })
    .strict(),
  z
    .object({
      status: z.literal('cancelled'),
    })
    .strict(),
  z
    .object({
      status: z.literal('failed'),
      kind: documentExportFailureKindSchema,
    })
    .strict(),
]);

export const documentExportRevealRequestSchema = z
  .object({
    receiptId: z.string().uuid(),
  })
  .strict();

export const documentExportRevealResultSchema = z
  .object({
    ok: z.boolean(),
  })
  .strict();

export type ExportFormat = z.infer<typeof exportFormatSchema>;
export type DocumentExportWarningKind = z.infer<typeof documentExportWarningKindSchema>;
export type DocumentExportWarning = z.infer<typeof documentExportWarningSchema>;
export type DocumentExportFailureKind = z.infer<typeof documentExportFailureKindSchema>;
export type DocumentExportRequest = z.infer<typeof documentExportRequestSchema>;
export type DocumentExportResult = z.infer<typeof documentExportResultSchema>;
export type DocumentExportRevealResult = z.infer<typeof documentExportRevealResultSchema>;
