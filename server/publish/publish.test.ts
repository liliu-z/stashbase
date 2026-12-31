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
import { filesystemPath } from "../filesystem-path.ts";
import { mountPublishRoutes } from "../routes/publish.ts";
import { ProjectPublishService, publishMode, localPublishPreviewEnabled } from "./service.ts";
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
    payload: {
      operationId: string;
      title: string;
      expectedReleaseId?: string | null;
      files: Array<{ path: string; sha256: string; size: number }>;
    },
  ) {
    const cached = this.releaseOps.get(payload.operationId);
    if (cached) return cached;
    const pub = this.publications.get(publicationId);
    if (!pub) throw new PublishError("not-found");
    if (
      payload.expectedReleaseId !== undefined &&
      pub.activeReleaseId !== payload.expectedReleaseId
    ) {
      throw new PublishError("publish_precondition_failed", undefined, undefined, 412);
    }
    for (const file of payload.files) {
      if (!this.blobs.has(file.sha256)) throw new PublishError("publish_blob_missing", undefined, undefined, 409);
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
  const notes = path.join(projectDir, "notes.md");
  fs.writeFileSync(notes, "Initial version");
  const timestamp = 1_700_000_000;
  fs.utimesSync(notes, timestamp, timestamp);
  fs.writeFileSync(path.join(projectDir, "AGENTS.md"), "Project agent instructions");
  fs.writeFileSync(path.join(projectDir, "CLAUDE.md"), "Project claude instructions");
  fs.writeFileSync(path.join(projectDir, ".shortcuts.json"), "[]");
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
  assert.equal(preview1.fileCount, 5);
  assert.equal(preview1.uploadFileCount, 5);
  assert.deepEqual(preview1.diff, { added: 5, modified: 0, removed: 0, unchanged: 0 });
  assert.ok(!preview1.skips.some((s) => s.path === "AGENTS.md"));
  assert.ok(!preview1.skips.some((s) => s.path === "CLAUDE.md"));
  assert.ok(!preview1.skips.some((s) => s.path === ".shortcuts.json"));
  assert.ok(preview1.skips.some((s) => s.path === ".env" && s.reason === "excluded"));
  assert.ok(preview1.skips.some((s) => s.path === "nested-project" && s.reason === "excluded"));

  // First publish (v1)
  const v1 = await service.publish(projectDir, preview1.previewId, "Q4 Report");
  assert.equal(v1.release.number, 1);
  assert.equal(v1.publication.fileCount, 5);
  assert.equal(backend.uploadedDigests.length, 5);

  // A Sync conflict created after release must stay out of Publish status and the next snapshot.
  const conflict = "notes (conflict 2026-12-30 Desktop).md";
  fs.writeFileSync(path.join(projectDir, conflict), "Private recovery bytes");
  const afterV1 = await service.status(projectDir, { checkChanges: true });
  assert.equal(afterV1.target?.url, v1.publication.url);
  assert.equal(afterV1.target?.releaseNumber, 1);
  assert.equal(afterV1.target?.hasUnpublishedChanges, false);

  // Editors and external tools can preserve both byte count and mtime.
  fs.writeFileSync(notes, "Changed version");
  fs.utimesSync(notes, timestamp, timestamp);
  const replaced = await service.status(projectDir, { checkChanges: true });
  assert.equal(replaced.target?.changedCounts?.modified, 1);
  fs.writeFileSync(notes, "Initial version");
  assert.equal((await service.status(projectDir, { checkChanges: true })).target?.hasUnpublishedChanges, false);

  // Modify one file + add a new file: detects unpublished changes
  fs.writeFileSync(path.join(projectDir, "notes.md"), "Updated version with fixes");
  fs.writeFileSync(path.join(projectDir, "appendix.md"), "Extra notes");

  const dirtyStatus = await service.status(projectDir, { checkChanges: true });
  assert.equal(dirtyStatus.target?.hasUnpublishedChanges, true);
  assert.deepEqual(dirtyStatus.target?.changedCounts, {
    added: 1,
    modified: 1,
    removed: 0,
    unchanged: 4,
  });

  // Second preview + publish update (v2): reuses unchanged blobs, keeps fixed URL
  const preview2 = await service.preview(projectDir);
  assert.equal(preview2.existingPublication?.id, v1.publication.id);
  assert.ok(preview2.skips.some((s) => s.path === conflict && s.reason === "excluded"));
  assert.equal(preview2.fileCount, 6);
  assert.equal(preview2.uploadFileCount, 2);
  assert.deepEqual(preview2.diff, { added: 1, modified: 1, removed: 0, unchanged: 4 });

  backend.uploadedDigests.length = 0;
  const v2 = await service.publish(projectDir, preview2.previewId, "Q4 Report Final");
  assert.equal(v2.publication.id, v1.publication.id);
  assert.equal(v2.publication.url, v1.publication.url);
  assert.equal(v2.release.number, 2);
  assert.equal(backend.blobs.has(contentDigest(Buffer.from("Private recovery bytes"))), false);
  assert.equal(backend.uploadedDigests.length, 2); // Only modified + added blobs uploaded!

  // Old release's unreferenced blob ("Initial version") was retired on overwrite
  assert.equal(backend.blobs.has(contentDigest(Buffer.from("Initial version"))), false);
  assert.equal(backend.blobs.has(contentDigest(Buffer.from("<h1>Q4 Report</h1>"))), true);

  // Account list annotates boundRoot
  const listed = await service.listPublications();
  assert.equal(listed.publications.length, 1);
  assert.equal(listed.publications[0]?.boundRoot, filesystemPath.absolute(projectDir));

  // A confirmation for v1 cannot revoke a newer release published in another window.
  await assert.rejects(
    service.unpublishProject(projectDir, afterV1.scope),
    (e: unknown) => e instanceof PublishError && e.code === "scope-changed",
  );
  assert.equal(backend.publications.get(v1.publication.id)?.activeReleaseId, v2.release.id);

  // Unpublish removes online publication and local target, preserves local source files
  await service.unpublishProject(projectDir, await service.scope(projectDir));
  const afterUnpublish = await service.status(projectDir, { checkChanges: true });
  assert.equal(afterUnpublish.target, null);
  assert.equal((await service.listPublications()).publications.length, 0);
  assert.equal(fs.readFileSync(path.join(projectDir, "notes.md"), "utf8"), "Updated version with fixes");
});

