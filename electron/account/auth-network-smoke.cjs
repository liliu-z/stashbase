'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, session } = require('electron');
const { createAuthNetworkBridge } = require('../../dist/electron/account/auth-network.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-auth-network-'));
app.setPath('userData', path.join(root, 'profile'));
let bridge;
let proxy;
let pac;
const timeout = setTimeout(() => app.exit(1), 25_000);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

app.whenReady().then(async () => {
  const tunnels = [];
  const destinations = [];
  const clockWarnings = [];
  let clockFixture = false;
  let clockFixtureDate;
  proxy = http.createServer();
  proxy.on('connect', (request, socket) => {
    tunnels.push(request.url);
    // No credentials or requests reach the real Auth service in this smoke.
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  await listen(proxy);
  const proxyPort = proxy.address().port;
  pac = http.createServer((request, response) => {
    if (request.url === '/clock-fixture') {
      response.writeHead(200, { 'content-type': 'application/json', Date: clockFixtureDate });
      response.end(JSON.stringify({ token: 'fixture-only' }));
      return;
    }
    response.setHeader('content-type', 'application/x-ns-proxy-autoconfig');
    response.end(`function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:${proxyPort}"; }`);
  });
  await listen(pac);
  const authSession = session.fromPartition('auth-network-smoke', { cache: false });
  const oauthSession = session.fromPartition('auth-network-smoke-oauth', { cache: false });
  const proxyConfig = { mode: 'pac_script', pacScript: `http://127.0.0.1:${pac.address().port}/proxy.pac` };
  await Promise.all([authSession.setProxy(proxyConfig), oauthSession.setProxy(proxyConfig)]);
  // Wait for Chromium's network service to finish fetching and applying the PAC
  // script on both partitions before `oauthSession.closeAllConnections()` runs
  // on the first OAuth request; closing sockets mid-fetch triggers
  // ERR_MANDATORY_PROXY_CONFIGURATION_FAILED on Windows, while an immediate
  // single `resolveProxy` call can still return DIRECT on macOS.
  const expectedProxy = `PROXY 127.0.0.1:${proxyPort}`;
  const proxyDeadline = Date.now() + 5_000;
  let resolved = ['', ''];
  while (Date.now() < proxyDeadline) {
    resolved = await Promise.all([
      authSession.resolveProxy('https://api.stashbase.ai'),
      oauthSession.resolveProxy('https://api.stashbase.ai'),
    ]);
    if (resolved[0] === expectedProxy && resolved[1] === expectedProxy) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.deepEqual(resolved, [expectedProxy, expectedProxy]);
  let oauthReconnects = 0;
  bridge = await createAuthNetworkBridge({ fetch: (url, init) => {
    destinations.push(String(url));
    return authSession.fetch(url, init);
  }, oauthFetch: async (url, init) => {
    oauthReconnects++;
    await oauthSession.closeAllConnections();
    init.signal.throwIfAborted();
    return oauthSession.fetch(clockFixture ? `http://127.0.0.1:${pac.address().port}/clock-fixture` : url, init);
  }, onClockSkew: warning => clockWarnings.push(warning) });
  const send = () => fetch(`http://127.0.0.1:${bridge.port}/`, {
    method: 'POST', headers: { 'x-stashbase-auth-network-token': bridge.token },
    body: JSON.stringify({ path: '/electron/token', body: JSON.stringify({ token: 'fixture-only', state: 'fixture-only', code_verifier: 'fixture-only' }) }),
  });
  const reply = await send();
  assert.equal(reply.status, 502);
  assert.equal((await reply.json()).errorCode, 'ERR_TUNNEL_CONNECTION_FAILED');
  // Assert the Auth request itself: Chromium can also probe connections through
  // the configured proxy. Relay destination restrictions have their own tests.
  assert.ok(tunnels.includes('api.stashbase.ai:443'),
    `Chromium must send Auth through the PAC-selected proxy; observed ${JSON.stringify(tunnels)}`);
  assert.equal(oauthReconnects, 1);
  const beforeCredits = tunnels.length;
  const credits = await fetch(`http://127.0.0.1:${bridge.port}/agent-usage`, {
    method: 'POST', headers: { 'x-stashbase-auth-network-token': bridge.token },
    body: JSON.stringify({ accessToken: 'fixture-only', clientVersion: '2.18.4' }),
  });
  assert.equal(destinations.at(-1), 'https://api.stashbase.ai/v1/agent/usage?include=credits-v1');
  assert.equal(credits.status, 502);
  assert.equal((await credits.json()).errorCode, 'ERR_TUNNEL_CONNECTION_FAILED');
  assert.ok(tunnels.slice(beforeCredits).includes('api.stashbase.ai:443'),
    'Credit refresh must use the PAC-selected proxy after sign-in too');
  // Usage batches take the same proxy-aware route to the configured ingestion
  // host. The proxy refuses the tunnel, so the fixture never reaches it.
  const usage = await fetch(`http://127.0.0.1:${bridge.port}/usage`, {
    method: 'POST', headers: { 'x-stashbase-auth-network-token': bridge.token },
    body: JSON.stringify({ api_key: 'phc_fixture', historical_migration: false, batch: [] }),
  });
  assert.equal(usage.status, 502);
  assert.equal((await usage.json()).errorCode, 'ERR_TUNNEL_CONNECTION_FAILED');
  const ingestion = `${new URL(bridge.usageUrl).hostname}:443`;
  assert.ok(tunnels.includes(ingestion),
    `Chromium must send usage through the PAC-selected proxy; observed ${JSON.stringify(tunnels)}`);
  assert.equal(oauthReconnects, 1, 'credit and usage calls must not reset OAuth connections');
  await Promise.all([authSession.closeAllConnections(), oauthSession.closeAllConnections()]);
  await new Promise(resolve => proxy.close(resolve));
  await oauthSession.setProxy({ mode: 'fixed_servers', proxyRules: `http=127.0.0.1:${proxyPort};https=127.0.0.1:${proxyPort}` });
  const unavailable = await send();
  assert.equal(unavailable.status, 502);
  assert.equal((await unavailable.json()).errorCode, 'ERR_PROXY_CONNECTION_FAILED');
  // A successful Chromium response must carry the origin date, rather than
  // the local relay response date, and trigger only one warning per episode.
  await oauthSession.setProxy({ mode: 'direct' });
  clockFixtureDate = new Date(Date.now() - 3 * 3600_000).toUTCString();
  clockFixture = true;
  for (let index = 0; index < 2; index++) {
    const response = await send();
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.date, clockFixtureDate);
    assert.deepEqual(JSON.parse(result.body), { token: 'fixture-only' });
  }
  assert.equal(oauthReconnects, 4, 'each OAuth exchange obtains a fresh connection');
  assert.equal(clockWarnings.length, 1);
  assert.ok(Math.abs(clockWarnings[0].seconds - 10800) <= 2);
  console.log('Auth native smoke passed: PAC CONNECT routing, proxy changes, concrete Chromium failures, and clock skew observation.');
}).then(() => finish(0), error => { console.error(error); finish(1); });

function finish(code) {
  clearTimeout(timeout);
  bridge?.close();
  proxy?.closeAllConnections(); proxy?.close();
  pac?.closeAllConnections(); pac?.close();
  app.exit(code);
}
