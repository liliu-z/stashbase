import assert from 'node:assert/strict';
import type { Server as HttpServer } from 'node:http';
import test from 'node:test';

import express from 'express';

import { createRendererOriginPolicy, isAllowedLoopbackHost } from './renderer-origin.ts';

test('loopback host validation blocks DNS rebinding hostnames and wrong ports', () => {
  assert.equal(isAllowedLoopbackHost('127.0.0.1:4321', 4321), true);
  assert.equal(isAllowedLoopbackHost('localhost:4321', 4321), true);
  assert.equal(isAllowedLoopbackHost('[::1]:4321', 4321), true);
  assert.equal(isAllowedLoopbackHost('127.0.0.1:9999', 4321), false);
  assert.equal(isAllowedLoopbackHost('evil.example:4321', 4321), false);
  assert.equal(isAllowedLoopbackHost('127.0.0.1.evil.example:4321', 4321), false);
  assert.equal(isAllowedLoopbackHost(undefined, 4321), false);
});

test('renderer origin policy allows the exact app origin and answers preflight', async (t) => {
  const app = express();
  app.use(
    createRendererOriginPolicy(
      new Set(['app://renderer', 'http://127.0.0.1:8090']),
    ),
  );
  app.get('/api/projects', (_req, res) => {
    res.setHeader('x-stashbase-file-version', 'fixture-version');
    res.json({ ok: true });
  });
  app.all(['/asset/font.woff2', '/pdfjs-assets/worker.mjs', '/api/publish/mock/demo-1/__raw/assets/case.json'], (_req, res) => res.send('resource'));

  let server: HttpServer | undefined = app.listen(0, '127.0.0.1');
  t.after(async () => {
    if (server?.listening) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    }
    server = undefined;
  });
  await new Promise<void>((resolve, reject) => {
    server?.once('listening', resolve);
    server?.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const allowed = await fetch(`${baseUrl}/api/projects`, {
    headers: { Origin: 'app://renderer' },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'app://renderer');
  assert.equal(allowed.headers.get('vary'), 'Origin');
  assert.deepEqual(new Set(allowed.headers.get('access-control-expose-headers')?.split(', ')), new Set([
    'x-stashbase-file-version', 'x-stashbase-file-encoding', 'x-request-id',
    'x-stashbase-operation-id', 'x-stashbase-diagnostic-id',
  ]));

  const preflight = await fetch(`${baseUrl}/api/projects`, {
    method: 'OPTIONS',
    headers: {
      'Access-Control-Request-Headers': 'content-type, x-stashbase-request-id, x-stashbase-agent-turn-id',
      'Access-Control-Request-Method': 'POST',
      Origin: 'app://renderer',
    },
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/u);
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /content-type/u);
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /x-stashbase-request-id/u);
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /x-stashbase-agent-turn-id/u);
  assert.doesNotMatch(
    preflight.headers.get('access-control-allow-headers') ?? '',
    /x-stashbase-window-id/u,
  );

  const denied = await fetch(`${baseUrl}/api/projects`, {
    headers: { Origin: 'https://example.com' },
  });
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), {
    code: 'BAD_ORIGIN',
    error: 'cross-origin request rejected',
  });

  for (const resource of ['/pdfjs-assets/worker.mjs', '/api/publish/mock/demo-1/__raw/assets/case.json']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(baseUrl + resource, { method, headers: { Origin: 'null' } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), 'null');
      assert.equal(response.headers.get('access-control-allow-methods'), 'GET, HEAD');
      assert.deepEqual(new Set(response.headers.get('access-control-expose-headers')?.split(', ')), new Set([
        'x-stashbase-file-version', 'x-stashbase-file-encoding', 'x-request-id',
      ]));
    }
  }
  for (const [route, method, origin] of [
    ['/api/projects', 'GET', 'null'], ['/api/projects', 'POST', 'null'],
    ['/asset/draft.md', 'GET', 'null'], ['/asset/__window/w/image.png', 'HEAD', 'null'],
    ['/asset/__folder/f/image.png', 'GET', 'null'],
    ['/asset/font.woff2', 'PUT', 'null'], ['/asset/font.woff2', 'OPTIONS', 'null'],
    ['/asset/font.woff2', 'GET', 'https://example.com'], ['/asset-extra/font.woff2', 'GET', 'null'],
    ['/api/publish/mock/demo-1/__chat', 'POST', 'null'],
    ['/api/publish/mock/demo-1/__raw/assets/case.json', 'POST', 'null'],
    ['/api/publish/mock/demo-1/__raw/assets/case.json', 'GET', 'https://example.com'],
  ]) {
    const response = await fetch(baseUrl + route, { method, headers: { Origin: origin } });
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(response.status, 403, `${method} ${route} from ${origin}`);
  }
});
