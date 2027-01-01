import assert from 'node:assert/strict';
import test from 'node:test';
import { ProjectOperationError, createProjectOperations } from './index.ts';
import { createTelemetry } from '../telemetry.ts';
import { diagnosticScope } from '../diagnostic-context.ts';
import type { AppConfigFile } from '../app-config.ts';

const normalizeFolder = async (folder: unknown, pathPrefix: unknown) => {
  if (typeof folder !== 'string' || !folder) {
    throw new ProjectOperationError('folder required', 400, 'FOLDER_REQUIRED');
  }
  return {
    folderRoot: folder,
    ...(typeof pathPrefix === 'string' ? { pathPrefix } : {}),
  };
};

test('Project Operations keeps result identity at the visible source path in one Folder', async () => {
  const operations = createProjectOperations({
    normalizeSearchScope: normalizeFolder,
    retrieval: { search: async () => ({
      files: [],
      hits: [{ fileName: '/project/paper.pdf', folder: '/project', path: 'paper.pdf', chunkIndex: 0, content: 'derived evidence', heading: '', score: 0 }],
      truncated: false,
    }) },
  });
  assert.deepEqual(
    await operations.search({ query: 'paper', topK: 8, folder: '/project' }),
    { folder: '/project', hits: [{ fileName: '/project/paper.pdf', folder: '/project', path: 'paper.pdf', chunkIndex: 0, content: 'derived evidence', heading: '', score: 0 }] },
  );
});

test('Project Operations forwards Folder, path, type, and keyword options once', async () => {
  const inputs: Array<Record<string, unknown>> = [];
  const operations = createProjectOperations({
    normalizeSearchScope: normalizeFolder,
    retrieval: { search: async (input) => {
      inputs.push(input as unknown as Record<string, unknown>);
      return { files: [], hits: [], truncated: false };
    } },
  });
  await operations.search({
    query: 'ExactMatch', folder: '/project', pathPrefix: '/project/notes',
    types: ['notes'], caseStrict: true, wholeWord: true, topK: 3,
  });
  assert.deepEqual(inputs, [{
    query: 'ExactMatch', topK: 3, folderRoot: '/project',
    pathPrefix: '/project/notes', types: ['notes'], caseStrict: true, wholeWord: true,
    includeFileMatches: true,
  }]);
});

test('Project Operations surfaces a truncated result signal', async () => {
  const operations = createProjectOperations({
    normalizeSearchScope: normalizeFolder,
    retrieval: { search: async () => ({
      files: [],
      hits: [{ fileName: '/project/a.md', folder: '/project', path: 'a.md', chunkIndex: 0, content: 'match', heading: '', startLine: 3, score: 0 }],
      truncated: true,
    }) },
  });
  const result = await operations.search({ query: 'match', folder: '/project' });
  assert.equal(result.truncated, true);
});

test('external search never inherits an unrelated active chat project', async (t) => {
  const { registerAttributedAgentSession, unregisterAttributedAgentSession } = await import('../agent-session-registry.ts');
  registerAttributedAgentSession('unrelated-search-policy', {
    agentId: 'claude', windowId: 'unrelated-window', boundFolder: () => '/other-project', turnInFlight: () => true,});
  t.after(() => unregisterAttributedAgentSession('unrelated-search-policy'));
  const operations = createProjectOperations({
    normalizeSearchScope: normalizeFolder,
    retrieval: { search: async () => ({
      files: [], hits: [], truncated: false,
    }) },
  });
  const result = await operations.search({ query: 'answer', folder: '/project' });
  assert.equal(result.folder, '/project');
});

test('Project Operations validates mutation fields before an adapter can write', async () => {
  const operations = createProjectOperations();
  await assert.rejects(
    operations.write({ path: '/project/note.md', content: undefined }),
    (error: unknown) => error instanceof ProjectOperationError && error.status === 400,
  );
});

