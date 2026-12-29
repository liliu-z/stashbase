import { z } from 'zod';

import {
  MediaTranscriptError,
  type MediaTranscriptPort,
} from '@/features/documents/application/ports';
import type { MediaTranscriptState } from '@/features/documents/domain/transcript';
import { request, type TransportFailure } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import { callSpeechModelWire } from '@/platform/http/endpoints';
import {
  mediaTranscribeRequestSchema,
  mediaTranscriptResponseSchema,
  mediaTranscriptSaveMarkdownResponseSchema,
} from '@/protocols/http/media-transcript';
import { isExternalSource } from '@/shared/domain/external-source';
import type { SourceReference } from '@/shared/domain/source-reference';

const errorMessageSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
});

const cancelPreparationSchema = z.object({
  ok: z.literal(true),
  cancelled: z.boolean(),
});

function transcriptFailure(failure: TransportFailure): MediaTranscriptError | null {
  if (failure.response.status === 404) {
    return new MediaTranscriptError('missing', failure.serverMessage || 'Recording not found.');
  }
  if (failure.response.status === 409) {
    return new MediaTranscriptError(
      'model-not-ready',
      failure.serverMessage || 'Download the local voice model before transcribing.',
    );
  }
  if (failure.response.status === 415 || failure.response.status === 400) {
    return new MediaTranscriptError(
      'unsupported',
      failure.serverMessage || 'This recording format cannot be transcribed locally.',
    );
  }
  return new MediaTranscriptError(
    'unavailable',
    failure.serverMessage || 'Transcription is currently unavailable.',
  );
}

function assertProjectSource(source: SourceReference): void {
  if (isExternalSource(source)) {
    throw new MediaTranscriptError(
      'unsupported',
      'External recordings are not eligible for transcription.',
    );
  }
}

export function createMediaTranscriptAdapter(client: HttpClient): MediaTranscriptPort {
  return {
    async load(source, signal): Promise<MediaTranscriptState> {
      assertProjectSource(source);
      const query = new URLSearchParams({
        folder: source.folderPath,
        path: source.path,
      }).toString();
      return request(client, {
        error: MediaTranscriptError,
        failure: transcriptFailure,
        failureSchema: errorMessageSchema,
        method: 'GET',
        path: `/api/files/transcript?${query}`,
        schema: mediaTranscriptResponseSchema,
        signal,
      });
    },
    async start(source, signal): Promise<MediaTranscriptState> {
      assertProjectSource(source);
      const body = mediaTranscribeRequestSchema.parse({
        folder: source.folderPath,
        path: source.path,
      });
      return request(client, {
        body,
        error: MediaTranscriptError,
        failure: transcriptFailure,
        failureSchema: errorMessageSchema,
        method: 'POST',
        path: '/api/files/transcribe',
        schema: mediaTranscriptResponseSchema,
        signal,
      });
    },
    async cancel(source, signal): Promise<void> {
      assertProjectSource(source);
      await request(client, {
        body: { folder: source.folderPath, path: source.path },
        error: MediaTranscriptError,
        failure: transcriptFailure,
        failureSchema: errorMessageSchema,
        method: 'POST',
        path: '/api/files/cancel-preparation',
        schema: cancelPreparationSchema,
        signal,
      });
    },
    async downloadModel(signal) {
      return callSpeechModelWire(client, { error: MediaTranscriptError }, signal, 'resume');
    },
    async saveAsMarkdown(source, signal) {
      assertProjectSource(source);
      const body = mediaTranscribeRequestSchema.parse({
        folder: source.folderPath,
        path: source.path,
      });
      return request(client, {
        body,
        error: MediaTranscriptError,
        failure: transcriptFailure,
        failureSchema: errorMessageSchema,
        method: 'POST',
        path: '/api/files/transcript/save-markdown',
        schema: mediaTranscriptSaveMarkdownResponseSchema,
        signal,
      });
    },
  };
}
