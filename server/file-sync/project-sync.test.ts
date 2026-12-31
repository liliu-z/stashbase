import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import express from 'express';
import { syncSummariesSchema, syncStatusSchema } from '../../shared/protocols/http/file-sync.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { mountFileSyncRoutes } from '../routes/file-sync.ts';
import { beginLocalSyncChange, localShareLinksEnabled, localSyncEnabled, localSyncProjectRemoved, wakeLocalSync } from './events.ts';
import { FileSyncService } from './service.ts';
import { createCloudAgentReference, resolveCloudAgentReferences } from './agent-reference.ts';
import { LocalSyncStore, contentDigest } from './store.ts';
import { HostedSyncTransport } from './transport.ts';
import { readStableSnapshot } from './discovery.ts';

test('default private Sync exposes setup only, and its explicit off switch hides all Sync controls', async (t) => {
  const original = process.env.STASHBASE_SYNC_BETA;
  const sharing = process.env.STASHBASE_SHARE_BETA;
  t.after(() => {
    if (original === undefined) delete process.env.STASHBASE_SYNC_BETA;
    else process.env.STASHBASE_SYNC_BETA = original;
    if (sharing === undefined) delete process.env.STASHBASE_SHARE_BETA;
    else process.env.STASHBASE_SHARE_BETA = sharing;
  });
  delete process.env.STASHBASE_SYNC_BETA;
  delete process.env.STASHBASE_SHARE_BETA;
  assert.equal(localSyncEnabled(), true);
  assert.equal(localShareLinksEnabled(), true);
  let requests = 0;
  const { directory, root, roots, transport } = serviceFixture(t, async () => {
    requests++;
    throw new Error('Unexpected request');
  });
  const service = new FileSyncService({
    enabled: localSyncEnabled(), sharingEnabled: localSyncEnabled(), shareLinksEnabled: localShareLinksEnabled(), directory, transport,
    configuredRoots: () => roots, openRoots: () => roots,
    session: () => ({ userId: 'owner', email: 'owner@example.invalid' }),
  });
  try {
    const summary = service.summaries();
    assert.equal(summary.available, true);
    assert.equal(summary.sharingAvailable, true);
    assert.equal(summary.projects.length, 1);
    assert.equal(summary.projects[0]?.binding, null);
    beginLocalSyncChange(root)({ kind: 'saved' });
    wakeLocalSync(root);
    assert.equal(syncStatusSchema.parse(service.status(root)).available, true);
  } finally {
    await service.close();
  }
  assert.equal(requests, 0);
  assert.equal(fs.existsSync(directory), false);

  process.env.STASHBASE_SHARE_BETA = '1';
  assert.equal(localShareLinksEnabled(), true);
  for (const flag of ['0', '', 'false', 'unexpected']) {
    process.env.STASHBASE_SYNC_BETA = flag;
    assert.equal(localSyncEnabled(), false);
    assert.equal(localShareLinksEnabled(), false);
  }
  process.env.STASHBASE_SYNC_BETA = '1';
  assert.equal(localSyncEnabled(), true);
  assert.equal(localShareLinksEnabled(), true);
  for (const flag of ['0', '', 'false', 'unexpected']) {
    process.env.STASHBASE_SHARE_BETA = flag;
    assert.equal(localShareLinksEnabled(), false);
    assert.equal(localSyncEnabled(), true);
  }
  delete process.env.STASHBASE_SHARE_BETA;
  assert.equal(localShareLinksEnabled(), true);
});

test('default private Sync leaves literal markers alone while explicit beta rejects expired references', async (t) => {
  const original = process.env.STASHBASE_SYNC_BETA;
  t.after(() => {
    if (original === undefined) delete process.env.STASHBASE_SYNC_BETA;
    else process.env.STASHBASE_SYNC_BETA = original;
  });
  const content = '<stashbase-sync-context id="11111111-1111-4111-8111-111111111111"/>';
  const body = Buffer.from(JSON.stringify({ messages: [{ role: 'user', content }] }));
  const resolve = () => resolveCloudAgentReferences(body, undefined, 'turn', new AbortController().signal);
  delete process.env.STASHBASE_SYNC_BETA;
  assert.equal(await resolve(), body);
  process.env.STASHBASE_SYNC_BETA = '0';
  assert.equal(await resolve(), body);
  process.env.STASHBASE_SYNC_BETA = '1';
  await assert.rejects(resolve(), { status: 422 });
});

test('issued Cloud Agent references still require the issuing project without a process flag', async () => {
  const root = process.cwd();
  let reads = 0;
  const content = createCloudAgentReference(root, async () => {
    reads++;
    return { path: 'draft.md', text: 'scoped fixture' };
  });
  const body = Buffer.from(JSON.stringify({ messages: [{ role: 'user', content }] }));
  const resolve = (project: string) => resolveCloudAgentReferences(body, project, 'turn', new AbortController().signal);
  await assert.rejects(resolve(path.dirname(root)), { status: 422 });
  assert.equal(reads, 0);
  assert.match((await resolve(root)).toString(), /scoped fixture/);
  assert.equal(reads, 1);
});

test('registered project summaries and actions remain scoped; removed previews cannot complete', { timeout: 10_000 }, async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-project-sync-'));
  const directory = path.join(temporary, 'data');
  // Folder registration stores absolute slash-separated roots, including on Windows.
  const a = filesystemPath.join(temporary, 'a/Novel');
  const b = filesystemPath.join(temporary, 'b/Novel');
  const c = filesystemPath.join(temporary, 'c/Novel');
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
  assert.equal(itemB.root, b);
  assert.equal((await status(b + '/.', { action: 'status' })).status, 409);
  assert.equal(requests, 0);
  assert.equal((await status(b, { action: 'pause', scope: itemA.scope })).status, 409);
  assert.equal((await status(c, { action: 'preview', scope: itemB.scope })).status, 409);
  assert.equal((await status(a, { action: 'pause', scope: itemA.scope })).status, 200);
  const paused = (await summary()).projects[0];
  assert.equal(paused?.binding?.status, 'paused');
  assert.notEqual(paused?.scope, itemA.scope);
  assert.equal((await status(a, { action: 'resume', scope: itemA.scope })).status, 409);
  assert.equal((await status(a, { action: 'agent-reference', relative: 'file.md', scope: paused?.scope })).status, 409);
  const published = (body: Record<string, unknown>) => fetch(base + '/published', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await published({ action: 'published-projects' })).status, 409);
  assert.equal((await published({ action: 'published-projects', accountGeneration: 'incorrect' })).status, 409);
  assert.equal((await status(a, { action: 'delete-cloud', project: cloudId, scope: paused?.scope })).status, 422);
  assert.equal(requests, 0);
  owner = 'different-owner';
  const foreign = (await summary()).projects[0];
  assert.deepEqual(foreign?.binding, { status: 'paused', reason: 'account-changed', foreign: true });
  assert.equal(JSON.stringify(foreign).includes('private-cloud-id'), false);
  owner = 'owner';
  const preview = status(b, { action: 'preview', scope: itemB.scope });
  const earlyResponse = await Promise.race([usageStarted, preview]);
  if (earlyResponse) assert.fail('Preview finished before its usage check: ' + earlyResponse.status);
  roots.splice(roots.indexOf(b), 1);
  releaseUsage(Response.json({ usedBytes: '0', limitBytes: '100', projectCount: 1 }));
  assert.equal((await preview).status, 409);
  assert.equal((await status(b, { action: 'status' })).status, 409);
  assert.equal((await status('', { action: 'status' })).status, 409);
  assert.equal(requests, 2);
});

const cloudId = '10000000-0000-4000-8000-000000000001';
const otherId = '10000000-0000-4000-8000-000000000002';
const cloudEpoch = '10000000-0000-4000-8000-000000000003';
const instant = '2026-06-01T00:00:00.000Z';
const cloudProject = (id = cloudId, headSeq = '0', fileCount = 0) => ({
  id, name: 'Novel', headSeq, syncEpoch: cloudEpoch,
  storageBytes: '0', updatedAt: instant, createdAt: instant, fileCount,
});
const usageResponse = (projectCount: number, fileCount = 0, limit = 1) => ({
  usedBytes: '0', limitBytes: '1000', projectCount, projectLimit: limit, fileCount, fileLimit: 100,
});
function serviceFixture(t: import('node:test').TestContext, handler: typeof fetch) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-publication-'));
  const directory = path.join(temporary, 'data');
  const root = filesystemPath.join(temporary, 'Novel');
  fs.mkdirSync(root);
  const roots = [root];
  const transport = new HostedSyncTransport({
    origin: 'http://127.0.0.1:1', allowLoopback: true, subject: () => 'owner', epoch: () => 'fixture',
    token: async () => 'fixture', clientVersion: () => '1.0.0', fetch: handler,
  });
  const services: FileSyncService[] = [];
  const register = (service: FileSyncService) => {
    services.push(service);
    return service;
  };
  const create = (sharingEnabled = false) =>
    register(
      new FileSyncService({
        enabled: true,
        sharingEnabled,
        directory,
        configuredRoots: () => roots,
        session: () => ({ userId: 'owner', email: 'owner@example.invalid' }),
        transport,
        automatic: false,
        listenEvents: false,
        native: async () => true,
      }),
    );
  t.after(async () => {
    for (const service of services) await service.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  return { directory, root, roots, create, register, transport };
}

test('removal and re-registration invalidate unbound setup before a registry exists', async (t) => {
  let requests = 0;
  const fixture = serviceFixture(t, async (input) => {
    requests++;
    return Response.json(new URL(String(input)).pathname.endsWith('/usage') ? usageResponse(0) : { projects: [] });
  });
  const service = fixture.create();
  const scope = service.scope(fixture.root);
  const review = await service.preview(fixture.root);
  fixture.roots.pop();
  localSyncProjectRemoved(fixture.root);
  fixture.roots.push(fixture.root);
  assert.notEqual(service.scope(fixture.root), scope);
  await assert.rejects(service.enable(fixture.root, review.previewId, { name: 'Novel' }), { code: 'preview-expired' });
  assert.equal(requests, 2);
  assert.equal(fs.existsSync(fixture.directory), false);
});

test('disabled Sync leaves a previous registry untouched even when Share is enabled', async (t) => {
  let requests = 0;
  let sessions = 0;
  const { directory, root, roots, transport } = serviceFixture(t, async () => {
    requests++;
    throw new Error('Unexpected request');
  });
  fs.mkdirSync(directory);
  const marker = path.join(directory, 'registry-initialized');
  fs.writeFileSync(marker, 'previous registry');
  const service = new FileSyncService({
    enabled: false, sharingEnabled: true, directory, configuredRoots: () => roots, transport,
    session: () => { sessions++; return { userId: 'owner', email: 'owner@example.invalid' }; },
  });
  try {
    assert.deepEqual(service.summaries(), { available: false, projects: [], sharingAvailable: false });
    assert.deepEqual(service.status(root), { available: false, sharingAvailable: false });
    await assert.rejects(service.publishedProjects(), /Sync unavailable/);
    await assert.rejects(service.share({ project: cloudId, accountGeneration: 'fixture' }, { action: 'status' }), /share-disabled/);
  } finally {
    await service.close();
  }
  assert.equal(sessions, 0);
  assert.equal(requests, 0);
  assert.deepEqual(fs.readdirSync(directory), ['registry-initialized']);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'previous registry');
});

