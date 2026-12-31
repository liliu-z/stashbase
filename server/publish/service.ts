import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getHostedAccountSession, syncAccountEpoch } from "../app-config.ts";
import {
  CloudFileUnavailableError,
  discoverFiles,
  isUnmaterializedPlaceholderStat,
  matchesReviewedFile,
  readStableFile,
} from "../cloud-upload/discovery.ts";
import { contentDigest } from "../cloud-upload/digest.ts";
import { MAX_CLOUD_UPLOAD_FILE_BYTES, wirePath } from "../cloud-upload/policy.ts";
import {
  fileObservationVersion,
  identifyRoot,
  identifyRootAsync,
  probeEntryIdentity,
  withinIoBudget,
  type RootIdentity,
} from "../cloud-upload/root-identity.ts";
import { isDevelopmentRuntime } from "../development-runtime.ts";
import { filesystemPath } from "../filesystem-path.ts";
import type {
  PublishDiffCountsWire,
  PublishExecuteResponseWire,
  PublishListResponseWire,
  PublishPreviewWire,
  PublishProgressWire,
  PublishQuotaDimension,
  PublishStatusWire,
  PublishUsageWire,
} from "../../shared/protocols/http/publish.ts";
import {
  PublishStore,
  type PublishTargetRecord,
  type PublishedManifestEntry,
} from "./store.ts";
import {
  HostedPublishTransport,
  PublishError,
  type HostedPublishUsage,
  type PublishTransport,
} from "./transport.ts";

/** Development transports never fall through to a real publication. */
export function publishMode(env: NodeJS.ProcessEnv = process.env): "disabled" | "hosted" | "mock" | "fixture" {
  if (env.STASHBASE_PUBLISH_BETA !== undefined && env.STASHBASE_PUBLISH_BETA !== "1") return "disabled";
  const fixture = env.STASHBASE_PUBLISH_DEV_FIXTURE !== undefined;
  const mock = env.STASHBASE_PUBLISH_MOCK;
  if (mock !== undefined && mock !== "0" && mock !== "1") return "disabled";
  if (!fixture && mock !== "1") return "hosted";
  if (env.STASHBASE_PACKAGED === "1" || !isDevelopmentRuntime(env)) return "disabled";
  if (fixture) return env.STASHBASE_PUBLISH_DEV_FIXTURE?.trim() ? "fixture" : "disabled";
  return "mock";
}

export function localPublishPreviewEnabled(
  mode: ReturnType<typeof publishMode>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return mode === "hosted" && env.STASHBASE_PACKAGED !== "1" &&
    isDevelopmentRuntime(env) && env.STASHBASE_PUBLISH_LOCAL_PREVIEW === "1";
}

const PREVIEW_TTL_MS = 10 * 60_000;
const MAX_CACHED_PREVIEWS = 8;
const MAX_PREVIEW_SKIPS = 200;
const UPLOAD_NEGOTIATE_BATCH = 200;
const UPLOAD_CONCURRENCY = 4;

interface ScannedPublishFile {
  path: string;
  nativePath: string;
  version: string;
  sha256: string;
  size: number;
  mtimeMs: number;
}

interface ReviewedPreview {
  previewId: string;
  account: string;
  epoch: string;
  identity: RootIdentity;
  defaultTitle: string;
  files: ScannedPublishFile[];
  existingTarget?: PublishTargetRecord | undefined;
  expectedReleaseId: string | null;
  createdPublicationId?: string | undefined;
  createOperationId: string;
  releaseOperationId: string;
  submitted?: boolean;
  exceeded: PublishQuotaDimension[];
  createdAt: number;
}

interface ActivePublishJob {
  jobId: string;
  account: string;
  epoch: string;
  controller: AbortController;
  progress: PublishProgressWire;
}

export interface ProjectPublishServiceOptions {
  enabled: boolean;
  directory: string;
  configuredRoots: () => string[];
  transport?: PublishTransport;
  localPreviewOrigin?: string;
  session?: () => { userId: string; email?: string } | undefined;
  accountEpoch?: () => string;
}

interface LocalPublishedSnapshot {
  title: string;
  slug: string;
  updatedAt: string;
  files: Array<{ path: string; size: number; sha256: string }>;
  readFile(file: { path: string; sha256: string; size: number }): Buffer | null;
}

