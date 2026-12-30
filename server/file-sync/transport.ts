import { syncUsageSchema as usage, quotaProjectionSchema } from "../../shared/protocols/http/file-sync.ts";
import { z } from "zod";
import { shareCloudReviewSchema, shareLinkSchema, shareStatusSchema, shareStoppedSchema, type ShareFile } from "../../shared/protocols/http/file-sync-share.ts";
import { contentDigest } from "../cloud-upload/digest.ts";
import {
  CloudApiError,
  HostedCloudClient,
  cloudCounterSchema,
  cloudSha256Schema,
  cloudTimestampSchema,
  cloudUuidSchema,
  cloudVersionSchema,
  defaultHostedCloudClientOptions,
  presignedBlobPutSchema,
  readLimited,
  type HostedCloudClientOptions,
} from "../cloud-upload/hosted-client.ts";
import { MAX_SYNC_FILE_BYTES, wirePath } from "./policy.ts";
import {
  RemoteSyncError,
  type ChangesQuery,
  type CommitRequest,
  type RemoteChange,
  type SyncTransport,
} from "./protocol.ts";
import type { Binding } from "./store.ts";

const counter = cloudCounterSchema;
const version = cloudVersionSchema;
const id = cloudUuidSchema;
const path = z.string().refine((value) => wirePath(value) === value);
const digest = cloudSha256Schema;
const size = z.number().int().min(0).max(MAX_SYNC_FILE_BYTES);
const timestamp = cloudTimestampSchema;
const changeFields = { path, version, updatedByDevice: z.string(), updatedAt: timestamp };
const change = z.union([
  z.object({ ...changeFields, sha256: digest, size, deletedAt: z.null() }),
  z.object({ ...changeFields, sha256: z.null(), size: z.literal(0), deletedAt: timestamp }),
]);
const page = z.object({
  syncEpoch: id,
  headSeq: counter,
  through: counter,
  nextSeq: counter,
  hasMore: z.boolean(),
  rows: z.array(change).max(500),
});
const commit = z.object({
  headSeq: version,
  results: z.array(z.object({ path, version })).min(1).max(50),
});
const project = z.object({
  id,
  name: z.string(),
  headSeq: counter,
  syncEpoch: id,
  storageBytes: counter,
  updatedAt: timestamp,
  createdAt: timestamp.optional().catch(undefined),
  fileCount: z.number().int().nonnegative().optional().catch(undefined),
});
// A complete list can prove the absence of a project after an uncertain
// retirement. Legacy responses omit these flags, and unrelated fields are additive.
const projectList = z
  .object({
    projects: z.array(project),
    partial: z.literal(false).optional(),
    truncated: z.literal(false).optional(),
    hasMore: z.literal(false).optional(),
    complete: z.literal(true).optional(),
    nextCursor: z.union([z.null(), z.literal("")]).optional(),
  })
  .refine(
    ({ projects }) => new Set(projects.map(({ id }) => id.toLowerCase())).size === projects.length,
  );
export type HostedProject = z.infer<typeof project>;
export type HostedUsage = z.infer<typeof usage>;
const upload = z.discriminatedUnion("reused", [
  z.object({ uploadId: id, reused: z.literal(true), expiresAt: timestamp }),
  z.object({
    uploadId: id,
    reused: z.literal(false),
    expiresAt: timestamp,
    put: presignedBlobPutSchema,
  }),
]);
const download = z.object({
  path,
  version,
  sha256: digest,
  size,
  url: z.string().url(),
  expiresAt: timestamp,
  versionId: id.optional(),
});
const retained = z.object({
  versionId: id,
  path,
  version,
  sha256: digest,
  size,
  createdAt: timestamp,
  expiresAt: timestamp,
});
const deleted = z.object({
  path,
  tombstoneVersion: version,
  latestVersionId: id,
  deletedAt: timestamp,
});
const cursor = z.string().nullable();
const error = z.object({
  projectedUsage: quotaProjectionSchema.optional().catch(undefined),
  code: z.string(),
  current: z.array(z.union([change, z.object({ path, absent: z.literal(true) })])).optional(),
  exceeded: z
    .array(z.unknown())
    .optional()
    .transform((items) =>
      items?.filter(
        (item): item is "projects" | "files" | "bytes" =>
          item === "projects" || item === "files" || item === "bytes",
      ),
    ),
});
export type HistoryVersion = z.infer<typeof retained>;

