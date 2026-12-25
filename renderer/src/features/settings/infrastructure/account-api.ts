/**
 * The one place the account wire shapes are spoken.
 *
 * The transport models an absent profile field as a missing key and lets a
 * failed sign-in answer without a sentence; the feature's own vocabulary
 * (`domain/account.ts`) models absence as `null` and gives every failure a
 * sentence. The mappers below are that translation, so nothing above this
 * adapter imports a protocol module.
 */
import {
  AccountAccessError,
  AgentRuntimeError,
  type AccountPort,
  type ReferralPort,
} from '@/features/settings/application/ports';
import type {
  HostedAccount,
  HostedSignIn,
  HostedSignInStatus,
} from '@/features/settings/domain/account';
import { ReferralRequestError } from '@/features/settings/domain/referrals';
import { settingsRequest } from '@/features/settings/infrastructure/general-api';
import { request, send } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import {
  accountFailureSchema,
  emailSendSchema,
  emailVerifySchema,
  emailFlowSchema,
  accountMethodsSchema,
  accountLinkStartSchema,
  accountLinkStatusSchema,
  accountCommandSchema,
  hostedAccountStateSchema,
  hostedOAuthCancelRequestSchema,
  hostedOAuthStartRequestSchema,
  hostedOAuthStartResponseSchema,
  hostedOAuthStatusSchema,
  type HostedAccountStateWire,
  type HostedOAuthStartResponseWire,
  type HostedOAuthStatusWire,
} from '@/protocols/http/account';
import {
  referralAcceptInputSchema,
  referralAccountSchema,
  referralFailureSchema,
  referralGrantsSchema,
  referralHistorySchema,
  referralPreviewInputSchema,
  referralPreviewSchema,
  referralScopeSchema,
} from '@/protocols/http/referrals';

export function referralRequest(path: string, signal: AbortSignal) {
  return {
    path,
    signal,
    error: AgentRuntimeError,
    failure: ({ response }: { response: { body: unknown; status: number } }) => {
      const parsed = referralFailureSchema.safeParse(response.body);
      return parsed.success
        ? new ReferralRequestError(parsed.data.code, response.status, parsed.data.retryAfterSeconds)
        : null;
    },
  };
}

function createReferralAdapter(client: HttpClient): ReferralPort {
  const base = '/api/account/referrals';
  function read(path: string, generation: string, signal: AbortSignal, cursor?: string | null) {
    const query = new URLSearchParams(referralScopeSchema.parse({ generation }));
    if (cursor) query.set('cursor', cursor);
    return referralRequest(`${base}/${path}?${query}`, signal);
  }
  return {
    load(generation, signal) {
      return request(client, { ...read('me', generation, signal), schema: referralAccountSchema });
    },
    preview(generation, code, signal) {
      return request(client, {
        ...referralRequest(`${base}/preview`, signal),
        method: 'POST',
        body: referralPreviewInputSchema.parse({ generation, code }),
        schema: referralPreviewSchema,
      });
    },
    async accept(input, signal) {
      await send(client, {
        ...referralRequest(`${base}/claim`, signal),
        method: 'POST',
        body: referralAcceptInputSchema.parse(input),
      });
    },
    async skip(generation, signal) {
      await send(client, {
        ...referralRequest(`${base}/skip`, signal),
        method: 'POST',
        body: referralScopeSchema.parse({ generation }),
      });
    },
    history(generation, cursor, signal) {
      return request(client, {
        ...read('history', generation, signal, cursor),
        schema: referralHistorySchema,
      });
    },
    grants(generation, cursor, signal) {
      return request(client, {
        ...read('grants', generation, signal, cursor),
        schema: referralGrantsSchema,
      });
    },
  };
}

function accessRequest(path: string, signal: AbortSignal) {
  return {
    ...settingsRequest({ path, signal, failureSchema: accountFailureSchema }),
    error: AccountAccessError,
  };
}

function toAccount(wire: HostedAccountStateWire): HostedAccount {
  return {
    avatarUrl: wire.avatarUrl ?? null,
    displayName: wire.displayName ?? null,
    email: wire.email ?? null,
    emailVerified: wire.emailVerified === true,
    ...(wire.generation ? { generation: wire.generation } : {}),
    signInPrompt: wire.signInPrompt === true,
    signedIn: wire.signedIn,
  };
}

function toSignIn(wire: HostedOAuthStartResponseWire): HostedSignIn {
  return { flowId: wire.flowId, url: wire.url };
}

function toSignInStatus(wire: HostedOAuthStatusWire): HostedSignInStatus {
  switch (wire.state) {
    case 'complete':
      return { state: 'complete' };
    case 'error':
      return { state: 'error', error: wire.error ?? 'Sign-in failed.' };
    case 'pending':
      return { state: 'pending' };
  }
}

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** The picture travels as bytes rather than as an image URL: the page may
 *  only paint images it holds as a blob, so the JSON client cannot carry it
 *  and the adapter speaks to the server origin directly, as uploads do. */
