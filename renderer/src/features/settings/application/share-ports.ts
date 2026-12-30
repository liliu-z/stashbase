/** Owner-scoped sharing. URLs are ephemeral results of explicit commands only. */
export interface ShareTarget {
  accountGeneration: string;
  project: string;
  root?: string | undefined;
  scope?: string | undefined;
}

export type ShareScope = 1 | 2 | 3;

export type ShareTransfer = { used: string; reserved: string; limit: string; resetAt: string };
interface ShareStatus {
  generation: string;
  grant: 'private' | 'active';
  scopeVersion: number | null;
  allowedScopes?: number[] | undefined;
  availability: 'available' | 'paused' | 'suspended' | 'rate_limited' | 'budget_limited';
  actions: { enable: boolean; replace: boolean; copy: boolean; stop: boolean };
  usage: ShareTransfer;
  changedAt: string | null;
  enableBlockedBy?: 'plan' | 'service' | 'suspended' | undefined;
  retryAt?: string | null | undefined;
}

export interface ShareOwnerState {
  available: boolean;
  stale?: boolean | undefined;
  account: string;
  checkedAt?: string | undefined;
  observedAt?: string | undefined;
  status?: ShareStatus | undefined;
  pending?: { action: 'enable' | 'replace' | 'stop'; generation: string } | undefined;
}

export interface ShareFile {
  path: string;
  version: string;
  kind: 'markdown' | 'text' | 'image' | 'pdf';
  size: number;
  updatedAt: string;
}

export interface ShareReview {
  reviewId: string;
  account: string;
  name: string;
  generation: string;
  syncEpoch: string;
  headSeq: string;
  scopeVersion: number;
  includedCount: number;
  folderCount: number;
  excludedCount: number;
  included: ShareFile[];
  excluded: {
    path: string;
    reason: 'sync_path' | 'instruction' | 'recovery' | 'format' | 'size';
  }[];
  nextCursor?: string | undefined;
}

export interface SharePort {
  status(target: ShareTarget, signal: AbortSignal): Promise<ShareOwnerState>;
  review(
    target: ShareTarget,
    signal: AbortSignal,
    page?:
      | { reviewId: string; cursor: string; scopeVersion?: ShareScope | undefined }
      | { scopeVersion: ShareScope },
  ): Promise<ShareReview>;
  read(
    target: ShareTarget,
    reviewId: string,
    file: ShareFile,
    signal: AbortSignal,
  ): Promise<{ text: string | null }>;
  create(
    target: ShareTarget,
    action: 'enable' | 'replace',
    reviewId: string,
    signal: AbortSignal,
  ): Promise<{ generation: string; url: string }>;
  copy(
    target: ShareTarget,
    generation: string,
    signal: AbortSignal,
  ): Promise<{ generation: string; url: string }>;
  stop(
    target: ShareTarget,
    generation: string,
    signal: AbortSignal,
  ): Promise<{ generation: string; grant: 'private' }>;
}
