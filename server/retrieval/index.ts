/**
 * Source-oriented retrieval.
 *
 * Keyword search (Node, `grep.ts`) reads visible sources and current prepared
 * text directly without an index. Permission/sensitivity filtering runs before
 * `topK` allocation, and bounded Agent/MCP queries allocate `topK` round-robin
 * across matching files so one high-frequency file cannot starve others.
 */
import path from 'node:path';
import { rankFilePaths } from '../../shared/file-match.ts';
import type { KeywordHitFile, ProjectFileMatch } from '../../shared/search-results.ts';
import type { SearchTypeCategory } from '../../shared/search-types.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { registeredFolderRootsAsync } from '../folder.ts';
import { isDerivedNoteName, searchExtensionsForTypes } from '../format.ts';
import { collectSourceCandidates } from '../source-walk.ts';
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
  /** Optional predicate applied before `topK` budget allocation (e.g. to
   *  exclude sensitive paths for built-in Agent sessions). */
  excludePath?: (sourcePath: string) => boolean;
  /** Include filename/path matches alongside content matches. */
  includeFileMatches?: boolean;
  /** Stops a keyword search between files. */
  signal?: AbortSignal;
}

export interface RetrievalResult {
  evidence: SourceEvidence[];
  /** Filtered file-grouped keyword results directly from `grep`. */
  files?: KeywordHitFile[];
  /** Visible project files whose filename or path matches the query. */
  fileMatches?: ProjectFileMatch[];
  availability: RetrievalAvailability;
  truncated: boolean;
}

export interface RetrievalDependencies {
  grep: (query: string, folderRoot: string, opts: ExactSearchOptions) => Promise<{ files: KeywordHitFile[]; truncated: boolean }>;
  findFiles?: (
    query: string,
    folderRoot: string,
    opts: {
      pathPrefix?: string;
      extensions?: string[];
      excludePath?: (sourcePath: string) => boolean;
      limit: number;
      signal?: AbortSignal;
    },
  ) => Promise<ProjectFileMatch[]>;
}

async function defaultFindFiles(
  query: string,
  folderRoot: string,
  opts: {
    pathPrefix?: string;
    extensions?: string[];
    excludePath?: (sourcePath: string) => boolean;
    limit: number;
    signal?: AbortSignal;
  },
): Promise<ProjectFileMatch[]> {
  opts.signal?.throwIfAborted();
  const rootAbs = filesystemPath.absolute(folderRoot);
  const nestedRoots = (await registeredFolderRootsAsync())
    .map((entry) => filesystemPath.absolute(entry))
    .filter((entry) => !filesystemPath.equal(entry, rootAbs) && filesystemPath.contains(rootAbs, entry));
  const allowedExtensions = opts.extensions ? new Set(opts.extensions.map((ext) => ext.toLowerCase())) : null;
  const prefixAbs = opts.pathPrefix ? filesystemPath.absolute(opts.pathPrefix) : null;

  let collected: string[];
  try {
    collected = await collectSourceCandidates(
      rootAbs,
      (name) => {
        if (isDerivedNoteName(name)) return false;
        if (!allowedExtensions) return true;
        return allowedExtensions.has(path.extname(name).toLowerCase());
      },
      () => {},
      opts.signal,
    );
  } catch (error: unknown) {
    if (opts.signal?.aborted) opts.signal.throwIfAborted();
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }

  const candidates: ProjectFileMatch[] = [];
  for (const rawAbs of collected) {
    const fileName = filesystemPath.absolute(rawAbs);
    if (nestedRoots.some((nested) => filesystemPath.contains(nested, fileName))) continue;
    if (prefixAbs && !filesystemPath.contains(prefixAbs, fileName)) continue;
    if (opts.excludePath?.(fileName)) continue;
    const rel = filesystemPath.relative(rootAbs, fileName);
    if (!rel) continue;
    candidates.push({ fileName, folder: rootAbs, path: rel });
  }
  return rankFilePaths(candidates, (item) => item.path, query, { limit: opts.limit });
}

const productionDependencies: RetrievalDependencies = {
  grep: grepFolder,
  findFiles: defaultFindFiles,
};

