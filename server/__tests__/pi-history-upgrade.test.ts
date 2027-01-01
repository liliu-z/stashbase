import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { AgentServerEvent } from '../../shared/agent-protocol.ts';
import { agentSessionListResponseSchema, agentSessionReplaySchema } from '../../shared/protocols/http/agent-sessions.ts';
import type { AgentRuntimeSocket } from '../agent-socket-continuity.ts';
import { registerProjectFolderAsync } from '../folder.ts';
import { HostedAgentBroker } from '../hosted-agent-broker.ts';
import { appDataRoot } from '../local-data.ts';
import { PiPanelSession } from '../pi-agent.ts';
import { openPiConversation, piHistoryActions, piHistoryRoot, piSessionPath } from '../pi-history.ts';
import { importOpenCodeHistory } from '../pi-import-history.ts';
import { attachRoot } from '../transient-attachments.ts';
import { attachmentPdf } from './attachment-fixtures.ts';

const legacyBinary = process.env.STASHBASE_TEST_OPENCODE_BINARY;

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      resolve(address.port);
    });
  });
}

async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

function stream(delta: Record<string, unknown>, finish: string): string {
  const envelope = { id: 'fixture-reply', model: 'stashbase-agent-default', object: 'chat.completion.chunk', created: 1 };
  return [
    { ...envelope, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] },
    { ...envelope, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n';
}

async function stop(process: ChildProcess): Promise<void> {
  if (process.exitCode !== null || process.signalCode !== null) return;
  const exited = new Promise<void>(resolve => process.once('exit', () => resolve()));
  process.kill('SIGTERM');
  await Promise.race([exited, delay(5000, undefined, { ref: false })]);
  if (process.exitCode === null && process.signalCode === null) { process.kill('SIGKILL'); await exited; }
}

function digest(file: string): string { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

function typedHistory() {
  const history = piHistoryActions();
  const replay = history.replay;
  assert.ok(replay);
  return { ...history,
    list: async (folder: string) => agentSessionListResponseSchema.parse(await history.list(folder)),
    messages: async (id: string, folder: string) => agentSessionReplaySchema.parse(await replay(id, folder)).messages,
  };
}

class Panel extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  events: AgentServerEvent[] = [];
  send(raw: string) { this.events.push(JSON.parse(raw) as AgentServerEvent); }
  close() { this.readyState = 0; this.emit('close'); }
  async wait<T extends AgentServerEvent['t']>(type: T): Promise<Extract<AgentServerEvent, { t: T }>> {
    for (let attempt = 0; attempt < 160; attempt++) {
      const event = this.events.find(event => event.t === type);
      if (event) return event as Extract<AgentServerEvent, { t: T }>;
      if (this.events.some(event => event.t === 'error')) break;
      await delay(50);
    }
    throw new Error(`Waiting for ${type}: ${JSON.stringify(this.events)}`);
  }
}

test('upgrade imports an actual OpenCode 1.18.19 private store', { skip: !legacyBinary, timeout: 120_000 }, async (t) => {
  assert.equal(process.env.STASHBASE_ISOLATED_AGENTS, '1');
  assert.ok(legacyBinary && path.isAbsolute(legacyBinary));
  const fixture = fs.mkdtempSync(path.join(process.env.HOME!, 'legacy-native-'));
  const previousRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  process.env.STASHBASE_LOCAL_DATA_ROOT = fixture;
  let legacy: ChildProcess | undefined;
  let gateway: http.Server | undefined;
  let piBroker: HostedAgentBroker | undefined;
  let panel: Panel | undefined;
  t.after(async () => {
    if (legacy) await stop(legacy);
    if (gateway) await close(gateway);
    panel?.close();
    if (piBroker) await piBroker.close();
    if (previousRoot === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousRoot;
    fs.rmSync(fixture, { recursive: true, force: true });
  });
  const oldRoot = path.join(appDataRoot(), 'opencode');
  const configDir = path.join(oldRoot, 'config', 'opencode');
  fs.mkdirSync(path.join(configDir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'package.json'), '{}\n');
  fs.writeFileSync(path.join(configDir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3,
    packages: { '': { dependencies: { '@opencode-ai/plugin': '1.18.19' } } } }));
  for (const directory of ['home', 'data', 'cache', 'tmp']) fs.mkdirSync(path.join(oldRoot, directory));
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(SYSTEMROOT|WINDIR|PATHEXT|COMSPEC)$/i.test(name))),
    PATH: process.env.PATH,
    HOME: path.join(oldRoot, 'home'), USERPROFILE: path.join(oldRoot, 'home'),
    APPDATA: path.join(oldRoot, 'config'), LOCALAPPDATA: path.join(oldRoot, 'data'),
    XDG_DATA_HOME: path.join(oldRoot, 'data'), XDG_CONFIG_HOME: path.join(oldRoot, 'config'),
    XDG_CACHE_HOME: path.join(oldRoot, 'cache'), XDG_STATE_HOME: path.join(oldRoot, 'state'),
    TMPDIR: path.join(oldRoot, 'tmp'), TEMP: path.join(oldRoot, 'tmp'), TMP: path.join(oldRoot, 'tmp'),
    OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
    OPENCODE_DISABLE_LSP_DOWNLOAD: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DISABLE_PROJECT_CONFIG: 'true', npm_config_offline: 'true',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
  };
  assert.equal(execFileSync(legacyBinary, ['--version'], { cwd: fixture, env, encoding: 'utf8' }).trim(), '1.18.19');
  const folder = path.join(fixture, 'project');
  const otherFolder = path.join(fixture, 'other-project');
  fs.mkdirSync(folder);
  fs.mkdirSync(otherFolder);
  const draft = path.join(folder, 'draft.md');
  const toolImage = fs.readFileSync('build/icons/32x32.png');
  const toolImageFile = path.join(folder, 'tool-image.png');
  const toolPdf = Buffer.concat([attachmentPdf(), Buffer.from('% TOOL PDF FIXTURE\n')]);
  const toolPdfFile = path.join(folder, 'tool-report.pdf');
  const oldText = '# Original draft\n';
  const newText = '# Revised by the legacy agent\n';
  fs.writeFileSync(draft, oldText);
  fs.writeFileSync(toolImageFile, toolImage);
  fs.writeFileSync(toolPdfFile, toolPdf);
  for (const args of [['init', '--quiet'], ['add', 'draft.md', 'tool-image.png', 'tool-report.pdf'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Fixture']]) {
    execFileSync('git', args, { cwd: folder, env });
  }

  const requests: Record<string, unknown>[] = [];
  let nextWrite = true;
  const nextReads = [toolImageFile, toolPdfFile];
  gateway = http.createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const data = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    requests.push(data);
    const messages = JSON.stringify(data.messages);
    reply.writeHead(200, { 'content-type': 'text/event-stream' });
    if (nextWrite && messages.includes('Revise the legacy draft')) {
      nextWrite = false;
      reply.end(stream({ tool_calls: [{ index: 0, id: 'call_fixture_write', type: 'function',
        function: { name: 'write', arguments: JSON.stringify({ filePath: draft, content: newText }) } }] }, 'tool_calls'));
    } else if (nextReads.length && messages.includes('call_fixture_write')) {
      const filename = nextReads.shift();
      reply.end(stream({ tool_calls: [{ index: 0, id: `call_fixture_read_${nextReads.length}`, type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ filePath: filename }) } }] }, 'tool_calls'));
    } else reply.end(stream({ content: 'A reply from OpenCode 1.18.19.' }, 'stop'));
  });
  const gatewayPort = await listen(gateway);
  const reserve = http.createServer();
  const port = await listen(reserve);
  await close(reserve);
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ autoupdate: false, share: 'disabled', snapshot: true, enabled_providers: ['stashbase'],
    model: 'stashbase/stashbase-agent-default', small_model: 'stashbase/stashbase-agent-default',
    provider: { stashbase: { name: 'StashBase', npm: '@ai-sdk/openai-compatible',
      options: { apiKey: 'private-fixture', baseURL: `http://127.0.0.1:${gatewayPort}/v1`, timeout: false },
      models: { 'stashbase-agent-default': { name: 'Fixture', attachment: true, tool_call: true, reasoning: true,
        modalities: { input: ['text', 'image', 'pdf'], output: ['text'] }, limit: { context: 128000, output: 8000 } } } } },
    agent: { 'stashbase-folder': { description: 'Private migration fixture', mode: 'primary', prompt: 'Edit the fixture.' } },
    permission: { '*': 'deny', read: 'allow', edit: 'allow' } });
  const child = spawn(legacyBinary, ['serve', '--hostname=127.0.0.1', `--port=${port}`, '--pure', '--log-level=WARN'],
    { cwd: folder, env, stdio: ['ignore', 'pipe', 'pipe'] });
  legacy = child;
  let output = '';
  child.stdout.on('data', data => { output += String(data); });
  child.stderr.on('data', data => { output += String(data); });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; ; attempt++) {
    if (await fetch(`${base}/global/health`, { signal: AbortSignal.timeout(500) }).then(res => res.ok, () => false)) break;
    assert.ok(attempt < 100 && child.exitCode === null, `Legacy runtime did not start: ${output}`);
    await delay(100);
  }
  async function call<T>(directory: string, route: string, body?: unknown): Promise<T> {
    const reply = await fetch(`${base}${route}?directory=${encodeURIComponent(directory)}`, {
      ...(body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(45_000),
    });
    const result = await reply.text();
    assert.ok(reply.ok, `${route}: ${reply.status} ${result}\n${output}`);
    return JSON.parse(result) as T;
  }
  const chat = await call<{ id: string }>(folder, '/session', { title: 'Legacy writing chat' });
  const other = await call<{ id: string }>(otherFolder, '/session', { title: 'Other project chat' });
  const image = fs.readFileSync('build/icons/16x16.png');
  const pdf = attachmentPdf();
  const pngReference = path.join(attachRoot(), path.basename(fixture), 'diagram.png');
  const pdfReference = path.join(fixture, 'report.pdf');
  const filePart = (filename: string, mime: string, bytes: Buffer, reference: string) => ({
    type: 'file', filename, mime, url: `data:${mime};base64,${bytes.toString('base64')}`,
    source: { type: 'file', path: reference, text: { value: filename, start: 0, end: filename.length } },
  });
  const model = { providerID: 'stashbase', modelID: 'stashbase-agent-default' };
  await call(folder, `/session/${chat.id}/message`, { model, agent: 'stashbase-folder', parts: [
    { type: 'text', text: `Revise the legacy draft\n\nAttached files:\n- ${pdfReference}` },
    filePart('diagram.png', 'image/png', image, pngReference), filePart('report.pdf', 'application/pdf', pdf, pdfReference),
    { type: 'file', mime: 'text/plain', filename: 'legacy.txt', url: `data:text/plain;base64,${Buffer.from('LEGACY_ATTACHMENT_TEXT').toString('base64')}` },
  ] });
  await call(otherFolder, `/session/${other.id}/message`, { model, agent: 'stashbase-folder', parts: [
    { type: 'text', text: 'OTHER_PROJECT_SENTINEL' },
  ] });
  assert.equal(fs.readFileSync(draft, 'utf8'), newText);
  assert.ok(requests.some(request => JSON.stringify(request).includes('data:image/png;base64,')));
  assert.ok(requests.some(request => JSON.stringify(request).includes('LEGACY_ATTACHMENT_TEXT')));
  const originalMessages = await call<unknown[]>(folder, `/session/${chat.id}/message`);
  assert.match(JSON.stringify(originalMessages), /call_fixture_write/);
  assert.match(JSON.stringify(originalMessages), /A reply from OpenCode 1.18.19/);
  assert.match(JSON.stringify(originalMessages), /"patch":"Index: draft\.md/);
  assert.ok(requests.some(request => JSON.stringify(request).includes(`data:image/png;base64,${toolImage.toString('base64')}`)), 'legacy native read returns original image bytes');
  assert.ok(requests.some(request => JSON.stringify(request).includes(`data:application/pdf;base64,${toolPdf.toString('base64')}`)), 'legacy native read returns original PDF bytes');
  assert.match(JSON.stringify(originalMessages), /"attachments":\[/, 'native tool result persists media in the tool state');
  await stop(child);

  const source = path.join(oldRoot, 'data', 'opencode', 'opencode.db');
  const oldHash = digest(source);
  const history = typedHistory();
  const [first, parallel] = await Promise.all([history.list(folder), history.list(folder)]);
  assert.deepEqual(first, parallel);
  assert.equal(first[0].id, chat.id);
  assert.equal(first[0].title, 'Legacy writing chat');
  assert.equal(first.length, 1);
  assert.deepEqual((await history.list(otherFolder)).map(info => info.id), [other.id]);
  await assert.rejects(history.messages(chat.id, otherFolder), /does not belong/);
  const replay = await history.messages(chat.id, folder);
  assert.match(JSON.stringify(replay), /Revise the legacy draft/);
  assert.match(JSON.stringify(replay), /A reply from OpenCode 1.18.19/);
  assert.doesNotMatch(JSON.stringify(replay), /OTHER_PROJECT_SENTINEL/);
  assert.equal(replay.find(block => block.kind === 'tool' && block.name === 'Write')?.id, 'call_fixture_write');
  const diff = replay.find(block => block.kind === 'tool' && block.name === 'File change');
  assert.ok(diff && diff.kind === 'tool');
  assert.match(JSON.stringify(diff.input), /-# Original draft/);
  assert.match(JSON.stringify(diff.input), /\+# Revised by the legacy agent/);
  const user = replay.find(block => block.kind === 'user');
  assert.ok(user?.kind === 'user');
  assert.equal(user.text, 'Revise the legacy draft');
  assert.ok(user.attachments?.some(card => card.path === pngReference));
  assert.ok(user.attachments?.some(card => card.path === pdfReference));

  await registerProjectFolderAsync(folder);
  const piRequests: string[] = [];
  const broker = new HostedAgentBroker({ accessToken: async () => 'private-fixture',
    upstreamUrl: 'https://fixture.invalid/chat', clientVersion: () => 'test', fetch: async (_input, init) => {
      piRequests.push(String(init?.body));
      return new Response(stream({ content: 'New reply from Pi.' }, 'stop'), { headers: { 'content-type': 'text/event-stream' } });
    } });
  piBroker = broker;
  panel = new Panel();
  new PiPanelSession(panel as unknown as AgentRuntimeSocket, { folder, windowId: 'history-upgrade', resume: chat.id }, {
    start: broker.start.bind(broker), channel: broker.runtime.bind(broker), begin: broker.beginTurn.bind(broker),
    end: broker.endTurn.bind(broker), diagnostic: broker.diagnostic.bind(broker),
    release: broker.releaseChannel.bind(broker), profiles: async () => [{ id: 'stashbase-agent-default', displayName: 'Fixture',
      version: 1, isDefault: true, contextTokenLimit: 128000, outputTokenLimit: 8000 }],
  });
  await panel.wait('ready');
  assert.equal((await panel.wait('session-id')).id, chat.id);
  panel.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'New turn after upgrade' })));
  assert.equal((await panel.wait('turn-end')).isError, false);
  assert.equal(piRequests.length, 1, 'the migration must not re-execute a recorded tool');
  const wire = piRequests[0];
  assert.match(wire, /call_fixture_write/);
  assert.match(wire, /LEGACY_ATTACHMENT_TEXT/);
  assert.ok(wire.includes(`data:image/png;base64,${image.toString('base64')}`));
  assert.ok(wire.includes(`data:application/pdf;base64,${pdf.toString('base64')}`));
  assert.ok(wire.includes(`data:image/png;base64,${toolImage.toString('base64')}`));
  assert.ok(wire.includes(`data:application/pdf;base64,${toolPdf.toString('base64')}`));
  assert.doesNotMatch(wire, /OTHER_PROJECT_SENTINEL/);
  assert.doesNotMatch(wire, /StashBase attachment reference/);
  const resumed = await history.messages(chat.id, folder);
  assert.deepEqual(resumed.slice(0, replay.length), replay);
  assert.match(JSON.stringify(resumed.slice(replay.length)), /New turn after upgrade/);
  assert.match(JSON.stringify(resumed.at(-1)), /New reply from Pi/);
  await history.rename(chat.id, 'Renamed after upgrade', folder);
  const importedFile = path.join(piSessionPath(chat.id), 'session.jsonl');
  const importedHash = digest(importedFile);
  // Recreate the on-disk state of an interrupted import, after one chat was
  // published and before the second chat and completion marker were written.
  fs.rmSync(piSessionPath(other.id), { recursive: true });
  fs.rmSync(path.join(piHistoryRoot(), '.opencode-import-complete'));
  await importOpenCodeHistory();
  assert.equal(digest(importedFile), importedHash);
  assert.equal((await history.list(folder))[0].title, 'Renamed after upgrade');
  assert.deepEqual((await history.list(otherFolder)).map(info => info.id), [other.id]);
  assert.equal(digest(source), oldHash);
  assert.equal(fs.readFileSync(draft, 'utf8'), newText);
  await history.remove(chat.id, folder);
  assert.deepEqual(await history.list(folder), []);
  assert.deepEqual((await history.list(otherFolder)).map(info => info.id), [other.id]);
  assert.equal(digest(source), oldHash);
});

