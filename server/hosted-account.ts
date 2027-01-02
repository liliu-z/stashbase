import { telemetry } from './telemetry.ts';
import { errorDiagnostic } from './error-diagnostics.ts';
import packageJson from '../package.json' with { type: 'json' };
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AccountLoginEntry, HostedBillingChange, HostedAccountState, HostedAgentAllowance, HostedBillingPlan, HostedBillingRedirect, HostedBillingStatus, HostedOAuthProvider, HostedOAuthPurpose, HostedOAuthStart, HostedOAuthStatus } from '../shared/account.ts';

export type {
  AccountLoginEntry,
  HostedAccountState,
  HostedAgentAllowance,
  HostedBillingPlan,
  HostedBillingRedirect,
  HostedBillingStatus,
  HostedOAuthProvider,
  HostedOAuthPurpose,
  HostedOAuthStart,
  HostedOAuthStatus,
} from '../shared/account.ts';
import {
  getHostedAccountSession,
  isTransientWindowsConfigLockError,
  setHostedAccountSession,
  type HostedAccountSession,
} from './app-config.ts';
import { logger } from './log.ts';
import { normalizeHostedDisplayName, parseGoogleAvatarUrl } from './hosted-account-profile.ts';
import { hostedAuthRequest, hostedAllowanceRequest } from './hosted-auth-transport.ts';
import { installationAttribution } from './installation-attribution.ts';
import { TRANSIENT_HTTP_PROTOCOL_ERROR_CODES } from '../shared/network-errors.ts';
import { AUTH_BASE_URL, AUTH_TIMEOUT_MS, OAUTH_EXCHANGE_TIMEOUT_MS, authNetworkError } from '../shared/hosted-auth-network.ts';
import { hostedAgentAllowanceSchema } from '../shared/protocols/http/agent-runtime.ts';
import type { CloudReferralCheckoutInput } from '../shared/protocols/http/referrals.ts';

export const STASHBASE_API_URL = 'https://api.stashbase.ai';
const CLIENT_VERSION = packageJson.version;
const log = logger('hosted-account');
const REFRESH_CONFIG_LOCK_RETRY_DELAYS_MS = [150, 400, 800] as const;

interface AuthUser {
  id?: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
  image?: string;
}
interface AuthSessionResponse {
  session: { id: string; expiresAt: string };
  user: AuthUser;
}

interface ErrorPayload {
  code?: string;
  message?: string;
  error?: string;
  error_description?: string;
  msg?: string;
}

