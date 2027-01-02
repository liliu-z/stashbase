import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { oauthResultPage } from './oauth-result-page.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('source callbacks never launch the installed app or bare Electron', () => {
  const html = oauthResultPage({ title: 'Signed in', message: 'Ready', autoReturn: true });
  assert.doesNotMatch(html, /stashbase:\/\//);
  assert.doesNotMatch(html, /window\.location|window\.close/);
  assert.match(html, /Return to your running StashBase window/);
});

test('OAuth callback renders a safe centered card with delayed app return and fallback button', () => {
  const html = oauthResultPage({
    appReturnSupported: true,
    title: 'Signed in <now>',
    message: 'Ready & returning',
    autoReturn: true,
    returnStatusUrl: '/api/account/oauth/status?flow=safe-flow',
    returnIntentUrl: '/api/account/oauth/return-intent?flow=safe-flow',
  });

  assert.match(html, /class="shell"/);
  assert.match(html, /class="card" data-auto-return="true"/);
  assert.match(html, /href="stashbase:\/\/oauth-complete" hidden/);
  assert.match(html, /window\.location\.href = 'stashbase:\/\/oauth-complete'/);
  assert.match(html, /window\.close\(\)/);
  assert.match(html, /fetch\(returnStatusUrl/);
  assert.match(html, /fetch\(returnIntentUrl, \{ method: 'POST'/);
  assert.match(html, /result\.appReturned === true/);
  assert.doesNotMatch(html, /addEventListener\('blur'/);
  // A missed automatic return says so once and offers the button; only a
  // pressed button is told to try once more.
  assert.match(html, /StashBase didn’t open on its own\./);
  assert.match(html, /Still not open\. Try once more\./);
  assert.doesNotMatch(html, /Try the button again/);
  assert.match(html, /Signed in &lt;now&gt;/);
  assert.match(html, /Ready &amp; returning/);
  assert.doesNotMatch(html, /Signed in <now>/);
});

test('failed OAuth callback keeps the return button visible without automatic launch', () => {
  const html = oauthResultPage({
    appReturnSupported: true,
    title: 'Sign-in failed',
    message: 'Try again.',
    kind: 'error',
  });

  assert.match(html, /data-auto-return="false"/);
  assert.match(html, /href="stashbase:\/\/oauth-complete">/);
  assert.doesNotMatch(html, /href="stashbase:\/\/oauth-complete" hidden/);
});

test('a failed callback can receive app-return proof through an opaque local status ticket', () => {
  const result = runIsolated(`
    const account = await import('./server/hosted-account.ts');
    const flowId = account.createFailedHostedOAuthFlow('Missing sign-in flow.');
    const before = account.hostedOAuthStatus(flowId);
    account.noteHostedOAuthReturnIntent(flowId);
    const acknowledged = account.noteHostedOAuthAppReturn();
    const after = account.hostedOAuthStatus(flowId);
    process.stdout.write(JSON.stringify({ flowId, before, acknowledged, after }));
  `);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.match(output.flowId, /^[A-Za-z0-9_-]+$/);
  assert.equal(output.before.state, 'error');
  assert.equal(output.before.appReturned, undefined);
  assert.deepEqual(output.acknowledged, { acknowledged: true });
  assert.equal(output.after.appReturned, true);
});

test('a data-free native return focuses the window attached to the browser return intent', () => {
  const result = runIsolated(`
    const account = await import('./server/hosted-account.ts');
    const first = account.beginHostedOAuth('google', 'http://127.0.0.1:8090', 'window-one');
    const second = account.beginHostedOAuth('google', 'http://127.0.0.1:8090', 'window-two');
    account.failHostedOAuth(first.flowId, 'first stopped');
    account.failHostedOAuth(second.flowId, 'second stopped');
    account.noteHostedOAuthReturnIntent(first.flowId);
    const acknowledged = account.noteHostedOAuthAppReturn();
    process.stdout.write(JSON.stringify({ acknowledged, first: account.hostedOAuthStatus(first.flowId), second: account.hostedOAuthStatus(second.flowId) }));
  `);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.acknowledged, { acknowledged: true, windowId: 'window-one' });
  assert.equal(output.first.appReturned, true);
  assert.equal(output.second.appReturned, undefined);
});

function apiToken(label: string, userId = 'user-1') {
  return `fixture.${Buffer.from(JSON.stringify({ sub: userId, session_id: 'session-id', exp: 4102444800 })).toString('base64url')}.${label}`;
}
const authFixture = `
  const apiToken = ${apiToken.toString()};
  const authReply = (url, { accessToken = 'access-1', sessionToken = 'refresh-1', user = { id: 'user-1', email: 'person@example.com' } } = {}) => {
    if (String(url).endsWith('/electron/token')) return Response.json({ token: sessionToken });
    if (String(url).endsWith('/get-session')) return Response.json({ session: { id: 'session-id', expiresAt: '2100-01-01T00:00:00.000Z' }, user: { emailVerified: true, ...user } });
    if (String(url).endsWith('/token')) return Response.json({ token: apiToken(accessToken, user.id) });
    throw Error('Unexpected auth fixture operation: ' + url);
  };
`;

function runIsolated(source: string, timeout = 15_000) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-hosted-account-test-'));
  try {
    return spawnSync(process.execPath, [
      '--no-warnings',
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      authFixture + source,
    ], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home },
      timeout,
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('the sign-in banner: sign-in answers it, sign-out brings it back, Not now holds until the next sign-out', () => {
  const result = runIsolated(`
    globalThis.fetch = async (url) => {
      if (['/electron/token', '/get-session', '/token'].some(path => String(url).endsWith(path))) return authReply(url, {
        accessToken: 'access-1', sessionToken: 'refresh-1',
        user: { id: 'user-1', email: 'person@example.com' },
      });
      if (String(url).includes('/api/auth/sign-out')) return new Response(null, { status: 204 });
      throw new Error('unexpected URL ' + url);
    };
    const account = await import('./server/hosted-account.ts');
    const config = await import('./server/app-config.ts');
    const welcomeFirst = await account.hostedAccountState(false, 'win-welcome', false);
    const first = await account.hostedAccountState(false, 'win-1', true);
    const secondWindow = await account.hostedAccountState(false, 'win-2', true);
    const started = account.beginHostedOAuth('google', 'http://127.0.0.1:8090', 'win-1', 'account', 'launch');
    await account.exchangeHostedOAuthCode(started.flowId, 'auth-code-1');
    const signedIn = await account.hostedAccountState(false, 'win-1', true);
    await account.signOutHostedAccount();
    const signedOut = await account.hostedAccountState(false, 'win-1', true);
    account.resetSignInPrompt();
    const resetOnWelcome = await account.hostedAccountState(false, 'win-welcome', false);
    const reset = await account.hostedAccountState(false, 'win-1', true);
    account.dismissSignInPrompt();
    const dismissed = await account.hostedAccountState(false, 'win-1', true);
    // Not signed in, a sign-out call leaves the dismissal standing.
    await account.signOutHostedAccount();
    const stillDismissed = await account.hostedAccountState(false, 'win-1', true);
    process.stdout.write(JSON.stringify({
      welcomeFirst, first, secondWindow, signedIn, signedOut, resetOnWelcome, reset, dismissed, stillDismissed,
    }));
  `);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.welcomeFirst, { signedIn: false, signInPrompt: false });
  assert.deepEqual(output.first, { signedIn: false, signInPrompt: true });
  assert.deepEqual(output.secondWindow, { signedIn: false, signInPrompt: false });
  assert.equal(output.signedIn.signInPrompt, false);
  assert.deepEqual(output.signedOut, { signedIn: false, signInPrompt: false });
  assert.deepEqual(output.resetOnWelcome, { signedIn: false, signInPrompt: false });
  assert.deepEqual(output.reset, { signedIn: false, signInPrompt: true });
  assert.deepEqual(output.dismissed, { signedIn: false, signInPrompt: false });
  assert.deepEqual(output.stillDismissed, { signedIn: false, signInPrompt: false });
});

test('billing calls carry the desktop session, refresh once on 401, and open only Stripe pages', () => {
  const result = runIsolated(`
    const calls = [];
    let checkoutUrl = 'https://checkout.stripe.com/c/pay/cs_test_1';
    let statusAttempts = 0;
    globalThis.fetch = async (url, init = {}) => {
      const target = String(url);
      calls.push({ url: target, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : null, authorization: new Headers(init.headers).get('authorization') });
      if (target.includes('/api/auth/')) return authReply(url, { accessToken: statusAttempts ? 'access-2' : 'access-1' });
      if (target.endsWith('/v1/billing/status')) {
        statusAttempts += 1;
        if (statusAttempts === 1) return Response.json({ code: 'unauthorized', message: 'Expired.' }, { status: 401 });
        return Response.json({ plan: null, status: 'free', paidThrough: null, periodEnd: null, cancelAtPeriodEnd: false, canManage: false });
      }
      if (target.endsWith('/v1/billing/checkout')) return Response.json({ url: checkoutUrl });
      if (target.endsWith('/v1/billing/change')) return Response.json({ changed: true });
      if (target.endsWith('/v1/billing/portal')) return Response.json({ url: 'https://evil.example/portal' });
      throw new Error('unexpected URL ' + url);
    };
    const account = await import('./server/hosted-account.ts');
    const started = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    await account.exchangeHostedOAuthCode(started.flowId, 'auth-code-1');
    const status = await account.fetchHostedBillingStatus();
    const input = { priceId: 'price_plus', referral: { requestId: 'a', expectedAccountSubject: 'user-1',
      expectedReferralRevision: '0', benefit: 'standard' } };
    const generation = account.hostedAccountGeneration();
    const checkout = await account.createHostedCheckout(input, generation);
    const portal = await account.createHostedBillingPortal().then(() => 'opened', (error) => error.message);
    checkoutUrl = 'http://checkout.stripe.com/c/pay/cs_test_2';
    const insecure = await account.createHostedCheckout(input, generation).then(() => 'opened', (error) => error.message);
    await account.changeHostedBilling({ action: 'downgrade', priceId: 'price_plus' });
    process.stdout.write(JSON.stringify({ calls: calls.filter((call) => call.url.includes('/v1/billing/')), status, checkout, portal, insecure }));
  `);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.calls.slice(0, 3).map((call: { authorization: string }) => call.authorization), [`Bearer ${apiToken('access-1')}`, `Bearer ${apiToken('access-2')}`, `Bearer ${apiToken('access-2')}`]);
  assert.equal(output.status.status, 'free');
  assert.deepEqual(output.calls[2].body, { priceId: 'price_plus', referral: {
    requestId: 'a', expectedAccountSubject: 'user-1', expectedReferralRevision: '0', benefit: 'standard',
  } });
  assert.equal(output.checkout.url, 'https://checkout.stripe.com/c/pay/cs_test_1');
  assert.equal(output.portal, 'Billing returned an unexpected page.');
  assert.equal(output.insecure, 'Billing returned an unexpected page.');
  assert.deepEqual(output.calls.at(-1).body, { action: 'downgrade', priceId: 'price_plus' });
  assert.equal(output.calls.at(-1).authorization, `Bearer ${apiToken('access-2')}`);
});

test('a stalled billing response times out and a later attempt can recover', () => {
  const result = runIsolated(`
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = () => timeout(20);
    globalThis.fetch = async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
    const keepAlive = setInterval(() => {}, 1000);
    const account = await import('./server/hosted-account.ts');
    const error = await account.fetchHostedBillingPlans().then(() => null, error => error.name);
    globalThis.fetch = async () => Response.json({ plans: [] });
    const plans = await account.fetchHostedBillingPlans();
    clearInterval(keepAlive);
    process.stdout.write(JSON.stringify({ error, plans }));
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { error: 'TimeoutError', plans: [] });
});

test('desktop credit refresh uses the same native transport as sign-in without a direct network fallback', () => {
  const result = runIsolated(`
    const { createAuthNetworkBridge } = await import('./electron/account/auth-network.ts');
    const calls = [];
    let creditReads = 0;
    const bridge = await createAuthNetworkBridge({ fetch: async (url, init) => {
      calls.push({ url: String(url), authorization: new Headers(init.headers).get('authorization'), version: new Headers(init.headers).get('x-stashbase-client-version') });
      if (String(url).endsWith('/v1/agent/usage?include=credits-v1')) {
        if (++creditReads === 1) return Response.json({ code: 'auth_required' }, { status: 401 });
        return Response.json({
          profile: 'stashbase-agent-default', remainingPercent: 75, reservedPercent: 10,
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, windowStartedAt: null, windowEndsAt: null,
        });
      }
      return authReply(url);
    } });
    process.env.STASHBASE_AUTH_NETWORK_PORT = String(bridge.port);
    process.env.STASHBASE_AUTH_NETWORK_TOKEN = bridge.token;
    globalThis.fetch = async () => { throw new Error('Direct network access is unavailable; use the system proxy'); };
    try {
      const account = await import('./server/hosted-account.ts');
      const started = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
      await account.exchangeHostedOAuthCode(started.flowId, 'fixture-code');
      const allowance = await account.fetchHostedAgentAllowance();
      process.stdout.write(JSON.stringify({ allowance, calls }));
    } finally { bridge.close(); }
  `);
  assert.equal(result.status, 0, result.stderr);
  const { allowance, calls } = JSON.parse(result.stdout);
  assert.equal(allowance.remainingPercent, 75);
  assert.equal(allowance.reservedPercent, 10);
  const usage = calls.filter((call: { url: string }) => call.url.endsWith('/v1/agent/usage?include=credits-v1'));
  assert.equal(usage.length, 2, 'one native 401 refresh retries the credit read once');
  assert.ok(usage.every((call: { authorization: string; version: string }) => call.authorization === `Bearer ${apiToken('access-1')}` && call.version));
});

test('Google and email sign-in use authentication service time on a skewed desktop clock', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const { createAuthNetworkBridge } = await import('./electron/account/auth-network.ts');
    const realNow = Date.now.bind(Date);
    const realMonotonicNow = performance.now.bind(performance);
    let elapsed = 0;
    Object.defineProperty(performance, 'now', { value: () => realMonotonicNow() + elapsed });
    let skew = 3 * 60 * 60 * 1000;
    Date.now = () => realNow() + elapsed + skew;
    let tokenRequests = 0;
    let includeDate = true;
    const tokens = [];
    const bridge = await createAuthNetworkBridge({ fetch: async (url) => {
      const now = Math.floor((realNow() + elapsed) / 1000);
      const headers = includeDate ? { date: new Date(now * 1000).toUTCString() } : {};
      if (String(url).endsWith('/electron/token') || String(url).endsWith('/desktop/email/verify')) {
        return Response.json({ token: 'session-token' }, { headers });
      }
      if (String(url).endsWith('/get-session')) return Response.json({
        session: { id: 'session-id', expiresAt: new Date((now + 30 * 86400) * 1000).toISOString() },
        user: { id: 'user-1', email: 'person@example.com', emailVerified: true },
      }, { headers });
      if (String(url).endsWith('/token')) {
        const token = 'fixture.' + Buffer.from(JSON.stringify({ sub: 'user-1', session_id: 'session-id', iat: now, exp: now + 300 })).toString('base64url') + '.' + ++tokenRequests;
        tokens.push(token);
        return Response.json({ token }, { headers });
      }
      if (String(url).endsWith('/email/send') || String(url).endsWith('/sign-out')) return Response.json({ success: true }, { headers });
      throw new Error('Unexpected auth request: ' + url);
    } });
    process.env.STASHBASE_AUTH_NETWORK_PORT = String(bridge.port);
    process.env.STASHBASE_AUTH_NETWORK_TOKEN = bridge.token;
    globalThis.fetch = async () => { throw new Error('Direct network access is unavailable'); };
    try {
      const account = await import('./server/hosted-account.ts');
      const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
      await account.exchangeHostedOAuthCode(flow.flowId, 'code');
      assert.equal(await account.hostedAccessToken(), tokens[0]);
      assert.equal(tokenRequests, 1, 'a fresh token must be reused even with a fast clock');
      elapsed += 4 * 60 * 1000 + 1_000;
      includeDate = false;
      assert.equal(await account.hostedAccessToken(), tokens[1], 'refresh uses elapsed service time');
      includeDate = true;
      await account.signOutHostedAccount();
      skew = -3 * 60 * 60 * 1000;
      const email = await account.sendHostedEmail('person@example.com');
      await account.verifyHostedEmail(email.flowId, '123456');
      assert.equal(await account.hostedAccessToken(), tokens[2]);
      assert.equal(tokenRequests, 3);
      elapsed += 4 * 60 * 1000 + 1_000;
      assert.equal(await account.hostedAccessToken(), tokens[3], 'a slow clock must not keep an expiring token');
      skew = 0;
      assert.equal(await account.hostedAccessToken(), tokens[4], 'correcting the system clock refreshes the time estimate');
      assert.equal(await account.hostedAccessToken(), tokens[4]);
      assert.equal(tokenRequests, 5);
      await account.signOutHostedAccount();
      skew = -3 * 60 * 60 * 1000;
      const pendingOAuth = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
      skew = 0;
      await account.exchangeHostedOAuthCode(pendingOAuth.flowId, 'code');
      assert.equal(await account.hostedAccessToken(), tokens[5]);
      await account.signOutHostedAccount();
      skew = -3 * 60 * 60 * 1000;
      const pendingEmail = await account.sendHostedEmail('person@example.com');
      skew = 0;
      await account.verifyHostedEmail(pendingEmail.flowId, '123456');
      assert.equal(await account.hostedAccessToken(), tokens[6]);
    } finally { bridge.close(); }
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('a slow desktop clock cannot make an expired or mismatched authentication token valid', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const now = Math.floor(Date.now() / 1000);
    Date.now = () => (now - 3 * 60 * 60) * 1000;
    const headers = { date: new Date(now * 1000).toUTCString() };
    const validClaims = { sub: 'user-1', session_id: 'session-id', iat: now, exp: now + 300 };
    const account = await import('./server/hosted-account.ts');
    const config = await import('./server/app-config.ts');
    const { telemetry } = await import('./server/telemetry.ts');
    const errors = [];
    telemetry.capture = event => {
      if (event.event === 'agent_setup_result' && event.outcome === 'failed') errors.push(event.diagnostic);
    };
    for (const [claims, code] of [
      [{ ...validClaims, exp: now - 1 }, 'AUTH_TOKEN_EXPIRED'],
      [{ ...validClaims, sub: 'other-user' }, 'AUTH_TOKEN_SUBJECT_MISMATCH'],
      [{ ...validClaims, session_id: 'other-session' }, 'AUTH_TOKEN_SESSION_MISMATCH'],
      [{ ...validClaims, exp: undefined }, 'AUTH_TOKEN_EXPIRY_INVALID'],
      [null, 'AUTH_TOKEN_MALFORMED'],
      [undefined, 'AUTH_TOKEN_MISSING'],
    ]) {
      globalThis.fetch = async (url) => {
        if (String(url).endsWith('/electron/token')) return Response.json({ token: 'session-token' }, { headers });
        if (String(url).endsWith('/get-session')) return Response.json({
          session: { id: 'session-id', expiresAt: new Date((now + 600) * 1000).toISOString() },
          user: { id: 'user-1', email: 'person@example.com', emailVerified: true },
        }, { headers });
        if (String(url).endsWith('/token')) return Response.json({ token: claims
          ? 'fixture.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature'
          : claims === null ? 'malformed-token' : undefined }, { headers });
        throw new Error('Unexpected auth request: ' + url);
      };
      const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
      await assert.rejects(account.exchangeHostedOAuthCode(flow.flowId, 'code'), { message: /invalid API token/, code });
      assert.equal(config.getHostedAccountSession(), undefined);
      assert.equal(errors.at(-1).code, code);
      assert.doesNotMatch(JSON.stringify(errors.at(-1)), /fixture\.|session-token|other-user|other-session/);
    }
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/electron/token')) return Response.json({ token: 'session-token' }, { headers });
      if (String(url).endsWith('/get-session')) return Response.json({
        session: { id: 'session-id', expiresAt: new Date((now - 1) * 1000).toISOString() },
        user: { id: 'user-1', email: 'person@example.com', emailVerified: true },
      }, { headers });
      throw new Error('An expired session must not request a token');
    };
    const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    await assert.rejects(account.exchangeHostedOAuthCode(flow.flowId, 'code'), { message: /incomplete session/, code: 'AUTH_SESSION_EXPIRED' });
    assert.equal(errors.at(-1).code, 'AUTH_SESSION_EXPIRED');
    assert.equal(config.getHostedAccountSession(), undefined);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('a restored session refreshes against service time before reusing an expired token', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const now = Math.floor(Date.now() / 1000);
    Date.now = () => (now - 3 * 60 * 60) * 1000;
    const config = await import('./server/app-config.ts');
    config.setHostedAccountSession({ userId: 'user-1', email: 'person@example.com', sessionToken: 'refresh', accessToken: 'old-token', expiresAt: now - 1 });
    const headers = { date: new Date(now * 1000).toUTCString() };
    const requests = [];
    const newToken = 'fixture.' + Buffer.from(JSON.stringify({ sub: 'user-1', session_id: 'session-id', exp: now + 300 })).toString('base64url') + '.fresh';
    globalThis.fetch = async (url) => {
      requests.push(new URL(url).pathname);
      if (String(url).endsWith('/get-session')) return Response.json({
        session: { id: 'session-id', expiresAt: new Date((now + 600) * 1000).toISOString() },
        user: { id: 'user-1', email: 'person@example.com', emailVerified: true },
      }, { headers });
      if (String(url).endsWith('/token')) return Response.json({ token: newToken }, { headers });
      throw new Error('Unexpected auth request: ' + url);
    };
    const account = await import('./server/hosted-account.ts');
    assert.equal(await account.hostedAccessToken(), newToken);
    assert.equal(await account.hostedAccessToken(), newToken);
    assert.equal(config.getHostedAccountSession().expiresAt, now + 300);
    assert.deepEqual(requests, ['/api/auth/get-session', '/api/auth/token']);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('OAuth restores a lost response through the native proxy with the same proof and a new request ID', () => {
  const result = runIsolated(`
    const { createAuthNetworkBridge } = await import('./electron/account/auth-network.ts');
    const calls = [];
    const bridge = await createAuthNetworkBridge({
      fetch: async (url) => {
        if (String(url).endsWith('/electron/token')) throw new Error('OAuth used the shared network session');
        return authReply(url);
      },
      oauthFetch: async (url, init) => {
        if (!String(url).endsWith('/electron/token')) throw new Error('OAuth network received another operation');
        calls.push({ body: JSON.parse(init.body), requestId: new Headers(init.headers).get('x-request-id') });
        if (calls.length === 1) throw new Error('net::ERR_SOCKET_NOT_CONNECTED');
        return authReply(url);
      },
    });
    process.env.STASHBASE_AUTH_NETWORK_PORT = String(bridge.port);
    process.env.STASHBASE_AUTH_NETWORK_TOKEN = bridge.token;
    globalThis.fetch = async () => { throw new Error('Unexpected direct fallback'); };
    try {
      const observations = [];
      const { telemetry } = await import('./server/telemetry.ts');
      telemetry.capture = event => { if (event.event === 'account_oauth_exchange_result') observations.push(event); return 'accepted'; };
      const account = await import('./server/hosted-account.ts');
      const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
      await account.exchangeHostedOAuthCode(flow.flowId, 'fixture-code');
      account.finishHostedOAuth(flow.flowId);
      process.stdout.write(JSON.stringify({ calls, observations, status: account.hostedOAuthStatus(flow.flowId) }));
    } finally { bridge.close(); }
  `);
  assert.equal(result.status, 0, result.stderr);
  const { calls, observations, status } = JSON.parse(result.stdout);
  assert.equal(status.state, 'complete');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.match(calls[0].body.recovery_id, /^[0-9a-f-]{36}$/);
  assert.match(calls[0].requestId, /^[0-9a-f-]{36}$/);
  assert.match(calls[1].requestId, /^[0-9a-f-]{36}$/);
  assert.notEqual(calls[0].requestId, calls[1].requestId);
  assert.deepEqual(observations.map((event: { attempt: number; outcome: string; network_stage: string; request_id: string }) => [event.attempt, event.outcome, event.network_stage, event.request_id]), [
    [1, 'failed', 'upstream', calls[0].requestId], [2, 'success', 'response', calls[1].requestId],
  ]);
  assert.equal(observations[0].diagnostic.code, 'ERR_SOCKET_NOT_CONNECTED');
  assert.doesNotMatch(JSON.stringify(observations), /fixture-code|recovery_id|code_verifier/);
});

test('OAuth exchange accepts a response after the previous ten-second deadline through the native relay', () => {
  const result = runIsolated(`
    const { createAuthNetworkBridge } = await import('./electron/account/auth-network.ts');
    let exchanges = 0;
    const bridge = await createAuthNetworkBridge({ fetch: async (url) => {
      if (String(url).endsWith('/electron/token')) {
        exchanges++;
        await new Promise(resolve => setTimeout(resolve, 10_100));
      }
      return authReply(url);
    } });
    process.env.STASHBASE_AUTH_NETWORK_PORT = String(bridge.port);
    process.env.STASHBASE_AUTH_NETWORK_TOKEN = bridge.token;
    globalThis.fetch = async () => { throw new Error('Unexpected direct fallback'); };
    try {
      const account = await import('./server/hosted-account.ts');
      const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
      await account.exchangeHostedOAuthCode(flow.flowId, 'fixture-code');
      account.finishHostedOAuth(flow.flowId);
      process.stdout.write(JSON.stringify({ exchanges, status: account.hostedOAuthStatus(flow.flowId) }));
    } finally { bridge.close(); }
  `, 45_000);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { exchanges: 1, status: { state: 'complete' } });
});

test('OAuth stops after one retry, does not retry invalid PKCE, and cancels an in-flight exchange', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const account = await import('./server/hosted-account.ts');
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new Error('net::ERR_SOCKET_NOT_CONNECTED'); };
    const interrupted = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    await assert.rejects(account.exchangeHostedOAuthCode(interrupted.flowId, 'fixture-code'), /ERR_SOCKET_NOT_CONNECTED/);
    assert.equal(calls, 2);
    calls = 0;
    globalThis.fetch = async () => { calls++; return Response.json({ code: 'INVALID_CODE_VERIFIER' }, { status: 400 }); };
    const invalid = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    await assert.rejects(account.exchangeHostedOAuthCode(invalid.flowId, 'fixture-code'), { code: 'INVALID_CODE_VERIFIER' });
    assert.equal(calls, 1);
    calls = 0;
    globalThis.fetch = async (_url, init) => {
      calls++;
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    };
    const cancelled = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    const pending = account.exchangeHostedOAuthCode(cancelled.flowId, 'fixture-code');
    account.cancelHostedOAuth(cancelled.flowId);
    await assert.rejects(pending);
    assert.equal(calls, 1);
    assert.equal(account.hostedOAuthStatus(cancelled.flowId).state, 'error');
    calls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/electron/token') && ++calls === 1)
        return Response.json({ code: 'AUTH_EXCHANGE_TEMPORARY_FAILURE' }, { status: 503 });
      return authReply(url);
    };
    const transient = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    await account.exchangeHostedOAuthCode(transient.flowId, 'fixture-code');
    account.finishHostedOAuth(transient.flowId);
    assert.equal(calls, 2);
    assert.equal(account.hostedOAuthStatus(transient.flowId).state, 'complete');
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('OAuth PKCE session persists locally and authenticates Agent allowance requests', () => {
  const result = runIsolated(`
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), body: init.body ? JSON.parse(String(init.body)) : null, authorization: new Headers(init.headers).get('authorization') });
      if (['/electron/token', '/get-session', '/token'].some(path => String(url).endsWith(path))) return authReply(url, {
        accessToken: 'access-1', sessionToken: 'refresh-1',
        user: { id: 'user-1', email: 'person@example.com', name: 'Ada Lovelace', image: 'https://lh3.googleusercontent.com/a/profile-photo' },
      });
      if (String(url).endsWith('/v1/agent/usage?include=credits-v1')) return Response.json({
        profile: 'stashbase-agent-default', remainingPercent: 75, reservedPercent: 10,
        inputTokens: 100, outputTokens: 25, cacheReadTokens: 10,
        windowStartedAt: '2026-08-01T00:00:00.000Z', windowEndsAt: '2026-08-08T00:00:00.000Z',
      });
      throw new Error('unexpected URL ' + url);
    };
    const account = await import('./server/hosted-account.ts');
    const config = await import('./server/app-config.ts');
    const started = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    await account.exchangeHostedOAuthCode(started.flowId, 'auth-code-1');
    account.finishHostedOAuth(started.flowId);
    account.noteHostedOAuthAppReturn();
    const agentAllowance = await account.fetchHostedAgentAllowance();
    const state = await account.hostedAccountState();
    process.stdout.write(JSON.stringify({ started, status: account.hostedOAuthStatus(started.flowId), calls, agentAllowance, state, session: config.getHostedAccountSession() }));
  `);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  const authorize = new URL(output.started.url);
  assert.equal(authorize.pathname, '/api/auth/desktop/start');
  assert.match(output.started.flowId, /^[0-9a-f]{64}$/);
  const redirectTo = authorize.searchParams.get('callback');
  assert.ok(redirectTo);
  assert.equal(new URL(redirectTo).pathname, '/api/account/oauth/callback');
  assert.equal(new URL(redirectTo).search, '');
  assert.equal(authorize.searchParams.get('state'), output.started.flowId);
  assert.equal(output.calls[0].body.token, 'auth-code-1');
  const expectedChallenge = crypto.createHash('sha256').update(output.calls[0].body.code_verifier).digest('base64url');
  assert.equal(authorize.searchParams.get('challenge'), expectedChallenge);
  assert.equal(output.status.state, 'complete');
  assert.equal(output.status.appReturned, true);
  assert.equal(output.calls[1].authorization, 'Bearer refresh-1');
  assert.equal(output.calls[3].authorization, `Bearer ${apiToken('access-1')}`);
  assert.equal(output.agentAllowance.remainingPercent, 75);
  assert.equal(output.agentAllowance.reservedPercent, 10);
  assert.equal(output.session.sessionToken, 'refresh-1');
  assert.equal(output.state.email, 'person@example.com');
  assert.equal(output.state.displayName, 'Ada Lovelace');
  assert.equal(output.state.avatarUrl, '/api/account/avatar');
  assert.equal('userId' in output.state, false);
  assert.equal('accessToken' in output.state, false);
  assert.equal('sessionToken' in output.state, false);
  assert.equal('user_metadata' in output.state, false);
});

test('duplicate browser callbacks share one exchange and stale callbacks cannot cancel a successful login', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const express = (await import('express')).default;
    const account = await import('./server/hosted-account.ts');
    const { mount } = await import('./server/routes/account.ts');
    const { telemetry } = await import('./server/telemetry.ts');
    const outcomes = [];
    telemetry.capture = event => { if (event.event === 'account_login_result') outcomes.push(event.outcome); };
    const localFetch = globalThis.fetch;
    let entered, finish, exchanges = 0;
    const started = new Promise(resolve => { entered = resolve; });
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/sign-out')) return new Response(null, { status: 204 });
      if (String(url).endsWith('/electron/token')) {
        exchanges++;
        entered();
        await new Promise(resolve => { finish = resolve; });
      }
      return authReply(url);
    };
    const app = express();
    mount(app, { appReturnToken: 'test' });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const base = 'http://127.0.0.1:' + server.address().port;
      const flow = account.beginHostedOAuth('google', base);
      const callback = (code) => localFetch(base + '/api/account/oauth/callback?state=' + flow.flowId + '&code=' + code);
      const first = callback('fixture-code');
      await started;
      const duplicate = callback('fixture-code');
      assert.equal((await callback('different-code')).status, 400);
      assert.equal((await localFetch(base + '/api/account/oauth/callback?state=' + flow.flowId + '&error=access_denied')).status, 400);
      assert.equal(account.hostedOAuthStatus(flow.flowId).state, 'pending');
      finish();
      assert.deepEqual((await Promise.all([first, duplicate])).map(response => response.status), [200, 200]);
      assert.equal((await callback('fixture-code')).status, 200);
      assert.equal(exchanges, 1);
      assert.deepEqual(outcomes, ['success']);
      assert.equal(account.hostedOAuthStatus(flow.flowId).state, 'complete');
      await account.signOutHostedAccount();
      assert.equal((await callback('fixture-code')).status, 400);
      assert.equal(exchanges, 1);
    } finally { server.closeAllConnections(); server.close(); }
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('OAuth recovers a response-body interruption and transient session read without re-exchanging, and redacts echoed proof', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const { telemetry } = await import('./server/telemetry.ts');
    const observations = [];
    telemetry.capture = event => { if (event.event === 'account_oauth_exchange_result' || event.event === 'agent_setup_result') observations.push(event); };
    const account = await import('./server/hosted-account.ts');
    const bodies = [];
    let reads = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/electron/token')) {
        const proof = JSON.parse(init.body);
        bodies.push(proof);
        if (bodies.length === 1) return new Response(new ReadableStream({ start(controller) {
          controller.error(Object.assign(new Error('lost response ' + JSON.stringify(proof)), { code: 'ECONNRESET' }));
        } }));
      }
      if (String(url).endsWith('/get-session') && ++reads === 1) throw new Error('net::ERR_SOCKET_NOT_CONNECTED');
      return authReply(url);
    };
    const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    await account.exchangeHostedOAuthCode(flow.flowId, 'fixture-code');
    account.finishHostedOAuth(flow.flowId);
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[0], bodies[1]);
    assert.equal(reads, 2);
    assert.equal(account.hostedOAuthStatus(flow.flowId).state, 'complete');
    const failedFlow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    let invalidProof;
    globalThis.fetch = async (_url, init) => {
      invalidProof = JSON.parse(init.body);
      return Response.json({ code: 'INVALID_CODE_VERIFIER', message: JSON.stringify(invalidProof) }, { status: 400 });
    };
    await assert.rejects(account.exchangeHostedOAuthCode(failedFlow.flowId, 'other-fixture-code'));
    const serialized = JSON.stringify(observations) + JSON.stringify(account.hostedOAuthStatus(failedFlow.flowId));
    for (const proof of [bodies[0], invalidProof]) for (const secret of Object.values(proof)) assert.ok(!serialized.includes(secret));
    assert.ok(serialized.includes('ECONNRESET'));
    assert.ok(serialized.includes('INVALID_CODE_VERIFIER'));
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('OAuth callback explains transport failures without exposing login credentials', () => {
  const result = runIsolated(`
    const express = (await import('express')).default;
    const account = await import('./server/hosted-account.ts');
    const { mount } = await import('./server/routes/account.ts');
    const localFetch = globalThis.fetch;
    const app = express();
    mount(app, { appReturnToken: 'test' });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const replies = [];
    try {
      for (const code of ['ENOTFOUND', 'ECONNRESET', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_PROXY_CONNECTION_FAILED', 'ETIMEDOUT']) {
        const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
        globalThis.fetch = async () => {
          throw new TypeError('fetch failed', { cause: Object.assign(new Error('private-auth-code private-verifier'), { code }) });
        };
        const response = await localFetch('http://127.0.0.1:' + server.address().port + '/api/account/oauth/callback?code=private-auth-code&state=' + flow.flowId);
        replies.push({ code, status: response.status, html: await response.text(), flow: account.hostedOAuthStatus(flow.flowId) });
      }
      process.stdout.write(JSON.stringify(replies));
    } finally { server.closeAllConnections(); server.close(); }
  `);
  assert.equal(result.status, 0, result.stderr);
  for (const reply of JSON.parse(result.stdout)) {
    assert.equal(reply.status, 400);
    assert.match(reply.html, /Sign-in failed/);
    assert.match(reply.html, /exchange/i);
    assert.ok(reply.html.includes(reply.code), reply.html);
    assert.ok(reply.flow.error.includes(reply.code));
    assert.doesNotMatch(reply.html, /private-auth-code|private-verifier|fetch failed/);
  }
});

test('allowance HTTP failures preserve upstream metadata and network causes only in diagnostics', () => {
  const result = runIsolated(`
    const express = (await import('express')).default;
    const { httpErrorReporting } = await import('./server/error-reporting.ts');
    const { errorDiagnostic } = await import('./server/error-diagnostics.ts');
    const { mount } = await import('./server/routes/account.ts');
    const config = await import('./server/app-config.ts');
    config.setHostedAccountSession({ userId: 'account-test', email: 'account@example.test', accessToken: 'private-access', sessionToken: 'private-refresh', expiresAt: 4102444800000 });
    const localFetch = globalThis.fetch;
    let networkFailure = false;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/api/auth/')) return authReply(url, { user: { id: 'account-test', email: 'account@example.test' } });
      if (networkFailure) throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket closed token=private-token'), { code: 'ECONNRESET' }) });
      return new Response('<html>private-response-body</html>', { status: 404, headers: { 'x-request-id': 'upstream-request-42', 'content-type': 'text/html' } });
    };
    const captured = [];
    const app = express();
    app.use(httpErrorReporting({
      captureError: (error, context) => captured.push({ level: 'error', diagnostic: errorDiagnostic(error), ...context }),
      captureWarning: (error, context) => captured.push({ level: 'warning', diagnostic: errorDiagnostic(error), ...context }),
    }));
    mount(app, { appReturnToken: 'test' });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const replies = [];
    try {
      for (const network of [false, true]) {
        networkFailure = network;
        const response = await localFetch('http://127.0.0.1:' + server.address().port + '/api/account/agent-usage');
        replies.push({ status: response.status, body: await response.json() });
      }
      process.stdout.write(JSON.stringify({ replies, captured }));
    } finally { server.closeAllConnections(); server.close(); }
  `);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.replies, [
    { status: 502, body: { error: 'The agent credits service failed (HTTP 404).' } },
    { status: 502, body: { error: 'fetch failed' } },
  ]);
  assert.equal(output.captured.length, 2);
  assert.equal(output.captured[0].level, 'error');
  assert.equal(output.captured[1].level, 'warning');
  const upstream = output.captured[0].diagnostic;
  assert.equal(upstream.http_status, 502);
  assert.equal(upstream.causes[0].http_status, 404);
  assert.equal(upstream.causes[0].request_id, 'upstream-request-42');
  assert.equal(upstream.causes[0].content_type, 'text/html');
  assert.ok(output.captured[1].diagnostic.causes.some((cause: { code?: string }) => cause.code === 'ECONNRESET'));
  assert.doesNotMatch(JSON.stringify(output), /private-access|private-refresh|private-token|private-response-body/);
});

test('credits and billing keep authentication loss distinct from service failure during a request', () => {
  const result = runIsolated(`
    const express = (await import('express')).default;
    const { mount } = await import('./server/routes/account.ts');
    const config = await import('./server/app-config.ts');
    const localFetch = globalThis.fetch;
    let scenario;
    globalThis.fetch = async (url) => {
      if (scenario === 'expired') return Response.json(null);
      if (scenario === 'signout-refresh' || scenario === 'signout-token') {
        if (scenario === 'signout-refresh' || String(url).endsWith('/token')) config.setHostedAccountSession(undefined);
        return authReply(url, { user: { id: 'fixture', email: 'fixture@example.test' } });
      }
      if (scenario === 'signout') {
        config.setHostedAccountSession(undefined);
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      throw new TypeError('fetch failed');
    };
    const app = express();
    mount(app, { appReturnToken: 'test' });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const replies = [];
    try {
      for (const route of ['agent-usage', 'billing/status']) {
        for (scenario of ['signed-out', 'expired', 'signout', 'signout-refresh', 'signout-token', 'network']) {
          config.setHostedAccountSession(scenario === 'signed-out' ? undefined : {
            userId: 'fixture', email: 'fixture@example.test', accessToken: 'fixture-access',
            sessionToken: 'fixture-refresh', expiresAt: ['expired', 'signout-refresh', 'signout-token'].includes(scenario) ? 0 : 4102444800,
          });
          const response = await localFetch('http://127.0.0.1:' + server.address().port + '/api/account/' + route);
          replies.push({ route, scenario, status: response.status, body: await response.json(), session: !!config.getHostedAccountSession() });
        }
      }
      process.stdout.write(JSON.stringify(replies));
    } finally { server.closeAllConnections(); server.close(); }
  `);
  assert.equal(result.status, 0, result.stderr);
  for (const reply of JSON.parse(result.stdout)) {
    assert.equal(reply.status, reply.scenario === 'network' ? 502 : 401, JSON.stringify(reply));
    assert.equal(reply.session, reply.scenario === 'network');
  }
});

test('malformed authentication responses retain native HTTP evidence without body excerpts or revocation', () => {
  const result = runIsolated(`
    const { createAuthNetworkBridge } = await import('./electron/account/auth-network.ts');
    const bridge = await createAuthNetworkBridge({ fetch: async () => new Response('private-response-secret', {
      status: 503, headers: { 'content-type': 'text/plain', 'x-request-id': 'auth-fixture-request' },
    }) });
    process.env.STASHBASE_AUTH_NETWORK_PORT = String(bridge.port);
    process.env.STASHBASE_AUTH_NETWORK_TOKEN = bridge.token;
    const account = await import('./server/hosted-account.ts');
    const config = await import('./server/app-config.ts');
    const { errorDiagnostic } = await import('./server/error-diagnostics.ts');
    config.setHostedAccountSession({ userId: 'fixture', email: 'fixture@example.test', accessToken: 'fixture-access', sessionToken: 'fixture-refresh', expiresAt: 0 });
    try { await account.hostedAccessToken(); throw new Error('Expected rejection'); }
    catch (error) { process.stdout.write(JSON.stringify({ diagnostic: errorDiagnostic(error), session: !!config.getHostedAccountSession(), authRequired: account.isHostedSignInRequired(error) })); }
    finally { bridge.close(); }
  `);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.diagnostic.http_status, 503);
  assert.equal(output.diagnostic.content_type, 'text/plain');
  assert.equal(output.diagnostic.request_id, 'auth-fixture-request');
  assert.equal(output.diagnostic.causes[0].name, 'SyntaxError');
  assert.equal(output.session, true);
  assert.equal(output.authRequired, false);
  assert.doesNotMatch(result.stdout, /private-response-secret|fixture-access|fixture-refresh/);
});

test('Google profile normalization accepts safe fields and rejects unsafe avatars', () => {
  const result = runIsolated(`
    const account = await import('./server/hosted-account.ts');
    process.stdout.write(JSON.stringify({
      safe: account.normalizedGoogleProfile({ name: '  Grace   Hopper  ', image: 'https://lh3.googleusercontent.com/a/photo' }),
      unsafe: account.normalizedGoogleProfile({ name: 'Person', image: 'http://lh3.googleusercontent.com/a/photo', raw_provider_token: 'secret' }),
    }));
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    safe: { displayName: 'Grace Hopper', avatarUrl: 'https://lh3.googleusercontent.com/a/photo' },
    unsafe: { displayName: 'Person' },
  });
});

