import { z } from "zod";
import { shareCandidatesSchema, shareOwnerStateSchema, shareStatusSchema } from "./file-sync-share.js";

const relative = z.string().min(1).max(4096);
const counter = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => BigInt(value) <= 9223372036854775807n);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().uuid();
const cursor = z.string().max(8192).nullable();
const review = z.object({
  paths: z.array(z.object({ path: relative, expectedVersion: counter })).max(100_000),
  baselineCount: z.number().int().nonnegative(),
});
const reviewedRecovery = z.array(z.object({ path: relative, digest })).max(100_000);
export const syncActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }),
  z.object({ action: z.literal("preview") }),
  z.object({
    action: z.literal("enable"),
    previewId: id,
    discardPending: z.boolean().optional(),
    sharingFingerprint: z.string().max(256).optional(),
    selection: z.union([
      z.object({ name: z.string().trim().min(1).max(200) }),
      z.object({ project: id }),
    ]),
  }),
  z.object({ action: z.literal("transfer-review") }),
  z.object({ action: z.enum(["pause", "resume", "disconnect", "refresh"]), transferReviewId: id.optional(), sharingFingerprint: z.string().max(256).optional() }),
  z.object({ action: z.literal("approve"), review }),
  z.object({ action: z.literal("recover"), reviewed: reviewedRecovery, sharingFingerprint: z.string().max(256).optional() }),
  z.object({ action: z.literal("usage") }),
  z.object({ action: z.literal("agent-access") }),
  z.object({ action: z.literal("set-agent-access"), enabled: z.boolean() }),
  z.object({ action: z.literal("agent-reference"), relative }),
  z.object({ action: z.literal("recover-detached") }),
  z.object({ action: z.literal("history"), relative: relative.nullable(), cursor }),
  z.object({
    action: z.literal("restore"),
    relative,
    versionId: id,
    expectedVersion: counter,
    copy: z.boolean(),
    sharingFingerprint: z.string().max(256).optional(),
  }),
]);
export const syncPublishedActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("published-projects") }),
  z.object({ action: z.literal("unpublish-review"), project: id }),
  z.object({ action: z.literal("unpublish"), project: id, reviewId: id, acknowledgeLoss: z.boolean() }),
]);
export type SyncAction = z.infer<typeof syncActionSchema>;
const syncStatus = z.enum(["synced", "syncing", "offline", "paused", "needs-attention"]);
const firstTransferProgress = z.object({
  filesTransferred: z.number().int().nonnegative(),
  totalFiles: z.number().int().nonnegative(),
  bytesTransferred: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
});
export const quotaProjectionSchema = z.object({
  usedBytes: counter,
  limitBytes: counter,
  projectCount: z.number().int().nonnegative(),
  projectLimit: z.number().int().positive().optional().catch(undefined),
  fileCount: z.number().int().nonnegative().optional().catch(undefined),
  fileLimit: z.number().int().positive().optional().catch(undefined),
});
export type QuotaProjection = z.infer<typeof quotaProjectionSchema>;
export const syncUsageSchema = quotaProjectionSchema.extend({
  syncBytes: counter.optional().catch(undefined),
  publishBytes: counter.optional().catch(undefined),
  access: z.enum(["full", "retrieve"]).optional().catch(undefined),
  shareTransfer: shareStatusSchema.shape.usage.optional().catch(undefined),
});
const quotaDimensions = z.array(z.enum(["projects", "files", "bytes"]));
export const syncSummariesSchema = z.object({
  available: z.boolean(),
  sharingAvailable: z.boolean().optional(),
  accountGeneration: z.string().nullable(),
  projects: z.array(z.object({
    root: z.string(),
    scope: z.string(),
    pendingPublication: z.object({ name: z.string(), createdAt: z.string(), project: id.optional() }).optional(),
    binding: z.object({
      project: id.optional(),
      share: shareOwnerStateSchema.optional(),
      status: syncStatus,
      reason: z.string().optional(),
      foreign: z.boolean().optional(),
      checkedAt: z.string().optional(),
      progress: firstTransferProgress.optional(),
      exceeded: quotaDimensions.optional(),
      retryAt: z.string().optional(),
    }).nullable(),
  })),
});
export const syncStatusSchema = z.object({
  agentReadsAvailable: z.boolean().optional(),
  clientVersion: z.string().optional(),
  available: z.boolean(),
  sharingAvailable: z.boolean().optional(),
  accountGeneration: z.string().nullable().optional(),
  scope: z.string().optional(),
  account: z.string().optional(),
  detached: z.number().int().optional(),
  pendingPublication: z.object({ name: z.string(), createdAt: z.string(), project: id.optional() }).optional(),
  binding: z
    .object({
      project: id.optional(),
      share: shareOwnerStateSchema.optional(),
      shareCandidates: shareCandidatesSchema.optional(),
      status: syncStatus,
      reason: z.string().optional(),
      foreign: z.boolean().optional(),
      checkedAt: z.string().optional(),
      progress: firstTransferProgress.optional(),
      exceeded: quotaDimensions.optional(),
      retryAt: z.string().optional(),
      retrieveOnly: z.boolean().optional(),
      projectedUsage: quotaProjectionSchema.optional().catch(undefined),
      deletes: review.optional(),
      pending: z.number().optional(),
      skips: z.array(z.object({ nativePath: z.string(), reason: z.string() })).optional(),
      recovery: reviewedRecovery.optional(),
    })
    .nullable()
    .optional(),
});
export const syncTransferReviewSchema = z.object({ reviewId: id, candidates: shareCandidatesSchema.optional(), complete: z.boolean(), skippedCount: z.number().int().nonnegative() });
const publishedProject = z.object({
  storageBytes: counter.optional(),
  id, name: z.string(), createdAt: z.string().optional(), fileCount: z.number().int().optional(),
  boundRoot: z.string().optional(), bindingPaused: z.boolean().optional(),
});
export const syncPublishedProjectsSchema = z.object({ sharingAvailable: z.boolean().optional(), projects: z.array(publishedProject), usage: syncUsageSchema });
export const syncUnpublishReviewSchema = z.object({
  reviewId: id, account: z.string(), project: publishedProject,
  unverifiedCount: z.number().int().nonnegative().nullable(), sampleUnverifiedPaths: z.array(z.string()).optional(),
});
export const syncPreviewSchema = z.object({
  sharingAvailable: z.boolean().optional(),
  shareCandidates: shareCandidatesSchema.optional(),
  previewId: id,
  account: z.string(),
  count: z.number(),
  bytes: z.number(),
  skippedCount: z.number(),
  skips: z.array(z.object({ path: z.string(), reason: z.string() })),
  usage: syncUsageSchema,
  projects: z.array(publishedProject),
  projectedUsage: syncUsageSchema.optional(),
  exceeded: z.array(z.enum(["projects", "files", "bytes"])).optional(),
  connectProjectedUsage: z.record(z.string(), syncUsageSchema).optional(),
  pendingPublication: z.object({ name: z.string(), createdAt: z.string(), project: id.optional(), canRetry: z.boolean() }).optional(),
});
export const syncHistorySchema = z.union([
  z.object({
    deletedPaths: z.array(
      z.object({
        path: relative,
        tombstoneVersion: counter,
        latestVersionId: id,
        deletedAt: z.string(),
      }),
    ),
    nextCursor: cursor,
  }),
  z.object({
    versions: z.array(
      z.object({
        versionId: id,
        path: relative,
        version: counter,
        size: z.number(),
        createdAt: z.string(),
        expiresAt: z.string(),
      }),
    ),
    nextCursor: cursor,
    currentVersion: counter,
  }),
]);

export const syncAgentAccessSchema = z.object({ available: z.boolean(), enabled: z.boolean() });
export const syncAgentReferenceSchema = z.object({ reference: z.string() });