function projectUsage(
  usage: HostedPublishUsage,
  newPublication: boolean,
  fileDelta: number,
  bytesDelta: bigint,
): { projected: PublishUsageWire; exceeded: PublishQuotaDimension[] } {
  const nextBytes = BigInt(usage.usedBytes) + bytesDelta;
  const nextPublications =
    usage.publicationCount !== undefined
      ? usage.publicationCount + (newPublication ? 1 : 0)
      : undefined;
  const nextFiles =
    usage.fileCount !== undefined ? Math.max(0, usage.fileCount + fileDelta) : undefined;
  const projected: PublishUsageWire = {
    usedBytes: nextBytes.toString(),
    limitBytes: usage.limitBytes,
    ...(nextPublications !== undefined ? { publicationCount: nextPublications } : {}),
    ...(usage.publicationLimit !== undefined ? { publicationLimit: usage.publicationLimit } : {}),
    ...(nextFiles !== undefined ? { fileCount: nextFiles } : {}),
    ...(usage.fileLimit !== undefined ? { fileLimit: usage.fileLimit } : {}),
  };
  const exceeded: PublishQuotaDimension[] = [];
  if (
    newPublication &&
    nextPublications !== undefined &&
    usage.publicationLimit !== undefined &&
    nextPublications > usage.publicationLimit
  )
    exceeded.push("publications");
  if (fileDelta > 0 && nextFiles !== undefined && usage.fileLimit !== undefined && nextFiles > usage.fileLimit)
    exceeded.push("files");
  if (bytesDelta > 0n && nextBytes > BigInt(usage.limitBytes)) exceeded.push("bytes");
  return { projected, exceeded };
}

function computeDiff(
  current: ReadonlyArray<{ path: string; sha256: string }>,
  previous: ReadonlyArray<{ path: string; sha256: string }>,
): PublishDiffCountsWire {
  const prevMap = new Map(previous.map((item) => [item.path, item.sha256]));
  let added = 0;
  let modified = 0;
  let unchanged = 0;
  for (const item of current) {
    const old = prevMap.get(item.path);
    if (old === undefined) added += 1;
    else if (old !== item.sha256) modified += 1;
    else unchanged += 1;
    prevMap.delete(item.path);
  }
  return { added, modified, removed: prevMap.size, unchanged };
}

async function resolveNestedRoots(
  identity: RootIdentity,
  configuredRoots: readonly string[],
): Promise<string[]> {
  const nested: string[] = [];
  for (const candidate of configuredRoots) {
    const absolute = filesystemPath.absolute(candidate);
    if (absolute === identity.root) continue;
    try {
      const canonical = await filesystemPath.identityAsync(await fs.promises.realpath(absolute));
      if (
        canonical !== identity.canonical &&
        canonical.startsWith(identity.canonical.endsWith("/") ? identity.canonical : `${identity.canonical}/`)
      ) {
        nested.push(canonical);
      }
    } catch {
      /* Unavailable sibling/nested root cannot be resolved; ignore. */
    }
  }
  return nested;
}

function makeNestedFilter(root: string, nestedRoots: readonly string[]): (relative: string) => boolean {
  if (!nestedRoots.length) return () => true;
  return (relative: string) => {
    const absolute = filesystemPath.join(root, relative);
    return !nestedRoots.some((nested) => filesystemPath.contains(nested, absolute));
  };
}

function isPlaceholderPublishUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).hostname === "publish.invalid";
  } catch {
    return false;
  }
}

export class ProjectPublishService {
  private readonly store: PublishStore;
  private readonly transport: PublishTransport;
  private readonly previews = new Map<string, ReviewedPreview>();
  private readonly activeJobs = new Map<string, ActivePublishJob>();

  constructor(private readonly options: ProjectPublishServiceOptions) {
    this.store = new PublishStore(options.directory);
    this.transport = options.transport ?? new HostedPublishTransport();
  }

  private currentSession() {
    return this.options.session ? this.options.session() : getHostedAccountSession();
  }

  private currentEpoch(): string {
    return this.options.accountEpoch ? this.options.accountEpoch() : syncAccountEpoch();
  }

  private syncLocalTargetMetadata(
    local: PublishTargetRecord,
    remote: { url: string; slug: string; title: string },
  ): PublishTargetRecord {
    if (
      local.url === remote.url &&
      local.slug === remote.slug &&
      local.title === remote.title
    ) {
      return local;
    }
    const updated: PublishTargetRecord = {
      ...local,
      url: remote.url,
      slug: remote.slug,
      title: remote.title,
    };
    this.store.upsert(updated);
    return updated;
  }

