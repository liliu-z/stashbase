import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import express from "express";
import { contentDigest } from "../cloud-upload/digest.ts";
import type { PresignedBlobPut } from "../cloud-upload/hosted-client.ts";
import { mountPublishRoutes } from "../routes/publish.ts";
import { ProjectPublishService } from "./service.ts";
import { LocalMockPublishTransport } from "./local-mock-transport.ts";
import {
  HostedPublishTransport,
  PublishError,
  type HostedPublication,
  type HostedPublishUsage,
  type HostedRelease,
  type PublishTransport,
} from "./transport.ts";

interface FakeRemotePublication {
  id: string;
  slug: string;
  url: string;
  title: string;
  activeReleaseId: string | null;
  activeReleaseNumber: number;
  files: Array<{ path: string; sha256: string; size: number }>;
  publishedAt: string;
  updatedAt: string;
}

class FakePublishBackend implements PublishTransport {
  readonly blobs = new Map<string, Uint8Array>();
  readonly publications = new Map<string, FakeRemotePublication>();
  readonly negotiatedBatches: Array<Array<{ sha256: string; size: number }>> = [];
  readonly uploadedDigests: string[] = [];
  readonly createOps = new Map<string, string>();
  readonly releaseOps = new Map<string, { publication: HostedPublication; release: HostedRelease }>();
  limitBytes = 10_000_000;
  publicationLimit = 5;
  beforeUploadBlob?: () => Promise<void>;

  private usage(): HostedPublishUsage {
    let used = 0;
    let fileCount = 0;
    for (const pub of this.publications.values()) {
      if (!pub.activeReleaseId) continue;
      fileCount += pub.files.length;
      for (const file of pub.files) used += file.size;
    }
    return {
      usedBytes: String(used),
      limitBytes: String(this.limitBytes),
      publicationCount: [...this.publications.values()].filter((p) => p.activeReleaseId !== null)
        .length,
      publicationLimit: this.publicationLimit,
      fileCount,
      fileLimit: 1000,
    };
  }

  private toHosted(pub: FakeRemotePublication): HostedPublication {
    const bytes = pub.files.reduce((sum, f) => sum + f.size, 0);
    return {
      id: pub.id,
      slug: pub.slug,
      url: pub.url,
      title: pub.title,
      activeReleaseId: pub.activeReleaseId!,
      activeReleaseNumber: pub.activeReleaseNumber,
      fileCount: pub.files.length,
      storageBytes: String(bytes),
      publishedAt: pub.publishedAt,
      updatedAt: pub.updatedAt,
    };
  }

  async listPublications(_account: string) {
    return {
      publications: [...this.publications.values()]
        .filter((p) => p.activeReleaseId !== null)
        .map((p) => this.toHosted(p)),
      usage: this.usage(),
    };
  }

  async createPublication(_account: string, title: string, operationId: string) {
    const existingId = this.createOps.get(operationId);
    if (existingId) {
      const existing = this.publications.get(existingId)!;
      return { id: existing.id, slug: existing.slug, url: existing.url, title: existing.title };
    }
    const id = randomUUID();
    const slug = `pub-${id.slice(0, 8)}`;
    const now = new Date().toISOString();
    const record: FakeRemotePublication = {
      id,
      slug,
      url: `https://stashbase.pub/p/${slug}`,
      title,
      activeReleaseId: null,
      activeReleaseNumber: 0,
      files: [],
      publishedAt: now,
      updatedAt: now,
    };
    this.publications.set(id, record);
    this.createOps.set(operationId, id);
    return { id, slug, url: record.url, title };
  }

  async negotiateUploads(
    _account: string,
    _publicationId: string,
    blobs: Array<{ sha256: string; size: number }>,
  ) {
    this.negotiatedBatches.push(blobs);
    return blobs.map((blob) =>
      this.blobs.has(blob.sha256)
        ? ({ sha256: blob.sha256, reused: true } as const)
        : ({
            sha256: blob.sha256,
            reused: false,
            put: {
              url: `https://bucket.s3.us-east-1.amazonaws.com/${blob.sha256}`,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              headers: {
                "if-none-match": "*",
                "content-length": String(blob.size),
                "x-amz-checksum-sha256": Buffer.from(blob.sha256, "hex").toString("base64"),
              },
            },
          } as const),
    );
  }

