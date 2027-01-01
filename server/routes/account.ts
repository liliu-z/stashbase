import { hostedBillingChangeRequestSchema } from '../../shared/protocols/http/agent-runtime.ts';
import express from 'express';
import type { z } from 'zod';
import { accountLoginEntrySchema, emailProofSchema, emailSendSchema, emailVerifySchema, emailFlowSchema, accountLinkActionSchema, hostedOAuthCancelRequestSchema } from '../../shared/protocols/http/account.ts';
import {
  referralAcceptInputSchema,
  referralCheckoutInputSchema,
  referralPageInputSchema,
  referralPreviewInputSchema,
  referralScopeSchema,
} from '../../shared/protocols/http/referrals.ts';
import { getHostedAccountSession } from '../app-config.ts';
import {
  HostedApiError,
  assertHostedGeneration,
  beginHostedOAuth,
  dismissSignInPrompt,
  resetSignInPrompt,
  sendHostedEmail, verifyHostedEmail, cancelHostedEmail, cancelHostedOAuth, hostedSignInMethods, accountOperation,
  createFailedHostedOAuthFlow,
  createHostedBillingPortal,
  changeHostedBilling,
  completeHostedOAuthCallback,
  rejectHostedOAuthProviderCallback,
  fetchHostedAgentAllowance,
  fetchHostedBillingPlans,
  fetchHostedBillingStatus,
  hostedAccountState,
  hostedAccountAvatar,
  isHostedSignInRequired,
  hostedOAuthStatus,
  noteHostedOAuthAppReturn,
  noteHostedOAuthReturnIntent,
  signOutHostedAccount,
  type HostedOAuthProvider,
  type HostedOAuthPurpose,
} from '../hosted-account.ts';
import {
  acceptReferral,
  previewReferral,
  referralAccount,
  referralGrants,
  referralHistory,
  skipReferral,
  startReferralCheckout,
} from '../referral-account.ts';
import { errorMessage, logger } from '../log.ts';
import { oauthResultPage } from '../oauth-result-page.ts';
import { processPrivateTokenMatches } from '../process-private-token.ts';
import { installationAttribution, isDownloadId } from '../installation-attribution.ts';
import { currentWindowId, getCurrentFolder } from '../folder.ts';
import { asyncHandler } from '../http.ts';
import { stopAgentRuntime } from '../agent-registry.ts';
import { stopPiRuntime } from '../pi-agent.ts';

const PUBLIC_HOSTED_CODES = new Set([
  'agent_account_unavailable', 'auth_required', 'billing_checkout_closed', 'client_upgrade_required',
  'idempotency_conflict', 'invalid_request', 'invalid_response', 'rate_limited', 'referral_account_changed',
  'referral_already_bound', 'referral_benefit_unavailable', 'referral_campaign_capacity_reached',
  'referral_campaign_unavailable', 'referral_checkout_in_progress', 'referral_code_unavailable',
  'referral_cursor_invalid', 'referral_decision_required', 'referral_not_new_account',
  'referral_operation_in_progress', 'referral_preview_changed', 'referral_price_changed',
  'referral_revision_changed', 'referral_self_invite', 'referral_terms_changed', 'service_unavailable',
  'upstream_unavailable',
]);

function hostedAccountFailure(res: express.Response, error: unknown): void {
  const failure = error instanceof HostedApiError && PUBLIC_HOSTED_CODES.has(error.code) ? error
    : isHostedSignInRequired(error) ? new HostedApiError(401, 'auth_required')
      : new HostedApiError(502, 'service_unavailable');
  if (failure.retryAfterSeconds) res.setHeader('retry-after', failure.retryAfterSeconds);
  res.status(failure.status).json({
    code: failure.code,
    error: failure.message,
    ...(failure.retryAfterSeconds ? { retryAfterSeconds: failure.retryAfterSeconds } : {}),
  });
}

function validatedReferral<S extends z.ZodTypeAny>(
  schema: S,
  source: 'query' | 'body',
  operation: (input: z.output<S>) => unknown | Promise<unknown>,
): express.RequestHandler {
  return async (req, res) => {
    res.setHeader('cache-control', 'private, no-store');
    const input = schema.safeParse(req[source]);
    if (!input.success) return hostedAccountFailure(res, new HostedApiError(400, 'invalid_request'));
    try {
      const result = await operation(input.data);
      if (result === undefined) res.status(204).end();
      else res.json(result);
    } catch (error) {
      hostedAccountFailure(res, error);
    }
  };
}