test("reused Sync bytes require current reviewed paths and keep lost-reply recovery", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-publish-reuse-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "project");
  const child = path.join(root, "child");
  fs.mkdirSync(child, { recursive: true });
  const file = path.join(child, "notes.md");
  const bytes = Buffer.from("Previously synced");
  const backend = new FakePublishBackend();
  backend.blobs.set(contentDigest(bytes), bytes);
  fs.writeFileSync(path.join(root, "also.md"), bytes);
  const roots = [root];
  let owner = "user-1";
  const service = new ProjectPublishService({
    enabled: true,
    directory: path.join(dir, "store"),
    configuredRoots: () => roots,
    transport: backend,
    session: () => ({ userId: owner }),
    accountEpoch: () => "epoch-1",
    localPreviewOrigin: "http://127.0.0.1:4101",
  });
  for (const change of [
    () => fs.writeFileSync(file, "New private contents"),
    () => fs.unlinkSync(file),
    () => roots.push(child),
  ]) {
    fs.writeFileSync(file, bytes);
    const preview = await service.preview(root);
    change();
    await assert.rejects(
      service.publish(root, preview.previewId),
      (error: unknown) => error instanceof PublishError && error.code === "source-changed",
    );
    assert.equal(backend.releaseOps.size, 0);
  }
  roots.pop();
  const preview = await service.preview(root);
  const commit = backend.commitRelease.bind(backend);
  let lost = false;
  backend.commitRelease = async (...args) => {
    const result = await commit(...args);
    if (!lost) {
      lost = true;
      throw new PublishError("offline");
    }
    return result;
  };
  await assert.rejects(
    service.publish(root, preview.previewId),
    (e: unknown) => e instanceof PublishError && e.code === "offline",
  );
  fs.writeFileSync(file, Buffer.alloc(bytes.length, "x"));
  const replay = await service.publish(root, preview.previewId);
  assert.equal(replay.release.number, 1);
  assert.equal(backend.releaseOps.size, 1);
  assert.equal(backend.uploadedDigests.length, 0);

  const slug = replay.publication.slug;
  const local = service.getLocalPreviewBySlug(slug)!;
  assert.deepEqual(local.readFile(local.files.find((f) => f.path === "also.md")!), bytes);
  assert.equal(local.readFile(local.files.find((f) => f.path === "child/notes.md")!), null);
  const app = express();
  mountPublishRoutes(app, service, undefined, async () => null);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/api/publish/mock/${slug}`;
  assert.equal((await fetch(`${url}/__raw/child/notes.md`)).status, 404);
  assert.equal((await fetch(`${url}/__download.zip`)).status, 409);
  owner = "user-2";
  assert.equal(service.getLocalPreviewBySlug(slug), null);
});

test("lost release replies cannot reinstall historical receipts after an update or withdrawal", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-publish-receipt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "project");
  const child = path.join(root, "nested");
  fs.mkdirSync(child, { recursive: true });
  fs.writeFileSync(path.join(root, "a.md"), "A");
  fs.writeFileSync(path.join(child, "b.md"), "B");
  const alias = path.join(dir, "child-alias");
  fs.symlinkSync(child, alias, "junction");
  const backend = new FakePublishBackend();
  const service = new ProjectPublishService({
    enabled: true,
    directory: path.join(dir, "store"),
    configuredRoots: () => [root, alias],
    transport: backend,
    session: () => ({ userId: "user-1" }),
  });
  const first = await service.preview(root);
  assert.equal(first.fileCount, 1);
  const live = await service.publish(root, first.previewId);
  const commit = backend.commitRelease.bind(backend);
  let attempts = 0;
  backend.commitRelease = async (...args) => {
    const result = await commit(...args);
    if (++attempts !== 2) throw new PublishError("offline");
    return result;
  };
  const expectFailure = (id: string, code: string) => assert.rejects(
    service.publish(root, id),
    (e: unknown) => e instanceof PublishError && e.code === code,
  );
  const second = await service.preview(root);
  await expectFailure(second.previewId, "offline");
  const current = backend.publications.get(live.publication.id)!;
  await commit("user-1", current.id, {
    operationId: randomUUID(), title: "Remote", files: current.files,
    expectedReleaseId: current.activeReleaseId,
  });
  await expectFailure(second.previewId, "publish_precondition_failed");
  assert.equal((await service.status(root)).target?.releaseId, live.release.id);

  const fourth = await service.preview(root);
  await expectFailure(fourth.previewId, "offline");
  await backend.unpublish("user-1", current.id);
  await expectFailure(fourth.previewId, "publish_precondition_failed");
  assert.equal(attempts, 3);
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
              url: "https://publish.stashbase.ai/p/demo-site",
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
        const parsedBody = JSON.parse(raw.toString("utf8")) as { expectedReleaseId?: unknown };
        assert.equal(parsedBody.expectedReleaseId, null);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            publication: {
              id: pubId,
              slug: "demo-site",
              url: "https://publish.stashbase.ai/p/demo-site",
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
                    url: "https://publish.stashbase.ai/p/demo-site",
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
      expectedReleaseId: null,
      files: [{ path: "index.html", sha256: digest, size: bodyBytes.byteLength }],
    },
    signal,
  );
  assert.equal(committed.release.id, releaseId);
  assert.equal(committed.publication.url, "https://publish.stashbase.ai/p/demo-site");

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
  fs.writeFileSync(
    path.join(projectDir, "notes", "readme.md"),
    "# Mock Live\n\n## Details\n\nSee [Demo](../demo.html) and <script>alert(1)</script>.",
  );
  fs.writeFileSync(path.join(projectDir, "demo.html"), "<h1>Sandboxed Demo</h1>");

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

  // Trailing slash serves 200 HTML shell with published base meta tag
  const indexRes = await fetch(`http://127.0.0.1:${port}/api/publish/mock/${slug}/`, {
    redirect: "manual",
  });
  assert.equal(indexRes.status, 200);
  const html = await indexRes.text();
  assert.match(html, /My Mock Site/);
  assert.match(html, /name="stashbase-published-base"/);
  assert.match(html, /name="robots" content="noindex"/);

  // Manifest lists published files for the StashBase Web Edition viewer
  const manifestRes = await fetch(`http://127.0.0.1:${port}/api/publish/mock/${slug}/__manifest.json`);
  assert.equal(manifestRes.status, 200);
  const manifest = (await manifestRes.json()) as {
    title: string;
    files: Array<{ path: string }>;
  };
  assert.equal(manifest.title, "My Mock Site");
  assert.deepEqual(
    manifest.files.map((file) => file.path).sort(),
    ["demo.html", "notes/readme.md"],
  );

  // Read-only mock chat answers using published snapshot files and returns clickable citations
  const chatRes = await fetch(`http://127.0.0.1:${port}/api/publish/mock/${slug}/__chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ question: "Mock Live Details" }),
  });
  assert.equal(chatRes.status, 200);
  const chatReply = (await chatRes.json()) as {
    answer: string;
    citations: Array<{ path: string; line: number }>;
  };
  assert.match(chatReply.answer, /notes\/readme\.md/);
  assert.equal(chatReply.citations[0]?.path, "notes/readme.md");

  // Keyword search returns exact file + line match ranges for ProjectSearch
  const searchRes = await fetch(`http://127.0.0.1:${port}/api/publish/mock/${slug}/__search`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "Details", caseSensitive: false, wholeWord: false }),
  });
  assert.equal(searchRes.status, 200);
  const searchBody = (await searchRes.json()) as {
    totalMatches: number;
    files: Array<{ path: string; matches: Array<{ line: number }> }>;
  };
  assert.equal(searchBody.totalMatches, 1);
  assert.equal(searchBody.files[0]?.path, "notes/readme.md");
  assert.equal(searchBody.files[0]?.matches[0]?.line, 3);

  // Download entire project ZIP returns valid PK zip archive
  const zipRes = await fetch(`http://127.0.0.1:${port}/api/publish/mock/${slug}/__download.zip`);
  assert.equal(zipRes.status, 200);
  assert.equal(zipRes.headers.get("content-type"), "application/zip");
  const zipBuf = Buffer.from(await zipRes.arrayBuffer());
  assert.equal(zipBuf.subarray(0, 4).toString("hex"), "504b0304");

  // Raw endpoint serves file bytes with CORS header for sandboxed HTML preview
  const rawRes = await fetch(`http://127.0.0.1:${port}/api/publish/mock/${slug}/__raw/demo.html`);
  assert.equal(rawRes.status, 200);
  assert.equal(rawRes.headers.get("access-control-allow-origin"), "*");
  assert.equal(await rawRes.text(), "<h1>Sandboxed Demo</h1>");

  // Nested file serves raw bytes
  const fileRes = await fetch(`http://127.0.0.1:${port}/api/publish/mock/${slug}/notes/readme.md`);
  assert.equal(fileRes.status, 200);
  assert.match(await fileRes.text(), /^# Mock Live/);

  await service.unpublishProject(projectDir, await service.scope(projectDir));
  assert.equal(mock.getLiveBySlug(slug), null);
  const afterUnpublish = await fetch(`http://127.0.0.1:${port}/api/publish/mock/${slug}/`);
  assert.equal(afterUnpublish.status, 404);
});

