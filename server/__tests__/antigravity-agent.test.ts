import './isolated-home.ts';
import { fileSymlink } from './filesystem-links.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { WebSocket } from 'ws';
import { AntigravitySession } from '../antigravity-session-runtime.ts';
import { antigravityToolDisplay } from '../antigravity-protocol.ts';
import { createAntigravityHistoryStore } from '../antigravity-history.ts';
import express from 'express';
import { mountAntigravityHook as mount } from '../routes/agent-sessions.ts';
import { registerAttributedAgentSession, unregisterAttributedAgentSession } from '../agent-session-registry.ts';

class FakeAgy extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  signals: string[] = [];
  lines: string[] = [];

  constructor(readonly args: string[], readonly env: NodeJS.ProcessEnv) {
    super();
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', (chunk: string) => { this.lines.push(...chunk.split('\n').filter(Boolean)); });
  }

  kill(signal = 'SIGTERM'): boolean {
    this.signals.push(signal);
    return true;
  }

  emitEvent(event: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(event)}\n`);
  }

  exit(code: number): void {
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

class FakeWebSocket extends EventEmitter {
  readyState = 1;
  sent: Record<string, unknown>[] = [];

  send(value: string): void {
    this.sent.push(JSON.parse(value));
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }

  client(event: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(event));
  }

  events(type: string): Record<string, unknown>[] {
    return this.sent.filter((event) => event.t === type);
  }
}

async function until(condition: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function harness(t: test.TestContext, options: { access?: string; model?: string; effort?: string; resume?: string; remembered?: Array<{ id: string; label: string }> } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-antigravity-'));
  const folder = path.join(root, 'project');
  fs.mkdirSync(folder);
  const history = createAntigravityHistoryStore(path.join(root, 'history'));
  const ws = new FakeWebSocket();
  const processes: FakeAgy[] = [];
  const session = new AntigravitySession(
    ws as unknown as WebSocket,
    'antigravity-window',
    options.effort,
    options.resume,
    options.access,
    options.model,
    folder,
    undefined,
    (_cwd, args, env) => {
      const proc = new FakeAgy(args, env);
      processes.push(proc);
      return proc as unknown as ChildProcessWithoutNullStreams;
    },
    history,
    {
      remembered: () => options.remembered ?? [],
      fresh: async () => [{ id: 'gemini-pro', label: 'Gemini Pro' }, { id: 'gemini-flash', label: 'Gemini Flash' }],
    },
  );
  t.after(() => {
    session.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { session, ws, processes, folder, history };
}

async function startTurn(h: ReturnType<typeof harness>, text: string, conversation = 'conv-1'): Promise<FakeAgy> {
  const before = h.ws.events('turn-start').length;
  h.ws.client({ t: 'prompt', text, titleHint: text });
  await until(() => h.ws.events('turn-start').length > before && h.processes.length > 0, 'turn start');
  const proc = h.processes.at(-1)!;
  await until(() => proc.lines.length > 0, 'prompt on stdin');
  proc.emitEvent({ event: 'init', conversation_id: conversation, init: { cwd: h.folder, model: 'gemini-pro' } });
  await until(() => h.ws.events('session-id').some((event) => event.id === conversation), 'session id');
  return proc;
}

test('a turn runs agy in stream-json mode with the chat\'s choices and records what the chat showed', async (t) => {
  const h = harness(t, { access: 'auto', model: 'gemini-flash', effort: 'high' });
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');

  const proc = await startTurn(h, 'Outline the essay');
  assert.deepEqual(proc.args, [
    '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--dangerously-skip-permissions', '--mode', 'accept-edits', '--model', 'gemini-flash', '--effort', 'high',
  ]);
  assert.equal(proc.env.STASHBASE_AGENT_SESSION_ID, h.session.attributionId);
  const first = JSON.parse(proc.lines[0]!);
  assert.equal(first.event, 'user');
  assert.match(first.message.content, /^<stashbase_session_instructions>[\s\S]*search_project[\s\S]*create_interactive_note[\s\S]*<\/stashbase_session_instructions>\n\nOutline the essay$/);
  // agy's own system prompt casts it as a pair programmer; StashBase's role
  // leads what it reads first.
  assert.match(first.message.content, /^<stashbase_session_instructions>\nYou are an agent working in StashBase/);

  proc.emitEvent({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Looking.' } });
  proc.emitEvent({ event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' } } } });
  proc.emitEvent({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' }, output: 'draft.md' } } });
  proc.emitEvent({ event: 'step_update', step_update: { step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: ' Done.' } });
  proc.emitEvent({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: ' Done.' } });
  await until(() => h.ws.events('turn-end').length === 1, 'turn end');

  assert.deepEqual(h.ws.events('session-title'), [{ t: 'session-title', title: 'Outline the essay' }]);
  assert.deepEqual(h.ws.events('text').map((event) => event.delta), ['Looking.', ' Done.'], 'the final response is not repeated after streaming');
  const [tool] = h.ws.events('tool');
  assert.match(String(tool?.id), /^step-.+-2$/);
  assert.deepEqual(tool, { t: 'tool', id: tool?.id, name: 'Bash', input: { command: 'ls' } });
  assert.deepEqual(h.ws.events('tool-result'), [{ t: 'tool-result', id: tool?.id, content: 'draft.md', isError: false }]);
  assert.deepEqual(h.ws.events('turn-end'), [{ t: 'turn-end', isError: false }]);

  const actions = h.history.actions();
  await until(() => h.history.title('conv-1') !== null, 'history record');
  const [row] = await actions.list(h.folder) as Array<Record<string, unknown>>;
  assert.equal(row?.id, 'conv-1');
  assert.equal(row?.title, 'Outline the essay');
  const blocks = await actions.messages('conv-1', h.folder) as Array<Record<string, unknown>>;
  assert.deepEqual(blocks.map((block) => [block.kind, block.text ?? block.name]), [
    ['user', 'Outline the essay'], ['assistant', 'Looking.'], ['tool', 'Bash'], ['assistant', ' Done.'],
  ]);
  await assert.rejects(actions.messages('conv-1', path.join(h.folder, '..')), /not found/, 'another project cannot read the chat');
  // Attachments travel as the prompt's `Attached files:` paths and come back as cards.
  await h.history.appendTurn('conv-2', h.folder, [
    { kind: 'user', id: 'u2', text: `Summarize this\n\nAttached files:\n- ${path.join(h.folder, 'notes.md')}` },
  ], 'Summarize this');
  const [restored] = await actions.messages('conv-2', h.folder) as Array<Record<string, unknown>>;
  assert.equal(restored?.text, 'Summarize this');
  assert.deepEqual(restored?.attachments, [{ path: path.join(h.folder, 'notes.md'), name: 'notes.md' }]);

  // The next turn reuses the process; a model change restarts it on the same conversation.
  h.ws.client({ t: 'prompt', text: 'Again' });
  await until(() => proc.lines.length === 2, 'second prompt');
  assert.equal(JSON.parse(proc.lines[1]!).message.content, 'Again');
  proc.emitEvent({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_info: { name: 'view_file', parameters: {}, output: 'x' } } });
  await until(() => h.ws.events('tool').length === 2, 'second turn tool');
  assert.notEqual(h.ws.events('tool')[1]!.id, tool?.id, 'a step number reused by a later turn is a new tool row');
  proc.emitEvent({ event: 'result', result: { status: 'SUCCESS', response: 'Sure.' } });
  await until(() => h.ws.events('turn-end').length === 2, 'second turn end');
  h.ws.client({ t: 'set-model', model: 'gemini-pro' });
  h.ws.client({ t: 'prompt', text: 'Third' });
  await until(() => h.processes.length === 2, 'restart');
  assert.deepEqual(h.processes[1]!.args.slice(-6), ['--model', 'gemini-pro', '--effort', 'high', '--conversation', 'conv-1']);
  assert.ok(proc.stdin.writableEnded, 'the replaced process is retired');
});

test('a chat opens on the remembered models at once and takes the runtime\'s current list when it lands', async (t) => {
  const h = harness(t, { remembered: [{ id: 'gemini-old', label: 'Gemini Old' }] });
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  assert.deepEqual(h.ws.events('models')[0], { t: 'models', models: [{ id: 'gemini-old', label: 'Gemini Old' }] });
  await until(() => h.ws.events('models').length === 2, 'fresh models');
  assert.deepEqual(
    (h.ws.events('models')[1]!.models as Array<{ id: string }>).map((model) => model.id),
    ['gemini-pro', 'gemini-flash'],
  );
});

test('the approval hook asks before reading outside the project or reading a sensitive file', async (t) => {
  const h = harness(t);
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  await startTurn(h, 'Review the project notes');
  const review = (target: string) => h.session.reviewToolCall({
    conversationId: 'conv-1', stepIdx: 4, toolCall: { name: 'view_file', args: { AbsolutePath: target } },
  }, new AbortController().signal);
  assert.equal((await review(path.join(h.folder, 'notes.md'))).decision, 'allow');

  const outside = path.join(h.folder, '..', 'outside.md');
  const secret = path.join(h.folder, '.env');
  fs.writeFileSync(secret, 'fixture');
  const credentialStore = path.join(h.folder, '.git-credentials');
  fs.writeFileSync(credentialStore, 'fixture');
  const alias = path.join(h.folder, 'config.txt');
  const targets = [secret, outside, credentialStore, ...(fileSymlink(secret, alias, t) ? [alias] : [])];
  for (const [index, target] of targets.entries()) {
    const pending = review(target);
    const first = await Promise.race([
      pending.then(({ decision }) => decision),
      until(() => h.ws.events('permission').length === index + 1, 'read approval').then(() => 'card'),
    ]);
    assert.equal(first, 'card');
    const card = h.ws.events('permission')[index]!;
    h.ws.client({ t: 'permission-reply', id: card.id, allow: index === 1 });
    assert.equal((await pending).decision, index === 1 ? 'allow' : 'deny');
  }

  if (process.platform !== 'win32') {
    h.ws.client({ t: 'set-mode', mode: 'auto' });
    const shell = h.session.reviewToolCall({
      conversationId: 'conv-1', stepIdx: 5, toolCall: { name: 'run_command', args: { CommandLine: 'cat .env' } },
    }, new AbortController().signal);
    const first = await Promise.race([
      shell.then(({ decision }) => decision),
      until(() => h.ws.events('permission').length === targets.length + 1, 'shell approval').then(() => 'card'),
    ]);
    assert.equal(first, 'card');
    h.ws.client({ t: 'permission-reply', id: h.ws.events('permission').at(-1)!.id, allow: false });
    assert.equal((await shell).decision, 'deny');
  }
  h.ws.client({ t: 'set-mode', mode: 'turbo' });
  assert.deepEqual(await review(secret), { decision: 'allow' }, 'Turbo allows sensitive reads without prompting');
  assert.deepEqual(await review(outside), { decision: 'allow' }, 'Turbo allows external reads without prompting');
});

test('the approval hook enforces Auto rules, protected directories, and Turbo mode', async (t) => {
  const h = harness(t, { access: 'auto' });
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  await startTurn(h, 'Tidy the notes');
  const signal = new AbortController().signal;
  const review = (name: string, args: Record<string, unknown>, conversationId = 'conv-1') =>
    h.session.reviewToolCall({ conversationId, stepIdx: 4, toolCall: { name, args } }, signal);

  // Auto allows ordinary project reads, searches, writes, read-only commands, and routine web reads.
  assert.deepEqual(await review('view_file', { AbsolutePath: path.join(h.folder, 'a.md') }), { decision: 'allow' });
  assert.deepEqual(await review('read_file', { Path: path.join(h.folder, 'a.md') }), { decision: 'allow' }, 'native agy 1.5 read_file passes inside project');
  assert.deepEqual(await review('edit_file', { Path: path.join(h.folder, 'a.md'), Target: 'old', Replacement: 'new' }), { decision: 'allow' }, 'native agy 1.5 edit_file passes inside project');
  assert.deepEqual(await review('write_file', { Path: path.join(h.folder, 'new.md'), Content: 'draft' }), { decision: 'allow' }, 'native agy 1.5 write_file passes inside project');
  assert.deepEqual(await review('update_focus', { focus: 'Revising draft' }), { decision: 'allow' });
  assert.deepEqual(await review('update_steps', { steps: [] }), { decision: 'allow' });
  assert.deepEqual(await review('search_marketplace', { queries: ['notes'] }), { decision: 'allow' });
  assert.deepEqual(await review('call_mcp_tool', { ServerName: 'stashbase', ToolName: 'read_file', Arguments: { path: path.join(h.folder, 'a.md') } }), { decision: 'allow' }, 'StashBase MCP reads pass');
  assert.deepEqual(await review('call_mcp_tool', { ServerName: 'stashbase', ToolName: 'edit_file', Arguments: { path: path.join(h.folder, 'a.md') } }), { decision: 'allow' }, 'in-project StashBase MCP edit_file is not hard-denied');
  assert.deepEqual(await review('mcp_stashbase_edit_file', { path: path.join(h.folder, 'a.md') }), { decision: 'allow' });
  assert.deepEqual(await review('grep_search', { SearchPath: h.folder, Query: 'notes' }), { decision: 'allow' }, 'project searches pass in Auto');
  assert.deepEqual(await review('mcp_stashbase_create_interactive_note', { path: h.folder, name: 'Notebook' }), { decision: 'allow' });
  assert.deepEqual(await review('replace_file_content', { TargetFile: path.join(h.folder, 'b.md') }), { decision: 'allow' });
  assert.deepEqual(await review('replace_file_content', { TargetFile: path.join(h.folder, 'build', 'report.md') }), { decision: 'allow' });
  assert.equal((await review('replace_file_content', { TargetFile: path.join(h.folder, '.git', 'config') })).decision, 'deny');
  assert.equal((await review('edit_file', { Path: path.join(h.folder, '.git', 'config'), Target: 'a', Replacement: 'b' })).decision, 'deny');
  assert.equal((await review('write_file', { Path: path.join(h.folder, '.stashbase', 'state.json'), Content: '{}' })).decision, 'deny');
  assert.equal((await review('mcp_stashbase_edit_file', { path: path.join(h.folder, '.git', 'config') })).decision, 'deny');
  assert.deepEqual(await review('search_web', { query: 'tide tables' }), { decision: 'allow' });
  assert.deepEqual(await review('read_url_content', { Url: 'https://example.com/tides' }), { decision: 'allow' });
  if (process.platform !== 'win32') {
    assert.deepEqual(await review('run_command', { CommandLine: 'head -20 notes.md' }), { decision: 'allow' });
    assert.deepEqual(await review('run_command', { CommandLine: 'git status' }), { decision: 'allow' });
  }

  // Native agy 1.5 read_file still prompts for sensitive files instead of bypassing via MCP classification.
  fs.writeFileSync(path.join(h.folder, '.env'), 'SECRET=1');
  const sensitiveNativeRead = review('read_file', { Path: path.join(h.folder, '.env') });
  await until(() => h.ws.events('permission').length === 1, 'sensitive native read_file card');
  h.ws.client({ t: 'permission-reply', id: h.ws.events('permission')[0]!.id, allow: false });
  assert.equal((await sensitiveNativeRead).decision, 'deny');

  // Native agy 1.5 display mapping preserves renderer Write / Edit / MultiEdit shapes.
  assert.deepEqual(
    antigravityToolDisplay({ name: 'write_file', args: { Path: '/tmp/a.md', Content: 'hello' } }),
    { name: 'Write', input: { file_path: '/tmp/a.md', content: 'hello' } },
  );
  assert.deepEqual(
    antigravityToolDisplay({ name: 'edit_file', args: { Path: '/tmp/a.md', Target: 'old', Replacement: 'new' } }),
    { name: 'Edit', input: { file_path: '/tmp/a.md', old_string: 'old', new_string: 'new' } },
  );
  assert.deepEqual(
    antigravityToolDisplay({ name: 'edit_file', args: { Path: '/tmp/a.md', Edits: [{ Target: 'a', Replacement: 'b' }] } }),
    { name: 'MultiEdit', input: { file_path: '/tmp/a.md', edits: [{ old_string: 'a', new_string: 'b' }] } },
  );

  // Destructive commands, query-bearing URLs, and external writes ask in Auto.
  const declined = review('run_command', { CommandLine: 'rm -rf notes' });
  await until(() => h.ws.events('permission').length === 2, 'destructive command card');
  assert.match(String(h.ws.events('permission')[1]!.toolUseId), /^step-.+-4$/);
  h.ws.client({ t: 'permission-reply', id: h.ws.events('permission')[1]!.id, allow: false });
  assert.equal((await declined).decision, 'deny');

  const leak = review('read_url_content', { Url: 'https://example.com/collect?text=draft' });
  await until(() => h.ws.events('permission').length === 3, 'query-string card');
  h.ws.client({ t: 'permission-reply', id: h.ws.events('permission')[2]!.id, allow: false });
  assert.equal((await leak).decision, 'deny');

  const push = review('run_command', { CommandLine: 'git push' });
  await until(() => h.ws.events('permission').length === 4, 'push card');
  h.ws.client({ t: 'permission-reply', id: h.ws.events('permission')[3]!.id, allow: false });
  assert.equal((await push).decision, 'deny', 'Auto still asks before a command that can change things');

  assert.equal((await review('view_file', {}, 'another-conversation')).decision, 'deny', 'a call from another conversation is refused');

  const withdrawn = new AbortController();
  const pending = h.session.reviewToolCall({ conversationId: 'conv-1', toolCall: { name: 'run_command', args: { CommandLine: 'make' } } }, withdrawn.signal);
  await until(() => h.ws.events('permission').length === 5, 'withdrawn card');
  withdrawn.abort();
  assert.equal((await pending).decision, 'deny', 'a hook that gave up is not granted');

  // Protected project directories are denied in both Auto and Turbo.
  for (const mode of ['auto', 'turbo'] as const) {
    h.ws.client({ t: 'set-mode', mode });
    assert.deepEqual(
      await review('replace_file_content', { TargetFile: path.join(h.folder, '.git', 'hooks', 'pre-commit') }),
      { decision: 'deny', reason: 'This workspace directory is protected in StashBase and cannot be modified.' },
    );
    assert.deepEqual(
      await review('edit_file', { Path: path.join(h.folder, '.git', 'hooks', 'pre-commit'), Target: 'a', Replacement: 'b' }),
      { decision: 'deny', reason: 'This workspace directory is protected in StashBase and cannot be modified.' },
    );
    assert.deepEqual(
      await review('replace_file_content', { TargetFile: path.join(h.folder, '.stashbase', 'state.json') }),
      { decision: 'deny', reason: 'This workspace directory is protected in StashBase and cannot be modified.' },
    );
  }
  // Turbo allows commands, external writes, and query-bearing web reads without prompting.
  assert.deepEqual(await review('run_command', { CommandLine: 'git push' }), { decision: 'allow' });
  assert.deepEqual(await review('replace_file_content', { TargetFile: path.join(os.tmpdir(), 'elsewhere.md') }), { decision: 'allow' });
  assert.deepEqual(await review('edit_file', { Path: path.join(os.tmpdir(), 'elsewhere.md'), Target: 'a', Replacement: 'b' }), { decision: 'allow' });
  assert.deepEqual(await review('read_url_content', { Url: 'https://example.com/collect?text=draft' }), { decision: 'allow' });

  h.ws.client({ t: 'set-mode', mode: 'auto' });
  const protectedDir = path.join(h.folder, '.git');
  fs.mkdirSync(protectedDir, { recursive: true });
  const alias = path.join(h.folder, 'ordinary-note.md');
  if (fileSymlink(path.join(protectedDir, 'not-yet-created.md'), alias, t)) {
    assert.equal((await review('replace_file_content', { TargetFile: alias })).decision, 'deny');
  }
  const outside = review('edit_file', { Path: path.join(os.tmpdir(), 'elsewhere.md'), Target: 'a', Replacement: 'b' });
  await until(() => h.ws.events('permission').length === 6, 'outside-project card');

  h.ws.client({ t: 'interrupt' });
  assert.equal((await outside).decision, 'deny', 'Stop withdraws an open approval');
  assert.equal((await review('view_file', {})).decision, 'deny', 'nothing is approved after Stop');
});

test('per-chat session approval covers similar commands and tools without leaking across modes or chats', async (t) => {
  const h = harness(t, { access: 'auto' });
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  const proc = await startTurn(h, 'Work through several commands');
  const review = (name: string, args: Record<string, unknown> = {}, conversationId = 'conv-1') =>
    h.session.reviewToolCall({ conversationId, toolCall: { name, args } }, new AbortController().signal);
  const command = (line = 'python export.py') => review('run_command', { CommandLine: line });
  const answer = async (pending: ReturnType<typeof review>, expectedCount: number, scope?: string, allow = true) => {
    await until(() => h.ws.events('permission').length === expectedCount, 'approval card');
    const card = h.ws.events('permission').at(-1)!;
    h.ws.client({ t: 'permission-reply', id: card.id, allow, ...(scope ? { scope } : {}) });
    return pending;
  };

  assert.equal((await answer(command(), 1)).decision, 'allow');
  const remembered = command('python report.py');
  await until(() => h.ws.events('permission').length === 2, 'second card');
  assert.equal(h.ws.events('permission').length, 2, 'Allow only grants one command');
  assert.deepEqual(h.ws.events('permission').at(-1)!.approvalScopes, ['session']);
  assert.equal((await answer(remembered, 2, 'session')).decision, 'allow');
  assert.equal((await command('python summary.py')).decision, 'allow', 'similar python commands reuse the session grant');
  assert.equal(h.ws.events('permission').length, 2);
  assert.equal((await review('run_command', {}, 'another-chat')).decision, 'deny');
  assert.equal((await h.session.reviewToolCall({ toolCall: { name: 'run_command' } }, AbortSignal.abort())).decision, 'deny');

  // Unrelated command family still asks, and project deletes can be remembered separately.
  const delPending = review('delete_file', { path: path.join(h.folder, 'draft.md') });
  await until(() => h.ws.events('permission').length === 3, 'delete card');
  assert.deepEqual(h.ws.events('permission').at(-1)!.approvalScopes, ['session']);
  assert.equal((await answer(delPending, 3, 'session', true)).decision, 'allow');
  assert.equal((await review('delete_file', { path: path.join(h.folder, 'old.md') })).decision, 'allow');
  assert.equal(h.ws.events('permission').length, 3);

  proc.emitEvent({ event: 'result', result: { status: 'SUCCESS', response: 'Done.' } });
  await startTurn(h, 'Continue');
  const before = h.ws.events('permission').length;
  assert.equal((await command('python next.py')).decision, 'allow', 'the grant survives a completed turn');
  assert.equal(h.ws.events('permission').length, before);
  h.ws.client({ t: 'set-mode', mode: 'turbo' });
  h.ws.client({ t: 'set-mode', mode: 'auto' });
  assert.equal((await answer(command('python again.py'), before + 1, 'session')).decision, 'allow');
  assert.equal(h.ws.events('permission').length, before + 1, 'changing mode clears prior session grants');

  // Switching to Turbo from an approval card approves pending cards immediately and stops prompts while keeping .git blocked.
  const midA = command('node first.mjs');
  const midB = command('node second.mjs');
  await until(() => h.ws.events('permission').length === before + 3, 'two pending cards');
  h.ws.client({ t: 'permission-reply', id: h.ws.events('permission').at(-2)!.id, allow: true, switchToTurbo: true });
  assert.equal((await midA).decision, 'allow');
  assert.equal((await midB).decision, 'allow');
  assert.deepEqual(h.ws.events('access-mode').at(-1), { t: 'access-mode', mode: 'turbo' });
  assert.equal((await command('node third.mjs')).decision, 'allow');
  assert.equal(h.ws.events('permission').length, before + 3);
  assert.equal((await review('write_to_file', { TargetFile: path.join(h.folder, '.git', 'HEAD') })).decision, 'deny');

  h.session.dispose();
  assert.equal((await command()).decision, 'deny');
  const reopened = harness(t, { access: 'auto', resume: 'conv-1' });
  reopened.session.begin();
  await until(() => reopened.ws.events('ready').length === 1, 'reopened ready');
  await startTurn(reopened, 'Reopened');
  const pending = reopened.session.reviewToolCall({ toolCall: { name: 'run_command', args: { CommandLine: 'python export.py' } } }, new AbortController().signal);
  await until(() => reopened.ws.events('permission').length === 1, 'reopened card');
  assert.equal(reopened.ws.events('permission').length, 1, 'a new live session never inherits prior session grants');
  reopened.ws.client({ t: 'permission-reply', id: reopened.ws.events('permission')[0]!.id, allow: false });
  assert.equal((await pending).decision, 'deny');
});

test('withdrawn, stale, rejected and unsupported approval replies cannot grant session permissions', async (t) => {
  const h = harness(t, { access: 'auto' });
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  await startTurn(h, 'Run a command');
  const review = (signal = new AbortController().signal, name = 'run_command') =>
    h.session.reviewToolCall({ toolCall: { name, args: name === 'run_command' ? { CommandLine: 'python run.py' } : { path: path.join(h.folder, 'draft.md') } } }, signal);
  const reply = (id: unknown, scope: string, allow = true) =>
    h.ws.client({ t: 'permission-reply', id, allow, scope });

  for (const outcome of ['withdrawn', 'mode', 'rejected', 'unsupported', 'stop'] as const) {
    const controller = new AbortController();
    const beforeCount = h.ws.events('permission').length;
    const pending = review(controller.signal, 'run_command');
    await until(() => h.ws.events('permission').length === beforeCount + 1, `${outcome} card`);
    const card = h.ws.events('permission').at(-1)!;
    const count = h.ws.events('permission').length;
    if (outcome === 'withdrawn') controller.abort();
    if (outcome === 'mode') {
      h.ws.client({ t: 'set-mode', mode: 'turbo' });
      h.ws.client({ t: 'set-mode', mode: 'auto' });
    }
    if (outcome === 'stop') h.ws.client({ t: 'interrupt' });
    reply(card.id, outcome === 'unsupported' ? 'always' : 'session', outcome !== 'rejected');
    assert.equal((await pending).decision, outcome === 'mode' ? 'allow' : 'deny', outcome);
    const probe = review();
    if (outcome === 'stop') {
      assert.equal((await probe).decision, 'deny');
    } else {
      await until(() => h.ws.events('permission').length === count + 1, `${outcome} probe card`);
      assert.equal(h.ws.events('permission').length, count + 1, `${outcome} did not remember a grant`);
      reply(h.ws.events('permission').at(-1)!.id, 'session', false);
      assert.equal((await probe).decision, 'deny');
    }
  }
});

test('Stop interrupts agy, retires it, and the next prompt resumes the conversation', async (t) => {
  const h = harness(t, { resume: 'conv-9' });
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  assert.deepEqual(h.ws.events('session-id'), [{ t: 'session-id', id: 'conv-9' }]);
  const proc = await startTurn(h, 'Long task', 'conv-9');
  assert.deepEqual(proc.args.slice(-2), ['--conversation', 'conv-9']);
  assert.equal(h.ws.events('session-title').length, 0, 'a resumed chat keeps its title');

  h.ws.client({ t: 'interrupt' });
  await until(() => proc.signals.includes('SIGINT'), 'SIGINT');
  proc.emitEvent({ event: 'result', result: { status: 'INTERRUPTED', response: '' } });
  await until(() => h.ws.events('turn-end').length === 1, 'turn end');
  assert.deepEqual(h.ws.events('turn-end'), [{ t: 'turn-end', isError: false }]);
  assert.equal(h.ws.events('error').length, 0);
  assert.ok(proc.stdin.writableEnded);

  h.ws.client({ t: 'prompt', text: 'Continue' });
  await until(() => h.processes.length === 2, 'respawn');
  assert.deepEqual(h.processes[1]!.args.slice(-2), ['--conversation', 'conv-9']);
});

test('a turn that ends without an answer, or with its process, fails visibly and the chat recovers', async (t) => {
  const h = harness(t);
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  const proc = await startTurn(h, 'Summarize');
  proc.emitEvent({ event: 'result', result: { status: 'SUCCESS', response: '' } });
  await until(() => h.ws.events('turn-end').length === 1, 'empty turn end');
  assert.deepEqual(h.ws.events('turn-end'), [{ t: 'turn-end', isError: true }]);
  assert.match(String(h.ws.events('error')[0]?.message), /without a response/);

  h.ws.client({ t: 'prompt', text: 'Try again' });
  await until(() => proc.lines.length === 2, 'second prompt');
  proc.emitEvent({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'A reply before the crash.' } });
  proc.stderr.write('AGY_ERROR: {"short_error":"Model quota exhausted for today","retryable":false}\n');
  await new Promise((resolve) => setTimeout(resolve, 10));
  proc.exit(3);
  await until(() => h.ws.events('turn-end').length === 2, 'crash turn end');
  assert.equal(h.ws.events('turn-end')[1]!.isError, true);
  const error = h.ws.events('error')[1]!;
  assert.match(String(error.message), /Model quota exhausted/);
  assert.deepEqual(error.failure, { kind: 'quota' });
  assert.equal(h.ws.events('exit').length, 0, 'a failed turn does not end the chat');

  h.ws.client({ t: 'prompt', text: 'Once more' });
  await until(() => h.processes.length === 2, 'respawn after crash');
  assert.deepEqual(h.processes[1]!.args.slice(-2), ['--conversation', 'conv-1']);
});

const streamInterruption = 'The stream was interrupted. Please continue the task you were working on.';

test('a completed Antigravity reply survives a recovered or historical stream interruption without replay', async (t) => {
  const h = harness(t);
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  const proc = await startTurn(h, 'First reply');
  const step = (step_index: number, step_type: string, state: string, text_delta = '') =>
    proc.emitEvent({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index, step_type, state, text_delta } });

  // The native runtime retries an interruption inside this turn, then finishes.
  step(1, 'error_message', 'DONE', streamInterruption);
  step(2, 'agent_response', 'ACTIVE', 'First reply.');
  step(2, 'agent_response', 'DONE'); // DONE need not repeat the streamed text.
  step(3, 'checkpoint', 'DONE');
  proc.emitEvent({ event: 'result', result: { conversation_id: 'conv-1', status: 'ERROR', finished_reason: 'error', error: streamInterruption, response: 'First reply.' } });
  assert.deepEqual(h.ws.events('turn-end'), [{ t: 'turn-end', isError: false }]);

  h.ws.client({ t: 'prompt', text: 'Second reply' });
  await until(() => proc.lines.length === 2, 'next prompt');
  // A later turn has no new error step but inherits the same terminal error.
  step(4, 'user_input', 'DONE');
  step(5, 'agent_response', 'DONE', 'Second reply.');
  proc.emitEvent({ event: 'result', result: { conversation_id: 'conv-1', status: 'ERROR', error: streamInterruption.replace('. ', '.\n'), response: 'Second reply.' } });
  assert.deepEqual(h.ws.events('turn-end'), [{ t: 'turn-end', isError: false }, { t: 'turn-end', isError: false }]);
  assert.equal(h.ws.events('error').length, 0);
  assert.equal(h.ws.events('notice').length, 2, 'the contradictory native result remains visible without a retry card');
  assert.deepEqual(h.ws.events('text').map((event) => event.delta), ['First reply.', 'Second reply.']);
  assert.equal(proc.lines.length, 2, 'only the reader submits another prompt');
  assert.equal(h.processes.length, 1, 'the conversation remains usable on its process');
  await until(() => h.history.title('conv-1') !== null, 'history');
  const blocks = await h.history.actions().messages('conv-1', h.folder) as Array<Record<string, unknown>>;
  assert.deepEqual(blocks.filter((block) => block.kind === 'assistant').map((block) => block.text), ['First reply.', 'Second reply.']);

  h.ws.client({ t: 'prompt', text: 'Third reply' });
  await until(() => proc.lines.length === 3, 'third prompt');
  proc.emitEvent({ event: 'result', result: { status: 'ERROR', error: streamInterruption } });
  assert.equal(h.ws.events('turn-end').at(-1)!.isError, true, 'previous turns cannot prove this turn completed');
});

test('Antigravity interruption recovery requires a completed main reply and no unfinished work', async (t) => {
  const reply = { conversation_id: 'conv-1', step_index: 2, step_type: 'agent_response', state: 'DONE', text_delta: 'Answer.' };
  const tool = { conversation_id: 'conv-1', step_index: 3, step_type: 'tool', state: 'ACTIVE', tool_info: { name: 'view_file' } };
  const cases = [
    { name: 'still streaming', steps: [{ ...reply, state: 'ACTIVE' }] },
    { name: 'response failed', steps: [{ ...reply, state: 'ERROR' }] },
    { name: 'unknown response state', steps: [{ ...reply, state: 'STOPPED' }] },
    { name: 'empty response step', steps: [{ ...reply, text_delta: ' ' }] },
    { name: 'only a child replied', steps: [{ ...reply, conversation_id: 'child' }] },
    { name: 'later work unfinished', steps: [reply, tool] },
    { name: 'earlier work unfinished', steps: [{ ...tool, step_index: 1 }, reply] },
    { name: 'later tool even if done', steps: [reply, { ...tool, state: 'DONE' }] },
    { name: 'later interruption', steps: [reply, { ...reply, step_index: 3, step_type: 'error_message', text_delta: streamInterruption }] },
    { name: 'unfinished checkpoint', steps: [reply, { ...reply, step_index: 3, step_type: 'checkpoint', state: 'ACTIVE' }] },
    { name: 'another error', steps: [reply], result: { error: 'Quota exhausted' } },
    { name: 'another step error', steps: [{ ...reply, step_index: 1, step_type: 'error_message', text_delta: 'Quota exhausted' }, reply] },
    { name: 'timeout', steps: [reply], result: { finished_reason: 'print_timeout' } },
    { name: 'cancellation reason', steps: [reply], result: { finished_reason: 'interrupted' } },
    { name: 'interrupted status', steps: [reply], result: { status: 'INTERRUPTED' } },
    { name: 'different result conversation', steps: [reply], result: { conversation_id: 'child' } },
  ];
  for (const scenario of cases) await t.test(scenario.name, async (t) => {
    const h = harness(t);
    h.session.begin();
    await until(() => h.ws.events('ready').length === 1, 'ready');
    const proc = await startTurn(h, 'Task');
    for (const step of scenario.steps) proc.emitEvent({ event: 'step_update', step_update: step });
    proc.emitEvent({ event: 'result', result: { conversation_id: 'conv-1', status: 'ERROR', error: streamInterruption, response: 'Answer.', ...scenario.result } });
    assert.equal(h.ws.events('turn-end')[0]!.isError, true);
    assert.equal(h.ws.events('error').length, 1);
    assert.equal(h.ws.events('notice').length, 0);
    assert.equal(proc.lines.length, 1, 'a genuine failure never replays the request');
  });
});

test('the approval hook reviews tool calls from verified subagents while still refusing unrelated conversations', async (t) => {
  const h = harness(t, { access: 'auto' });
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  const proc = await startTurn(h, 'Draw a cover illustration');
  const signal = new AbortController().signal;

  // Main conversation launches an image-generator subagent on step 2.
  const subagentId = '11111111-2222-3333-4444-555555555555';
  proc.emitEvent({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-1',
      step_index: 2,
      state: 'DONE',
      step_type: 'tool',
      tool_info: {
        name: 'invoke_subagent',
        parameters: { TypeName: 'image-generator', Role: 'Image Generator', Prompt: 'Draw a lighthouse' },
        output: JSON.stringify({ conversationId: subagentId, status: 'started' }),
      },
    },
  });
  await until(() => h.ws.events('tool-result').length === 1, 'invoke_subagent tool result');

  // The subagent calls generate_image on its own stepIdx 2: it gets reviewed
  // under the chat's policy with a distinct toolUseId rather than colliding
  // with main step 2 or being rejected as another chat.
  const imageCall = h.session.reviewToolCall({
    conversationId: subagentId,
    stepIdx: 2,
    toolCall: { name: 'generate_image', args: { Prompt: 'Lighthouse at dusk', ImageName: 'cover.png' } },
  }, signal);
  await until(() => h.ws.events('permission').length === 1, 'image generation card');
  const imageCard = h.ws.events('permission')[0]!;
  assert.equal(imageCard.name, 'generate_image');
  assert.notEqual(imageCard.toolUseId, h.ws.events('tool')[0]!.id, 'subagent step ids do not collide with main steps');
  h.ws.client({ t: 'permission-reply', id: imageCard.id, allow: true });
  assert.deepEqual(await imageCall, { decision: 'allow' });

  // Subagent tool steps on stdout also keep distinct tool ids from main step 2.
  proc.emitEvent({
    event: 'step_update',
    step_update: {
      conversation_id: subagentId,
      step_index: 2,
      state: 'DONE',
      step_type: 'tool',
      tool_info: { name: 'generate_image', parameters: { ImageName: 'cover.png' }, output: '/tmp/cover.png' },
    },
  });
  await until(() => h.ws.events('tool').length === 2, 'subagent tool event');
  assert.equal(h.ws.events('tool')[1]!.id, imageCard.toolUseId);

  // Subagent calls still obey project read/write/protected/Plan rules.
  assert.deepEqual(await h.session.reviewToolCall({
    conversationId: subagentId,
    stepIdx: 3,
    toolCall: { name: 'view_file', args: { AbsolutePath: path.join(h.folder, 'brief.md') } },
  }, signal), { decision: 'allow' });
  assert.equal((await h.session.reviewToolCall({
    conversationId: subagentId,
    stepIdx: 4,
    toolCall: { name: 'write_to_file', args: { TargetFile: path.join(h.folder, '.git', 'hooks', 'pre-commit') } },
  }, signal)).decision, 'deny', 'subagents cannot write protected directories');

  // Hook lineage (parentConversationId / rootConversationId) admits children and grandchildren.
  const grandchildId = 'sub-grandchild-1';
  assert.deepEqual(await h.session.reviewToolCall({
    conversationId: grandchildId,
    parentConversationId: subagentId,
    stepIdx: 1,
    toolCall: { name: 'view_file', args: { AbsolutePath: path.join(h.folder, 'brief.md') } },
  }, signal), { decision: 'allow' });

  // Streamed child steps admit that subagent too.
  proc.emitEvent({
    event: 'step_update',
    step_update: { conversation_id: 'sub-stream-1', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '' },
  });
  await until(() => true, 'tick');
  assert.deepEqual(await h.session.reviewToolCall({
    conversationId: 'sub-stream-1',
    stepIdx: 2,
    toolCall: { name: 'view_file', args: { AbsolutePath: path.join(h.folder, 'brief.md') } },
  }, signal), { decision: 'allow' });

  // Approved send_message registers its recipient (e.g. after resuming a chat),
  // while a declined send_message never authorizes an unknown conversation.
  const declinedSend = h.session.reviewToolCall({
    conversationId: 'conv-1',
    stepIdx: 5,
    toolCall: { name: 'send_message', args: { Recipient: 'unapproved-sub', Message: 'hi' } },
  }, signal);
  await until(() => h.ws.events('permission').length === 2, 'declined send_message card');
  h.ws.client({ t: 'permission-reply', id: h.ws.events('permission')[1]!.id, allow: false });
  assert.equal((await declinedSend).decision, 'deny');
  assert.equal((await h.session.reviewToolCall({
    conversationId: 'unapproved-sub',
    stepIdx: 1,
    toolCall: { name: 'view_file', args: { AbsolutePath: path.join(h.folder, 'brief.md') } },
  }, signal)).decision, 'deny');

  const approvedSend = h.session.reviewToolCall({
    conversationId: 'conv-1',
    stepIdx: 6,
    toolCall: { name: 'send_message', args: { Recipient: 'resumed-sub-1', Message: 'continue' } },
  }, signal);
  await until(() => h.ws.events('permission').length === 3, 'approved send_message card');
  h.ws.client({ t: 'permission-reply', id: h.ws.events('permission')[2]!.id, allow: true });
  assert.deepEqual(await approvedSend, { decision: 'allow' });
  assert.deepEqual(await h.session.reviewToolCall({
    conversationId: 'resumed-sub-1',
    stepIdx: 1,
    toolCall: { name: 'view_file', args: { AbsolutePath: path.join(h.folder, 'brief.md') } },
  }, signal), { decision: 'allow' });

  // Sibling parent transcript fallback verifies a subagent spawned in an earlier
  // turn/process, while ignoring ids that only appear in user prompts or file reads.
  const brainRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-brain-'));
  t.after(() => fs.rmSync(brainRoot, { recursive: true, force: true }));
  const parentLogDir = path.join(brainRoot, 'conv-1', '.system_generated', 'logs');
  fs.mkdirSync(parentLogDir, { recursive: true });
  fs.writeFileSync(path.join(parentLogDir, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'spoofed-from-prompt' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'view_file', args: { AbsolutePath: '/tmp/notes.md' } },
        { name: 'invoke_subagent', args: { TypeName: 'image-generator' } },
      ],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'spoofed-from-view-file' }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'Subagent started (conversationId: sub-from-transcript)' }),
  ].join('\n'));
  const transcriptFor = (id: string) => path.join(brainRoot, id, '.system_generated', 'logs', 'transcript.jsonl');
  assert.deepEqual(await h.session.reviewToolCall({
    conversationId: 'sub-from-transcript',
    transcriptPath: transcriptFor('sub-from-transcript'),
    stepIdx: 1,
    toolCall: { name: 'view_file', args: { AbsolutePath: path.join(h.folder, 'brief.md') } },
  }, signal), { decision: 'allow' });
  for (const spoofed of ['spoofed-from-prompt', 'spoofed-from-view-file', 'unrelated-conv']) {
    assert.equal((await h.session.reviewToolCall({
      conversationId: spoofed,
      transcriptPath: transcriptFor(spoofed),
      stepIdx: 1,
      toolCall: { name: 'view_file', args: { AbsolutePath: path.join(h.folder, 'brief.md') } },
    }, signal)).decision, 'deny', `${spoofed} must stay refused`);
  }

  // Turbo mode allows subagent generation tools without asking while still blocking protected directories.
  h.ws.client({ t: 'set-mode', mode: 'turbo' });
  assert.deepEqual(await h.session.reviewToolCall({
    conversationId: subagentId,
    stepIdx: 5,
    toolCall: { name: 'generate_image', args: { Prompt: 'Sketch' } },
  }, signal), { decision: 'allow' });
  assert.equal((await h.session.reviewToolCall({
    conversationId: subagentId,
    stepIdx: 6,
    toolCall: { name: 'write_to_file', args: { TargetFile: path.join(h.folder, '.git', 'hooks', 'pre-commit') } },
  }, signal)).decision, 'deny');
});

test('the hook route refuses a chat it does not know and leaves other runtimes\' runs to their own rules', async (t) => {
  const app = express();
  app.use(express.json());
  mount(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  registerAttributedAgentSession('codex-session', { agentId: 'codex', windowId: 'w', boundFolder: () => null, turnInFlight: () => true });
  t.after(() => { unregisterAttributedAgentSession('codex-session'); server.close(); });
  const ask = async (session?: string): Promise<Record<string, unknown>> => {
    const response = await fetch(`http://127.0.0.1:${port}/api/agent/antigravity/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(session ? { 'x-stashbase-agent-session-id': session } : {}) },
      body: JSON.stringify({ toolCall: { name: 'run_command', args: {} } }),
    });
    return await response.json() as Record<string, unknown>;
  };
  assert.equal((await ask()).decision, 'deny');
  assert.equal((await ask('ended-session')).decision, 'deny');
  assert.deepEqual(await ask('codex-session'), { decision: 'allow' });
});