interface PendingOAuthFlow {
  provider: HostedOAuthProvider;
  purpose: HostedOAuthPurpose;
  verifier: string;
  windowId?: string;
  entry?: AccountLoginEntry;
  createdAt: number;
  state: 'pending' | 'exchanging' | 'exchanged' | 'complete' | 'error';
  error?: string;
  returnRequestedAt?: number;
  appReturnedAt?: number;
  telemetrySettled?: boolean;
  exchangeAbort?: AbortController;
  callback?: { codeHash: string; promise: Promise<void>; sessionHash?: string };
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingEmailFlow {
  id: string;
  email: string;
  expires: number;
  entry?: AccountLoginEntry;
  timer?: ReturnType<typeof setTimeout>;
}

const OAUTH_FLOW_TTL_MS = 10 * 60 * 1000;
const EMAIL_FLOW_TTL_MS = 5 * 60 * 1000;
const pendingOAuthFlows = new Map<string, PendingOAuthFlow>();
let emailFlow: PendingEmailFlow | null = null;
/** Cold-launch sign-in prompt state: lives only for this host process so a
 * signed-out cold launch prompts once (in the first window that opens a
 * project), skipping or signing out keeps the rest of the run quiet, and the
 * next cold launch starts fresh. */
let launchSignInPromptDismissed = false;
let launchSignInPromptWindowId: string | undefined;

export function dismissSignInPrompt(): void {
  launchSignInPromptDismissed = true;
  launchSignInPromptWindowId = undefined;
}

export function resetSignInPrompt(): void {
  launchSignInPromptDismissed = false;
  launchSignInPromptWindowId = undefined;
}
let tokenRefresh: { sessionKey: string; promise: Promise<string> } | null = null;
let authClock: { time: number; monotonic: number; wall: number; fromServer: boolean } | undefined;
let profileHydration: { sessionKey: string; attemptedAt: number; promise: Promise<void> } | null = null;
const PROFILE_HYDRATION_RETRY_MS = 5 * 60 * 1000;
const PROFILE_TIMEOUT_MS = 3_000;
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const AVATAR_TIMEOUT_MS = 5_000;
const AVATAR_MAX_REDIRECTS = 2;
const AVATAR_CONTENT_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif']);
let avatarCache: { key: string; contentType: string; bytes: Uint8Array } | null = null;

class HostedAuthError extends Error {
  constructor(message: string, readonly invalidSession: boolean) { super(message); }
}

export function isHostedSignInRequired(error: unknown): boolean {
  return error instanceof HostedAuthError && error.invalidSession;
}

function requireHostedAccountSession(): HostedAccountSession {
  const session = getHostedAccountSession();
  if (!session) throw new HostedAuthError('Sign in to StashBase to use the StashBase Agent and its free credits.', true);
  return session;
}

function messageOf(value: ErrorPayload | null, fallback: string): string {
  const messages: Record<string, string> = { otp_rate_limited: 'Wait a minute before requesting another code. You can request up to five codes per hour.', otp_invalid: 'The code is incorrect or expired. Request a new code.', otp_delivery_failed: 'The email could not be sent. Please try again later.', google_already_linked: 'Google is already connected.', auth_service_unavailable: 'The sign-in service is unavailable. Please try again later.' };
  return ((value?.code && messages[value.code]) || value?.message) ?? value?.error_description ?? value?.msg ?? value?.error ?? fallback;
}

async function jsonBody<T>(response: Response): Promise<T | null> {
  try { return await response.json() as T; } catch { return null; }
}

/** @public Exercised inside isolated child processes in hosted-account.test.ts. */
export function normalizedGoogleProfile(user: AuthUser | undefined): Pick<HostedAccountSession, 'displayName' | 'avatarUrl'> {
  const displayName = normalizeHostedDisplayName(user?.name);
  const avatarUrl = parseGoogleAvatarUrl(user?.image)?.toString();
  return { ...(displayName ? { displayName } : {}), ...(avatarUrl ? { avatarUrl } : {}) };
}

function anchorAuthClock(time: number, fromServer: boolean): void {
  authClock = { time, monotonic: performance.now(), wall: Date.now(), fromServer };
}

function authNow(): number {
  return authClock?.fromServer ? authClock.time + performance.now() - authClock.monotonic : Date.now();
}

function canReuseToken(session: HostedAccountSession): boolean {
  if (!authClock) return false;
  const elapsed = performance.now() - authClock.monotonic;
  // Refresh after clock adjustments or sleep if the two clocks diverged.
  if (Math.abs(Date.now() - authClock.wall - elapsed) >= 60_000) return false;
  return session.expiresAt > authNow() / 1000 + 60;
}

/** During proactive refresh (within the 60s leeway before expiry), a transient
 * network or timeout blip should not abort an in-flight turn while the cached
 * token is still valid. If upstream rejects it with 401, callers retry with
 * `forceRefresh: true`. */
function canFallbackToCachedToken(session: HostedAccountSession): boolean {
  if (!authClock) return false;
  const elapsed = performance.now() - authClock.monotonic;
  if (Math.abs(Date.now() - authClock.wall - elapsed) >= 60_000) return false;
  return session.expiresAt > authNow() / 1000 + 5;
}

const SESSION_REFRESH_TIMEOUT_MS = 25_000;

async function authRequest<T>(path: string, sessionToken?: string, body?: Record<string, unknown>, signal = AbortSignal.timeout(10_000), requestId?: string): Promise<T | null> {
  const startedAt = performance.now();
  const response = await hostedAuthRequest(path, { body, accessToken: sessionToken, signal, ...(requestId ? { requestId } : {}) });
  const diagnostic = {
    http_status: response.status,
    content_type: requestId ? undefined : response.headers.get('content-type') ?? undefined,
    request_id: requestId ?? response.headers.get('x-request-id') ?? undefined,
  };
  let payload: (T & ErrorPayload) | null;
  try { payload = await response.json() as (T & ErrorPayload) | null; } catch (error) {
    // JSON parser messages can contain upstream response bytes, including
    // credentials. Keep the failure type without retaining that body excerpt.
    const cause = requestId && (signal.aborted || !(error instanceof SyntaxError))
      ? authNetworkError(signal.aborted ? signal.reason : error)
      : error instanceof SyntaxError ? new SyntaxError('Invalid JSON in authentication response.') : error;
    if (!response.ok) {
      throw Object.assign(new HostedAuthError(
        `Account authentication failed (HTTP ${response.status}).`,
        response.status === 401,
      ), { cause: signal.aborted && !requestId ? signal.reason : cause, ...diagnostic });
    }
    throw Object.assign(new Error('The authentication service returned an unreadable response.', {
      cause: signal.aborted && !requestId ? signal.reason : cause,
    }), diagnostic);
  }
  if (!response.ok) throw Object.assign(new HostedAuthError(
    messageOf(requestId ? null : payload, `Account authentication failed (HTTP ${response.status}).`),
    response.status === 401,
  ), { ...diagnostic, ...(typeof payload?.code === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(payload.code) ? { code: payload.code } : {}) });
  // This is the HTTPS origin's Date, forwarded by the native relay. Account for
  // its one-second precision and request latency conservatively.
  const serverDate = Date.parse(response.headers.get('date') ?? '');
  if (Number.isFinite(serverDate)) anchorAuthClock(serverDate + 1000 + performance.now() - startedAt, true);
  return payload;
}

async function readSessionAuthRequest<T>(
  path: '/get-session' | '/token',
  sessionToken: string,
  signal: AbortSignal,
  options: { initialOAuth?: boolean; retryTransient?: boolean } = {},
): Promise<T | null> {
  if (options.initialOAuth) return readInitialOAuthSession<T>(path, sessionToken, signal);
  const attempts = options.retryTransient ? ([1, 2] as const) : ([1] as const);
  for (const attempt of attempts) {
    signal.throwIfAborted();
    const attemptSignal = options.retryTransient
      ? AbortSignal.any([signal, AbortSignal.timeout(AUTH_TIMEOUT_MS)])
      : signal;
    try {
      return await authRequest<T>(path, sessionToken, undefined, attemptSignal);
    } catch (error) {
      if (signal.aborted || attempt === attempts.at(-1) || !transientOAuthFailure(errorDiagnostic(error))) throw error;
      await delay(300, undefined, { signal });
    }
  }
  throw new Error('The authentication service is unavailable.');
}

async function readSession(
  sessionToken: string,
  signal: AbortSignal,
  options: { initialOAuth?: boolean; retryTransient?: boolean } = {},
): Promise<AuthSessionResponse> {
  const value = await readSessionAuthRequest<AuthSessionResponse>('/get-session', sessionToken, signal, options);
  if (value === null) throw new HostedAuthError('Your session expired. Sign in again.', true);
  if (!value.session?.id || !value.user?.id || !value.user.email || value.user.emailVerified !== true) {
    throw Object.assign(new Error('The authentication service returned an incomplete session.'), { code: 'AUTH_SESSION_INCOMPLETE' });
  }
  const expiry = Date.parse(value.session.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= authNow()) {
    throw Object.assign(new Error('The authentication service returned an incomplete session.'), {
      code: Number.isFinite(expiry) ? 'AUTH_SESSION_EXPIRED' : 'AUTH_SESSION_EXPIRY_INVALID',
    });
  }
  return value;
}

function invalidApiToken(code: string): Error {
  return Object.assign(new Error('The authentication service returned an invalid API token.'), { code });
}

async function sessionFrom(sessionToken: string, fallback?: HostedAccountSession, signal = AbortSignal.timeout(SESSION_REFRESH_TIMEOUT_MS), initialOAuth = false): Promise<HostedAccountSession> {
  const readOptions = { initialOAuth, retryTransient: !initialOAuth };
  const value = await readSession(sessionToken, signal, readOptions);
  if (fallback) {
    const current = requireHostedAccountSession();
    if (value.user.id !== fallback.userId || current.accessToken !== fallback.accessToken || current.sessionToken !== fallback.sessionToken) throw new Error('The hosted account changed while its token was refreshing.');
  }
  const result = await readSessionAuthRequest<{ token: string }>('/token', sessionToken, signal, readOptions);
  // The API verifies signatures. Here we check the token's lifetime and binding
  // before caching it; decoding alone is never used to authorize an operation.
  if (!result?.token) throw invalidApiToken('AUTH_TOKEN_MISSING');
  if (typeof result.token !== 'string') throw invalidApiToken('AUTH_TOKEN_MALFORMED');
  let claims;
  const parts = result.token.split('.');
  if (parts.length !== 3 || parts.some(part => !part)) throw invalidApiToken('AUTH_TOKEN_MALFORMED');
  try { claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()); }
  catch { throw invalidApiToken('AUTH_TOKEN_MALFORMED'); }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) throw invalidApiToken('AUTH_TOKEN_MALFORMED');
  if (claims.sub !== value.user.id) throw invalidApiToken('AUTH_TOKEN_SUBJECT_MISMATCH');
  if (claims.session_id !== value.session.id) throw invalidApiToken('AUTH_TOKEN_SESSION_MISMATCH');
  if (!Number.isFinite(claims.exp)) throw invalidApiToken('AUTH_TOKEN_EXPIRY_INVALID');
  const now = authNow();
  if (claims.exp <= now / 1000) throw invalidApiToken('AUTH_TOKEN_EXPIRED');
  // A response without Date retains the last observed service time (or local
  // time for this freshly validated token). Never persist the clock estimate.
  anchorAuthClock(now, authClock?.fromServer ?? false);
  return {
    accessToken: result.token, sessionToken, expiresAt: claims.exp,
    userId: value.user.id!, email: value.user.email!,
    ...normalizedGoogleProfile(value.user),
  };
}

