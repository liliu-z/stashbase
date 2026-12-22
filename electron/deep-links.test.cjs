const test = require('node:test');
const assert = require('node:assert/strict');
const { createDeepLinkController } = require('./deep-links.cjs');

test('deep-link controller routes OAuth return to the acknowledged window and ignores inert URLs', async () => {
  const winA = { id: 'win-a' };
  let focused = null;
  let lastWindow = null;
  let ensuredInitial = 0;
  let appFocusCalls = 0;
  const requests = [];

  const controller = createDeepLinkController({
    app: {
      isPackaged: true,
      whenReady: () => Promise.resolve(),
      focus: () => { appFocusCalls++; },
      setAsDefaultProtocolClient: () => true,
    },
    platform: 'darwin',
    windowsStore: false,
    oauthReturnToken: 'tok-123',
    getPort: () => 8090,
    requestJson: async (port, reqPath, _timeout, options) => {
      requests.push({ port, reqPath, options });
      return { reachable: true, statusCode: 200, body: { windowId: 'win-a' } };
    },
    windowRegistry: { windowForId: (id) => (id === 'win-a' ? winA : null) },
    isLiveMainWindow: (win) => win === winA,
    focusWindow: (win) => { focused = win; return true; },
    focusLastMainWindow: () => false,
    setLastMainWindow: (win) => { lastWindow = win; },
    ensureInitialWindow: async () => { ensuredInitial++; },
    warn: () => {},
  });

  await controller.focusOAuthReturn();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].port, 8090);
  assert.equal(requests[0].reqPath, '/api/account/oauth/app-return');
  assert.equal(appFocusCalls, 1);
  assert.equal(focused, winA);
  assert.equal(lastWindow, winA);
  assert.equal(ensuredInitial, 0);

  // Inert stashbase: URL on second-instance must not create/focus a window.
  controller.handleSecondInstance(['StashBase', 'stashbase://unsupported/path']);
  assert.equal(ensuredInitial, 0);
});

test('deep-link controller only registers protocol when packaged and outside Windows Store', () => {
  let registered = 0;
  const make = (isPackaged, windowsStore) => createDeepLinkController({
    app: {
      isPackaged,
      whenReady: () => Promise.resolve(),
      focus: () => {},
      setAsDefaultProtocolClient: () => { registered++; return true; },
    },
    platform: 'win32',
    windowsStore,
    oauthReturnToken: 'tok',
    getPort: () => 8090,
    requestJson: async () => ({ reachable: true, statusCode: 200 }),
    windowRegistry: { windowForId: () => null },
    isLiveMainWindow: () => false,
    focusWindow: () => false,
    focusLastMainWindow: () => false,
    setLastMainWindow: () => {},
    ensureInitialWindow: async () => {},
    warn: () => {},
  });

  make(false, false).registerProtocol();
  make(true, true).registerProtocol();
  assert.equal(registered, 0);

  make(true, false).registerProtocol();
  assert.equal(registered, 1);
});

test('download attribution opens a cold app and passes only a validated opaque ticket on the private channel', async () => {
  const { attributionDownloadId, classifyProtocolLaunch } = require('./multi-window.cjs');
  const id = 'a'.repeat(32);
  const link = `stashbase://attribution/claim?download_id=${id}`;
  assert.equal(classifyProtocolLaunch([link]), 'attribution-return');
  assert.equal(classifyProtocolLaunch(['stashbase://open']), 'app-open');
  assert.equal(classifyProtocolLaunch(['stashbase://open?download_id=bad']), 'inert');
  for (const bad of [link + '&email=x', link + '#x', link.replace(id, 'bad'), link.replace('attribution', 'user@attribution')]) {
    assert.equal(attributionDownloadId(bad), null);
    assert.equal(classifyProtocolLaunch([bad]), 'inert');
  }
  let port = null;
  const requests = [];
  const controller = createDeepLinkController({
    app: { whenReady: async () => {}, focus: () => {} },
    oauthReturnToken: 'private-token', getPort: () => port,
    focusLastMainWindow: () => Boolean(port),
    ensureInitialWindow: async () => { port = 8090; },
    requestJson: async (actualPort, route, _, opts) => {
      requests.push([actualPort, route, opts]);
      return { reachable: true, statusCode: 200 };
    },
  });
  await controller.focusAttributionReturn(id);
  assert.equal(requests[0][0], 8090);
  assert.equal(requests[0][1], '/api/account/attribution/app-return');
  assert.equal(requests[0][2].headers['x-stashbase-oauth-return-token'], 'private-token');
  assert.deepEqual(JSON.parse(requests[0][2].body), { download_id: id });
});