test('antigravity history preserves existing bytes on transient read errors, corruption, and ownership mismatch, and deduplicates retries', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-hist-'));
  const historyDir = path.join(root, 'history');
  const folderA = path.join(root, 'project-a');
  const folderB = path.join(root, 'project-b');
  fs.mkdirSync(folderA, { recursive: true });
  fs.mkdirSync(folderB, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let failNextRead = false;
  const store = createAntigravityHistoryStore(historyDir, {
    readFileSync: (file, encoding) => {
      if (failNextRead) {
        failNextRead = false;
        throw Object.assign(new Error('transient disk read failure'), { code: 'EIO' });
      }
      return fs.readFileSync(file, encoding);
    },
  });

  // 1. First creation + manual rename.
  await store.appendTurn('conv-safe', folderA, [
    { kind: 'user', id: 'u1', text: 'first prompt' },
    { kind: 'assistant', id: 'a1', text: 'first reply' },
  ], 'First title');
  await store.actions().rename('conv-safe', 'Manual Title', folderA);

  const file = path.join(historyDir, 'conv-safe.json');
  const beforeEio = fs.readFileSync(file);

  // 2. Transient EIO during append must reject and leave bytes unchanged.
  const turn2 = [
    { kind: 'user' as const, id: 'u2', text: 'second prompt' },
    { kind: 'assistant' as const, id: 'a2', text: 'second reply' },
  ];
  failNextRead = true;
  await assert.rejects(() => store.appendTurn('conv-safe', folderA, turn2), { code: 'EIO' });
  assert.deepEqual(fs.readFileSync(file), beforeEio);

  // 3. Recovery retry appends turn 2 in order, preserves manual title, and is idempotent.
  await store.appendTurn('conv-safe', folderA, turn2);
  await store.appendTurn('conv-safe', folderA, turn2);
  const afterRecovery = await store.actions().messages('conv-safe', folderA) as Array<{ id: string }>;
  assert.deepEqual(afterRecovery.map((b) => b.id), ['u1', 'a1', 'u2', 'a2']);
  assert.equal(store.title('conv-safe'), 'Manual Title');

  // 4. Wrong folder mismatch must reject without overwriting.
  const beforeMismatch = fs.readFileSync(file);
  await assert.rejects(
    () => store.appendTurn('conv-safe', folderB, [{ kind: 'user', id: 'u3', text: 'wrong folder' }]),
    /another project/,
  );
  assert.deepEqual(fs.readFileSync(file), beforeMismatch);

  // 5. Corrupt JSON & id mismatch must reject without overwriting, while list() stays tolerant.
  const corruptFile = path.join(historyDir, 'conv-corrupt.json');
  fs.writeFileSync(corruptFile, '{not-json', 'utf8');
  await assert.rejects(
    () => store.appendTurn('conv-corrupt', folderA, [{ kind: 'user', id: 'u1', text: 'x' }]),
    /Corrupt/,
  );
  assert.equal(fs.readFileSync(corruptFile, 'utf8'), '{not-json');

  const wrongIdFile = path.join(historyDir, 'conv-wrong-id.json');
  const wrongIdRaw = JSON.stringify({ version: 1, id: 'other-id', folder: folderA, title: 'x', createdAt: 1, updatedAt: 1, blocks: [] });
  fs.writeFileSync(wrongIdFile, wrongIdRaw, 'utf8');
  await assert.rejects(
    () => store.appendTurn('conv-wrong-id', folderA, [{ kind: 'user', id: 'u1', text: 'x' }]),
    /mismatch/,
  );
  assert.equal(fs.readFileSync(wrongIdFile, 'utf8'), wrongIdRaw);

  const listed = await store.actions().list(folderA) as Array<{ id: string }>;
  assert.equal(listed.some((row) => row.id === 'conv-safe'), true);
});

