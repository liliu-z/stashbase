import { z } from "zod";

const counter = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => BigInt(value) <= 9223372036854775807n);
const id = z.string().uuid();
const titleSchema = z.string().trim().min(1).max(200);

const publishQuotaDimensionSchema = z.enum(["publications", "projects", "files", "bytes"]);
export type PublishQuotaDimension = z.infer<typeof publishQuotaDimensionSchema>;

const publishUsageSchema = z.object({
  usedBytes: counter,
  limitBytes: counter,
  publicationCount: z.number().int().nonnegative().optional(),
  publicationLimit: z.number().int().positive().optional(),
  fileCount: z.number().int().nonnegative().optional(),
  fileLimit: z.number().int().positive().optional(),
});
export type PublishUsageWire = z.infer<typeof publishUsageSchema>;

const publishDiffCountsSchema = z.object({
  added: z.number().int().nonnegative(),
  modified: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
});
export type PublishDiffCountsWire = z.infer<typeof publishDiffCountsSchema>;

const publishProgressSchema = z.object({
  phase: z.enum(["preparing", "uploading", "committing"]),
  filesUploaded: z.number().int().nonnegative(),
  totalUploads: z.number().int().nonnegative(),
  bytesUploaded: z.number().int().nonnegative(),
  totalUploadBytes: z.number().int().nonnegative(),
});
export type PublishProgressWire = z.infer<typeof publishProgressSchema>;

const publicationSummarySchema = z.object({
  id,
  slug: z.string().min(1).max(200),
  url: z.string().url(),
  title: z.string(),
  activeReleaseId: id,
  activeReleaseNumber: z.number().int().positive(),
  fileCount: z.number().int().nonnegative(),
  storageBytes: counter,
  publishedAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  boundRoot: z.string().optional(),
});

export const publishActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status"), checkChanges: z.boolean().optional() }),
  z.object({ action: z.literal("preview") }),
  z.object({ action: z.literal("publish"), previewId: id, title: titleSchema }),
  z.object({ action: z.literal("cancel") }),
  z.object({ action: z.literal("unpublish") }),
]);
export type PublishAction = z.infer<typeof publishActionSchema>;

export const publishAccountActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }),
  z.object({
    action: z.literal("unpublish"),
    publicationId: id,
    expectedReleaseId: id.optional(),
  }),
]);

const publishTargetViewSchema = z.object({
  publicationId: id,
  slug: z.string().min(1).max(200),
  url: z.string().url(),
  title: z.string(),
  releaseId: id,
  releaseNumber: z.number().int().positive(),
  fileCount: z.number().int().nonnegative(),
  storageBytes: z.number().int().nonnegative(),
  publishedAt: z.string().datetime(),
  hasUnpublishedChanges: z.boolean(),
  changedCounts: publishDiffCountsSchema.optional(),
});

export const publishStatusSchema = z.object({
  available: z.boolean(),
  accountGeneration: z.string().nullable().optional(),
  scope: z.string().optional(),
  account: z.string().optional(),
  root: z.string().optional(),
  target: publishTargetViewSchema.nullable().optional(),
  activeJob: z
    .object({
      jobId: id,
      progress: publishProgressSchema,
    })
    .nullable()
    .optional(),
});
export type PublishStatusWire = z.infer<typeof publishStatusSchema>;

export const publishPreviewSchema = z.object({
  previewId: id,
  account: z.string(),
  root: z.string(),
  defaultTitle: z.string(),
  existingPublication: z
    .object({
      id,
      slug: z.string().min(1).max(200),
      url: z.string().url(),
      title: z.string(),
      releaseNumber: z.number().int().positive(),
    })
    .optional(),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  uploadFileCount: z.number().int().nonnegative(),
  uploadBytes: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  skips: z.array(z.object({ path: z.string(), reason: z.string() })),
  diff: publishDiffCountsSchema,
  remoteChanged: z.boolean().optional(),
  usage: publishUsageSchema,
  projectedUsage: publishUsageSchema.optional(),
  exceeded: z.array(publishQuotaDimensionSchema).optional(),
});
export type PublishPreviewWire = z.infer<typeof publishPreviewSchema>;

export const publishExecuteResponseSchema = z.object({
  publication: publicationSummarySchema,
  release: z.object({
    id,
    number: z.number().int().positive(),
    fileCount: z.number().int().nonnegative(),
    storageBytes: counter,
    publishedAt: z.string().datetime(),
  }),
});
export type PublishExecuteResponseWire = z.infer<typeof publishExecuteResponseSchema>;

export const publishListResponseSchema = z.object({
  publications: z.array(publicationSummarySchema),
  usage: publishUsageSchema,
});
export type PublishListResponseWire = z.infer<typeof publishListResponseSchema>;
