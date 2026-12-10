import type {
  ExactSearchRequest,
  ExactSearchResult,
} from '@/features/retrieval/domain/exact-search';
import { featureErrorClass, type FeatureError } from '@/shared/domain/feature-error';

export interface ExactSearchPort {
  search(request: ExactSearchRequest, signal: AbortSignal): Promise<ExactSearchResult>;
}

export type ExactSearchError = FeatureError;
export const ExactSearchError = featureErrorClass('ExactSearchError');

/** Folder-explicit index-warning recovery. */
export interface IndexDecisionPort {
  dismissWarning(folderPath: string, signal: AbortSignal): Promise<void>;
  resync(folderPath: string, signal: AbortSignal): Promise<void>;
}

export type IndexDecisionError = FeatureError;
export const IndexDecisionError = featureErrorClass('IndexDecisionError');
