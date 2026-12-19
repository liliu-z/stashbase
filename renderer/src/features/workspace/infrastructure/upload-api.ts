/** HTTP adapter for project file/folder imports: multipart upload, naming
 *  conflict preflight, and desktop local-path inspection and disk copy. */
import {
  FilesError,
  type ImportConflict,
  type LocalImportInspectResult,
  type LocalImportResult,
  type UploadPort,
  type UploadResult,
} from '@/features/workspace/application/ports';
import type { ErrorReporter } from '@/platform/error-reporting';
import { classifyResponse } from '@/platform/http/classify';
import {
  multipartRequestHeaders,
  probeUnreadableFiles,
  summarizeUploadFiles,
} from '@/platform/http/multipart-diagnostics';
import { HTTP_REQUEST_ID_HEADER } from '@/protocols/http/request-diagnostics';
import { errorDiagnostic } from '@/protocols/http/telemetry';

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface UploadResponseBody {
  files?: Array<{ error?: unknown; file?: unknown }>;
  code?: unknown;
  error?: unknown;
}

interface ErrorResponseBody {
  code?: unknown;
  error?: unknown;
}

/** Preserve per-file outcomes so retry cannot duplicate successful imports. */
function settledPaths(body: UploadResponseBody | null, count: number): UploadResult {
  if (!body || !Array.isArray(body.files) || body.files.length !== count) {
    throw new FilesError('outcome-unknown', 'The upload returned an invalid response.');
  }
  const paths: string[] = [];
  const refused: number[] = [];
  body.files.forEach((entry, index) => {
    if (typeof entry?.file !== 'string') {
      throw new FilesError('outcome-unknown', 'The upload returned an invalid response.');
    }
    if (typeof entry.error === 'string') refused.push(index);
    else paths.push(entry.file);
  });
  return { paths, refused };
}

function throwUploadStatusError(response: Response, body: ErrorResponseBody | null): never {
  const folderGone = body?.code === 'FOLDER_NOT_FOUND' || body?.code === 'NO_FOLDER';
  const kind = folderGone
    ? 'scope-lost'
    : body?.code === 'FILE_EXISTS' || body?.code === 'KIND_MISMATCH'
      ? 'conflict'
      : classifyResponse({ body, status: response.status });
  throw new FilesError(kind, typeof body?.error === 'string' ? body.error : 'The import failed.');
}

/** Multipart and local-path import through `/api/upload*`. */
export function createUploadAdapter(
  serverOrigin: string,
  fetchRequest: Fetch = fetch,
  reportError?: ErrorReporter,
  pathForFile?: (file: File) => string | null,
): UploadPort {
  const target = new URL('/api/upload', serverOrigin);
  const preflightTarget = new URL('/api/upload/preflight', serverOrigin);
  const localPreflightTarget = new URL('/api/upload/local-preflight', serverOrigin);
  const localImportTarget = new URL('/api/upload/local-import', serverOrigin);

  async function postJson<T>(
    url: URL,
    payload: unknown,
    signal: AbortSignal,
    label: string,
  ): Promise<T> {
    const requestId = crypto.randomUUID();
    const startedAt = performance.now();
    let response: Response;
    try {
      response = await fetchRequest(url, {
        body: JSON.stringify(payload),
        headers: {
          [HTTP_REQUEST_ID_HEADER]: requestId,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        method: 'POST',
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      reportError?.({ ...errorDiagnostic(error), request_id: requestId }, 'upload', {
        action: label,
        elapsed_ms: Math.max(0, Math.round(performance.now() - startedAt)),
        method: 'POST',
        reason: 'fetch_failed',
        route: url.pathname,
      });
      throw new FilesError('outcome-unknown', 'The import could not reach StashBase.', {
        cause: error,
      });
    }
    let body: (T & ErrorResponseBody) | null = null;
    try {
      body = (await response.json()) as T & ErrorResponseBody;
    } catch {
      body = null;
    }
    if (response.status < 200 || response.status >= 300) {
      throwUploadStatusError(response, body);
    }
    if (!body) {
      throw new FilesError('outcome-unknown', 'The import returned an invalid response.');
    }
    return body;
  }

  return {
    ...(pathForFile ? { pathForFile } : {}),
    async preflightUpload(folderPath, entries, signal, parentPath) {
      const body = await postJson<{ conflicts?: ImportConflict[] }>(
        preflightTarget,
        { dir: parentPath, entries, folder: folderPath },
        signal,
        'upload-preflight',
      );
      return Array.isArray(body.conflicts) ? body.conflicts : [];
    },
    async inspectLocalImport(folderPath, sourcePaths, signal, parentPath) {
      const body = await postJson<LocalImportInspectResult>(
        localPreflightTarget,
        { dir: parentPath, folder: folderPath, sourcePaths },
        signal,
        'local-import-preflight',
      );
      return {
        blocked: Array.isArray(body.blocked) ? body.blocked : [],
        conflicts: Array.isArray(body.conflicts) ? body.conflicts : [],
        warnings: Array.isArray(body.warnings) ? body.warnings : [],
      };
    },
    async importLocalPaths(folderPath, items, signal, parentPath) {
      const body = await postJson<LocalImportResult>(
        localImportTarget,
        { dir: parentPath, folder: folderPath, items },
        signal,
        'local-import',
      );
      return {
        paths: Array.isArray(body.paths) ? body.paths : [],
        skippedSymlinks: typeof body.skippedSymlinks === 'number' ? body.skippedSymlinks : 0,
      };
    },
    async upload(folderPath, files, signal, parentPath, options) {
      const form = new FormData();
      form.set('folder', folderPath);
      if (parentPath) form.set('dir', parentPath);
      for (const name of options?.overwriteNames ?? []) {
        form.append('overwrite', name);
      }
      for (const file of files) {
        form.append('files', new File([file.blob], file.name, { type: file.blob.type }));
        form.append('paths', file.name);
      }
      const summary = summarizeUploadFiles(
        files.map((file) => ({ name: file.name, size: file.blob.size, type: file.blob.type })),
      );
      const requestId = crypto.randomUUID();
      const startedAt = performance.now();
      let response: Response;
      try {
        response = await fetchRequest(target, {
          body: form,
          headers: multipartRequestHeaders(requestId),
          method: 'POST',
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
        const probe = await probeUnreadableFiles(files.map((file) => file.blob));
        const unreadable = probe.unreadable_files > 0;
        reportError?.({ ...errorDiagnostic(error), request_id: requestId }, 'upload', {
          ...summary,
          ...probe,
          action: 'multipart-upload',
          elapsed_ms: elapsedMs,
          method: 'POST',
          reason: unreadable ? 'file_unreadable' : 'fetch_failed',
          route: '/api/upload',
          ...(unreadable ? { severity: 'warning' as const } : {}),
        });
        throw new FilesError('outcome-unknown', 'The upload could not reach StashBase.', {
          cause: error,
        });
      }
      let body: UploadResponseBody | null = null;
      try {
        body = (await response.json()) as UploadResponseBody;
      } catch {
        body = null;
      }
      if (response.status < 200 || response.status >= 300) {
        throwUploadStatusError(response, body);
      }
      try {
        return settledPaths(body, files.length);
      } catch (error) {
        reportError?.(
          {
            ...errorDiagnostic(error),
            request_id: response.headers.get('x-request-id') ?? requestId,
          },
          'upload',
          {
            ...summary,
            action: 'multipart-upload',
            elapsed_ms: Math.max(0, Math.round(performance.now() - startedAt)),
            method: 'POST',
            reason: 'invalid_response',
            route: '/api/upload',
          },
        );
        throw error;
      }
    },
  };
}
