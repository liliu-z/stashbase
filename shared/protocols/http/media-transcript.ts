import { z } from 'zod';
import { speechModelStatusSchema } from './speech';

export const transcriptSegmentSchema = z.object({
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
  text: z.string().min(1).max(16_384),
}).strict().refine((segment) => segment.endMs >= segment.startMs, {
  message: 'segment endMs must not precede startMs',
});
export type TranscriptSegment = z.infer<typeof transcriptSegmentSchema>;

const mediaTranscriptProgressSchema = z.object({
  phase: z.enum(['queued', 'downloading-decoder', 'verifying-decoder', 'transcribing', 'yielded']),
  decodedMs: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  downloadedBytes: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().nonnegative().optional(),
}).strict();

const mediaTranscriptStatusSchema = z.enum([
  'none',
  'queued',
  'transcribing',
  'yielded',
  'ready',
  'failed',
  'cancelled',
  'unsupported',
]);

export const mediaTranscribeRequestSchema = z.object({
  folder: z.string().trim().min(1).max(4096),
  path: z.string().trim().min(1).max(4096),
}).strict();

export const mediaTranscriptResponseSchema = z.object({
  status: mediaTranscriptStatusSchema,
  segments: z.array(transcriptSegmentSchema).max(100_000).optional(),
  progress: mediaTranscriptProgressSchema.optional(),
  error: z.string().max(1000).optional(),
  modelStatus: speechModelStatusSchema.optional(),
}).strict();

export const mediaTranscriptSaveMarkdownResponseSchema = z.object({
  path: z.string().min(1).max(4096),
}).strict();
