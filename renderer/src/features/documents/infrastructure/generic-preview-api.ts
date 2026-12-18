import {
  GenericFilePreviewError,
  type GenericFilePreviewPort,
} from '@/features/documents/application/ports';
import type { GenericFilePreview } from '@/features/documents/domain/generic-preview';
import { request, type TransportFailure } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import {
  documentTextSourceFailureSchema,
  genericFilePreviewResponseSchema,
} from '@/protocols/http/files';

import { filePreviewFailure, filePreviewPath, unavailablePreview } from './file-preview-request';

/** Two refusals the shared ladder cannot see: a format that belongs to a
 *  dedicated viewer, and a folder the server names in the body. */
function previewFailure(failure: TransportFailure): GenericFilePreviewError | null {
  if (failure.response.status === 415) {
    return new GenericFilePreviewError(
      'not-generic',
      'This file belongs to a format-specific viewer.',
      failure.serverMessage === null ? undefined : { cause: new Error(failure.serverMessage) },
    );
  }
  return filePreviewFailure(failure, GenericFilePreviewError);
}

function mapPreview(body: PreviewResponse, expectedName: string): GenericFilePreview {
  if (body.name !== expectedName) {
    throw new GenericFilePreviewError(
      'invalid-response',
      'The file preview returned an invalid response.',
    );
  }
  if (body.kind === 'spreadsheet') {
    return {
      kind: 'spreadsheet',
      name: body.name,
      size: body.size,
      version: body.version,
      workbook: body.workbook,
    };
  }
  if (body.kind === 'text') {
    return {
      content: body.content,
      kind: 'text',
      name: body.name,
      size: body.size,
      ...(body.version ? { version: body.version } : {}),
    };
  }
  return unavailablePreview(body);
}

type PreviewResponse = ReturnType<typeof genericFilePreviewResponseSchema.parse>;

export function createGenericFilePreviewAdapter(client: HttpClient): GenericFilePreviewPort {
  return {
    async load(source, signal, view) {
      const path = filePreviewPath(
        source,
        '/api/file-preview',
        '/preview',
        () => new GenericFilePreviewError('unavailable', 'The file identity is invalid.'),
      );
      const suffix = view
        ? (path.includes('?') ? '&' : '?') + new URLSearchParams({ view: JSON.stringify(view) })
        : '';
      return mapPreview(
        await request(client, {
          error: GenericFilePreviewError,
          failure: previewFailure,
          failureSchema: documentTextSourceFailureSchema,
          path: path + suffix,
          schema: genericFilePreviewResponseSchema,
          signal,
        }),
        source.path,
      );
    },
  };
}