test('persisted account sessions normalize and allowlist optional profile fields', () => {
  const result = runIsolated(`
    const config = await import('./server/app-config.ts');
    config.setHostedAccountSession({
      accessToken: 'access', sessionToken: 'refresh', expiresAt: 4102444800,
      userId: 'user', email: 'person@example.com', displayName: '  Ada  \\u0000 Lovelace  ',
      avatarUrl: 'http://lh3.googleusercontent.com/a/unsafe', rawProviderToken: 'secret',
    });
    process.stdout.write(JSON.stringify(config.getHostedAccountSession()));
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    accessToken: 'access',
    sessionToken: 'refresh',
    expiresAt: 4_102_444_800,
    userId: 'user',
    email: 'person@example.com',
    displayName: 'Ada Lovelace',
  });
});

test('a session without cached profile stays signed in when optional profile hydration fails', () => {
  const result = runIsolated(`
    globalThis.fetch = async () => { throw new Error('profile offline'); };
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    config.setHostedAccountSession({ accessToken: 'access', sessionToken: 'refresh', expiresAt: 4102444800, userId: 'user', email: 'legacy@example.com' });
    const state = await account.hostedAccountState(false);
    process.stdout.write(JSON.stringify({ state, session: config.getHostedAccountSession() }));
  `);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.state.signedIn, true);
  assert.equal(output.state.email, 'legacy@example.com');
  assert.equal(output.session.displayName, undefined);
});

test('a hanging optional profile lookup does not delay usable account state', () => {
  const result = runIsolated(`
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/api/auth/get-session')) return new Promise(() => {});
      throw new Error('unexpected URL ' + url);
    };
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    config.setHostedAccountSession({ accessToken: 'access', sessionToken: 'refresh', expiresAt: 4102444800, userId: 'user', email: 'legacy@example.com' });
    const outcome = await Promise.race([
      account.hostedAccountState(false).then((state) => ({ kind: 'state', state })),
      new Promise((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), 100)),
    ]);
    process.stdout.write(JSON.stringify(outcome));
    process.exit(0);
  `);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.kind, 'state');
  assert.equal(output.state.signedIn, true);
  assert.equal(output.state.email, 'legacy@example.com');
});

test('a session without cached profile hydrates optional profile data without signing in again', () => {
  const result = runIsolated(`
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/api/auth/get-session')) return authReply(url, { user: { id: 'user', email: 'legacy@example.com', name: 'Legacy Person', image: 'https://lh3.googleusercontent.com/a/legacy' } });
      return Response.json({ error: 'quota offline' }, { status: 503 });
    };
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    config.setHostedAccountSession({ accessToken: 'access', sessionToken: 'refresh', expiresAt: 4102444800, userId: 'user', email: 'legacy@example.com' });
    await account.hostedAccountState(false);
    await new Promise((resolve) => setImmediate(resolve));
    const state = await account.hostedAccountState(false);
    process.stdout.write(JSON.stringify({ state, session: config.getHostedAccountSession() }));
  `);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.state.displayName, 'Legacy Person');
  assert.equal(output.state.avatarUrl, '/api/account/avatar');
  assert.equal(output.session.avatarUrl, 'https://lh3.googleusercontent.com/a/legacy');
});

test('avatar fetch is same-host, typed, bounded, and cached', () => {
  const result = runIsolated(`
    let calls = 0;
    globalThis.fetch = async (url) => {
      calls += 1;
      if (!String(url).startsWith('https://lh3.googleusercontent.com/')) throw new Error('unexpected host');
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png', 'content-length': '3' } });
    };
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    config.setHostedAccountSession({
      accessToken: 'access', sessionToken: 'refresh', expiresAt: 4102444800,
      userId: 'user', email: 'person@example.com', avatarUrl: 'https://lh3.googleusercontent.com/a/photo',
    });
    const first = await account.hostedAccountAvatar();
    const second = await account.hostedAccountAvatar();
    process.stdout.write(JSON.stringify({ calls, contentType: first.contentType, bytes: [...first.bytes], same: first.bytes === second.bytes }));
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { calls: 1, contentType: 'image/png', bytes: [1, 2, 3], same: true });
});