  getLocalPreviewBySlug(slug: string): LocalPublishedSnapshot | null {
    if (!this.options.localPreviewOrigin) return null;
    const record = this.store.findBySlug(slug);
    if (!record || record.account !== this.currentSession()?.userId) return null;
    let identity: RootIdentity;
    try {
      identity = identifyRoot(record.root);
    } catch {
      return null;
    }
    if (identity.canonical !== record.canonical || identity.physical !== record.physical) return null;
    return {
      title: record.title,
      slug: record.slug,
      updatedAt: record.publishedAt,
      files: record.manifest.map((entry) => ({
        path: entry.path,
        size: entry.size,
        sha256: entry.sha256,
      })),
      readFile: (file) => {
        const candidate = filesystemPath.join(record.root, file.path);
        if (!filesystemPath.contains(record.root, candidate)) return null;
        try {
          const stat = fs.lstatSync(candidate);
          if (!stat.isFile() || stat.size !== file.size || stat.size > MAX_CLOUD_UPLOAD_FILE_BYTES ||
              !probeEntryIdentity(identity, file.path).identity) return null;
          // Synced or edited local bytes may no longer match the published snapshot.
          const bytes = fs.readFileSync(candidate);
          return contentDigest(bytes) === file.sha256 ? bytes : null;
        } catch {
          return null;
        }
      },
    };
  }

  private requireAccount(): { userId: string; email: string; epoch: string } {
    if (!this.options.enabled) throw new PublishError("publish-disabled");
    const session = this.currentSession();
    if (!session?.userId) throw new PublishError("auth");
    return {
      userId: session.userId,
      email: session.email ?? session.userId,
      epoch: this.currentEpoch(),
    };
  }

  private prunePreviews(): void {
    const now = Date.now();
    for (const [key, preview] of this.previews) {
      if (now - preview.createdAt > PREVIEW_TTL_MS) this.previews.delete(key);
    }
    while (this.previews.size > MAX_CACHED_PREVIEWS) {
      const oldest = this.previews.keys().next().value;
      if (oldest) this.previews.delete(oldest);
      else break;
    }
  }

  accountChanged(): void {
    for (const job of this.activeJobs.values()) job.controller.abort();
    this.activeJobs.clear();
    this.previews.clear();
  }

  close(): void {
    this.accountChanged();
  }

  private targetScope(userId: string | undefined, epoch: string, canonical: string, target?: PublishTargetRecord) {
    const key = target ? `${target.publicationId}:${target.releaseId}` : "none";
    return [userId ?? "signed-out", epoch, canonical, key].join("|");
  }

  async scope(root: string): Promise<string | undefined> {
    if (!this.options.enabled) return undefined;
    const session = this.currentSession();
    const absolute = filesystemPath.absolute(root);
    let canonical = absolute;
    const epoch = this.currentEpoch();
    let target: PublishTargetRecord | undefined;
    try {
      const identity = await withinIoBudget(identifyRootAsync(absolute));
      canonical = identity.canonical;
      if (session?.userId) {
        target = this.store.findByRoot(session.userId, identity);
      }
    } catch {
      /* Fall back to absolute path in scope token when directory probe fails. */
    }
    if (this.currentEpoch() !== epoch || this.currentSession()?.userId !== session?.userId)
      throw new PublishError("scope-changed");
    return this.targetScope(session?.userId, epoch, canonical, target);
  }

  private async detectChanges(
    identity: RootIdentity,
    manifest: readonly PublishedManifestEntry[],
  ): Promise<{ hasChanges: boolean; counts: PublishDiffCountsWire }> {
    const nestedRoots = await resolveNestedRoots(identity, this.options.configuredRoots());
    const permitted = makeNestedFilter(identity.canonical, nestedRoots);
    const prevMap = new Map(manifest.map((entry) => [entry.path, entry]));
    const seen = new Set<string>();
    let added = 0;
    let modified = 0;
    let unchanged = 0;

    for await (const entry of discoverFiles(identity, { profile: "publish", permitted })) {
      if (entry.kind !== "file") continue;
      const key = wirePath(entry.relative, "publish");
      if (seen.has(key)) continue;
      seen.add(key);

      const previous = prevMap.get(key);
      const absolute = filesystemPath.join(identity.root, entry.relative);
      let stat: fs.BigIntStats;
      try {
        stat = await fs.promises.lstat(absolute, { bigint: true });
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_CLOUD_UPLOAD_FILE_BYTES))
        continue;
      if (isUnmaterializedPlaceholderStat(stat)) continue;

      if (!previous) {
        added += 1;
        continue;
      }
      prevMap.delete(key);
      if (Number(stat.size) !== previous.size) {
        modified += 1;
        continue;
      }
      // Only a version captured with the original bytes can skip a digest check.
      if (previous.version === fileObservationVersion(stat)) {
        unchanged += 1;
        continue;
      }
      try {
        const stable = await readStableFile(identity, entry.relative, MAX_CLOUD_UPLOAD_FILE_BYTES);
        if (stable && stable.digest === previous.sha256) unchanged += 1;
        else modified += 1;
      } catch {
        modified += 1;
      }
    }