test('file outcomes retain the initiating identity and request while an account changes during I/O', async (t) => {
  let config: AppConfigFile = {};
  const events: Array<{ event: string; distinct_id: string; properties: Record<string, unknown> }> = [];
  const service = createTelemetry({
    available: true, distribution: 'source', projectToken: 'test', host: 'https://example.test', version: 'test', os: 'linux',
    read: () => structuredClone(config), write: (next) => { config = structuredClone(next); },
    fetch: async (_url, init) => {
      events.push(...JSON.parse(String(init?.body)).batch);
      return new Response(null, { status: 200 });
    },
  });
  t.after(() => service.close());
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const operations = createProjectOperations({
    scopedTelemetry: () => service.scoped(),
    fileOperationOrigin: () => ({ origin: 'agent', runtime: 'codex' }),
    write: async () => { await pending; return { path: '/private/project/draft.md', changed: true }; },
  });
  const scope = { request_id: '11111111-1111-4111-8111-111111111111', turn_id: '22222222-2222-4222-8222-222222222222' };
  const writing = diagnosticScope.run(scope, () => operations.write({ path: '/private/project/draft.md', content: 'private draft' }));
  const initiatingAnonymousId = config.telemetry?.anonymousId;
  assert.ok(initiatingAnonymousId);
  config.account = { session: {
    userId: 'later-account', email: 'later@example.test', accessToken: 'private-access', sessionToken: 'private-session', expiresAt: 9999999999,
  } };
  service.identityChanged();
  finish();
  await writing;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const outcomes = events.filter((event) => event.event === 'project_file_operation');
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].distinct_id, initiatingAnonymousId);
  assert.equal(outcomes[0].properties.operation, 'write');
  assert.equal(outcomes[0].properties.request_id, scope.request_id);
  assert.equal(outcomes[0].properties.turn_id, scope.turn_id);
  assert.equal(outcomes[0].properties.changed, true);
  assert.equal(outcomes[0].properties.origin, 'agent');
  assert.equal(outcomes[0].properties.runtime, 'codex');
  assert.doesNotMatch(JSON.stringify(outcomes), /private|draft\.md|later-account|later@example/);
  assert.equal(events.some((event) => event.event === 'app_active' || event.event === 'document_engaged'), false);
  service.update({ enabled: false });
  await operations.write({ path: '/private/project/draft.md', content: 'still saved' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(events.filter((event) => event.event === 'project_file_operation').length, 1);
});

test('project file operations preserve their operation names through outbound delivery', async (t) => {
  let config: AppConfigFile = {};
  const events: Array<{ event: string; properties: Record<string, unknown> }> = [];
  const service = createTelemetry({
    available: true, distribution: 'source', projectToken: 'test', host: 'https://example.test', version: 'test', os: 'linux',
    read: () => structuredClone(config), write: (next) => { config = structuredClone(next); },
    fetch: async (_url, init) => {
      events.push(...JSON.parse(String(init?.body)).batch);
      return new Response(null, { status: 200 });
    },
  });
  t.after(() => service.close());
  const operations = createProjectOperations({
    scopedTelemetry: () => service.scoped(),
    fileOperationOrigin: () => ({ origin: 'mcp' }),
    normalizeSearchScope: normalizeFolder,
    retrieval: {
      search: async ({ signal }) => {
        if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        return { files: [], hits: [], truncated: false };
      },
    },
    listDirectory: async () => ({ path: '/project', entries: [] }),
    read: async () => ({ path: '/project/a.md', format: 'md', content: 'body' }),
    write: async () => ({ path: '/project/a.md', version: 'v1', changed: true }),
    edit: async () => ({ path: '/project/a.md', version: 'v2', changed: true, replacements: 1 }),
    move: async () => ({ path: '/project/b.md', oldPath: '/project/a.md', linksUpdated: 0 }),
    delete: async () => ({ path: '/project/b.md', alreadyGone: false }),
  });
  await operations.listDirectory('/project');
  await operations.search({ query: 'hello', folder: '/project' });
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(operations.search({ query: 'hello', folder: '/project' }, cancelled.signal), { name: 'AbortError' });
  await operations.read('/project/a.md');
  await operations.write({ path: '/project/a.md', content: 'body' });
  await operations.edit({ path: '/project/a.md', oldText: 'body', newText: 'next' });
  await operations.move({ path: '/project/a.md', newPath: '/project/b.md', cascade: true });
  await operations.delete('/project/b.md');
  await service.flush();
  assert.deepEqual(
    events.filter((event) => event.event === 'project_file_operation').map((event) => [event.properties.operation, event.properties.outcome]),
    [
      ['list', 'success'],
      ['search', 'success'],
      ['read', 'success'],
      ['write', 'success'],
      ['edit', 'success'],
      ['move', 'success'],
      ['delete', 'success'],
    ],
  );
});

