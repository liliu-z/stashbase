import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { allowedModuleArchiveUrl } from '../template-catalog.ts';
import { mount, resetTemplatesProxyCacheForTests } from './templates.ts';

async function listen(app: express.Express): Promise<{ server: HttpServer; port: number }> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, port: address.port };
}

function close(server: HttpServer): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('templates index proxies the configured upstream and serves the cached copy after', async (t) => {
  resetTemplatesProxyCacheForTests();
  const payload = { modules: [] };
  let upstreamHits = 0;
  const upstreamApp = express();
  upstreamApp.get('/modules.json', (_req, res) => {
    upstreamHits += 1;
    res.json(payload);
  });
  const upstream = await listen(upstreamApp);
  const proxyApp = express();
  mount(proxyApp);
  const proxy = await listen(proxyApp);
  process.env.STASHBASE_TEMPLATES_INDEX_URL = `http://127.0.0.1:${upstream.port}/modules.json`;
  t.after(async () => {
    delete process.env.STASHBASE_TEMPLATES_INDEX_URL;
    resetTemplatesProxyCacheForTests();
    await close(proxy.server);
    await close(upstream.server);
  });

  const first = await fetch(`http://127.0.0.1:${proxy.port}/api/templates/index`);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), payload);
  const second = await fetch(`http://127.0.0.1:${proxy.port}/api/templates/index`);
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), payload);
  assert.equal(upstreamHits, 1, 'second request must come from the proxy cache');
});

test('templates index serves local modules and local covers when STASHBASE_LOCAL_MODULES_DIR is set', async (t) => {
  resetTemplatesProxyCacheForTests();
  process.env.STASHBASE_LOCAL_MODULES_DIR = path.resolve('modules');
  const proxyApp = express();
  mount(proxyApp);
  const proxy = await listen(proxyApp);
  t.after(async () => {
    delete process.env.STASHBASE_LOCAL_MODULES_DIR;
    resetTemplatesProxyCacheForTests();
    await close(proxy.server);
  });

  const response = await fetch(`http://127.0.0.1:${proxy.port}/api/templates/index`);
  assert.equal(response.status, 200);
  const body = await response.json() as {
    onboarding?: { focusOptions: Array<{ id: string; label: string }> };
    modules: Array<{ id: string; screenshot?: string; onboarding?: { primary?: string[] } }>;
  };
  assert.ok(body.onboarding && body.onboarding.focusOptions.length >= 6);
  const linkedin = body.modules.find((mod) => mod.id === 'linkedin-ghostwriter');
  assert.ok(linkedin);
  assert.equal(linkedin.screenshot, '/api/templates/local-cover/linkedin-ghostwriter');
  assert.deepEqual(linkedin.onboarding?.primary, ['building-in-public', 'personal-brand']);

  const coverRes = await fetch(`http://127.0.0.1:${proxy.port}${linkedin.screenshot}`);
  assert.equal(coverRes.status, 200);
  assert.match(coverRes.headers.get('content-type') ?? '', /^image\/(png|jpeg|webp)/);
});

test('templates index answers an error envelope when upstream fails', async (t) => {
  resetTemplatesProxyCacheForTests();
  const dead = await listen(express());
  await close(dead.server);
  const proxyApp = express();
  mount(proxyApp);
  const proxy = await listen(proxyApp);
  process.env.STASHBASE_TEMPLATES_INDEX_URL = `http://127.0.0.1:${dead.port}/modules.json`;
  t.after(async () => {
    delete process.env.STASHBASE_TEMPLATES_INDEX_URL;
    resetTemplatesProxyCacheForTests();
    await close(proxy.server);
  });

  const response = await fetch(`http://127.0.0.1:${proxy.port}/api/templates/index`);
  assert.equal(response.status, 200);
  const body = await response.json() as { error: string };
  assert.ok(body.error.length > 0);
});

const retiredTemplateSources = [
  'https://cdn.jsdelivr.net/gh/0-bingwu-0/stashbase-gallery@main',
  'https://cdn.jsdelivr.net/gh/liliu-z/stashbase@main',
];

test('template module and base archives only accept the production CDN by default', () => {
  for (const name of ['linkedin-posts', '_base']) {
    const path = `/modules/${name}-abc123.tar.gz`;
    const published = `https://assets.stashbase.ai${path}`;
    assert.equal(allowedModuleArchiveUrl(published), published);
    for (const source of retiredTemplateSources) {
      assert.equal(allowedModuleArchiveUrl(source + path), null);
    }
  }
});

