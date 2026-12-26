export interface SyncUsage {
  usedBytes: string;
  limitBytes: string;
  projectCount: number;
}
export interface SyncPreview {
  previewId: string;
  account: string;
  count: number;
  bytes: number;
  skippedCount: number;
  skips: { path: string; reason: string }[];
  usage: SyncUsage;
  projects: { id: string; name: string }[];
}
type DeleteReview = { paths: { path: string; expectedVersion: string }[]; baselineCount: number };
type RecoveryReview = { path: string; digest: string }[];
export interface SyncStatusView {
  available: boolean;
  accountGeneration?: string | null | undefined;
  scope?: string | undefined;
  account?: string | undefined;
  detached?: number | undefined;
  binding?:
    | {
        project?: string | undefined;
        status: 'synced' | 'syncing' | 'offline' | 'paused' | 'needs-attention';
        reason?: string | undefined;
        foreign?: boolean | undefined;
        checkedAt?: string | undefined;
        deletes?: DeleteReview | undefined;
        pending?: number | undefined;
        skips?: { nativePath: string; reason: string }[] | undefined;
        recovery?: RecoveryReview | undefined;
      }
    | null
    | undefined;
}
interface SyncSummaries {
  available: boolean;
  accountGeneration: string | null;
  projects: {
    root: string;
    scope: string;
    binding: Pick<
      NonNullable<SyncStatusView['binding']>,
      'status' | 'reason' | 'foreign' | 'checkedAt'
    > | null;
  }[];
}
export type SyncHistory =
  | {
      deletedPaths: {
        path: string;
        tombstoneVersion: string;
        latestVersionId: string;
        deletedAt: string;
      }[];
      nextCursor: string | null;
    }
  | {
      versions: {
        versionId: string;
        path: string;
        version: string;
        size: number;
        createdAt: string;
        expiresAt: string;
      }[];
      nextCursor: string | null;
      currentVersion: string;
    };
export type SyncAction =
  | { action: 'enable'; previewId: string; selection: { name: string } | { project: string } }
  | { action: 'pause' | 'resume' | 'disconnect' | 'refresh' | 'recover-detached' }
  | { action: 'approve'; review: DeleteReview }
  | { action: 'recover'; reviewed: RecoveryReview }
  | {
      action: 'restore';
      relative: string;
      versionId: string;
      expectedVersion: string;
      copy: boolean;
    }
  | { action: 'delete-cloud'; project: string };
export interface SyncSettingsPort {
  summaries?(signal: AbortSignal): Promise<SyncSummaries>;
  agentAccess?(
    root: string,
    scope: string,
    signal: AbortSignal,
  ): Promise<{ available: boolean; enabled: boolean }>;
  setAgentAccess?(
    root: string,
    scope: string,
    enabled: boolean,
    signal: AbortSignal,
  ): Promise<{ available: boolean; enabled: boolean }>;
  agentReference?(
    root: string,
    scope: string,
    relative: string,
    signal: AbortSignal,
  ): Promise<string>;
  status(root: string, signal: AbortSignal): Promise<SyncStatusView>;
  preview(root: string, scope: string, signal: AbortSignal): Promise<SyncPreview>;
  usage(root: string, scope: string, signal: AbortSignal): Promise<SyncUsage>;
  history(
    root: string,
    scope: string,
    relative: string | null,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<SyncHistory>;
  mutate(root: string, scope: string, action: SyncAction, signal: AbortSignal): Promise<void>;
}
