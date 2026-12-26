import type { Express, Request, Response } from "express";
import { syncActionSchema } from "../../shared/protocols/http/file-sync.ts";
import { hostedAccountGeneration } from "../hosted-account.ts";
import { guardExplicitFolder } from "../http.ts";
import type { FileSyncService } from "../file-sync/service.ts";
import { RemoteSyncError } from "../file-sync/protocol.ts";

export function mountFileSyncRoutes(app: Express, service: FileSyncService) {
  app.get("/api/file-sync/projects", (_req, res) => {
    res.json({ ...service.summaries(), accountGeneration: hostedAccountGeneration() ?? null });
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
    try {
      if (registered && ["agent-access", "set-agent-access", "agent-reference"].includes(input.action)) {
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
          res.json({ ...service.status(root), accountGeneration: hostedAccountGeneration() ?? null });
          return;
        case "preview":
          res.json(await service.preview(root));
          return;
        case "enable":
          res.json(await service.enable(root, input.previewId, input.selection));
          return;
        case "pause":
        case "resume":
        case "disconnect":
        case "refresh":
          res.json(await service.command(root, input.action));
          return;
        case "approve":
          service.approve(root, input.review);
          break;
        case "recover":
          service.finishRecovery(root, input.reviewed);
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
        case "usage":
          res.json(await service.usage());
          return;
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
            ),
          );
          return;
        case "delete-cloud":
          res.json(await service.deleteCloud(root, input.project));
          return;
      }
      res.json({ ok: true });
    } catch (error) {
      const code = error instanceof RemoteSyncError ? error.code : "local-error";
      res.status(409).json({ code });
    }
  };
  app.post("/api/file-sync", (req, res) => handle(req, res));
  app.post("/api/file-sync/project", (req, res) => handle(req, res, true));
}