function base64Url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

function emitHostedLoginCancelled(
  method: 'google' | 'email',
  reason: 'user_cancelled' | 'superseded' | 'timeout',
  entry?: AccountLoginEntry,
): void {
  telemetry.capture({
    event: 'account_login_result',
    outcome: 'cancelled',
    reason,
    method,
    ...(entry ? { entry } : {}),
  });
  telemetry.capture({
    event: 'agent_setup_result',
    runtime: 'stashbase',
    stage: 'login',
    outcome: 'cancelled',
  });
}

function scheduleEmailFlowTimer(flow: PendingEmailFlow): void {
  clearTimeout(flow.timer);
  const remaining = Math.max(1, flow.expires - performance.now() + 1);
  flow.timer = setTimeout(() => {
    pruneEmailFlow();
    if (emailFlow === flow) scheduleEmailFlowTimer(flow);
  }, remaining);
  flow.timer.unref();
}

function scheduleOAuthFlowTimer(flowId: string, flow: PendingOAuthFlow): void {
  clearTimeout(flow.timer);
  const remaining = Math.max(1, flow.createdAt + OAUTH_FLOW_TTL_MS - performance.now() + 1);
  flow.timer = setTimeout(() => {
    pruneOAuthFlows();
    if (pendingOAuthFlows.get(flowId) === flow && flow.state === 'pending') {
      scheduleOAuthFlowTimer(flowId, flow);
    }
  }, remaining);
  flow.timer.unref();
}

function pruneEmailFlow(now = performance.now()): void {
  if (!emailFlow || emailFlow.expires > now) return;
  const expired = emailFlow;
  clearTimeout(expired.timer);
  emailFlow = null;
  emitHostedLoginCancelled('email', 'timeout', expired.entry);
}

function retireEmailFlow(reason: 'superseded' | 'user_cancelled'): void {
  pruneEmailFlow();
  if (!emailFlow) return;
  const retired = emailFlow;
  clearTimeout(retired.timer);
  emailFlow = null;
  emitHostedLoginCancelled('email', reason, retired.entry);
}

function pruneOAuthFlows(now = performance.now()): void {
  for (const [flowId, flow] of pendingOAuthFlows) {
    if (now - flow.createdAt >= OAUTH_FLOW_TTL_MS) {
      clearTimeout(flow.timer);
      pendingOAuthFlows.delete(flowId);
      flow.exchangeAbort?.abort();
      if (!flow.telemetrySettled && flow.state !== 'complete' && flow.state !== 'error') {
        flow.telemetrySettled = true;
        emitHostedLoginCancelled('google', 'timeout', flow.entry);
      }
    }
  }
}

function assertLoopbackCallbackOrigin(callbackOrigin: string): URL {
  const parsed = new URL(callbackOrigin);
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
    throw new Error('OAuth callback must use the local StashBase server.');
  }
  return parsed;
}

function retireOAuthFlows(message: string): void {
  pruneOAuthFlows();
  retireEmailFlow('superseded');
  for (const flow of pendingOAuthFlows.values()) {
    if (flow.state !== 'complete' && flow.state !== 'error') {
      clearTimeout(flow.timer);
      flow.state = 'error';
      flow.error = message;
      flow.exchangeAbort?.abort();
      if (!flow.telemetrySettled) {
        flow.telemetrySettled = true;
        emitHostedLoginCancelled('google', 'superseded', flow.entry);
      }
    }
  }
}

export function beginHostedOAuth(
  provider: HostedOAuthProvider,
  callbackOrigin: string,
  windowId?: string,
  purpose: HostedOAuthPurpose = 'account',
  entry?: AccountLoginEntry,
): HostedOAuthStart {
  pruneOAuthFlows();
  const origin = assertLoopbackCallbackOrigin(callbackOrigin);
  retireOAuthFlows('A newer sign-in request was started. Continue in the latest browser tab.');
  const flowId = crypto.randomBytes(32).toString('hex');
  const verifier = base64Url(crypto.randomBytes(48));
  const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
  const callback = new URL('/api/account/oauth/callback', origin);
  callback.hostname = '127.0.0.1';

  const flow: PendingOAuthFlow = {
    provider,
    purpose,
    verifier,
    ...(windowId?.trim() ? { windowId: windowId.trim().slice(0, 128) } : {}),
    ...(entry ? { entry } : {}),
    createdAt: performance.now(),
    state: 'pending',
  };
  pendingOAuthFlows.set(flowId, flow);
  scheduleOAuthFlowTimer(flowId, flow);

  const authorize = new URL(`${AUTH_BASE_URL}/desktop/start`);
  authorize.searchParams.set('state', flowId);
  authorize.searchParams.set('challenge', challenge);
  authorize.searchParams.set('callback', callback.toString());
  const attribution = installationAttribution.proof();
  if (attribution) authorize.searchParams.set('download_id', attribution.download_id);
  const installationId = attribution?.installation_id ?? installationAttribution.browserIdentity();
  if (installationId) authorize.searchParams.set('installation_id', installationId);
  telemetry.capture({ event: 'account_login_started', method: 'google', ...(entry ? { entry } : {}) });
  return { flowId, provider, purpose, url: authorize.toString() };
}