  async uploadBlob(
    _account: string,
    _put: PresignedBlobPut,
    digest: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<"uploaded" | "retry-link"> {
    if (this.beforeUploadBlob) await this.beforeUploadBlob();
    signal.throwIfAborted();
    assert.equal(contentDigest(bytes), digest);
    this.blobs.set(digest, Buffer.from(bytes));
    this.uploadedDigests.push(digest);
    return "uploaded";
  }

  async commitRelease(
    _account: string,
    publicationId: string,
    payload: { operationId: string; title: string; files: Array<{ path: string; sha256: string; size: number }> },
  ) {
    const cached = this.releaseOps.get(payload.operationId);
    if (cached) return cached;
    const pub = this.publications.get(publicationId);
    if (!pub) throw new PublishError("not-found");
    for (const file of payload.files) {
      if (!this.blobs.has(file.sha256)) throw new PublishError("missing-blob");
    }
    const now = new Date().toISOString();
    const releaseId = randomUUID();
    pub.title = payload.title;
    pub.activeReleaseId = releaseId;
    pub.activeReleaseNumber += 1;
    pub.files = payload.files;
    pub.updatedAt = now;
    if (pub.activeReleaseNumber === 1) pub.publishedAt = now;

    // Retire unreferenced blobs (v1 overwrite semantics).
    const referenced = new Set<string>();
    for (const item of this.publications.values()) {
      for (const file of item.files) referenced.add(file.sha256);
    }
    for (const digest of [...this.blobs.keys()]) {
      if (!referenced.has(digest)) this.blobs.delete(digest);
    }

    const storageBytes = String(payload.files.reduce((sum, f) => sum + f.size, 0));
    const result = {
      publication: this.toHosted(pub),
      release: {
        id: releaseId,
        number: pub.activeReleaseNumber,
        fileCount: payload.files.length,
        storageBytes,
        publishedAt: now,
      },
    };
    this.releaseOps.set(payload.operationId, result);
    return result;
  }

  async unpublish(_account: string, publicationId: string) {
    this.publications.delete(publicationId);
  }
}

test("disabled publish service stays inert and creates no app-data directory", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-publish-disabled-"));
  const storeDir = path.join(dir, "publish-store");
  const projectDir = path.join(dir, "project");
  fs.mkdirSync(projectDir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const service = new ProjectPublishService({
    enabled: false,
    directory: storeDir,
    configuredRoots: () => [projectDir],
    session: () => ({ userId: "user-1", email: "user@example.invalid" }),
    accountEpoch: () => "epoch-1",
  });

  assert.deepEqual(await service.status(projectDir), { available: false });
  assert.equal(await service.scope(projectDir), undefined);
  assert.equal(fs.existsSync(storeDir), false);
});

test("publish lifecycle excludes private files, uploads only changed blobs, switches atomically, and unpublishes cleanly", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-publish-life-"));
  const storeDir = path.join(dir, "publish-store");
  const projectDir = path.join(dir, "my-report");
  const nestedDir = path.join(projectDir, "nested-project");
  fs.mkdirSync(nestedDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(projectDir, "index.html"), "<h1>Q4 Report</h1>");
  fs.writeFileSync(path.join(projectDir, "notes.md"), "Initial version");
  fs.writeFileSync(path.join(projectDir, "AGENTS.md"), "Private agent instructions");
  fs.writeFileSync(path.join(projectDir, "CLAUDE.md"), "Private claude instructions");
  fs.writeFileSync(path.join(projectDir, ".env"), "API_KEY=secret");
  fs.writeFileSync(path.join(nestedDir, "secret.md"), "In nested registered project");

  const backend = new FakePublishBackend();
  const service = new ProjectPublishService({
    enabled: true,
    directory: storeDir,
    configuredRoots: () => [projectDir, nestedDir],
    transport: backend,
    session: () => ({ userId: "user-1", email: "writer@example.invalid" }),
    accountEpoch: () => "epoch-1",
  });

  const before = await service.status(projectDir, { checkChanges: true });
  assert.equal(before.available, true);
  assert.equal(before.target, null);

  // First preview
  const preview1 = await service.preview(projectDir);
  assert.equal(preview1.fileCount, 2);
  assert.equal(preview1.uploadFileCount, 2);
  assert.deepEqual(preview1.diff, { added: 2, modified: 0, removed: 0, unchanged: 0 });
  assert.ok(preview1.skips.some((s) => s.path === "AGENTS.md" && s.reason === "excluded"));
  assert.ok(preview1.skips.some((s) => s.path === "CLAUDE.md" && s.reason === "excluded"));
  assert.ok(preview1.skips.some((s) => s.path === ".env" && s.reason === "excluded"));
  assert.ok(preview1.skips.some((s) => s.path === "nested-project" && s.reason === "excluded"));

  // First publish (v1)
  const v1 = await service.publish(projectDir, preview1.previewId, "Q4 Report");
  assert.equal(v1.release.number, 1);
  assert.equal(v1.publication.fileCount, 2);
  assert.equal(backend.uploadedDigests.length, 2);

  // Immediately after publish: no unpublished changes
  const afterV1 = await service.status(projectDir, { checkChanges: true });
  assert.equal(afterV1.target?.url, v1.publication.url);
  assert.equal(afterV1.target?.releaseNumber, 1);
  assert.equal(afterV1.target?.hasUnpublishedChanges, false);

  // Modify one file + add a new file: detects unpublished changes
  fs.writeFileSync(path.join(projectDir, "notes.md"), "Updated version with fixes");
  fs.writeFileSync(path.join(projectDir, "appendix.md"), "Extra notes");

  const dirtyStatus = await service.status(projectDir, { checkChanges: true });
  assert.equal(dirtyStatus.target?.hasUnpublishedChanges, true);
  assert.deepEqual(dirtyStatus.target?.changedCounts, {
    added: 1,
    modified: 1,
    removed: 0,
    unchanged: 1,
  });

  // Second preview + publish update (v2): reuses unchanged index.html blob, keeps fixed URL
  const preview2 = await service.preview(projectDir);
  assert.equal(preview2.existingPublication?.id, v1.publication.id);
  assert.equal(preview2.fileCount, 3);
  assert.equal(preview2.uploadFileCount, 2);
  assert.deepEqual(preview2.diff, { added: 1, modified: 1, removed: 0, unchanged: 1 });

  backend.uploadedDigests.length = 0;
  const v2 = await service.publish(projectDir, preview2.previewId, "Q4 Report Final");
  assert.equal(v2.publication.id, v1.publication.id);
  assert.equal(v2.publication.url, v1.publication.url);
  assert.equal(v2.release.number, 2);
  assert.equal(backend.uploadedDigests.length, 2); // Only modified + added blobs uploaded!

  // Old release's unreferenced blob ("Initial version") was retired on overwrite
  assert.equal(backend.blobs.has(contentDigest(Buffer.from("Initial version"))), false);
  assert.equal(backend.blobs.has(contentDigest(Buffer.from("<h1>Q4 Report</h1>"))), true);

  // Account list annotates boundRoot
  const listed = await service.listPublications();
  assert.equal(listed.publications.length, 1);
  assert.equal(listed.publications[0]?.boundRoot, projectDir);

  // Unpublish removes online publication and local target, preserves local source files
  await service.unpublishProject(projectDir);
  const afterUnpublish = await service.status(projectDir, { checkChanges: true });
  assert.equal(afterUnpublish.target, null);
  assert.equal((await service.listPublications()).publications.length, 0);
  assert.equal(fs.readFileSync(path.join(projectDir, "notes.md"), "utf8"), "Updated version with fixes");
});

