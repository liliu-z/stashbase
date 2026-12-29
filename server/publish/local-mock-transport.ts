/** Local disk-backed mock PublishTransport for end-to-end development (STASHBASE_PUBLISH_MOCK=1). */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { contentDigest } from "../cloud-upload/digest.ts";
import type { PresignedBlobPut } from "../cloud-upload/hosted-client.ts";
import {
  PublishError,
  type CommitReleaseRequest,
  type HostedPublication,
  type HostedPublishUsage,
  type HostedRelease,
  type PublishTransport,
} from "./transport.ts";

interface MockPublicationRecord {
  id: string;
  account: string;
  slug: string;
  url: string;
  title: string;
  activeReleaseId: string | null;
  activeReleaseNumber: number;
  files: Array<{ path: string; sha256: string; size: number }>;
  publishedAt: string;
  updatedAt: string;
}

interface MockStateFile {
  version: 1;
  publications: MockPublicationRecord[];
  createOps: Record<string, string>;
  releaseOps: Record<string, { publication: HostedPublication; release: HostedRelease }>;
}

const DEFAULT_LIMIT_BYTES = 500 * 1024 * 1024;
const DEFAULT_PUBLICATION_LIMIT = 20;
const DEFAULT_FILE_LIMIT = 5000;

function slugify(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `${base || "project"}-${randomUUID().slice(0, 6)}`;
}

export class LocalMockPublishTransport implements PublishTransport {
  private readonly statePath: string;
  private readonly blobsDir: string;
  private state: MockStateFile | null = null;

  constructor(
    private readonly directory: string,
    private readonly previewOrigin: string,
  ) {
    this.statePath = path.join(directory, "state.json");
    this.blobsDir = path.join(directory, "blobs");
  }

  private load(): MockStateFile {
    if (this.state) return this.state;
    if (!fs.existsSync(this.statePath)) {
      this.state = { version: 1, publications: [], createOps: {}, releaseOps: {} };
      return this.state;
    }
    const raw = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as MockStateFile;
    this.state = {
      version: 1,
      publications: Array.isArray(raw.publications) ? raw.publications : [],
      createOps: raw.createOps ?? {},
      releaseOps: raw.releaseOps ?? {},
    };
    return this.state;
  }

