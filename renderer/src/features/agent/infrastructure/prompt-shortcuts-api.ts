import { ShortcutsError, type ShortcutsPort } from '@/features/agent/application/ports';
import { request } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import { agentRuntimeFailureSchema } from '@/protocols/http/agent-runtime';
import { projectShortcutsSchema } from '@/protocols/http/prompt-shortcuts';

export function createShortcutsAdapter(client: HttpClient): ShortcutsPort {
  const path = '/api/prompt-shortcuts';
  function call(
    folderPath: string,
    signal: AbortSignal,
    method: 'GET' | 'PUT' | 'DELETE',
    body?: object,
  ) {
    return request(client, {
      error: ShortcutsError,
      failure: ({ response }) =>
        response.status === 409
          ? new ShortcutsError('conflict', 'The shortcut file changed.')
          : null,
      failureSchema: agentRuntimeFailureSchema,
      invalidRequest: 'invalid-shortcut',
      schema: projectShortcutsSchema,
      method,
      signal,
      path: body ? path : path + '?folder=' + encodeURIComponent(folderPath),
      ...(body ? { body: { folderPath, ...body } } : {}),
    });
  }
  return {
    read: (folder, signal) => call(folder, signal, 'GET'),
    save: (folder, baseVersion, shortcut, signal) =>
      call(folder, signal, 'PUT', { baseVersion, shortcut }),
    remove: (folder, baseVersion, shortcutId, signal) =>
      call(folder, signal, 'DELETE', { baseVersion, shortcutId }),
  };
}
