import { z } from 'zod';
import { accountGenerationSchema } from './referrals';

export const accountLoginEntrySchema = z.enum([
  'launch',
  'agent',
  'sidebar',
  'titlebar',
  'settings',
  'other',
]);

/** `GET /api/account`. */
export const hostedAccountStateSchema = z
  .object({
    avatarUrl: z.string().max(4096).optional(),
    displayName: z.string().max(240).optional(),
    email: z.string().max(320).optional(),
    emailVerified: z.boolean().optional(),
    generation: accountGenerationSchema.optional(),
    signInPrompt: z.boolean().optional(),
    signedIn: z.boolean(),
  })
  .passthrough();

export const hostedOAuthStartRequestSchema = z
  .object({
    entry: accountLoginEntrySchema.optional(),
    provider: z.literal('google'),
    purpose: z.literal('account'),
  })
  .strict();

export const hostedOAuthStartResponseSchema = z
  .object({
    flowId: z.string().min(1).max(256),
    provider: z.literal('google'),
    purpose: z.literal('account'),
    url: z.string().url().max(4096),
  })
  .passthrough();

export const hostedOAuthStatusSchema = z
  .object({
    appReturned: z.boolean().optional(),
    error: z.string().max(1000).optional(),
    state: z.enum(['pending', 'complete', 'error']),
  })
  .passthrough();

export const hostedOAuthCancelRequestSchema = z
  .object({
    flowId: z.string().min(1).max(256),
  })
  .strict();

/** Failure body for account requests. */
export const accountFailureSchema = z
  .object({
    code: z.string().trim().min(1).max(64).optional(),
    error: z.string().trim().min(1).max(1000),
  })
  .passthrough();

export type HostedAccountStateWire = z.infer<typeof hostedAccountStateSchema>;
export type HostedOAuthStartResponseWire = z.infer<typeof hostedOAuthStartResponseSchema>;
export type HostedOAuthStatusWire = z.infer<typeof hostedOAuthStatusSchema>;

export const emailSendSchema = z
  .object({
    email: z.string().trim().email().max(320),
    entry: accountLoginEntrySchema.optional(),
  })
  .strict();
export const emailFlowSchema = z.object({ flowId: z.string().min(1).max(128) }).strict();
export const emailVerifySchema = emailFlowSchema.extend({ otp: z.string().regex(/^\d{6}$/) });
export const accountMethodsSchema = z.object({ email: z.string().email(), google: z.boolean() });
export const accountLinkActionSchema = z.object({ action: z.enum(['send','link','unlink','status']), otp: z.string().max(16).optional(), ticket: z.string().max(128).optional() }).strict();
export const accountLinkStartSchema = z.object({ ticket: z.string().min(1).max(128), url: z.string().url() });
export const accountLinkStatusSchema = z.object({ state: z.enum(['pending','complete','error']) });
export const accountCommandSchema = z.object({ success: z.boolean().optional(), sent: z.boolean().optional() });

/** Authenticated mailbox proof accepts no caller-selected recipient. */
export const emailProofSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('send') }).strict(),
  z.object({ action: z.literal('verify'), otp: z.string().regex(/^\d{6}$/) }).strict(),
]);