test('publication rejects known overage before creation and rechecks a changed quota', async (t) => {
  let usage = usageResponse(0, 100);
  const fixture = serviceFixture(t, async (input, init) => {
    assert.equal(init?.method, 'GET');
    return Response.json(new URL(String(input)).pathname.endsWith('/usage') ? usage : { projects: [] });
  });
  fs.writeFileSync(path.join(fixture.root, 'a.md'), 'hello');
  const service = fixture.create();
  const first = await service.preview(fixture.root);
  assert.deepEqual(first.exceeded, ['files']);
  assert.equal(first.projectedUsage.fileCount, 101);
  await assert.rejects(service.enable(fixture.root, first.previewId, { name: 'Novel' }), { code: 'sync_quota_exceeded' });
  usage = usageResponse(0);
  const second = await service.preview(fixture.root);
  usage = usageResponse(1);
  await assert.rejects(service.enable(fixture.root, second.previewId, { name: 'Novel' }), {
    code: 'sync_quota_exceeded', exceeded: ['projects'],
    projectedUsage: { ...usageResponse(2, 1), usedBytes: '5' },
  });
  usage = Object.assign(usageResponse(0), { access: 'full' });
  const third = await service.preview(fixture.root);
  usage = Object.assign(usageResponse(0), {
    limitBytes: '4', syncBytes: '0', publishBytes: '0', access: 'full',
    shareTransfer: { used: '1', reserved: '2', limit: '500', resetAt: instant },
  });
  await assert.rejects(service.enable(fixture.root, third.previewId, { name: 'Novel' }), {
    code: 'sync_quota_exceeded', exceeded: ['bytes'],
    projectedUsage: { ...usageResponse(1, 1), usedBytes: '5', limitBytes: '4' },
  });
});

test('connect requires stable access and retrieval cannot authorize future uploads', async (t) => {
  let access = 'retrieve';
  const fixture = serviceFixture(t, async (input, init) => {
    assert.equal(init?.method, 'GET');
    if (new URL(String(input)).pathname.endsWith('/usage'))
      return Response.json({ ...usageResponse(1), access });
    return Response.json({ projects: [cloudProject()] });
  });
  const service = fixture.create(true);
  for (const next of ['full', 'retrieve']) {
    const preview = await service.preview(fixture.root);
    access = next;
    await assert.rejects(service.enable(fixture.root, preview.previewId, { project: cloudId }), { code: 'preview-expired' });
    assert.equal(service.status(fixture.root).binding, null);
  }
  const denied = await service.preview(fixture.root);
  await assert.rejects(service.enable(fixture.root, denied.previewId, { name: 'Novel' }), { code: 'sync_access_denied' });
  const reviewed = await service.preview(fixture.root);
  await service.enable(fixture.root, reviewed.previewId, { project: cloudId });
  access = 'full';
  assert.equal(syncStatusSchema.parse(service.status(fixture.root)).binding?.retrieveOnly, true);
  await assert.rejects(service.finishRecovery(fixture.root, []), { code: 'retrieve-only' });
  for (const copy of [true, false])
    await assert.rejects(service.restore(fixture.root, 'note.md', 'v', '1', copy), { code: 'retrieve-only' });
  await service.command(fixture.root, 'disconnect');
  assert.equal(service.status(fixture.root).binding, null);
});

test('account transfer drift cannot invalidate a private Sync review; project sizes stay separate from Publish', async (t) => {
  const projects: ReturnType<typeof cloudProject>[] = [];
  let used = 0;
  const fixture = serviceFixture(t, async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/usage')) return Response.json({
      ...usageResponse(projects.length), usedBytes: '22', syncBytes: '7', publishBytes: '15', access: 'full',
      shareTransfer: { used: String(++used), reserved: '2', limit: '500', resetAt: instant },
    });
    if (init?.method === 'GET') return Response.json({ projects });
    const project = { ...cloudProject(), storageBytes: '7' };
    projects.push(project);
    return Response.json({ project });
  });
  const service = fixture.create();
  const review = await service.preview(fixture.root);
  assert.equal(review.usage.shareTransfer?.used, '1');
  await service.enable(fixture.root, review.previewId, { name: 'Novel' });
  const report = await service.publishedProjects();
  assert.equal(report.projects[0]?.storageBytes, '7');
  assert.equal(report.usage.publishBytes, '15');
  assert.equal(report.usage.access, 'full');
});

test('legacy publication uses the original strict request and never retries an uncertain creation', async (t) => {
  let creates = 0;
  const fixture = serviceFixture(t, async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/usage'))
      return Response.json({ usedBytes: '0', limitBytes: '1000', projectCount: 0 });
    if (init?.method === 'GET') return Response.json({ projects: [] });
    creates++;
    if (JSON.stringify(JSON.parse(String(init?.body))) !== JSON.stringify({ name: 'Novel' }))
      return Response.json({ code: 'validation_error' }, { status: 422 });
    if (creates === 1) throw new Error('response lost');
    const { createdAt, fileCount, ...legacy } = cloudProject();
    return Response.json({ project: legacy }, { status: 201 });
  });
  let service = fixture.create();
  const first = await service.preview(fixture.root);
  await assert.rejects(service.enable(fixture.root, first.previewId, { name: 'Novel' }), { code: 'offline' });
  await service.close();
  service = fixture.create();
  const recovered = await service.preview(fixture.root);
  assert.equal(recovered.pendingPublication?.canRetry, false);
  await assert.rejects(service.enable(fixture.root, recovered.previewId, { name: 'Novel' }), { code: 'publication-review-required' });
  const reviewed = await service.preview(fixture.root);
  assert.deepEqual(await service.enable(fixture.root, reviewed.previewId, { name: 'Novel' }, true), { project: cloudId });
  assert.equal(creates, 2);
});

test('a lost Publish response replays the durable ID across restart even with a full project slot', async (t) => {
  let remote: ReturnType<typeof cloudProject>[] = [];
  const operationIds: string[] = [];
  let access = 'full';
  const fixture = serviceFixture(t, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/usage')) return Response.json({ ...usageResponse(remote.length), access });
    if (init?.method === 'GET') return Response.json({ projects: remote });
    assert.equal(init?.method, 'POST');
    const request = JSON.parse(String(init?.body));
    operationIds.push(request.operationId);
    assert.equal(request.name, 'Novel');
    if (remote.length === 0) {
      remote = [cloudProject()];
      throw new Error('response lost');
    }
    assert.equal(request.operationId, operationIds[0]);
    return Response.json({ project: remote[0] }, { status: 201 });
  });
  fs.writeFileSync(path.join(fixture.root, 'draft.md'), 'draft');
  let service = fixture.create();
  const first = await service.preview(fixture.root);
  await assert.rejects(service.enable(fixture.root, first.previewId, { name: 'Novel' }), { code: 'offline' });
  await service.close();
  service = fixture.create();
  assert.equal(syncStatusSchema.parse(service.status(fixture.root)).pendingPublication?.name, 'Novel');
  const stale = await service.preview(fixture.root);
  access = 'retrieve';
  await assert.rejects(service.enable(fixture.root, stale.previewId, { name: 'Novel' }), { code: 'preview-expired' });
  assert.equal(operationIds.length, 1);
  access = 'full';
  const replay = await service.preview(fixture.root);
  assert.equal(replay.pendingPublication?.canRetry, true);
  assert.deepEqual(replay.exceeded, ['projects']);
  const response = await service.enable(fixture.root, replay.previewId, { name: 'Novel' });
  assert.equal(response.project, cloudId);
  assert.match(operationIds[0]!, /^[\da-f-]{36}$/);
  assert.deepEqual(operationIds, [operationIds[0], operationIds[0]]);
  assert.equal(service.status(fixture.root).binding?.status, 'syncing');
  assert.deepEqual(syncStatusSchema.parse(service.status(fixture.root)).binding?.progress, { filesTransferred: 0, totalFiles: 1, bytesTransferred: 0, totalBytes: 5 });
  await service.close();
  service = fixture.create();
  const restarted = syncStatusSchema.parse(service.status(fixture.root));
  assert.equal(restarted.binding?.status, 'syncing');
  assert.equal(restarted.binding?.progress, undefined);
});

test('a recovered cloud creation requires a fresh connection review if live sharing may be supported', async (t) => {
  for (const mode of ['active', 'unknown', 'legacy'] as const) {
    await t.test(mode, async (subtest) => {
      let remote: ReturnType<typeof cloudProject>[] = [];
      let creates = 0, holdShare = false;
      let enteredShare = () => {};
      let releaseShare = () => {};
      const fixture = serviceFixture(subtest, async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === '/v1/shares/projects/' + cloudId) {
          if (mode === 'unknown') throw new Error('share status offline');
          if (mode === 'legacy') return new Response('404 Not Found', { status: 404 });
          if (holdShare) {
            holdShare = false;
            await new Promise<void>((resolve) => { releaseShare = resolve; enteredShare(); });
          }
          return Response.json({ generation: '1', grant: 'active', scopeVersion: 1, availability: 'available',
            actions: { enable: false, replace: true, copy: true, stop: true },
            usage: { used: '0', reserved: '0', limit: '100', resetAt: instant }, changedAt: instant });
        }
        if (url.pathname.endsWith('/usage')) return Response.json(usageResponse(remote.length));
        if (init?.method === 'GET') return Response.json({ projects: remote });
        creates++;
        if (creates === 1) {
          remote = [{ ...cloudProject(), headSeq: '2', fileCount: 1 }];
          throw new Error('response lost');
        }
        // Idempotent replay may return the original empty creation response.
        return Response.json({ project: cloudProject() }, { status: 201 });
      });
      fs.writeFileSync(path.join(fixture.root, 'draft.md'), 'draft');
      let service = fixture.create(true);
      const first = await service.preview(fixture.root);
      await assert.rejects(service.enable(fixture.root, first.previewId, { name: 'Novel' }), /offline/);
      await service.close();
      service = fixture.create(true);
      const replay = await service.preview(fixture.root);
      assert.equal(replay.pendingPublication?.canRetry, true);
      if (mode === 'legacy') {
        assert.equal((await service.enable(fixture.root, replay.previewId, { name: 'Novel' })).project, cloudId);
      } else {
        await assert.rejects(service.enable(fixture.root, replay.previewId, { name: 'Novel' }), /publication-review-required/);
        assert.equal(service.status(fixture.root).binding, null);
        const next = await service.preview(fixture.root);
        assert.equal(next.pendingPublication?.project, cloudId);
        await assert.rejects(service.enable(fixture.root, next.previewId, { project: cloudId }), /transfer_review_required/);
        if (mode === 'active') {
          const revised = await service.preview(fixture.root);
          holdShare = true;
          const entered = new Promise<void>((resolve) => { enteredShare = resolve; });
          const connecting = service.enable(fixture.root, revised.previewId, { project: cloudId }, false, 'active:1:1');
          await entered;
          fs.writeFileSync(path.join(fixture.root, 'late.md'), 'added during sharing check');
          releaseShare();
          await assert.rejects(connecting, /transfer_review_changed/);
          assert.equal(service.status(fixture.root).binding, null);
          const confirmed = await service.preview(fixture.root);
          assert.equal((await service.enable(fixture.root, confirmed.previewId, { project: cloudId }, false, 'active:1:1')).project, cloudId);
          assert.equal(syncStatusSchema.parse(service.status(fixture.root)).binding?.project, cloudId);
        }
      }
    });
  }
});