function mapCloudError(failure: unknown): never {
  if (failure instanceof RemoteSyncError) throw failure;
  if (failure instanceof CloudApiError) {
    if (
      failure.httpStatus !== undefined &&
      failure.httpStatus >= 400 &&
      failure.httpStatus < 500 &&
      failure.httpStatus !== 401 &&
      failure.httpStatus !== 429 &&
      failure.rawBody !== undefined
    ) {
      const parsed = error.safeParse(failure.rawBody);
      throw new RemoteSyncError(
        parsed.success ? parsed.data.code : "invalid-response",
        parsed.success ? parsed.data.current : undefined,
        parsed.success ? parsed.data.exceeded : undefined,
        undefined,
        failure.httpStatus,
        parsed.success && parsed.data.code === "sync_quota_exceeded" ? parsed.data.projectedUsage : undefined,
      );
    }
    throw new RemoteSyncError(
      failure.code,
      undefined,
      undefined,
      failure.retryAfterMs,
      failure.httpStatus,
    );
  }
  throw failure;
}

export class HostedSyncTransport implements SyncTransport {
  private readonly client: HostedCloudClient;
  constructor(options: HostedCloudClientOptions = defaultHostedCloudClientOptions) {
    try {
      this.client = new HostedCloudClient(options);
    } catch {
      throw new Error("Invalid Sync API origin");
    }
  }
  private async request<T>(
    account: string,
    method: string,
    endpoint: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    signal: AbortSignal,
    body?: unknown,
    options?: { namespace?: "shares"; check?: () => void },
  ): Promise<T> {
    try {
      const path = "/v1/" + (options?.namespace ?? "sync") + "/" + endpoint;
      return await this.client.requestJson(account, method, path, schema, signal, body, options?.check);
    } catch (failure) {
      mapCloudError(failure);
    }
  }
  private endpoint(binding: Pick<Binding, "project">, action = "") {
    return "projects/" + encodeURIComponent(id.parse(binding.project)) + action;
  }
  changes(binding: Pick<Binding, "account" | "project">, query: ChangesQuery, signal: AbortSignal) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) params.set(key, value);
    return this.request(
      binding.account,
      "GET",
      this.endpoint(binding, "/changes?" + params),
      page,
      signal,
    );
  }
  commit(binding: Binding, payload: CommitRequest, signal: AbortSignal) {
    return this.request(
      binding.account,
      "POST",
      this.endpoint(binding, "/commit"),
      commit,
      signal,
      payload,
    );
  }
  async upload(
    binding: Binding,
    path: string,
    sha256: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ) {
    const active = this.client.fence(binding.account);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const handle = await this.request(
          binding.account,
          "POST",
          this.endpoint(binding, "/uploads"),
          upload,
          signal,
          { path, sha256, size: bytes.byteLength },
        );
        active();
        if (handle.reused) return handle.uploadId;
        const outcome = await this.client.uploadPresignedBlob(
          binding.account,
          handle.put,
          sha256,
          bytes,
          signal,
        );
        if (outcome === "uploaded") return handle.uploadId;
      }
      throw new RemoteSyncError("link-expired");
    } catch (failure) {
      mapCloudError(failure);
    }
  }
  private async fetchDownload(
    binding: Pick<Binding, "account" | "project">,
    selector: { path: string; version: string } | { versionId: string },
    expected: { path: string; version: string; sha256: string | null; size: number },
    signal: AbortSignal,
  ) {
    const active = this.client.fence(binding.account);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const {
          items: [item],
        } = await this.request(
          binding.account,
          "POST",
          this.endpoint(binding, "/downloads"),
          z.object({ items: z.array(download).length(1) }),
          signal,
          { items: [selector] },
        );
        active();
        if (
          !item ||
          item.path !== expected.path ||
          item.version !== expected.version ||
          item.sha256 !== expected.sha256 ||
          item.size !== expected.size ||
          ("versionId" in selector && item.versionId !== selector.versionId)
        )
          throw new RemoteSyncError("invalid-download");
        if (Date.parse(item.expiresAt) <= Date.now()) continue;
        const reply = await this.client.transferSigned(binding.account, item.url, signal);
        if (!reply.ok) {
          await reply.body?.cancel();
          if (reply.status === 403 || reply.status === 401) continue;
          throw new RemoteSyncError(reply.status >= 500 ? "offline" : "download-failed");
        }
        const bytes = await readLimited(reply, expected.size);
        active();
        if (bytes.byteLength !== expected.size || contentDigest(bytes) !== expected.sha256)
          throw new RemoteSyncError("download-checksum");
        return bytes;
      }
      throw new RemoteSyncError("link-expired");
    } catch (failure) {
      mapCloudError(failure);
    }
  }
  download(binding: Binding, row: RemoteChange, signal: AbortSignal) {
    return this.fetchDownload(binding, { path: row.path, version: row.version }, row, signal);
  }
  downloadVersion(
    binding: Pick<Binding, "account" | "project">,
    row: HistoryVersion,
    signal: AbortSignal,
  ) {
    return this.fetchDownload(binding, { versionId: row.versionId }, row, signal);
  }
  async shareStatus(account: string, project: string, signal: AbortSignal, check: () => void) {
    try {
      return await this.request(account, "GET", this.endpoint({ project }, "?capabilities=media"), shareStatusSchema, signal, undefined, { namespace: "shares", check });
    } catch (error) {
      // Some older deployments validate unknown query fields strictly.
      // Retrying a read without the optional capability is safe.
      if (!(error instanceof RemoteSyncError) || (error.httpStatus !== 400 && error.httpStatus !== 422)) throw error;
      check();
      return this.request(account, "GET", this.endpoint({ project }), shareStatusSchema, signal, undefined, { namespace: "shares", check });
    }
  }
  shareReview(account: string, project: string, cursor: string | undefined, signal: AbortSignal, check: () => void, scopeVersion?: number) {
    return this.request(account, "POST", this.endpoint({ project }, "/review"), shareCloudReviewSchema, signal, { cursor, scopeVersion }, { namespace: "shares", check });
  }
  shareGrant(account: string, project: string, action: "enable" | "replace", review: { generation: string; syncEpoch: string; headSeq: string; scopeVersion: number }, signal: AbortSignal, check: () => void) {
    return this.request(account, "POST", this.endpoint({ project }, "/" + action), shareLinkSchema, signal, review, { namespace: "shares", check });
  }
  shareCopy(account: string, project: string, generation: string, signal: AbortSignal, check: () => void) {
    return this.request(account, "POST", this.endpoint({ project }, "/copy"), shareLinkSchema, signal, { generation }, { namespace: "shares", check });
  }
  shareStop(account: string, project: string, generation: string, signal: AbortSignal, check: () => void) {
    return this.request(account, "POST", this.endpoint({ project }, "/stop"), shareStoppedSchema, signal, { generation }, { namespace: "shares", check });
  }
  async shareOriginal(account: string, project: string, file: ShareFile, signal: AbortSignal, check: () => void) {
    try {
      const active = this.client.fence(account);
      const selector = { path: file.path, version: file.version };
      for (let attempt = 0; attempt < 2; attempt++) {
        const { items: [item] } = await this.request(account, "POST", this.endpoint({ project }, "/downloads"),
          z.object({ items: z.array(download).length(1) }), signal, { items: [selector] }, { check });
        active();
        check();
        if (!item || item.path !== file.path || item.version !== file.version || item.size !== file.size || item.versionId !== undefined)
          throw new RemoteSyncError("invalid-download");
        if (Date.parse(item.expiresAt) <= Date.now()) continue;
        const reply = await this.client.transferSigned(account, item.url, signal);
        if (!reply.ok) {
          await reply.body?.cancel();
          if (reply.status === 403 || reply.status === 401) continue;
          throw new RemoteSyncError(reply.status >= 500 ? "offline" : "download-failed");
        }
        const bytes = await readLimited(reply, file.size);
        active();
        check();
        if (bytes.byteLength !== file.size || contentDigest(bytes) !== item.sha256)
          throw new RemoteSyncError("download-checksum");
        try { return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; }
        catch { return { text: null }; }
      }
      throw new RemoteSyncError("link-expired");
    } catch (failure) {
      mapCloudError(failure);
    }
  }
  listProjects(account: string, signal: AbortSignal) {
    return this.request(account, "GET", "projects", projectList, signal);
  }
  createProject(account: string, name: string, signal: AbortSignal, operationId?: string) {
    return this.request(account, "POST", "projects", z.object({ project }), signal, {
      name,
      ...(operationId ? { operationId } : {}),
    });
  }
  agentAccess(binding: Pick<Binding, "account" | "project">, signal: AbortSignal) {
    return this.request(
      binding.account,
      "GET",
      this.endpoint(binding, "/agent-access"),
      z.object({ available: z.boolean(), enabled: z.boolean() }),
      signal,
    );
  }
  setAgentAccess(
    binding: Pick<Binding, "account" | "project">,
    enabled: boolean,
    signal: AbortSignal,
  ) {
    return this.request(
      binding.account,
      "PUT",
      this.endpoint(binding, "/agent-access"),
      z.object({ available: z.boolean(), enabled: z.boolean() }),
      signal,
      { enabled },
    );
  }
  agentContext(
    binding: Binding,
    path: string,
    version: string,
    sha256: string,
    signal: AbortSignal,
  ) {
    return this.request(
      binding.account,
      "POST",
      this.endpoint(binding, "/agent-context"),
      z.object({
        path: z.string(),
        version: z.string(),
        sha256: digest,
        text: z.string().max(128 * 1024),
      }),
      signal,
      { path, version, sha256, syncEpoch: binding.syncEpoch },
    );
  }
  unpublish(
    account: string,
    project: string,
    review: { syncEpoch: string; expectedHeadSeq: string },
    signal: AbortSignal,
  ) {
    return this.request(
      account,
      "POST",
      this.endpoint({ project }, "/unpublish"),
      z.null(),
      signal,
      review,
    );
  }
  usage(account: string, signal: AbortSignal) {
    return this.request(account, "GET", "usage", usage, signal);
  }
  versions(
    binding: Pick<Binding, "account" | "project">,
    relative: string,
    next: string | null,
    signal: AbortSignal,
  ) {
    const params = new URLSearchParams({ path: relative });
    if (next) params.set("cursor", next);
    return this.request(
      binding.account,
      "GET",
      this.endpoint(binding, "/versions?" + params),
      z.object({ versions: z.array(retained), nextCursor: cursor }),
      signal,
    );
  }
  deletedPaths(
    binding: Pick<Binding, "account" | "project">,
    next: string | null,
    signal: AbortSignal,
  ) {
    const params = new URLSearchParams();
    if (next) params.set("cursor", next);
    return this.request(
      binding.account,
      "GET",
      this.endpoint(binding, "/versions?" + params),
      z.object({ deletedPaths: z.array(deleted), nextCursor: cursor }),
      signal,
    );
  }
}
