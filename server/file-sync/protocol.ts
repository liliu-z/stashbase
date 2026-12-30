import type { QuotaProjection } from "../../shared/protocols/http/file-sync.ts";
import type { Binding } from "./store.ts";

export interface RemoteChange {
  path: string;
  version: string;
  sha256: string | null;
  size: number;
  updatedByDevice: string;
  updatedAt: string;
  deletedAt: string | null;
}
export interface ChangesQuery {
  mode: "bootstrap" | "delta";
  after: string;
  syncEpoch?: string;
  through?: string;
  limit?: string;
}
export interface ChangesPage {
  syncEpoch: string;
  headSeq: string;
  through: string;
  nextSeq: string;
  hasMore: boolean;
  rows: RemoteChange[];
}
export type RemoteCurrent = RemoteChange | { path: string; absent: true };
export type CommitMutation =
  | { kind: "upsert"; path: string; expectedVersion: string; uploadId: string }
  | { kind: "delete"; path: string; expectedVersion: string };
export interface CommitRequest {
  syncEpoch: string;
  lastSeq: string;
  deviceName: string;
  mutations: CommitMutation[];
}
interface CommitResult {
  headSeq: string;
  results: { path: string; version: string }[];
}
export type QuotaDimension = "projects" | "files" | "bytes";
export class RemoteSyncError extends Error {
  constructor(
    readonly code: string,
    readonly current: RemoteCurrent[] = [],
    readonly exceeded?: QuotaDimension[],
    readonly retryAfterMs?: number,
    readonly httpStatus?: number,
    readonly projectedUsage?: QuotaProjection,
  ) {
    super(code);
  }
}
export interface SyncTransport {
  usage?(account: string, signal: AbortSignal): Promise<{
    usedBytes: string;
    limitBytes: string;
    fileCount?: number;
    fileLimit?: number;
  }>;
  changes(binding: Binding, query: ChangesQuery, signal: AbortSignal): Promise<ChangesPage>;
  download(binding: Binding, row: RemoteChange, signal: AbortSignal): Promise<Uint8Array>;
  upload(
    binding: Binding,
    path: string,
    sha256: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<string>;
  commit(binding: Binding, request: CommitRequest, signal: AbortSignal): Promise<CommitResult>;
}
export interface SyncLocalCapabilities {
  /** True means a window may contain a live or otherwise unverified draft. */
  isDirty(binding: Binding, nativePath: string): Promise<boolean>;
  /** Electron checks the precise owned entry before invoking native Trash. */
  trash(
    binding: Binding,
    nativePath: string,
    observation: { identity: string; version: string; digest: string },
    signal?: AbortSignal,
  ): Promise<void>;
}