test('avatar fetch rejects oversized or incorrectly typed provider responses', () => {
  const result = runIsolated(`
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    config.setHostedAccountSession({
      accessToken: 'access', sessionToken: 'refresh', expiresAt: 4102444800,
      userId: 'user', email: 'person@example.com', avatarUrl: 'https://lh3.googleusercontent.com/a/photo',
    });
    globalThis.fetch = async () => new Response('not an image', { headers: { 'content-type': 'text/html' } });
    const wrongType = await account.hostedAccountAvatar().then(() => null, (error) => error.message);
    globalThis.fetch = async () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png', 'content-length': String(2 * 1024 * 1024 + 1) } });
    const oversized = await account.hostedAccountAvatar().then(() => null, (error) => error.message);
    process.stdout.write(JSON.stringify({ wrongType, oversized }));
  `);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.match(output.wrongType, /unsupported content type/u);
  assert.match(output.oversized, /too large/u);
});

test('sign out clears display profile data with the local session', () => {
  const result = runIsolated(`
    globalThis.fetch = async () => Response.json({});
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    config.setHostedAccountSession({
      accessToken: 'access', sessionToken: 'refresh', expiresAt: 4102444800,
      userId: 'user', email: 'person@example.com', displayName: 'Person',
      avatarUrl: 'https://lh3.googleusercontent.com/a/photo',
    });
    await account.signOutHostedAccount();
    process.stdout.write(JSON.stringify({ session: config.getHostedAccountSession() ?? null, state: await account.hostedAccountState() }));
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { session: null, state: { signedIn: false, signInPrompt: false } });
});

test('concurrent hosted token refreshes share one request', () => {
  const result = runIsolated(`
    let refreshCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/api/auth/token')) refreshCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return authReply(url, { accessToken: 'access-new', user: { id: 'user', email: 'person@example.com', name: 'Existing Person', image: 'https://lh3.googleusercontent.com/a/existing' } });
    };
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    config.setHostedAccountSession({
      accessToken: 'access-old', sessionToken: 'refresh-old', expiresAt: 1,
      userId: 'user', email: 'person@example.com', displayName: 'Existing Person',
      avatarUrl: 'https://lh3.googleusercontent.com/a/existing',
    });
    const tokens = await Promise.all([account.hostedAccessToken(), account.hostedAccessToken(), account.hostedAccessToken({ forceRefresh: true })]);
    process.stdout.write(JSON.stringify({ refreshCalls, tokens, session: config.getHostedAccountSession() }));
  `);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.refreshCalls, 1);
  assert.deepEqual(output.tokens, Array(3).fill(apiToken('access-new', 'user')));
  assert.equal(output.session.sessionToken, 'refresh-old');
  assert.equal(output.session.displayName, 'Existing Person');
  assert.equal(output.session.avatarUrl, 'https://lh3.googleusercontent.com/a/existing');
});

test('a stale failed refresh cannot clear a newer hosted session', () => {
  const result = runIsolated(`
    let finishRefresh;
    globalThis.fetch = async () => new Promise((resolve) => { finishRefresh = resolve; });
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    config.setHostedAccountSession({ accessToken: 'access-old', sessionToken: 'refresh-old', expiresAt: 1, userId: 'user-old', email: 'old@example.com' });
    const pending = account.hostedAccessToken().catch((error) => error.message);
    await new Promise((resolve) => setImmediate(resolve));
    config.setHostedAccountSession({ accessToken: 'access-new', sessionToken: 'refresh-new', expiresAt: 4102444800, userId: 'user-new', email: 'new@example.com' });
    finishRefresh(Response.json({ code: 'UNAUTHORIZED' }, { status: 401 }));
    await pending;
    process.stdout.write(JSON.stringify(config.getHostedAccountSession()));
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).sessionToken, 'refresh-new');
});

