import type { TransportFailure } from '@/platform/http/classify';
import {
  documentTextSourceFailureSchema,
  documentTextSourceRequestSchema,
} from '@/protocols/http/files';
import { externalFileToken } from '@/shared/domain/external-source';
import type { FeatureError, FeatureErrorClass } from '@/shared/domain/feature-error';
import type { SourceReference } from '@/shared/domain/source-reference';
import { encodePathSegments } from '@/shared/utils/file-path';

import { externalFileRoute } from './external-file-api';

export function filePreviewFailure<Extra extends string>(
  failure: TransportFailure,
  ErrorClass: FeatureErrorClass<Extra | 'missing'>,
): FeatureError<Extra | 'missing'> | null {
  const body = documentTextSourceFailureSchema.safeParse(failure.response.body);
  const cause =
    failure.serverMessage === null ? undefined : { cause: new Error(failure.serverMessage) };
  if (body.success && (body.data.code === 'FOLDER_UNAVAILABLE' || body.data.code === 'NO_FOLDER')) {
    return new ErrorClass(
      'scope-lost',
      "The file's project is no longer available in this window.",
      cause,
    );
  }
  return failure.response.status === 404
    ? new ErrorClass('missing', 'The source file is missing.', cause)
    : null;
}

export function filePreviewPath(
  source: SourceReference,
  projectRoute: string,
  externalRoute: string,
  invalidSource: () => Error,
): string {
  const token = externalFileToken(source);
  if (token) return externalFileRoute(token, externalRoute);
  const identity = documentTextSourceRequestSchema.safeParse(source);
  if (!identity.success) throw invalidSource();
  const query = new URLSearchParams({ folder: identity.data.folderPath });
  return projectRoute + '/' + encodePathSegments(identity.data.path) + '?' + query;
}

export function unavailablePreview<Kind extends string>(body: {
  kind: Kind;
  name: string;
  message?: string | undefined;
  size?: number | undefined;
}): { kind: Kind; name: string; message?: string; size?: number } {
  return {
    kind: body.kind,
    name: body.name,
    ...(body.message ? { message: body.message } : {}),
    ...(body.size === undefined ? {} : { size: body.size }),
  };
}
