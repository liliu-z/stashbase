/** HTTP adapter for project Publish and account publication management. */
import {
  PublishRequestError,
  type PublishPort,
  type PublishQuotaDimension,
} from '@/features/publish/application/ports';
import type { HttpClient } from '@/platform/http/client';
import {
  publishExecuteResponseSchema,
  publishListResponseSchema,
  publishPreviewSchema,
  publishStatusSchema,
  type PublishAction,
} from '@/protocols/http/publish';

function checkResponse(response: { status: number; body: unknown }): unknown {
  if (response.status >= 400) {
    const body = response.body as { code?: string; exceeded?: unknown } | null;
    const exceeded = Array.isArray(body?.exceeded)
      ? body.exceeded.filter(
          (value): value is PublishQuotaDimension =>
            value === 'publications' ||
            value === 'projects' ||
            value === 'files' ||
            value === 'bytes',
        )
      : undefined;
    throw new PublishRequestError(
      typeof body?.code === 'string' ? body.code : 'local-error',
      exceeded,
    );
  }
  return response.body;
}

export function createPublishAdapter(http: HttpClient): PublishPort {
  const projectRequest = async (
    root: string,
    body: PublishAction,
    signal: AbortSignal,
    scope?: string,
  ) =>
    checkResponse(
      await http.request({
        path: '/api/publish?folder=' + encodeURIComponent(root),
        method: 'POST',
        body: { ...body, ...(scope ? { scope } : {}) },
        signal,
      }),
    );

  const accountRequest = async (body: Record<string, unknown>, signal: AbortSignal) =>
    checkResponse(
      await http.request({
        path: '/api/publish/account',
        method: 'POST',
        body,
        signal,
      }),
    );

  return {
    async status(root, signal, checkChanges = false) {
      return publishStatusSchema.parse(
        await projectRequest(root, { action: 'status', checkChanges }, signal),
      );
    },
    async preview(root, scope, signal) {
      return publishPreviewSchema.parse(
        await projectRequest(root, { action: 'preview' }, signal, scope),
      );
    },
    async publish(root, scope, previewId, title, signal) {
      return publishExecuteResponseSchema.parse(
        await projectRequest(root, { action: 'publish', previewId, title }, signal, scope),
      );
    },
    async cancel(root, signal) {
      await projectRequest(root, { action: 'cancel' }, signal);
    },
    async unpublishProject(root, scope, signal) {
      await projectRequest(root, { action: 'unpublish' }, signal, scope);
    },
    async listPublications(accountGeneration, signal) {
      return publishListResponseSchema.parse(
        await accountRequest({ action: 'list', accountGeneration }, signal),
      );
    },
    async unpublishById(accountGeneration, publicationId, expectedReleaseId, signal) {
      await accountRequest(
        {
          action: 'unpublish',
          accountGeneration,
          publicationId,
          ...(expectedReleaseId ? { expectedReleaseId } : {}),
        },
        signal,
      );
    },
  };
}