test('template image proxy refuses sources outside the templates CDN', async (t) => {
  const proxyApp = express();
  mount(proxyApp);
  const proxy = await listen(proxyApp);
  t.after(async () => close(proxy.server));
  const realFetch = globalThis.fetch;
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not fetch'); });

  const refused = [
    'https://example.com/shot.png',
    'https://assets.stashbase.ai.evil.example/shot.png',
    'http://assets.stashbase.ai/shot.png',
    'file:///etc/passwd',
    'https://assets.stashbase.ai:8443/shot.png',
    'https://user:password@assets.stashbase.ai/shot.png',
    'https://assets.stashbase.ai/covers/%2e%2e%2fother/x.png',
    'https://assets.stashbase.ai/covers/%252e%252e%252fother/x.png',
    ...retiredTemplateSources.map((source) => `${source}/modules/linkedin-posts/cover.png`),
    '',
  ];
  for (const src of refused) {
    const response = await realFetch(
      `http://127.0.0.1:${proxy.port}/api/templates/image?src=${encodeURIComponent(src)}`,
    );
    assert.equal(response.status, 400, `src ${JSON.stringify(src)} must be refused`);
  }
  assert.equal(outbound.mock.callCount(), 0);
});

test('template image proxy serves allowed assets but refuses upstream redirects', async (t) => {
  const upstreamApp = express();
  let privateHits = 0;
  const image = fs.readFileSync('build/icons/16x16.png');
  upstreamApp.get('/image', (_req, res) => { res.type('png').send(image); });
  upstreamApp.get('/redirect', (_req, res) => res.redirect('/private'));
  upstreamApp.get('/private', (_req, res) => { privateHits++; res.send('must not be read'); });
  const upstream = await listen(upstreamApp);
  const app = express();
  mount(app);
  const proxy = await listen(app);
  t.after(async () => { await close(proxy.server); await close(upstream.server); });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, options?: RequestInit) => {
    const pathname = new URL(String(input)).pathname.endsWith('/redirect') ? '/redirect' : '/image';
    return realFetch(`http://127.0.0.1:${upstream.port}${pathname}`, options);
  });
  const source = 'https://assets.stashbase.ai/covers/a.png';
  const cover = await realFetch(`http://127.0.0.1:${proxy.port}/api/templates/image?src=${encodeURIComponent(source)}`);
  assert.equal(cover.status, 200);
  assert.match(cover.headers.get('content-type') ?? '', /^image\/png/);
  assert.equal(cover.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await cover.arrayBuffer()), image);
  const response = await realFetch(`http://127.0.0.1:${proxy.port}/api/templates/image?src=${encodeURIComponent('https://assets.stashbase.ai/redirect')}`);
  assert.equal(response.status, 502);
  await response.json();
  assert.equal(privateHits, 0);
});

test('invalid template publications are not cached and recover on the next request', async (t) => {
  resetTemplatesProxyCacheForTests();
  const upstreamApp = express();
  let body: unknown;
  let hits = 0;
  upstreamApp.get('/modules.json', (_req, res) => { hits++; res.json(body); });
  const upstream = await listen(upstreamApp);
  const app = express();
  mount(app);
  const proxy = await listen(app);
  process.env.STASHBASE_TEMPLATES_INDEX_URL = `http://127.0.0.1:${upstream.port}/modules.json`;
  t.after(async () => {
    delete process.env.STASHBASE_TEMPLATES_INDEX_URL;
    resetTemplatesProxyCacheForTests();
    await close(proxy.server); await close(upstream.server);
  });
  for (const invalid of [{ modules: null }, { modules: [{}] }]) {
    resetTemplatesProxyCacheForTests();
    hits = 0;
    body = invalid;
    const url = `http://127.0.0.1:${proxy.port}/api/templates/index`;
    const failed = await fetch(url);
    assert.equal(failed.status, 200);
    assert.match((await failed.json() as { error: string }).error, /invalid/);
    body = { modules: [], futureField: 'strip me' };
    assert.deepEqual(await fetch(url).then((res) => res.json()), { modules: [] });
    assert.deepEqual(await fetch(url).then((res) => res.json()), { modules: [] });
    assert.equal(hits, 2);
  }
});

test('template image proxy rejects unsupported image bodies and bounds streamed responses', async (t) => {
  const upstreamApp = express();
  upstreamApp.get('/svg', (_req, res) => res.type('image/svg+xml').send('<svg/>'));
  upstreamApp.get('/html', (_req, res) => res.type('text/html').send('<p>fixture</p>'));
  upstreamApp.get('/mismatch', (_req, res) => res.type('image/png').send('<p>fixture</p>'));
  const upstream = await listen(upstreamApp);
  const app = express();
  mount(app);
  const proxy = await listen(app);
  t.after(async () => { await close(proxy.server); await close(upstream.server); });
  const realFetch = globalThis.fetch;
  let cancelled = false;
  const overLimit = new Uint8Array(1024 * 1024);
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/oversized') {
      return new Response(new ReadableStream({
        pull(controller) { controller.enqueue(overLimit); },
        cancel() { cancelled = true; },
      }), { headers: { 'content-type': 'image/png' } });
    }
    return realFetch(`http://127.0.0.1:${upstream.port}${pathname}`, options);
  });
  for (const pathName of ['/svg', '/html', '/mismatch', '/oversized']) {
    const response = await realFetch(
      `http://127.0.0.1:${proxy.port}/api/templates/image?src=${encodeURIComponent(`https://assets.stashbase.ai${pathName}`)}`,
    );
    assert.equal(response.status, 502);
    await response.json();
  }
  assert.equal(cancelled, true);
});
