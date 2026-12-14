/**
 * Source-oriented retrieval.
 *
 * Keyword search (Node, `grep.ts`) reads visible sources and current prepared
 * text directly without an index. Callers receive one flat evidence model keyed
 * by the visible, absolute source path; prepared representations never cross
 * this seam.
 */
import { filesystemPath } from '../filesystem-path.ts';
import { searchExtensionsForTypes } from '../format.ts';
import type { KeywordHitFile } from '../../shared/search-results.ts';
import type { SearchTypeCategory } from '../../shared/search-types.ts';
import type { SourceEvidence } from './evidence.ts';
import { grepFolder, type ExactSearchOptions } from './grep.ts';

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
  evidence: SourceEvidence[];
  availability: RetrievalAvailability;
  truncated: boolean;
}

export interface RetrievalDependencies {
  grep: (query: string, folderRoot: string, opts: ExactSearchOptions) => Promise<{ files: KeywordHitFile[]; truncated: boolean }>;
}

const productionDependencies: RetrievalDependencies = {
  grep: grepFolder,
};

/** The retrieval module interface shared by UI routes and project/MCP operations. */
export interface Retrieval {
  search(query: RetrievalQuery): Promise<RetrievalResult>;
}

function keywordEvidence(files: KeywordHitFile[], folderRoot: string): SourceEvidence[] {
  const evidence: SourceEvidence[] = [];
  for (const file of files) {
    const sourcePath = filesystemPath.absolute(file.path, folderRoot);
    for (const match of file.matches) {
      evidence.push({
        sourcePath,
        snippet: match.text,
        ranges: match.ranges,
        sourceMatchCount: file.totalMatches,
        locator: {
          line: match.line,
          ...(match.pdfPage == null ? {} : { page: match.pdfPage }),
          ...(match.sheet == null ? {} : { sheet: match.sheet }),
        },
      });
    }
  }
  return evidence;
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
      const allEvidence = keywordEvidence(result.files, query.folderRoot);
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