function mountReferralRoutes(app: express.Express): void {
  app.get('/api/account/referrals/me', validatedReferral(referralScopeSchema, 'query', ({ generation }) => referralAccount(generation)));
  app.post('/api/account/referrals/preview', validatedReferral(referralPreviewInputSchema, 'body', ({ generation, code }) => previewReferral(generation, code)));
  app.post('/api/account/referrals/claim', validatedReferral(referralAcceptInputSchema, 'body', ({ generation, campaignVersionId, referralRevision, code }) =>
    acceptReferral(generation, campaignVersionId, referralRevision, code)));
  app.post('/api/account/referrals/skip', validatedReferral(referralScopeSchema, 'body', ({ generation }) => skipReferral(generation)));
  app.get('/api/account/referrals/history', validatedReferral(referralPageInputSchema, 'query', ({ generation, ...page }) => referralHistory(generation, page)));
  app.get('/api/account/referrals/grants', validatedReferral(referralPageInputSchema, 'query', ({ generation, ...page }) => referralGrants(generation, page)));
  app.post('/api/account/billing/checkout', validatedReferral(referralCheckoutInputSchema, 'body', startReferralCheckout));
}

const log = logger('routes/account');
const OAUTH_PROVIDERS = new Set<HostedOAuthProvider>(['google']);
const OAUTH_PURPOSES = new Set<HostedOAuthPurpose>(['account']);
const OAUTH_RETURN_TOKEN_HEADER = 'x-stashbase-oauth-return-token';

interface AccountRouteOptions {
  appReturnToken: string;
}

function oauthProvider(value: unknown): HostedOAuthProvider | null {
  return typeof value === 'string' && OAUTH_PROVIDERS.has(value as HostedOAuthProvider)
    ? value as HostedOAuthProvider
    : null;
}

function oauthPurpose(value: unknown): HostedOAuthPurpose | null {
  return typeof value === 'string' && OAUTH_PURPOSES.has(value as HostedOAuthPurpose)
    ? value as HostedOAuthPurpose
    : null;
}

function callbackOrigin(req: express.Request): string {
  return new URL(`http://${req.get('host') ?? ''}`).origin;
}

function hostedServiceFailure(res: express.Response, error: unknown): void {
  if (error instanceof HostedApiError) return hostedAccountFailure(res, error);
  res.locals.diagnosticError = error;
  res.status(isHostedSignInRequired(error) ? 401 : 502).json({ error: errorMessage(error) });
}

function checkAccountGeneration(req: express.Request): void {
  if (req.query.generation === undefined) return;
  const input = referralScopeSchema.safeParse(req.query);
  if (!input.success) throw new HostedApiError(400, 'invalid_request');
  assertHostedGeneration(input.data.generation);
}

