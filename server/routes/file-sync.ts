import type { Express, Request, Response } from "express";
import { syncActionSchema, syncPublishedActionSchema, type SyncAction } from "../../shared/protocols/http/file-sync.ts";
import { shareActionSchema, shareSelectionSchema, type ShareCloudReview } from "../../shared/protocols/http/file-sync-share.ts";
import {
  cloudShareErrorCodeSchema,
  cloudSyncErrorCodeSchema,
  type TelemetryEvent,
} from "../../shared/protocols/http/telemetry.ts";
import { hostedAccountGeneration, stashbaseClientVersion } from "../hosted-account.ts";
import { guardExplicitFolder } from "../http.ts";
import { localSyncBetaEnabled } from "../file-sync/events.ts";
import type { FileSyncService } from "../file-sync/service.ts";
import { RemoteSyncError, type QuotaDimension } from "../file-sync/protocol.ts";
import { telemetry } from "../telemetry.ts";

type SyncOperationEvent = Extract<TelemetryEvent, { event: "cloud_sync_operation_result" }>;
type ShareResultEvent = Extract<TelemetryEvent, { event: "cloud_share_result" }>;

const BLOCKED_SYNC_ERROR_CODES = new Set([
  "acknowledgement-required",
  "auth",
  "auth_required",
  "pause-required",
  "preview-expired",
  "publication-review-required",
  "retrieve-only",
  "scope-changed",
  "share-disabled",
  "share_precondition_failed",
  "sync_access_denied",
  "sync_agent_access_denied",
  "sync_precondition_failed",
  "sync_quota_exceeded",
  "transfer_review_changed",
  "transfer_review_required",
]);

const BLOCKED_SHARE_ERROR_CODES = new Set([
  "auth",
  "scope-changed",
  "share-disabled",
  "share-pending",
  "share-pending-unavailable",
  "share_media_preview_unavailable",
  "share_precondition_failed",
  "share_scope_unsupported",
]);

function syncErrorOutcome(code: string, aborted = false): "cancelled" | "blocked" | "failed" {
  if (aborted || code === "cancelled") return "cancelled";
  if (BLOCKED_SYNC_ERROR_CODES.has(code)) return "blocked";
  return "failed";
}

function shareErrorOutcome(code: string, aborted = false): "cancelled" | "blocked" | "failed" {
  if (aborted || code === "cancelled") return "cancelled";
  if (BLOCKED_SHARE_ERROR_CODES.has(code)) return "blocked";
  return "failed";
}

function syncTelemetryAction(input: SyncAction): SyncOperationEvent["action"] | null {
  switch (input.action) {
    case "status":
    case "usage":
    case "agent-access":
      return null;
    case "enable":
      return "name" in input.selection ? "enable_create" : "enable_connect";
    case "transfer-review":
      return "transfer_review";
    case "approve":
      return "approve_deletes";
    case "recover-detached":
      return "recover_detached";
    case "set-agent-access":
      return "set_agent_access";
    case "agent-reference":
      return "agent_reference";
    default:
      return input.action;
  }
}

