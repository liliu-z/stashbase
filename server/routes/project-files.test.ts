import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { applyLineRange } from '../project-file-reader.ts';
import { createProjectOperations } from '../project-operations/index.ts';
import { registerAttributedAgentSession, unregisterAttributedAgentSession } from '../agent-session-registry.ts';
import { mount } from './project-files.ts';
import { registerProjectFolderAsync, removeRecentAsync } from '../folder.ts';
import { normalizeProjectSearchScope } from '../project-file-access.ts';
import { fileSymlink } from '../__tests__/filesystem-links.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createProjectMcpServer } from '../../mcp/project-server.ts';
import { withAgentProjectScope, confirmSensitiveProjectRead } from '../project-request-scope.ts';

test('sensitive project reads use exact, temporary approvals on the originating chat', { timeout: 5_000 }, async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-project-approval-'));
  const folder = path.join(scratch, 'project');
  const other = path.join(scratch, 'other');
  fs.mkdirSync(folder);
  fs.mkdirSync(other);
  t.after(() => fs.rmSync(scratch, { force: true, recursive: true }));
  await registerProjectFolderAsync(folder);
  await registerProjectFolderAsync(other);
  const normal = path.join(folder, 'notes.md');
  const secret = path.join(folder, '.env');
  const localSecret = path.join(folder, '.env.local');
  const outside = path.join(other, 'notes.md');
  const alias = path.join(folder, 'config.txt');
  fs.writeFileSync(normal, 'ordinary notes\n');
  fs.writeFileSync(secret, 'fixture credential\n');
  fs.writeFileSync(localSecret, 'second fixture credential\n');
  fs.writeFileSync(outside, 'other project\n');
  const hasAlias = fileSymlink(secret, alias, t);

  type Card = { id: string; t: string; name: string };
  const socket = new class extends EventEmitter {
    readyState = 1;
    OPEN = 1;
    send(data: string) { this.emit('outbound', JSON.parse(data)); }
    close() { this.emit('close'); }
  }();
  let turbo = false;
  const id = 'sensitive-read-test';
  registerAttributedAgentSession(id, {
    agentId: 'codex', windowId: 'approval-window', boundFolder: () => folder, turnInFlight: () => true,
  }, socket, () => turbo);
  t.after(() => unregisterAttributedAgentSession(id));
  const operations = createProjectOperations();
  const app = express();
  app.use(express.json());
  mount(app, operations);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}/api/project`;
  const headers = { 'x-stashbase-agent-session-id': id };
  const read = (source: string) => fetch(`${base}/file?path=${encodeURIComponent(source)}`, { headers });
  const reply = (card: Card, allow: boolean, scope?: 'session') => socket.emit('message', JSON.stringify({ t: 'permission-reply', id: card.id, allow, ...(scope ? { scope } : {}) }));
  const cardFor = () => once(socket, 'outbound').then(([card]) => card as Card);

  assert.match(await (await read(normal)).text(), /ordinary notes/);
  assert.equal((await read(outside)).status, 403);

  const deniedCard = cardFor();
  const deniedRead = read(secret);
  reply(await deniedCard, false);
  const denied = await deniedRead;
  assert.equal(denied.status, 403);
  assert.doesNotMatch(await denied.text(), /fixture credential/);

  const allowedCard = cardFor();
  const allowedRead = read(hasAlias ? alias : secret);
  const approval = await allowedCard;
  assert.equal(approval.name, 'Read');
  reply(approval, true);
  assert.match(await (await allowedRead).text(), /fixture credential/);
  const nextCard = cardFor();
  const nextRead = read(secret);
  reply(approval, true);
  reply(await nextCard, false);
  assert.equal((await nextRead).status, 403, 'an earlier approval does not authorize another read');

  const stoppedCard = cardFor();
  const stoppedRead = read(secret);
  const stopped = await stoppedCard;
  socket.emit('message', JSON.stringify({ t: 'interrupt' }));
  reply(stopped, true);
  assert.equal((await stoppedRead).status, 403, 'Stop retires a pending host approval');
  socket.send(JSON.stringify({ t: 'turn-end', isError: false }));
  socket.send(JSON.stringify({ t: 'turn-start' }));

  // Sensitive reads are allow-once in Auto mode, and Turbo skips the prompt.
  const onceCard = cardFor();
  const onceRead = read(secret);
  reply(await onceCard, true, 'session');
  assert.match(await (await onceRead).text(), /fixture credential/);
  const repeatCard = cardFor();
  const repeatRead = read(secret);
  reply(await repeatCard, false);
  assert.equal((await repeatRead).status, 403, 'sensitive reads are never remembered across requests in Auto mode');

  turbo = true;
  assert.match(await (await read(secret)).text(), /fixture credential/, 'Turbo skips sensitive read prompts');
  turbo = false;

  const [fromClient, fromServer] = InMemoryTransport.createLinkedPair();
  const mcpServer = createProjectMcpServer({ webBase: new URL(base).origin, agentSessionId: id });
  const client = new Client({ name: 'approval-test', version: '1' });
  t.after(async () => { await client.close(); await mcpServer.close(); });
  await mcpServer.connect(fromServer);
  await client.connect(fromClient);
  const abort = new AbortController();
  const callCard = cardFor();
  const pendingTool = client.callTool({ name: 'read_file', arguments: { path: localSecret } }, undefined, { signal: abort.signal });
  const cancelledApproval = await callCard;
  const withdrawal = cardFor();
  abort.abort();
  await assert.rejects(pendingTool);
  const terminal = await Promise.race([withdrawal, wait(300).then(() => undefined)]);
  assert.equal(terminal?.t, 'tool-result', 'MCP cancellation withdraws the host card');
  assert.equal(cancelledApproval.name, 'Read');
  reply(cancelledApproval, true);

  let release!: () => void;
  const beforePathCheck = new Promise<void>(resolve => { release = resolve; });
  const oldTurn = withAgentProjectScope(id, async () => {
    await beforePathCheck;
    await confirmSensitiveProjectRead(localSecret);
  });
  socket.send(JSON.stringify({ t: 'turn-end', isError: false }));
  socket.send(JSON.stringify({ t: 'turn-start' }));
  release();
  const stale = await Promise.race([
    oldTurn.then(() => undefined, (reason: { code?: string }) => reason.code),
    wait(300).then(() => undefined),
  ]);
  assert.equal(stale, 'READ_APPROVAL_REQUIRED', 'an operation captured by the previous turn cannot open a card in the new one');
});

test('project search validates and forwards file-type filters', async (t) => {
  registerAttributedAgentSession('panel-session', {
    agentId: 'claude', windowId: 'route-window', boundFolder: () => '/project', turnInFlight: () => true,});
  t.after(() => unregisterAttributedAgentSession('panel-session'));
  let normalizedFolder: unknown;
  let searchInput: Record<string, unknown> | undefined;
  const operations = createProjectOperations({
    normalizeSearchScope: async (folder, pathPrefix) => {
      normalizedFolder = folder;
      return { folderRoot: folder as string | undefined ?? '/project', pathPrefix: typeof pathPrefix === 'string' ? pathPrefix : undefined };
    },
    retrieval: { search: async (input) => {
      searchInput = input as unknown as Record<string, unknown>;
      return {
        files: [],
        hits: [],
        truncated: false,
      };
    } },
  });
  const app = express();
  app.use(express.json());
  mount(app, operations);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/api/project/search`;

  try {
    const filtered = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'paper', folder: '/project', types: ['pdf', 'docx'] }),
    });
    assert.equal(filtered.status, 200);
    assert.deepEqual(searchInput?.types, ['pdf', 'docx']);

    searchInput = undefined;
    const keyword = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'ExactMatch',
        folder: '/project',
        mode: 'keyword',
        path_prefix: '/project/notes',
        types: ['notes'],
        case_strict: true,
        whole_word: true,
        top_k: 3,
      }),
    });
    assert.equal(keyword.status, 200);
    // The request's close signal reaches retrieval so a dropped search stops.
    // Assigned by the retrieval stub during the request.
    const { signal, ...forwarded } = searchInput as unknown as Record<string, unknown>;
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(forwarded, {
      query: 'ExactMatch',
      topK: 3,
      folderRoot: '/project',
      pathPrefix: '/project/notes',
      types: ['notes'],
      caseStrict: true,
      wholeWord: true,
      includeFileMatches: true,
    });

    searchInput = undefined;
    const policySearch = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-stashbase-agent-session-id': 'panel-session',
      },
      body: JSON.stringify({ query: 'prepared evidence' }),
    });
    assert.equal(policySearch.status, 200);
    assert.equal(normalizedFolder, '/project');
    const explicitFolderSearch = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-stashbase-agent-session-id': 'panel-session' },
      body: JSON.stringify({ query: 'answer', folder: '/project' }),
    });
    assert.equal(explicitFolderSearch.status, 200);
    assert.equal(normalizedFolder, '/project');
    assert.equal((await policySearch.json() as { mode: string }).mode, 'keyword');

    for (const id of ['', '   ', 'retired']) {
      const invalidIdentity = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-stashbase-agent-session-id': id,
          'x-stashbase-window-id': 'route-window',
        },
        body: JSON.stringify({ query: 'paper' }),
      });
      assert.equal(invalidIdentity.status, 409, `explicit invalid session: ${JSON.stringify(id)}`);
    }
    const windowIdentity = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-stashbase-window-id': 'route-window' },
      body: JSON.stringify({ query: 'paper' }),
    });
    assert.equal(windowIdentity.status, 200);

    searchInput = undefined;
    const invalid = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'paper', types: ['spreadsheet'] }),
    });
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json() as { error: string }).error, /unknown search type/i);
    assert.equal(searchInput, undefined);

    const invalidMode = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'paper', mode: 'typo' }),
    });
    assert.equal(invalidMode.status, 400);
    assert.deepEqual(await invalidMode.json(), {
      error: 'unknown search mode; mode must be one of: keyword',
      code: 'INVALID_SEARCH_MODE',
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('read windows return only the requested lines and drop the version token', () => {
  const whole = {
    path: '/project/notes/long.md',
    format: 'md',
    content: 'one\ntwo\nthree\nfour\n',
    version: 'v1',
  };

  assert.deepEqual(applyLineRange(whole, undefined), whole);
  assert.deepEqual(applyLineRange(whole, { offset: 1 }), {
    path: whole.path,
    format: 'md',
    content: whole.content,
    partial: true,
    totalLines: 4,
  });

  assert.deepEqual(applyLineRange(whole, { offset: 2, limit: 2 }), {
    path: whole.path,
    format: 'md',
    content: 'two\nthree\n',
    partial: true,
    totalLines: 4,
    nextOffset: 4,
  });

  // A window that ends the file reports no next offset and keeps the source's
  // trailing-newline convention.
  assert.deepEqual(applyLineRange(whole, { offset: 4, limit: 10 }), {
    path: whole.path,
    format: 'md',
    content: 'four\n',
    partial: true,
    totalLines: 4,
  });
  assert.equal(
    applyLineRange({ ...whole, content: 'one\ntwo' }, { offset: 2, limit: 5 }).content,
    'two',
  );

  // Past the end is an empty window, not an error and not a whole-file read.
  assert.equal(applyLineRange(whole, { offset: 99, limit: 5 }).content, '');
});

test('read route forwards a line window and rejects a malformed one', async () => {
  let readArgs: unknown[] = [];
  const operations = createProjectOperations({
    read: (async (...args: unknown[]) => {
      readArgs = args;
      return { path: '/project/notes/long.md', format: 'md', content: 'two\n' };
    }) as never,
  });
  const app = express();
  app.use(express.json());
  mount(app, operations);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/api/project/file`;

  try {
    const windowed = await fetch(`${url}?path=%2Fproject%2Fnotes%2Flong.md&offset=2&limit=1`);
    assert.equal(windowed.status, 200);
    assert.deepEqual(readArgs[1], { offset: 2, limit: 1 });

    readArgs = [];
    const whole = await fetch(`${url}?path=%2Fproject%2Fnotes%2Flong.md`);
    assert.equal(whole.status, 200);
    assert.equal(readArgs[1], undefined);

    readArgs = [];
    const bad = await fetch(`${url}?path=%2Fproject%2Fnotes%2Flong.md&offset=0`);
    assert.equal(bad.status, 400);
    assert.match((await bad.json() as { error: string }).error, /offset must be a positive integer/);
    assert.deepEqual(readArgs, []);

    const empty = await fetch(`${url}?path=%2Fproject%2Fnotes%2Flong.md&limit=`);
    assert.equal(empty.status, 400);
    assert.match((await empty.json() as { error: string }).error, /limit must be a positive integer/);
    assert.deepEqual(readArgs, []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});


test('HTTP file access keeps attributed Chats in their bound project across awaits', async (t) => {
  const { assertProjectScope } = await import('../project-request-scope.ts');
  for (const [id, folder] of [['one', '/project/one'], ['two', '/project/two'], ['starting', null]] as const) {
    registerAttributedAgentSession(id, {
      agentId: 'claude', windowId: 'scope-window', boundFolder: () => folder, turnInFlight: () => true,});
    t.after(() => unregisterAttributedAgentSession(id));
  }
  const operations = createProjectOperations({
    read: async (rawPath) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assertProjectScope(String(rawPath).replace(/\/note\.md$/, ''));
      return { path: String(rawPath), format: 'md', content: 'scoped' };
    },
  });
  const app = express();
  mount(app, operations);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const read = (session: string, project: string) => fetch(
    `http://127.0.0.1:${address.port}/api/project/file?path=/project/${project}/note.md`,
    { headers: { 'x-stashbase-agent-session-id': session } },
  );
  const responses = await Promise.all([read('one', 'one'), read('two', 'two'), read('one', 'two'), read('starting', 'one'), read('retired', 'one')]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200, 403, 400, 409]);
});


