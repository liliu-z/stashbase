import path from "node:path";
import type { Express, Response } from "express";
import {
  publishAccountActionSchema,
  publishActionSchema,
} from "../../shared/protocols/http/publish.ts";
import { publishErrorCodeSchema } from "../../shared/protocols/http/telemetry.ts";
import { hostedAccountGeneration } from "../hosted-account.ts";
import { guardExplicitFolder } from "../http.ts";
import type { LocalMockPublishTransport } from "../publish/local-mock-transport.ts";
import {
  answerMockPublishedQuestion,
  searchMockPublishedFiles,
} from "../publish/mock-viewer-chat.ts";
import { buildZipArchive } from "../publish/mock-viewer-zip.ts";
import type { ProjectPublishService } from "../publish/service.ts";
import { PublishError } from "../publish/transport.ts";
import { telemetry } from "../telemetry.ts";

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".markdown": "text/plain; charset=utf-8",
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
  ".avif": "image/avif",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function injectPublishedMeta(templateHtml: string, baseUrl: string, title: string): string {
  const tags = [
    `<meta name="robots" content="noindex" />`,
    `<meta name="stashbase-published-base" content="${escapeHtml(baseUrl)}" />`,
  ].join("\n    ");
  const withTitle = templateHtml.replace(
    /<title>[\s\S]*?<\/title>/i,
    `<title>${escapeHtml(title)} · StashBase</title>`,
  );
  if (withTitle.includes("</head>")) {
    return withTitle.replace("</head>", `    ${tags}\n  </head>`);
  }
  return `${tags}\n${withTitle}`;
}

function fallbackViewerHtml(baseUrl: string, title: string): string {
  return injectPublishedMeta(
    `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>StashBase</title></head><body><div id="root"></div></body></html>`,
    baseUrl,
    title,
  );
}

function safeDownloadName(title: string, slug: string): string {
  const cleaned = title
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return `${cleaned || slug}.zip`;
}

const BLOCKED_PUBLISH_ERROR_CODES = new Set([
  "auth",
  "empty-project",
  "publish-disabled",
  "publish-in-progress",
  "publish_quota_exceeded",
  "publish_access_denied",
]);

function publishErrorOutcome(code: string): "cancelled" | "blocked" | "failed" {
  if (code === "cancelled") return "cancelled";
  if (BLOCKED_PUBLISH_ERROR_CODES.has(code)) return "blocked";
  return "failed";
}

function recordPublishResult(
  action: "preview" | "publish" | "update" | "unpublish" | "cancel",
  outcome: "success" | "failed" | "cancelled" | "blocked",
  startedAt: number,
  extra: {
    errorCode?: string;
    fileCount?: number;
    uploadFileCount?: number;
    totalBytes?: number;
    releaseNumber?: number;
  } = {},
): void {
  telemetry.capture({
    event: "project_publish_result",
    action,
    outcome,
    elapsed_ms: Math.max(0, Math.round(performance.now() - startedAt)),
    ...(extra.errorCode !== undefined ? { error_code: publishErrorCodeSchema.parse(extra.errorCode) } : {}),
    ...(extra.fileCount !== undefined ? { file_count: extra.fileCount } : {}),
    ...(extra.uploadFileCount !== undefined ? { upload_file_count: extra.uploadFileCount } : {}),
    ...(extra.totalBytes !== undefined ? { total_bytes: extra.totalBytes } : {}),
    ...(extra.releaseNumber !== undefined ? { release_number: extra.releaseNumber } : {}),
  });
}