test("two-device conflict rejects stale preview with 412 and retries once on publish_blob_missing", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-publish-conflict-"));
  const storeA = path.join(dir, "store-a");
  const projectA = path.join(dir, "project-a");
  fs.mkdirSync(projectA);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(projectA, "notes.md"), "Version 1 from A");

  const backend = new FakePublishBackend();
  const serviceA = new ProjectPublishService({
    enabled: true,
    directory: storeA,
    configuredRoots: () => [projectA],
    transport: backend,
    session: () => ({ userId: "user-1", email: "writer@example.invalid" }),
    accountEpoch: () => "epoch-1",
  });

  // First publish sends expectedReleaseId: null and succeeds as v1
  const p1 = await serviceA.preview(projectA);
  const v1 = await serviceA.publish(projectA, p1.previewId, "Notes");
  assert.equal(v1.release.number, 1);

  // Device A edits and previews against v1
  fs.writeFileSync(path.join(projectA, "notes.md"), "Version 2 from A (stale)");
  const stalePreviewA = await serviceA.preview(projectA);

  // Device B concurrently publishes v2 to the same publication
  const bytesB = Buffer.from("Version 2 from B (winner)");
  const digestB = contentDigest(bytesB);
  backend.blobs.set(digestB, bytesB);
  const v2 = await backend.commitRelease("user-1", v1.publication.id, {
    operationId: randomUUID(),
    title: "Notes",
    expectedReleaseId: v1.release.id,
    files: [{ path: "notes.md", sha256: digestB, size: bytesB.byteLength }],
  });
  assert.equal(v2.release.number, 2);

  // Device A commits its stale preview -> 412 publish_precondition_failed; v2 stays live and A's file stays intact
  await assert.rejects(
    serviceA.publish(projectA, stalePreviewA.previewId, "Notes"),
    (error: unknown) =>
      error instanceof PublishError &&
      error.code === "publish_precondition_failed" &&
      error.httpStatus === 412,
  );
  assert.equal(backend.publications.get(v1.publication.id)?.activeReleaseId, v2.release.id);
  assert.equal(fs.readFileSync(path.join(projectA, "notes.md"), "utf8"), "Version 2 from A (stale)");

  // Stale preview was evicted so A must preview again against v2
  await assert.rejects(
    serviceA.publish(projectA, stalePreviewA.previewId, "Notes"),
    (error: unknown) => error instanceof PublishError && error.code === "preview-expired",
  );

  // Fresh preview sees v2 as expectedReleaseId; simulate blob eviction before commit -> auto re-upload & succeed as v3
  const freshPreviewA = await serviceA.preview(projectA);
  let droppedOnce = false;
  const origCommit = backend.commitRelease.bind(backend);
  backend.commitRelease = async (account, pubId, payload) => {
    if (!droppedOnce) {
      droppedOnce = true;
      backend.blobs.clear();
    }
    return origCommit(account, pubId, payload);
  };
  const v3 = await serviceA.publish(projectA, freshPreviewA.previewId, "Notes");
  assert.equal(droppedOnce, true);
  assert.equal(v3.release.number, 3);
});

