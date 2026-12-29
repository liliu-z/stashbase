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

test('Share owner decisions are opt-in, pin reviewed originals and persist uncertain cancellation across restart', async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-share-'));
  const directory = path.join(temporary, 'data');
  const project = '10000000-0000-4000-8000-000000000001';
  const syncEpoch = '10000000-0000-4000-8000-000000000002';
  const at = '2026-12-22T12:00:00.000Z';
  const bytes = Buffer.from('Committed cloud original');
  const opaqueLink = 'https://stashbase.ai/share/#fixture.signature';
  let generation = '0', grant = 'private', scopeVersion = 1, headSeq = '1';
  let pendingEnable = false, missingRoute = false, offline = false, requests = 0;
  let releaseCopy: () => void = () => {};
  let enteredCopy: () => void = () => {};
  const copyEntered = new Promise<void>((resolve) => { enteredCopy = resolve; });
  let holdCopy = false, holdStatus = false;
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
        if (holdStatus) await new Promise<void>((resolve) => { releaseStatus = resolve; enteredStatus(); });
        return Response.json({ generation, grant, scopeVersion: grant === 'active' ? scopeVersion : null,
          availability: 'available', actions: { enable: grant === 'private', replace: grant === 'active', copy: grant === 'active', stop: true },
          usage: { used: '1', reserved: '2', limit: '100', resetAt: at }, changedAt: at, additive: 'tolerated' });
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
  const make = (sharingEnabled: boolean) => new FileSyncService({ enabled: true, sharingEnabled, directory,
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
  missingRoute = true;
  assert.equal((await state()).available, false);
  missingRoute = false;
  assert.equal((await state()).status?.grant, 'private');
  const first = await review();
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
  assert.equal(fs.readFileSync(path.join(journal, journalName), 'utf8'), 'null');
  offline = true;
  assert.equal((await state()).status?.grant, 'active');
  assert.equal((await state()).stale, true);
  offline = false;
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
  const root = path.join(temporary, 'local-project');
  fs.mkdirSync(root);
  roots = [root];
  const store = new LocalSyncStore(directory);
  store.reserve({ root, account: owner, project, device: 'fixture' });
  store.close();
  service = make(true);
  const scope = service.scope(root);
  assert.ok(scope);
  holdStatus = true;
  const staleSelection = service.share({ ...selection, root, scope }, { action: 'status' });
  await statusEntered;
  roots = [];
  releaseStatus();
  await assert.rejects(staleSelection, /scope-changed/);
});

test('Connect and Resume report bounded potential Share exposure from existing inventory', async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-share-candidates-'));
  const root = path.join(temporary, 'project');
  const directory = path.join(temporary, 'data');
  const project = '10000000-0000-4000-8000-000000000003';
  const epoch = '10000000-0000-4000-8000-000000000004';
  const at = '2026-12-22T12:00:00.000Z';
  const ordinary = Array.from({ length: 10 }, (_, index) => `note-${index}.md`);
  const excluded = ['AGENTS.md', 'guides/Claude.local.md', 'SKILL.md/file.txt', 'draft (conflict 2026-12-22 Writer 2).md',
    'Recovered Sync file 0123456789abcdef0123456789abcdef.txt', 'notes (restored 01234567).markdown',
    'notes (mobile conflict 1234).md', 'notes.pdf', 'large.txt'];
  const files = [...ordinary, 'nested/notes.md', 'frozen.txt', ...excluded];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), file === 'large.txt' ? Buffer.alloc(1_000_001) : 'fixture');
  }
  fs.writeFileSync(path.join(root, '.env'), 'synthetic credential');
  let owner = 'writer';
  let roots = [root];
  const transport = new HostedSyncTransport({ origin: 'http://127.0.0.1:1', allowLoopback: true,
    subject: () => owner, epoch: () => 'fixture', token: async () => 'fixture', clientVersion: () => '1.0.0',
    fetch: async (input) => {
      const url = new URL(String(input));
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
  assert.equal(preview.shareCandidates?.count, 12);
  assert.equal(preview.shareCandidates?.paths.length, 8);
  assert.ok(preview.shareCandidates?.paths.every((file) => [...ordinary, 'nested/notes.md', 'frozen.txt'].includes(file)));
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
  roots = [root, path.join(root, 'nested')];
  service = make();
  const status = syncStatusSchema.parse(service.status(root));
  assert.equal(status.binding?.shareCandidates?.count, 10);
  assert.equal(status.binding?.shareCandidates?.paths.length, 8);
  assert.ok(status.binding?.shareCandidates?.paths.includes('frozen.txt'));
  assert.ok(status.binding?.shareCandidates?.paths.every((file) => [...ordinary.slice(1), 'frozen.txt'].includes(file)));
  assert.equal(JSON.stringify(service.summaries()).includes('shareCandidates'), false);
  owner = 'other';
  const foreign = syncStatusSchema.parse(service.status(root));
  assert.equal(foreign.binding?.foreign, true);
  assert.equal(foreign.binding?.shareCandidates, undefined);
});