function transientOAuthFailure(diagnostic: ReturnType<typeof errorDiagnostic>): boolean {
  return [diagnostic, ...(diagnostic.causes ?? [])].some(item =>
    item.name === 'TimeoutError'
    || TRANSIENT_HTTP_PROTOCOL_ERROR_CODES.has(item.code ?? '')
    || [502, 503, 504].includes(item.http_status ?? 0));
}

export function isHostedAuthTransientError(error: unknown): boolean {
  if (isHostedSignInRequired(error)) return false;
  return transientOAuthFailure(errorDiagnostic(error));
}

/** Auth diagnostics must never retain the browser proof or opaque session.
 * The HTTP/transport boundary also normalizes raw upstream response prose. */
function safeOAuthError(error: unknown, secrets: readonly string[]): Error {
  const diagnostic = errorDiagnostic(error);
  for (const record of [diagnostic, ...(diagnostic.causes ?? [])] as Record<string, unknown>[]) {
    for (const [key, value] of Object.entries(record)) {
      if (typeof value !== 'string') continue;
      let redacted = value;
      for (const secret of secrets) {
        if (secret && (secret.length >= 8 || redacted === secret)) redacted = redacted.replaceAll(secret, '[credential]');
      }
      record[key] = redacted;
    }
  }
  return Object.assign(new Error(diagnostic.message), diagnostic);
}

/** The session token is already committed by the exchange. Profile and JWT
 * reads can be retried without consuming another authorization code. */
async function readInitialOAuthSession<T>(path: '/get-session' | '/token', sessionToken: string, signal: AbortSignal): Promise<T | null> {
  for (const attempt of [1, 2] as const) {
    signal.throwIfAborted();
    try {
      return await authRequest<T>(path, sessionToken, undefined,
        AbortSignal.any([signal, AbortSignal.timeout(AUTH_TIMEOUT_MS + 2000)]), crypto.randomUUID());
    } catch (error) {
      const safe = safeOAuthError(error, [sessionToken]);
      if (signal.aborted || attempt === 2 || !transientOAuthFailure(errorDiagnostic(safe))) throw safe;
      await delay(300, undefined, { signal });
    }
  }
  throw new Error('The sign-in service is unavailable.');
}

async function redeemHostedOAuthCode(flowId: string, flow: PendingOAuthFlow, authCode: string, signal: AbortSignal): Promise<string> {
  const body = { token: authCode, state: flowId, code_verifier: flow.verifier, recovery_id: crypto.randomUUID() };
  for (const attempt of [1, 2] as const) {
    signal.throwIfAborted();
    const requestId = crypto.randomUUID();
    const started = performance.now();
    try {
      const payload = await authRequest<{ token: string }>('/electron/token', undefined, body,
        AbortSignal.any([signal, AbortSignal.timeout(OAUTH_EXCHANGE_TIMEOUT_MS + 2000)]), requestId);
      if (typeof payload?.token !== 'string' || !payload.token) throw Object.assign(new Error('The sign-in service returned no session.'), { code: 'AUTH_SESSION_MISSING', request_id: requestId });
      telemetry.capture({ event: 'account_oauth_exchange_result', request_id: requestId, attempt,
        outcome: signal.aborted ? 'cancelled' : 'success', elapsed_ms: Math.round(performance.now() - started), network_stage: 'response' });
      return payload.token;
    } catch (error) {
      const safe = safeOAuthError(error, Object.values(body));
      const diagnostic = errorDiagnostic(safe);
      const stage = error && typeof error === 'object' && 'networkStage' in error ? error.networkStage : undefined;
      const networkStage = stage === 'relay' || stage === 'upstream' ? stage : 'response';
      telemetry.capture({ event: 'account_oauth_exchange_result', request_id: requestId, attempt,
        outcome: signal.aborted ? 'cancelled' : 'failed', elapsed_ms: Math.round(performance.now() - started),
        network_stage: networkStage, diagnostic });
      const transient = transientOAuthFailure(diagnostic);
      // A lost successful response is ambiguous. The server binds recovery to
      // this exact proof and returns the original session, never a second one.
      if (signal.aborted || !transient || attempt === 2) throw safe;
      await delay(300, undefined, { signal });
    }
  }
  throw new Error('The sign-in service is unavailable.');
}

/** @public Exercised inside isolated child processes in hosted-account.test.ts. */
export async function exchangeHostedOAuthCode(flowId: string, authCode: string): Promise<HostedAccountSession> {
  pruneOAuthFlows();
  const flow = pendingOAuthFlows.get(flowId);
  if (!flow || flow.state !== 'pending') throw new Error(flow?.error ?? 'This sign-in request expired. Start again from StashBase.');
  if (!authCode.trim()) throw new Error('The sign-in service did not return an authorization code.');
  flow.state = 'exchanging';
  const controller = new AbortController();
  flow.exchangeAbort = controller;
  let sessionToken: string | undefined;
  try {
    sessionToken = await redeemHostedOAuthCode(flowId, flow, authCode, controller.signal);
    pruneOAuthFlows();
    if (pendingOAuthFlows.get(flowId) !== flow || flow.state !== 'exchanging') {
      throw new Error(flow.error ?? 'This sign-in request expired. Start again from StashBase.');
    }
    const session = await sessionFrom(sessionToken, undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(OAUTH_EXCHANGE_TIMEOUT_MS)]), true);
    pruneOAuthFlows();
    if (pendingOAuthFlows.get(flowId) !== flow || flow.state !== 'exchanging') {
      throw new Error(flow.error ?? 'This sign-in request expired. Start again from StashBase.');
    }
    setHostedAccountSession(session);
    telemetry.identityChanged();
    dismissSignInPrompt();
    flow.state = 'exchanged';
    return session;
  } catch (error: unknown) {
    const safe = safeOAuthError(controller.signal.aborted && flow.error ? new Error(flow.error) : error, [authCode, flowId, flow.verifier, sessionToken ?? '']);
    failHostedOAuth(flowId, safe);
    if (sessionToken) await authRequest('/sign-out', sessionToken, {}).catch(() => undefined);
    throw safe;
  } finally {
    delete flow.exchangeAbort;
  }
}

/** Browser reloads and retries for the same opaque code share one callback.
 * Only the proof digest and a void completion promise are retained. */