test("HostedPublishTransport surfaces pilot 403 publish_access_denied and 503 service_unavailable distinctly", async () => {
  const makeTransport = (status: number, body: unknown) =>
    new HostedPublishTransport({
      origin: "http://127.0.0.1:4101",
      allowLoopback: true,
      subject: () => "user-1",
      epoch: () => "epoch-1",
      token: async () => "token",
      clientVersion: () => "2.22.26",
      fetch: async () =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
    });

  const denied = makeTransport(403, {
    code: "publish_access_denied",
    message: "Publish access is unavailable for this account.",
  });
  await assert.rejects(
    denied.listPublications("user-1", AbortSignal.timeout(5_000)),
    (error: unknown) =>
      error instanceof PublishError &&
      error.code === "publish_access_denied" &&
      error.httpStatus === 403,
  );

  const unavailable = makeTransport(503, {
    code: "service_unavailable",
    message: "Publish unavailable.",
  });
  await assert.rejects(
    unavailable.listPublications("user-1", AbortSignal.timeout(5_000)),
    (error: unknown) =>
      error instanceof PublishError &&
      error.code === "service-unavailable" &&
      error.httpStatus === 503,
  );
});

test("legacy publish.invalid cached URLs refresh from GET /v1/publications without re-uploading", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-publish-refresh-"));
  const storeDir = path.join(dir, "publish-store");
  const projectDir = path.join(dir, "case");
  fs.mkdirSync(projectDir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(projectDir, "index.html"), "<h1>Case</h1>");

  const backend = new FakePublishBackend();
  const service = new ProjectPublishService({
    enabled: true,
    directory: storeDir,
    configuredRoots: () => [projectDir],
    transport: backend,
    session: () => ({ userId: "user-1", email: "writer@example.invalid" }),
    accountEpoch: () => "epoch-1",
  });

  const preview = await service.preview(projectDir);
  const v1 = await service.publish(projectDir, preview.previewId, "Case");

  // Simulate legacy cached publish.invalid URL while backend now returns owner-only private preview URL
  const targetsPath = path.join(storeDir, "targets.json");
  const rawStore = JSON.parse(fs.readFileSync(targetsPath, "utf8")) as {
    targets: Array<{ publicationId: string; url: string }>;
  };
  rawStore.targets[0]!.url = `https://publish.invalid/p/pilot-${"a".repeat(32)}`;
  fs.writeFileSync(targetsPath, JSON.stringify(rawStore, null, 2));

  const newPreviewUrl = `https://stashbase.ai/account/preview/#pilot-${"a".repeat(32)}`;
  const remotePub = backend.publications.get(v1.publication.id)!;
  remotePub.url = newPreviewUrl;

  const freshService = new ProjectPublishService({
    enabled: true,
    directory: storeDir,
    configuredRoots: () => [projectDir],
    transport: backend,
    session: () => ({ userId: "user-1", email: "writer@example.invalid" }),
    accountEpoch: () => "epoch-1",
  });
  const refreshed = await freshService.status(projectDir);
  assert.equal(refreshed.target?.url, newPreviewUrl);

  const persisted = JSON.parse(fs.readFileSync(targetsPath, "utf8")) as {
    targets: Array<{ url: string }>;
  };
  assert.equal(persisted.targets[0]?.url, newPreviewUrl);
});