test('nested project registration does not invalidate paths inside the bound parent project', async (t) => {
  const { assertProjectPath, assertProjectScope, withAgentProjectScope } = await import('../project-request-scope.ts');
  const { registerAttributedAgentSession, unregisterAttributedAgentSession } = await import('../agent-session-registry.ts');
  const id = 'nested-project-parent';
  registerAttributedAgentSession(id, {
    agentId: 'claude', windowId: 'nested-window', boundFolder: () => '/project/parent', turnInFlight: () => true,});
  t.after(() => unregisterAttributedAgentSession(id));
  await withAgentProjectScope(id, async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.doesNotThrow(() => assertProjectPath('/project/parent/child/note.md'));
    assert.doesNotThrow(() => assertProjectScope('/project/parent'));
    assert.throws(() => assertProjectScope('/project/parent/child'), /conversation project/);
    assert.throws(() => assertProjectPath('/project/parent-other/note.md'), /conversation project/);
  });
});


test('a search scope must exist, so a mistyped one is not reported as no matches', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-search-scope-'));
  fs.mkdirSync(path.join(root, 'chapters'));
  fs.writeFileSync(path.join(root, 'chapters', 'one.md'), 'needle');
  await registerProjectFolderAsync(root);
  t.after(async () => {
    await removeRecentAsync(root);
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const scope of ['chapters', 'chapters/', 'chapters/one.md']) {
    const { pathPrefix } = await normalizeProjectSearchScope(root, path.join(root, scope));
    assert.equal(path.relative(root, pathPrefix!).replaceAll('\\', '/'), scope.replace(/\/$/u, ''));
  }
  for (const scope of ['chaptres', 'chap', 'chapters/one.md/two']) {
    await assert.rejects(normalizeProjectSearchScope(root, path.join(root, scope)), {
      status: 404,
      message: /path_prefix does not exist/,
    });
  }
});

