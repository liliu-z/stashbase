/**
 * Direct keyword retrieval over project files.
 *
 * Keyword search (`grep.ts`) walks the owning project folder once to collect
 * both visible filename matches (when requested) and searchable content
 * matches without an index. Permission/sensitivity filtering runs before
 * `topK` allocation, and bounded Agent/MCP queries allocate `topK` round-robin
 * across matching files so one high-frequency file cannot starve others.
 */
import { spreadsheetColumnLabel } from '../spreadsheet-preview.ts';
import type { KeywordHitFile, ProjectFileMatch, SearchHit } from '../../shared/search-results.ts';
import type { SearchTypeCategory } from '../../shared/search-types.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { searchExtensionsForTypes } from '../format.ts';
import { grepFolder, type ExactSearchDiagnostics, type ExactSearchOptions } from './grep.ts';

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

interface RetrievalResult {
  /** Filtered file-grouped keyword results directly from `grep`. */
  files: KeywordHitFile[];
  /** Flat round-robin selected hits (capped to `topK` when specified) for Agent/MCP callers. */
  hits: SearchHit[];
  /** Visible project files whose filename or path matches the query. */
  fileMatches?: ProjectFileMatch[];
  skippedUnpreparedCount?: number;
  diagnostics?: ExactSearchDiagnostics;
  truncated: boolean;
}

export interface RetrievalDependencies {
  grep: (
    query: string,
    folderRoot: string,
    opts: ExactSearchOptions,
  ) => Promise<{
    files: KeywordHitFile[];
    fileMatches?: ProjectFileMatch[];
    readLineByMatch?: ReadonlyMap<KeywordHitFile['matches'][number], number>;
    skippedUnpreparedCount?: number;
    diagnostics?: ExactSearchDiagnostics;
    truncated: boolean;
  }>;
}

const productionDependencies: RetrievalDependencies = {
  grep: grepFolder,
};

/** The retrieval module interface shared by UI routes and project/MCP operations. */
export interface Retrieval {
  search(query: RetrievalQuery): Promise<RetrievalResult>;
}

function toSearchHit(
  folderRoot: string,
  file: KeywordHitFile,
  sourcePath: string,
  match: KeywordHitFile['matches'][number],
  index: number,
  readLineByMatch?: ReadonlyMap<KeywordHitFile['matches'][number], number>,
): SearchHit {
  const readLine = readLineByMatch?.get(match);
  return {
    fileName: sourcePath,
    folder: folderRoot,
    path: file.path,
    chunkIndex: index,
    content: match.text,
    heading: match.sheet ?? (match.slide ? `Slide ${match.slide}` : ''),
    ...(match.sheet && !readLine ? {} : { startLine: readLine ?? match.line }),
    ...(match.sheet && match.column ? { range: spreadsheetColumnLabel(match.column - 1) + match.line } : {}),
    ...(match.pdfPage == null ? {} : { pdfPage: match.pdfPage }),
    ...(match.slide == null ? {} : { slide: match.slide }),
    ...(match.sheet == null ? {} : { sheet: match.sheet, sheetRow: match.line }),
    ...(match.timestampMs == null ? {} : { timestampMs: match.timestampMs }),
    score: 0,
  };
}

/**
 * Selects up to `limit` flat `SearchHit` entries across `files`.
 * When `limit` is set, allocates round-robin (1st hit from every file, then
 * 2nd hit from every file, etc.) so one dense file never crowds out other
 * matching files in bounded Agent/MCP results.
 */
function selectSearchHits(
  files: readonly KeywordHitFile[],
  folderRoot: string,
  limit: number | undefined,
  readLineByMatch?: ReadonlyMap<KeywordHitFile['matches'][number], number>,
): { hits: SearchHit[]; totalAvailable: number } {
  let totalAvailable = 0;
  for (const file of files) totalAvailable += file.matches.length;

  const rootAbs = filesystemPath.absolute(folderRoot);
  if (limit == null) {
    const hits: SearchHit[] = [];
    for (const file of files) {
      const sourcePath = filesystemPath.absolute(file.path, rootAbs);
      for (const match of file.matches) {
        hits.push(toSearchHit(rootAbs, file, sourcePath, match, hits.length, readLineByMatch));
      }
    }
    return { hits, totalAvailable };
  }

  const resolvedPaths = files.map((file) => filesystemPath.absolute(file.path, rootAbs));
  const hits: SearchHit[] = [];
  for (let round = 0; hits.length < limit; round += 1) {
    let added = false;
    for (let fileIndex = 0; fileIndex < files.length && hits.length < limit; fileIndex += 1) {
      const file = files[fileIndex]!;
      const match = file.matches[round];
      if (!match) continue;
      hits.push(toSearchHit(rootAbs, file, resolvedPaths[fileIndex]!, match, hits.length, readLineByMatch));
      added = true;
    }
    if (!added) break;
  }
  return { hits, totalAvailable };
}

export function createRetrieval(overrides: Partial<RetrievalDependencies> = {}): Retrieval {
  const deps: RetrievalDependencies = {
    ...productionDependencies,
    ...overrides,
  };
  return {
    async search(query) {
      const text = query.query.trim();
      if (!text) throw new Error('query required');
      const extensions = searchExtensionsForTypes(query.types ?? []) ?? undefined;
      const limit = query.topK == null ? undefined : Math.max(1, Math.floor(query.topK));
      const result = await deps.grep(text, query.folderRoot, {
        caseStrict: query.caseStrict === true,
        wholeWord: query.wholeWord === true,
        pathPrefix: query.pathPrefix,
        extensions,
        ...(query.excludePath ? { excludePath: query.excludePath } : {}),
        ...(query.includeFileMatches
          ? { includeFileMatches: true, fileMatchLimit: limit == null ? 20 : Math.min(limit, 20) }
          : {}),
        ...(query.signal ? { signal: query.signal } : {}),
      });
      const filteredFiles = query.excludePath
        ? result.files.filter((file) => !query.excludePath!(filesystemPath.absolute(file.path, query.folderRoot)))
        : result.files;
      const filteredFileMatches = query.excludePath && result.fileMatches
        ? result.fileMatches.filter((match) => !query.excludePath!(match.fileName))
        : result.fileMatches;
      const { hits, totalAvailable } = selectSearchHits(filteredFiles, query.folderRoot, limit, result.readLineByMatch);
      const truncated = result.truncated || hits.length < totalAvailable;
      return {
        files: filteredFiles,
        hits,
        ...(filteredFileMatches && filteredFileMatches.length > 0 ? { fileMatches: filteredFileMatches } : {}),
        ...(result.skippedUnpreparedCount ? { skippedUnpreparedCount: result.skippedUnpreparedCount } : {}),
        ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
        truncated,
      };
    },
  };
}
