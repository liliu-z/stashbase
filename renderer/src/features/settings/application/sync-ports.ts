/** Scoped project and account publication contracts for Settings and project chrome. */
import { FeatureError } from '@/shared/domain/feature-error';

import type { ShareOwnerState, SharePort, ShareTransfer } from './share-ports';

export type SyncQuotaDimension = 'projects' | 'files' | 'bytes';
export interface SyncUsage {
  syncBytes?: string | undefined;
  publishBytes?: string | undefined;
  shareTransfer?: ShareTransfer | undefined;
  access?: 'full' | 'retrieve' | undefined;
  usedBytes: string;
  limitBytes: string;
  projectCount: number;
  projectLimit?: number | undefined;
  fileCount?: number | undefined;
  fileLimit?: number | undefined;
}
export interface SyncPublishedProject {
  storageBytes?: string | undefined;
  id: string;
  name: string;
  createdAt?: string | undefined;
  fileCount?: number | undefined;
  boundRoot?: string | undefined;
  bindingPaused?: boolean | undefined;
}
interface SyncPublishedProjects {
  sharingAvailable?: boolean | undefined;
  projects: SyncPublishedProject[];
  usage: SyncUsage;
}
export interface SyncUnpublishReview {
  reviewId: string;
  account: string;
  project: SyncPublishedProject;
  unverifiedCount: number | null;
  sampleUnverifiedPaths?: string[] | undefined;
}
export interface SyncTransferProgress {
  filesTransferred: number;
  totalFiles: number;
  bytesTransferred: number;
  totalBytes: number;
}
export class SyncRequestError extends FeatureError {
  constructor(
    readonly code: string,
    readonly exceeded?: SyncQuotaDimension[],
    readonly projectedUsage?: SyncUsage,
  ) {
    super('SyncRequestError', code === 'scope-changed' ? 'scope-lost' : 'unavailable', code);
  }
}
export interface SyncPreview {
  shareCandidates?: { count: number; paths: string[] } | undefined;
  sharingAvailable?: boolean | undefined;
  previewId: string;
  account: string;
  count: number;
  bytes: number;
  skippedCount: number;
  skips: { path: string; reason: string }[];
  usage: SyncUsage;
  projects: SyncPublishedProject[];
  projectedUsage?: SyncUsage | undefined;
  connectProjectedUsage?: Record<string, SyncUsage> | undefined;
  exceeded?: SyncQuotaDimension[] | undefined;
  pendingPublication?:
    | {
        name: string;
        createdAt: string;
        project?: string | undefined;
        canRetry: boolean;
      }
    | undefined;
}
type DeleteReview = { paths: { path: string; expectedVersion: string }[]; baselineCount: number };
type RecoveryReview = { path: string; digest: string }[];
export interface SyncStatusView {
  agentReadsAvailable?: boolean | undefined;
  clientVersion?: string | undefined;
  sharingAvailable?: boolean | undefined;
  available: boolean;
  accountGeneration?: string | null | undefined;
  scope?: string | undefined;
  account?: string | undefined;
  detached?: number | undefined;
  pendingPublication?:
    | { name: string; createdAt: string; project?: string | undefined }
    | undefined;
  binding?:
    | {
        project?: string | undefined;
        share?: ShareOwnerState | undefined;
        shareCandidates?: { count: number; paths: string[] } | undefined;
        status: 'synced' | 'syncing' | 'offline' | 'paused' | 'needs-attention';
        reason?: string | undefined;
        foreign?: boolean | undefined;
        retrieveOnly?: boolean | undefined;
        checkedAt?: string | undefined;
        deletes?: DeleteReview | undefined;
        pending?: number | undefined;
        progress?: SyncTransferProgress | undefined;
        exceeded?: SyncQuotaDimension[] | undefined;
        projectedUsage?: SyncUsage | undefined;
        retryAt?: string | undefined;
        skips?: { nativePath: string; reason: string }[] | undefined;
        recovery?: RecoveryReview | undefined;
      }
    | null
    | undefined;
}
interface SyncSummaries {
  sharingAvailable?: boolean | undefined;
  available: boolean;
  accountGeneration: string | null;
  projects: {
    root: string;
    scope: string;
    pendingPublication?: SyncStatusView['pendingPublication'];
    binding: Pick<
      NonNullable<SyncStatusView['binding']>,
      | 'project'
      | 'share'
      | 'status'
      | 'reason'
      | 'foreign'
      | 'checkedAt'
      | 'progress'
      | 'exceeded'
      | 'retryAt'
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
  | {
      action: 'enable';
      previewId: string;
      selection: { name: string } | { project: string };
      discardPending?: boolean | undefined;
      sharingFingerprint?: string | undefined;
    }
  | {
      action: 'pause' | 'resume' | 'disconnect' | 'refresh' | 'recover-detached';
      transferReviewId?: string;
      sharingFingerprint?: string;
    }
  | { action: 'approve'; review: DeleteReview }
  | { action: 'recover'; reviewed: RecoveryReview; sharingFingerprint?: string | undefined }
  | {
      action: 'restore';
      relative: string;
      versionId: string;
      expectedVersion: string;
      copy: boolean;
      sharingFingerprint?: string | undefined;
    };
interface SyncTransferReview {
  reviewId: string;
  candidates?: { count: number; paths: string[] } | undefined;
  complete: boolean;
  skippedCount: number;
}
export interface SyncSettingsPort {
  transferReview?(root: string, scope: string, signal: AbortSignal): Promise<SyncTransferReview>;
  share?: SharePort;
  publishedProjects?(
    accountGeneration: string | null,
    signal: AbortSignal,
  ): Promise<SyncPublishedProjects>;
  unpublishReview?(
    accountGeneration: string | null,
    project: string,
    signal: AbortSignal,
  ): Promise<SyncUnpublishReview>;
  unpublish?(
    accountGeneration: string | null,
    project: string,
    reviewId: string,
    acknowledgeLoss: boolean,
    signal: AbortSignal,
  ): Promise<void>;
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
