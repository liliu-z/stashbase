/** Project and account Publish contracts for workspace chrome and Settings. */
import { FeatureError } from '@/shared/domain/feature-error';

export type PublishQuotaDimension = 'publications' | 'projects' | 'files' | 'bytes';

interface PublishUsage {
  usedBytes: string;
  limitBytes: string;
  publicationCount?: number | undefined;
  publicationLimit?: number | undefined;
  fileCount?: number | undefined;
  fileLimit?: number | undefined;
}

interface PublishDiffCounts {
  added: number;
  modified: number;
  removed: number;
  unchanged: number;
}

interface PublishProgress {
  phase: 'preparing' | 'uploading' | 'committing';
  filesUploaded: number;
  totalUploads: number;
  bytesUploaded: number;
  totalUploadBytes: number;
}

export interface PublicationSummary {
  id: string;
  slug: string;
  url: string;
  title: string;
  activeReleaseId: string;
  activeReleaseNumber: number;
  fileCount: number;
  storageBytes: string;
  publishedAt: string;
  updatedAt: string;
  boundRoot?: string | undefined;
}

interface PublishTargetView {
  publicationId: string;
  slug: string;
  url: string;
  title: string;
  releaseId: string;
  releaseNumber: number;
  fileCount: number;
  storageBytes: number;
  publishedAt: string;
  hasUnpublishedChanges: boolean;
  changedCounts?: PublishDiffCounts | undefined;
}

export interface PublishStatusView {
  available: boolean;
  accountGeneration?: string | null | undefined;
  scope?: string | undefined;
  account?: string | undefined;
  root?: string | undefined;
  target?: PublishTargetView | null | undefined;
  activeJob?:
    | {
        jobId: string;
        progress: PublishProgress;
      }
    | null
    | undefined;
}

export interface PublishPreviewView {
  previewId: string;
  account: string;
  root: string;
  defaultTitle: string;
  existingPublication?:
    | {
        id: string;
        slug: string;
        url: string;
        title: string;
        releaseNumber: number;
      }
    | undefined;
  fileCount: number;
  totalBytes: number;
  uploadFileCount: number;
  uploadBytes: number;
  skippedCount: number;
  skips: { path: string; reason: string }[];
  diff: PublishDiffCounts;
  remoteChanged?: boolean | undefined;
  usage: PublishUsage;
  projectedUsage?: PublishUsage | undefined;
  exceeded?: PublishQuotaDimension[] | undefined;
}

interface PublishExecuteResult {
  publication: PublicationSummary;
  release: {
    id: string;
    number: number;
    fileCount: number;
    storageBytes: string;
    publishedAt: string;
  };
}

interface PublishListResult {
  publications: PublicationSummary[];
  usage: PublishUsage;
}

export class PublishRequestError extends FeatureError {
  constructor(
    readonly code: string,
    readonly exceeded?: PublishQuotaDimension[],
  ) {
    super('PublishRequestError', code === 'scope-changed' ? 'scope-lost' : 'unavailable', code);
  }
}

export interface PublishPort {
  status(root: string, signal: AbortSignal, checkChanges?: boolean): Promise<PublishStatusView>;
  preview(root: string, scope: string, signal: AbortSignal): Promise<PublishPreviewView>;
  publish(
    root: string,
    scope: string,
    previewId: string,
    title: string,
    signal: AbortSignal,
  ): Promise<PublishExecuteResult>;
  cancel(root: string, signal: AbortSignal): Promise<void>;
  unpublishProject(root: string, scope: string, signal: AbortSignal): Promise<void>;
  listPublications(
    accountGeneration: string | null,
    signal: AbortSignal,
  ): Promise<PublishListResult>;
  unpublishById(
    accountGeneration: string | null,
    publicationId: string,
    expectedReleaseId: string | undefined,
    signal: AbortSignal,
  ): Promise<void>;
}
