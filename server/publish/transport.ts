import { z } from "zod";
import {
  CloudApiError,
  HostedCloudClient,
  cloudCounterSchema,
  cloudSha256Schema,
  cloudTimestampSchema,
  cloudUuidSchema,
  defaultHostedCloudClientOptions,
  presignedBlobPutSchema,
  type HostedCloudClientOptions,
  type PresignedBlobPut,
} from "../cloud-upload/hosted-client.ts";
import { MAX_CLOUD_UPLOAD_FILE_BYTES, wirePath } from "../cloud-upload/policy.ts";
import type { PublishQuotaDimension } from "../../shared/protocols/http/publish.ts";

const id = cloudUuidSchema;
const counter = cloudCounterSchema;
const sha256 = cloudSha256Schema;
const timestamp = cloudTimestampSchema;
const publishPath = z.string().refine((value) => wirePath(value, "publish") === value);
const size = z.number().int().min(0).max(MAX_CLOUD_UPLOAD_FILE_BYTES);

const hostedPublicationSchema = z.object({
  id,
  slug: z.string().min(1).max(200),
  url: z.string().url(),
  title: z.string(),
  activeReleaseId: id,
  activeReleaseNumber: z.number().int().positive(),
  fileCount: z.number().int().nonnegative(),
  storageBytes: counter,
  publishedAt: timestamp,
  updatedAt: timestamp,
});

const createdPublicationSchema = z.object({
  id,
  slug: z.string().min(1).max(200),
  url: z.string().url(),
  title: z.string(),
});

const hostedReleaseSchema = z.object({
  id,
  number: z.number().int().positive(),
  fileCount: z.number().int().nonnegative(),
  storageBytes: counter,
  publishedAt: timestamp,
});

const hostedUsageSchema = z.object({
  usedBytes: counter,
  limitBytes: counter,
  publicationCount: z.number().int().nonnegative().optional().catch(undefined),
  publicationLimit: z.number().int().positive().optional().catch(undefined),
  fileCount: z.number().int().nonnegative().optional().catch(undefined),
  fileLimit: z.number().int().positive().optional().catch(undefined),
});

const negotiatedBlobSchema = z.discriminatedUnion("reused", [
  z.object({ sha256, reused: z.literal(true) }),
  z.object({ sha256, reused: z.literal(false), put: presignedBlobPutSchema }),
]);

const publishErrorBodySchema = z.object({
  code: z.string(),
  exceeded: z
    .array(z.unknown())
    .optional()
    .transform((items) =>
      items?.filter(
        (item): item is PublishQuotaDimension =>
          item === "publications" ||
          item === "projects" ||
          item === "files" ||
          item === "bytes",
      ),
    ),
});

export type HostedPublication = z.infer<typeof hostedPublicationSchema>;
type CreatedPublication = z.infer<typeof createdPublicationSchema>;
export type HostedRelease = z.infer<typeof hostedReleaseSchema>;
export type HostedPublishUsage = z.infer<typeof hostedUsageSchema>;
type NegotiatedBlobUpload = z.infer<typeof negotiatedBlobSchema>;

export interface CommitReleaseRequest {
  operationId: string;
  title: string;
  expectedReleaseId?: string | null;
  files: Array<{ path: string; sha256: string; size: number }>;
}

export class PublishError extends Error {
  constructor(
    readonly code: string,
    readonly exceeded?: PublishQuotaDimension[],
    readonly retryAfterMs?: number,
    readonly httpStatus?: number,
  ) {
    super(code);
  }
}