export async function completeHostedOAuthCallback(flowId: string, authCode: string): Promise<void> {
  pruneOAuthFlows();
  const flow = pendingOAuthFlows.get(flowId);
  const codeHash = crypto.createHash('sha256').update(authCode).digest('hex');
  if (flow?.callback?.codeHash === codeHash && flow.state !== 'error') {
    if (flow.state === 'complete') {
      const active = getHostedAccountSession();
      if (!active || crypto.createHash('sha256').update(active.sessionToken).digest('hex') !== flow.callback.sessionHash)
        throw new Error('This sign-in request expired. Start again from StashBase.');
    }
    return flow.callback.promise;
  }
  if (!flow || flow.state !== 'pending') throw new Error(flow?.error ?? 'This sign-in request expired. Start again from StashBase.');
  if (!authCode.trim()) {
    const error = new Error('The sign-in service did not return an authorization code.');
    failHostedOAuth(flowId, error);
    throw error;
  }
  const promise = exchangeHostedOAuthCode(flowId, authCode).then(session => {
    finishHostedOAuth(flowId);
    if (flow.state !== 'complete') throw new Error(flow.error ?? 'This sign-in request expired. Start again from StashBase.');
    if (flow.callback) flow.callback.sessionHash = crypto.createHash('sha256').update(session.sessionToken).digest('hex');
  });
  flow.callback = { codeHash, promise };
  return promise;
}

export function rejectHostedOAuthProviderCallback(flowId: string, errorCode: string): void {
  pruneOAuthFlows();
  if (pendingOAuthFlows.get(flowId)?.state !== 'pending') return;
  if (['access_denied', 'cancelled', 'canceled'].includes(errorCode.toLowerCase())) cancelHostedOAuth(flowId);
  else {
    const code = ['server_error', 'temporarily_unavailable', 'invalid_request', 'unauthorized_client', 'unsupported_response_type', 'invalid_scope', 'login_required', 'interaction_required', 'consent_required'].includes(errorCode)
      ? errorCode : 'OAUTH_PROVIDER_ERROR';
    failHostedOAuth(flowId, Object.assign(new Error('Google sign-in failed. Start again from StashBase.'), { code }));
  }
}

/** Email proofs stay in the host; only profile state crosses to the renderer. */
export async function sendHostedEmail(email: string, entry?: AccountLoginEntry): Promise<{ flowId: string }> {
  if (getHostedAccountSession()) throw new Error('Sign out before signing in to another account.');
  retireOAuthFlows('A newer sign-in request was started.');
  const flow: PendingEmailFlow = {
    id: crypto.randomBytes(32).toString('hex'),
    email: email.trim().toLowerCase(),
    expires: performance.now() + EMAIL_FLOW_TTL_MS,
    ...(entry ? { entry } : {}),
  };
  emailFlow = flow;
  telemetry.capture({ event: 'account_login_started', method: 'email', ...(entry ? { entry } : {}) });
  try {
    await authRequest('/email/send', undefined, { email: flow.email });
    if (emailFlow !== flow) throw new Error('This sign-in request was cancelled.');
    scheduleEmailFlowTimer(flow);
    return { flowId: flow.id };
  } catch (error) {
    const active = emailFlow === flow;
    if (active) {
      clearTimeout(flow.timer);
      emailFlow = null;
      telemetry.capture({ event: 'account_login_result', outcome: 'failed', method: 'email', ...(entry ? { entry } : {}) });
      telemetry.capture({ event: 'agent_setup_result', runtime: 'stashbase', stage: 'login', outcome: 'failed', diagnostic: errorDiagnostic(error) });
    }
    throw error;
  }
}

export function cancelHostedEmail(flowId: string): void {
  pruneEmailFlow();
  if (emailFlow?.id === flowId) retireEmailFlow('user_cancelled');
}

export function cancelHostedOAuth(
  flowId: string,
  message = 'This sign-in request was cancelled.',
): void {
  pruneOAuthFlows();
  const flow = pendingOAuthFlows.get(flowId);
  if (!flow || (flow.state !== 'pending' && flow.state !== 'exchanging')) return;
  clearTimeout(flow.timer);
  flow.state = 'error';
  flow.error = message;
  flow.exchangeAbort?.abort();
  if (!flow.telemetrySettled) {
    flow.telemetrySettled = true;
    emitHostedLoginCancelled('google', 'user_cancelled', flow.entry);
  }
}

export async function verifyHostedEmail(flowId: string, otp: string): Promise<HostedAccountState> {
  pruneEmailFlow();
  const flow = emailFlow;
  const entry = flow?.entry;
  if (!flow || flow.id !== flowId || flow.expires <= performance.now()) {
    throw new Error('This code expired. Request a new code.');
  }
  try {
    const attribution = installationAttribution.proof();
    const response = await authRequest<{ token: string }>('/desktop/email/verify', undefined, { email: flow.email, otp, ...(attribution ? { attribution } : {}) });
    if (!response?.token) throw new Error('The authentication service returned no session.');
    try {
      const session = await sessionFrom(response.token);
      if (emailFlow !== flow || getHostedAccountSession()) throw new Error('This sign-in request was cancelled.');
      setHostedAccountSession(session);
      clearTimeout(flow.timer);
      emailFlow = null;
      telemetry.identityChanged();
      dismissSignInPrompt();
      telemetry.capture({ event: 'account_login_result', outcome: 'success', method: 'email', ...(entry ? { entry } : {}) });
      telemetry.capture({ event: 'agent_setup_result', runtime: 'stashbase', stage: 'login', outcome: 'success' });
      return hostedAccountState();
    } catch (error) {
      await authRequest('/sign-out', response.token, {}).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    const cancelledInFlight = flow !== null && emailFlow !== flow;
    if (!cancelledInFlight) {
      telemetry.capture({ event: 'account_login_result', outcome: 'failed', method: 'email', ...(entry ? { entry } : {}) });
      telemetry.capture({ event: 'agent_setup_result', runtime: 'stashbase', stage: 'login', outcome: 'failed', diagnostic: errorDiagnostic(error) });
    }
    throw error;
  }
}

export async function hostedSignInMethods(): Promise<{ email: string; google: boolean }> {
  return accountOperation('/account/methods', {});
}

export async function accountOperation<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const session = getHostedAccountSession();
  if (!session?.sessionToken) throw new Error('Sign in again to manage your account.');
  const result = await authRequest<T>(path, session.sessionToken, body);
  if (getHostedAccountSession()?.sessionToken !== session.sessionToken) throw new Error('Your account changed. Try again.');
  if (!result) throw new Error('The authentication service returned no response.');
  return result;
}

