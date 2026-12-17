import { z } from 'zod';

const folderPathSchema = z.string().trim().min(1).max(4096);
const relativePathSchema = z.string().trim().min(1).max(4096);
const countSchema = z.number().int().nonnegative();
const laneSchema = z.enum(['light', 'heavy']);

export const conversionProgressSchema = z.discriminatedUnion('phase', [
  z.object({ lane: laneSchema, phase: z.literal('queued'), tasksAhead: countSchema }).strict(),
  z.object({ lane: laneSchema, phase: z.literal('yielded'), tasksAhead: countSchema }).strict(),
  z
    .object({
      currentPage: z.number().int().positive().optional(),
      phase: z.literal('extracting'),
    })
    .strict(),
]);

/** The `lastError` the host records when a full disk stopped preparation,
 *  so the renderer can name the remedy instead of a generic failure. */
export const PREPARATION_DISK_FULL_ERROR =
  'not enough disk space to prepare this file; free up space, then Reprocess';

export const preparationFailureSchema = z
  .object({
    attempts: countSchema,
    lastError: z.string().max(4096),
    path: relativePathSchema,
    status: z.enum(['failed', 'cancelled']),
  })
  .strict();

const indexWarningSchema = z
  .object({ at: z.string().min(1).max(64), message: z.string().max(4096) })
  .strict();

const preparationPauseSchema = z
  .object({
    activeBytes: countSchema.optional(),
    limitBytes: countSchema.optional(),
    reason: z.enum(['large_queue', 'on_demand_skipped', 'cache_budget', 'disk_full']),
    remainingCount: countSchema,
  })
  .strict();

/** `GET /api/index-status?folder=` — the folder-scoped search and
 *  preparation snapshot. Unknown extra fields are tolerated so a server that
 *  adds display-only counters does not invalidate an older renderer. */
export const indexStatusResponseSchema = z
  .object({
    /** Conversion progress keyed by visible source path. Used by PDF/image
     *  preview banners for queue/extraction copy. */
    conversionProgress: z.record(relativePathSchema, conversionProgressSchema),
    /** Global in-memory scheduler change counter. Display-only notification;
     *  derived artifacts remain the conversion source of truth. */
    conversionRevision: countSchema,
    /** Per-source refresh tokens for derived previews. */
    conversionVersions: z.record(relativePathSchema, countSchema),
    /** Absolute path of the folder this status describes. */
    folder: folderPathSchema,
    /** The last reconcile's warning about folders that could not be read. */
    indexWarning: indexWarningSchema.nullable().default(null),
    /** Sources that are queued or running. */
    pendingConversions: z.array(relativePathSchema).max(100_000),
    /** Persistent preparation failures; survive app restart (AppData
     *  `state.db`). Drive row markers, viewer banners, and Reprocess. */
    preparationFailures: z.array(preparationFailureSchema).max(100_000),
    /** Present when automatic background preparation paused at a resource
     *  boundary or was skipped by the user for this project. */
    preparationPause: preparationPauseSchema.nullable().optional(),
    /** Visible searchable sources found by the folder's last reconcile. */
    total: countSchema,
    /** Bumped on every external fs event (after self-write filtering); the
     *  renderer refetches `/api/files` on change. */
    treeVersion: countSchema,
  })
  .passthrough();

export const indexStatusFailureSchema = z
  .object({
    code: z.string().trim().min(1).max(64).optional(),
    error: z.string().trim().min(1).max(500),
  })
  .passthrough();

export const indexStatusAcknowledgementSchema = z.object({ ok: z.literal(true) }).passthrough();

/** `POST /api/sync?folder=` — the folder-explicit reconcile the renderer
 *  requests after an Agent changes files. Only cancellation matters to the
 *  renderer. */
export const folderSyncResponseSchema = z
  .object({ cancelled: z.boolean().optional() })
  .passthrough();

export type IndexStatusResponseWire = z.infer<typeof indexStatusResponseSchema>;