function sendPublishError(res: Response, action: string, error: unknown): void {
  const code = error instanceof PublishError ? error.code : "local-error";
  const upstreamStatus = error instanceof PublishError ? error.httpStatus : undefined;
  if (code !== "cancelled") {
    const detail = `code=${publishErrorCodeSchema.parse(code)}${upstreamStatus !== undefined ? ` upstream=${upstreamStatus}` : ""}`;
    console.warn(`[publish] ${action} failed: ${detail}`);
  }
  const status =
    code === "auth"
      ? 401
      : code === "publish_access_denied"
        ? 403
        : code === "publish_precondition_failed"
          ? 412
          : code === "rate_limited"
            ? 429
            : code === "service-unavailable" || code === "service_unavailable"
              ? 503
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
  loadRendererIndexHtml?: () => Promise<string | null>,
): void {
  if (mockViewer || loadRendererIndexHtml) {
    app.use("/api/publish/mock", (req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") {
        next();
        return;
      }
      void (async () => {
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
          if (req.method === "POST") {
            res.status(404).json({ code: "not-found" });
            return;
          }
          res.redirect(302, `/api/publish/mock/${encodeURIComponent(slug)}/`);
          return;
        }

        const mockPub = mockViewer?.getLiveBySlug(slug) ?? null;
        const pub = mockPub
          ? {
              title: mockPub.title,
              slug: mockPub.slug,
              updatedAt: mockPub.updatedAt,
              files: mockPub.files,
              readFile: (file: { path: string; sha256: string }) => mockViewer!.readBlob(file.sha256),
            }
          : service.getLocalPreviewBySlug(slug);
        if (!pub) {
          res.status(404).type("text/plain").send("Publication not found or unpublished.");
          return;
        }

        const baseUrl = `/api/publish/mock/${encodeURIComponent(slug)}`;
        const rawTail = trimmed.slice(slashIndex + 1);
        const bySha = new Map(pub.files.map((file) => [file.sha256, file]));
        const readBySha = (sha256: string) => {
          const entry = bySha.get(sha256);
          return entry ? pub.readFile(entry) : null;
        };

        if (req.method === "POST") {
          if (rawTail === "__search") {
            const body = (req.body ?? {}) as {
              query?: unknown;
              caseSensitive?: unknown;
              wholeWord?: unknown;
            };
            const query = typeof body.query === "string" ? body.query.trim() : "";
            const search = searchMockPublishedFiles(pub.files, readBySha, {
              query,
              caseSensitive: body.caseSensitive === true,
              wholeWord: body.wholeWord === true,
            });
            res.json(search);
            return;
          }
          if (rawTail !== "__chat") {
            res.status(404).json({ code: "not-found" });
            return;
          }
          const body = (req.body ?? {}) as { question?: unknown; activeFile?: unknown };
          const question = typeof body.question === "string" ? body.question.trim() : "";
          if (!question) {
            res.status(422).json({ code: "invalid-request" });
            return;
          }
          const activeFile = typeof body.activeFile === "string" ? body.activeFile : undefined;
          const reply = answerMockPublishedQuestion(
            pub.title,
            pub.files,
            readBySha,
            question,
            activeFile,
          );
          res.json(reply);
          return;
        }

        if (rawTail === "__manifest.json") {
          res.json({
            title: pub.title,
            slug: pub.slug,
            updatedAt: pub.updatedAt,
            mode: "local-mock",
            files: pub.files.map((file) => ({
              path: file.path,
              size: file.size,
              sha256: file.sha256,
            })),
          });
          return;
        }

        if (rawTail === "__download.zip") {
          const entries = pub.files
            .map((file) => {
              const bytes = pub.readFile(file);
              return bytes ? { path: file.path, bytes } : null;
            })
            .filter((item): item is { path: string; bytes: Buffer } => item !== null);
          if (entries.length !== pub.files.length) {
            res.status(409).json({ code: "source-changed" });
            return;
          }
          const archive = buildZipArchive(entries);
          const filename = safeDownloadName(pub.title, pub.slug);
          res.setHeader("Content-Type", "application/zip");
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="${filename.replace(/["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          );
          res.send(archive);
          return;
        }

        if (!rawTail) {
          const template = loadRendererIndexHtml ? await loadRendererIndexHtml() : null;
          const html = template
            ? injectPublishedMeta(template, baseUrl, pub.title)
            : fallbackViewerHtml(baseUrl, pub.title);
          res.type("text/html; charset=utf-8").send(html);
          return;
        }

        const rawFilePath = rawTail.startsWith("__raw/") ? rawTail.slice("__raw/".length) : rawTail;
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
        const bytes = pub.readFile(entry);
        if (!bytes) {
          res.status(404).type("text/plain").send("Blob missing.");
          return;
        }
        const mime = MIME_BY_EXT[path.extname(entry.path).toLowerCase()] ?? "application/octet-stream";
        if (rawTail.startsWith("__raw/")) {
          res.setHeader("Access-Control-Allow-Origin", "*");
        }
        res.setHeader("Content-Type", mime);
        res.send(bytes);
      })().catch(next);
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
    const startedAt = performance.now();
    try {
      const input = parsed.data;
      if (input.action === "list") {
        const result = await service.listPublications();
        if ((hostedAccountGeneration() ?? null) !== generation) {
          res.status(409).json({ code: "scope-changed" });
          return;
        }
        res.json(result);
        return;
      }
      await service.unpublishById(input.publicationId, input.expectedReleaseId);
      recordPublishResult("unpublish", "success", startedAt);
      res.json({ ok: true });
    } catch (error) {
      if (parsed.data.action === "unpublish") {
        const code = error instanceof PublishError ? error.code : "local-error";
        recordPublishResult("unpublish", publishErrorOutcome(code), startedAt, { errorCode: code });
      }
      sendPublishError(res, `account:${parsed.data.action}`, error);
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
    const startedAt = performance.now();
    try {
      const currentScope = await service.scope(root);
      if (
        input.action !== "status" &&
        input.action !== "cancel" &&
        (typeof req.body.scope !== "string" || req.body.scope !== currentScope)
      ) {
        recordPublishResult(input.action, "failed", startedAt, { errorCode: "scope-changed" });
        res.status(409).json({ code: "scope-changed" });
        return;
      }

      switch (input.action) {
        case "status": {
          const generation = hostedAccountGeneration() ?? null;
          const status = await service.status(root, { checkChanges: Boolean(input.checkChanges) });
          if ((hostedAccountGeneration() ?? null) !== generation) {
            res.status(409).json({ code: "scope-changed" });
            return;
          }
          res.json({ ...status, accountGeneration: generation });
          return;
        }
        case "preview": {
          const preview = await service.preview(root);
          recordPublishResult("preview", "success", startedAt, {
            fileCount: preview.fileCount,
            uploadFileCount: preview.uploadFileCount,
            totalBytes: preview.totalBytes,
          });
          res.json(preview);
          return;
        }
        case "publish": {
          const result = await service.publish(root, input.previewId, input.title);
          const storageBytes = Number(result.release.storageBytes);
          recordPublishResult(
            result.release.number > 1 ? "update" : "publish",
            "success",
            startedAt,
            {
              fileCount: result.release.fileCount,
              ...(Number.isSafeInteger(storageBytes) && storageBytes >= 0
                ? { totalBytes: storageBytes }
                : {}),
              releaseNumber: result.release.number,
            },
          );
          res.json(result);
          return;
        }
        case "cancel": {
          const cancelled = await service.cancel(root);
          if (cancelled.cancelled) {
            recordPublishResult("cancel", "cancelled", startedAt);
          }
          res.json(cancelled);
          return;
        }
        case "unpublish":
          await service.unpublishProject(root, currentScope);
          recordPublishResult("unpublish", "success", startedAt);
          res.json({ ok: true });
          return;
      }
    } catch (error) {
      if (input.action !== "status") {
        const code = error instanceof PublishError ? error.code : "local-error";
        recordPublishResult(input.action, publishErrorOutcome(code), startedAt, {
          errorCode: code,
        });
      }
      sendPublishError(res, input.action, error);
    }
  });
}
