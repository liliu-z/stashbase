import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { syncSummariesSchema } from '../../shared/protocols/http/file-sync.ts';
import { mountFileSyncRoutes } from '../routes/file-sync.ts';
import { FileSyncService } from './service.ts';
import { LocalSyncStore } from './store.ts';
import { HostedSyncTransport } from './transport.ts';

test('registered project summaries and actions remain scoped; removed previews cannot complete', { timeout: 10_000 }, async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-project-sync-'));
  const directory = path.join(temporary, 'data');
  const a = path.join(temporary, 'a', 'Novel');
  const b = path.join(temporary, 'b', 'Novel');
  const c = path.join(temporary, 'c', 'Novel');
  const roots = [a, b, c];
  for (const root of roots) fs.mkdirSync(root, { recursive: true });
  const store = new LocalSyncStore(directory);
  store.reserve({ root: a, account: 'owner', project: 'private-cloud-id', device: 'fixture' });
  store.close();
  let owner = 'owner';
  let requests = 0;
  let releaseUsage: (response: Response) => void = () => {};
  let startedUsage: () => void = () => {};
  const usageStarted = new Promise<void>((resolve) => { startedUsage = resolve; });
  const transport = new HostedSyncTransport({
    origin: 'http://127.0.0.1:1',
    allowLoopback: true,
    subject: () => owner,
    epoch: () => 'fixture',
    token: async () => 'fixture',
    clientVersion: () => '1.0.0',
    fetch: async (input) => {
      requests++;
      const url = new URL(String(input));
      if (url.pathname === '/v1/sync/usage') {
        startedUsage();
        return new Promise<Response>((resolve) => { releaseUsage = resolve; });
      }
      assert.equal(url.pathname, '/v1/sync/projects');
      return Response.json({ projects: [] });
    },
  });
  const service = new FileSyncService({
    enabled: true, directory, configuredRoots: () => roots,
    session: () => ({ userId: owner, email: owner + '@example.invalid' }),
    automatic: false, listenEvents: false, transport, native: async () => true,
  });
  const app = express();
  app.use(express.json());
  mountFileSyncRoutes(app, service);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await service.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port + '/api/file-sync';
  const status = async (root: string, body: Record<string, unknown>) =>
    fetch(base + '/project?folder=' + encodeURIComponent(root), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  const summary = async () => syncSummariesSchema.parse(await (await fetch(base + '/projects')).json());
  const initial = await summary();
  assert.equal(initial.available, true);
  assert.equal(initial.projects.length, 3);
  const itemA = initial.projects[0], itemB = initial.projects[1], itemC = initial.projects[2];
  assert.ok(itemA && itemB && itemC);
  assert.equal(itemA.binding?.status, 'syncing');
  assert.equal(itemB.binding, null);
  assert.notEqual(itemB.scope, itemC.scope);
  assert.equal(requests, 0);
  assert.equal((await status(b, { action: 'pause', scope: itemA.scope })).status, 409);
  assert.equal((await status(c, { action: 'preview', scope: itemB.scope })).status, 409);
  assert.equal((await status(a, { action: 'pause', scope: itemA.scope })).status, 200);
  const paused = (await summary()).projects[0];
  assert.equal(paused?.binding?.status, 'paused');
  assert.notEqual(paused?.scope, itemA.scope);
  assert.equal((await status(a, { action: 'resume', scope: itemA.scope })).status, 409);
  assert.equal((await status(a, { action: 'agent-reference', relative: 'file.md', scope: paused?.scope })).status, 409);
  owner = 'different-owner';
  const foreign = (await summary()).projects[0];
  assert.deepEqual(foreign?.binding, { status: 'paused', reason: 'account-changed', foreign: true });
  assert.equal(JSON.stringify(foreign).includes('private-cloud-id'), false);
  owner = 'owner';
  const preview = status(b, { action: 'preview', scope: itemB.scope });
  await usageStarted;
  roots.splice(roots.indexOf(b), 1);
  releaseUsage(Response.json({ usedBytes: '0', limitBytes: '100', projectCount: 1 }));
  assert.equal((await preview).status, 409);
  assert.equal((await status(b, { action: 'status' })).status, 409);
  assert.equal((await status('', { action: 'status' })).status, 409);
  assert.equal(requests, 2);
});