test('completed cloud creation with a failed local scope check leaves its exact ID for reviewed connection', async (t) => {
  let remote: ReturnType<typeof cloudProject>[] = [cloudProject(otherId)];
  let creates = 0;
  const fixture = serviceFixture(t, async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/usage')) return Response.json(usageResponse(remote.length, 0, 10));
    if (init?.method === 'GET') return Response.json({ projects: remote });
    creates++;
    remote = [...remote, cloudProject()];
    fixture.roots.pop();
    return Response.json({ project: cloudProject() }, { status: 201 });
  });
  const service = fixture.create();
  const first = await service.preview(fixture.root);
  await assert.rejects(service.enable(fixture.root, first.previewId, { name: 'Novel' }), { code: 'scope-changed' });
  fixture.roots.push(fixture.root);
  const second = await service.preview(fixture.root);
  assert.equal(second.pendingPublication?.project, cloudId);
  assert.equal(second.pendingPublication?.canRetry, false);
  assert.deepEqual(second.projects.map((row) => [row.name, row.id, row.fileCount]), [
    ['Novel', otherId, 0], ['Novel', cloudId, 0],
  ]);
  await assert.rejects(service.enable(fixture.root, second.previewId, { name: 'Novel' }), { code: 'publication-review-required' });
  const third = await service.preview(fixture.root);
  assert.deepEqual(await service.enable(fixture.root, third.previewId, { project: cloudId }), { project: cloudId });
  assert.equal(creates, 1);
});

test('retirement reviews cloud-only originals, stale head, old route and retained local data', async (t) => {
  let remote: ReturnType<typeof cloudProject>[] = [cloudProject(cloudId, '2', 2), cloudProject(otherId)];
  let retired = false;
  let oldApi = true;
  let changeLocalDuringPagination = false;
  const methods: string[] = [];
  const fixture = serviceFixture(t, async (input, init) => {
    const url = new URL(String(input));
    methods.push(String(init?.method));
    if (url.pathname.endsWith('/projects')) return Response.json({ projects: remote });
    if (url.pathname.endsWith('/changes')) {
      assert.equal(url.searchParams.get('mode'), 'bootstrap');
      const rows = ['desktop.md', 'phone.md'].map((path, index) => ({
        path, version: String(index + 1), sha256: contentDigest(Buffer.from('hello')), size: 5,
        updatedByDevice: 'fixture', updatedAt: instant, deletedAt: null,
      }));
      if (changeLocalDuringPagination) {
        if (url.searchParams.get('after') === '0') return Response.json({ syncEpoch: cloudEpoch, headSeq: '2', through: '2', nextSeq: '1', hasMore: true, rows: rows.slice(0, 1) });
        fs.renameSync(path.join(fixture.root, 'desktop.md'), path.join(fixture.root, 'saved.md'));
        return Response.json({ syncEpoch: cloudEpoch, headSeq: '2', through: '2', nextSeq: '2', hasMore: false, rows: rows.slice(1) });
      }
      return Response.json({ syncEpoch: cloudEpoch, headSeq: '2', through: '2', nextSeq: '2', hasMore: false, rows });
    }
    assert.equal(url.pathname, '/v1/sync/projects/' + cloudId + '/unpublish');
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init.body)), { syncEpoch: cloudEpoch, expectedHeadSeq: '2' });
    if (oldApi) return new Response('Not Found', { status: 404 });
    retired = true;
    remote = remote.filter((row) => row.id !== cloudId);
    throw new Error('response lost');
  });
  fs.writeFileSync(path.join(fixture.root, 'desktop.md'), 'hello');
  const store = new LocalSyncStore(fixture.directory);
  let binding = store.reserve({ root: fixture.root, account: 'owner', project: cloudId, device: 'fixture' });
  binding = store.beginBootstrap(binding, cloudEpoch, '2');
  const localFile = await readStableSnapshot(binding, 'desktop.md');
  assert.ok(localFile);
  store.observe(binding, 'desktop.md', localFile, 'scan');
  store.recordBaseline(binding, cloudEpoch, { path: 'desktop.md', nativePath: 'desktop.md', version: '1', digest: localFile.digest, size: 5 });
  store.pause(binding);
  store.close();
  const service = fixture.create();
  const unknown = await service.reviewUnpublish(otherId);
  assert.equal(unknown.unverifiedCount, null);
  await assert.rejects(service.unpublish(otherId, unknown.reviewId, false), { code: 'acknowledgement-required' });
  const review = await service.reviewUnpublish(cloudId);
  assert.equal(review.unverifiedCount, 1);
  assert.deepEqual(review.sampleUnverifiedPaths, ['phone.md']);
  // Equal bytes alone cannot prove the phone-only original was applied.
  fs.writeFileSync(path.join(fixture.root, 'phone.md'), 'hello');
  assert.equal((await service.reviewUnpublish(cloudId)).unverifiedCount, 1);
  fs.unlinkSync(path.join(fixture.root, 'phone.md'));
  changeLocalDuringPagination = true;
  assert.equal((await service.reviewUnpublish(cloudId)).unverifiedCount, 2);
  changeLocalDuringPagination = false;
  fs.renameSync(path.join(fixture.root, 'saved.md'), path.join(fixture.root, 'desktop.md'));
  const currentReview = await service.reviewUnpublish(cloudId);
  await assert.rejects(service.unpublish(cloudId, currentReview.reviewId, false), { code: 'acknowledgement-required' });
  remote[0] = cloudProject(cloudId, '3', 2);
  const posts = methods.filter((method) => method === 'POST').length;
  await assert.rejects(service.unpublish(cloudId, currentReview.reviewId, true), { code: 'sync_precondition_failed' });
  assert.equal(methods.filter((method) => method === 'POST').length, posts);
  remote[0] = cloudProject(cloudId, '2', 2);
  const legacyReview = await service.reviewUnpublish(cloudId);
  await assert.rejects(service.unpublish(cloudId, legacyReview.reviewId, true), { code: 'invalid-response' });
  assert.equal(service.status(fixture.root).binding?.status, 'paused');
  assert.equal(methods.includes('DELETE'), false);
  oldApi = false;
  const finalReview = await service.reviewUnpublish(cloudId);
  await service.unpublish(cloudId, finalReview.reviewId, true);
  assert.equal(retired, true);
  assert.equal(service.status(fixture.root).binding, null);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'desktop.md'), 'utf8'), 'hello');
});

test('an incomplete project list cannot prove a lost Unpublish succeeded', async (t) => {
  let uncertain = false;
  const fixture = serviceFixture(t, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/changes'))
      return Response.json({ syncEpoch: cloudEpoch, headSeq: '0', through: '0', nextSeq: '0', hasMore: false, rows: [] });
    if (init?.method === 'POST') {
      assert.equal(url.pathname, '/v1/sync/projects/' + cloudId + '/unpublish');
      uncertain = true;
      throw new Error('reply lost');
    }
    if (url.pathname.endsWith('/usage')) return Response.json(usageResponse(1));
    return uncertain ? Response.json({ projects: [], hasMore: true }) : Response.json({ projects: [cloudProject()] });
  });
  const store = new LocalSyncStore(fixture.directory);
  const binding = store.reserve({ root: fixture.root, account: 'owner', project: cloudId, device: 'fixture' });
  store.pause(binding);
  store.close();
  const service = fixture.create();
  const review = await service.reviewUnpublish(cloudId);
  await assert.rejects(service.unpublish(cloudId, review.reviewId, false), { code: 'invalid-response' });
  assert.equal(service.status(fixture.root).binding?.status, 'paused');
  await assert.rejects(service.publishedProjects(), { code: 'invalid-response' });
  uncertain = false;
  assert.equal((await service.reviewUnpublish(cloudId)).project.id, cloudId);
  await service.command(fixture.root, 'disconnect');
  uncertain = true;
  await assert.rejects(service.preview(fixture.root), { code: 'invalid-response' });
  uncertain = false;
  assert.equal((await service.preview(fixture.root)).projects[0]?.id, cloudId);
});

test('project-list transport rejects incomplete and duplicate lists while tolerating additive metadata', async (t) => {
  let response: Response;
  const fixture = serviceFixture(t, async () => response);
  const list = () => fixture.transport.listProjects('owner', AbortSignal.timeout(1000));
  for (const value of [
    { partial: true }, { truncated: true }, { hasMore: true }, { complete: false },
    { nextCursor: 'next' }, { partial: null }, { complete: 'yes' },
  ]) {
    response = Response.json({ projects: [], ...value });
    await assert.rejects(list(), { code: 'invalid-response' });
  }
  response = Response.json({ projects: [] }, { status: 206 });
  await assert.rejects(list(), { code: 'invalid-response' });
  response = Response.json({ projects: [cloudProject(), cloudProject()] });
  await assert.rejects(list(), { code: 'invalid-response' });
  response = Response.json({ projects: [cloudProject()], partial: false, truncated: false,
    hasMore: false, complete: true, nextCursor: '', futureField: 'allowed' });
  assert.equal((await list()).projects[0]?.id, cloudId);
  response = Response.json({ projects: [cloudProject()], futureField: 'allowed' });
  assert.equal((await list()).projects[0]?.id, cloudId);
});