test("cancellation during upload preserves the live release and blocks stale source-changed publishes", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-publish-cancel-"));
  const storeDir = path.join(dir, "publish-store");
  const projectDir = path.join(dir, "site");
  fs.mkdirSync(projectDir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(projectDir, "index.html"), "<p>v1</p>");

  const backend = new FakePublishBackend();
  const service = new ProjectPublishService({
    enabled: true,
    directory: storeDir,
    configuredRoots: () => [projectDir],
    transport: backend,
    session: () => ({ userId: "user-1", email: "writer@example.invalid" }),
    accountEpoch: () => "epoch-1",
  });

  const p1 = await service.preview(projectDir);
  const v1 = await service.publish(projectDir, p1.previewId, "Site");

  // Mutate file after preview -> publish rejects with source-changed and keeps v1 intact
  fs.writeFileSync(path.join(projectDir, "index.html"), "<p>v2</p>");
  const p2 = await service.preview(projectDir);
  fs.writeFileSync(path.join(projectDir, "index.html"), "<p>v2-modified-after-review</p>");
  await assert.rejects(
    service.publish(projectDir, p2.previewId, "Site"),
    (error: unknown) => error instanceof PublishError && error.code === "source-changed",
  );
  assert.equal((await service.status(projectDir)).target?.releaseId, v1.release.id);

  // Cancel during upload preserves v1
  const p3 = await service.preview(projectDir);
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  backend.beforeUploadBlob = async () => {
    await gate;
  };
  const running = service.publish(projectDir, p3.previewId, "Site");
  await new Promise((r) => setTimeout(r, 20));
  const cancelRes = await service.cancel(projectDir);
  assert.equal(cancelRes.cancelled, true);
  releaseGate();
  await assert.rejects(
    running,
    (error: unknown) => error instanceof PublishError && error.code === "cancelled",
  );
  assert.equal((await service.status(projectDir)).target?.releaseId, v1.release.id);
});

