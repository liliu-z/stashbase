/** Local HTTP adapters for scoped Sync and owner sharing. */
import {
  SyncRequestError,
  type SyncQuotaDimension,
  type SyncSettingsPort,
} from '@/features/settings/application/sync-ports';
import type { HttpClient } from '@/platform/http/client';
import {
  syncStatusSchema,
  syncTransferReviewSchema,
  syncSummariesSchema,
  syncPreviewSchema,
  syncUsageSchema,
  quotaProjectionSchema,
  syncPublishedProjectsSchema,
  syncUnpublishReviewSchema,
  syncHistorySchema,
  syncAgentAccessSchema,
  syncAgentReferenceSchema,
  type SyncAction,
} from '@/protocols/http/file-sync';
import {
  shareOwnerStateSchema,
  shareReviewSchema,
  shareOriginalSchema,
  shareLinkSchema,
  shareStoppedSchema,
} from '@/protocols/http/file-sync-share';

function checkResponse(response: { status: number; body: unknown }) {
  if (response.status >= 400) {
    const body = response.body as {
      code?: string;
      exceeded?: unknown;
      projectedUsage?: unknown;
    } | null;
    const exceeded = Array.isArray(body?.exceeded)
      ? body.exceeded.filter(
          (value): value is SyncQuotaDimension =>
            value === 'projects' || value === 'files' || value === 'bytes',
        )
      : undefined;
    throw new SyncRequestError(
      typeof body?.code === 'string' ? body.code : 'local-error',
      exceeded,
      quotaProjectionSchema.safeParse(body?.projectedUsage).data,
    );
  }
  return response.body;
}

export function createSyncSettingsAdapter(http: HttpClient, registered = false): SyncSettingsPort {
  const request = async (root: string, body: SyncAction, signal: AbortSignal, scope?: string) => {
    const response = await http.request({
      path:
        '/api/file-sync' + (registered ? '/project' : '') + '?folder=' + encodeURIComponent(root),
      method: 'POST',
      body: { ...body, ...(scope ? { scope } : {}) },
      signal,
    });
    return checkResponse(response);
  };
  const published = async (body: Record<string, unknown>, signal: AbortSignal) =>
    checkResponse(
      await http.request({ path: '/api/file-sync/published', method: 'POST', body, signal }),
    );
  const share = async (
    target: import('@/features/settings/application/share-ports').ShareTarget,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ) => {
    const response = await http.request({
      path: '/api/file-sync/share',
      method: 'POST',
      body: { ...target, ...body },
      signal,
    });
    // Older local hosts may not expose the owner route at all.
    if (body.action === 'status' && response.status === 404 && !response.body)
      return { available: false, account: '' };
    return checkResponse(response);
  };
  return {
    share: {
      async status(target, signal) {
        return shareOwnerStateSchema.parse(await share(target, { action: 'status' }, signal));
      },
      async review(target, signal, page) {
        return shareReviewSchema.parse(await share(target, { action: 'review', ...page }, signal));
      },
      async read(target, reviewId, file, signal) {
        return shareOriginalSchema.parse(
          await share(
            target,
            {
              action: 'read',
              reviewId,
              path: file.path,
              version: file.version,
            },
            signal,
          ),
        );
      },
      async create(target, action, reviewId, signal) {
        return shareLinkSchema.parse(await share(target, { action, reviewId }, signal));
      },
      async copy(target, generation, signal) {
        return shareLinkSchema.parse(await share(target, { action: 'copy', generation }, signal));
      },
      async stop(target, generation, signal) {
        return shareStoppedSchema.parse(
          await share(target, { action: 'stop', generation }, signal),
        );
      },
    },
    async publishedProjects(accountGeneration, signal) {
      return syncPublishedProjectsSchema.parse(
        await published({ action: 'published-projects', accountGeneration }, signal),
      );
    },
    async unpublishReview(accountGeneration, project, signal) {
      return syncUnpublishReviewSchema.parse(
        await published({ action: 'unpublish-review', accountGeneration, project }, signal),
      );
    },
    async unpublish(accountGeneration, project, reviewId, acknowledgeLoss, signal) {
      await published(
        { action: 'unpublish', accountGeneration, project, reviewId, acknowledgeLoss },
        signal,
      );
    },
    async summaries(signal) {
      const response = await http.request({ path: '/api/file-sync/projects', signal });
      if (response.status >= 400) throw new Error('local-error');
      return syncSummariesSchema.parse(response.body);
    },
    async agentAccess(root, scope, signal) {
      return syncAgentAccessSchema.parse(
        await request(root, { action: 'agent-access' }, signal, scope),
      );
    },
    async setAgentAccess(root, scope, enabled, signal) {
      return syncAgentAccessSchema.parse(
        await request(root, { action: 'set-agent-access', enabled }, signal, scope),
      );
    },
    async agentReference(root, scope, relative, signal) {
      return syncAgentReferenceSchema.parse(
        await request(root, { action: 'agent-reference', relative }, signal, scope),
      ).reference;
    },
    async transferReview(root, scope, signal) {
      return syncTransferReviewSchema.parse(
        await request(root, { action: 'transfer-review' }, signal, scope),
      );
    },
    async status(root, signal) {
      return syncStatusSchema.parse(await request(root, { action: 'status' }, signal));
    },
    async preview(root, scope, signal) {
      return syncPreviewSchema.parse(await request(root, { action: 'preview' }, signal, scope));
    },
    async usage(root, scope, signal) {
      return syncUsageSchema.parse(await request(root, { action: 'usage' }, signal, scope));
    },
    async history(root, scope, relative, cursor, signal) {
      return syncHistorySchema.parse(
        await request(root, { action: 'history', relative, cursor }, signal, scope),
      );
    },
    async mutate(root, scope, action, signal) {
      await request(root, action, signal, scope);
    },
  };
}
