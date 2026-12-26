import type { SyncSettingsPort } from '@/features/settings/application/sync-ports';
import type { HttpClient } from '@/platform/http/client';
import {
  syncStatusSchema,
  syncSummariesSchema,
  syncPreviewSchema,
  syncUsageSchema,
  syncHistorySchema,
  syncAgentAccessSchema,
  syncAgentReferenceSchema,
  type SyncAction,
} from '@/protocols/http/file-sync';

export function createSyncSettingsAdapter(http: HttpClient, registered = false): SyncSettingsPort {
  const request = async (root: string, body: SyncAction, signal: AbortSignal, scope?: string) => {
    const response = await http.request({
      path:
        '/api/file-sync' + (registered ? '/project' : '') + '?folder=' + encodeURIComponent(root),
      method: 'POST',
      body: { ...body, ...(scope ? { scope } : {}) },
      signal,
    });
    if (response.status >= 400) {
      const code = (response.body as { code?: string } | null)?.code;
      throw new Error(typeof code === 'string' ? code : 'local-error');
    }
    return response.body;
  };
  return {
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