test("HostedPublishTransport exercises real loopback HTTP endpoints for create, upload, release, list, and unpublish", async (t) => {
  const pubId = randomUUID();
  const releaseId = randomUUID();
  const now = "2026-12-28T12:00:00.000Z";
  const bodyBytes = Buffer.from("hello world");
  const digest = contentDigest(bodyBytes);
  let uploadedBytes: Buffer | undefined;
  let unpublished = false;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/publications") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            publication: {
              id: pubId,
              slug: "demo-site",
              url: "https://stashbase.pub/p/demo-site",
              title: "Demo",
            },
          }),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === `/v1/publications/${pubId}/uploads`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            items: [
              {
                sha256: digest,
                reused: false,
                put: {
                  url: `http://127.0.0.1:${(server.address() as { port: number }).port}/blobs/${digest}`,
                  expiresAt: new Date(Date.now() + 60_000).toISOString(),
                  headers: {
                    "if-none-match": "*",
                    "content-length": String(bodyBytes.byteLength),
                    "x-amz-checksum-sha256": Buffer.from(digest, "hex").toString("base64"),
                  },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "PUT" && url.pathname === `/blobs/${digest}`) {
        uploadedBytes = raw;
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === "POST" && url.pathname === `/v1/publications/${pubId}/releases`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            publication: {
              id: pubId,
              slug: "demo-site",
              url: "https://stashbase.pub/p/demo-site",
              title: "Demo",
              activeReleaseId: releaseId,
              activeReleaseNumber: 1,
              fileCount: 1,
              storageBytes: String(bodyBytes.byteLength),
              publishedAt: now,
              updatedAt: now,
            },
            release: {
              id: releaseId,
              number: 1,
              fileCount: 1,
              storageBytes: String(bodyBytes.byteLength),
              publishedAt: now,
            },
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/publications") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            publications: unpublished
              ? []
              : [
                  {
                    id: pubId,
                    slug: "demo-site",
                    url: "https://stashbase.pub/p/demo-site",
                    title: "Demo",
                    activeReleaseId: releaseId,
                    activeReleaseNumber: 1,
                    fileCount: 1,
                    storageBytes: String(bodyBytes.byteLength),
                    publishedAt: now,
                    updatedAt: now,
                  },
                ],
            usage: { usedBytes: String(bodyBytes.byteLength), limitBytes: "1000000" },
          }),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === `/v1/publications/${pubId}/unpublish`) {
        unpublished = true;
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  const transport = new HostedPublishTransport({
    origin: `http://127.0.0.1:${port}`,
    allowLoopback: true,
    subject: () => "user-1",
    epoch: () => "epoch-1",
    token: async () => "jwt-token",
    clientVersion: () => "2.0.0-test",
  });

  const signal = AbortSignal.timeout(5_000);
  const created = await transport.createPublication("user-1", "Demo", randomUUID(), signal);
  assert.equal(created.id, pubId);

  const items = await transport.negotiateUploads(
    "user-1",
    pubId,
    [{ sha256: digest, size: bodyBytes.byteLength }],
    signal,
  );
  assert.equal(items.length, 1);
  assert.equal(items[0]!.reused, false);
  if (!items[0]!.reused) {
    assert.equal(
      await transport.uploadBlob("user-1", items[0]!.put, digest, bodyBytes, signal),
      "uploaded",
    );
  }
  assert.deepEqual(uploadedBytes, bodyBytes);

  const committed = await transport.commitRelease(
    "user-1",
    pubId,
    {
      operationId: randomUUID(),
      title: "Demo",
      files: [{ path: "index.html", sha256: digest, size: bodyBytes.byteLength }],
    },
    signal,
  );
  assert.equal(committed.release.id, releaseId);

  const listed = await transport.listPublications("user-1", signal);
  assert.equal(listed.publications.length, 1);

  await transport.unpublish("user-1", pubId, releaseId, signal);
  assert.equal((await transport.listPublications("user-1", signal)).publications.length, 0);
});