test("Publish is opt-in per release, independent from Sync and isolated from development transports", () => {
  for (const sync of [undefined, "0", "1"]) {
    const env = { STASHBASE_PACKAGED: "1", STASHBASE_SYNC_BETA: sync };
    assert.equal(publishMode(env), "hosted");
    assert.equal(publishMode({ ...env, STASHBASE_PUBLISH_BETA: "1" }), "hosted");
    for (const flag of ["0", "", "false", "invalid"]) {
      assert.equal(publishMode({ ...env, STASHBASE_PUBLISH_BETA: flag }), "disabled");
    }
    assert.equal(publishMode({ ...env, STASHBASE_PUBLISH_MOCK: "1" }), "disabled");
    assert.equal(publishMode({ ...env, STASHBASE_PUBLISH_MOCK: "invalid" }), "disabled");
    assert.equal(publishMode({ ...env, STASHBASE_PUBLISH_DEV_FIXTURE: "{}" }), "disabled");
  }
  const preview = (env: NodeJS.ProcessEnv) => localPublishPreviewEnabled(publishMode(env), env);
  const local = { STASHBASE_DEV_RUNTIME: "1", STASHBASE_PUBLISH_LOCAL_PREVIEW: "1" };
  assert.equal(preview({ STASHBASE_DEV_RUNTIME: "1", STASHBASE_PUBLISH_BETA: "1" }), false);
  assert.equal(preview({ STASHBASE_PUBLISH_LOCAL_PREVIEW: "1" }), false);
  assert.equal(preview(local), true);
  assert.equal(preview({ ...local, STASHBASE_PACKAGED: "1" }), false);
  assert.equal(preview({ ...local, STASHBASE_PUBLISH_BETA: "0" }), false);
  assert.equal(preview({ ...local, STASHBASE_PUBLISH_DEV_FIXTURE: "{}" }), false);
  assert.equal(preview({ ...local, STASHBASE_PUBLISH_MOCK: "1" }), false);
  const dev = { STASHBASE_DEV_RUNTIME: "1", STASHBASE_PUBLISH_MOCK: "1" };
  assert.equal(publishMode(dev), "mock");
  assert.equal(publishMode({ ...dev, STASHBASE_PUBLISH_BETA: "0" }), "disabled");
  assert.equal(publishMode({ ...dev, STASHBASE_PACKAGED: "1" }), "disabled");
  assert.equal(publishMode({ STASHBASE_DEV_VITE: "1", STASHBASE_PUBLISH_DEV_FIXTURE: "{}" }), "fixture");
});