export function mount(app: express.Express, { appReturnToken }: AccountRouteOptions): void {
  app.get('/api/account', asyncHandler(async (req, res) => {
    const refresh = req.query.refresh === '1';
    res.json(await hostedAccountState(refresh, currentWindowId(), getCurrentFolder() !== null));
  }));

  app.post('/api/account/sign-in-prompt/dismiss', asyncHandler(async (_req, res) => {
    dismissSignInPrompt();
    res.json(await hostedAccountState(false, currentWindowId(), getCurrentFolder() !== null));
  }));

  // Developer tools use this to preview the cold-launch sign-in modal again.
  app.delete('/api/account/sign-in-prompt', asyncHandler(async (_req, res) => {
    resetSignInPrompt();
    res.json(await hostedAccountState(false, currentWindowId(), getCurrentFolder() !== null));
  }));

  app.get('/api/account/avatar', async (_req, res) => {
    try {
      const avatar = await hostedAccountAvatar();
      if (!avatar) return res.status(404).end();
      res.setHeader('content-type', avatar.contentType);
      res.setHeader('cache-control', 'private, no-store');
      res.setHeader('x-content-type-options', 'nosniff');
      res.end(Buffer.from(avatar.bytes));
    } catch {
      // Avatar display is optional. Fail closed to the renderer fallback
      // without exposing provider URLs or upstream diagnostics.
      res.status(404).end();
    }
  });

  app.get('/api/account/agent-usage', async (req, res) => {
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', cancel);
    try {
      checkAccountGeneration(req);
      if (!getHostedAccountSession()) return res.status(401).json({ error: 'Sign in first.' });
      res.json(await fetchHostedAgentAllowance({
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
      }));
    } catch (error: unknown) {
      if (!controller.signal.aborted) hostedServiceFailure(res, error);
    } finally {
      res.off('close', cancel);
    }
  });

  app.get('/api/account/billing/plans', async (_req, res) => {
    try {
      res.json({ plans: await fetchHostedBillingPlans() });
    } catch (error: unknown) {
      hostedServiceFailure(res, error);
    }
  });

  app.get('/api/account/billing/status', async (req, res) => {
    try {
      checkAccountGeneration(req);
      if (!getHostedAccountSession()) return res.status(401).json({ error: 'Sign in first.' });
      res.json(await fetchHostedBillingStatus());
    } catch (error: unknown) {
      hostedServiceFailure(res, error);
    }
  });

  mountReferralRoutes(app);

  app.post('/api/account/billing/change', async (req, res) => {
    const input = hostedBillingChangeRequestSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Choose a valid subscription change.' });
    try {
      if (!getHostedAccountSession()) return res.status(401).json({ error: 'Sign in first.' });
      checkAccountGeneration(req);
      res.json(await changeHostedBilling(input.data));
    } catch (error: unknown) {
      hostedServiceFailure(res, error);
    }
  });

  app.post('/api/account/billing/portal', async (req, res) => {
    try {
      checkAccountGeneration(req);
      if (!getHostedAccountSession()) return res.status(401).json({ error: 'Sign in first.' });
      res.json(await createHostedBillingPortal());
    } catch (error: unknown) {
      hostedServiceFailure(res, error);
    }
  });

  app.post('/api/account/email/send', async (req, res) => {
    const input = emailSendSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Enter a valid email address.' });
    try { res.json(await sendHostedEmail(input.data.email, input.data.entry)); }
    catch (error) { res.status(400).json({ error: errorMessage(error) }); }
  });
  app.post('/api/account/email/verify', async (req, res) => {
    const input = emailVerifySchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Enter the six-digit code.' });
    try { res.json(await verifyHostedEmail(input.data.flowId, input.data.otp)); }
    catch (error) { res.status(400).json({ error: errorMessage(error) }); }
  });
  app.post('/api/account/email/cancel', (req, res) => {
    const input = emailFlowSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Invalid sign-in request.' });
    cancelHostedEmail(input.data.flowId); res.json({ success: true });
  });
  app.get('/api/account/methods', async (_req, res) => {
    try { res.json(await hostedSignInMethods()); }
    catch (error) { res.status(400).json({ error: errorMessage(error) }); }
  });
  app.post('/api/account/email-proof', async (req, res) => {
    const input = emailProofSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Invalid email verification request.' });
    try { res.json(await accountOperation(`/account/email/${input.data.action}`, input.data)); }
    catch (error) { res.status(400).json({ error: errorMessage(error) }); }
  });
  app.post('/api/account/link', async (req, res) => {
    const input = accountLinkActionSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Invalid account request.' });
    const paths = { send: '/account/otp/send', link: '/account/google/link', unlink: '/account/google/unlink', status: '/account/link/status' };
    try { res.json(await accountOperation(paths[input.data.action], input.data)); }
    catch (error) { res.status(400).json({ error: errorMessage(error) }); }
  });

  app.post('/api/account/oauth/start', (req, res) => {
    try {
      const provider = oauthProvider(req.body?.provider ?? 'google');
      if (!provider) return res.status(400).json({ error: 'Unsupported sign-in provider.' });
      const purpose = oauthPurpose(req.body?.purpose ?? 'account');
      if (!purpose) return res.status(400).json({ error: 'Unsupported sign-in purpose.' });
      const parsedEntry = req.body?.entry === undefined ? undefined : accountLoginEntrySchema.safeParse(req.body.entry);
      if (parsedEntry && !parsedEntry.success) return res.status(400).json({ error: 'Unsupported sign-in entry.' });
      res.json(beginHostedOAuth(provider, callbackOrigin(req), currentWindowId(), purpose, parsedEntry?.data));
    } catch (error: unknown) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });

  app.post('/api/account/oauth/cancel', (req, res) => {
    const input = hostedOAuthCancelRequestSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Invalid sign-in request.' });
    cancelHostedOAuth(input.data.flowId);
    res.json({ success: true });
  });

  app.get('/api/account/oauth/callback', async (req, res) => {
    const flowId = typeof req.query.state === 'string' ? req.query.state : '';
    const authCode = typeof req.query.code === 'string' ? req.query.code : '';
    const providerErrorCode = typeof req.query.error === 'string' ? req.query.error : '';
    const providerError = typeof req.query.error_description === 'string'
      ? req.query.error_description
      : providerErrorCode;
    if (!flowId) {
      const message = 'The sign-in request is missing or expired. Return to StashBase and try again.';
      const failedFlowId = createFailedHostedOAuthFlow(message);
      return res.status(400).type('html').send(oauthResultPage({
        title: 'Sign-in failed',
        message,
        kind: 'error',
        returnStatusUrl: `/api/account/oauth/status?flow=${encodeURIComponent(failedFlowId)}`,
        returnIntentUrl: `/api/account/oauth/return-intent?flow=${encodeURIComponent(failedFlowId)}`,
      }));
    }
    if (providerError) {
      rejectHostedOAuthProviderCallback(flowId, providerErrorCode);
      return res.status(400).type('html').send(oauthResultPage({
        title: 'Sign-in failed', message: providerError, kind: 'error',
        returnStatusUrl: `/api/account/oauth/status?flow=${encodeURIComponent(flowId)}`,
        returnIntentUrl: `/api/account/oauth/return-intent?flow=${encodeURIComponent(flowId)}`,
      }));
    }
    try {
      await completeHostedOAuthCallback(flowId, authCode);
      log.info('OAuth sign-in completed');
      res.type('html').send(oauthResultPage({
        title: 'Signed in to StashBase',
        message: 'Your account is ready.',
        autoReturn: true,
        returnStatusUrl: `/api/account/oauth/status?flow=${encodeURIComponent(flowId)}`,
        returnIntentUrl: `/api/account/oauth/return-intent?flow=${encodeURIComponent(flowId)}`,
      }));
    } catch (error: unknown) {
      const message = errorMessage(error);
      res.status(400).type('html').send(oauthResultPage({
        title: 'Sign-in failed', message, kind: 'error',
        returnStatusUrl: `/api/account/oauth/status?flow=${encodeURIComponent(flowId)}`,
        returnIntentUrl: `/api/account/oauth/return-intent?flow=${encodeURIComponent(flowId)}`,
      }));
    }
  });

  app.get('/api/account/oauth/status', (req, res) => {
    const flowId = typeof req.query.flow === 'string' ? req.query.flow : '';
    if (!flowId) return res.status(400).json({ error: 'Missing sign-in flow.' });
    res.json(hostedOAuthStatus(flowId));
  });

  app.post('/api/account/oauth/return-intent', (req, res) => {
    const flowId = typeof req.query.flow === 'string' ? req.query.flow : '';
    if (!flowId || !noteHostedOAuthReturnIntent(flowId)) {
      return res.status(404).json({ error: 'Sign-in flow is unavailable.' });
    }
    res.json({ accepted: true });
  });

  app.post('/api/account/attribution/app-return', (req, res) => {
    if (!processPrivateTokenMatches(req.header(OAUTH_RETURN_TOKEN_HEADER), appReturnToken)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    if (!isDownloadId(req.body?.download_id)) return res.status(400).json({ error: 'invalid download ID' });
    installationAttribution.accept(req.body.download_id);
    void installationAttribution.claim();
    res.json({ accepted: true });
  });

  app.post('/api/account/oauth/app-return', (req, res) => {
    if (!processPrivateTokenMatches(req.header(OAUTH_RETURN_TOKEN_HEADER), appReturnToken)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    res.json(noteHostedOAuthAppReturn());
  });

  app.delete('/api/account', asyncHandler(async (_req, res) => {
    stopAgentRuntime('stashbase');
    const signingOut = signOutHostedAccount();
    await stopPiRuntime();
    await signingOut;
    // The tool catalog is per account; a later sign-in reads its own.
    res.json(await hostedAccountState());
  }));
}