test('an expired publication operation requires new reviewed intent before allocating a new ID', async (t) => {
  let creates = 0;
  const operationIds: string[] = [];
  const fixture = serviceFixture(t, async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/usage')) return Response.json(usageResponse(0));
    if (init?.method === 'GET') return Response.json({ projects: [] });
    const request = JSON.parse(String(init?.body));
    operationIds.push(request.operationId);
    if (++creates === 1) throw new Error('response lost');
    return Response.json({ project: cloudProject() }, { status: 201 });
  });
  let service = fixture.create();
  const first = await service.preview(fixture.root);
  await assert.rejects(service.enable(fixture.root, first.previewId, { name: 'Novel' }), { code: 'offline' });
  await service.close();
  const db = new DatabaseSync(path.join(fixture.directory, 'sync.sqlite'));
  db.prepare('UPDATE publication_intent SET createdAt=?').run(Date.now() - 25 * 60 * 60 * 1000);
  db.close();
  service = fixture.create();
  assert.equal(syncStatusSchema.parse(service.status(fixture.root)).pendingPublication?.name, 'Novel');
  const stale = await service.preview(fixture.root);
  assert.equal(stale.pendingPublication?.canRetry, false);
  await assert.rejects(service.enable(fixture.root, stale.previewId, { name: 'Novel' }), { code: 'publication-review-required' });
  const reviewed = await service.preview(fixture.root);
  await service.enable(fixture.root, reviewed.previewId, { name: 'Novel' }, true);
  assert.equal(creates, 2);
  assert.notEqual(operationIds[0], operationIds[1]);
});

test('transport tolerates unknown optional metadata and reports quota dimensions and Retry-After', async (t) => {
  let errorResponse: Response;
  const fixture = serviceFixture(t, async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/usage'))
      return Response.json({ usedBytes: '1', limitBytes: '99', projectCount: 0, fileCount: 'unknown', syncBytes: -1, shareTransfer: {}, access: 'future', futureField: true });
    if (init?.method === 'GET') return Response.json({ projects: [
      { ...cloudProject(), fileCount: 'unknown', createdAt: false, futureField: true },
      cloudProject(otherId),
    ] });
    return errorResponse;
  });
  const transport = fixture.transport;
  const signal = AbortSignal.timeout(10_000);
  const old = await transport.usage('owner', signal);
  assert.equal(old.fileCount, undefined);
  assert.equal(old.syncBytes, undefined);
  assert.equal(old.shareTransfer, undefined);
  assert.equal(old.access, undefined);
  const list = await transport.listProjects('owner', signal);
  assert.equal(list.projects[0]?.createdAt, undefined);
  assert.equal(list.projects[1]?.createdAt, instant);
  errorResponse = Response.json({ code: 'sync_quota_exceeded', exceeded: ['files', 'future', 'bytes'] }, { status: 409 });
  await assert.rejects(transport.createProject('owner', 'Novel', signal, cloudId), { code: 'sync_quota_exceeded', exceeded: ['files', 'bytes'] });
  const projectedUsage = usageResponse(2, 101);
  errorResponse = Response.json({
    code: 'sync_quota_exceeded', projectedUsage: { ...projectedUsage, path: 'private' },
  }, { status: 409 });
  await assert.rejects(transport.createProject('owner', 'Novel', signal, cloudId), {
    code: 'sync_quota_exceeded', projectedUsage,
  });
  errorResponse = new Response('unavailable', { status: 429, headers: { 'Retry-After': '123' } });
  await assert.rejects(transport.createProject('owner', 'Novel', signal, cloudId), { code: 'rate_limited', retryAfterMs: 123_000 });
});

test('Share owner decisions are opt-in, pin reviewed originals and persist uncertain cancellation across restart', async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-share-'));
  const directory = path.join(temporary, 'data');
  const project = '10000000-0000-4000-8000-000000000001';
  const syncEpoch = '10000000-0000-4000-8000-000000000002';
  const at = '2026-12-22T12:00:00.000Z';
  const bytes = Buffer.from('Committed cloud original');
  const opaqueLink = 'https://stashbase.ai/share/#fixture.signature';
  let generation = '0', grant = 'private', scopeVersion = 1, headSeq = '1';
  let availability = 'available';
  let pendingEnable = false, missingRoute = false, offline = false, requests = 0;
  let releaseCopy: () => void = () => {};
  let enteredCopy: () => void = () => {};
  const copyEntered = new Promise<void>((resolve) => { enteredCopy = resolve; });
  let holdCopy = false, holdStatus = false, holdStatusBeforeRead = false;
  let releaseStatus: () => void = () => {};
  let enteredStatus: () => void = () => {};
  const statusEntered = new Promise<void>((resolve) => { enteredStatus = resolve; });
  let owner = 'writer';
  let roots: string[] = [];
  const file = { path: 'notes.md', version: '1', kind: 'markdown', size: bytes.length, updatedAt: at };
  const transport = new HostedSyncTransport({ origin: 'http://127.0.0.1:1', allowLoopback: true,
    subject: () => owner, epoch: () => 'fixture', token: async () => 'fixture', clientVersion: () => '1.0.0',
    fetch: async (input, init) => {
      requests++;
      const url = new URL(String(input));
      const json = init?.body ? JSON.parse(String(init.body)) : {};
      if (offline) throw new Error('synthetic offline');
      if (url.pathname === '/object') return new Response(bytes);
      if (url.pathname === '/v1/sync/projects') return Response.json({ projects: [{ id: project, name: 'Cloud name', headSeq, syncEpoch, storageBytes: String(bytes.length), updatedAt: at }] });
      if (url.pathname === `/v1/sync/projects/${project}/downloads`) {
        assert.deepEqual(json, { items: [{ path: file.path, version: file.version }] });
        return Response.json({ items: [{ ...file, sha256: contentDigest(bytes), url: 'http://127.0.0.1:1/object', expiresAt: '2099-01-01T00:00:00.000Z' }] });
      }
      const base = `/v1/shares/projects/${project}`;
      assert.ok(url.pathname.startsWith(base));
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture');
      if (missingRoute) return new Response('404 Not Found', { status: 404 });
      if (url.pathname === base) {
        if (holdStatusBeforeRead) await new Promise<void>((resolve) => { releaseStatus = resolve; enteredStatus(); });
        const response = Response.json({ generation, grant, scopeVersion: grant === 'active' ? scopeVersion : null,
          availability, actions: { enable: grant === 'private', replace: grant === 'active', copy: grant === 'active', stop: true },
          usage: { used: '1', reserved: '2', limit: '100', resetAt: at }, changedAt: at, additive: 'tolerated' });
        if (holdStatus) await new Promise<void>((resolve) => { releaseStatus = resolve; enteredStatus(); });
        return response;
      }
      if (url.pathname === base + '/review') return Response.json({ name: 'Cloud name', generation, syncEpoch, headSeq, scopeVersion,
        includedCount: 1, folderCount: 0, excludedCount: 1, included: [file], excluded: [{ path: 'AGENTS.md', reason: 'instruction' }] });
      if (url.pathname === base + '/enable' || url.pathname === base + '/replace') {
        assert.equal(json.syncEpoch, syncEpoch);
        assert.equal(json.headSeq, headSeq);
        assert.equal(json.scopeVersion, 1);
        if (json.generation !== generation) return Response.json({ code: 'share_precondition_failed' }, { status: 412 });
        if (pendingEnable) throw new Error('lost enable reply');
        generation = String(BigInt(generation) + 1n); grant = 'active';
        return Response.json({ generation, url: opaqueLink });
      }
      if (url.pathname === base + '/stop') {
        if (json.generation !== generation) return Response.json({ code: 'share_precondition_failed' }, { status: 412 });
        generation = String(BigInt(generation) + 1n); grant = 'private';
        return Response.json({ generation, grant });
      }
      if (url.pathname === base + '/copy') {
        const result = { generation, url: opaqueLink };
        if (holdCopy) await new Promise<void>((resolve) => { releaseCopy = resolve; enteredCopy(); });
        return Response.json(result);
      }
      throw new Error('Unexpected synthetic endpoint');
    },
  });
  const make = (sharingEnabled: boolean, shareLinksEnabled = true) => new FileSyncService({ enabled: true, sharingEnabled, shareLinksEnabled, directory,
    configuredRoots: () => roots, session: () => ({ userId: owner, email: owner + '@example.invalid' }), transport, automatic: false, listenEvents: false });
  let service = make(false);
  t.after(async () => { await service.close(); fs.rmSync(temporary, { recursive: true, force: true }); });
  const selection = { project, accountGeneration: 'fixture' };
  const execute = (input: import('../../shared/protocols/http/file-sync-share.ts').ShareAction) => service.share(selection, input);
  await assert.rejects(execute({ action: 'status' }), /share-disabled/);
  assert.equal(requests, 0);
  await service.close(); service = make(true);
  const schemas = await import('../../shared/protocols/http/file-sync-share.ts');
  const state = async () => schemas.shareOwnerStateSchema.parse(await execute({ action: 'status' }));
  const review = async () => schemas.shareReviewSchema.parse(await execute({ action: 'review' }));
  holdStatus = true;
  const earlierCold = state();
  await statusEntered;
  holdStatus = false;
  offline = true;
  assert.equal((await state()).stale, true);
  releaseStatus();
  assert.equal((await earlierCold).stale, true);
  assert.equal((await earlierCold).status, undefined);
  assert.equal(schemas.shareEvidenceFingerprint(await earlierCold), 'unknown:::');
  offline = false;
  missingRoute = true;
  assert.equal((await state()).available, false);
  missingRoute = false;
  assert.equal((await state()).status?.grant, 'private');
  assert.equal(schemas.shareEvidenceFingerprint(await state()), 'private:0:');
  const first = await review();
  availability = 'paused';
  assert.deepEqual((await state()).status?.actions, { enable: false, replace: false, copy: false, stop: true });
  await assert.rejects(execute({ action: 'enable', reviewId: first.reviewId }), /share-disabled/);
  assert.equal(fs.existsSync(path.join(directory, 'share-pending')), false);
  availability = 'available';
  assert.equal(first.account, 'writer@example.invalid');
  assert.equal(first.excluded[0]?.reason, 'instruction');
  assert.deepEqual(await execute({ action: 'read', reviewId: first.reviewId, path: file.path, version: file.version }), { text: bytes.toString() });
  await assert.rejects(execute({ action: 'read', reviewId: first.reviewId, path: 'AGENTS.md', version: '1' }), /share_precondition_failed/);
  headSeq = '2';
  await assert.rejects(execute({ action: 'read', reviewId: first.reviewId, path: file.path, version: file.version }), /share_precondition_failed/);
  headSeq = '1';
  pendingEnable = true;
  await assert.rejects(execute({ action: 'enable', reviewId: first.reviewId }), /offline/);
  const journal = path.join(directory, 'share-pending');
  const [journalName] = fs.readdirSync(journal);
  assert.ok(journalName);
  const persisted = JSON.parse(fs.readFileSync(path.join(journal, journalName), 'utf8'));
  assert.deepEqual(persisted, { action: 'enable', generation: '0' });
  await service.close(); service = make(true);
  missingRoute = true;
  assert.equal((await state()).stale, true);
  assert.deepEqual((await state()).pending, persisted);
  missingRoute = false;
  assert.deepEqual((await state()).pending, persisted);
  const blocked = await review();
  await assert.rejects(execute({ action: 'enable', reviewId: blocked.reviewId }), /share-pending/);
  await execute({ action: 'stop', generation: '0' });
  assert.equal((await state()).status?.generation, '1');
  assert.equal((await state()).pending, undefined);
  scopeVersion = 2;
  const future = await review();
  await assert.rejects(execute({ action: 'enable', reviewId: future.reviewId }), /share_scope_unsupported/);
  scopeVersion = 1;
  pendingEnable = false;
  const ready = await review();
  assert.deepEqual(await execute({ action: 'enable', reviewId: ready.reviewId }), { generation: '2', url: opaqueLink });
  assert.equal(schemas.shareEvidenceFingerprint(await state()), 'active:2:1');
  assert.equal(fs.readFileSync(path.join(journal, journalName), 'utf8'), 'null');
  offline = true;
  assert.equal((await state()).status?.grant, 'active');
  assert.equal((await state()).stale, true);
  offline = false;
  scopeVersion = 2;
  assert.equal((await state()).status?.scopeVersion, 2);
  const unsupportedReview = await review();
  await assert.rejects(execute({ action: 'replace', reviewId: unsupportedReview.reviewId }), /share_scope_unsupported/);
  await assert.rejects(execute({ action: 'copy', generation: '2' }), /share_scope_unsupported/);
  scopeVersion = 1;
  holdCopy = true;
  const inflightCopy = execute({ action: 'copy', generation: '2' });
  await copyEntered;
  await execute({ action: 'stop', generation: '2' });
  releaseCopy();
  await assert.rejects(inflightCopy, /share_precondition_failed/);
  const crossAccount = await review();
  owner = 'other';
  await assert.rejects(execute({ action: 'enable', reviewId: crossAccount.reviewId }), /share_precondition_failed/);
  owner = 'writer';

  await service.close();
  const root = filesystemPath.join(temporary, 'local-project');
  fs.mkdirSync(root);
  roots = [root];
  const store = new LocalSyncStore(directory);
  store.reserve({ root, account: owner, project, device: 'fixture' });
  store.close();
  service = make(true);
  const scope = service.scope(root);
  assert.ok(scope);
  holdStatus = true;
  const lateEntered = new Promise<void>((resolve) => { enteredStatus = resolve; });
  const staleResponse = state();
  await lateEntered;
  holdStatus = false;
  generation = '4';
  grant = 'active';
  assert.equal((await state()).status?.generation, '4');
  releaseStatus();
  assert.equal((await staleResponse).status?.generation, '4');

  // The older request reaches the upstream state read last, after another
  // device enables sharing. Both responses succeed, so generation must win.
  generation = '5'; grant = 'private';
  holdStatusBeforeRead = true;
  const beforeReadEntered = new Promise<void>((resolve) => { enteredStatus = resolve; });
  const beforeRead = service.share({ ...selection, root, scope }, { action: 'status' });
  await beforeReadEntered;
  holdStatusBeforeRead = false;
  const newerRequest = schemas.shareOwnerStateSchema.parse(await service.share({ ...selection, root, scope }, { action: 'status' }));
  assert.equal(newerRequest.status?.grant, 'private');
  generation = '6'; grant = 'active';
  releaseStatus();
  const higherGeneration = schemas.shareOwnerStateSchema.parse(await beforeRead);
  assert.equal(higherGeneration.status?.generation, '6');
  assert.equal(higherGeneration.status?.grant, 'active');
  assert.equal(syncStatusSchema.parse(service.status(root)).binding?.share?.status?.generation, '6');

  // Within one generation, later successful evidence wins.
  holdStatus = true;
  const sameGenerationEntered = new Promise<void>((resolve) => { enteredStatus = resolve; });
  const sameGeneration = state();
  await sameGenerationEntered;
  holdStatus = false;
  availability = 'paused';
  assert.equal((await state()).status?.availability, 'paused');
  releaseStatus();
  assert.equal((await sameGeneration).status?.availability, 'paused');
  assert.deepEqual((await state()).status?.actions, { enable: false, replace: false, copy: false, stop: true });
  await assert.rejects(execute({ action: 'copy', generation: '6' }), /share-disabled/);

  // A later failed check is still unknown even if a delayed success reads a higher generation.
  holdStatusBeforeRead = true;
  const failedLaterEntered = new Promise<void>((resolve) => { enteredStatus = resolve; });
  const failedLater = state();
  await failedLaterEntered;
  holdStatusBeforeRead = false;
  offline = true;
  assert.equal((await state()).stale, true);
  offline = false;
  generation = '7'; grant = 'private';
  releaseStatus();
  assert.equal((await failedLater).stale, true);
  assert.equal((await state()).status?.generation, '7');

  holdStatus = true;
  const originalEntered = new Promise<void>((resolve) => { enteredStatus = resolve; });
  const staleSelection = service.share({ ...selection, root, scope }, { action: 'status' });
  await originalEntered;
  roots = [];
  releaseStatus();
  await assert.rejects(staleSelection, /scope-changed/);

  // Restart with link actions disabled. Existing and newer-scope grants stay
  // visible and revocable without allowing a new URL or review.
  holdStatus = false;
  availability = 'available';
  generation = '8'; grant = 'active'; scopeVersion = 3;
  await service.close(); service = make(true, false);
  const closed = await state();
  assert.equal(closed.status?.grant, 'active');
  assert.equal(closed.status?.scopeVersion, 3);
  assert.deepEqual(closed.status?.actions, { enable: false, replace: false, copy: false, stop: true });
  await assert.rejects(execute({ action: 'review' }), /share-disabled/);
  await assert.rejects(execute({ action: 'copy', generation: '8' }), /share-disabled/);
  await execute({ action: 'stop', generation: '8' });
  assert.equal((await state()).status?.grant, 'private');
  assert.equal((await state()).status?.actions.enable, false);
});

