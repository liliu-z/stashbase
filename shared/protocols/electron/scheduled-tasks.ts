import { z } from 'zod';

import { agentIdSchema } from '../http/agent-runtime';

/** A project window may ask main to trigger one of its project's scheduled
 *  tasks now (honoring update-install and shutdown gates). */
export const SCHEDULED_TASKS_CAPABILITY = 'scheduled-tasks.run';

/** The task list's Run now. */
export const SCHEDULED_RUN_NOW_CHANNEL = 'scheduled-tasks:run-now';

const folderPathSchema = z.string().min(1).max(4096)
  .refine((value) => value.trim().length > 0, 'Path must contain a visible character.');
const reasonSchema = z.string().trim().min(1).max(500);

/** `sent`: the chat exists and its request was accepted. `failed`: the reason
 *  the reader reads beside the task. */
export const scheduledRunOutcomeSchema = z.discriminatedUnion('status', [
  z
    .object({
      agent: agentIdSchema,
      sessionId: z.string().min(1).max(256),
      status: z.literal('sent'),
    })
    .strict(),
  z.object({ reason: reasonSchema, status: z.literal('failed') }).strict(),
]);

export const scheduledRunNowRequestSchema = z
  .object({ folderPath: folderPathSchema, taskId: z.string().min(1).max(64) })
  .strict();

export const scheduledRunNowResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), outcome: scheduledRunOutcomeSchema }).strict(),
  z
    .object({
      failure: z
        .object({
          kind: z.enum(['unauthorized', 'invalid-request', 'unavailable']),
          message: reasonSchema,
        })
        .strict(),
      ok: z.literal(false),
    })
    .strict(),
]);

export type ScheduledRunOutcome = z.infer<typeof scheduledRunOutcomeSchema>;
export type ScheduledRunNowResponse = z.infer<typeof scheduledRunNowResponseSchema>;
