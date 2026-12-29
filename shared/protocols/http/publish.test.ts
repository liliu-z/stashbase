import assert from "node:assert/strict";
import test from "node:test";
import {
  publishAccountActionSchema,
  publishActionSchema,
  publishExecuteResponseSchema,
  publishListResponseSchema,
  publishPreviewSchema,
  publishStatusSchema,
} from "./publish.ts";

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const TIMESTAMP = "2026-12-28T12:00:00.000Z";

test("publish action schemas accept valid actions and reject invalid titles or IDs", () => {
  assert.deepEqual(publishActionSchema.parse({ action: "status", checkChanges: true }), {
    action: "status",
    checkChanges: true,
  });
  assert.deepEqual(
    publishActionSchema.parse({ action: "publish", previewId: UUID_1, title: "  Q4 Report  " }),
    { action: "publish", previewId: UUID_1, title: "Q4 Report" },
  );
  assert.equal(
    publishActionSchema.safeParse({ action: "publish", previewId: UUID_1, title: "   " }).success,
    false,
  );
  assert.equal(
    publishAccountActionSchema.safeParse({ action: "unpublish", publicationId: "not-a-uuid" }).success,
    false,
  );
});

test("publish status, preview, execute, and list schemas tolerate additive fields", () => {
  const status = publishStatusSchema.parse({
    available: true,
    accountGeneration: "gen-1",
    scope: "scope-1",
    account: "writer@example.invalid",
    root: "/project",
    target: {
      publicationId: UUID_1,
      slug: "q4-report",
      url: "https://stashbase.pub/p/q4-report",
      title: "Q4 Report",
      releaseId: UUID_2,
      releaseNumber: 2,
      fileCount: 4,
      storageBytes: 1200,
      publishedAt: TIMESTAMP,
      hasUnpublishedChanges: true,
      changedCounts: { added: 1, modified: 1, removed: 0, unchanged: 3 },
      futureField: "ignored",
    },
    activeJob: null,
  });
  assert.equal(status.target?.releaseNumber, 2);

  const preview = publishPreviewSchema.parse({
    previewId: UUID_1,
    account: "writer@example.invalid",
    root: "/project",
    defaultTitle: "Q4 Report",
    fileCount: 4,
    totalBytes: 1200,
    uploadFileCount: 2,
    uploadBytes: 500,
    skippedCount: 1,
    skips: [{ path: "AGENTS.md", reason: "excluded" }],
    diff: { added: 1, modified: 1, removed: 0, unchanged: 2 },
    usage: { usedBytes: "0", limitBytes: "10000", publicationCount: 0, publicationLimit: 5 },
    projectedUsage: { usedBytes: "1200", limitBytes: "10000", publicationCount: 1, publicationLimit: 5 },
    exceeded: [],
  });
  assert.equal(preview.uploadFileCount, 2);

  const executed = publishExecuteResponseSchema.parse({
    publication: {
      id: UUID_1,
      slug: "q4-report",
      url: "https://stashbase.pub/p/q4-report",
      title: "Q4 Report",
      activeReleaseId: UUID_2,
      activeReleaseNumber: 1,
      fileCount: 4,
      storageBytes: "1200",
      publishedAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    },
    release: {
      id: UUID_2,
      number: 1,
      fileCount: 4,
      storageBytes: "1200",
      publishedAt: TIMESTAMP,
    },
  });
  assert.equal(executed.publication.url, "https://stashbase.pub/p/q4-report");

  const list = publishListResponseSchema.parse({
    publications: [{ ...executed.publication, boundRoot: "/project" }],
    usage: { usedBytes: "1200", limitBytes: "10000" },
  });
  assert.equal(list.publications.length, 1);
});