test('upgrade retains synthetic model context, native patch records and terminal tool states', async (t) => {
  assert.equal(process.env.STASHBASE_ISOLATED_AGENTS, '1');
  const fixture = fs.mkdtempSync(path.join(process.env.HOME!, 'legacy-records-'));
  const previousRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  process.env.STASHBASE_LOCAL_DATA_ROOT = fixture;
  t.after(() => {
    if (previousRoot === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousRoot;
    fs.rmSync(fixture, { recursive: true, force: true });
  });
  const folder = path.join(fixture, 'project');
  fs.mkdirSync(folder);
  const source = path.join(fixture, 'opencode', 'data', 'opencode', 'opencode.db');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  const store = new DatabaseSync(source);
  const id = 'ses_fixture_native_records';
  const unadmitted = path.join(fixture, 'unadmitted.txt');
  fs.writeFileSync(unadmitted, 'MUST_NOT_READ_LEGACY_FILE_REFERENCE');
  const storedToolImage = fs.readFileSync('build/icons/16x16.png').toString('base64');
  try {
    store.exec(`CREATE TABLE session (id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, summary_diffs TEXT);
      CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, data TEXT);`);
    store.prepare('INSERT INTO session VALUES (?, ?, ?, 1, 3, NULL)').run(id, folder, 'Record fixture');
    const message = store.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
    const part = store.prepare('INSERT INTO part VALUES (?, ?, ?, ?)');
    const patch = 'Index: draft.md\n--- draft.md\n+++ draft.md\n@@ -1,1 +1,1 @@\n-Before\n+After\n';
    message.run('msg_1', id, 1, JSON.stringify({ role: 'user', summary: { diffs: [
      { file: 'draft.md', patch, status: 'modified', additions: 1, deletions: 1 },
    ] } }));
    part.run('part_1', 'msg_1', id, JSON.stringify({ type: 'text', text: 'Revise this draft.' }));
    part.run('part_2', 'msg_1', id, JSON.stringify({ type: 'text', synthetic: true, text: 'PRIVATE MODEL CONTEXT' }));
    message.run('msg_2', id, 2, JSON.stringify({ role: 'assistant', error: { name: 'MessageAbortedError' } }));
    for (const [index, tool, status, error] of [
      [3, 'multi_edit', 'completed', undefined], [4, 'web_search', 'error', 'Unexpected failure'],
      [5, 'read', 'error', 'Tool execution aborted'], [6, 'write', 'running', undefined],
    ]) part.run(`part_${index}`, 'msg_2', id, JSON.stringify({ type: 'tool', tool, callID: `call_${index}`, state: {
      status, input: {}, ...(status === 'completed' ? { output: 'done', attachments: [
        { type: 'file', mime: 'image/png', url: `data:image/png;base64,${storedToolImage}` },
        { type: 'file', mime: 'text/plain', filename: 'unadmitted.txt', url: pathToFileURL(unadmitted).href },
      ] } : { error }),
    } }));
  } finally { store.close(); }
  const oldHash = digest(source);
  const messages = await typedHistory().messages(id, folder);
  assert.equal(messages[0].kind, 'user');
  assert.doesNotMatch(JSON.stringify(messages), /PRIVATE MODEL CONTEXT/);
  assert.deepEqual(messages.filter(block => block.kind === 'tool').map(block => [block.name, block.status]), [
    ['MultiEdit', 'done'], ['WebSearch', 'error'], ['Read', 'cancelled'], ['File change', 'done'],
  ]);
  assert.match(JSON.stringify(messages), /-Before\\n\+After/);
  const entries = fs.readFileSync(path.join(piSessionPath(id), 'session.jsonl'), 'utf8');
  assert.match(entries, /PRIVATE MODEL CONTEXT/);
  assert.ok(entries.includes(storedToolImage));
  assert.match(entries, /unadmitted\.txt could not be restored/);
  assert.doesNotMatch(entries, /MUST_NOT_READ_LEGACY_FILE_REFERENCE/);
  assert.doesNotMatch(entries, /call_6/);
  assert.equal(digest(source), oldHash);
});

test('upgrade handles corrupt databases, older schemas, malformed rows, WAL stores, and bad session metadata without crashing', async (t) => {
  assert.equal(process.env.STASHBASE_ISOLATED_AGENTS, '1');
  const previousRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  t.after(() => {
    if (previousRoot === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousRoot;
  });

  // 1. Corrupt non-SQLite database never crashes list() and stays untouched.
  {
    const fixture = fs.mkdtempSync(path.join(process.env.HOME!, 'legacy-corrupt-'));
    t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
    process.env.STASHBASE_LOCAL_DATA_ROOT = fixture;
    const folder = path.join(fixture, 'project');
    fs.mkdirSync(folder);
    const source = path.join(fixture, 'opencode', 'data', 'opencode', 'opencode.db');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, 'not a sqlite file');
    const beforeHash = digest(source);
    assert.deepEqual(await typedHistory().list(folder), []);
    assert.equal(digest(source), beforeHash);
  }

  // 2. Older schema (no summary_diffs), malformed rows/JSON, and a corrupt chat.json.
  {
    const fixture = fs.mkdtempSync(path.join(process.env.HOME!, 'legacy-schema-'));
    t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
    process.env.STASHBASE_LOCAL_DATA_ROOT = fixture;
    const folder = path.join(fixture, 'project');
    fs.mkdirSync(folder);
    const source = path.join(fixture, 'opencode', 'data', 'opencode', 'opencode.db');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    const store = new DatabaseSync(source);
    try {
      store.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE session (id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, data TEXT);
      `);
      store.prepare('INSERT INTO session VALUES (?, ?, ?, 1, 2)').run('../bad-id', folder, 'Bad id');
      store.prepare('INSERT INTO session VALUES (?, ?, ?, 1, 2)').run('ses_rel', 'relative/dir', 'Relative dir');
      store.prepare('INSERT INTO session VALUES (?, ?, ?, 1000, 2000)').run('ses_good_wal', folder, 'Healthy WAL chat');
      store.prepare('INSERT INTO message VALUES (?, ?, 1000, ?)').run('msg_bad', 'ses_good_wal', '{broken json');
      store.prepare('INSERT INTO message VALUES (?, ?, 1001, ?)').run('msg_ok', 'ses_good_wal', JSON.stringify({ role: 'user' }));
      store.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('part_bad', 'msg_ok', 'ses_good_wal', '{broken');
      store.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('part_ok', 'msg_ok', 'ses_good_wal', JSON.stringify({ type: 'text', text: 'WAL prompt survived' }));
    } finally { store.close(); }

    // Seed an unrelated corrupt Pi session directory alongside the migrated one.
    const corruptDir = piSessionPath('ses_corrupt_meta');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, 'chat.json'), '{broken');

    const listed = await typedHistory().list(folder);
    assert.deepEqual(listed.map(item => item.id), ['ses_good_wal']);
    assert.equal(listed[0].title, 'Healthy WAL chat');
    const replay = await typedHistory().messages('ses_good_wal', folder);
    assert.match(JSON.stringify(replay), /WAL prompt survived/);
  }
});

test('Pi conversation resume reports clean 404 on missing chats and hands off ownership across overlapping reconnects', async (t) => {
  const previousRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  const fixture = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-resume-ownership-'));
  t.after(() => {
    if (previousRoot === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousRoot;
    fs.rmSync(fixture, { recursive: true, force: true });
  });
  process.env.STASHBASE_LOCAL_DATA_ROOT = fixture;
  const folderA = path.join(fixture, 'project-a');
  const folderB = path.join(fixture, 'project-b');
  fs.mkdirSync(folderA);
  fs.mkdirSync(folderB);

  // Missing session fails with a clean 404 without leaking AppData paths.
  await assert.rejects(
    openPiConversation(folderA, 'missing-session-id', { retire: async () => {}, renamed() {} }),
    (error: unknown) => {
      assert.equal((error as { status?: number }).status, 404);
      assert.equal((error as Error).message, 'This StashBase Agent conversation could not be found.');
      assert.doesNotMatch((error as Error).message, /chat\.json|ENOENT/);
      return true;
    },
  );
  await assert.rejects(
    piHistoryActions().messages('missing-session-id', folderA),
    (error: unknown) => (error as { status?: number }).status === 404
      && (error as Error).message === 'This StashBase Agent conversation could not be found.',
  );

  // Open an initial conversation in folderA from window-1.
  let firstRetired = false;
  let releaseRetire!: () => void;
  const retiring = new Promise<void>(resolve => { releaseRetire = resolve; });
  let firstHandle: Awaited<ReturnType<typeof openPiConversation>> | undefined;
  firstHandle = await openPiConversation(folderA, undefined, {
    windowId: 'window-1',
    retire: async () => {
      firstRetired = true;
      await retiring;
      firstHandle?.close();
    },
    renamed() {},
  });
  const id = firstHandle.info.id;

  // A cross-folder resume attempt must reject before retiring the live owner.
  await assert.rejects(
    openPiConversation(folderB, id, { windowId: 'window-1', retire: async () => {}, renamed() {} }),
    (error: unknown) => (error as { status?: number }).status === 404
      && (error as Error).message === 'This StashBase Agent conversation does not belong to this project.',
  );
  assert.equal(firstRetired, false);

  // Another live window cannot steal the conversation while window-1 is still active.
  await assert.rejects(
    openPiConversation(folderA, id, { windowId: 'window-2', retire: async () => {}, renamed() {} }),
    /already open in another chat/,
  );
  assert.equal(firstRetired, false);

  // An overlapping same-window reconnect retires the old owner and awaits its cleanup.
  let secondOpened = false;
  const secondPromise = openPiConversation(folderA, id, {
    windowId: 'window-1',
    retire: async () => {},
    renamed() {},
  }).then(handle => {
    secondOpened = true;
    return handle;
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(firstRetired, true);
  assert.equal(secondOpened, false);
  releaseRetire();
  const secondHandle = await secondPromise;
  assert.equal(secondOpened, true);
  assert.equal(secondHandle.info.id, id);

  // Once an owner is already disposing, even another window can cleanly wait for retirement and open it.
  let secondClosed = false;
  let releaseSecond!: () => void;
  const secondClosing = new Promise<void>(resolve => { releaseSecond = resolve; });
  const thirdOwner = {
    windowId: 'window-1',
    disposed: true,
    retire: async () => { await secondClosing; secondHandle.close(); secondClosed = true; },
    renamed() {},
  };
  secondHandle.close();
  const disposingHandle = await openPiConversation(folderA, id, {
    windowId: 'window-1',
    get disposed() { return true; },
    retire: thirdOwner.retire,
    renamed() {},
  }).catch(() => null);
  assert.equal(disposingHandle, null);

  let disposedFlag = false;
  let activeHandle: Awaited<ReturnType<typeof openPiConversation>> | undefined;
  activeHandle = await openPiConversation(folderA, id, {
    windowId: 'window-1',
    get disposed() { return disposedFlag; },
    retire: async () => { await secondClosing; activeHandle?.close(); secondClosed = true; },
    renamed() {},
  });
  disposedFlag = true;
  const handoffPromise = openPiConversation(folderA, id, {
    windowId: 'window-2',
    retire: async () => {},
    renamed() {},
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(secondClosed, false);
  releaseSecond();
  const handedOff = await handoffPromise;
  assert.equal(secondClosed, true);
  assert.equal(handedOff.info.id, id);
  handedOff.close();
});

test('upgrade sanitizes non-Anthropic legacy tool call IDs consistently across toolCall and toolResult', async (t) => {
  assert.equal(process.env.STASHBASE_ISOLATED_AGENTS, '1');
  const fixture = fs.mkdtempSync(path.join(process.env.HOME!, 'legacy-tool-ids-'));
  const previousRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  process.env.STASHBASE_LOCAL_DATA_ROOT = fixture;
  t.after(() => {
    if (previousRoot === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousRoot;
    fs.rmSync(fixture, { recursive: true, force: true });
  });
  const folder = path.join(fixture, 'project');
  fs.mkdirSync(folder);
  const source = path.join(fixture, 'opencode', 'data', 'opencode', 'opencode.db');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  const store = new DatabaseSync(source);
  const id = 'ses_fixture_tool_ids';
  const badCallId = `call.with:slashes/and|pipes/${'x'.repeat(80)}`;
  try {
    store.exec(`CREATE TABLE session (id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, summary_diffs TEXT);
      CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, data TEXT);`);
    store.prepare('INSERT INTO session VALUES (?, ?, ?, 1, 2, NULL)').run(id, folder, 'Bad IDs');
    store.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m1', id, 1, JSON.stringify({ role: 'user' }));
    store.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('p1', 'm1', id, JSON.stringify({ type: 'text', text: 'Run tool' }));
    store.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m2', id, 2, JSON.stringify({ role: 'assistant' }));
    store.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('p2', 'm2', id, JSON.stringify({
      type: 'tool', tool: 'read', callID: badCallId, state: { status: 'completed', input: { path: 'a.md' }, output: 'ok' },
    }));
  } finally { store.close(); }

  await importOpenCodeHistory();
  const lines = fs.readFileSync(path.join(piSessionPath(id), 'session.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line) as { type?: string; message?: { role?: string; toolCallId?: string; content?: Array<{ type?: string; id?: string }> } });
  const assistantCallId = lines.find(e => e.type === 'message' && e.message?.role === 'assistant')
    ?.message?.content?.find(part => part.type === 'toolCall')?.id;
  const resultCallId = lines.find(e => e.type === 'message' && e.message?.role === 'toolResult')
    ?.message?.toolCallId;
  assert.ok(assistantCallId, 'expected imported toolCall id');
  assert.equal(assistantCallId, resultCallId, 'toolCall id and toolResult toolCallId must stay paired');
  assert.match(assistantCallId, /^[a-zA-Z0-9_-]{1,64}$/, 'sanitized toolCall id must satisfy Anthropic regex');
});
