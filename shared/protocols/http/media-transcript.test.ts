import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mediaTranscribeRequestSchema,
  mediaTranscriptResponseSchema,
  mediaTranscriptSaveMarkdownResponseSchema,
  transcriptSegmentSchema,
} from './media-transcript.ts';

test('media transcript protocol validates segments, status payloads, and request envelopes', () => {
  assert.equal(
    transcriptSegmentSchema.safeParse({ startMs: 1200, endMs: 4500, text: 'Hello world.' }).success,
    true,
  );
  assert.equal(
    transcriptSegmentSchema.safeParse({ startMs: 5000, endMs: 4500, text: 'Invalid order' }).success,
    false,
  );
  assert.equal(
    mediaTranscribeRequestSchema.safeParse({ folder: '/project/a', path: 'recordings/call.wav' }).success,
    true,
  );
  assert.equal(
    mediaTranscribeRequestSchema.safeParse({ folder: '', path: 'recordings/call.wav' }).success,
    false,
  );
  assert.equal(
    mediaTranscriptResponseSchema.parse({
      status: 'ready',
      segments: [{ startMs: 0, endMs: 2400, text: 'Welcome.' }],
      modelStatus: { phase: 'ready', downloadedBytes: 100, totalBytes: 100, error: null },
    }).segments?.[0]?.text,
    'Welcome.',
  );
  assert.equal(
    mediaTranscriptResponseSchema.parse({
      status: 'transcribing',
      progress: { phase: 'transcribing', decodedMs: 15_000, durationMs: 60_000 },
      modelStatus: { phase: 'downloading', downloadedBytes: 50, totalBytes: 100, error: null },
    }).modelStatus?.downloadedBytes,
    50,
  );
  assert.equal(
    mediaTranscriptResponseSchema.parse({
      status: 'transcribing',
      progress: { phase: 'downloading-decoder', downloadedBytes: 256, totalBytes: 1024 },
      modelStatus: { phase: 'ready', downloadedBytes: 100, totalBytes: 100, error: null },
    }).progress?.phase,
    'downloading-decoder',
  );
  assert.equal(
    mediaTranscriptSaveMarkdownResponseSchema.parse({ path: 'assets/voicemail-2214.md' }).path,
    'assets/voicemail-2214.md',
  );
  assert.equal(
    mediaTranscriptSaveMarkdownResponseSchema.safeParse({ path: '' }).success,
    false,
  );
});