test('Connect and Resume report bounded potential Share exposure from existing inventory', async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-share-candidates-'));
  const root = filesystemPath.join(temporary, 'project');
  const directory = path.join(temporary, 'data');
  const project = '10000000-0000-4000-8000-000000000003';
  const epoch = '10000000-0000-4000-8000-000000000004';
  const at = '2026-12-22T12:00:00.000Z';
  const ordinary = Array.from({ length: 10 }, (_, index) => `note-${index}.md`);
  const excluded = ['AGENTS.md', 'guides/Claude.local.md', 'SKILL.md/file.txt', 'draft (conflict 2026-12-22 Writer 2).md',
    'Recovered Sync file 0123456789abcdef0123456789abcdef.txt', 'notes (restored 01234567).markdown',
    'notes (mobile conflict 1234).md', 'notes.pdf', 'index.html', 'photo.png', 'large.txt'];
  const files = [...ordinary, 'nested/notes.md', 'frozen.txt', 'boundary.txt', ...excluded];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), file === 'large.txt' ? Buffer.alloc(1_000_001) : file === 'boundary.txt' ? Buffer.alloc(1_000_000) : 'fixture');
  }
  fs.writeFileSync(path.join(root, '.env'), 'synthetic credential');
  let owner = 'writer';
  let roots = [root];
  let shareGeneration = '1', shareGrant = 'active', shareRouteMissing = false;
  let shareReads = 0, holdShareStatus = false;
  let enteredShareStatus = () => {};
  let releaseShareStatus = () => {};
  const shareGate = () => {
    holdShareStatus = true;
    return new Promise<void>((resolve) => { enteredShareStatus = resolve; });
  };
  const transport = new HostedSyncTransport({ origin: 'http://127.0.0.1:1', allowLoopback: true,
    subject: () => owner, epoch: () => 'fixture', token: async () => 'fixture', clientVersion: () => '1.0.0',
    fetch: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `/v1/shares/projects/${project}`) {
        shareReads++;
        if (holdShareStatus) {
          holdShareStatus = false;
          await new Promise<void>((resolve) => { releaseShareStatus = resolve; enteredShareStatus(); });
        }
        if (shareRouteMissing) return new Response('404 Not Found', { status: 404 });
        return Response.json({ generation: shareGeneration, grant: shareGrant, scopeVersion: shareGrant === 'active' ? 1 : null,
          availability: 'available', actions: { enable: shareGrant === 'private', replace: shareGrant === 'active', copy: shareGrant === 'active', stop: true },
          usage: { used: '0', reserved: '0', limit: '100', resetAt: at }, changedAt: at });
      }
      if (url.pathname === '/v1/sync/usage') return Response.json({ usedBytes: '0', limitBytes: '100000000', projectCount: 1 });
      assert.equal(url.pathname, '/v1/sync/projects');
      return Response.json({ projects: [{ id: project, name: 'Existing project', headSeq: '0', syncEpoch: epoch, storageBytes: '0', updatedAt: at }] });
    },
  });
  const make = () => new FileSyncService({ enabled: true, sharingEnabled: true, directory, configuredRoots: () => roots,
    session: () => ({ userId: owner, email: owner + '@example.invalid' }), transport, automatic: false, listenEvents: false });
  let service = make();
  t.after(async () => { await service.close(); fs.rmSync(temporary, { recursive: true, force: true }); });
  const preview = await service.preview(root);
  assert.equal(preview.shareCandidates?.count, 13);
  assert.equal(preview.shareCandidates?.paths.length, 8);
  assert.ok(preview.shareCandidates?.paths.every((file) => [...ordinary, 'nested/notes.md', 'frozen.txt', 'boundary.txt'].includes(file)));
  await service.close();

  const store = new LocalSyncStore(directory);
  store.setConfiguredRoots(() => roots);
  const initial = store.reserve({ root, account: owner, project, device: 'fixture' });
  const binding = store.beginBootstrap(initial, epoch, '0');
  store.advancePull(binding, epoch, '0', '0', false);
  store.advancePull(binding, epoch, '0', '0', false);
  for (const file of files) {
    const stable = await readStableSnapshot(binding, file);
    assert.ok(stable);
    store.observe(binding, file, stable, 'fixture');
  }
  const unchanged = store.entries(binding).find((row) => row.path === ordinary[0]);
  assert.ok(unchanged);
  store.recordBaseline(binding, epoch, { path: unchanged.path, nativePath: unchanged.nativePath, version: '1', digest: unchanged.digest, size: unchanged.size });
  const frozen = store.mutations(binding).find((row) => row.path === 'frozen.txt');
  assert.ok(frozen);
  store.stageSubmission(binding, frozen, Buffer.from('fixture'));
  fs.writeFileSync(path.join(root, 'frozen.txt'), Buffer.alloc(1_000_001));
  const oversized = await readStableSnapshot(binding, 'frozen.txt');
  assert.ok(oversized);
  store.observe(binding, 'frozen.txt', oversized, 'fixture');
  store.close();
  roots = [root, filesystemPath.join(root, 'nested')];
  service = make();
  const status = syncStatusSchema.parse(service.status(root));
  assert.equal(status.binding?.shareCandidates?.count, 11);
  assert.equal(status.binding?.shareCandidates?.paths.length, 8);
  assert.ok(status.binding?.shareCandidates?.paths.includes('frozen.txt'));
  assert.ok(status.binding?.shareCandidates?.paths.every((file) => [...ordinary.slice(1), 'frozen.txt', 'boundary.txt'].includes(file)));
  assert.equal(JSON.stringify(service.summaries()).includes('shareCandidates'), false);
  await service.command(root, 'pause');
  let scope = service.scope(root)!;
  await assert.rejects(service.command(root, 'resume', scope), /transfer_review_required/);
  const missingEvidence = await service.reviewTransfer(root, scope);
  await assert.rejects(service.command(root, 'resume', scope, missingEvidence.reviewId), /transfer_review_required/);
  await assert.rejects(service.command(root, 'resume', scope, undefined, 'active:1:1'), /transfer_review_required/);
  assert.equal(service.status(root).binding?.status, 'paused');

  // A disk change after the full candidate scan but during the final grant
  // status check still invalidates confirmed evidence, even on a paused folder.
  const lateFileReview = await service.reviewTransfer(root, scope);
  const enteredLateFile = shareGate();
  const lateFile = service.command(root, 'resume', scope, lateFileReview.reviewId, 'active:1:1');
  await enteredLateFile;
  fs.writeFileSync(path.join(root, 'late-private.md'), 'created during status check');
  releaseShareStatus();
  await assert.rejects(lateFile, /transfer_review_changed/);
  fs.unlinkSync(path.join(root, 'late-private.md'));

  const lateEditReview = await service.reviewTransfer(root, scope);
  const enteredLateEdit = shareGate();
  const lateEdit = service.command(root, 'resume', scope, lateEditReview.reviewId, 'active:1:1');
  await enteredLateEdit;
  fs.writeFileSync(path.join(root, ordinary[0]!), 'changed');
  releaseShareStatus();
  await assert.rejects(lateEdit, /transfer_review_changed/);
  fs.writeFileSync(path.join(root, ordinary[0]!), 'fixture');

  const lateCounterReview = await service.reviewTransfer(root, scope);
  const enteredLateCounter = shareGate();
  const lateCounter = service.command(root, 'resume', scope, lateCounterReview.reviewId, 'active:1:1');
  await enteredLateCounter;
  const lateDb = new DatabaseSync(path.join(directory, 'sync.sqlite'));
  lateDb.prepare('UPDATE sync_bindings SET dirty=1,changeCounter=changeCounter+1 WHERE root=?').run(root);
  lateDb.close();
  releaseShareStatus();
  await assert.rejects(lateCounter, /transfer_review_changed/);
  assert.equal(service.status(root).binding?.status, 'paused');

  fs.writeFileSync(path.join(root, 'private.md'), 'added while paused');
  let transfer = await service.reviewTransfer(root, scope);
  assert.equal(transfer.complete, true);
  assert.equal(transfer.candidates?.count, 12);
  assert.ok(transfer.candidates?.paths.includes('frozen.txt'));
  fs.writeFileSync(path.join(root, 'private.md'), 'changed while confirming');
  await assert.rejects(service.command(root, 'resume', scope, transfer.reviewId, 'active:1:1'), /transfer_review_changed/);
  assert.equal(service.status(root).binding?.status, 'paused');

  fs.renameSync(path.join(root, 'private.md'), path.join(root, 'new-private.md'));
  transfer = await service.reviewTransfer(root, scope);
  fs.unlinkSync(path.join(root, 'new-private.md'));
  await assert.rejects(service.command(root, 'resume', scope, transfer.reviewId, 'active:1:1'), /transfer_review_changed/);
  assert.equal(service.status(root).binding?.status, 'paused');

  fs.writeFileSync(path.join(root, '.offline.md.icloud'), '');
  transfer = await service.reviewTransfer(root, scope);
  assert.equal(transfer.complete, false);
  assert.equal(transfer.candidates, undefined);
  fs.unlinkSync(path.join(root, '.offline.md.icloud'));
  await assert.rejects(service.command(root, 'resume', scope, transfer.reviewId, 'active:1:1'), /transfer_review_changed/);

  transfer = await service.reviewTransfer(root, scope);
  const db = new DatabaseSync(path.join(directory, 'sync.sqlite'));
  db.prepare('UPDATE sync_bindings SET dirty=1,changeCounter=changeCounter+1 WHERE root=?').run(root);
  db.close();
  await assert.rejects(service.command(root, 'resume', scope, transfer.reviewId, 'active:1:1'), /transfer_review_changed/);

  transfer = await service.reviewTransfer(root, scope);
  shareGeneration = '2'; shareGrant = 'private';
  await assert.rejects(service.command(root, 'resume', scope, transfer.reviewId, 'active:1:1'), /share_precondition_failed/);
  assert.equal(service.status(root).binding?.status, 'paused');

  shareGeneration = '3'; shareGrant = 'active';
  transfer = await service.reviewTransfer(root, scope);
  await service.command(root, 'resume', scope, transfer.reviewId, 'active:3:1');
  await service.command(root, 'pause');
  const nextScope = service.scope(root)!;
  assert.notEqual(nextScope, scope);
  await assert.rejects(service.command(root, 'resume', nextScope, transfer.reviewId, 'active:3:1'), /scope-changed/);
  scope = nextScope;
  transfer = await service.reviewTransfer(root, scope);
  fs.renameSync(root, root + '-original');
  fs.mkdirSync(root);
  await assert.rejects(service.command(root, 'resume', scope, transfer.reviewId, 'active:3:1'), /scope-changed/);
  fs.rmdirSync(root);
  fs.renameSync(root + '-original', root);

  transfer = await service.reviewTransfer(root, scope);
  owner = 'other';
  await assert.rejects(service.command(root, 'resume', scope, transfer.reviewId, 'active:3:1'));

  const foreign = syncStatusSchema.parse(service.status(root));
  assert.equal(foreign.binding?.foreign, true);
  assert.equal(foreign.binding?.shareCandidates, undefined);

  // A fresh older API with no owner-share route keeps direct private Resume usable.
  owner = 'writer';
  await service.close();
  shareRouteMissing = true;
  service = make();
  const checkedBefore = shareReads;
  await service.command(root, 'resume', service.scope(root)!);
  assert.equal(shareReads, checkedBefore + 1);
  await service.command(root, 'pause');
  await service.close();
  // Turning off sharing keeps the private path entirely local.
  service = new FileSyncService({ enabled: true, directory, configuredRoots: () => roots,
    session: () => ({ userId: owner, email: owner + '@example.invalid' }), transport, automatic: false, listenEvents: false });
  const disabledBefore = shareReads;
  await service.command(root, 'resume', service.scope(root)!);
  assert.equal(shareReads, disabledBefore);
});