export function mountFileSyncRoutes(
  app: Express,
  service: FileSyncService,
  options: {
    recordTelemetry?: (event: TelemetryEvent) => void;
    accountGeneration?: () => string | undefined;
  } = {},
) {
  const currentAccountGeneration = options.accountGeneration ?? hostedAccountGeneration;
  const captureScoped = (): ((event: TelemetryEvent) => void) => {
    if (options.recordTelemetry) return options.recordTelemetry;
    const scoped = telemetry.scoped();
    return (event) => { scoped(event); };
  };
  const recordSyncResult = (
    capture: (event: TelemetryEvent) => void,
    action: SyncOperationEvent["action"],
    outcome: SyncOperationEvent["outcome"],
    startedAt: number,
    extra: {
      errorCode?: string;
      fileCount?: number;
      skippedCount?: number;
      totalBytes?: number;
      exceeded?: QuotaDimension[];
      discardPending?: boolean;
      acknowledgeLoss?: boolean;
      historyScope?: "file" | "deleted";
      restoreMode?: "overwrite" | "copy";
      agentAccessEnabled?: boolean;
    } = {},
  ) => {
    capture({
      event: "cloud_sync_operation_result",
      action,
      outcome,
      elapsed_ms: Math.max(0, Math.round(performance.now() - startedAt)),
      ...(extra.errorCode !== undefined ? { error_code: cloudSyncErrorCodeSchema.parse(extra.errorCode) } : {}),
      ...(extra.fileCount !== undefined ? { file_count: extra.fileCount } : {}),
      ...(extra.skippedCount !== undefined ? { skipped_count: extra.skippedCount } : {}),
      ...(extra.totalBytes !== undefined ? { total_bytes: extra.totalBytes } : {}),
      ...(extra.exceeded?.length ? { exceeded: extra.exceeded } : {}),
      ...(extra.discardPending !== undefined ? { discard_pending: extra.discardPending } : {}),
      ...(extra.acknowledgeLoss !== undefined ? { acknowledge_loss: extra.acknowledgeLoss } : {}),
      ...(extra.historyScope !== undefined ? { history_scope: extra.historyScope } : {}),
      ...(extra.restoreMode !== undefined ? { restore_mode: extra.restoreMode } : {}),
      ...(extra.agentAccessEnabled !== undefined ? { agent_access_enabled: extra.agentAccessEnabled } : {}),
    });
  };
  const recordShareResult = (
    capture: (event: TelemetryEvent) => void,
    action: ShareResultEvent["action"],
    outcome: ShareResultEvent["outcome"],
    startedAt: number,
    extra: {
      errorCode?: string;
      scopeVersion?: 1 | 2 | 3;
      includedCount?: number;
      excludedCount?: number;
      hasMore?: boolean;
    } = {},
  ) => {
    capture({
      event: "cloud_share_result",
      action,
      outcome,
      elapsed_ms: Math.max(0, Math.round(performance.now() - startedAt)),
      ...(extra.errorCode !== undefined ? { error_code: cloudShareErrorCodeSchema.parse(extra.errorCode) } : {}),
      ...(extra.scopeVersion !== undefined ? { scope_version: extra.scopeVersion } : {}),
      ...(extra.includedCount !== undefined ? { included_count: extra.includedCount } : {}),
      ...(extra.excludedCount !== undefined ? { excluded_count: extra.excludedCount } : {}),
      ...(extra.hasMore !== undefined ? { has_more: extra.hasMore } : {}),
    });
  };
  app.get("/api/file-sync/projects", (_req, res) => {
    res.json({ ...service.summaries(), accountGeneration: currentAccountGeneration() ?? null });
  });
  const sendSyncError = (res: Response, error: unknown) => {
    const code = error instanceof RemoteSyncError ? error.code : "local-error";
    res.status(code === "sync_precondition_failed" || code === "share_precondition_failed" ? 412 : 409).json({ code,
      ...(error instanceof RemoteSyncError && error.projectedUsage ? { projectedUsage: error.projectedUsage } : {}),
      ...(error instanceof RemoteSyncError && error.exceeded ? { exceeded: error.exceeded } : {}),
    });
  };
  app.post("/api/file-sync/share", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const action = shareActionSchema.safeParse(req.body);
    const selection = shareSelectionSchema.safeParse(req.body);
    if (!action.success || !selection.success) { res.status(422).json({ code: "invalid-request" }); return; }
    const trackedAction: ShareResultEvent["action"] | null =
      action.data.action === "status" || action.data.action === "read" ? null : action.data.action;
    const capture = captureScoped();
    const startedAt = performance.now();
    const assertAccount = () => {
      if (selection.data.accountGeneration !== currentAccountGeneration()) throw new RemoteSyncError("scope-changed");
    };
    try {
      assertAccount();
      const result = await service.share(selection.data, action.data, assertAccount);
      assertAccount();
      if (trackedAction) {
        const review = trackedAction === "review" ? (result as ShareCloudReview) : undefined;
        const scopeVersion =
          review?.scopeVersion === 1 || review?.scopeVersion === 2 || review?.scopeVersion === 3
            ? review.scopeVersion
            : action.data.action === "review"
              ? action.data.scopeVersion
              : undefined;
        recordShareResult(capture, trackedAction, "success", startedAt, {
          ...(scopeVersion !== undefined ? { scopeVersion } : {}),
          ...(review
            ? {
                includedCount: review.includedCount,
                excludedCount: review.excludedCount,
                hasMore: Boolean(review.nextCursor),
              }
            : {}),
        });
      }
      res.json(result);
    } catch (error) {
      if (trackedAction) {
        const code = error instanceof RemoteSyncError ? error.code : "local-error";
        recordShareResult(capture, trackedAction, shareErrorOutcome(code), startedAt, {
          errorCode: code,
          ...(action.data.action === "review" && action.data.scopeVersion !== undefined
            ? { scopeVersion: action.data.scopeVersion }
            : {}),
        });
      }
      sendSyncError(res, error);
    }
  });
  app.post("/api/file-sync/published", async (req, res) => {
    const parsed = syncPublishedActionSchema.safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ code: "invalid-request" }); return; }
    const input = parsed.data;
    const trackedAction: SyncOperationEvent["action"] | null =
      input.action === "published-projects"
        ? null
        : input.action === "unpublish-review"
          ? "unpublish_review"
          : "unpublish";
    const capture = captureScoped();
    const startedAt = performance.now();
    const generation = currentAccountGeneration() ?? null;
    if (req.body.accountGeneration !== generation) {
      if (trackedAction) {
        recordSyncResult(capture, trackedAction, "blocked", startedAt, {
          errorCode: "scope-changed",
          ...(input.action === "unpublish" ? { acknowledgeLoss: input.acknowledgeLoss } : {}),
        });
      }
      res.status(409).json({ code: "scope-changed" });
      return;
    }
    try {
      if (input.action === "published-projects") res.json(await service.publishedProjects());
      else if (input.action === "unpublish-review") {
        const review = await service.reviewUnpublish(input.project);
        recordSyncResult(capture, "unpublish_review", "success", startedAt, {
          ...(review.unverifiedCount !== null ? { fileCount: review.unverifiedCount } : {}),
        });
        res.json(review);
      } else {
        const result = await service.unpublish(input.project, input.reviewId, input.acknowledgeLoss);
        recordSyncResult(capture, "unpublish", "success", startedAt, {
          acknowledgeLoss: input.acknowledgeLoss,
        });
        res.json(result);
      }
    } catch (error) {
      if (trackedAction) {
        const code = error instanceof RemoteSyncError ? error.code : "local-error";
        recordSyncResult(capture, trackedAction, syncErrorOutcome(code), startedAt, {
          errorCode: code,
          ...(error instanceof RemoteSyncError && error.exceeded?.length ? { exceeded: error.exceeded } : {}),
          ...(input.action === "unpublish" ? { acknowledgeLoss: input.acknowledgeLoss } : {}),
        });
      }
      sendSyncError(res, error);
    }
  });
  const handle = async (req: Request, res: Response, registered = false) => {
    const parsed = syncActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ code: "invalid-request" });
      return;
    }
    const input = parsed.data;
    const trackedAction = syncTelemetryAction(input);
    const capture = captureScoped();
    const startedAt = performance.now();
    const baseExtra = {
      ...(input.action === "enable" && input.discardPending !== undefined ? { discardPending: input.discardPending } : {}),
      ...(input.action === "approve" ? { fileCount: input.review.paths.length } : {}),
      ...(input.action === "recover" ? { fileCount: input.reviewed.length } : {}),
      ...(input.action === "history" ? { historyScope: (input.relative === null ? "deleted" : "file") as "file" | "deleted" } : {}),
      ...(input.action === "restore" ? { restoreMode: (input.copy ? "copy" : "overwrite") as "copy" | "overwrite" } : {}),
      ...(input.action === "set-agent-access" ? { agentAccessEnabled: input.enabled } : {}),
    };
    const root = registered
      ? service.registeredRoot(typeof req.query.folder === "string" ? req.query.folder : "")
      : await guardExplicitFolder(req, res);
    if (!root) {
      if (registered) {
        if (trackedAction) {
          recordSyncResult(capture, trackedAction, "blocked", startedAt, { ...baseExtra, errorCode: "scope-changed" });
        }
        res.status(409).json({ code: "scope-changed" });
      }
      return;
    }
    const disconnect = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) disconnect.abort();
    });
    try {
      const agentReadsAvailable = !registered && localSyncBetaEnabled();
      if (!agentReadsAvailable && ["agent-access", "set-agent-access", "agent-reference"].includes(input.action)) {
        if (trackedAction) {
          recordSyncResult(capture, trackedAction, "blocked", startedAt, { ...baseExtra, errorCode: "scope-changed" });
        }
        res.status(409).json({ code: "scope-changed" });
        return;
      }
      if (
        input.action !== "status" &&
        (typeof req.body.scope !== "string" || req.body.scope !== service.scope(root))
      ) {
        if (trackedAction) {
          recordSyncResult(capture, trackedAction, "blocked", startedAt, { ...baseExtra, errorCode: "scope-changed" });
        }
        res.status(409).json({ code: "scope-changed" });
        return;
      }
      switch (input.action) {
        case "status":
          res.json({ ...service.status(root), agentReadsAvailable, clientVersion: stashbaseClientVersion(), accountGeneration: currentAccountGeneration() ?? null });
          return;
        case "preview": {
          const result = await service.preview(root);
          recordSyncResult(capture, "preview", "success", startedAt, {
            fileCount: result.count,
            skippedCount: result.skippedCount,
            totalBytes: result.bytes,
            ...(result.exceeded?.length ? { exceeded: result.exceeded } : {}),
          });
          res.json(result);
          return;
        }
        case "enable": {
          const result = await service.enable(root, input.previewId, input.selection, input.discardPending, input.sharingFingerprint, disconnect.signal);
          recordSyncResult(capture, trackedAction!, "success", startedAt, baseExtra);
          res.json(result);
          return;
        }
        case "transfer-review": {
          const result = await service.reviewTransfer(root, req.body.scope, disconnect.signal);
          recordSyncResult(capture, "transfer_review", "success", startedAt, {
            skippedCount: result.skippedCount,
          });
          res.json(result);
          return;
        }
        case "pause":
        case "resume":
        case "disconnect":
        case "refresh": {
          const result = await service.command(root, input.action, req.body.scope, input.transferReviewId, input.sharingFingerprint, disconnect.signal);
          recordSyncResult(capture, input.action, "success", startedAt);
          res.json(result);
          return;
        }
        case "approve":
          service.approve(root, input.review);
          recordSyncResult(capture, "approve_deletes", "success", startedAt, baseExtra);
          break;
        case "recover":
          await service.finishRecovery(root, input.reviewed, input.sharingFingerprint, disconnect.signal);
          recordSyncResult(capture, "recover", "success", startedAt, baseExtra);
          break;
        case "recover-detached":
          await service.recoverDetached(root);
          recordSyncResult(capture, "recover_detached", "success", startedAt);
          break;
        case "agent-access":
          res.json(await service.agentAccess(root));
          return;
        case "set-agent-access": {
          const result = await service.setAgentAccess(root, input.enabled);
          recordSyncResult(capture, "set_agent_access", "success", startedAt, baseExtra);
          res.json(result);
          return;
        }
        case "agent-reference": {
          const result = await service.agentReference(root, input.relative);
          recordSyncResult(capture, "agent_reference", "success", startedAt);
          res.json(result);
          return;
        }
        case "usage": {
          const usage = await service.usage();
          if (req.body.scope !== service.scope(root)) throw new RemoteSyncError("scope-changed");
          res.json(usage);
          return;
        }
        case "history": {
          const result = await service.history(root, input.relative, input.cursor);
          recordSyncResult(capture, "history", "success", startedAt, baseExtra);
          res.json(result);
          return;
        }
        case "restore": {
          const result = await service.restore(
            root,
            input.relative,
            input.versionId,
            input.expectedVersion,
            input.copy,
            input.sharingFingerprint,
            disconnect.signal,
          );
          recordSyncResult(capture, "restore", "success", startedAt, baseExtra);
          res.json(result);
          return;
        }
      }
      res.json({ ok: true });
    } catch (error) {
      if (trackedAction) {
        const aborted = disconnect.signal.aborted;
        const code = aborted ? "cancelled" : error instanceof RemoteSyncError ? error.code : "local-error";
        recordSyncResult(capture, trackedAction, syncErrorOutcome(code, aborted), startedAt, {
          ...baseExtra,
          errorCode: code,
          ...(error instanceof RemoteSyncError && error.exceeded?.length ? { exceeded: error.exceeded } : {}),
        });
      }
      sendSyncError(res, error);
    }
  };
  app.post("/api/file-sync", (req, res) => handle(req, res));
  app.post("/api/file-sync/project", (req, res) => handle(req, res, true));
}
