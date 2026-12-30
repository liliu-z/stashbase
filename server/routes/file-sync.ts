import type { Express, Request, Response } from "express";
import { syncActionSchema, syncPublishedActionSchema } from "../../shared/protocols/http/file-sync.ts";
import { shareActionSchema, shareSelectionSchema } from "../../shared/protocols/http/file-sync-share.ts";
import { hostedAccountGeneration, stashbaseClientVersion } from "../hosted-account.ts";
import { guardExplicitFolder } from "../http.ts";
import { localSyncBetaEnabled } from "../file-sync/events.ts";
import type { FileSyncService } from "../file-sync/service.ts";
import { RemoteSyncError } from "../file-sync/protocol.ts";

export function mountFileSyncRoutes(app: Express, service: FileSyncService) {
  app.get("/api/file-sync/projects", (_req, res) => {
    res.json({ ...service.summaries(), accountGeneration: hostedAccountGeneration() ?? null });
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
    const assertAccount = () => {
      if (selection.data.accountGeneration !== hostedAccountGeneration()) throw new RemoteSyncError("scope-changed");
    };
    try {
      assertAccount();
      const result = await service.share(selection.data, action.data, assertAccount);
      assertAccount();
      res.json(result);
    } catch (error) { sendSyncError(res, error); }
  });
  app.post("/api/file-sync/published", async (req, res) => {
    const parsed = syncPublishedActionSchema.safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ code: "invalid-request" }); return; }
    const generation = hostedAccountGeneration() ?? null;
    if (req.body.accountGeneration !== generation) { res.status(409).json({ code: "scope-changed" }); return; }
    try {
      const input = parsed.data;
      if (input.action === "published-projects") res.json(await service.publishedProjects());
      else if (input.action === "unpublish-review") res.json(await service.reviewUnpublish(input.project));
      else res.json(await service.unpublish(input.project, input.reviewId, input.acknowledgeLoss));
    } catch (error) { sendSyncError(res, error); }
  });
  const handle = async (req: Request, res: Response, registered = false) => {
    const parsed = syncActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ code: "invalid-request" });
      return;
    }
    const root = registered
      ? service.registeredRoot(typeof req.query.folder === "string" ? req.query.folder : "")
      : await guardExplicitFolder(req, res);
    if (!root) {
      if (registered) res.status(409).json({ code: "scope-changed" });
      return;
    }
    const input = parsed.data;
    const disconnect = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) disconnect.abort();
    });
    try {
      const agentReadsAvailable = !registered && localSyncBetaEnabled();
      if (!agentReadsAvailable && ["agent-access", "set-agent-access", "agent-reference"].includes(input.action)) {
        res.status(409).json({ code: "scope-changed" });
        return;
      }
      if (
        input.action !== "status" &&
        (typeof req.body.scope !== "string" || req.body.scope !== service.scope(root))
      ) {
        res.status(409).json({ code: "scope-changed" });
        return;
      }
      switch (input.action) {
        case "status":
          res.json({ ...service.status(root), agentReadsAvailable, clientVersion: stashbaseClientVersion(), accountGeneration: hostedAccountGeneration() ?? null });
          return;
        case "preview":
          res.json(await service.preview(root));
          return;
        case "enable":
          res.json(await service.enable(root, input.previewId, input.selection, input.discardPending, input.sharingFingerprint, disconnect.signal));
          return;
        case "transfer-review":
          res.json(await service.reviewTransfer(root, req.body.scope, disconnect.signal));
          return;
        case "pause":
        case "resume":
        case "disconnect":
        case "refresh":
          res.json(await service.command(root, input.action, req.body.scope, input.transferReviewId, input.sharingFingerprint, disconnect.signal));
          return;
        case "approve":
          service.approve(root, input.review);
          break;
        case "recover":
          await service.finishRecovery(root, input.reviewed, input.sharingFingerprint, disconnect.signal);
          break;
        case "recover-detached":
          await service.recoverDetached(root);
          break;
        case "agent-access":
          res.json(await service.agentAccess(root));
          return;
        case "set-agent-access":
          res.json(await service.setAgentAccess(root, input.enabled));
          return;
        case "agent-reference":
          res.json(await service.agentReference(root, input.relative));
          return;
        case "usage": {
          const usage = await service.usage();
          if (req.body.scope !== service.scope(root)) throw new RemoteSyncError("scope-changed");
          res.json(usage);
          return;
        }
        case "history":
          res.json(await service.history(root, input.relative, input.cursor));
          return;
        case "restore":
          res.json(
            await service.restore(
              root,
              input.relative,
              input.versionId,
              input.expectedVersion,
              input.copy,
              input.sharingFingerprint,
              disconnect.signal,
            ),
          );
          return;
      }
      res.json({ ok: true });
    } catch (error) {
      sendSyncError(res, error);
    }
  };
  app.post("/api/file-sync", (req, res) => handle(req, res));
  app.post("/api/file-sync/project", (req, res) => handle(req, res, true));
}