/** The retrieval module interface shared by UI routes and project/MCP operations. */
export interface Retrieval {
  search(query: RetrievalQuery): Promise<RetrievalResult>;
}

function toEvidence(
  file: KeywordHitFile,
  sourcePath: string,
  match: KeywordHitFile['matches'][number],
): SourceEvidence {
  return {
    sourcePath,
    snippet: match.text,
    ranges: match.ranges,
    sourceMatchCount: file.totalMatches,
    locator: {
      line: match.line,
      ...(match.pdfPage == null ? {} : { page: match.pdfPage }),
      ...(match.sheet == null ? {} : { sheet: match.sheet }),
    },
  };
}

/**
 * Selects up to `limit` evidence items across `files`.
 * When `limit` is set, allocates round-robin (1st hit from every file, then
 * 2nd hit from every file, etc.) so one dense file never crowds out other
 * matching files in bounded Agent/MCP results.
 */
function selectEvidence(
  files: readonly KeywordHitFile[],
  folderRoot: string,
  limit: number | undefined,
): { evidence: SourceEvidence[]; totalAvailable: number } {
  let totalAvailable = 0;
  for (const file of files) totalAvailable += file.matches.length;

  if (limit == null) {
    const evidence: SourceEvidence[] = [];
    for (const file of files) {
      const sourcePath = filesystemPath.absolute(file.path, folderRoot);
      for (const match of file.matches) evidence.push(toEvidence(file, sourcePath, match));
    }
    return { evidence, totalAvailable };
  }

  const resolvedPaths = files.map((file) => filesystemPath.absolute(file.path, folderRoot));
  const evidence: SourceEvidence[] = [];
  for (let round = 0; evidence.length < limit; round += 1) {
    let added = false;
    for (let fileIndex = 0; fileIndex < files.length && evidence.length < limit; fileIndex += 1) {
      const file = files[fileIndex]!;
      const match = file.matches[round];
      if (!match) continue;
      evidence.push(toEvidence(file, resolvedPaths[fileIndex]!, match));
      added = true;
    }
    if (!added) break;
  }
  return { evidence, totalAvailable };
}

export function createRetrieval(overrides: Partial<RetrievalDependencies> = {}): Retrieval {
  const hasCustomGrep = overrides.grep !== undefined;
  const deps: RetrievalDependencies = {
    ...productionDependencies,
    ...(hasCustomGrep && overrides.findFiles === undefined ? { findFiles: undefined } : {}),
    ...overrides,
  };
  return {
    async search(query) {
      const text = query.query.trim();
      if (!text) throw new Error('query required');
      const extensions = searchExtensionsForTypes(query.types ?? []) ?? undefined;
      const result = await deps.grep(text, query.folderRoot, {
        caseStrict: query.caseStrict === true,
        wholeWord: query.wholeWord === true,
        pathPrefix: query.pathPrefix,
        extensions,
        ...(query.signal ? { signal: query.signal } : {}),
      });
      const filteredFiles = query.excludePath
        ? result.files.filter((file) => !query.excludePath!(filesystemPath.absolute(file.path, query.folderRoot)))
        : result.files;
      const limit = query.topK == null ? undefined : Math.max(1, Math.floor(query.topK));
      const { evidence, totalAvailable } = selectEvidence(filteredFiles, query.folderRoot, limit);
      const truncated = result.truncated || evidence.length < totalAvailable;
      const fileMatches = query.includeFileMatches && deps.findFiles
        ? await deps.findFiles(text, query.folderRoot, {
          pathPrefix: query.pathPrefix,
          extensions,
          excludePath: query.excludePath,
          limit: limit == null ? 20 : Math.min(limit, 20),
          ...(query.signal ? { signal: query.signal } : {}),
        })
        : undefined;
      return {
        evidence,
        files: filteredFiles,
        ...(fileMatches && fileMatches.length > 0 ? { fileMatches } : {}),
        availability: truncated ? { state: 'partial', reason: 'truncated' } : { state: 'ready' },
        truncated,
      };
    },
  };
}
