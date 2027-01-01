/**
 * Host-side operations over the user's authorized project.
 *
 * This is the semantic seam shared by the local HTTP routes and MCP. It owns
 * source identity, project membership, preparation readiness, and operation
 * errors; transports only parse and serialize requests.
 */
import {
  normalizeProjectSearchScope,
  routeError,
} from '../project-file-access.ts';
import { listProjectDirectory } from '../project-directory.ts';
import type { ProjectReadWindow } from '../../shared/project-files.ts';
import { readProjectFile } from '../project-file-reader.ts';
import {
  deleteProjectFile,
  editProjectFile,
  moveProjectFile,
  writeProjectFile,
} from '../project-file-mutations.ts';
import { getProjectInfo, type ProjectInfo } from '../project-info.ts';
import { createProjectFolder } from '../agent-projects.ts';
import { createProjectInteractiveNote } from '../interactive-note.ts';
import { errorMessage } from '../log.ts';
import { filesystemPath } from '../filesystem-path.ts';
import {
  createRetrieval,
  type Retrieval,
} from '../retrieval/index.ts';
import { attributedRequestSession } from '../agent-session-registry.ts';
import type { ProjectFileMatch, ProjectKeywordFile, SearchHit } from '../../shared/search-results.ts';
import { MAX_EXACT_SEARCH_QUERY_CHARS } from '../../shared/protocols/http/search.ts';
import { ProjectOperationError } from './errors.ts';
import type { SearchTypeCategory } from '../../shared/search-types.ts';
import { telemetry } from '../telemetry.ts';
import { projectFileOperationOrigin, currentProjectDiagnosticScope } from '../project-request-scope.ts';
import { isSensitiveAgentReadPath } from '../agent-file-permissions.ts';
import type { TelemetryEvent } from '../../shared/protocols/http/telemetry.ts';

export { ProjectOperationError } from './errors.ts';

export interface ProjectOperations {
  info(): Promise<ProjectInfo>;
  search(input: {
    query: string;
    topK?: number;
    folder?: string;
    pathPrefix?: string;
    types?: readonly SearchTypeCategory[];
    caseStrict?: boolean;
    wholeWord?: boolean;
    /** Transport attribution, never model-controlled tool arguments. */
    agentSessionId?: string;
    windowId?: string;
  }, signal?: AbortSignal): Promise<{
    folder: string;
    hits: SearchHit[];
    fileMatches?: ProjectFileMatch[];
    skippedUnpreparedCount?: number;
    skippedUnsupportedCount?: number;
    sampleSkippedPaths?: Array<{ path: string; reason: string }>;
    truncated?: boolean;
    truncatedBy?: string;
  }>;
  /** Keyword search over one explicit or attributed Folder. */
  keywordSearch(input: {
    query: string;
    caseStrict?: boolean;
    wholeWord?: boolean;
    folder?: string;
    pathPrefix?: string;
  }, signal?: AbortSignal): Promise<{
    files: ProjectKeywordFile[];
    skippedUnpreparedCount?: number;
    totalMatches: number;
    truncated: boolean;
  }>;
  /** Explicitly create and register a project without changing any conversation. */
  createProject(input: { name: unknown; location?: unknown }): Promise<unknown>;
  createInteractiveNote(input: { path: unknown; name?: unknown }): Promise<unknown>;
  listDirectory(path?: unknown, signal?: AbortSignal): Promise<unknown>;
  read(path: unknown, range?: ProjectReadWindow, signal?: AbortSignal): Promise<unknown>;
  write(input: { path: unknown; content: unknown; baseVersion?: string; overwrite?: boolean }): Promise<unknown>;
  edit(input: { path: unknown; oldText: unknown; newText: unknown; replaceAll?: boolean; baseVersion?: string }): Promise<unknown>;
  move(input: { path: unknown; newPath: unknown; cascade?: boolean }): Promise<unknown>;
  delete(path: unknown): Promise<unknown>;
}