test('transient refresh failures preserve credentials, while a revoked session clears them', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    const session = { accessToken: 'access', sessionToken: 'refresh', expiresAt: 1, userId: 'user', email: 'person@example.com' };
    for (const failure of [
      async () => { throw new Error('Network unavailable'); },
      async () => Response.json({ error_code: 'unexpected_failure' }, { status: 503 }),
      async () => Response.json({ error_code: 'over_request_rate_limit' }, { status: 429 }),
      async () => Response.json({ error_code: 'validation_failed' }, { status: 400 }),
      async () => Response.json({}),
    ]) {
      config.setHostedAccountSession(session);
      globalThis.fetch = failure;
      await assert.rejects(account.hostedAccessToken());
      assert.deepEqual(config.getHostedAccountSession(), session);
    }
    globalThis.fetch = async () => Response.json({ code: 'UNAUTHORIZED' }, { status: 401 });
    await assert.rejects(account.hostedAccessToken());
    assert.equal(config.getHostedAccountSession(), undefined);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('sign-out invalidates both delayed and not-yet-exchanged OAuth callbacks', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090', 'window');
    let finish;
    const revoked = [];
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/sign-out')) {
        revoked.push(new Headers(init.headers).get('authorization'));
        return new Response(null, { status: 204 });
      }
      return new Promise(resolve => { finish = resolve; });
    };
    const pending = account.exchangeHostedOAuthCode(flow.flowId, 'code');
    await account.signOutHostedAccount();
    finish(Response.json({ token: 'late-session' }));
    await assert.rejects(pending);
    assert.deepEqual(revoked, ['Bearer late-session']);
    assert.equal(config.getHostedAccountSession(), undefined);
    const unopened = account.beginHostedOAuth('google', 'http://127.0.0.1:8090', 'window');
    await account.signOutHostedAccount();
    globalThis.fetch = async () => { throw new Error('must not exchange'); };
    await assert.rejects(account.exchangeHostedOAuthCode(unopened.flowId, 'code'));
    assert.equal(config.getHostedAccountSession(), undefined);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('a newer OAuth attempt wins over an older exchange that is already in flight', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    const payload = (url, name) => authReply(url, { sessionToken: name, user: { id: name, email: name+'@example.com' } });
    let finish;
    globalThis.fetch = async (url) => String(url).endsWith('/sign-out')
      ? new Response(null, { status: 204 }) : new Promise(resolve => { finish = resolve; });
    const older = account.beginHostedOAuth('google', 'http://127.0.0.1:8090', 'first');
    const pending = account.exchangeHostedOAuthCode(older.flowId, 'old-code');
    const newer = account.beginHostedOAuth('google', 'http://127.0.0.1:8090', 'second');
    finish(payload('/electron/token', 'old'));
    await assert.rejects(pending);
    globalThis.fetch = async (url) => payload(url, 'new');
    await account.exchangeHostedOAuthCode(newer.flowId, 'new-code');
    assert.equal(config.getHostedAccountSession().userId, 'new');
  `);
  assert.equal(result.status, 0, result.stderr);
});


test('a stale successful refresh neither overwrites nor returns a newer account token', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    let finish;
    globalThis.fetch = async () => new Promise(resolve => { finish = resolve; });
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    config.setHostedAccountSession({accessToken:'old',sessionToken:'old',expiresAt:1,userId:'old',email:'old@example.com'});
    const pending = account.hostedAccessToken();
    const next = {accessToken:'new',sessionToken:'new',expiresAt:4102444800,userId:'new',email:'new@example.com'};
    config.setHostedAccountSession(next);
    finish(authReply('/get-session', { user: { id: 'old', email: 'old@example.com' } }));
    await assert.rejects(pending, /changed while.*refreshing/);
    assert.deepEqual(config.getHostedAccountSession(), next);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('Supabase credentials require a fresh sign-in and are never sent to Better Auth', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    let sent = 0;
    globalThis.fetch = async () => { sent++; throw Error('must not send old credentials'); };
    config.setHostedAccountSession({accessToken:'legacy-access',refreshToken:'legacy-refresh',expiresAt:4102444800,userId:'old',email:'old@example.test'});
    assert.equal(config.getHostedAccountSession(), undefined);
    await assert.rejects(account.hostedAccessToken(), /Sign in/);
    assert.equal(sent, 0);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('sign-out during the post-exchange session read cannot restore the account', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    let finish;
    globalThis.fetch = async url => String(url).endsWith('/get-session')
      ? new Promise(resolve => { finish = resolve; }) : authReply(url);
    const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    const pending = account.exchangeHostedOAuthCode(flow.flowId, 'code');
    await new Promise(resolve => setImmediate(resolve));
    await account.signOutHostedAccount();
    finish(authReply('/get-session'));
    await assert.rejects(pending, /signed out/);
    assert.equal(config.getHostedAccountSession(), undefined);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('email login keeps credentials in the host and a cancelled verification cannot restore a session', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const account = await import('./server/hosted-account.ts');
    const config = await import('./server/app-config.ts');
    let release, defer = false;
    const revoked = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/email/send')) return Response.json({success:true});
      if (path.endsWith('/desktop/email/verify')) {
        if (defer) await new Promise(resolve => { release = resolve; });
        return Response.json({token:'email-session'});
      }
      if (path.endsWith('/sign-out')) { revoked.push(init.headers.Authorization ?? init.headers.authorization); return Response.json({success:true}); }
      return authReply(url,{sessionToken:'email-session'});
    };
    const first = await account.sendHostedEmail('person@example.com');
    const signedIn = await account.verifyHostedEmail(first.flowId,'123456');
    assert.equal(signedIn.signedIn,true);
    assert.equal(config.getHostedAccountSession().sessionToken,'email-session');
    assert.equal(JSON.stringify(signedIn).includes('email-session'),false);
    await account.signOutHostedAccount();
    const second = await account.sendHostedEmail('person@example.com');
    defer = true;
    const pending = account.verifyHostedEmail(second.flowId,'123456');
    await new Promise(resolve => setTimeout(resolve,10));
    account.cancelHostedEmail(second.flowId);
    release();
    await assert.rejects(pending,/cancelled/);
    assert.equal(config.getHostedAccountSession(),undefined);
    assert.equal(revoked.length,2);
    process.stdout.write('verified');
  `);
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout,'verified');
});

