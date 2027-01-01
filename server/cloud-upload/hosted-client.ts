import { z } from "zod";
import { getHostedAccountSession, syncAccountEpoch } from "../app-config.ts";
import {
  hostedAccessToken,
  isHostedAuthTransientError,
  stashbaseClientVersion,
  STASHBASE_API_URL,
} from "../hosted-account.ts";

export const cloudCounterSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => BigInt(value) <= 9223372036854775807n);
export const cloudVersionSchema = cloudCounterSchema.refine((value) => value !== "0");
export const cloudUuidSchema = z.string().uuid();
export const cloudSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
export const cloudTimestampSchema = z.string().datetime();

export const presignedBlobPutSchema = z.object({
  url: z.string().url(),
  expiresAt: cloudTimestampSchema,
  headers: z.object({
    "if-none-match": z.literal("*"),
    "content-length": cloudCounterSchema,
    "x-amz-checksum-sha256": z.string(),
  }),
});
export type PresignedBlobPut = z.infer<typeof presignedBlobPutSchema>;

export class CloudApiError extends Error {
  constructor(
    readonly code: string,
    readonly rawBody?: unknown,
    readonly retryAfterMs?: number,
    readonly httpStatus?: number,
  ) {
    super(code);
  }
}

export interface HostedCloudClientOptions {
  origin: string;
  subject: () => string | undefined;
  epoch: () => string;
  token: (forceRefresh: boolean) => Promise<string>;
  clientVersion: () => string;
  fetch?: typeof fetch;
  allowLoopback?: boolean;
}

const loopback = (url: URL) => url.protocol === "http:" && url.hostname === "127.0.0.1";

export async function readLimited(response: Response, limit: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > limit) throw new CloudApiError("invalid-response");
      parts.push(Buffer.from(next.value));
    }
    return Buffer.concat(parts);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export const defaultHostedCloudClientOptions: HostedCloudClientOptions = {
  origin: STASHBASE_API_URL,
  subject: () => getHostedAccountSession()?.userId,
  epoch: syncAccountEpoch,
  token: (forceRefresh) => hostedAccessToken({ forceRefresh }),
  clientVersion: stashbaseClientVersion,
};

const basicErrorSchema = z.object({ code: z.string() });

export class HostedCloudClient {
  private readonly origin: URL;
  private readonly fetch: typeof fetch;

  constructor(private readonly options: HostedCloudClientOptions = defaultHostedCloudClientOptions) {
    this.origin = new URL(options.origin);
    if (
      this.origin.username ||
      this.origin.password ||
      this.origin.pathname !== "/" ||
      (this.origin.protocol !== "https:" && !(options.allowLoopback && loopback(this.origin)))
    )
      throw new Error("Invalid Cloud API origin");
    this.fetch = options.fetch ?? fetch;
  }

  fence(account: string): () => void {
    const epoch = this.options.epoch();
    return () => {
      if (this.options.subject() !== account || this.options.epoch() !== epoch)
        throw new CloudApiError("auth");
    };
  }

  async requestJson<T>(
    account: string,
    method: string,
    apiPath: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    signal: AbortSignal,
    body?: unknown,
    checkScope?: () => void,
  ): Promise<T> {
    const checkAccount = this.fence(account);
    const active = () => {
      checkAccount();
      checkScope?.();
    };
    for (const refresh of [false, true]) {
      active();
      let token: string;
      try {
        token = await this.options.token(refresh);
      } catch (error) {
        active();
        if (isHostedAuthTransientError(error)) throw new CloudApiError("offline");
        throw new CloudApiError("auth");
      }
      active();
      signal.throwIfAborted();
      let response: Response;
      try {
        response = await this.fetch(new URL(apiPath, this.origin), {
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
        throw new CloudApiError("offline");
      }
      active();
      if (response.status === 401 && !refresh) {
        await response.body?.cancel();
        continue;
      }
      if (response.status === 429) {
        const header = response.headers.get("retry-after");
        const delay =
          header &&
          (/^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now());
        await response.body?.cancel().catch(() => undefined);
        throw new CloudApiError(
          "rate_limited",
          undefined,
          typeof delay === "number" && Number.isFinite(delay) && delay >= 0 ? delay : undefined,
          response.status,
        );
      }
      if (response.status === 206) {
        await response.body?.cancel().catch(() => undefined);
        throw new CloudApiError("invalid-response", undefined, undefined, response.status);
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
        throw new CloudApiError(
          response.status >= 500 ? "offline" : "invalid-response",
          undefined,
          undefined,
          response.status,
        );
      }
      active();
      if (!response.ok) {
        const parsed = basicErrorSchema.safeParse(value);
        throw new CloudApiError(
          response.status === 401
            ? "auth"
            : response.status >= 500
              ? "offline"
              : parsed.success
                ? parsed.data.code
                : "invalid-response",
          value,
          undefined,
          response.status,
        );
      }
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw new CloudApiError("invalid-response");
      return parsed.data;
    }
    throw new CloudApiError("auth");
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
      throw new CloudApiError("invalid-signed-url");
    return url;
  }

  async transferSigned(
    account: string,
    url: string,
    signal: AbortSignal,
    init?: RequestInit,
  ): Promise<Response> {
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
      if (failure instanceof CloudApiError) throw failure;
      throw new CloudApiError("offline");
    }
  }

  async uploadPresignedBlob(
    account: string,
    put: PresignedBlobPut,
    sha256: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<"uploaded" | "retry-link"> {
    const active = this.fence(account);
    if (
      put.headers["content-length"] !== String(bytes.byteLength) ||
      put.headers["x-amz-checksum-sha256"] !== Buffer.from(sha256, "hex").toString("base64")
    )
      throw new CloudApiError("invalid-upload");
    if (Date.parse(put.expiresAt) <= Date.now()) return "retry-link";
    const reply = await this.transferSigned(account, put.url, signal, {
      method: "PUT",
      headers: put.headers,
      body: Buffer.from(bytes),
    });
    await reply.body?.cancel();
    active();
    if (reply.ok || reply.status === 412) return "uploaded";
    if (reply.status === 403 || reply.status === 401) return "retry-link";
    throw new CloudApiError(reply.status >= 500 ? "offline" : "upload-failed", undefined, undefined, reply.status);
  }
}