test('original history restore rechecks sharing and cancellation after the upload and before commit', async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-share-restore-'));
  const root = filesystemPath.join(temporary, 'project');
  const directory = path.join(temporary, 'data');
  const project = '10000000-0000-4000-8000-000000000005';
  const epoch = '10000000-0000-4000-8000-000000000006';
  const versionId = '10000000-0000-4000-8000-000000000007';
  const uploadId = '10000000-0000-4000-8000-000000000008';
  const at = '2026-12-22T12:00:00.000Z';
  const expiresAt = '2099-01-01T00:00:00.000Z';
  const bytes = Buffer.from('historical original');
  const sha256 = contentDigest(bytes);
  const retained = { path: 'notes.md', versionId, version: '1', sha256, size: bytes.length, createdAt: at, expiresAt };
  const commits: { path: string }[] = [];
  let generation = '1', grant = 'private', missingRoute = false, shareRequests = 0;
  let holdUpload = false;
  let uploadEntered = () => {};
  let releaseUpload = () => {};
  const uploadGate = () => {
    holdUpload = true;
    return new Promise<void>((resolve) => { uploadEntered = resolve; });
  };
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'notes.md'), 'current original');
  const store = new LocalSyncStore(directory);
  store.setConfiguredRoots(() => [root]);
  const binding = store.reserve({ root, account: 'writer', project, device: 'fixture' });
  store.beginBootstrap(binding, epoch, '1');
  store.close();
  const transport = new HostedSyncTransport({ origin: 'http://127.0.0.1:1', allowLoopback: true,
    subject: () => 'writer', epoch: () => 'fixture', token: async () => 'fixture', clientVersion: () => '1.0.0',
    fetch: async (input, init) => {
      const url = new URL(String(input)), base = '/v1/sync/projects/' + project;
      if (url.pathname === '/v1/shares/projects/' + project) {
        shareRequests++;
        if (missingRoute) return new Response('404 Not Found', { status: 404 });
        return Response.json({ generation, grant, scopeVersion: grant === 'active' ? 1 : null,
          availability: 'available', actions: { enable: grant === 'private', replace: grant === 'active', copy: grant === 'active', stop: true },
          usage: { used: '0', reserved: '0', limit: '100', resetAt: at }, changedAt: at });
      }
      if (url.pathname === base + '/versions') return Response.json({ versions: [retained], nextCursor: null });
      if (url.pathname === base + '/downloads') return Response.json({ items: [{ ...retained, url: 'http://127.0.0.1:1/original' }] });
      if (url.pathname === '/original') return new Response(bytes);
      if (url.pathname === base + '/uploads') return Response.json({ uploadId, reused: false, expiresAt,
        put: { url: 'http://127.0.0.1:1/upload', expiresAt, headers: { 'if-none-match': '*',
          'content-length': String(bytes.length), 'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64') } } });
      if (url.pathname === '/upload') {
        if (holdUpload) {
          holdUpload = false;
          await new Promise<void>((resolve) => { releaseUpload = resolve; uploadEntered(); });
        }
        return new Response(null, { status: 200 });
      }
      if (url.pathname === base + '/commit') {
        const payload = JSON.parse(String(init?.body));
        commits.push(...payload.mutations);
        return Response.json({ headSeq: '2', results: payload.mutations.map((row: { path: string }) => ({ path: row.path, version: '2' })) });
      }
      throw new Error('Unexpected synthetic endpoint');
    },
  });
  const make = (sharingEnabled: boolean) => new FileSyncService({ enabled: true, sharingEnabled, directory,
    configuredRoots: () => [root], session: () => ({ userId: 'writer', email: 'writer@example.invalid' }), transport, automatic: false, listenEvents: false });
  let service = make(true);
  t.after(async () => { await service.close(); fs.rmSync(temporary, { recursive: true, force: true }); });
  const restore = (fingerprint?: string, signal?: AbortSignal, copy = false) =>
    service.restore(root, 'notes.md', versionId, '1', copy, fingerprint, signal);

  await assert.rejects(restore(), /transfer_review_required/);
  const enabledDuring = uploadGate();
  const enabling = restore('private:1:');
  await enabledDuring;
  generation = '2'; grant = 'active';
  releaseUpload();
  await assert.rejects(enabling, /share_precondition_failed/);
  assert.equal(commits.length, 0);

  const stoppedDuring = uploadGate();
  const stopping = restore('active:2:1');
  await stoppedDuring;
  generation = '3'; grant = 'private';
  releaseUpload();
  await assert.rejects(stopping, /share_precondition_failed/);
  assert.equal(commits.length, 0);

  const canceledDuring = uploadGate();
  const cancel = new AbortController();
  const canceled = restore('private:3:', cancel.signal);
  await canceledDuring;
  cancel.abort();
  releaseUpload();
  await assert.rejects(canceled);
  assert.equal(commits.length, 0);

  const readsBeforeCopy = shareRequests;
  await restore(undefined, undefined, true);
  assert.equal(shareRequests, readsBeforeCopy);
  assert.match(commits[0]!.path, /notes \(restored [0-9a-f]{8}\)\.md/);

  // Legacy and feature-disabled clients keep the ordinary original restore.
  await service.close();
  service = make(true);
  missingRoute = true;
  await restore();
  assert.equal(commits[1]!.path, 'notes.md');
  await service.close();
  service = make(false);
  const readsBeforePrivate = shareRequests;
  await restore();
  assert.equal(shareRequests, readsBeforePrivate);
  assert.equal(commits[2]!.path, 'notes.md');
});

