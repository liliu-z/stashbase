import { z } from "zod";

export const DOCUMENT_EXPORT_CHANNEL = "document:export";
export const DOCUMENT_EXPORT_CAPABILITY = "document.export";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_MARKDOWN_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGES = 64;

const maxEncoded = (bytes: number) => Math.ceil(bytes / 3) * 4;

const exportFormatSchema = z.enum(["docx", "pdf"]);

const documentExportFailureKindSchema = z.enum([
  "busy",
  "conversion-failed",
  "destination-invalid",
  "destination-protected",
  "destination-unwritable",
  "image-invalid",
  "image-missing",
  "image-too-large",
  "image-unsupported",
  "invalid-request",
  "too-complex",
  "too-large",
  "unauthorized",
  "unavailable",
]);

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;

export const documentExportRequestSchema = z
  .object({
    operationId: z.string().uuid(),
    format: exportFormatSchema,
    name: z.string().min(1).max(240),
    markdown: z
      .string()
      .max(MAX_MARKDOWN_BYTES)
      .refine((value) => utf8Bytes(value) <= MAX_MARKDOWN_BYTES),

    images: z
      .array(
        z
          .object({
            url: z.string().min(1).max(4096),
            base64: z
              .string()
              .min(4)
              .max(maxEncoded(MAX_IMAGE_BYTES))
              .refine(
                (value) =>
                  value.length % 4 === 0 &&
                  !/[^A-Za-z0-9+/=]/u.test(value) &&
                  !value.replace(/={1,2}$/u, "").includes("="),
              ),
          })
          .strict(),
      )
      .max(MAX_IMAGES),
  })
  .strict()
  .refine(
    ({ images }) =>
      images.reduce((sum, item) => sum + item.base64.length, 0) <=
      maxEncoded(MAX_TOTAL_IMAGE_BYTES) + MAX_IMAGES * 4,
    "Export images exceed the total size limit.",
  );

export const documentExportResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("success"),
      name: z.string().min(1).max(512),
    })
    .strict(),

  z
    .object({
      status: z.literal("cancelled"),
    })
    .strict(),

  z
    .object({
      status: z.literal("failed"),
      kind: documentExportFailureKindSchema,
    })
    .strict(),
]);

export type DocumentExportFailureKind = z.infer<typeof documentExportFailureKindSchema>;

export type DocumentExportRequest = z.infer<typeof documentExportRequestSchema>;

export type DocumentExportResult = z.infer<typeof documentExportResultSchema>;
