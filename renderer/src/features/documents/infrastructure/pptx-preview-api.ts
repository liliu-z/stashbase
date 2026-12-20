import { PptxPreviewError, type PptxPreviewPort } from '@/features/documents/application/ports';
import type { PptxPreview } from '@/features/documents/domain/pptx-preview';
import { request, type TransportFailure } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import { documentTextSourceFailureSchema, pptxPreviewResponseSchema } from '@/protocols/http/files';
import { externalFileToken } from '@/shared/domain/external-source';
import { encodePathSegments } from '@/shared/utils/file-path';

import { filePreviewFailure, filePreviewPath, unavailablePreview } from './file-preview-request';

function previewFailure(failure: TransportFailure): PptxPreviewError | null {
  return filePreviewFailure(failure, PptxPreviewError);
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
  return unavailablePreview(body);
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
          path: filePreviewPath(
            source,
            '/api/file-pptx',
            '/pptx',
            () => new PptxPreviewError('unavailable', 'The file identity is invalid.'),
          ),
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