test('Project Operations defaults search to the attributed Folder', async (t) => {
  const { registerAttributedAgentSession, unregisterAttributedAgentSession } = await import('../agent-session-registry.ts');
  let bound: string | null = '/project/one';
  const sessionId = 'search-folder';
  registerAttributedAgentSession(sessionId, {
    agentId: 'claude', windowId: 'scope-window', boundFolder: () => bound, turnInFlight: () => true,});
  t.after(() => unregisterAttributedAgentSession(sessionId));
  const reached: string[] = [];
  const operations = createProjectOperations({
    normalizeSearchScope: normalizeFolder,
    retrieval: { search: async (input) => {
      reached.push(input.folderRoot);
      return { files: [], hits: [], truncated: false };
    } },
  });
  assert.equal((await operations.search({ query: 'answer', agentSessionId: sessionId })).folder, '/project/one');
  bound = '/project/two';
  assert.equal((await operations.search({ query: 'answer', agentSessionId: sessionId })).folder, '/project/two');
  bound = null;
  await assert.rejects(
    operations.search({ query: 'answer', agentSessionId: sessionId }),
    (error: unknown) => error instanceof ProjectOperationError && error.code === 'FOLDER_REQUIRED',
  );
  await assert.rejects(
    operations.search({ query: 'answer', agentSessionId: sessionId, folder: '/project/one' }),
    (error: unknown) => error instanceof ProjectOperationError && error.code === 'FOLDER_REQUIRED',
  );
  bound = '/project/two';
  await assert.rejects(
    operations.search({ query: 'answer', agentSessionId: sessionId, folder: '/project/one' }),
    (error: unknown) => error instanceof ProjectOperationError && error.code === 'PROJECT_SCOPE_MISMATCH',
  );
  assert.deepEqual(reached, ['/project/one', '/project/two']);
});

test('Project Operations rejects stale or ambiguous attribution when no Folder was supplied', async (t) => {
  const { registerAttributedAgentSession, unregisterAttributedAgentSession } = await import('../agent-session-registry.ts');
  const operations = createProjectOperations({ normalizeSearchScope: normalizeFolder });
  await assert.rejects(operations.search({ query: 'answer', agentSessionId: 'retired-session' }), /session is no longer available/);
  for (const id of ['scope-first', 'scope-second']) {
    registerAttributedAgentSession(id, {
      agentId: 'claude', windowId: 'shared-window', boundFolder: () => `/project/${id}`, turnInFlight: () => true,});
    t.after(() => unregisterAttributedAgentSession(id));
  }
  await assert.rejects(operations.search({ query: 'answer', windowId: 'shared-window' }), /ambiguous/);
});


test('directory listing requires a path instead of exposing a virtual global root', async () => {
  const operations = createProjectOperations();
  await assert.rejects(operations.listDirectory(), /path required/);
  await assert.rejects(operations.listDirectory(''), /path required/);
});

test('Project Operations maps ENAMETOOLONG to 400 PATH_TOO_LONG without leaking raw host paths', async () => {
  const longPath = `/Users/example/secret/${'长'.repeat(256)}.md`;
  const fsError = Object.assign(
    new Error(`ENAMETOOLONG: name too long, open '${longPath}'`),
    { code: 'ENAMETOOLONG' },
  );
  const operations = createProjectOperations({
    write: async () => { throw fsError; },
  });
  await assert.rejects(
    operations.write({ path: longPath, content: 'hello' }),
    (error: unknown) =>
      error instanceof ProjectOperationError &&
      error.status === 400 &&
      error.code === 'PATH_TOO_LONG' &&
      error.message === 'file path is too long for this filesystem' &&
      !error.message.includes('/Users/example/secret'),
  );
});

test('Project Operations exposes skippedUnsupportedCount when search skips unsupported files', async () => {
  const operations = createProjectOperations({
    normalizeSearchScope: normalizeFolder,
    retrieval: {
      search: async () => ({
        files: [],
        hits: [],
        truncated: false,
        diagnostics: {
          scannedFiles: 0,
          skippedUnpreparedTotal: 0,
          skippedByReason: {},
          sampleSkippedPaths: [],
          skippedOther: { too_large: 0, decode_error: 0, empty_file: 0, unsupported_files: 4 },
        },
      }),
    },
  });
  const result = await operations.search({ query: 'needle', folder: '/project' });
  assert.equal(result.skippedUnsupportedCount, 4);
});
