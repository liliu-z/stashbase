import path from "node:path";
import type { Express, Response } from "express";
import {
  publishAccountActionSchema,
  publishActionSchema,
} from "../../shared/protocols/http/publish.ts";
import { hostedAccountGeneration } from "../hosted-account.ts";
import { guardExplicitFolder } from "../http.ts";
import type { LocalMockPublishTransport } from "../publish/local-mock-transport.ts";
import type { ProjectPublishService } from "../publish/service.ts";
import { PublishError } from "../publish/transport.ts";

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".csv": "text/csv; charset=utf-8",
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function sendPublishError(res: Response, error: unknown): void {
  const code = error instanceof PublishError ? error.code : "local-error";
  const status =
    code === "auth"
      ? 401
      : code === "publish_precondition_failed"
        ? 412
        : 409;
  res.status(status).json({
    code,
    ...(error instanceof PublishError && error.exceeded ? { exceeded: error.exceeded } : {}),
  });
}

export function mountPublishRoutes(
  app: Express,
  service: ProjectPublishService,
  mockViewer?: LocalMockPublishTransport,
): void {
  if (mockViewer) {
    app.use("/api/publish/mock", (req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        next();
        return;
      }
      const trimmed = req.path.replace(/^\/+/, "");
      const slashIndex = trimmed.indexOf("/");
      const rawSlug = slashIndex < 0 ? trimmed : trimmed.slice(0, slashIndex);
      if (!rawSlug) {
        res.status(404).type("text/plain").send("Publication not found or unpublished.");
        return;
      }
      let slug: string;
      try {
        slug = decodeURIComponent(rawSlug);
      } catch {
        res.status(400).type("text/plain").send("Invalid publication path.");
        return;
      }
      if (slashIndex < 0) {
        res.redirect(302, `/api/publish/mock/${encodeURIComponent(slug)}/`);
        return;
      }

      const pub = mockViewer.getLiveBySlug(slug);
      if (!pub) {
        res.status(404).type("text/plain").send("Publication not found or unpublished.");
        return;
      }

      const rawFilePath = trimmed.slice(slashIndex + 1);
      if (!rawFilePath) {
        const indexFile = pub.files.find((file) => file.path.toLowerCase() === "index.html");
        if (indexFile) {
          const bytes = mockViewer.readBlob(indexFile.sha256);
          if (bytes) {
            res.type("text/html; charset=utf-8").send(bytes);
            return;
          }
        }
        const rows = pub.files
          .map((file) => {
            const href = file.path.split("/").map(encodeURIComponent).join("/");
            return `<li><a href="${href}">${escapeHtml(file.path)}</a> <span style="color:#666">(${file.size.toLocaleString()} B)</span></li>`;
          })
          .join("");
        const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="robots" content="noindex" />
  <title>${escapeHtml(pub.title)} · StashBase Local Publish Mock</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 760px; margin: 40px auto; padding: 0 20px; color: #18181b; line-height: 1.6; }
    .meta { color: #71717a; font-size: 13px; margin-bottom: 24px; }
    ul { padding-left: 20px; }
    li { margin: 6px 0; }
    a { color: #18181b; }
  </style>
</head>
<body>
  <h1>${escapeHtml(pub.title)}</h1>
  <div class="meta">Local Publish Mock · v${pub.activeReleaseNumber} · ${pub.files.length} files · Updated ${escapeHtml(pub.updatedAt)}</div>
  <ul>${rows}</ul>
</body>
</html>`;
        res.type("text/html; charset=utf-8").send(html);
        return;
      }

      let requested: string;
      try {
        requested = rawFilePath
          .split("/")
          .map((segment) => decodeURIComponent(segment))
          .join("/")
          .normalize("NFC");
      } catch {
        res.status(400).type("text/plain").send("Invalid file path.");
        return;
      }
      const entry = pub.files.find((file) => file.path === requested);
      if (!entry) {
        res.status(404).type("text/plain").send("File not found in active release.");
        return;
      }
      const bytes = mockViewer.readBlob(entry.sha256);
      if (!bytes) {
        res.status(404).type("text/plain").send("Blob missing.");
        return;
      }
      const mime = MIME_BY_EXT[path.extname(entry.path).toLowerCase()] ?? "application/octet-stream";
      res.setHeader("Content-Type", mime);
      res.send(bytes);
    });
  }

  app.post("/api/publish/account", async (req, res) => {
    const parsed = publishAccountActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ code: "invalid-request" });
      return;
    }
    const generation = hostedAccountGeneration() ?? null;
    if (req.body.accountGeneration !== generation) {
      res.status(409).json({ code: "scope-changed" });
      return;
    }
    try {
      const input = parsed.data;
      if (input.action === "list") {
        res.json(await service.listPublications());
        return;
      }
      await service.unpublishById(input.publicationId, input.expectedReleaseId);
      res.json({ ok: true });
    } catch (error) {
      sendPublishError(res, error);
    }
  });

  app.post("/api/publish", async (req, res) => {
    const parsed = publishActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ code: "invalid-request" });
      return;
    }
    const root = await guardExplicitFolder(req, res);
    if (!root) return;

    const input = parsed.data;
    try {
      const currentScope = await service.scope(root);
      if (
        input.action !== "status" &&
        input.action !== "cancel" &&
        (typeof req.body.scope !== "string" || req.body.scope !== currentScope)
      ) {
        res.status(409).json({ code: "scope-changed" });
        return;
      }

      switch (input.action) {
        case "status": {
          const status = await service.status(root, { checkChanges: Boolean(input.checkChanges) });
          res.json({ ...status, accountGeneration: hostedAccountGeneration() ?? null });
          return;
        }
        case "preview":
          res.json(await service.preview(root));
          return;
        case "publish":
          res.json(await service.publish(root, input.previewId, input.title));
          return;
        case "cancel":
          res.json(await service.cancel(root));
          return;
        case "unpublish":
          await service.unpublishProject(root);
          res.json({ ok: true });
          return;
      }
    } catch (error) {
      sendPublishError(res, error);
    }
  });
}
