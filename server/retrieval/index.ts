/**
 * Source-oriented retrieval.
 *
 * Keyword search (Node, `grep.ts`) stays a private adapter. Callers receive
 * one flat evidence model keyed by the visible, absolute source path;
 * prepared representations never cross this seam.
 */
import { searchExtensionsForTypes } from '../format.ts';
import type { SearchTypeCategory } from '../../shared/search-types.ts';
import { grepFolder, type ExactSearchOptions } from './grep.ts';
import { visibleKeywordEvidence } from './keyword.ts';
import { availableEvidence, sourceAvailable } from './availability.ts';

export { keywordFilesFromEvidence, searchHitsFromEvidence } from './evidence.ts';

type RetrievalAvailability =
  | { state: 'ready' }
  | { state: 'partial'; reason: 'truncated' };

interface RetrievalQuery {
  query: string;
  folderRoot: string;
  pathPrefix?: string;
  types?: readonly SearchTypeCategory[];
  topK?: number;
  caseStrict?: boolean;
  wholeWord?: boolean;
  /** Stops a keyword search between files. */
  signal?: AbortSignal;
}

interface RetrievalResult {
  evidence: import('./evidence.ts').SourceEvidence[];
  availability: RetrievalAvailability;
  truncated: boolean;
}

export interface RetrievalDependencies {
  sourceAvailable: typeof sourceAvailable;
  grep: (query: string, folderRoot: string, opts: ExactSearchOptions) => Promise<{ files: import('../search-display.ts').KeywordHitFile[]; truncated: boolean }>;
}

const productionDependencies: RetrievalDependencies = {
  sourceAvailable,
  grep: grepFolder,
};

/** The retrieval module interface shared by UI routes and project/MCP operations. */
export interface Retrieval {
  search(query: RetrievalQuery): Promise<RetrievalResult>;
}

export function createRetrieval(overrides: Partial<RetrievalDependencies> = {}): Retrieval {
  const deps = { ...productionDependencies, ...overrides };
  return {
    async search(query) {
      const text = query.query.trim();
      if (!text) throw new Error('query required');
      const result = await deps.grep(text, query.folderRoot, {
        caseStrict: query.caseStrict === true,
        wholeWord: query.wholeWord === true,
        pathPrefix: query.pathPrefix,
        extensions: searchExtensionsForTypes(query.types ?? []) ?? undefined,
        ...(query.signal ? { signal: query.signal } : {}),
      });
      const allEvidence = await availableEvidence(visibleKeywordEvidence(result.files, query.folderRoot), query.folderRoot, deps.sourceAvailable);
      const limit = query.topK == null ? undefined : Math.max(1, Math.floor(query.topK));
      const evidence = limit == null ? allEvidence : allEvidence.slice(0, limit);
      const truncated = result.truncated || evidence.length < allEvidence.length;
      return {
        evidence,
        availability: truncated ? { state: 'partial', reason: 'truncated' } : { state: 'ready' },
        truncated,
      };
    },
  };
}
