import { ShortcutsError, type ShortcutsPort } from '@/features/agent/application/ports';
import { request } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import { agentRuntimeFailureSchema } from '@/protocols/http/agent-runtime';
import { projectShortcutsSchema } from '@/protocols/http/prompt-shortcuts';

export function createShortcutsAdapter(client: HttpClient): ShortcutsPort {
  const basePath = '/api/prompt-shortcuts';
  function call(
    folderPath: string,
    signal: AbortSignal,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    body?: object,
    endpoint = basePath,
  ) {
    return request(client, {
      error: ShortcutsError,
      failure: ({ response, serverMessage }) => {
        const parsed = agentRuntimeFailureSchema.safeParse(response.body);
        const code = parsed.success ? parsed.data.code : undefined;
        const cause = serverMessage ? { cause: new Error(serverMessage) } : undefined;
        if (response.status === 409) {
          return new ShortcutsError('conflict', 'The shortcut file changed.', cause);
        }
        if (response.status === 400 && code === 'SHORTCUT_LIMIT') {
          return new ShortcutsError('limit', 'The project reached the shortcut limit.', cause);
        }
        return null;
      },
      failureSchema: agentRuntimeFailureSchema,
      invalidRequest: 'invalid-shortcut',
      schema: projectShortcutsSchema,
      method,
      signal,
      path: body ? endpoint : endpoint + '?folder=' + encodeURIComponent(folderPath),
      ...(body ? { body: { folderPath, ...body } } : {}),
    });
  }
  return {
    read: (folder, signal) => call(folder, signal, 'GET'),
    save: (folder, baseVersion, shortcut, signal) =>
      call(folder, signal, 'PUT', { baseVersion, shortcut }),
    remove: (folder, baseVersion, shortcutId, signal) =>
      call(folder, signal, 'DELETE', { baseVersion, shortcutId }),
    dismissSuggestion: (folder, suggestionId, signal) =>
      call(folder, signal, 'POST', { suggestionId }, `${basePath}/dismiss-suggestion`),
  };
}