test('HTTP search is keyword only and answers retired semantic mode with a clear error', async (t) => {
  const { createRetrieval } = await import('../retrieval/index.ts');
  let grepCalls = 0;
  const operations = createProjectOperations({
    normalizeSearchScope: async (folder) => ({ folderRoot: folder as string }),
    retrieval: createRetrieval({
      grep: async () => { grepCalls += 1; return { files: [], truncated: false }; },
    }),
  });
  const app = express();
  app.use(express.json());
  mount(app, operations);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const request = (mode?: string) => fetch(`http://127.0.0.1:${address.port}/api/project/search`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'draft', folder: '/project', ...(mode ? { mode } : {}) }),
  });
  for (const mode of [undefined, 'keyword']) {
    const response = await request(mode);
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { mode: string }).mode, 'keyword');
  }
  assert.equal(grepCalls, 2);
  const retired = await request('semantic');
  assert.equal(retired.status, 400);
  const body = await retired.json() as { code: string; error: string };
  assert.equal(body.code, 'SEMANTIC_SEARCH_RETIRED');
  assert.match(body.error, /keyword/);
  const invalid = await request('invalid');
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json() as { code: string }).code, 'INVALID_SEARCH_MODE');
  assert.equal(grepCalls, 2);
});

test('create-project enforces active session validation and blocks cross-project nesting', async (t) => {
  const { createProjectFolder } = await import('../agent-projects.ts');
  const sessionId = 'create-project-scope-session';
  registerAttributedAgentSession(sessionId, {
    agentId: 'claude',
    windowId: 'w-a',
    boundFolder: () => '/tmp/proj-a',
    turnInFlight: () => true,
  });
  t.after(() => unregisterAttributedAgentSession(sessionId));

  const operations = createProjectOperations({
    createProject: (input) => createProjectFolder(input, {
      folderHome: () => '/tmp/folder-home',
      memberRoots: () => ['/tmp/proj-a', '/tmp/proj-b'],
      register: () => {},
      noteTreeChanged: () => {},
      syncFolder: async () => {},
      assertAvailable: () => {},
    }),
  });
  const app = express();
  app.use(express.json());
  mount(app, operations);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/api/project/create-project`;

  const retired = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-stashbase-agent-session-id': 'retired' },
    body: JSON.stringify({ name: 'NewProj' }),
  });
  assert.equal(retired.status, 409);

  const crossProject = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-stashbase-agent-session-id': sessionId },
    body: JSON.stringify({ name: 'Nested', location: '/tmp/proj-b' }),
  });
  assert.equal(crossProject.status, 403);
});

test('a keyword search stops when its client disconnects, without an error response', async (t) => {
  let started!: () => void;
  const searching = new Promise<void>((resolve) => { started = resolve; });
  let stopped!: (reason: unknown) => void;
  const stoppedWith = new Promise<unknown>((resolve) => { stopped = resolve; });
  const operations = createProjectOperations({
    normalizeSearchScope: async (folder) => ({ folderRoot: (folder as string | undefined) ?? '/project', pathPrefix: undefined }),
    retrieval: { search: async (input) => {
      const signal = (input as { signal?: AbortSignal }).signal;
      started();
      if (!signal) throw new Error('the route passed no close signal');
      // Like Node grep: keep scanning until the request's signal aborts.
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => { stopped(signal.reason); reject(signal.reason); }, { once: true });
      });
      throw new Error('unreachable');
    } },
  });
  const app = express();
  app.use(express.json());
  mount(app, operations);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const client = new AbortController();
  const request = fetch(`http://127.0.0.1:${address.port}/api/project/keyword-search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'needle', folder: '/project' }),
    signal: client.signal,
  });
  await searching;
  client.abort();
  await assert.rejects(request, { name: 'AbortError' });
  const reason = await Promise.race([stoppedWith, wait(2_000).then(() => 'still running')]);
  assert.equal((reason as Error).name, 'AbortError', 'the search saw the request close');
});

test('GET /api/project/file returns 400 NOT_REGULAR_FILE for a directory path instead of 500', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-project-dir-read-'));
  const folder = path.join(scratch, 'project');
  const subDir = path.join(folder, 'notes-dir');
  fs.mkdirSync(subDir, { recursive: true });
  t.after(async () => {
    await removeRecentAsync(folder).catch(() => {});
    fs.rmSync(scratch, { force: true, recursive: true });
  });
  await registerProjectFolderAsync(folder);

  const app = express();
  mount(app, createProjectOperations());
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const response = await fetch(
    `http://127.0.0.1:${address.port}/api/project/file?path=${encodeURIComponent(subDir)}`,
  );
  assert.equal(response.status, 400);
  const body = await response.json() as { code?: string; error?: string };
  assert.equal(body.code, 'NOT_REGULAR_FILE');
  assert.match(body.error ?? '', /not a file/i);
});
