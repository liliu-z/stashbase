/** HTTP adapter for reading document binary assets, preview images, and text sources. */
import {
  DocumentAssetError,
  ImagePreviewError,
  type DocumentAssetPort,
} from '@/features/documents/application/ports';
import { documentViewerFormat } from '@/features/documents/domain/document-format';
import { send } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import { documentTextSourceRequestSchema } from '@/protocols/http/files';
import { externalFileToken } from '@/shared/domain/external-source';
import { encodePathSegments } from '@/shared/utils/file-path';

import { externalAssetPath, externalFileRoute } from './external-file-api';

type FetchRequest = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function assetPath(prefix: '/asset', folderPath: string, entryPath: string): string {
  const folder = encodeURIComponent(encodeURIComponent(folderPath));
  return `${prefix}/__folder/${folder}/${encodePathSegments(entryPath)}`;
}

async function readServerErrorCode(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json();
    if (body && typeof body === 'object' && typeof (body as { code?: unknown }).code === 'string') {
      return (body as { code: string }).code;
    }
  } catch {
    // Non-JSON error bodies fall back to HTTP status classification.
  }
  return null;
}

function classifyImagePreviewError(status: number, code: string | null): ImagePreviewError {
  if (code === 'HEIC_CODEC_MISSING' || status === 501) {
    return new ImagePreviewError('missing-codec', 'HEIC codec unavailable.');
  }
  if (code === 'HEIC_CORRUPT' || status === 422) {
    return new ImagePreviewError('corrupt', 'HEIC image is corrupted.');
  }
  if (code === 'HEIC_TOO_LARGE' || status === 413) {
    return new ImagePreviewError('too-large', 'HEIC image exceeds preview limits.');
  }
  if (code === 'HEIC_DECODE_TIMEOUT' || status === 504) {
    return new ImagePreviewError('timeout', 'HEIC image decode timed out.');
  }
  if (status === 404) return new ImagePreviewError('missing', 'The source file is missing.');
  if (status === 410) return new ImagePreviewError('scope-lost', 'The project scope was lost.');
  if (status === 401 || status === 403) {
    return new ImagePreviewError('unauthorized', 'Window cannot access this file.');
  }
  return new ImagePreviewError('unavailable', `Image preview failed (HTTP ${status}).`);
}

export function createDocumentAssetAdapter(
  client: HttpClient,
  serverOrigin: string,
  fetchRequest: FetchRequest = fetch,
): DocumentAssetPort {
  const origin = new URL(serverOrigin);
  // The version lives in a response header, so the success body is the
  // adapter's own business and only the failure ladder is shared.
  const assetInfo = async (path: string, signal: AbortSignal, html = false) => {
    const response = await send(client, {
      error: DocumentAssetError,
      failure: ({ response: refused }) => {
        if (refused.status === 404)
          return new DocumentAssetError('missing', 'The source file is missing.');
        // HEAD responses have no body. HTML is the decoded asset format.
        if (html && refused.status === 415)
          return new DocumentAssetError(
            'unsupported-encoding',
            'The HTML encoding is unsupported.',
          );
        return null;
      },
      method: 'HEAD',
      path,
      signal,
    });
    const version = response.headers?.['x-stashbase-file-version'];
    if (!version) {
      throw new DocumentAssetError(
        'invalid-response',
        'The file preview returned an invalid version.',
      );
    }
    const encoding = response.headers?.['x-stashbase-file-encoding'];
    return { version, ...(encoding ? { encoding } : {}) };
  };
  return {
    assetUrl(source) {
      if (externalFileToken(source)) return null;
      const request = documentTextSourceRequestSchema.safeParse(source);
      if (!request.success) return null;
      return new URL(assetPath('/asset', request.data.folderPath, request.data.path), origin).href;
    },
    async load(source, signal) {
      const token = externalFileToken(source);
      if (token) {
        const { version } = await assetInfo(externalFileRoute(token), signal);
        const url = new URL(externalAssetPath(token, source), origin);
        url.searchParams.set('v', version);
        return { kind: 'source', url: url.href, version };
      }
      const request = documentTextSourceRequestSchema.safeParse(source);
      if (!request.success) {
        throw new DocumentAssetError('unavailable', 'The file identity is invalid.');
      }
      const query = new URLSearchParams({ folder: request.data.folderPath });
      const format = documentViewerFormat(request.data.path);
      const { version, encoding } = await assetInfo(
        `/api/files/${encodePathSegments(request.data.path)}?${query}`,
        signal,
        format === 'html',
      );
      const url = new URL(assetPath('/asset', request.data.folderPath, request.data.path), origin);
      url.searchParams.set('v', version);
      if (format !== 'docx' && format !== 'audio') {
        return { kind: 'source', url: url.href, version, ...(encoding ? { encoding } : {}) };
      }
      if (format === 'audio') return { kind: 'media', url: url.href, version };
      return { kind: 'docx', url: url.href, version };
    },
    async loadImagePreview(url, signal) {
      let response: Response;
      try {
        response = await fetchRequest(url, { signal });
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        throw new ImagePreviewError('unavailable', 'The image preview request failed.', {
          cause: error,
        });
      }
      if (!response.ok) {
        const code = await readServerErrorCode(response);
        throw classifyImagePreviewError(response.status, code);
      }
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (!contentType.startsWith('image/')) {
        throw new ImagePreviewError('invalid-response', 'The image preview was not an image.');
      }
      try {
        return await response.blob();
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        throw new ImagePreviewError(
          'invalid-response',
          'The image preview bytes could not be read.',
          {
            cause: error,
          },
        );
      }
    },
  };
}
