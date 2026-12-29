import { z } from "zod";
import { shareCloudReviewSchema, shareLinkSchema, shareStatusSchema, shareStoppedSchema, type ShareFile } from "../../shared/protocols/http/file-sync-share.ts";
import { getHostedAccountSession, syncAccountEpoch } from "../app-config.ts";
import { hostedAccessToken, stashbaseClientVersion, STASHBASE_API_URL } from "../hosted-account.ts";
import { wirePath, MAX_SYNC_FILE_BYTES } from "./policy.ts";
import { contentDigest, type Binding } from "./store.ts";
import {
  RemoteSyncError,
  type ChangesQuery,
  type CommitRequest,
  type RemoteChange,
  type SyncTransport,
} from "./protocol.ts";

const counter = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => BigInt(value) <= 9223372036854775807n);
const version = counter.refine((value) => value !== "0");
const id = z.string().uuid();
const path = z.string().refine((value) => wirePath(value) === value);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const size = z.number().int().min(0).max(MAX_SYNC_FILE_BYTES);
const timestamp = z.string().datetime();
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
const projectList = z.object({
  projects: z.array(project),
  partial: z.literal(false).optional(),
  truncated: z.literal(false).optional(),
  hasMore: z.literal(false).optional(),
  complete: z.literal(true).optional(),
  nextCursor: z.union([z.null(), z.literal("")]).optional(),
}).refine(({ projects }) => new Set(projects.map(({ id }) => id.toLowerCase())).size === projects.length);
const usage = z.object({
  usedBytes: counter,
  limitBytes: counter,
  projectCount: z.number().int().nonnegative(),
  projectLimit: z.number().int().positive().optional().catch(undefined),
  fileCount: z.number().int().nonnegative().optional().catch(undefined),
  fileLimit: z.number().int().positive().optional().catch(undefined),
});
export type HostedProject = z.infer<typeof project>;
export type HostedUsage = z.infer<typeof usage>;
const upload = z.discriminatedUnion("reused", [
  z.object({ uploadId: id, reused: z.literal(true), expiresAt: timestamp }),
  z.object({
    uploadId: id,
    reused: z.literal(false),
    expiresAt: timestamp,
    put: z.object({
      url: z.string().url(),
      expiresAt: timestamp,
      headers: z.object({
        "if-none-match": z.literal("*"),
        "content-length": counter,
        "x-amz-checksum-sha256": z.string(),
      }),
    }),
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
  code: z.string(),
  current: z.array(z.union([change, z.object({ path, absent: z.literal(true) })])).optional(),
  exceeded: z.array(z.unknown()).optional().transform((items) => items?.filter(
    (item): item is "projects" | "files" | "bytes" => item === "projects" || item === "files" || item === "bytes",
  )),
});
export type HistoryVersion = z.infer<typeof retained>;

interface Options {
  origin: string;
  subject: () => string | undefined;
  epoch: () => string;
  token: (forceRefresh: boolean) => Promise<string>;
  clientVersion: () => string;
  fetch?: typeof fetch;
  allowLoopback?: boolean;
}
const loopback = (url: URL) => url.protocol === "http:" && url.hostname === "127.0.0.1";
async function readLimited(response: Response, limit: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > limit) throw new RemoteSyncError("invalid-response");
      parts.push(Buffer.from(next.value));
    }
    return Buffer.concat(parts);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
const production: Options = {
  origin: STASHBASE_API_URL,
  subject: () => getHostedAccountSession()?.userId,
  epoch: syncAccountEpoch,
  token: (forceRefresh) => hostedAccessToken({ forceRefresh }),
  clientVersion: stashbaseClientVersion,
};
export class HostedSyncTransport implements SyncTransport {
  private readonly origin: URL;
  private readonly fetch: typeof fetch;
  constructor(private readonly options: Options = production) {
    this.origin = new URL(options.origin);
    if (
      this.origin.username ||
      this.origin.password ||
      this.origin.pathname !== "/" ||
      (this.origin.protocol !== "https:" && !(options.allowLoopback && loopback(this.origin)))
    )
      throw new Error("Invalid Sync API origin");
    this.fetch = options.fetch ?? fetch;
  }
  private fence(account: string) {
    const epoch = this.options.epoch();
    return () => {
      if (this.options.subject() !== account || this.options.epoch() !== epoch)
        throw new RemoteSyncError("auth");
    };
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
    const accountCheck = this.fence(account);
    const active = () => { accountCheck(); options?.check?.(); };
    for (const refresh of [false, true]) {
      active();
      let token: string;
      try {
        token = await this.options.token(refresh);
      } catch {
        throw new RemoteSyncError("auth");
      }
      active();
      signal.throwIfAborted();
      let response: Response;
      try {
        response = await this.fetch(new URL("/v1/" + (options?.namespace ?? "sync") + "/" + endpoint, this.origin), {
          method,
          headers: {
            authorization: "Bearer " + token,
            "x-stashbase-client-version": this.options.clientVersion(),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: "error",
          credentials: "omit",
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        });
      } catch {
        active();
        throw new RemoteSyncError("offline");
      }
      active();
      if (response.status === 401 && !refresh) {
        await response.body?.cancel();
        continue;
      }
      if (response.status === 429) {
        const header = response.headers.get("retry-after");
        const delay = header && (/^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now());
        await response.body?.cancel().catch(() => undefined);
        throw new RemoteSyncError("rate_limited", [], undefined,
          typeof delay === "number" && Number.isFinite(delay) && delay >= 0 ? delay : undefined, response.status);
      }
      if (response.status === 206) {
        await response.body?.cancel().catch(() => undefined);
        throw new RemoteSyncError("invalid-response");
      }
      if (response.status === 204) {
        return schema.parse(null);
      }
      let value: unknown;
      try {
        value = JSON.parse(
          Buffer.from(await readLimited(response, 4 * 1024 * 1024)).toString("utf8"),
        );
      } catch {
        active();
        throw new RemoteSyncError(response.status >= 500 ? "offline" : "invalid-response", [], undefined, undefined, response.status);
      }
      active();
      if (!response.ok) {
        const parsed = error.safeParse(value);
        throw new RemoteSyncError(
          response.status === 401
            ? "auth"
            : response.status >= 500
              ? "offline"
              : parsed.success
                ? parsed.data.code
                : "invalid-response",
          parsed.success ? parsed.data.current : undefined,
          parsed.success ? parsed.data.exceeded : undefined,
          undefined, response.status,
        );
      }
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw new RemoteSyncError("invalid-response");
      return parsed.data;
    }
    throw new RemoteSyncError("auth");
  }
  private signedUrl(input: string): URL {
    const url = new URL(input);
    const s3 = /^(?:[a-z0-9.-]+\.)?s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com(?:\.cn)?$/i.test(
      url.hostname,
    );
    if (
      url.username ||
      url.password ||
      url.hash ||
      !(
        (url.protocol === "https:" && !url.port && s3) ||
        (this.options.allowLoopback && loopback(this.origin) && loopback(url))
      )
    )
      throw new RemoteSyncError("invalid-signed-url");
    return url;
  }
  private async transfer(account: string, url: string, signal: AbortSignal, init?: RequestInit) {
    const active = this.fence(account);
    active();
    try {
      const response = await this.fetch(this.signedUrl(url), {
        ...init,
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      });
      active();
      return response;
    } catch (failure) {
      active();
      if (failure instanceof RemoteSyncError) throw failure;
      throw new RemoteSyncError("offline");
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
    const active = this.fence(binding.account);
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
      if (
        handle.put.headers["content-length"] !== String(bytes.byteLength) ||
        handle.put.headers["x-amz-checksum-sha256"] !==
          Buffer.from(sha256, "hex").toString("base64")
      )
        throw new RemoteSyncError("invalid-upload");
      if (Date.parse(handle.put.expiresAt) <= Date.now()) continue;
      const reply = await this.transfer(binding.account, handle.put.url, signal, {
        method: "PUT",
        headers: handle.put.headers,
        body: Buffer.from(bytes),
      });
      await reply.body?.cancel();
      active();
      if (reply.ok || reply.status === 412) return handle.uploadId;
      if (reply.status === 403 || reply.status === 401) continue;
      throw new RemoteSyncError(reply.status >= 500 ? "offline" : "upload-failed");
    }
    throw new RemoteSyncError("link-expired");
  }
  private async fetchDownload(
    binding: Pick<Binding, "account" | "project">,
    selector: { path: string; version: string } | { versionId: string },
    expected: { path: string; version: string; sha256: string | null; size: number },
    signal: AbortSignal,
  ) {
    const active = this.fence(binding.account);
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
      const reply = await this.transfer(binding.account, item.url, signal);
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
  shareStatus(account: string, project: string, signal: AbortSignal, check: () => void) {
    return this.request(account, "GET", this.endpoint({ project }), shareStatusSchema, signal, undefined, { namespace: "shares", check });
  }
  shareReview(account: string, project: string, cursor: string | undefined, signal: AbortSignal, check: () => void) {
    return this.request(account, "POST", this.endpoint({ project }, "/review"), shareCloudReviewSchema, signal, { cursor }, { namespace: "shares", check });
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
    const active = this.fence(account);
    const selector = { path: file.path, version: file.version };
    for (let attempt = 0; attempt < 2; attempt++) {
      const { items: [item] } = await this.request(account, "POST", this.endpoint({ project }, "/downloads"),
        z.object({ items: z.array(download).length(1) }), signal, { items: [selector] }, { check });
      active();
      check();
      if (!item || item.path !== file.path || item.version !== file.version || item.size !== file.size || item.versionId !== undefined)
        throw new RemoteSyncError("invalid-download");
      if (Date.parse(item.expiresAt) <= Date.now()) continue;
      const reply = await this.transfer(account, item.url, signal);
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
  }
  listProjects(account: string, signal: AbortSignal) {
    return this.request(
      account,
      "GET",
      "projects",
      projectList,
      signal,
    );
  }
  createProject(account: string, name: string, signal: AbortSignal, operationId?: string) {
    return this.request(account, "POST", "projects", z.object({ project }), signal, { name, ...(operationId ? { operationId } : {}) });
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
  unpublish(account: string, project: string, review: { syncEpoch: string; expectedHeadSeq: string }, signal: AbortSignal) {
    return this.request(account, "POST", this.endpoint({ project }, "/unpublish"), z.null(), signal, review);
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
