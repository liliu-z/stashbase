import { z } from "zod";

const counter = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => value.length < 19 || value <= "9223372036854775807");
const version = counter.refine((value) => value !== "0");
const id = z.string().uuid();
const relative = z.string().min(1).max(2048);
const cursor = z.string().min(1).max(4096);
const scopeVersion = z.number().int().positive();
const count = z.number().int().nonnegative();
const timestamp = z.string().datetime({ offset: true });
export const SHARE_MAX_TEXT_BYTES = 1_000_000;
const SHARE_MAX_IMAGE_BYTES = 5_000_000;
const SHARE_MAX_PDF_BYTES = 10_000_000;
const supportedScope = z.union([z.literal(1), z.literal(2), z.literal(3)]);
type ShareScope = z.infer<typeof supportedScope>;

/** Unknown or absent capability fields never authorize newer scopes. */
function allowedShareScopes(status: { allowedScopes?: number[] | undefined } | undefined): ShareScope[] {
  return ([1, 2, 3] as const).filter((scope) =>
    status?.allowedScopes ? status.allowedScopes.includes(scope) : scope === 1);
}
export function shareScopeAllowed(status: { allowedScopes?: number[] | undefined } | undefined, scope: number | null | undefined): boolean {
  return Boolean(status && allowedShareScopes(status).some((candidate) => candidate === scope));
}
export const SHARE_CANDIDATE_SAMPLE_SIZE = 8;
export const shareCandidatesSchema = z.object({ count, paths: z.array(relative).max(SHARE_CANDIDATE_SAMPLE_SIZE) });
export type ShareCandidates = z.infer<typeof shareCandidatesSchema>;

export const shareStatusSchema = z.object({
  generation: counter,
  grant: z.enum(["private", "active"]),
  scopeVersion: scopeVersion.nullable(),
  allowedScopes: z.array(scopeVersion).max(32).optional().catch(undefined),
  availability: z.enum(["available", "paused", "suspended", "rate_limited", "budget_limited"]),
  actions: z.object({ enable: z.boolean(), replace: z.boolean(), copy: z.boolean(), stop: z.boolean() }),
  usage: z.object({ used: counter, reserved: counter, limit: counter, resetAt: timestamp }),
  changedAt: timestamp.nullable(),
  enableBlockedBy: z.enum(["plan", "service", "suspended"]).optional(),
  retryAt: timestamp.nullable().optional(),
});
export const sharePendingSchema = z.object({
  action: z.enum(["enable", "replace", "stop"]), generation: counter,
});
export const shareOwnerStateSchema = z.object({
  available: z.boolean(), account: z.string(), stale: z.boolean().optional(),
  status: shareStatusSchema.optional(), checkedAt: timestamp.optional(), observedAt: timestamp.optional(), pending: sharePendingSchema.optional(),
});
const shareFileSchema = z.object({
  path: relative, version, kind: z.enum(["markdown", "text", "image", "pdf"]),
  size: z.number().int().min(0).max(SHARE_MAX_PDF_BYTES), updatedAt: timestamp,
}).refine(({ kind, size }) => size <= (kind === "image" ? SHARE_MAX_IMAGE_BYTES : kind === "pdf" ? SHARE_MAX_PDF_BYTES : SHARE_MAX_TEXT_BYTES));
export const shareCloudReviewSchema = z.object({
  name: z.string().min(1).max(200), generation: counter, syncEpoch: id, headSeq: counter, scopeVersion,
  includedCount: count, folderCount: count, excludedCount: count,
  included: z.array(shareFileSchema).max(200),
  excluded: z.array(z.object({ path: z.string(), reason: z.enum(["sync_path", "instruction", "recovery", "format", "size"]) })).max(200),
  nextCursor: cursor.optional(),
});
export const shareReviewSchema = shareCloudReviewSchema.extend({ reviewId: id, account: z.string() });
export const shareLinkSchema = z.object({ generation: counter,
  url: z.string().regex(/^https:\/\/stashbase\.ai\/share\/#[-_.~A-Za-z0-9]{1,512}$/),
});
export const shareStoppedSchema = z.object({ generation: counter, grant: z.literal("private") });
export const shareOriginalSchema = z.object({ text: z.string().nullable() });
export const shareActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }),
  z.object({ action: z.literal("review"), cursor: cursor.optional(), reviewId: id.optional(), scopeVersion: supportedScope.optional() }),
  z.object({ action: z.literal("read"), reviewId: id, path: relative, version }),
  z.object({ action: z.literal("enable"), reviewId: id }),
  z.object({ action: z.literal("replace"), reviewId: id }),
  z.object({ action: z.literal("copy"), generation: counter }),
  z.object({ action: z.literal("stop"), generation: counter }),
]);
export const shareSelectionSchema = z.object({
  project: id, accountGeneration: z.string(), root: z.string().min(1).optional(), scope: z.string().optional(),
}).refine(({ root, scope }) => Boolean(root) === Boolean(scope));
export type ShareStatus = z.infer<typeof shareStatusSchema>;
export type ShareOwnerState = z.infer<typeof shareOwnerStateSchema>;
export type SharePending = z.infer<typeof sharePendingSchema>;
export type ShareCloudReview = z.infer<typeof shareCloudReviewSchema>;
export type ShareFile = z.infer<typeof shareFileSchema>;
export type ShareAction = z.infer<typeof shareActionSchema>;
export type ShareSelection = z.infer<typeof shareSelectionSchema>;


/** A review records the status evidence it actually displayed. Unknown remains explicit. */
export function shareEvidenceFingerprint(state: ShareOwnerState | undefined): string {
  if (!state || state.stale || !state.status || state.pending) {
    if (state?.available === false) return "unavailable";
    return ["unknown", state?.status?.generation, state?.pending?.action, state?.pending?.generation].join(":");
  }
  return [state.status.grant, state.status.generation, state.status.scopeVersion].join(":");
}
