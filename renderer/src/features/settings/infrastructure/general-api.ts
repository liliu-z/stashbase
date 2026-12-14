/**
 * Shared Settings HTTP request helper and lightweight General/Appearance
 * endpoint adapters.
 */
import {
  SettingsError,
  type AppearancePort,
  type LocalComponentPort,
  type TelemetryPort,
  type VoiceModelPort,
} from '@/features/settings/application/ports';
import {
  request,
  requestOptions,
  type TransportOptions,
  type TransportRequest,
} from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import { callSpeechModelWire } from '@/platform/http/endpoints';
import {
  appearanceFailureSchema,
  appearancePreferencesRequestSchema,
  appearancePreferencesSchema,
} from '@/protocols/http/appearance';
import {
  localComponentFailureSchema,
  localComponentStatusSchema,
} from '@/protocols/http/local-components';
import { telemetryFailureSchema, telemetryPreferencesSchema } from '@/protocols/http/telemetry';

export interface SettingsRequestOptions {
  /** The refusal body this endpoint publishes, when it publishes one. */
  readonly failureSchema?: TransportOptions<'invalid-request'>['failureSchema'];
  readonly path: string;
  readonly signal: AbortSignal;
}

export function settingsRequest({
  failureSchema,
  path,
  signal,
}: SettingsRequestOptions): TransportRequest<'invalid-request'> {
  return requestOptions({
    error: SettingsError,
    failureSchema,
    invalidRequest: 'invalid-request',
    path,
    signal,
  });
}

export function createAppearanceAdapter(client: HttpClient): AppearancePort {
  const options = (signal: AbortSignal) =>
    settingsRequest({
      failureSchema: appearanceFailureSchema,
      path: '/api/appearance',
      signal,
    });
  return {
    async load(signal) {
      return request(client, {
        ...options(signal),
        schema: appearancePreferencesSchema,
      });
    },
    async update(change, signal) {
      return request(client, {
        ...options(signal),
        body: appearancePreferencesRequestSchema.parse(change),
        method: 'PUT',
        schema: appearancePreferencesSchema,
      });
    },
  };
}

export function createLocalComponentAdapter(client: HttpClient): LocalComponentPort {
  const read = async (signal: AbortSignal, retry: boolean) => {
    const wire = await request(client, {
      ...settingsRequest({
        failureSchema: localComponentFailureSchema,
        path: `/api/local-components/extractor${retry ? '/retry' : ''}`,
        signal,
      }),
      ...(retry ? { method: 'POST' as const, body: {} } : {}),
      schema: localComponentStatusSchema,
    });
    return { status: wire.status, error: wire.error };
  };
  return { load: (signal) => read(signal, false), retry: (signal) => read(signal, true) };
}

export function createTelemetryAdapter(client: HttpClient): TelemetryPort {
  const options = (signal: AbortSignal) =>
    settingsRequest({
      failureSchema: telemetryFailureSchema,
      path: '/api/telemetry',
      signal,
    });
  return {
    load: (signal) => request(client, { ...options(signal), schema: telemetryPreferencesSchema }),
    update: (change, signal) =>
      request(client, {
        ...options(signal),
        body: change,
        method: 'PUT',
        schema: telemetryPreferencesSchema,
      }),
  };
}

const VOICE_OPTIONS = { error: SettingsError } as const;

export function createVoiceModelAdapter(http: HttpClient): VoiceModelPort {
  return {
    load: (signal) => callSpeechModelWire(http, VOICE_OPTIONS, signal),
    command: (action, signal) => callSpeechModelWire(http, VOICE_OPTIONS, signal, action),
  };
}
