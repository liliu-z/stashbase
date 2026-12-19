import {
  AgentContextError,
  type AgentAttachmentSource,
  type AgentContextPort,
  type AgentUploadOutcome,
  type ResolvedContextFile,
} from '@/features/agent/application/ports';
import { classifyResponse, request, type TransportFailure } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import {
  multipartRequestHeaders,
  probeUnreadableFiles,
  summarizeUploadFiles,
} from '@/platform/http/multipart-diagnostics';
import {
  agentAttachResponseSchema,
  agentContextFileFailureSchema,
  agentContextFileResponseSchema,
  MAX_ATTACH_BATCH_BYTES,
  MAX_ATTACH_FILE_BYTES,
  MAX_ATTACH_FILES,
} from '@/protocols/http/agent-context';
import { errorDiagnostic } from '@/protocols/http/telemetry';

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Resolution meets two refusals the shared ladder cannot see: the file left
 *  the folder, and the Agent cannot read that format at all. */
function resolveFailure({ response, serverMessage }: TransportFailure): AgentContextError | null {
  const cause = serverMessage === null ? undefined : { cause: new Error(serverMessage) };
  if (response.status === 404) {
    return new AgentContextError('not-found', 'That file is no longer in this project.', cause);
  }
  return response.status === 415
    ? new AgentContextError('unsupported', 'This file type cannot be given to the agent.', cause)
    : null;
}

/** Project source resolution through the JSON client and transient uploads
 *  through the server origin directly, because the JSON client cannot carry
 *  multipart bodies. */
export function createAgentContextAdapter(
  client: HttpClient,
  serverOrigin: string,
  fetchRequest: Fetch = fetch,
): AgentContextPort {
  const attachTarget = new URL('/api/agent/attach', serverOrigin);
  return {
    async resolve(source, signal, telemetryTurnId): Promise<ResolvedContextFile> {
      const query = new URLSearchParams({ path: `${source.folderPath}/${source.path}` });
      return request(client, {
        ...(telemetryTurnId ? { telemetryTurnId } : {}),
        error: AgentContextError,
        failure: resolveFailure,
        failureSchema: agentContextFileFailureSchema,
        path: `/api/project/agent-context-file?${query}`,
        schema: agentContextFileResponseSchema,
        signal,
      });
    },
    async upload(
      files,
      signal,
      folderPath,
      source?: AgentAttachmentSource,
    ): Promise<AgentUploadOutcome[]> {
      const summary = summarizeUploadFiles(files);
      const action = source ?? 'attach';
      const baseContext = {
        action,
        method: 'POST',
        route: '/api/agent/attach',
        ...summary,
      };
      if (files.length > MAX_ATTACH_FILES) {
        const message = 'Too many files in one attachment batch.';
        client.reportError?.(new Error(message), 'attachment', {
          ...baseContext,
          reason: 'too_many_files',
          severity: 'warning',
        });
        throw new AgentContextError('too-many', message);
      }
      if (summary.max_file_bytes > MAX_ATTACH_FILE_BYTES) {
        const message = 'File is too large to attach.';
        client.reportError?.(new Error(message), 'attachment', {
          ...baseContext,
          reason: 'file_too_large',
          severity: 'warning',
        });
        throw new AgentContextError('too-large', message);
      }
      if (summary.total_bytes > MAX_ATTACH_BATCH_BYTES) {
        const message = 'Attachment batch is too large.';
        client.reportError?.(new Error(message), 'attachment', {
          ...baseContext,
          reason: 'batch_too_large',
          severity: 'warning',
        });
        throw new AgentContextError('too-large', message);
      }

      const form = new FormData();
      form.append('folder', folderPath);
      for (const file of files) form.append('files', file, file.name);
      const requestId = crypto.randomUUID();
      const startedAt = performance.now();
      let response: Response;
      try {
        response = await fetchRequest(attachTarget, {
          body: form,
          headers: multipartRequestHeaders(requestId),
          method: 'POST',
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
        const probe = await probeUnreadableFiles(files);
        const unreadable = probe.unreadable_files > 0;
        client.reportError?.({ ...errorDiagnostic(error), request_id: requestId }, 'attachment', {
          ...baseContext,
          ...probe,
          elapsed_ms: elapsedMs,
          reason: unreadable ? 'file_unreadable' : 'fetch_failed',
          ...(unreadable ? { severity: 'warning' as const } : {}),
        });
        if (unreadable) {
          throw new AgentContextError('unreadable', 'One or more attached files could not be read.', {
            cause: error,
          });
        }
        throw new AgentContextError('unavailable', 'The attachment could not be uploaded.', {
          cause: error,
        });
      }
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      if (response.status < 200 || response.status >= 300) {
        // Multipart cannot go through the JSON client, so the shared ladder is
        // applied here to the status the attach route answered with.
        const failure = agentContextFileFailureSchema.safeParse(body);
        const message = failure.success
          ? failure.data.error
          : 'The attachment could not be uploaded.';
        if (response.status === 413) {
          throw new AgentContextError('too-large', message);
        }
        if (failure.success && failure.data.code === 'LIMIT_FILE_COUNT') {
          throw new AgentContextError('too-many', message);
        }
        throw new AgentContextError(classifyResponse({ body, status: response.status }), message);
      }
      const parsed = agentAttachResponseSchema.safeParse(body);
      if (!parsed.success) {
        const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
        client.reportError?.(
          {
            ...errorDiagnostic(new Error('Invalid attachment upload response')),
            request_id: response.headers.get('x-request-id') ?? requestId,
          },
          'attachment',
          {
            ...baseContext,
            elapsed_ms: elapsedMs,
            reason: 'invalid_response',
          },
        );
        throw new AgentContextError('invalid-response', 'The upload returned an invalid response.');
      }
      return parsed.data.files;
    },
  };
}