test('reviewed local recovery rechecks owner access before releasing the existing store recovery gate', async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-recovery-share-'));
  const root = filesystemPath.join(temporary, 'project');
  const directory = path.join(temporary, 'data');
  const project = '10000000-0000-4000-8000-000000000009';
  const epoch = '10000000-0000-4000-8000-000000000010';
  const at = '2026-12-22T12:00:00.000Z';
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'local.md'), 'local');
  let store = new LocalSyncStore(directory);
  store.setConfiguredRoots(() => [root]);
  let binding = store.reserve({ root, account: 'writer', project, device: 'fixture', recovery: true });
  binding = store.beginBootstrap(binding, epoch, '0');
  store.advancePull(binding, epoch, '0', '0', false);
  store.advancePull(binding, epoch, '0', '0', false);
  store.close();
  let generation = '1', grant = 'private';
  let holdStatus = false;
  let statusEntered = () => {};
  let releaseStatus = () => {};
  const statusGate = () => {
    holdStatus = true;
    return new Promise<void>((resolve) => { statusEntered = resolve; });
  };
  const transport = new HostedSyncTransport({ origin: 'http://127.0.0.1:1', allowLoopback: true,
    subject: () => 'writer', epoch: () => 'fixture', token: async () => 'fixture', clientVersion: () => '1.0.0',
    fetch: async (input) => {
      assert.equal(new URL(String(input)).pathname, '/v1/shares/projects/' + project);
      if (holdStatus) {
        holdStatus = false;
        await new Promise<void>((resolve) => { releaseStatus = resolve; statusEntered(); });
      }
      return Response.json({ generation, grant, scopeVersion: grant === 'active' ? 1 : null,
        availability: 'available', actions: { enable: grant === 'private', replace: grant === 'active', copy: grant === 'active', stop: true },
        usage: { used: '0', reserved: '0', limit: '100', resetAt: at }, changedAt: at });
    },
  });
  const service = new FileSyncService({ enabled: true, sharingEnabled: true, directory, configuredRoots: () => [root],
    session: () => ({ userId: 'writer', email: 'writer@example.invalid' }), transport, automatic: false, listenEvents: false });
  const inventory = async () => {
    store = new LocalSyncStore(directory);
    store.setConfiguredRoots(() => [root]);
    binding = store.bindings()[0]!;
    const stable = await readStableSnapshot(binding, 'local.md');
    assert.ok(stable);
    store.beginInventory(binding);
    store.observe(binding, 'local.md', stable, 'fixture');
    store.finishScan(binding, 'fixture', binding.changeCounter, true);
    store.close();
  };
  t.after(async () => { await service.close(); fs.rmSync(temporary, { recursive: true, force: true }); });
  await inventory();
  const recovery = () => syncStatusSchema.parse(service.status(root)).binding?.recovery;
  const originals = recovery()!;
  assert.deepEqual(originals, [{ path: 'local.md', digest: contentDigest(Buffer.from('local')) }]);

  await assert.rejects(service.finishRecovery(root, originals), /transfer_review_required/);
  const changedDuring = statusGate();
  const changed = service.finishRecovery(root, originals, 'private:1:');
  await changedDuring;
  generation = '2'; grant = 'active';
  releaseStatus();
  await assert.rejects(changed, /share_precondition_failed/);
  assert.deepEqual(recovery(), originals);

  const canceledDuring = statusGate();
  const cancellation = new AbortController();
  const canceled = service.finishRecovery(root, originals, 'active:2:1', cancellation.signal);
  await canceledDuring;
  cancellation.abort();
  releaseStatus();
  await assert.rejects(canceled);
  assert.deepEqual(recovery(), originals);

  const editedDuring = statusGate();
  const edited = service.finishRecovery(root, originals, 'active:2:1');
  await editedDuring;
  fs.writeFileSync(path.join(root, 'local.md'), 'edited during review');
  releaseStatus();
  await assert.rejects(edited, /recovery preview changed/);
  await inventory();
  const latest = recovery()!;
  await service.finishRecovery(root, latest, 'active:2:1');
  assert.equal(recovery(), undefined);
});

test('negotiated media reviews bind each page and replacement to one approved scope while legacy status and Stop survive', async (t) => {
  let generation = '0';
  let approved: number | null = null;
  let media = false;
  let rejectCapabilityQuery = true;
  let fallbackReads = 0;
  const link = 'https://stashbase.ai/share/#scope-fixture';
  const requested: Array<{ cursor?: string; scopeVersion?: number }> = [];
  const fixture = serviceFixture(t, async (input, init) => {
    const url = new URL(String(input));
    const base = '/v1/shares/projects/' + cloudId;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.pathname === base) {
      if (rejectCapabilityQuery && url.searchParams.has('capabilities'))
        return Response.json({ code: 'invalid_request' }, { status: 422 });
      if (!url.searchParams.has('capabilities')) fallbackReads++;
      return Response.json({
        generation, grant: approved === null ? 'private' : 'active', scopeVersion: approved,
        ...(media && url.searchParams.get('capabilities') === 'media' ? { allowedScopes: [1, 2, 3] } : {}),
        availability: 'available',
        actions: { enable: approved === null, replace: approved !== null, copy: approved !== null, stop: true },
        usage: { used: '0', reserved: '0', limit: '100', resetAt: instant }, changedAt: instant,
      });
    }
    if (url.pathname === base + '/review') {
      requested.push(body);
      const scopeVersion = body.scopeVersion ?? approved ?? 1;
      const text = { path: 'notes.md', version: '1', kind: 'markdown', size: 12, updatedAt: instant };
      const image = { path: 'photo.jpg', version: '2', kind: 'image', size: 5_000_000, updatedAt: instant };
      const pdf = { path: 'document.pdf', version: '3', kind: 'pdf', size: 10_000_000, updatedAt: instant };
      return Response.json({
        name: 'Novel', generation, syncEpoch: cloudEpoch, headSeq: '3', scopeVersion,
        includedCount: scopeVersion, folderCount: 0, excludedCount: 0,
        included: body.cursor ? (scopeVersion === 3 ? [image, pdf] : [image]) : [text], excluded: [],
        ...(!body.cursor && scopeVersion > 1 ? { nextCursor: 'next' } : {}),
      });
    }
    if (url.pathname === base + '/enable' || url.pathname === base + '/replace') {
      assert.equal(body.generation, generation);
      assert.equal(body.syncEpoch, cloudEpoch);
      assert.equal(body.headSeq, '3');
      approved = body.scopeVersion;
      generation = String(BigInt(generation) + 1n);
      return Response.json({ generation, url: link });
    }
    if (url.pathname === base + '/copy') return Response.json({ generation, url: link });
    if (url.pathname === base + '/stop') {
      approved = null;
      generation = String(BigInt(generation) + 1n);
      return Response.json({ generation, grant: 'private' });
    }
    throw new Error('Unexpected synthetic endpoint ' + url.pathname);
  });
  const service = fixture.create(true);
  const selection = { project: cloudId, accountGeneration: 'fixture' };
  const execute = (input: import('../../shared/protocols/http/file-sync-share.ts').ShareAction) => service.share(selection, input);
  const schemas = await import('../../shared/protocols/http/file-sync-share.ts');
  const state = async () => schemas.shareOwnerStateSchema.parse(await execute({ action: 'status' }));
  const review = async (scopeVersion?: 1 | 2 | 3) => schemas.shareReviewSchema.parse(await execute({ action: 'review', scopeVersion }));
  assert.equal((await state()).status?.allowedScopes, undefined);
  assert.equal(fallbackReads, 1);
  await assert.rejects(review(2), /share_scope_unsupported/);
  const text = await review();
  assert.deepEqual(requested.at(-1), {});
  assert.equal(text.scopeVersion, 1);
  await execute({ action: 'enable', reviewId: text.reviewId });
  assert.equal(approved, 1);

  rejectCapabilityQuery = false;
  media = true;
  assert.deepEqual((await state()).status?.allowedScopes, [1, 2, 3]);
  assert.equal((await review()).scopeVersion, 1);
  const images = await review(2);
  assert.equal(approved, 1);
  await assert.rejects(execute({ action: 'review', reviewId: images.reviewId, cursor: 'next', scopeVersion: 3 }), /share_precondition_failed/);
  const second = schemas.shareReviewSchema.parse(await execute({ action: 'review', reviewId: images.reviewId, cursor: 'next', scopeVersion: 2 }));
  assert.equal(second.scopeVersion, 2);
  assert.deepEqual(requested.at(-1), { cursor: 'next', scopeVersion: 2 });
  assert.equal(second.included[0]?.kind, 'image');
  await assert.rejects(execute({ action: 'read', reviewId: images.reviewId, path: 'photo.jpg', version: '2' }), /share_media_preview_unavailable/);
  await execute({ action: 'replace', reviewId: images.reviewId });
  assert.equal(approved, 2);
  assert.equal((await review()).scopeVersion, 2);
  assert.deepEqual(await execute({ action: 'copy', generation }), { generation, url: link });

  const pdfs = await review(3);
  const third = schemas.shareReviewSchema.parse(await execute({ action: 'review', reviewId: pdfs.reviewId, cursor: 'next' }));
  assert.equal(third.included[1]?.size, 10_000_000);
  assert.equal(third.included[1]?.kind, 'pdf');
  await execute({ action: 'replace', reviewId: pdfs.reviewId });
  assert.equal(approved, 3);
  const narrower = await review(1);
  await execute({ action: 'replace', reviewId: narrower.reviewId });
  assert.equal(approved, 1);
  const expanded = await review(3);
  await execute({ action: 'replace', reviewId: expanded.reviewId });
  assert.equal(approved, 3);
  media = false;
  assert.equal((await state()).status?.grant, 'active');
  await assert.rejects(execute({ action: 'copy', generation }), /share_scope_unsupported/);
  await execute({ action: 'stop', generation });
  assert.equal((await state()).status?.grant, 'private');
});