/** @public Exercised inside isolated child processes in hosted-account.test.ts. */
export function finishHostedOAuth(flowId: string): void {
  const flow = pendingOAuthFlows.get(flowId);
  if (flow?.state === 'exchanged') {
    clearTimeout(flow.timer);
    flow.state = 'complete';
    if (!flow.telemetrySettled) {
      flow.telemetrySettled = true;
      telemetry.capture({ event: 'account_login_result', outcome: 'success', method: 'google', ...(flow.entry ? { entry: flow.entry } : {}) });
      telemetry.capture({ event: 'agent_setup_result', runtime: 'stashbase', stage: 'login', outcome: 'success' });
    }
  }
}

/** Give a callback that arrived without a usable OAuth flow its own bounded
 * status ticket. The fixed deep link still carries no data, while the browser
 * can prove a successful app return before closing. */
export function createFailedHostedOAuthFlow(message: string): string {
  pruneOAuthFlows();
  const flowId = base64Url(crypto.randomBytes(24));
  pendingOAuthFlows.set(flowId, {
    provider: 'google',
    purpose: 'account',
    verifier: base64Url(crypto.randomBytes(48)),
    createdAt: performance.now(),
    state: 'error',
    error: message,
    telemetrySettled: true,
  });
  return flowId;
}

export function noteHostedOAuthReturnIntent(flowId: string, now = performance.now()): boolean {
  pruneOAuthFlows(now);
  const flow = pendingOAuthFlows.get(flowId);
  if (!flow || (flow.state !== 'complete' && flow.state !== 'error')) return false;
  flow.returnRequestedAt = now;
  return true;
}

/** Electron calls this only after accepting the exact data-free deep link.
 * Callback pages poll their own flow state and close only after this proof,
 * never merely because the browser lost focus. */
export function noteHostedOAuthAppReturn(now = performance.now()): {
  acknowledged: boolean;
  windowId?: string;
} {
  pruneOAuthFlows(now);
  const candidates = [...pendingOAuthFlows.values()]
    .filter((flow) => (
      (flow.state === 'complete' || flow.state === 'error')
      && !flow.appReturnedAt
    ))
    .sort((left, right) => (
      (right.returnRequestedAt ?? right.createdAt) - (left.returnRequestedAt ?? left.createdAt)
    ));
  const flow = candidates.find((candidate) => candidate.returnRequestedAt) ?? candidates[0];
  if (!flow) return { acknowledged: false };
  flow.appReturnedAt = now;
  return {
    acknowledged: true,
    ...(flow.windowId ? { windowId: flow.windowId } : {}),
  };
}

export function failHostedOAuth(flowId: string, error: unknown): void {
  const flow = pendingOAuthFlows.get(flowId);
  if (!flow || flow.state === 'complete' || flow.state === 'error') return;
  clearTimeout(flow.timer);
  if (!flow.telemetrySettled) {
    flow.telemetrySettled = true;
    telemetry.capture({ event: 'account_login_result', outcome: 'failed', method: 'google', ...(flow.entry ? { entry: flow.entry } : {}) });
    telemetry.capture({ event: 'agent_setup_result', runtime: 'stashbase', stage: 'login', outcome: 'failed',
      diagnostic: errorDiagnostic(error) });
  }
  flow.state = 'error';
  flow.error = error instanceof Error ? error.message : String(error);
}

export function hostedOAuthStatus(flowId: string): HostedOAuthStatus {
  pruneOAuthFlows();
  const flow = pendingOAuthFlows.get(flowId);
  if (!flow) return { state: 'error', error: 'This sign-in request expired. Start again.' };
  if (flow.state === 'complete') return {
    state: 'complete',
    ...(flow.appReturnedAt ? { appReturned: true } : {}),
  };
  if (flow.state === 'error') return {
    state: 'error',
    error: flow.error ?? 'Sign-in failed.',
    ...(flow.appReturnedAt ? { appReturned: true } : {}),
  };
  return { state: 'pending' };
}

/** @public Exercised inside isolated child processes in hosted-account.test.ts. */
export async function persistRefreshedHostedSession(
  refreshed: HostedAccountSession,
  sessionKey: string,
  options: {
    delaysMs?: readonly number[];
    isLockError?: (err: unknown) => boolean;
    persist?: (session: HostedAccountSession) => void;
    readSession?: () => HostedAccountSession | undefined;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<boolean> {
  const delays = options.delaysMs ?? REFRESH_CONFIG_LOCK_RETRY_DELAYS_MS;
  const isLockError = options.isLockError ?? isTransientWindowsConfigLockError;
  const persist = options.persist ?? setHostedAccountSession;
  const readSession = options.readSession ?? requireHostedAccountSession;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));

  for (let attempt = 0; ; attempt += 1) {
    const current = readSession();
    if (!current || `${current.userId}\0${current.sessionToken}\0${current.accessToken}` !== sessionKey) {
      throw new Error('The hosted account changed while its token was refreshing.');
    }
    try {
      persist(refreshed);
      return true;
    } catch (error) {
      if (!isLockError(error)) throw error;
      if (attempt >= delays.length) {
        log.warn('could not persist refreshed account token while config was temporarily locked; using in-memory token:', error);
        return false;
      }
      await sleep(delays[attempt]!);
    }
  }
}

export async function hostedAccessToken(options: { forceRefresh?: boolean } = {}): Promise<string> {
  const session = requireHostedAccountSession();
  if (!options.forceRefresh && canReuseToken(session)) return session.accessToken;
  const sessionKey = `${session.userId}\0${session.sessionToken}\0${session.accessToken}`;
  if (tokenRefresh?.sessionKey === sessionKey) return tokenRefresh.promise;

  const promise = (async () => {
    try {
      const refreshed = await sessionFrom(session.sessionToken, session);
      await persistRefreshedHostedSession(refreshed, sessionKey);
      return refreshed.accessToken;
    } catch (error) {
      const current = getHostedAccountSession();
      if (error instanceof HostedAuthError && error.invalidSession
        && current && `${current.userId}\0${current.sessionToken}\0${current.accessToken}` === sessionKey) {
        setHostedAccountSession(undefined);
        dismissSignInPrompt();
        telemetry.identityChanged();
      }
      if (
        !options.forceRefresh
        && isHostedAuthTransientError(error)
        && current
        && `${current.userId}\0${current.sessionToken}\0${current.accessToken}` === sessionKey
        && canFallbackToCachedToken(current)
      ) {
        return current.accessToken;
      }
      throw error;
    }
  })();
  tokenRefresh = { sessionKey, promise };
  try {
    return await promise;
  } finally {
    if (tokenRefresh?.promise === promise) tokenRefresh = null;
  }
}