test("Publish permits shrinking an over-limit shared account and charges growth against the live release", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-publish-shared-quota-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "project");
  fs.mkdirSync(root);
  const source = path.join(root, "a.md");
  fs.writeFileSync(source, "1234");
  const backend = new FakePublishBackend();
  const service = new ProjectPublishService({
    enabled: true,
    directory: path.join(dir, "store"),
    configuredRoots: () => [root],
    transport: backend,
    session: () => ({ userId: "user-1" }),
  });
  const first = await service.publish(root, (await service.preview(root)).previewId);
  const current = backend.publications.get(first.publication.id)!;
  // Another client expanded the active release, then the plan dropped below current usage.
  current.activeReleaseId = randomUUID();
  current.activeReleaseNumber++;
  current.files.push({ path: "b.md", sha256: contentDigest(Buffer.from("x")), size: 1 });
  const list = backend.listPublications.bind(backend);
  backend.listPublications = async (account) => {
    const remote = await list(account);
    remote.usage.usedBytes = String(BigInt(remote.usage.usedBytes) + 10n);
    remote.usage.limitBytes = "8";
    remote.usage.fileCount = remote.usage.fileCount! + 2;
    remote.usage.fileLimit = 2;
    return remote;
  };
  const shrink = await service.preview(root);
  assert.equal(shrink.remoteChanged, true);
  assert.ok(shrink.projectedUsage);
  assert.equal(shrink.projectedUsage.usedBytes, "14");
  assert.equal(shrink.projectedUsage.fileCount, 3);
  assert.equal(shrink.exceeded, undefined);
  await service.publish(root, shrink.previewId);
  fs.writeFileSync(path.join(root, "b.md"), "added");
  assert.deepEqual((await service.preview(root)).exceeded, ["files", "bytes"]);
});