export function createAccountAdapter(
  client: HttpClient,
  serverOrigin: string,
  fetchRequest: Fetch = fetch,
): AccountPort {
  const avatarTarget = new URL('/api/account/avatar', serverOrigin);
  return {
    referrals: createReferralAdapter(client),
    async sendEmail(email, signal, entry) {
      return request(client, {
        ...accessRequest('/api/account/email/send', signal),
        method: 'POST',
        body: emailSendSchema.parse({ email, ...(entry ? { entry } : {}) }),
        schema: emailFlowSchema,
      });
    },
    async verifyEmail(flowId, otp, signal) {
      return toAccount(
        await request(client, {
          ...accessRequest('/api/account/email/verify', signal),
          method: 'POST',
          body: emailVerifySchema.parse({ flowId, otp }),
          schema: hostedAccountStateSchema,
        }),
      );
    },
    async cancelEmail(flowId) {
      await request(client, {
        ...settingsRequest({
          path: '/api/account/email/cancel',
          signal: AbortSignal.timeout(5000),
        }),
        method: 'POST',
        body: { flowId },
        schema: accountCommandSchema,
      });
    },
    async methods(signal) {
      return request(client, {
        ...accessRequest('/api/account/methods', signal),
        schema: accountMethodsSchema,
      });
    },
    async sendEmailProof(signal) {
      await request(client, {
        ...accessRequest('/api/account/email-proof', signal),
        method: 'POST',
        body: { action: 'send' },
        schema: accountCommandSchema,
      });
    },
    async verifyEmailProof(otp, signal) {
      await request(client, {
        ...accessRequest('/api/account/email-proof', signal),
        method: 'POST',
        body: { action: 'verify', otp },
        schema: accountCommandSchema,
      });
    },
    async sendLinkCode(signal) {
      await request(client, {
        ...accessRequest('/api/account/link', signal),
        method: 'POST',
        body: { action: 'send' },
        schema: accountCommandSchema,
      });
    },
    async linkGoogle(otp, signal) {
      return request(client, {
        ...accessRequest('/api/account/link', signal),
        method: 'POST',
        body: { action: 'link', otp },
        schema: accountLinkStartSchema,
      });
    },
    async unlinkGoogle(otp, signal) {
      await request(client, {
        ...accessRequest('/api/account/link', signal),
        method: 'POST',
        body: { action: 'unlink', otp },
        schema: accountCommandSchema,
      });
    },
    async linkStatus(ticket, signal) {
      return request(client, {
        ...accessRequest('/api/account/link', signal),
        method: 'POST',
        body: { action: 'status', ticket },
        schema: accountLinkStatusSchema,
      });
    },
    async avatar(signal) {
      try {
        const response = await fetchRequest(avatarTarget, { signal });
        if (!response.ok) return null;
        return await response.blob();
      } catch (error) {
        if (signal.aborted) throw error;
        return null;
      }
    },
    async load(signal) {
      return toAccount(
        await request(client, {
          ...settingsRequest({ path: '/api/account', signal }),
          schema: hostedAccountStateSchema,
        }),
      );
    },
    async dismissSignInPrompt(signal) {
      return toAccount(
        await request(client, {
          ...settingsRequest({
            path: '/api/account/sign-in-prompt/dismiss',
            signal,
          }),
          method: 'POST',
          schema: hostedAccountStateSchema,
        }),
      );
    },
    async resetSignInPrompt(signal) {
      return toAccount(
        await request(client, {
          ...settingsRequest({ path: '/api/account/sign-in-prompt', signal }),
          method: 'DELETE',
          schema: hostedAccountStateSchema,
        }),
      );
    },
    async signInStatus(flowId, signal) {
      const query = new URLSearchParams({ flow: flowId });
      return toSignInStatus(
        await request(client, {
          ...settingsRequest({ path: `/api/account/oauth/status?${query}`, signal }),
          schema: hostedOAuthStatusSchema,
        }),
      );
    },
    async signOut(signal) {
      return toAccount(
        await request(client, {
          ...settingsRequest({ path: '/api/account', signal }),
          method: 'DELETE',
          schema: hostedAccountStateSchema,
        }),
      );
    },
    async startSignIn(signal, entry) {
      return toSignIn(
        await request(client, {
          ...settingsRequest({ path: '/api/account/oauth/start', signal }),
          body: hostedOAuthStartRequestSchema.parse({
            provider: 'google',
            purpose: 'account',
            ...(entry ? { entry } : {}),
          }),
          method: 'POST',
          schema: hostedOAuthStartResponseSchema,
        }),
      );
    },
    async cancelSignIn(flowId) {
      await request(client, {
        ...settingsRequest({
          path: '/api/account/oauth/cancel',
          signal: AbortSignal.timeout(5000),
        }),
        method: 'POST',
        body: hostedOAuthCancelRequestSchema.parse({ flowId }),
        schema: accountCommandSchema,
      });
    },
  };
}
