import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { z } from "zod";
import { contentDigest } from "./digest.ts";
import {
  CloudFileUnavailableError,
  discoverFiles,
  readStableFile,
} from "./discovery.ts";
import {
  CloudApiError,
  HostedCloudClient,
  type PresignedBlobPut,
} from "./hosted-client.ts";
import { pathDisposition, placeholderTarget, wirePath } from "./policy.ts";
import { identifyRootAsync } from "./root-identity.ts";

test("cloud-upload policy distinguishes sync and publish profiles", () => {
  assert.equal(pathDisposition("AGENTS.md", "sync"), "eligible");
  assert.equal(pathDisposition("CLAUDE.md", "sync"), "eligible");
  assert.equal(pathDisposition("module/AGENTS.md", "sync"), "eligible");

  assert.equal(pathDisposition("AGENTS.md", "publish"), "excluded");
  assert.equal(pathDisposition("CLAUDE.md", "publish"), "excluded");
  assert.equal(pathDisposition("module/agents.md", "publish"), "excluded");
  assert.equal(pathDisposition("README.md", "publish"), "eligible");
  assert.equal(pathDisposition("index.html", "publish"), "eligible");

  for (const profile of ["sync", "publish"] as const) {
    assert.equal(pathDisposition(".env", profile), "excluded");
    assert.equal(pathDisposition(".shortcuts.json", profile), "excluded");
    assert.equal(pathDisposition(".schedules.json", profile), "excluded");
    assert.equal(pathDisposition(".git/config", profile), "excluded");
    assert.equal(pathDisposition("node_modules/pkg/index.js", profile), "excluded");
    assert.equal(pathDisposition(".note.md.icloud", profile), "placeholder");
    assert.equal(pathDisposition("CON.txt", profile), "nonportable");
  }

  assert.equal(wirePath("notes/caf\u0065\u0301.md", "publish"), "notes/caf\u00e9.md");
  assert.throws(() => wirePath("AGENTS.md", "publish"), /Ineligible Publish path/);
  assert.equal(placeholderTarget(".AGENTS.md.icloud", "sync"), "AGENTS.md");
  assert.equal(placeholderTarget(".AGENTS.md.icloud", "publish"), null);
});

test("discoverFiles and readStableFile work with pure RootIdentity without sync bindings", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-cloud-upload-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dir, "index.html"), "<h1>Hello</h1>");
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "private instructions");
  fs.writeFileSync(path.join(dir, ".env"), "SECRET=1");
  fs.mkdirSync(path.join(dir, "docs"));
  fs.writeFileSync(path.join(dir, "docs", "guide.md"), "guide body");

  const root = await identifyRootAsync(dir);
  const syncFiles: string[] = [];
  for await (const entry of discoverFiles(root, { profile: "sync" })) {
    if (entry.kind === "file") syncFiles.push(entry.relative);
  }
  assert.deepEqual(syncFiles.sort(), ["AGENTS.md", "docs/guide.md", "index.html"]);

  const publishFiles: string[] = [];
  const publishSkipped: Array<{ relative: string; reason: string | undefined }> = [];
  for await (const entry of discoverFiles(root, { profile: "publish" })) {
    if (entry.kind === "file") publishFiles.push(entry.relative);
    if (entry.kind === "skipped") publishSkipped.push({ relative: entry.relative, reason: entry.reason });
  }
  assert.deepEqual(publishFiles.sort(), ["docs/guide.md", "index.html"]);
  assert.ok(publishSkipped.some((row) => row.relative === "AGENTS.md" && row.reason === "excluded"));
  assert.ok(publishSkipped.some((row) => row.relative === ".env" && row.reason === "excluded"));

  const stable = await readStableFile(root, "docs/guide.md");
  assert.ok(stable);
  assert.equal(Buffer.from(stable.bytes).toString("utf8"), "guide body");
  assert.equal(stable.digest, contentDigest(Buffer.from("guide body")));

  await assert.rejects(
    readStableFile(root, "docs/guide.md", 4),
    (error: unknown) => error instanceof CloudFileUnavailableError && error.reason === "oversized",
  );
  assert.equal(await readStableFile(root, "docs/missing.md"), null);
});

test("HostedCloudClient enforces account fences, 401 refresh retry, 429 retry-after, and presigned blob checksums", async () => {
  let subject: string | undefined = "user-1";
  let epoch = "epoch-1";
  let tokenCalls = 0;
  let apiCalls = 0;
  let putCalls = 0;

  const client = new HostedCloudClient({
    origin: "http://127.0.0.1:4100",
    allowLoopback: true,
    subject: () => subject,
    epoch: () => epoch,
    token: async (forceRefresh) => {
      tokenCalls += 1;
      return forceRefresh ? "fresh-token" : "stale-token";
    },
    clientVersion: () => "2.0.0-test",
    fetch: async (input, init) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.pathname === "/v1/publications") {
        apiCalls += 1;
        const auth = new Headers(init?.headers).get("authorization");
        if (auth === "Bearer stale-token") return new Response("{}", { status: 401 });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/v1/publications/limited") {
        return new Response("{}", { status: 429, headers: { "retry-after": "12" } });
      }
      if (url.pathname === "/blob") {
        putCalls += 1;
        if (putCalls === 1) return new Response("", { status: 403 });
        return new Response("", { status: 412 });
      }
      return new Response("{}", { status: 404 });
    },
  });

  const ok = await client.requestJson(
    "user-1",
    "GET",
    "/v1/publications",
    z.object({ ok: z.literal(true) }),
    AbortSignal.timeout(5_000),
  );
  assert.deepEqual(ok, { ok: true });
  assert.equal(tokenCalls, 2);
  assert.equal(apiCalls, 2);

  await assert.rejects(
    client.requestJson("user-1", "GET", "/v1/publications/limited", z.unknown(), AbortSignal.timeout(5_000)),
    (error: unknown) =>
      error instanceof CloudApiError && error.code === "rate_limited" && error.retryAfterMs === 12_000,
  );

  const payload = Buffer.from("published bytes");
  const sha256 = contentDigest(payload);
  const put: PresignedBlobPut = {
    url: "http://127.0.0.1:4100/blob",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    headers: {
      "if-none-match": "*",
      "content-length": String(payload.byteLength),
      "x-amz-checksum-sha256": Buffer.from(sha256, "hex").toString("base64"),
    },
  };
  assert.equal(
    await client.uploadPresignedBlob("user-1", put, sha256, payload, AbortSignal.timeout(5_000)),
    "retry-link",
  );
  assert.equal(
    await client.uploadPresignedBlob("user-1", put, sha256, payload, AbortSignal.timeout(5_000)),
    "uploaded",
  );

  await assert.rejects(
    client.uploadPresignedBlob(
      "user-1",
      { ...put, headers: { ...put.headers, "content-length": "999" } },
      sha256,
      payload,
      AbortSignal.timeout(5_000),
    ),
    (error: unknown) => error instanceof CloudApiError && error.code === "invalid-upload",
  );

  const active = client.fence("user-1");
  epoch = "epoch-2";
  assert.throws(() => active(), (error: unknown) => error instanceof CloudApiError && error.code === "auth");
  subject = undefined;
  assert.throws(() => client.fence("user-1")(), (error: unknown) => error instanceof CloudApiError && error.code === "auth");
});