test('Cloud Sync routes and background sync record operation, share, transfer, and deduplicated health telemetry without idle noise', async (t) => {
  const { telemetryEventSchema } = await import('../../shared/protocols/http/telemetry.ts');
  type TelemetryEvent = import('../../shared/protocols/http/telemetry.ts').TelemetryEvent;

  const cloudId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const cloudEpoch = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const link = 'https://stashbase.ai/share/#telemetry-link-token';
  let offline = false;
  let headSeq = '0';
  let generation = '1';
  let shareGrant: 'private' | 'active' = 'private';
  const events: TelemetryEvent[] = [];
  const uploads = new Map<string, Uint8Array>();

  const fixture = serviceFixture(t, async (request, init) => {
    const url = new URL(request);
    if (url.pathname === '/v1/sync/usage') {
      return Response.json({ usedBytes: '0', limitBytes: '100000', projectCount: 0, projectLimit: 5, fileCount: 0, fileLimit: 100 });
    }
    if (url.pathname === '/v1/sync/projects' && (!init?.method || init.method === 'GET')) {
      return Response.json({ projects: [] });
    }
    if (url.pathname === '/v1/sync/projects' && init?.method === 'POST') {
      return Response.json({
        project: {
          id: cloudId, name: 'Notes', headSeq: '0', syncEpoch: cloudEpoch,
          storageBytes: '0', updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
        },
      });
    }
    if (url.pathname === `/v1/sync/projects/${cloudId}/changes`) {
      if (offline) return Response.json({ code: 'service_unavailable' }, { status: 503 });
      return Response.json({ syncEpoch: cloudEpoch, headSeq, through: headSeq, nextSeq: headSeq, hasMore: false, rows: [] });
    }
    if (url.pathname === `/v1/sync/projects/${cloudId}/uploads`) {
      uploads.set('u-1', new Uint8Array());
      return Response.json({
        uploadId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        reused: true,
        expiresAt: '2026-01-01T01:00:00.000Z',
      });
    }
    if (url.pathname === `/v1/sync/projects/${cloudId}/commit`) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      headSeq = String(BigInt(headSeq) + 1n);
      return Response.json({
        headSeq,
        results: (body.mutations as { path: string }[]).map((m) => ({ path: m.path, version: headSeq })),
      });
    }
    const shareBase = `/v1/shares/projects/${cloudId}`;
    if (url.pathname === shareBase) {
      return Response.json({
        generation, grant: shareGrant, scopeVersion: shareGrant === 'active' ? 1 : null,
        allowedScopes: [1, 2], availability: 'available',
        actions: { enable: shareGrant === 'private', replace: shareGrant === 'active', copy: shareGrant === 'active', stop: shareGrant === 'active' },
        usage: { used: '0', reserved: '0', limit: '100000', resetAt: '2026-02-01T00:00:00.000Z' },
        changedAt: '2026-01-01T00:00:00.000Z',
      });
    }
    if (url.pathname === `${shareBase}/review`) {
      return Response.json({
        name: 'Notes', generation, syncEpoch: cloudEpoch, headSeq: headSeq === '0' ? '1' : headSeq, scopeVersion: 1,
        includedCount: 1, folderCount: 0, excludedCount: 0,
        included: [{ path: 'hello.md', version: '1', kind: 'markdown', size: 5, updatedAt: '2026-01-01T00:00:00.000Z' }],
        excluded: [],
      });
    }
    if (url.pathname === `${shareBase}/enable`) {
      shareGrant = 'active';
      generation = String(BigInt(generation) + 1n);
      return Response.json({ generation, url: link });
    }
    if (url.pathname === `${shareBase}/copy`) {
      return Response.json({ generation, url: link });
    }
    if (url.pathname === `${shareBase}/stop`) {
      shareGrant = 'private';
      generation = String(BigInt(generation) + 1n);
      return Response.json({ generation, grant: 'private' });
    }
    throw new Error('Unexpected request: ' + url.pathname);
  });

  fs.writeFileSync(path.join(fixture.root, 'hello.md'), 'hello');
  const service = fixture.register(
    new FileSyncService({
      enabled: true, sharingEnabled: true, shareLinksEnabled: true,
      directory: fixture.directory, transport: fixture.transport,
      configuredRoots: () => fixture.roots, openRoots: () => fixture.roots,
      session: () => ({ userId: 'owner', email: 'owner@example.invalid' }),
      native: async () => true, automatic: false, listenEvents: false,
      recordTelemetry: (event) => {
        events.push(telemetryEventSchema.parse(event));
      },
    }),
  );

  const app = express();
  app.use(express.json());
  mountFileSyncRoutes(app, service, {
    accountGeneration: () => 'gen-telemetry',
    recordTelemetry: (event) => {
      events.push(telemetryEventSchema.parse(event));
    },
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = async (pathname: string, body: unknown) => {
    const res = await fetch(origin + pathname, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as any };
  };

  // Passive status poll emits nothing.
  const statusRes = await post(`/api/file-sync/project?folder=${encodeURIComponent(fixture.root)}`, { action: 'status' });
  assert.equal(statusRes.status, 200);
  const scope = statusRes.json.scope as string;
  assert.equal(events.length, 0);

  // Preview + enable_create record operation results with file counts and bytes.
  const previewRes = await post(`/api/file-sync/project?folder=${encodeURIComponent(fixture.root)}`, { action: 'preview', scope });
  assert.equal(previewRes.status, 200);
  const enableRes = await post(`/api/file-sync/project?folder=${encodeURIComponent(fixture.root)}`, {
    action: 'enable', scope, previewId: previewRes.json.previewId, selection: { name: 'Notes' },
  });
  assert.equal(enableRes.status, 200);

  const opEvents = events.filter((e) => e.event === 'cloud_sync_operation_result');
  assert.deepEqual(opEvents.map((e) => ({ action: e.action, outcome: e.outcome, file_count: e.file_count, total_bytes: e.total_bytes })), [
    { action: 'preview', outcome: 'success', file_count: 1, total_bytes: 5 },
    { action: 'enable_create', outcome: 'success', file_count: undefined, total_bytes: undefined },
  ]);

  const tickSync = async () => {
    const coordinator = (service as unknown as { coordinator?: { wake(r?: string): void; tick(): Promise<void> } }).coordinator;
    assert.ok(coordinator);
    coordinator.wake(fixture.root);
    await coordinator.tick();
  };

  // Initial background sync emits one cloud_sync_transfer with uploaded counts; an idle re-sync emits nothing.
  await tickSync();
  const transfers1 = events.filter((e) => e.event === 'cloud_sync_transfer');
  assert.equal(transfers1.length, 1);
  assert.equal(transfers1[0]?.phase, 'initial');
  assert.equal(transfers1[0]?.outcome, 'synced');
  assert.equal(transfers1[0]?.uploaded_files, 1);
  assert.equal(transfers1[0]?.uploaded_bytes, 5);

  await tickSync();
  assert.equal(events.filter((e) => e.event === 'cloud_sync_transfer').length, 1, 'idle delta sync must not emit cloud_sync_transfer');

  // Entering offline emits one entered_degraded; repeating offline stays deduplicated; recovering emits recovered with duration.
  offline = true;
  await tickSync();
  await tickSync();
  assert.equal(events.filter((e) => e.event === 'cloud_sync_health_changed').length, 1);
  assert.equal(events.find((e) => e.event === 'cloud_sync_health_changed')?.transition, 'entered_degraded');
  assert.equal(events.find((e) => e.event === 'cloud_sync_health_changed')?.to_status, 'offline');

  offline = false;
  await tickSync();
  const healthEvents = events.filter((e) => e.event === 'cloud_sync_health_changed');
  assert.equal(healthEvents.length, 2);
  assert.equal(healthEvents[1]?.transition, 'recovered');
  assert.equal(healthEvents[1]?.from_status, 'offline');
  assert.equal(healthEvents[1]?.to_status, 'synced');
  assert.equal(typeof healthEvents[1]?.degraded_duration_ms, 'number');

  // Owner Share telemetry records review/enable/copy/stop while ignoring passive status.
  const shareTarget = { project: cloudId, accountGeneration: 'gen-telemetry' };
  const shareBefore = events.filter((e) => e.event === 'cloud_share_result').length;
  assert.equal((await post('/api/file-sync/share', { ...shareTarget, action: 'status' })).status, 200);
  assert.equal(events.filter((e) => e.event === 'cloud_share_result').length, shareBefore);
  const reviewRes = await post('/api/file-sync/share', { ...shareTarget, action: 'review' });
  assert.equal(reviewRes.status, 200);
  assert.equal((await post('/api/file-sync/share', { ...shareTarget, action: 'enable', reviewId: reviewRes.json.reviewId })).status, 200);
  assert.equal((await post('/api/file-sync/share', { ...shareTarget, action: 'copy', generation })).status, 200);
  assert.equal((await post('/api/file-sync/share', { ...shareTarget, action: 'stop', generation })).status, 200);

  const shareEvents = events.filter((e) => e.event === 'cloud_share_result');
  assert.deepEqual(shareEvents.map((e) => ({ action: e.action, outcome: e.outcome, scope_version: e.scope_version, included_count: e.included_count })), [
    { action: 'review', outcome: 'success', scope_version: 1, included_count: 1 },
    { action: 'enable', outcome: 'success', scope_version: undefined, included_count: undefined },
    { action: 'copy', outcome: 'success', scope_version: undefined, included_count: undefined },
    { action: 'stop', outcome: 'success', scope_version: undefined, included_count: undefined },
  ]);
});
