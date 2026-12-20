import { z } from 'zod';

import {
  MAX_EXPORT_WARNINGS,
  MAX_MARKDOWN_BYTES,
  documentExportWarningSchema,
} from '../electron/document-export.ts';

export const DOCUMENT_EXPORT_WARNINGS_HEADER = 'x-stashbase-export-warnings';

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;

export const serverDocumentExportRequestSchema = z
  .object({
    folderPath: z.string().min(1).max(4096).optional(),
    sourcePath: z.string().min(1).max(4096),
    name: z.string().min(1).max(512),
    markdown: z
      .string()
      .max(MAX_MARKDOWN_BYTES)
      .refine((value) => utf8Bytes(value) <= MAX_MARKDOWN_BYTES),
  })
  .strict();

export const serverPdfHtmlResponseSchema = z
  .object({
    html: z.string(),
    warnings: z.array(documentExportWarningSchema).max(MAX_EXPORT_WARNINGS),
  })
  .strict();

export const serverExportPublishedRequestSchema = z
  .object({
    targetPath: z.string().min(1).max(4096),
  })
  .strict();

export type ServerDocumentExportRequest = z.infer<typeof serverDocumentExportRequestSchema>;
