import { PptxPreviewError, type PptxPreviewPort } from '@/features/documents/application/ports';
import type { PptxPreview } from '@/features/documents/domain/pptx-preview';
import { request, type TransportFailure } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import {
  documentTextSourceFailureSchema,
  documentTextSourceRequestSchema,
  pptxPreviewResponseSchema,
} from '@/protocols/http/files';
import { externalFileToken } from '@/shared/domain/external-source';
import type { SourceReference } from '@/shared/domain/source-reference';
import { encodePathSegments } from '@/shared/utils/file-path';

import { externalFileRoute } from './external-file-api';

const SCOPE_LOST = "The file's project is no longer available in this window.";

function previewFailure({
  response,
  serverMessage,
}: TransportFailure): PptxPreviewError | null {
  const failure = documentTextSourceFailureSchema.safeParse(response.body);
  const cause = serverMessage === null ? undefined : { cause: new Error(serverMessage) };
  return failure.success &&
    (failure.data.code === 'FOLDER_UNAVAILABLE' || failure.data.code === 'NO_FOLDER')
    ? new PptxPreviewError('scope-lost', SCOPE_LOST, cause)
    : response.status === 404
      ? new PptxPreviewError('missing', 'The source file is missing.', cause)
      : null;
}

type PreviewResponse = ReturnType<typeof pptxPreviewResponseSchema.parse>;

function mapPreview(body: PreviewResponse, expectedName: string): PptxPreview {
  if (body.name !== expectedName) {
    throw new PptxPreviewError(
      'invalid-response',
      'The presentation preview returned an invalid response.',
    );
  }
  if (body.kind === 'pptx') {
    return {
      kind: 'pptx',
      name: body.name,
      size: body.size,
      version: body.version,
      presentation: body.presentation,
    };
  }
  return {
    kind: body.kind,
    name: body.name,
    ...(body.message ? { message: body.message } : {}),
    ...(body.size === undefined ? {} : { size: body.size }),
  };
}

function previewPath(source: SourceReference): string {
  const token = externalFileToken(source);
  if (token) return externalFileRoute(token, '/pptx');
  const identity = documentTextSourceRequestSchema.safeParse(source);
  if (!identity.success) {
    throw new PptxPreviewError('unavailable', 'The file identity is invalid.');
  }
  const query = new URLSearchParams({ folder: identity.data.folderPath });
  return `/api/file-pptx/${encodePathSegments(identity.data.path)}?${query}`;
}

export function createPptxPreviewAdapter(
  client: HttpClient,
  serverOrigin: string,
): PptxPreviewPort {
  const origin = new URL(serverOrigin);
  return {
    async load(source, signal) {
      return mapPreview(
        await request(client, {
          error: PptxPreviewError,
          failure: previewFailure,
          failureSchema: documentTextSourceFailureSchema,
          path: previewPath(source),
          schema: pptxPreviewResponseSchema,
          signal,
        }),
        source.path,
      );
    },
    mediaUrl(source, entry, version) {
      const token = externalFileToken(source);
      const url = token
        ? new URL(`/asset/__external/${encodeURIComponent(token)}/pptx-media`, origin)
        : new URL(
            `/asset/__pptx-media/__folder/${encodeURIComponent(encodeURIComponent(source.folderPath))}/${encodePathSegments(source.path)}`,
            origin,
          );
      url.searchParams.set('entry', entry);
      url.searchParams.set('v', version);
      return url.href;
    },
  };
}