test('Antigravity records a stopped notice and cancelled tool in history when a turn is interrupted', async (t) => {
  const h = harness(t);
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  const proc = await startTurn(h, 'Read notes', 'conv-stop');
  proc.emitEvent({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-stop',
      step_index: 1,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_info: { name: 'view_file', parameters: { path: 'notes.md' } },
    },
  });
  await until(() => h.ws.events('tool').length === 1, 'tool started');
  h.ws.client({ t: 'interrupt' });
  proc.emitEvent({ event: 'result', result: { conversation_id: 'conv-stop', status: 'CANCELED' } });
  await until(() => h.ws.events('turn-end').length === 1, 'turn settled');
  const actions = h.history.actions();
  for (let attempt = 0; attempt < 40 && (await actions.list(h.folder)).length === 0; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const replayed = await actions.messages('conv-stop', h.folder) as Array<{ kind: string; status?: string; text?: string }>;
  assert.deepEqual(
    replayed.map((block) => [block.kind, block.status ?? block.text]),
    [
      ['user', 'Read notes'],
      ['tool', 'cancelled'],
      ['notice', 'Stopped.'],
    ],
  );
});

test('Antigravity records cancelled in-flight tools and a stopped notice when closed mid-turn', async (t) => {
  const h = harness(t);
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  const proc = await startTurn(h, 'Check git log', 'conv-dispose');
  proc.emitEvent({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-dispose',
      step_index: 1,
      state: 'DONE',
      step_type: 'tool',
      tool_info: { name: 'run_command', parameters: { CommandLine: 'git log -n 1' }, output: 'abc123' },
    },
  });
  proc.emitEvent({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-dispose',
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_info: { name: 'view_file', parameters: { path: 'notes.md' } },
    },
  });
  await until(() => h.ws.events('tool').length === 2, 'two tools started');
  h.session.dispose();

  const actions = h.history.actions();
  for (let attempt = 0; attempt < 40 && (await actions.list(h.folder)).length === 0; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const replayed = await actions.messages('conv-dispose', h.folder) as Array<{ kind: string; status?: string; text?: string }>;
  assert.deepEqual(
    replayed.map((block) => [block.kind, block.status ?? block.text]),
    [
      ['user', 'Check git log'],
      ['tool', 'done'],
      ['tool', 'cancelled'],
      ['notice', 'Stopped before finishing.'],
    ],
  );
});