  private save(next: MockStateFile): void {
    fs.mkdirSync(this.directory, { recursive: true });
    const temp = path.join(this.directory, `.state-${randomUUID().slice(0, 8)}.tmp`);
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, this.statePath);
    this.state = next;
  }

  private blobPath(sha256: string): string {
    return path.join(this.blobsDir, sha256);
  }

  private toHosted(pub: MockPublicationRecord): HostedPublication {
    const bytes = pub.files.reduce((sum, file) => sum + file.size, 0);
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

  private usageFor(account: string): HostedPublishUsage {
    const live = this.load().publications.filter(
      (pub) => pub.account === account && pub.activeReleaseId !== null,
    );
    let usedBytes = 0;
    let fileCount = 0;
    for (const pub of live) {
      fileCount += pub.files.length;
      for (const file of pub.files) usedBytes += file.size;
    }
    return {
      usedBytes: String(usedBytes),
      limitBytes: String(DEFAULT_LIMIT_BYTES),
      publicationCount: live.length,
      publicationLimit: DEFAULT_PUBLICATION_LIMIT,
      fileCount,
      fileLimit: DEFAULT_FILE_LIMIT,
    };
  }

  private gcUnreferencedBlobs(): void {
    if (!fs.existsSync(this.blobsDir)) return;
    const referenced = new Set<string>();
    for (const pub of this.load().publications) {
      for (const file of pub.files) referenced.add(file.sha256);
    }
    for (const name of fs.readdirSync(this.blobsDir)) {
      if (!referenced.has(name)) {
        fs.rmSync(path.join(this.blobsDir, name), { force: true });
      }
    }
  }

  async listPublications(account: string) {
    const live = this.load()
      .publications.filter((pub) => pub.account === account && pub.activeReleaseId !== null)
      .map((pub) => this.toHosted(pub));
    return { publications: live, usage: this.usageFor(account) };
  }

  async createPublication(account: string, title: string, operationId: string) {
    const state = this.load();
    const opKey = `${account}:${operationId}`;
    const existingId = state.createOps[opKey];
    if (existingId) {
      const found = state.publications.find(
        (pub) => pub.id === existingId && pub.account === account,
      );
      if (found) return { id: found.id, slug: found.slug, url: found.url, title: found.title };
    }
    const id = randomUUID();
    const slug = slugify(title);
    const now = new Date().toISOString();
    const record: MockPublicationRecord = {
      id,
      account,
      slug,
      url: `${this.previewOrigin}/api/publish/mock/${slug}/`,
      title,
      activeReleaseId: null,
      activeReleaseNumber: 0,
      files: [],
      publishedAt: now,
      updatedAt: now,
    };
    state.publications.push(record);
    state.createOps[opKey] = id;
    this.save(state);
    return { id, slug, url: record.url, title };
  }

  async negotiateUploads(
    account: string,
    publicationId: string,
    blobs: Array<{ sha256: string; size: number }>,
  ) {
    const pub = this.load().publications.find(
      (item) => item.id === publicationId && item.account === account,
    );
    if (!pub) throw new PublishError("not-found");
    return blobs.map((blob) =>
      fs.existsSync(this.blobPath(blob.sha256))
        ? ({ sha256: blob.sha256, reused: true } as const)
        : ({
            sha256: blob.sha256,
            reused: false,
            put: {
              url: `${this.previewOrigin}/api/publish/mock-blob/${blob.sha256}`,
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
    signal.throwIfAborted();
    if (contentDigest(bytes) !== digest) throw new PublishError("invalid-upload");
    fs.mkdirSync(this.blobsDir, { recursive: true });
    const target = this.blobPath(digest);
    if (!fs.existsSync(target)) {
      const temp = path.join(this.blobsDir, `.blob-${randomUUID().slice(0, 8)}.tmp`);
      fs.writeFileSync(temp, bytes, { mode: 0o600 });
      fs.renameSync(temp, target);
    }
    return "uploaded";
  }

  async commitRelease(account: string, publicationId: string, payload: CommitReleaseRequest) {
    const state = this.load();
    const opKey = `${account}:${publicationId}:${payload.operationId}`;
    const cached = state.releaseOps[opKey];
    if (cached) return cached;

    const pub = state.publications.find(
      (item) => item.id === publicationId && item.account === account,
    );
    if (!pub) throw new PublishError("not-found");
    if (payload.expectedReleaseId !== undefined && pub.activeReleaseId !== payload.expectedReleaseId) {
      throw new PublishError("publish_precondition_failed", undefined, undefined, 412);
    }
    for (const file of payload.files) {
      if (!fs.existsSync(this.blobPath(file.sha256))) throw new PublishError("publish_blob_missing");
    }

    const now = new Date().toISOString();
    const releaseId = randomUUID();
    pub.title = payload.title;
    pub.activeReleaseId = releaseId;
    pub.activeReleaseNumber += 1;
    pub.files = payload.files;
    pub.updatedAt = now;
    if (pub.activeReleaseNumber === 1) pub.publishedAt = now;

    const storageBytes = String(payload.files.reduce((sum, file) => sum + file.size, 0));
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
    state.releaseOps[opKey] = result;
    this.save(state);
    this.gcUnreferencedBlobs();
    return result;
  }

  async unpublish(account: string, publicationId: string, expectedReleaseId: string | undefined) {
    const state = this.load();
    const index = state.publications.findIndex(
      (item) => item.id === publicationId && item.account === account,
    );
    if (index < 0) return;
    const pub = state.publications[index]!;
    if (expectedReleaseId && pub.activeReleaseId && pub.activeReleaseId !== expectedReleaseId) {
      throw new PublishError("publish_precondition_failed", undefined, undefined, 412);
    }
    state.publications.splice(index, 1);
    this.save(state);
    this.gcUnreferencedBlobs();
  }

  getLiveBySlug(slug: string): MockPublicationRecord | null {
    return (
      this.load().publications.find(
        (item) => item.slug === slug && item.activeReleaseId !== null,
      ) ?? null
    );
  }

  readBlob(sha256: string): Buffer | null {
    const file = this.blobPath(sha256);
    if (!fs.existsSync(file)) return null;
    return fs.readFileSync(file);
  }
}
