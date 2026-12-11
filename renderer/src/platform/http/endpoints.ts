/**
 * Shared HTTP endpoint requests used by more than one renderer feature.
 *
 * Each feature keeps its own error ladder and domain mapping at its boundary
 * while sharing one owner for the server path, HTTP method, query encoding,
 * and Zod wire schema.
 */
import { request, type ResponseSchema, type TransportOptions } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import { agentPreferencesSchema } from '@/protocols/http/agent-preferences';
import {
  agentRuntimeFailureSchema,
  agentsResponseSchema,
  type AgentsResponseWire,
} from '@/protocols/http/agent-runtime';
import {
  speechFailureSchema,
  speechModelStatusSchema,
  type SpeechModelStatus,
} from '@/protocols/http/speech';

export function fetchAgentCatalogWire<Extra extends string = never>(
  client: HttpClient,
  options: TransportOptions<Extra>,
  signal: AbortSignal,
  view?: string,
): Promise<AgentsResponseWire> {
  const path = view ? `/api/terminal/clis?view=${view}` : '/api/terminal/clis';
  return request(client, {
    ...options,
    failureSchema: options.failureSchema ?? agentRuntimeFailureSchema,
    method: 'GET',
    path,
    schema: agentsResponseSchema,
    signal,
  });
}

export function postAgentActionWire<Extra extends string = never>(
  client: HttpClient,
  options: TransportOptions<Extra>,
  id: string,
  action: string,
  signal: AbortSignal,
  body?: unknown,
): Promise<AgentsResponseWire> {
  return request(client, {
    ...options,
    ...(body === undefined ? {} : { body }),
    failureSchema: options.failureSchema ?? agentRuntimeFailureSchema,
    method: 'POST',
    path: `/api/terminal/clis/${id}/${action}`,
    schema: agentsResponseSchema,
    signal,
  });
}

export function fetchAgentPreferencesWire<Extra extends string = never>(
  client: HttpClient,
  options: TransportOptions<Extra>,
  signal: AbortSignal,
) {
  return request(client, {
    ...options,
    method: 'GET',
    path: '/api/agent-preferences',
    schema: agentPreferencesSchema,
    signal,
  });
}

export function putAgentPreferencesWire<T, Extra extends string = never>(
  client: HttpClient,
  options: TransportOptions<Extra>,
  body: unknown,
  signal: AbortSignal,
  schema: ResponseSchema<T>,
): Promise<T> {
  return request(client, {
    ...options,
    body,
    method: 'PUT',
    path: '/api/agent-preferences',
    schema,
    signal,
  });
}

export function callSpeechModelWire<Extra extends string = never>(
  client: HttpClient,
  options: TransportOptions<Extra>,
  signal: AbortSignal,
  action?: 'stop' | 'resume' | 'retry',
): Promise<SpeechModelStatus> {
  return request(client, {
    ...options,
    failureSchema: options.failureSchema ?? speechFailureSchema,
    path: '/api/speech/model',
    schema: speechModelStatusSchema,
    signal,
    ...(action ? { body: { action }, method: 'POST' as const } : {}),
  });
}

export function folderSyncPath(folderPath: string, options?: { fresh?: boolean }): string {
  const query = new URLSearchParams({ folder: folderPath });
  if (options?.fresh) query.set('fresh', 'true');
  return `/api/sync?${query}`;
}