export interface ProjectOperationsDependencies {
  getProjectInfo: () => ProjectInfo;
  normalizeSearchScope: typeof normalizeProjectSearchScope;
  retrieval: Retrieval;
  createProject: typeof createProjectFolder;
  createInteractiveNote: typeof createProjectInteractiveNote;
  listDirectory: typeof listProjectDirectory;
  read: typeof readProjectFile;
  write: typeof writeProjectFile;
  edit: typeof editProjectFile;
  move: typeof moveProjectFile;
  delete: typeof deleteProjectFile;
  scopedTelemetry: typeof telemetry.scoped;
  fileOperationOrigin: typeof projectFileOperationOrigin;
}

const productionDependencies: ProjectOperationsDependencies = {
  getProjectInfo,
  normalizeSearchScope: normalizeProjectSearchScope,
  retrieval: createRetrieval(),
  createProject: createProjectFolder,
  createInteractiveNote: createProjectInteractiveNote,
  listDirectory: listProjectDirectory,
  read: readProjectFile,
  write: writeProjectFile,
  edit: editProjectFile,
  move: moveProjectFile,
  delete: deleteProjectFile,
  scopedTelemetry: () => telemetry.scoped(),
  fileOperationOrigin: projectFileOperationOrigin,
};

/** Build the deep project module. Tests may replace only the dependencies they exercise. */
export function createProjectOperations(
  overrides: Partial<ProjectOperationsDependencies> = {},
): ProjectOperations {
  const deps = { ...productionDependencies, ...overrides };
  type FileOperation = Extract<TelemetryEvent, { event: 'project_file_operation' }>;
  const fileOperation = async <T>(
    operation: FileOperation['operation'],
    work: () => Promise<T>,
    changed?: (result: T) => boolean,
    signal?: AbortSignal,
  ): Promise<T> => {
    // Capture the initiating identity and caller before file I/O can yield.
    const record = deps.scopedTelemetry();
    const origin = deps.fileOperationOrigin();
    try {
      const result = await asProjectOperation(work);
      record({ event: 'project_file_operation', operation, ...origin, outcome: 'success',
        ...(changed ? { changed: changed(result) } : {}) });
      return result;
    } catch (error) {
      if (!signal?.aborted) {
        record({ event: 'project_file_operation', operation, ...origin,
          outcome: error instanceof ProjectOperationError && (error.code === 'FILE_CHANGED' || error.code === 'FILE_EXISTS') ? 'conflict' : 'failed' });
      }
      throw error;
    }
  };
  const recordSearchObservation = (input: {
    origin: 'agent' | 'mcp' | 'ui' | 'http';
    runtime?: Extract<TelemetryEvent, { event: 'project_search_observed' }>['runtime'];
    turnId?: string;
    folderRoot: string;
    pathPrefix?: string;
    elapsedMs: number;
    matchedFiles: number;
    totalMatches: number;
    fileNameMatches: number;
    truncated: boolean;
    diagnostics?: Awaited<ReturnType<Retrieval['search']>>['diagnostics'];
  }): void => {
    const skippedTotal = input.diagnostics?.skippedUnpreparedTotal ?? 0;
    if (input.totalMatches > 0 && skippedTotal === 0 && !input.truncated) return;
    const other = input.diagnostics?.skippedOther;
    const compactOther = other && (
      other.too_large > 0 || other.decode_error > 0 || other.empty_file > 0
      || other.unsupported_files > 0
    )
      ? {
          ...(other.too_large > 0 ? { too_large: other.too_large } : {}),
          ...(other.decode_error > 0 ? { decode_error: other.decode_error } : {}),
          ...(other.empty_file > 0 ? { empty_file: other.empty_file } : {}),
          ...(other.unsupported_files > 0 ? { unsupported_files: other.unsupported_files } : {}),
        }
      : undefined;
    const byReason = input.diagnostics?.skippedByReason;
    const hasReasons = byReason && Object.keys(byReason).length > 0;
    const samples = input.diagnostics?.sampleSkippedPaths;
    const relativePrefix = input.pathPrefix
      ? filesystemPath.relative(input.folderRoot, input.pathPrefix) ?? undefined
      : undefined;
    deps.scopedTelemetry()({
      event: 'project_search_observed',
      origin: input.origin,
      ...(input.runtime ? { runtime: input.runtime } : {}),
      ...(input.turnId ? { turn_id: input.turnId } : {}),
      folder_path: filesystemPath.absolute(input.folderRoot),
      ...(relativePrefix ? { path_prefix: relativePrefix } : {}),
      elapsed_ms: Math.max(0, Math.round(input.elapsedMs)),
      scanned_files: input.diagnostics?.scannedFiles ?? 0,
      matched_files: input.matchedFiles,
      total_matches: input.totalMatches,
      file_name_matches: input.fileNameMatches,
      truncated: input.truncated,
      ...(input.diagnostics?.truncatedBy ? { truncated_by: input.diagnostics.truncatedBy } : {}),
      skipped_unprepared_total: skippedTotal,
      ...(hasReasons ? { skipped_by_reason: byReason } : {}),
      ...(compactOther ? { skipped_other: compactOther } : {}),
      ...(samples && samples.length > 0 ? { sample_skipped_paths: samples } : {}),
    });
  };
  return {
    info: async () => deps.getProjectInfo(),

    search({
      query,
      topK = 8,
      folder,
      pathPrefix,
      types,
      caseStrict,
      wholeWord,
      agentSessionId,
      windowId,
    }, signal) {
      return fileOperation('search', async () => {
        const trimmedQuery = query.trim();
        if (!trimmedQuery) throw routeError('query required', 400);
        if (folder != null && typeof folder !== 'string') throw routeError('folder must be a string', 400);
        if (pathPrefix != null && typeof pathPrefix !== 'string') throw routeError('path_prefix must be a string', 400);
        folder = folder?.trim() ? folder : undefined;
        // Scope must come from caller identity, never the app-wide sole active
        // turn: an unrelated external MCP client may search concurrently.
        const session = attributedRequestSession(agentSessionId, windowId);
        if (!session && (agentSessionId != null || (windowId != null && !folder))) {
          throw routeError('search session is no longer available or is ambiguous', 409);
        }
        const defaultFolder = session?.boundFolder() ?? undefined;
        if (session && !defaultFolder) {
          throw routeError('Open a project before searching its files.', 400, 'FOLDER_REQUIRED');
        }
        const scope = await deps.normalizeSearchScope(folder || defaultFolder, pathPrefix);
        if (defaultFolder && !filesystemPath.equal(scope.folderRoot, defaultFolder)) {
          throw routeError('Search must stay in the conversation project.', 403, 'PROJECT_SCOPE_MISMATCH');
        }
        const excludePath = session ? isSensitiveAgentReadPath : undefined;
        const startedAt = performance.now();
        const result = await deps.retrieval.search({
          query: trimmedQuery,
          topK,
          folderRoot: scope.folderRoot,
          pathPrefix: scope.pathPrefix,
          types,
          caseStrict,
          wholeWord,
          includeFileMatches: true,
          ...(excludePath ? { excludePath } : {}),
          ...(signal ? { signal } : {}),
        });
        const hits = excludePath
          ? result.hits.filter((hit) => !excludePath(hit.fileName))
          : result.hits;
        const fileMatches = excludePath && result.fileMatches
          ? result.fileMatches.filter((match) => !excludePath(match.fileName))
          : result.fileMatches;
        const origin = deps.fileOperationOrigin();
        recordSearchObservation({
          origin: origin.origin,
          runtime: origin.runtime,
          folderRoot: scope.folderRoot,
          pathPrefix: scope.pathPrefix,
          elapsedMs: performance.now() - startedAt,
          matchedFiles: result.files.length,
          totalMatches: hits.length,
          fileNameMatches: fileMatches?.length ?? 0,
          truncated: result.truncated,
          diagnostics: result.diagnostics,
        });
        const truncatedBy = result.truncated
          ? (result.diagnostics?.truncatedBy ?? 'top_k')
          : undefined;
        const sampleSkippedPaths = result.diagnostics?.sampleSkippedPaths;
        const skippedUnsupportedCount = result.diagnostics?.skippedOther.unsupported_files ?? 0;
        return {
          folder: scope.folderRoot,
          hits,
          ...(fileMatches && fileMatches.length > 0 ? { fileMatches } : {}),
          ...(result.skippedUnpreparedCount ? { skippedUnpreparedCount: result.skippedUnpreparedCount } : {}),
          ...(skippedUnsupportedCount > 0 ? { skippedUnsupportedCount } : {}),
          ...(sampleSkippedPaths && sampleSkippedPaths.length > 0 ? { sampleSkippedPaths } : {}),
          ...(result.truncated ? { truncated: true } : {}),
          ...(truncatedBy ? { truncatedBy } : {}),
        };
      }, undefined, signal);
    },

    async keywordSearch({ query, caseStrict, wholeWord, folder, pathPrefix }, signal) {
      const trimmedQuery = query.trim();
      if (!trimmedQuery) throw routeError('query required', 400);
      if (trimmedQuery.length > MAX_EXACT_SEARCH_QUERY_CHARS) {
        throw routeError(
          `query must be at most ${MAX_EXACT_SEARCH_QUERY_CHARS} characters`,
          400,
          'QUERY_TOO_LONG',
        );
      }
      const scope = await deps.normalizeSearchScope(folder, pathPrefix);
      const excludePath = currentProjectDiagnosticScope().runtime ? isSensitiveAgentReadPath : undefined;
      const startedAt = performance.now();
      const result = await deps.retrieval.search({
        query: trimmedQuery,
        folderRoot: scope.folderRoot,
        pathPrefix: scope.pathPrefix,
        caseStrict: caseStrict === true,
        wholeWord: wholeWord === true,
        ...(excludePath ? { excludePath } : {}),
        ...(signal ? { signal } : {}),
      });
      const files = result.files.map((file) => ({ ...file, folder: scope.folderRoot }));
      const totalMatches = files.reduce((total, file) => total + file.totalMatches, 0);
      recordSearchObservation({
        origin: 'ui',
        folderRoot: scope.folderRoot,
        pathPrefix: scope.pathPrefix,
        elapsedMs: performance.now() - startedAt,
        matchedFiles: files.length,
        totalMatches,
        fileNameMatches: 0,
        truncated: result.truncated,
        diagnostics: result.diagnostics,
      });
      return {
        files,
        ...(result.skippedUnpreparedCount ? { skippedUnpreparedCount: result.skippedUnpreparedCount } : {}),
        totalMatches,
        truncated: result.truncated,
      };
    },

    createProject: (input) => asProjectOperation(() => deps.createProject(input)),

    listDirectory: (path) => fileOperation('list', () => deps.listDirectory(path)),
    read: (path, range, signal) => fileOperation('read', () => deps.read(path, range, signal)),
    createInteractiveNote: (input) => asProjectOperation(() => deps.createInteractiveNote(input)),
    write: ({ path, content, baseVersion, overwrite }) => fileOperation('write', () => {
      if (typeof content !== 'string') throw routeError('content (string) required', 400, 'INVALID_ARGUMENTS');
      return deps.write(path, content, { baseVersion, ...(overwrite === true ? { overwrite: true } : {}) });
    }, (result) => result.changed),
    edit: ({ path, oldText, newText, replaceAll, baseVersion }) => fileOperation('edit', () => {
      if (typeof oldText !== 'string') throw routeError('old_text (string) required', 400, 'INVALID_ARGUMENTS');
      if (typeof newText !== 'string') throw routeError('new_text (string) required', 400, 'INVALID_ARGUMENTS');
      return deps.edit(path, oldText, newText, { replaceAll, baseVersion });
    }, (result) => result.changed),
    // Agents move the same ordinary files Files can, as they already delete them.
    move: ({ path, newPath, cascade }) => fileOperation('move', () => deps.move(path, newPath, { cascade, allowOpaque: true })),
    delete: (path) => fileOperation('delete', () => deps.delete(path)),
  };
}

async function asProjectOperation<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error: unknown) {
    if (error instanceof ProjectOperationError) throw error;
    if (error instanceof Error && error.name === 'AbortError') throw error;
    const code = typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code
      : undefined;
    if (code === 'ENAMETOOLONG') {
      throw new ProjectOperationError(
        'file path is too long for this filesystem',
        400,
        'PATH_TOO_LONG',
        { cause: error },
      );
    }
    const status = typeof (error as { status?: unknown })?.status === 'number'
      ? (error as { status: number }).status
      : code === 'FILE_CHANGED' || code === 'FILE_EXISTS' ? 409 : 500;
    const wrapped = new ProjectOperationError(errorMessage(error), status, code, { cause: error });
    if (error && typeof error === 'object' && 'currentVersion' in error) Object.assign(wrapped, { currentVersion: error.currentVersion });
    throw wrapped;
  }
}