test('allowance body stalls end at the owned deadline and preserve the signed-in session', () => {
  const result = runIsolated(`
    const http = await import('node:http');
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = async (url) => authReply(url, { user: { id: 'account-test', email: 'account@example.test' } });
    const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    await account.exchangeHostedOAuthCode(flow.flowId, 'code');
    const session = config.getHostedAccountSession();
    const upstream = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{');
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    globalThis.fetch = (_url, init) => nativeFetch('http://127.0.0.1:' + upstream.address().port, init);
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = ms => timeout(Math.min(ms, 100));
    let watchdog;
    try {
      const outcome = await Promise.race([
        account.fetchHostedAgentAllowance().then(value => ({ kind: 'success', value }), error => ({ kind: 'error', name: error.name })),
        new Promise(resolve => { watchdog = setTimeout(() => resolve({ kind: 'still_pending' }), 700); }),
      ]);
      assert.equal(outcome.kind, 'error', 'the credits request must not remain pending or return a successful null body');
      assert.match(outcome.name, /TimeoutError|AbortError/);
      assert.deepEqual(config.getHostedAccountSession(), session);
    } finally { clearTimeout(watchdog); upstream.closeAllConnections(); upstream.close(); }
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('allowance auth refresh cannot restart the request deadline or send after it expires', () => {
  const result = runIsolated(`
    const http = await import('node:http');
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = async (url) => authReply(url, { accessToken: 'old', sessionToken: 'refresh' });
    const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    await account.exchangeHostedOAuthCode(flow.flowId, 'code');
    let usageCalls = 0;
    let profileFinished = false;
    const upstream = http.createServer((_request, response) => {
      usageCalls++;
      if (usageCalls === 1) setTimeout(() => { response.writeHead(401); response.end('{}'); }, 70);
      else response.end('{}');
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/get-session')) { await new Promise(resolve => setTimeout(resolve, 200)); profileFinished = true; }
      if (String(url).includes('/api/auth/')) return authReply(url);
      return nativeFetch('http://127.0.0.1:' + upstream.address().port, init);
    };
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = ms => timeout(ms === 20000 ? 120 : ms);
    try {
      await assert.rejects(account.fetchHostedAgentAllowance(), error => /TimeoutError|AbortError/.test(error.name));
      assert.equal(profileFinished, false, 'this reader must stop without awaiting the shared refresh');
      await new Promise(resolve => setTimeout(resolve, 250));
      assert.equal(usageCalls, 1, 'expired requests must not dispatch another allowance read');
      assert.equal(config.getHostedAccountSession().userId, 'user-1');
    } finally { upstream.closeAllConnections(); upstream.close(); }
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('signed-in mailbox proof retains the session and the signed-out login guard', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const account = await import('./server/hosted-account.ts');
    const config = await import('./server/app-config.ts');
    const session = {accessToken:'access',sessionToken:'current',expiresAt:4102444800,userId:'owner',email:'owner@example.test'};
    config.setHostedAccountSession(session);
    const paths = [];
    globalThis.fetch = async (url, init) => {
      paths.push(new URL(url).pathname);
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer current');
      return Response.json({ success: true });
    };
    await assert.rejects(account.sendHostedEmail('other@example.test'), /Sign out before/);
    await account.accountOperation('/account/email/send', { action: 'send' });
    await account.accountOperation('/account/email/verify', { action: 'verify', otp: '123456' });
    assert.deepEqual(paths, ['/api/auth/account/email/send', '/api/auth/account/email/verify']);
    assert.deepEqual(config.getHostedAccountSession(), session);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('referral routes fence the account, hold Checkout during claim, and recover guarded attempts', () => {
  const result = runIsolated(`
    const express = (await import('express')).default;
    const { mount } = await import('./server/routes/account.ts');
    const { setHostedAccountSession } = await import('./server/app-config.ts');
    const { hostedAccountGeneration } = await import('./server/hosted-account.ts');
    const localFetch = globalThis.fetch;
    const subject = '11111111-1111-4111-8111-111111111111';
    const campaignVersionId = '22222222-2222-4222-8222-222222222222';
    const firstCode = '0123456789ABC';
    const code = '1123456789ABC';
    const at = '2026-11-23T10:00:00.000Z';
    const session = { userId: subject, email: 'fixture@example.test', accessToken: 'private-token',
      sessionToken: 'private-session', expiresAt: 4102444800 };
    setHostedAccountSession(session);
    const generation = hostedAccountGeneration();
    const terms = { campaignVersionId, creditUnit: 'credits-v1', qualifyingPlans: ['plus', 'pro'],
      inviterCredits: '0.250000000', inviteeCredits: '0.250000000', enrollmentOpensAt: at,
      enrollmentClosesAt: at, hintDays: 14, claimDays: 14, paymentDays: 45,
      confirmationDays: 7, grantDays: 30 };
    const binding = { referralId: campaignVersionId, state: 'awaiting_payment', reason: null,
      reviewHeld: false, boundAt: at, paymentDeadlineAt: at, paidAt: null,
      confirmationDueAt: null, rewardedAt: null, ownGrantId: null, trial: null, terms };
    const me = { accountSubject: subject, referralRevision: '0', creditUnit: 'credits-v1',
      invitation: null, claimEligibility: 'eligible', binding: null,
      activity: [{ id: '33333333-3333-4333-8333-333333333333', kind: 'refund',
        at, beforeCredits: '0.125000000', afterCredits: '0.250000000', reason: 'payment_restored' }],
      summary: { registered: 0, confirming: 0, rewarded: 0, bonusAvailableCredits: '0.000000000', nextBonusExpiryAt: null } };
    const claims = [], checkouts = [], previews = [];
    let signalClaim, unblockClaim, signalHistory, unblockHistory;
    const claimStarted = new Promise(resolve => signalClaim = resolve);
    const claimWait = new Promise(resolve => unblockClaim = resolve);
    const historyStarted = new Promise(resolve => signalHistory = resolve);
    const historyWait = new Promise(resolve => unblockHistory = resolve);
    globalThis.fetch = async (target, init) => {
      const url = new URL(target);
      if (url.pathname.startsWith('/api/auth/')) return authReply(url, { user: { id: subject, email: session.email } });
      if (url.pathname === '/v1/referrals/me') return Response.json(me);
      if (url.pathname === '/v1/referrals/resolve') {
        previews.push(new Headers(init.headers).get('authorization'));
        return Response.json({ available: true, code: url.searchParams.get('code'), terms });
      }
      if (url.pathname === '/v1/referrals/claim') {
        claims.push(JSON.parse(init.body));
        if (claims.length === 1) {
          signalClaim();
          await claimWait;
          return Response.json({ code: 'service_unavailable', message: 'provider secret' }, { status: 503 });
        }
        Object.assign(me, { binding, claimEligibility: 'bound', referralRevision: '1' });
        return Response.json({ accountSubject: subject, binding, referralRevision: '1' });
      }
      if (url.pathname === '/v1/billing/checkout') {
        checkouts.push(JSON.parse(init.body));
        if (checkouts.length === 1) throw new TypeError('connection lost');
        if (checkouts.length === 3) return Response.json({ code: 'billing_checkout_closed' }, { status: 409 });
        return Response.json({ url: 'https://checkout.stripe.com/c/pay/story' });
      }
      if (url.pathname === '/v1/referrals/history') {
        signalHistory();
        await historyWait;
        return Response.json({ code: 'auth_required' }, { status: 401 });
      }
      throw new Error('unexpected upstream request ' + url.pathname);
    };
    const app = express();
    app.use(express.json());
    mount(app, { appReturnToken: 'fixture' });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port + '/api/account';
    const read = (path) => localFetch(base + path + '?generation=' + generation);
    const post = (path, body) => localFetch(base + path, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ generation, ...body }) });
    const claim = (code) => post('/referrals/claim', { code, campaignVersionId, referralRevision: '0' });
    const checkout = (benefit, extras) => post('/billing/checkout', { priceId: 'price_same',
      referralRevision: benefit === 'standard' ? '0' : '1', benefit, ...extras });
    try {
      const initial = await read('/referrals/me');
      const first = await initial.json();
      await post('/referrals/preview', { code: firstCode });
      await post('/referrals/preview', { code });
      const replaced = await (await claim(firstCode)).json();
      const pending = await (await checkout('standard')).json();
      const inFlight = claim(code);
      await claimStarted;
      const competing = await (await checkout('standard')).json();
      unblockClaim();
      const failure = await (await inFlight).json();
      const retried = await claim(code);
      const invalidConsent = await checkout('discount');
      const referredFailure = await checkout('referral');
      const referred = await checkout('referral');
      const closed = await (await checkout('discount', { confirmImmediatePayment: true })).json();
      const renewed = await checkout('discount', { confirmImmediatePayment: true });
      const oldHistory = read('/referrals/history');
      await historyStarted;
      setHostedAccountSession({ ...session, sessionToken: 'new-session', accessToken: 'new-token' });
      unblockHistory();
      const stale = await (await oldHistory).json();
      const staleMutation = await (await checkout('referral')).json();
      process.stdout.write(JSON.stringify({ first, cache: initial.headers.get('cache-control'),
        replaced, pending, competing, failure, ref: referred.status, referredFailure: referredFailure.status,
        retried: retried.status, invalidConsent: invalidConsent.status, closed, renewed: renewed.status,
        stale, staleMutation, claims, checkouts, previews }));
    } finally { server.closeAllConnections(); server.close(); }
  `);
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.cache, 'private, no-store');
  assert.equal(out.first.accountSubject, undefined);
  assert.equal(out.first.referralRevision, '0');
  assert.deepEqual(out.first.activity, [{
    id: '33333333-3333-4333-8333-333333333333',
    kind: 'refund',
    at: '2026-11-23T10:00:00.000Z',
    beforeCredits: '0.125000000',
    afterCredits: '0.250000000',
    reason: 'payment_restored',
  }]);
  assert.deepEqual(out.previews, [null, null]);
  assert.equal(out.replaced.code, 'referral_preview_changed');
  assert.equal(out.pending.code, 'referral_decision_required');
  assert.equal(out.competing.code, 'referral_operation_in_progress');
  assert.equal(out.failure.code, 'service_unavailable');
  assert.doesNotMatch(out.failure.error, /provider secret/);
  assert.equal(out.retried, 204);
  assert.equal(out.claims.length, 2);
  assert.deepEqual(out.claims[0], out.claims[1]);
  assert.equal(out.invalidConsent, 400);
  assert.equal(out.referredFailure, 502);
  assert.equal(out.ref, 200);
  assert.equal(out.closed.code, 'billing_checkout_closed');
  assert.equal(out.renewed, 200);
  assert.equal(out.checkouts.length, 4);
  assert.deepEqual(out.checkouts[0], out.checkouts[1]);
  assert.notEqual(out.checkouts[1].referral.requestId, out.checkouts[2].referral.requestId);
  assert.notEqual(out.checkouts[2].referral.requestId, out.checkouts[3].referral.requestId);
  assert.equal(out.checkouts[3].referral.confirmImmediatePayment, true);
  assert.equal(out.stale.code, 'referral_account_changed');
  assert.equal(out.staleMutation.code, 'referral_account_changed');
});

test('email OTP sign-in emits account login telemetry with method and entry and dismisses launch prompt', () => {
  const result = runIsolated(`
    let verifyCount = 0;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.endsWith('/api/auth/email/send')) return Response.json({ ok: true });
      if (target.endsWith('/api/auth/desktop/email/verify')) {
        verifyCount += 1;
        if (verifyCount === 1) return Response.json({ code: 'otp_invalid' }, { status: 400 });
        return Response.json({ token: 'refresh-email' });
      }
      if (['/get-session', '/token'].some(path => target.endsWith(path))) {
        return authReply(url, { accessToken: 'access-email', sessionToken: 'refresh-email', user: { id: 'user-email', email: 'email@example.com' } });
      }
      throw new Error('unexpected URL ' + url);
    };
    const { telemetry } = await import('./server/telemetry.ts');
    const captured = [];
    const originalCapture = telemetry.capture.bind(telemetry);
    telemetry.capture = (event) => {
      captured.push(event);
      return originalCapture(event);
    };
    const account = await import('./server/hosted-account.ts');
    const started = await account.sendHostedEmail('email@example.com', 'launch');
    let failedError = null;
    try { await account.verifyHostedEmail(started.flowId, '000000'); }
    catch (error) { failedError = error.message; }
    const state = await account.verifyHostedEmail(started.flowId, '123456');
    process.stdout.write(JSON.stringify({ captured, failedError, state }));
  `);
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.match(out.failedError, /incorrect or expired/i);
  assert.equal(out.state.signedIn, true);
  assert.equal(out.state.signInPrompt, false);
  assert.deepEqual(
    out.captured.filter((e: { event: string }) => e.event.startsWith('account_login_')),
    [
      { event: 'account_login_started', method: 'email', entry: 'launch' },
      { event: 'account_login_result', outcome: 'failed', method: 'email', entry: 'launch' },
      { event: 'account_login_result', outcome: 'success', method: 'email', entry: 'launch' },
    ],
  );
});

test('incomplete hosted login flows emit cancelled telemetry for user cancel, supersede, and timeout', () => {
  const result = runIsolated(`
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/api/auth/email/send')) return Response.json({ ok: true });
      throw new Error('unexpected URL ' + url);
    };
    const { telemetry } = await import('./server/telemetry.ts');
    const captured = [];
    const originalCapture = telemetry.capture.bind(telemetry);
    telemetry.capture = (event) => {
      captured.push(event);
      return originalCapture(event);
    };
    const account = await import('./server/hosted-account.ts');

    // 1. User cancels Google OAuth
    const oauthCancelled = account.beginHostedOAuth('google', 'http://127.0.0.1:8090', undefined, 'account', 'launch');
    account.cancelHostedOAuth(oauthCancelled.flowId);
    // Repeated cancel is idempotent
    account.cancelHostedOAuth(oauthCancelled.flowId);

    // 2. Newer Google OAuth supersedes earlier pending Google OAuth (cancelled/superseded, not failed)
    const oauthFirst = account.beginHostedOAuth('google', 'http://127.0.0.1:8090', undefined, 'account', 'sidebar');
    const oauthSecond = account.beginHostedOAuth('google', 'http://127.0.0.1:8090', undefined, 'account', 'sidebar');
    const supersededStatus = account.hostedOAuthStatus(oauthFirst.flowId);

    // 3. Switching to email OTP supersedes the second pending Google OAuth, then user cancels email OTP
    const emailFirst = await account.sendHostedEmail('a@example.com', 'settings');
    account.cancelHostedEmail(emailFirst.flowId);
    account.cancelHostedEmail(emailFirst.flowId);

    // 4. Expired Google OAuth emits cancelled/timeout when pruned on status check (once)
    const realNow = performance.now.bind(performance);
    let fakeNow = realNow();
    Object.defineProperty(performance, 'now', { value: () => fakeNow, configurable: true });
    try {
      const oauthExpired = account.beginHostedOAuth('google', 'http://127.0.0.1:8090', undefined, 'account', 'agent');
      fakeNow += 10 * 60 * 1000 + 1;
      const expiredOAuthStatus = account.hostedOAuthStatus(oauthExpired.flowId);

      // 5. Expired email OTP emits cancelled/timeout without also emitting failed
      const emailExpired = await account.sendHostedEmail('b@example.com', 'titlebar');
      fakeNow += 5 * 60 * 1000 + 1;
      let expiredEmailError = null;
      try { await account.verifyHostedEmail(emailExpired.flowId, '123456'); }
      catch (error) { expiredEmailError = error.message; }
      // Calling verify again after pruning must not emit a duplicate failed event.
      try { await account.verifyHostedEmail(emailExpired.flowId, '123456'); }
      catch { /* expected expired */ }

      process.stdout.write(JSON.stringify({
        loginEvents: captured.filter((e) => e.event === 'account_login_result'),
        setupEvents: captured.filter((e) => e.event === 'agent_setup_result'),
        supersededStatus,
        expiredOAuthStatus,
        expiredEmailError,
        oauthSecondId: oauthSecond.flowId,
      }));
    } finally {
      delete performance.now;
    }
  `);
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.supersededStatus.state, 'error');
  assert.equal(out.expiredOAuthStatus.state, 'error');
  assert.match(out.expiredEmailError, /expired/i);
  assert.deepEqual(out.loginEvents, [
    { event: 'account_login_result', outcome: 'cancelled', reason: 'user_cancelled', method: 'google', entry: 'launch' },
    { event: 'account_login_result', outcome: 'cancelled', reason: 'superseded', method: 'google', entry: 'sidebar' },
    { event: 'account_login_result', outcome: 'cancelled', reason: 'superseded', method: 'google', entry: 'sidebar' },
    { event: 'account_login_result', outcome: 'cancelled', reason: 'user_cancelled', method: 'email', entry: 'settings' },
    { event: 'account_login_result', outcome: 'cancelled', reason: 'timeout', method: 'google', entry: 'agent' },
    { event: 'account_login_result', outcome: 'cancelled', reason: 'timeout', method: 'email', entry: 'titlebar' },
  ]);
  assert.equal(out.setupEvents.length, 6);
  assert.ok(out.setupEvents.every((e: { runtime: string; stage: string; outcome: string }) => (
    e.runtime === 'stashbase' && e.stage === 'login' && e.outcome === 'cancelled'
  )));
});


test('native OTP and browser OAuth forward an admitted installation proof while preserving login fields', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const { installationAttribution } = await import('./server/installation-attribution.ts');
    const proof = { download_id: 'a'.repeat(32), installation_id: '11111111-1111-4111-8111-111111111111' };
    installationAttribution.proof = () => proof;
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target.endsWith('/api/auth/email/send')) return Response.json({ ok: true });
      if (target.endsWith('/api/auth/desktop/email/verify')) {
        assert.deepEqual(JSON.parse(init.body), { email: 'email@example.com', otp: '123456', attribution: proof });
        return Response.json({ token: 'refresh-email' });
      }
      if (['/get-session', '/token'].some(path => target.endsWith(path))) return authReply(url, { accessToken: 'access-email', sessionToken: 'refresh-email', user: { id: 'user-email', email: 'email@example.com' } });
      throw Error('unexpected auth request');
    };
    const account = await import('./server/hosted-account.ts');
    const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    const authorize = new URL(flow.url);
    assert.equal(authorize.searchParams.get('installation_id'), proof.installation_id);
    assert.equal(authorize.searchParams.get('download_id'), proof.download_id);
    assert.equal(authorize.searchParams.get('state'), flow.flowId);
    assert.equal(authorize.searchParams.get('challenge').length, 43);
    const email = await account.sendHostedEmail('email@example.com');
    assert.equal((await account.verifyHostedEmail(email.flowId, '123456')).signedIn, true);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('session refresh retries once on transient connection drops and never asks signed-in users to sign in again', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const { createAuthNetworkBridge } = await import('./electron/account/auth-network.ts');
    let getSessionCalls = 0;
    let tokenCalls = 0;
    let alwaysFail = false;
    const bridge = await createAuthNetworkBridge({ fetch: async (url) => {
      const target = String(url);
      if (alwaysFail) throw new Error('net::ERR_CONNECTION_CLOSED');
      if (target.endsWith('/get-session')) {
        getSessionCalls += 1;
        if (getSessionCalls === 1) throw new Error('net::ERR_CONNECTION_CLOSED');
        return authReply(url, { user: { id: 'user-1', email: 'person@example.com' } });
      }
      if (target.endsWith('/token')) {
        tokenCalls += 1;
        if (tokenCalls === 1) throw new Error('net::ERR_CONNECTION_RESET');
        return authReply(url, { accessToken: 'refreshed-jwt', user: { id: 'user-1', email: 'person@example.com' } });
      }
      throw new Error('unexpected url: ' + target);
    } });
    process.env.STASHBASE_AUTH_NETWORK_PORT = String(bridge.port);
    process.env.STASHBASE_AUTH_NETWORK_TOKEN = bridge.token;
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    try {
      const saved = { userId: 'user-1', email: 'person@example.com', accessToken: 'old-jwt', sessionToken: 'session-1', expiresAt: 0 };
      config.setHostedAccountSession(saved);
      const token = await account.hostedAccessToken();
      assert.match(token, /\.refreshed-jwt$/);
      assert.equal(getSessionCalls, 2);
      assert.equal(tokenCalls, 2);

      alwaysFail = true;
      config.setHostedAccountSession(saved);
      let failure;
      try { await account.hostedAccessToken(); } catch (error) { failure = error; }
      assert.ok(failure instanceof Error);
      assert.match(failure.message, /ERR_CONNECTION_CLOSED/);
      assert.match(failure.message, /try again/i);
      assert.doesNotMatch(failure.message, /start sign-in again/i);
      assert.equal(account.isHostedSignInRequired(failure), false);
      assert.deepEqual(config.getHostedAccountSession(), saved);
    } finally {
      bridge.close();
    }
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('GET /api/account/agent-usage aborts upstream work without reporting an error when the client disconnects', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const express = (await import('express')).default;
    const { mount } = await import('./server/routes/account.ts');
    const { httpErrorReporting } = await import('./server/error-reporting.ts');
    const config = await import('./server/app-config.ts');
    config.setHostedAccountSession({
      userId: 'disconnect-test', email: 'disconnect@example.test',
      accessToken: 'private-access', sessionToken: 'private-refresh', expiresAt: 4102444800000,
    });
    const localFetch = globalThis.fetch;
    let upstreamStarted;
    const started = new Promise(resolve => { upstreamStarted = resolve; });
    let upstreamAborted;
    const aborted = new Promise(resolve => { upstreamAborted = resolve; });
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/api/auth/')) return authReply(url, { user: { id: 'disconnect-test', email: 'disconnect@example.test' } });
      upstreamStarted();
      return await new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) { reject(new Error('missing signal')); return; }
        signal.addEventListener('abort', () => { upstreamAborted(signal.reason?.name ?? 'AbortError'); reject(signal.reason); }, { once: true });
      });
    };
    const captured = [];
    const app = express();
    app.use(httpErrorReporting({
      captureError: (error, context) => captured.push({ level: 'error', error: String(error), ...context }),
      captureWarning: (error, context) => captured.push({ level: 'warning', error: String(error), ...context }),
    }));
    mount(app, { appReturnToken: 'test' });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const client = new AbortController();
      const pending = localFetch('http://127.0.0.1:' + server.address().port + '/api/account/agent-usage', { signal: client.signal });
      await started;
      client.abort();
      await assert.rejects(pending, { name: 'AbortError' });
      const abortReason = await Promise.race([
        aborted,
        new Promise(resolve => setTimeout(() => resolve('still-running'), 2000)),
      ]);
      assert.equal(abortReason, 'AbortError');
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.deepEqual(captured, []);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('hostedAccessToken retries with a fresh attempt timeout when the first /get-session attempt times out', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = ms => nativeTimeout(ms === 10_000 ? 60 : ms === 25_000 ? 1_000 : ms);
    config.setHostedAccountSession({
      userId: 'user-1', email: 'person@example.test',
      accessToken: 'stale-access', sessionToken: 'session-token', expiresAt: 0,
    });
    let sessionCalls = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/get-session')) {
        sessionCalls++;
        if (sessionCalls === 1) {
          return await new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
          });
        }
      }
      return authReply(url, { user: { id: 'user-1', email: 'person@example.test' }, accessToken: 'fresh-access' });
    };
    const keepAlive = setInterval(() => {}, 25);
    try {
      const token = await account.hostedAccessToken();
      assert.equal(sessionCalls, 2, 'attempt 1 timeout must not abort the outer refresh deadline before attempt 2 runs');
      assert.equal(token, config.getHostedAccountSession().accessToken);
      assert.notEqual(token, 'stale-access');
    } finally {
      clearInterval(keepAlive);
    }
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('hostedAccessToken falls back to an unexpired cached token on transient refresh errors, but never on forceRefresh, expiry, or 401', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const config = await import('./server/app-config.ts');
    const account = await import('./server/hosted-account.ts');
    let elapsed = 0;
    const baseNow = Date.now();
    const basePerf = performance.now();
    Date.now = () => baseNow + elapsed;
    performance.now = () => basePerf + elapsed;
    const nowSec = Math.floor(baseNow / 1000);
    const headers = () => ({ date: new Date(baseNow + elapsed).toUTCString() });
    const jwt = (exp) => ['eyJhbGciOiJFUzI1NiJ9', Buffer.from(JSON.stringify({ sub: 'user-1', session_id: 'session-id', exp })).toString('base64url'), 'sig'].join('.');
    const initialToken = jwt(nowSec + 300);
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/electron/token')) return authReply(url, { sessionToken: 'session-token' });
      if (String(url).endsWith('/get-session')) return Response.json({ session: { id: 'session-id', expiresAt: new Date(baseNow + 3600_000).toISOString() }, user: { id: 'user-1', email: 'person@example.test', emailVerified: true } }, { headers: headers() });
      if (String(url).endsWith('/token')) return Response.json({ token: initialToken }, { headers: headers() });
      throw new Error('Unexpected URL: ' + url);
    };
    const flow = account.beginHostedOAuth('google', 'http://127.0.0.1:8090');
    await account.exchangeHostedOAuthCode(flow.flowId, 'code');
    assert.equal(await account.hostedAccessToken(), initialToken);

    // Move into the 60s proactive refresh window with 45s of real validity remaining.
    elapsed += 255_000;
    globalThis.fetch = async () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); };
    assert.equal(await account.hostedAccessToken(), initialToken, 'proactive refresh timeout reuses still-valid token');
    assert.equal(account.isHostedAuthTransientError(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), true);

    globalThis.fetch = async () => { throw Object.assign(new Error('net::ERR_QUIC_PROTOCOL_ERROR'), { code: 'ERR_QUIC_PROTOCOL_ERROR' }); };
    assert.equal(await account.hostedAccessToken(), initialToken, 'proactive refresh QUIC failure reuses still-valid token');
    assert.equal(account.isHostedAuthTransientError(Object.assign(new Error('net::ERR_QUIC_PROTOCOL_ERROR'), { code: 'ERR_QUIC_PROTOCOL_ERROR' })), true);

    // Explicit forceRefresh (e.g. after gateway 401) must never return the rejected token.
    globalThis.fetch = async () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); };
    await assert.rejects(account.hostedAccessToken({ forceRefresh: true }), /timed out/);

    // Once the token is within 5s of expiry, transient refresh failure must reject rather than return an expired token.
    elapsed += 41_000;
    await assert.rejects(account.hostedAccessToken(), /timed out/);

    // A 401 invalid session must clear the session and reject even if the cached JWT still had time left.
    elapsed = 255_000;
    globalThis.fetch = async () => new Response(JSON.stringify({ message: 'expired' }), { status: 401, headers: { 'content-type': 'application/json' } });
    await assert.rejects(account.hostedAccessToken(), error => account.isHostedSignInRequired(error) && !account.isHostedAuthTransientError(error));
    assert.equal(config.getHostedAccountSession(), undefined);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('persistRefreshedHostedSession retries transient Windows config locks and degrades to in-memory token if the lock persists', () => {
  const result = runIsolated(`
    const assert = (await import('node:assert/strict')).default;
    const account = await import('./server/hosted-account.ts');
    const base = {
      userId: 'user-1', email: 'person@example.test',
      accessToken: 'old-access', sessionToken: 'session-token', expiresAt: 1000,
    };
    const refreshed = { ...base, accessToken: 'new-access', expiresAt: 2000 };
    const sessionKey = base.userId + '\\0' + base.sessionToken + '\\0' + base.accessToken;
    const lockErr = Object.assign(new Error('config locked'), { code: 'CONFIG_NOT_WRITABLE' });
    const permErr = Object.assign(new Error('permission denied'), { code: 'CONFIG_NOT_WRITABLE' });

    // Succeeds after transient locks clear.
    let attempts = 0;
    const sleeps = [];
    const saved = await account.persistRefreshedHostedSession(refreshed, sessionKey, {
      delaysMs: [10, 20],
      isLockError: (err) => err === lockErr,
      readSession: () => base,
      sleep: async (ms) => { sleeps.push(ms); },
      persist: () => { if (++attempts < 3) throw lockErr; },
    });
    assert.equal(saved, true);
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [10, 20]);

    // Persistent transient lock degrades cleanly instead of failing the caller with 500.
    let persistentAttempts = 0;
    const fallback = await account.persistRefreshedHostedSession(refreshed, sessionKey, {
      delaysMs: [10, 20],
      isLockError: (err) => err === lockErr,
      readSession: () => base,
      sleep: async () => {},
      persist: () => { persistentAttempts += 1; throw lockErr; },
    });
    assert.equal(fallback, false);
    assert.equal(persistentAttempts, 3);

    // Non-lock config errors still fail closed.
    await assert.rejects(
      account.persistRefreshedHostedSession(refreshed, sessionKey, {
        delaysMs: [10],
        isLockError: (err) => err === lockErr,
        readSession: () => base,
        sleep: async () => {},
        persist: () => { throw permErr; },
      }),
      /permission denied/,
    );

    // Account switch during a lock backoff must not overwrite the newer session.
    let current = base;
    await assert.rejects(
      account.persistRefreshedHostedSession(refreshed, sessionKey, {
        delaysMs: [10],
        isLockError: (err) => err === lockErr,
        readSession: () => current,
        sleep: async () => { current = { ...base, userId: 'user-2' }; },
        persist: () => { throw lockErr; },
      }),
      /hosted account changed/,
    );
  `);
  assert.equal(result.status, 0, result.stderr);
});
