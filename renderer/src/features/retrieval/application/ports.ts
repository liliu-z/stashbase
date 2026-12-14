import type {
  ExactSearchRequest,
  ExactSearchResult,
} from '@/features/retrieval/domain/exact-search';
import {
  featureErrorClass,
  type FeatureError,
  type FeatureFailureKind,
} from '@/shared/domain/feature-error';

export interface ExactSearchPort {
  search(request: ExactSearchRequest, signal: AbortSignal): Promise<ExactSearchResult>;
}

export type ExactSearchFailureKind = FeatureFailureKind<'query-too-long'>;
export type ExactSearchError = FeatureError<'query-too-long'>;
export const ExactSearchError = featureErrorClass<'query-too-long'>('ExactSearchError');

/** Folder-explicit index-warning recovery. */
export interface IndexDecisionPort {
  dismissWarning(folderPath: string, signal: AbortSignal): Promise<void>;
  resync(folderPath: string, signal: AbortSignal): Promise<void>;
}

export type IndexDecisionError = FeatureError;
export const IndexDecisionError = featureErrorClass('IndexDecisionError');