export interface PublishTransport {
  listPublications(
    account: string,
    signal: AbortSignal,
  ): Promise<{ publications: HostedPublication[]; usage: HostedPublishUsage }>;
  createPublication(
    account: string,
    title: string,
    operationId: string,
    signal: AbortSignal,
  ): Promise<CreatedPublication>;
  negotiateUploads(
    account: string,
    publicationId: string,
    blobs: Array<{ sha256: string; size: number }>,
    signal: AbortSignal,
  ): Promise<NegotiatedBlobUpload[]>;
  uploadBlob(
    account: string,
    put: PresignedBlobPut,
    digest: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<"uploaded" | "retry-link">;
  commitRelease(
    account: string,
    publicationId: string,
    payload: CommitReleaseRequest,
    signal: AbortSignal,
  ): Promise<{ publication: HostedPublication; release: HostedRelease }>;
  unpublish(
    account: string,
    publicationId: string,
    expectedReleaseId: string | undefined,
    signal: AbortSignal,
  ): Promise<void>;
}

function mapPublishError(failure: unknown): never {
  if (failure instanceof PublishError) throw failure;
  if (failure instanceof CloudApiError) {
    if (failure.httpStatus === 503 && failure.rawBody !== undefined) {
      const parsed = publishErrorBodySchema.safeParse(failure.rawBody);
      if (parsed.success && parsed.data.code === "service_unavailable") {
        throw new PublishError("service-unavailable", undefined, undefined, failure.httpStatus);
      }
    }
    if (
      failure.httpStatus === 404 ||
      failure.httpStatus === 501
    ) {
      const parsed =
        failure.rawBody !== undefined ? publishErrorBodySchema.safeParse(failure.rawBody) : null;
      throw new PublishError(
        parsed?.success ? parsed.data.code : "service-unavailable",
        parsed?.success ? parsed.data.exceeded : undefined,
        undefined,
        failure.httpStatus,
      );
    }
    if (
      failure.httpStatus !== undefined &&
      failure.httpStatus >= 400 &&
      failure.httpStatus < 500 &&
      failure.httpStatus !== 401 &&
      failure.httpStatus !== 429 &&
      failure.rawBody !== undefined
    ) {
      const parsed = publishErrorBodySchema.safeParse(failure.rawBody);
      throw new PublishError(
        parsed.success ? parsed.data.code : "invalid-response",
        parsed.success ? parsed.data.exceeded : undefined,
        undefined,
        failure.httpStatus,
      );
    }
    throw new PublishError(
      failure.code,
      undefined,
      failure.retryAfterMs,
      failure.httpStatus,
    );
  }
  throw failure;
}

export class HostedPublishTransport implements PublishTransport {
  private readonly client: HostedCloudClient;

  constructor(options: HostedCloudClientOptions = defaultHostedCloudClientOptions) {
    try {
      this.client = new HostedCloudClient(options);
    } catch {
      throw new Error("Invalid Publish API origin");
    }
  }

  private async request<T>(
    account: string,
    method: string,
    endpoint: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    signal: AbortSignal,
    body?: unknown,
  ): Promise<T> {
    try {
      return await this.client.requestJson(
        account,
        method,
        "/v1/publications" + endpoint,
        schema,
        signal,
        body,
      );
    } catch (failure) {
      mapPublishError(failure);
    }
  }

  private publicationPath(publicationId: string, suffix = ""): string {
    return "/" + encodeURIComponent(id.parse(publicationId)) + suffix;
  }

  listPublications(account: string, signal: AbortSignal) {
    return this.request(
      account,
      "GET",
      "",
      z.object({
        publications: z.array(hostedPublicationSchema),
        usage: hostedUsageSchema,
      }),
      signal,
    );
  }

  async createPublication(
    account: string,
    title: string,
    operationId: string,
    signal: AbortSignal,
  ) {
    const response = await this.request(
      account,
      "POST",
      "",
      z.object({ publication: createdPublicationSchema }),
      signal,
      { title, operationId },
    );
    return response.publication;
  }

  async negotiateUploads(
    account: string,
    publicationId: string,
    blobs: Array<{ sha256: string; size: number }>,
    signal: AbortSignal,
  ) {
    const response = await this.request(
      account,
      "POST",
      this.publicationPath(publicationId, "/uploads"),
      z.object({ items: z.array(negotiatedBlobSchema) }),
      signal,
      { blobs },
    );
    return response.items;
  }

  async uploadBlob(
    account: string,
    put: PresignedBlobPut,
    digest: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ) {
    try {
      return await this.client.uploadPresignedBlob(account, put, digest, bytes, signal);
    } catch (failure) {
      mapPublishError(failure);
    }
  }

  commitRelease(
    account: string,
    publicationId: string,
    payload: CommitReleaseRequest,
    signal: AbortSignal,
  ) {
    const validatedFiles = payload.files.map((file) => ({
      path: publishPath.parse(file.path),
      sha256: sha256.parse(file.sha256),
      size: size.parse(file.size),
    }));
    const body: Record<string, unknown> = {
      operationId: payload.operationId,
      title: payload.title,
      files: validatedFiles,
    };
    if (payload.expectedReleaseId !== undefined) {
      body.expectedReleaseId =
        payload.expectedReleaseId === null ? null : id.parse(payload.expectedReleaseId);
    }
    return this.request(
      account,
      "POST",
      this.publicationPath(publicationId, "/releases"),
      z.object({ publication: hostedPublicationSchema, release: hostedReleaseSchema }),
      signal,
      body,
    );
  }

  async unpublish(
    account: string,
    publicationId: string,
    expectedReleaseId: string | undefined,
    signal: AbortSignal,
  ) {
    await this.request(
      account,
      "POST",
      this.publicationPath(publicationId, "/unpublish"),
      z.null(),
      signal,
      expectedReleaseId ? { expectedReleaseId } : {},
    );
  }
}