test("LocalMockPublishTransport persists blobs, serves live slug over HTTP without redirect loops, and cleans up on unpublish", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-publish-mock-"));
  const projectDir = path.join(dir, "demo");
  fs.mkdirSync(path.join(projectDir, "notes"), { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(projectDir, "notes", "readme.md"), "# Mock Live");

  const mock = new LocalMockPublishTransport(path.join(dir, "mock-cloud"), "http://127.0.0.1:8090");
  const service = new ProjectPublishService({
    enabled: true,
    directory: path.join(dir, "publish-store"),
    configuredRoots: () => [projectDir],
    transport: mock,
    session: () => ({ userId: "user-1", email: "dev@example.invalid" }),
    accountEpoch: () => "epoch-1",
  });

  const app = express();
  app.use(express.json());
  mountPublishRoutes(app, service, mock);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  const preview = await service.preview(projectDir);
  const result = await service.publish(projectDir, preview.previewId, "My Mock Site");
  const slug = result.publication.slug;
  assert.ok(result.publication.url.startsWith("http://127.0.0.1:8090/api/publish/mock/"));

  // Missing trailing slash redirects once to trailing slash
  const noSlash = await fetch(`http://127.0.0.1:${port}/api/publish/mock/${slug}`, {
    redirect: "manual",
  });
  assert.equal(noSlash.status, 302);
  assert.equal(noSlash.headers.get("location"), `/api/publish/mock/${slug}/`);

  // Trailing slash serves 200 HTML index without redirecting
  const indexRes = await fetch(`http://127.0.0.1:${port}/api/publish/mock/${slug}/`, {
    redirect: "manual",
  });
  assert.equal(indexRes.status, 200);
  const html = await indexRes.text();
  assert.match(html, /My Mock Site/);
  assert.match(html, /notes\/readme\.md/);

  // Nested file serves raw bytes
  const fileRes = await fetch(`http://127.0.0.1:${port}/api/publish/mock/${slug}/notes/readme.md`);
  assert.equal(fileRes.status, 200);
  assert.equal(await fileRes.text(), "# Mock Live");

  await service.unpublishProject(projectDir);
  assert.equal(mock.getLiveBySlug(slug), null);
  const afterUnpublish = await fetch(`http://127.0.0.1:${port}/api/publish/mock/${slug}/`);
  assert.equal(afterUnpublish.status, 404);
});