    const removed = prevMap.size;
    return {
      hasChanges: added > 0 || modified > 0 || removed > 0,
      counts: { added, modified, removed, unchanged },
    };
  }

  async status(
    root: string,
    options: { checkChanges?: boolean } = {},
  ): Promise<PublishStatusWire> {
    if (!this.options.enabled) return { available: false };
    const session = this.currentSession();
    const absolute = filesystemPath.absolute(root);
    const currentScope = await this.scope(absolute);
    if (!session?.userId) {
      return {
        available: true,
        scope: currentScope,
        root: absolute,
        target: null,
        activeJob: null,
      };
    }

    let identity: RootIdentity;
    try {
      identity = await withinIoBudget(identifyRootAsync(absolute));
    } catch {
      return {
        available: true,
        scope: currentScope,
        account: session.email ?? session.userId,
        root: absolute,
        target: null,
        activeJob: null,
      };
    }

    let target = this.store.findByRoot(session.userId, identity);
    const job = this.activeJobs.get(identity.canonical);
    const activeJob =
      job && job.account === session.userId && job.epoch === this.currentEpoch()
        ? { jobId: job.jobId, progress: { ...job.progress } }
        : null;

    // Refresh legacy unopenable publish.invalid placeholder URLs from GET /v1/publications.
    if (target && isPlaceholderPublishUrl(target.url)) {
      try {
        const remote = await this.transport.listPublications(
          session.userId,
          AbortSignal.timeout(10_000),
        );
        const match = remote.publications.find((pub) => pub.id === target!.publicationId);
        const current = this.store.findByRoot(session.userId, identity);
        if (match && current?.releaseId === target.releaseId && session.userId === this.currentSession()?.userId) {
          target = this.syncLocalTargetMetadata(current, match);
        } else {
          target = current;
        }
      } catch {
        /* Best-effort refresh: keep local target when offline or API is unreachable. */
      }
    }

    let targetView: PublishStatusWire["target"] = null;
    if (target) {
      let hasUnpublishedChanges = false;
      let changedCounts: PublishDiffCountsWire | undefined;
      if (options.checkChanges) {
        const diff = await this.detectChanges(identity, target.manifest);
        hasUnpublishedChanges = diff.hasChanges;
        changedCounts = diff.counts;
      }
      targetView = {
        publicationId: target.publicationId,
        slug: target.slug,
        url: target.url,
        title: target.title,
        releaseId: target.releaseId,
        releaseNumber: target.releaseNumber,
        fileCount: target.fileCount,
        storageBytes: target.storageBytes,
        publishedAt: target.publishedAt,
        hasUnpublishedChanges,
        ...(changedCounts ? { changedCounts } : {}),
      };
    }

    return {
      available: true,
      scope: currentScope,
      account: session.email ?? session.userId,
      root: absolute,
      target: targetView,
      activeJob,
    };
  }

  async preview(root: string): Promise<PublishPreviewWire> {
    const { userId, email, epoch } = this.requireAccount();
    const absolute = filesystemPath.absolute(root);
    const identity = await withinIoBudget(identifyRootAsync(absolute));
    if (this.activeJobs.has(identity.canonical)) throw new PublishError("publish-in-progress");

    const localTarget = this.store.findByRoot(userId, identity);
    const signal = AbortSignal.timeout(30_000);
    const remote = await this.transport.listPublications(userId, signal);
    if (this.currentEpoch() !== epoch || this.currentSession()?.userId !== userId)
      throw new PublishError("auth");

    if (this.store.findByRoot(userId, identity)?.releaseId !== localTarget?.releaseId ||
        this.activeJobs.has(identity.canonical))
      throw new PublishError("scope-changed");
    const remoteExisting = localTarget
      ? remote.publications.find((pub) => pub.id === localTarget.publicationId)
      : undefined;
    const existingTarget =
      localTarget && remoteExisting
        ? this.syncLocalTargetMetadata(localTarget, remoteExisting)
        : undefined;
    // A withdrawn link becomes a new, explicitly reviewed publication. Keep
    // the local scope stable until the replacement commit succeeds.

    const nestedRoots = await resolveNestedRoots(identity, this.options.configuredRoots());
    const permitted = makeNestedFilter(identity.canonical, nestedRoots);
    const files: ScannedPublishFile[] = [];
    const seenPaths = new Set<string>();
    const skips: Array<{ path: string; reason: string }> = [];
    let skippedCount = 0;

    const recordSkip = (skipPath: string, reason: string) => {
      skippedCount += 1;
      if (skips.length < MAX_PREVIEW_SKIPS) skips.push({ path: skipPath, reason });
    };

    for await (const entry of discoverFiles(identity, { profile: "publish", permitted })) {
      if (entry.kind === "skipped") {
        recordSkip(entry.relative, entry.reason ?? "excluded");
        continue;
      }
      if (entry.kind === "unavailable") {
        if (entry.relative) recordSkip(entry.relative, "unavailable");
        continue;
      }
      if (entry.kind !== "file") continue;

      const normalized = wirePath(entry.relative, "publish");
      if (seenPaths.has(normalized)) {
        recordSkip(entry.relative, "duplicate-path");
        continue;
      }
      try {
        const stable = await readStableFile(identity, entry.relative, MAX_CLOUD_UPLOAD_FILE_BYTES);
        if (!stable) continue;
        const stat = await fs.promises.lstat(
          filesystemPath.join(identity.root, entry.relative),
          { bigint: true },
        );
        seenPaths.add(normalized);
        files.push({
          path: normalized,
          nativePath: entry.relative,
          version: stable.version,
          sha256: stable.digest,
          size: stable.bytes.byteLength,
          mtimeMs: Math.floor(Number(stat.mtimeNs / 1_000_000n)),
        });
      } catch (error) {
        if (error instanceof CloudFileUnavailableError) {
          recordSkip(entry.relative, error.reason);
        } else {
          recordSkip(entry.relative, "unavailable");
        }
      }
    }

    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    const previousManifest = existingTarget?.manifest ?? [];
    const diff = computeDiff(files, previousManifest);

    // Estimate new/changed blobs that will need uploading (deduplicated by sha256).
    const existingDigests = new Set(previousManifest.map((item) => item.sha256));
    const uploadBlobs = new Map<string, number>();
    for (const file of files) {
      if (!existingDigests.has(file.sha256) && !uploadBlobs.has(file.sha256)) {
        uploadBlobs.set(file.sha256, file.size);
      }
    }
    const uploadFileCount = uploadBlobs.size;
    let uploadBytes = 0;
    for (const bytes of uploadBlobs.values()) uploadBytes += bytes;

    // Account usage includes Sync. Replace only the current remote snapshot, even
    // after another device published or a plan downgrade put the account over limit.
    const prevBytes = BigInt(remoteExisting?.storageBytes ?? 0);
    const prevFiles = remoteExisting?.fileCount ?? 0;
    const { projected, exceeded } = projectUsage(
      remote.usage,
      !existingTarget,
      files.length - prevFiles,
      BigInt(totalBytes) - prevBytes,
    );

    if (this.currentEpoch() !== epoch || this.currentSession()?.userId !== userId)
      throw new PublishError("auth");
    const previewId = randomUUID();
    const defaultTitle = path.basename(identity.root) || "Project";
    this.prunePreviews();
    this.previews.set(previewId, {
      previewId,
      account: userId,
      epoch,
      identity,
      defaultTitle,
      files,
      existingTarget,
      expectedReleaseId: remoteExisting?.activeReleaseId ?? null,
      createOperationId: randomUUID(),
      releaseOperationId: randomUUID(),
      exceeded,
      createdAt: Date.now(),
    });

    return {
      previewId,
      account: email,
      root: absolute,
      defaultTitle,
      ...(remoteExisting
        ? {
            existingPublication: {
              id: remoteExisting.id,
              slug: remoteExisting.slug,
              url: remoteExisting.url,
              title: remoteExisting.title,
              releaseNumber: remoteExisting.activeReleaseNumber,
            },
          }
        : {}),
      fileCount: files.length,
      totalBytes,
      uploadFileCount,
      uploadBytes,
      skippedCount,
      skips,
      diff,
      ...(remoteExisting && remoteExisting.activeReleaseId !== localTarget?.releaseId
        ? { remoteChanged: true }
        : {}),
      usage: remote.usage,
      projectedUsage: projected,
      ...(exceeded.length ? { exceeded } : {}),
    };
  }

  async publish(
    root: string,
    previewId: string,
    title?: string,
  ): Promise<PublishExecuteResponseWire> {
    const { userId, epoch } = this.requireAccount();
    const absolute = filesystemPath.absolute(root);
    const identity = await withinIoBudget(identifyRootAsync(absolute));

    this.prunePreviews();
    const reviewed = this.previews.get(previewId);
    if (
      !reviewed ||
      reviewed.account !== userId ||
      reviewed.epoch !== epoch ||
      reviewed.identity.canonical !== identity.canonical ||
      reviewed.identity.physical !== identity.physical
    )
      throw new PublishError("preview-expired");

    if (reviewed.files.length === 0) throw new PublishError("empty-project");
    if (reviewed.exceeded.length > 0) {
      throw new PublishError("publish_quota_exceeded", reviewed.exceeded);
    }
    if (this.activeJobs.has(identity.canonical)) throw new PublishError("publish-in-progress");

    const cleanTitle = (title ?? reviewed.defaultTitle).trim() || reviewed.defaultTitle;

    const controller = new AbortController();
    const job: ActivePublishJob = {
      jobId: randomUUID(),
      account: userId,
      epoch,
      controller,
      progress: {
        phase: "preparing",
        filesUploaded: 0,
        totalUploads: 0,
        bytesUploaded: 0,
        totalUploadBytes: 0,
      },
    };
    this.activeJobs.set(identity.canonical, job);

    try {
      const signal = controller.signal;
      let publicationId = reviewed.existingTarget?.publicationId ?? reviewed.createdPublicationId;
      if (!publicationId) {
        const created = await this.transport.createPublication(
          userId,
          cleanTitle,
          reviewed.createOperationId,
          signal,
        );
        publicationId = created.id;
        reviewed.createdPublicationId = created.id;
      }
      signal.throwIfAborted();

      // Deduplicate blobs by content digest before negotiating uploads.
      const blobToFile = new Map<string, ScannedPublishFile>();
      for (const file of reviewed.files) {
        if (!blobToFile.has(file.sha256)) blobToFile.set(file.sha256, file);
      }
      const uniqueBlobs = [...blobToFile.values()].map((file) => ({
        sha256: file.sha256,
        size: file.size,
      }));

      const negotiateAndUploadMissing = async () => {
        const toUpload: Array<{
          sha256: string;
          put: Extract<
            Awaited<ReturnType<PublishTransport["negotiateUploads"]>>[number],
            { reused: false }
          >["put"];
        }> = [];
        for (let i = 0; i < uniqueBlobs.length; i += UPLOAD_NEGOTIATE_BATCH) {
          const batch = uniqueBlobs.slice(i, i + UPLOAD_NEGOTIATE_BATCH);
          const negotiated = await this.transport.negotiateUploads(
            userId,
            publicationId!,
            batch,
            signal,
          );
          for (const item of negotiated) {
            if (!item.reused) toUpload.push({ sha256: item.sha256, put: item.put });
          }
        }

        job.progress = {
          phase: "uploading",
          filesUploaded: 0,
          totalUploads: toUpload.length,
          bytesUploaded: 0,
          totalUploadBytes: toUpload.reduce(
            (sum, item) => sum + (blobToFile.get(item.sha256)?.size ?? 0),
            0,
          ),
        };

        // Upload missing blobs with bounded concurrency; verify local bytes match reviewed digest.
        let cursor = 0;
        const uploadOne = async () => {
          while (cursor < toUpload.length) {
            const item = toUpload[cursor++]!;
            signal.throwIfAborted();
            const sourceFile = blobToFile.get(item.sha256);
            if (!sourceFile) throw new PublishError("invalid-upload");
            const stable = await readStableFile(
              identity,
              sourceFile.nativePath,
              MAX_CLOUD_UPLOAD_FILE_BYTES,
            );
            if (!stable || stable.digest !== sourceFile.sha256) {
              throw new PublishError("source-changed");
            }

            let put = item.put;
            let uploaded = false;
            for (let attempt = 0; attempt < 2; attempt++) {
              const outcome = await this.transport.uploadBlob(
                userId,
                put,
                sourceFile.sha256,
                stable.bytes,
                signal,
              );
              if (outcome === "uploaded") {
                uploaded = true;
                break;
              }
              const refreshed = await this.transport.negotiateUploads(
                userId,
                publicationId!,
                [{ sha256: sourceFile.sha256, size: sourceFile.size }],
                signal,
              );
              const first = refreshed[0];
              if (!first) throw new PublishError("invalid-upload");
              if (first.reused) {
                uploaded = true;
                break;
              }
              put = first.put;
            }
            if (!uploaded) throw new PublishError("link-expired");

            job.progress = {
              ...job.progress,
              filesUploaded: job.progress.filesUploaded + 1,
              bytesUploaded: job.progress.bytesUploaded + sourceFile.size,
            };
          }
        };

        const workers = Array.from(
          { length: Math.min(UPLOAD_CONCURRENCY, Math.max(1, toUpload.length)) },
          () => uploadOne(),
        );
        await Promise.all(workers);

        // A digest can be reused from private Sync or another reviewed path. Recheck
        // every source immediately before each commit, including the missing-blob retry.
        for (const file of reviewed.files) {
          signal.throwIfAborted();
          if (!(await matchesReviewedFile(identity, file.nativePath, file.version)))
            throw new PublishError("source-changed");
        }
        const roots = this.options.configuredRoots();
        const permitted = makeNestedFilter(identity.canonical, await resolveNestedRoots(identity, roots));
        const currentRoots = this.options.configuredRoots();
        if (!currentRoots.some((root) => filesystemPath.absolute(root) === identity.root) ||
            reviewed.files.some((file) => !permitted(file.nativePath)) ||
            currentRoots.some((root) => !roots.includes(root)))
          throw new PublishError("source-changed");
        if (this.currentEpoch() !== epoch || this.currentSession()?.userId !== userId)
          throw new PublishError("auth");
      };

      const commitPayload = {
        operationId: reviewed.releaseOperationId,
        title: cleanTitle,
        expectedReleaseId: reviewed.expectedReleaseId,
        files: reviewed.files.map((file) => ({
          path: file.path,
          sha256: file.sha256,
          size: file.size,
        })),
      };

      // If a previous commit lost its reply and the remote release advanced,
      // expectedReleaseId prevents another write. Replay only the same receipt.
      const currentRelease = async () =>
        (await this.transport.listPublications(userId, signal)).publications
          .find((p) => p.id === publicationId)?.activeReleaseId ?? null;
      const retry = reviewed.submitted;
      const current = retry ? await currentRelease() : reviewed.expectedReleaseId;
      if (reviewed.expectedReleaseId && !current) {
        this.previews.delete(previewId);
        throw new PublishError("publish_precondition_failed", undefined, undefined, 412);
      }
      const replay = current !== reviewed.expectedReleaseId;
      if (!replay) await negotiateAndUploadMissing();
      signal.throwIfAborted();
      job.progress = { ...job.progress, phase: "committing" };
      reviewed.submitted = true;

      let result;
      try {
        result = await this.transport.commitRelease(userId, publicationId, commitPayload, signal);
      } catch (commitError) {
        if (commitError instanceof PublishError && commitError.code === "publish_blob_missing") {
          await negotiateAndUploadMissing();
          signal.throwIfAborted();
          job.progress = { ...job.progress, phase: "committing" };
          result = await this.transport.commitRelease(userId, publicationId, commitPayload, signal);
        } else {
          if (
            commitError instanceof PublishError &&
            (commitError.code === "publish_precondition_failed" ||
              commitError.code === "idempotency_conflict")
          ) {
            this.previews.delete(previewId);
          }
          throw commitError;
        }
      }

      // A valid receipt can outlive the release it describes.
      if (retry && (await currentRelease()) !== result.release.id) {
        this.previews.delete(previewId);
        throw new PublishError("publish_precondition_failed", undefined, undefined, 412);
      }
      if (this.currentEpoch() !== epoch || this.currentSession()?.userId !== userId)
        throw new PublishError("auth");

      const record: PublishTargetRecord = {
        account: userId,
        root: identity.root,
        canonical: identity.canonical,
        physical: identity.physical,
        publicationId: result.publication.id,
        slug: result.publication.slug,
        url: result.publication.url,
        title: result.publication.title,
        releaseId: result.release.id,
        releaseNumber: result.release.number,
        fileCount: result.release.fileCount,
        storageBytes: Number(result.release.storageBytes),
        publishedAt: result.release.publishedAt,
        manifest: reviewed.files.map((file) => ({
          path: file.path,
          sha256: file.sha256,
          size: file.size,
          mtimeMs: file.mtimeMs,
          version: file.version,
        })),
      };
      this.store.upsert(record);
      this.previews.delete(previewId);
      return result;
    } catch (failure) {
      if (controller.signal.aborted) throw new PublishError("cancelled");
      throw failure;
    } finally {
      if (this.activeJobs.get(identity.canonical) === job) {
        this.activeJobs.delete(identity.canonical);
      }
    }
  }

  async cancel(root: string): Promise<{ cancelled: boolean }> {
    const { userId } = this.requireAccount();
    const absolute = filesystemPath.absolute(root);
    const identity = await withinIoBudget(identifyRootAsync(absolute));
    const job = this.activeJobs.get(identity.canonical);
    if (!job || job.account !== userId) return { cancelled: false };
    job.controller.abort();
    return { cancelled: true };
  }

  async unpublishProject(root: string, expectedScope: string | undefined): Promise<void> {
    const { userId, epoch } = this.requireAccount();
    const absolute = filesystemPath.absolute(root);
    const identity = await withinIoBudget(identifyRootAsync(absolute));
    if (this.activeJobs.has(identity.canonical)) throw new PublishError("publish-in-progress");
    const target = this.store.findByRoot(userId, identity);
    if (!target) throw new PublishError("not-published");
    if (this.currentEpoch() !== epoch || this.currentSession()?.userId !== userId ||
        this.targetScope(userId, epoch, identity.canonical, target) !== expectedScope)
      throw new PublishError("scope-changed");
    try {
      await this.transport.unpublish(
        userId,
        target.publicationId,
        target.releaseId,
        AbortSignal.timeout(30_000),
      );
    } catch (error) {
      if (!(error instanceof PublishError && error.code === "publish_not_found")) {
        throw error;
      }
    }
    if (this.currentEpoch() !== epoch || this.currentSession()?.userId !== userId)
      throw new PublishError("scope-changed");
    if (this.store.findByPublication(userId, target.publicationId)?.releaseId === target.releaseId)
      this.store.removeByPublication(userId, target.publicationId);
  }

  async unpublishById(publicationId: string, expectedReleaseId?: string): Promise<void> {
    const { userId, epoch } = this.requireAccount();
    const existing = this.store.findByPublication(userId, publicationId);
    if (existing && this.activeJobs.has(existing.canonical)) {
      throw new PublishError("publish-in-progress");
    }
    await this.transport.unpublish(
      userId,
      publicationId,
      expectedReleaseId,
      AbortSignal.timeout(30_000),
    );
    if (this.currentEpoch() !== epoch || this.currentSession()?.userId !== userId)
      throw new PublishError("scope-changed");
    if (existing && this.store.findByPublication(userId, publicationId)?.releaseId === existing.releaseId)
      this.store.removeByPublication(userId, publicationId);
  }

  async listPublications(): Promise<PublishListResponseWire> {
    const { userId, epoch } = this.requireAccount();
    const remote = await this.transport.listPublications(userId, AbortSignal.timeout(30_000));
    if (this.currentEpoch() !== epoch || this.currentSession()?.userId !== userId)
      throw new PublishError("scope-changed");
    // An offline or replaced folder must not hide the remote Unpublish action.
    const registered = new Set(this.options.configuredRoots().map((root) => filesystemPath.absolute(root)));
    const byPubId = new Map(this.store.listForAccount(userId).map((row) => [row.publicationId, row]));
    const roots = new Set(remote.publications.map((pub) => byPubId.get(pub.id)?.root));
    const identities = new Map<string, RootIdentity>();
    await Promise.all([...roots].map(async (root) => {
      if (!root || !registered.has(root)) return;
      const identity = await withinIoBudget(identifyRootAsync(root)).catch(() => null);
      if (identity) identities.set(root, identity);
    }));
    if (this.currentEpoch() !== epoch || this.currentSession()?.userId !== userId)
      throw new PublishError("scope-changed");
    return {
      publications: remote.publications.map((pub) => {
        const local = byPubId.get(pub.id);
        const identity = local && identities.get(local.root);
        if (!local || !identity || this.store.findByRoot(userId, identity)?.releaseId !== local.releaseId) return pub;
        if (local.releaseId === pub.activeReleaseId) this.syncLocalTargetMetadata(local, pub);
        return { ...pub, boundRoot: local.root };
      }),
      usage: remote.usage,
    };
  }
}
