import { z } from "zod";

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
    selection: z.union([
      z.object({ name: z.string().trim().min(1).max(200) }),
      z.object({ project: id }),
    ]),
  }),
  z.object({ action: z.enum(["pause", "resume", "disconnect", "refresh"]) }),
  z.object({ action: z.literal("approve"), review }),
  z.object({ action: z.literal("recover"), reviewed: reviewedRecovery }),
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
  }),
  z.object({ action: z.literal("delete-cloud"), project: id }),
]);
export type SyncAction = z.infer<typeof syncActionSchema>;
const syncStatus = z.enum(["synced", "syncing", "offline", "paused", "needs-attention"]);
export const syncSummariesSchema = z.object({
  available: z.boolean(),
  accountGeneration: z.string().nullable(),
  projects: z.array(z.object({
    root: z.string(),
    scope: z.string(),
    binding: z.object({
      status: syncStatus,
      reason: z.string().optional(),
      foreign: z.boolean().optional(),
      checkedAt: z.string().optional(),
    }).nullable(),
  })),
});
export const syncStatusSchema = z.object({
  available: z.boolean(),
  accountGeneration: z.string().nullable().optional(),
  scope: z.string().optional(),
  account: z.string().optional(),
  detached: z.number().int().optional(),
  binding: z
    .object({
      project: id.optional(),
      status: syncStatus,
      reason: z.string().optional(),
      foreign: z.boolean().optional(),
      checkedAt: z.string().optional(),
      deletes: review.optional(),
      pending: z.number().optional(),
      skips: z.array(z.object({ nativePath: z.string(), reason: z.string() })).optional(),
      recovery: reviewedRecovery.optional(),
    })
    .nullable()
    .optional(),
});
export const syncUsageSchema = z.object({
  usedBytes: counter,
  limitBytes: counter,
  projectCount: z.number().int(),
});
export const syncPreviewSchema = z.object({
  previewId: id,
  account: z.string(),
  count: z.number(),
  bytes: z.number(),
  skippedCount: z.number(),
  skips: z.array(z.object({ path: z.string(), reason: z.string() })),
  usage: syncUsageSchema,
  projects: z.array(z.object({ id, name: z.string() })),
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
