import {
  featureErrorClass,
  type FeatureError,
  type FeatureFailureKind,
} from '@/shared/domain/feature-error';
import type { FolderIndexStatus } from '@/shared/domain/folder-index-status';
import type { SourceReference } from '@/shared/domain/source-reference';

export interface PreparationStatusPort {
  load(folderPath: string, signal: AbortSignal): Promise<FolderIndexStatus>;
}

export interface PreparationControlPort {
  /** Queue or promote DOCX preparation on open. Never destructive. */
  prepare(source: SourceReference, signal: AbortSignal): Promise<void>;
  reprocess(source: SourceReference, signal: AbortSignal): Promise<'conversion'>;
  cancel(source: SourceReference, signal: AbortSignal): Promise<boolean>;
  /** Approve automatic background preparation for a large project. */
  continuePreparation(folderPath: string, signal: AbortSignal): Promise<void>;
  /** Skip automatic background preparation for a large project (on-demand only). */
  deferPreparation(folderPath: string, signal: AbortSignal): Promise<void>;
  /** Reconcile one folder with its disk. A known write requests a fresh scan.
   *  Resolves false when the sync was cut short. */
  sync(folderPath: string, signal: AbortSignal, options?: { fresh?: true }): Promise<boolean>;
}

type PreparationExtra = 'unsupported';

export type PreparationFailureKind = FeatureFailureKind<PreparationExtra>;

export type PreparationError = FeatureError<PreparationExtra>;
export const PreparationError = featureErrorClass<PreparationExtra>('PreparationError');