test("a delayed preview listing cannot detach a newer publication from its project", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-publish-stale-list-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "project");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.md"), "content");
  const backend = new FakePublishBackend();
  const service = new ProjectPublishService({
    enabled: true, directory: path.join(dir, "store"), configuredRoots: () => [root],
    transport: backend, session: () => ({ userId: "user-1" }),
  });
  const first = await service.preview(root);
  const list = backend.listPublications.bind(backend);
  backend.listPublications = async (account) => {
    const before = await list(account);
    await service.publish(root, first.previewId);
    return before;
  };
  await assert.rejects(service.preview(root), { code: "scope-changed" });
  assert.equal((await service.status(root)).target?.releaseNumber, 1);
  assert.equal(backend.publications.size, 1);
});

test("a replacement directory never inherits an old link, which remains independently revocable", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-publish-replaced-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "project");
  const moved = path.join(dir, "moved");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.md"), "original");
  const backend = new FakePublishBackend();
  const service = new ProjectPublishService({
    enabled: true, directory: path.join(dir, "store"), configuredRoots: () => [root, moved],
    transport: backend, session: () => ({ userId: "user-1" }),
  });
  const first = await service.publish(root, (await service.preview(root)).previewId);
  const oldScope = await service.scope(root);
  fs.renameSync(root, moved);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.md"), "different audience");
  assert.equal((await service.status(root)).target, null);
  assert.equal((await service.status(moved)).target, null);
  assert.equal((await service.listPublications()).publications[0]?.boundRoot, undefined);
  await assert.rejects(service.unpublishProject(root, oldScope), { code: "not-published" });
  const preview = await service.preview(root);
  assert.equal(preview.existingPublication, undefined);
  const second = await service.publish(root, preview.previewId);
  assert.notEqual(second.publication.id, first.publication.id);
  const list = await service.listPublications();
  assert.equal(list.publications.find((p) => p.id === first.publication.id)?.boundRoot, undefined);
  assert.equal(list.publications.find((p) => p.id === second.publication.id)?.boundRoot, filesystemPath.absolute(root));
  assert.equal(backend.publications.get(first.publication.id)?.activeReleaseId, first.release.id);
  fs.renameSync(root, path.join(dir, "replacement"));
  fs.renameSync(moved, root);
  assert.equal((await service.status(root)).target?.releaseId, first.release.id);
  await service.unpublishById(second.publication.id, second.release.id);
  assert.equal(backend.publications.size, 1);
  assert.equal((await service.status(root)).target?.releaseId, first.release.id);
});