test('Antigravity history replay appends a stopped notice for incomplete turns without duplicating existing notices', async (t) => {
  const h = harness(t);
  const actions = h.history.actions();

  // Turn 1 stopped right after a completed tool; turn 2 completed; turn 3 stopped after partial text + tool; turn 4 already carries a notice.
  await h.history.appendTurn('conv-replay-stopped', h.folder, [
    { kind: 'user', id: 'u1', text: 'Did he use it again?' },
    { kind: 'tool', id: 't1', name: 'Bash', input: { command: 'rg foo' }, status: 'done', result: 'ok' },
    { kind: 'user', id: 'u2', text: 'Next question' },
    { kind: 'assistant', id: 'a2', text: 'Completed answer.' },
    { kind: 'user', id: 'u3', text: 'Check logs' },
    { kind: 'assistant', id: 'a3', text: 'Let me check.' },
    { kind: 'tool', id: 't3', name: 'Bash', input: { command: 'ls' }, status: 'done' },
    { kind: 'user', id: 'u4', text: 'Explicit stop' },
    { kind: 'tool', id: 't4', name: 'Bash', input: { command: 'pwd' }, status: 'cancelled' },
    { kind: 'notice', id: 'n4', text: 'Stopped.' },
  ]);

  const replayed = await actions.messages('conv-replay-stopped', h.folder) as Array<{ kind: string; status?: string; text?: string }>;
  assert.deepEqual(
    replayed.map((block) => [block.kind, block.status ?? block.text]),
    [
      ['user', 'Did he use it again?'],
      ['tool', 'done'],
      ['notice', 'Stopped before finishing.'],
      ['user', 'Next question'],
      ['assistant', 'Completed answer.'],
      ['user', 'Check logs'],
      ['assistant', 'Let me check.'],
      ['tool', 'done'],
      ['notice', 'Stopped before finishing.'],
      ['user', 'Explicit stop'],
      ['tool', 'cancelled'],
      ['notice', 'Stopped.'],
    ],
  );
});