export async function signOutHostedAccount(): Promise<void> {
  const session = getHostedAccountSession();
  const record = telemetry.scoped();
  setHostedAccountSession(undefined);
  telemetry.identityChanged();
  if (session) record({ event: 'account_signed_out' });
  retireOAuthFlows('You signed out. Start a new sign-in from StashBase.');
  avatarCache = null;
  profileHydration = null;
  if (!session) return;
  // Explicit sign-out keeps the rest of this app run quiet; the next cold
  // launch will prompt again while signed out.
  dismissSignInPrompt();
  try { await authRequest('/sign-out', session.sessionToken, {}); } catch { /* local sign-out still succeeds */ }
}

async function hydrateHostedProfile(session: HostedAccountSession): Promise<void> {
  if (session.displayName && session.avatarUrl) return;
  const sessionKey = `${session.userId}\0${session.accessToken}`;
  const now = Date.now();
  if (profileHydration?.sessionKey === sessionKey) {
    if (now - profileHydration.attemptedAt < PROFILE_HYDRATION_RETRY_MS) return profileHydration.promise;
  }
  const promise = (async () => {
    const { user } = await readSession(session.sessionToken, AbortSignal.timeout(PROFILE_TIMEOUT_MS));
    if (user.id !== session.userId) return;
    const profile = normalizedGoogleProfile(user);
    if (!profile.displayName && !profile.avatarUrl) return;
    const current = getHostedAccountSession();
    if (!current || current.userId !== session.userId || current.accessToken !== session.accessToken) return;
    setHostedAccountSession({
      ...current,
      ...(profile.displayName ? { displayName: profile.displayName } : {}),
      ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
    });
  })();
  profileHydration = { sessionKey, attemptedAt: now, promise };
  return promise;
}

function assertAvatarUrl(value: string): URL {
  const url = parseGoogleAvatarUrl(value);
  if (!url) throw new Error('Account avatar URL is not allowed.');
  return url;
}

/** Fetch the signed-in account's provider avatar without exposing a general
 * URL proxy. Redirects stay on the exact allowlisted HTTPS host; bodies are
 * type-, time-, and size-bounded before entering the renderer boundary. */
export async function hostedAccountAvatar(): Promise<{ contentType: string; bytes: Uint8Array } | null> {
  const session = getHostedAccountSession();
  if (!session?.avatarUrl) return null;
  const key = `${session.userId}\0${session.avatarUrl}`;
  if (avatarCache?.key === key) return { contentType: avatarCache.contentType, bytes: avatarCache.bytes };
  let url = assertAvatarUrl(session.avatarUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AVATAR_TIMEOUT_MS);
  try {
    let response: Response | null = null;
    for (let redirects = 0; redirects <= AVATAR_MAX_REDIRECTS; redirects++) {
      response = await fetch(url, {
        redirect: 'manual',
        signal: controller.signal,
        headers: { accept: 'image/avif,image/webp,image/png,image/jpeg' },
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      if (redirects === AVATAR_MAX_REDIRECTS) throw new Error('Account avatar redirected too many times.');
      const location = response.headers.get('location');
      if (!location) throw new Error('Account avatar redirect was incomplete.');
      url = assertAvatarUrl(new URL(location, url).toString());
    }
    if (!response?.ok) throw new Error(`Account avatar failed (HTTP ${response?.status ?? 0}).`);
    const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (!AVATAR_CONTENT_TYPES.has(contentType)) throw new Error('Account avatar returned an unsupported content type.');
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > AVATAR_MAX_BYTES) throw new Error('Account avatar is too large.');
    if (!response.body) throw new Error('Account avatar returned no content.');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > AVATAR_MAX_BYTES) {
        await reader.cancel();
        throw new Error('Account avatar is too large.');
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    avatarCache = { key, contentType, bytes };
    return { contentType, bytes };
  } finally {
    clearTimeout(timeout);
  }
}

// A per-host key makes this a renderer fence, independent of the cloud
// credential format. It is stable through access-token refresh.
const generationKey = crypto.randomBytes(32);

/** @public Exercised inside isolated child processes in hosted-account.test.ts. */
export function hostedAccountGeneration(): string | undefined {
  const session = getHostedAccountSession();
  if (!session) return undefined;
  return crypto.createHmac('sha256', generationKey)
    .update(session.userId).update('\0').update(session.sessionToken).digest('base64url');
}

export class HostedApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAfterSeconds?: number) {
    super('The StashBase account service could not complete this request.');
  }
}

export function assertHostedGeneration(expected: string | undefined): asserts expected is string {
  const current = hostedAccountGeneration();
  if (!current) throw new HostedApiError(401, 'auth_required');
  if (current !== expected) throw new HostedApiError(409, 'referral_account_changed');
}

