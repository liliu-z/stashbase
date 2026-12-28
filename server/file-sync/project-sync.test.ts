import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import express from 'express';
import { syncSummariesSchema, syncStatusSchema } from '../../shared/protocols/http/file-sync.ts';
import { mountFileSyncRoutes } from '../routes/file-sync.ts';
import { FileSyncService } from './service.ts';
import { LocalSyncStore, contentDigest } from './store.ts';
import { HostedSyncTransport } from './transport.ts';
import { readStableSnapshot } from './discovery.ts';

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
  await usageStarted;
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
  const root = path.join(temporary, 'Novel');
  fs.mkdirSync(root);
  const roots = [root];
  const transport = new HostedSyncTransport({
    origin: 'http://127.0.0.1:1', allowLoopback: true, subject: () => 'owner', epoch: () => 'fixture',
    token: async () => 'fixture', clientVersion: () => '1.0.0', fetch: handler,
  });
  const services: FileSyncService[] = [];
  const create = () => {
    const service = new FileSyncService({ enabled: true, directory, configuredRoots: () => roots,
      session: () => ({ userId: 'owner', email: 'owner@example.invalid' }), transport,
      automatic: false, listenEvents: false, native: async () => true });
    services.push(service);
    return service;
  };
  t.after(async () => {
    for (const service of services) await service.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  return { directory, root, roots, create, transport };
}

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
  await assert.rejects(service.enable(fixture.root, second.previewId, { name: 'Novel' }), { code: 'sync_quota_exceeded' });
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
  const fixture = serviceFixture(t, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/usage')) return Response.json(usageResponse(remote.length));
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
      return Response.json({ usedBytes: '1', limitBytes: '99', projectCount: 0, fileCount: 'unknown', futureField: true });
    if (init?.method === 'GET') return Response.json({ projects: [
      { ...cloudProject(), fileCount: 'unknown', createdAt: false, futureField: true },
      cloudProject(otherId),
    ] });
    return errorResponse;
  });
  const transport = fixture.transport;
  const signal = AbortSignal.timeout(10_000);
  assert.equal((await transport.usage('owner', signal)).fileCount, undefined);
  const list = await transport.listProjects('owner', signal);
  assert.equal(list.projects[0]?.createdAt, undefined);
  assert.equal(list.projects[1]?.createdAt, instant);
  errorResponse = Response.json({ code: 'sync_quota_exceeded', exceeded: ['files', 'future', 'bytes'] }, { status: 409 });
  await assert.rejects(transport.createProject('owner', 'Novel', signal, cloudId), { code: 'sync_quota_exceeded', exceeded: ['files', 'bytes'] });
  errorResponse = new Response('unavailable', { status: 429, headers: { 'Retry-After': '123' } });
  await assert.rejects(transport.createProject('owner', 'Novel', signal, cloudId), { code: 'rate_limited', retryAfterMs: 123_000 });
});