export async function fetchHostedAgentAllowance(
  options: { forceRefreshToken?: boolean; signal?: AbortSignal; generation?: string } = {},
): Promise<HostedAgentAllowance> {
  // One budget covers headers, body and the existing one-time auth refresh.
  // A provider that sends headers and stalls must not leave credits pending.
  const signal = options.signal ?? AbortSignal.timeout(20_000);
  const generation = options.generation ?? hostedAccountGeneration();
  assertHostedGeneration(generation);
  signal.throwIfAborted();
  // Refresh is shared with other callers. Stop this reader at its deadline
  // without cancelling their refresh or dispatching this reader's late request.
  const token = await new Promise<string>((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    void hostedAccessToken({ forceRefresh: options.forceRefreshToken }).then(
      value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
  assertHostedGeneration(generation);
  const response = await hostedAllowanceRequest({ accessToken: token, clientVersion: CLIENT_VERSION, signal });
  const payload = await jsonBody<HostedAgentAllowance & ErrorPayload>(response);
  // jsonBody intentionally hides unreadable upstream bodies; cancellation is
  // not an unreadable success and must reach the route's recovery path.
  signal.throwIfAborted();
  assertHostedGeneration(generation);
  if (response.status === 401 && !options.forceRefreshToken) {
    return fetchHostedAgentAllowance({ forceRefreshToken: true, signal, generation });
  }
  if (!response.ok) throw Object.assign(new Error(messageOf(payload, `The agent credits service failed (HTTP ${response.status}).`)), {
    http_status: response.status,
    code: payload?.code,
    request_id: response.headers.get('x-request-id') ?? undefined,
    content_type: response.headers.get('content-type') ?? undefined,
  });
  const parsed = hostedAgentAllowanceSchema.safeParse(payload);
  if (!parsed.success) throw new Error('The agent credits service returned an unexpected response.');
  return parsed.data;
}

// Billing pages are Stripe-hosted. Anything else in a billing answer is
// refused before it can reach the system browser.
const STRIPE_BILLING_HOSTS = new Set(['checkout.stripe.com', 'billing.stripe.com']);

function stripeBillingUrl(value: unknown): string {
  let url: URL;
  try { url = new URL(String(value)); } catch { throw new Error('Billing returned an unexpected page.'); }
  if (url.protocol !== 'https:' || !STRIPE_BILLING_HOSTS.has(url.hostname) || url.username || url.password) {
    throw new Error('Billing returned an unexpected page.');
  }
  return url.href;
}

/** One signed-in billing call. The desktop token stays in this process: the
 * renderer receives plans, status, or a Stripe page URL, never a credential. */
type AccountApiPath = '/v1/billing/status' | '/v1/billing/checkout' | '/v1/billing/change'
  | '/v1/billing/portal' | '/v1/referrals/resolve' | '/v1/referrals/me' | '/v1/referrals/claim'
  | '/v1/referrals/history' | '/v1/credits/grants';

export async function hostedAccountRequest<T>(
  path: AccountApiPath,
  init: { method: 'GET' | 'POST'; body?: unknown; query?: URLSearchParams },
  options: { forceRefreshToken?: boolean; signal?: AbortSignal; generation?: string } = {},
): Promise<T> {
  const signal = options.signal ?? AbortSignal.timeout(20_000);
  const generation = options.generation ?? hostedAccountGeneration();
  assertHostedGeneration(generation);
  const anonymous = path === '/v1/referrals/resolve';
  const token = anonymous ? undefined : await hostedAccessToken({ forceRefresh: options.forceRefreshToken });
  assertHostedGeneration(generation);
  signal.throwIfAborted();
  const target = new URL(path, STASHBASE_API_URL);
  if (init.query) target.search = init.query.toString();
  const response = await fetch(target, {
    method: init.method,
    signal,
    redirect: 'error',
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'x-stashbase-client-version': CLIENT_VERSION,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const payload = await jsonBody<T & ErrorPayload>(response);
  signal.throwIfAborted();
  assertHostedGeneration(generation);
  if (response.status === 401 && !anonymous && !options.forceRefreshToken) {
    return hostedAccountRequest(path, init, { forceRefreshToken: true, signal, generation });
  }
  if (!response.ok) {
    const retry = Number(response.headers.get('retry-after'));
    throw new HostedApiError(
      response.status,
      typeof payload?.code === 'string' ? payload.code : 'service_unavailable',
      Number.isSafeInteger(retry) && retry > 0 ? retry : undefined,
    );
  }
  if (payload === null) {
    throw new HostedApiError(502, 'service_unavailable');
  }
  return payload as T;
}

export async function fetchHostedBillingPlans(): Promise<HostedBillingPlan[]> {
  const response = await fetch(`${STASHBASE_API_URL}/v1/billing/plans`, {
    signal: AbortSignal.timeout(20_000),
    headers: { 'x-stashbase-client-version': CLIENT_VERSION },
  });
  const payload = await jsonBody<{ plans?: HostedBillingPlan[] } & ErrorPayload>(response);
  if (!response.ok || !Array.isArray(payload?.plans)) {
    throw new Error(messageOf(payload, `Billing is temporarily unavailable (HTTP ${response.status}).`));
  }
  return payload.plans;
}

export async function fetchHostedBillingStatus(): Promise<HostedBillingStatus> {
  const record = telemetry.scoped();
  const status = await hostedAccountRequest<HostedBillingStatus>('/v1/billing/status', { method: 'GET' });
  const key = status.plan?.planKey;
  record({ event: 'subscription_observed',
    plan: key === 'plus' || key === 'pro' ? key : status.plan ? 'other' : 'free',
    paid: Boolean(status.paidThrough && Date.parse(status.paidThrough) > Date.now()
      && ['active', 'past_due'].includes(status.status)),
    cancel_at_period_end: status.cancelAtPeriodEnd === true });
  return status;
}

export async function createHostedCheckout(input: CloudReferralCheckoutInput, generation: string): Promise<HostedBillingRedirect> {
  const record = telemetry.scoped();
  try {
    const answer = await hostedAccountRequest<{ url?: unknown }>('/v1/billing/checkout', { method: 'POST', body: input }, { generation });
    const url = stripeBillingUrl(answer.url);
    record({ event: 'billing_checkout_result', outcome: 'success' });
    return { url };
  } catch (error) {
    record({ event: 'billing_checkout_result', outcome: 'failed' });
    throw error;
  }
}

export async function changeHostedBilling(input: HostedBillingChange): Promise<{ changed: boolean }> {
  return hostedAccountRequest('/v1/billing/change', { method: 'POST', body: input });
}

export async function createHostedBillingPortal(): Promise<HostedBillingRedirect> {
  const record = telemetry.scoped();
  try {
    const answer = await hostedAccountRequest<{ url?: unknown }>('/v1/billing/portal', { method: 'POST' });
    const url = stripeBillingUrl(answer.url);
    record({ event: 'billing_portal_result', outcome: 'success' });
    return { url };
  } catch (error) {
    record({ event: 'billing_portal_result', outcome: 'failed' });
    throw error;
  }
}

export async function hostedAccountState(
  _refresh = false,
  windowId?: string,
  promptEligible = true,
): Promise<HostedAccountState> {
  let session = getHostedAccountSession();
  if (!session) {
    let signInPrompt = false;
    if (!launchSignInPromptDismissed && promptEligible) {
      const normalizedWindow = windowId?.trim() || undefined;
      if (normalizedWindow) {
        if (launchSignInPromptWindowId === undefined || launchSignInPromptWindowId === normalizedWindow) {
          launchSignInPromptWindowId = normalizedWindow;
          signInPrompt = true;
        }
      } else {
        signInPrompt = true;
      }
    }
    return { signedIn: false, signInPrompt };
  }
  dismissSignInPrompt();
  void hydrateHostedProfile(session).catch(() => { /* display-only profile data never gates account or local workflows */ });
  session = getHostedAccountSession() ?? session;
  return {
    signedIn: true,
    generation: hostedAccountGeneration(),
    signInPrompt: false,
    email: session.email,
    ...(session.displayName ? { displayName: session.displayName } : {}),
    ...(session.avatarUrl ? { avatarUrl: '/api/account/avatar' } : {}),
  };
}

export function stashbaseClientVersion(): string {
  return CLIENT_VERSION;
}
