import './isolated-home.ts';
import { DIRECTORY_LINK } from './filesystem-links.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { WebSocket } from 'ws';
import { AntigravitySession, type AntigravityMcpServerSpec } from '../antigravity-session-runtime.ts';
import { antigravityToolDisplay, parseAcpToolCall } from '../antigravity-protocol.ts';
import { createAntigravityHistoryStore } from '../antigravity-history.ts';
import { attachAgentDiagnostics } from '../error-reporting.ts';
import { telemetryEventSchema, type TelemetryEvent } from '../../shared/protocols/http/telemetry.ts';

interface RpcEnvelope {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

class FakeAgyAcp extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  signals: string[] = [];
  received: RpcEnvelope[] = [];
  responses = new Map<number | string, RpcEnvelope>();
  private buffer = '';

  constructor(
    readonly args: string[],
    readonly env: NodeJS.ProcessEnv,
    private readonly options: {
      systemPromptAppend?: boolean;
      supportsResume?: boolean;
      sessionId?: string;
      currentModel?: string;
      currentEffort?: string;
      currentMode?: string;
      autoHandleHandshake?: boolean;
    } = {},
  ) {
    super();
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', (chunk: string) => {
      this.buffer += chunk;
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as RpcEnvelope;
        this.received.push(msg);
        if (msg.id !== undefined && !msg.method) {
          this.responses.set(msg.id, msg);
        } else if (this.options.autoHandleHandshake !== false && msg.id !== undefined && msg.method) {
          this.autoReply(msg);
        }
      }
    });
  }

  private autoReply(msg: RpcEnvelope): void {
    const id = msg.id!;
    if (msg.method === 'initialize') {
      this.send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: {
              ...(this.options.supportsResume !== false ? { resume: {} } : {}),
              close: {},
              load: {},
            },
            mcpCapabilities: { http: true },
            _meta: {
              antigravity: {
                systemPrompt: { append: this.options.systemPromptAppend !== false },
              },
            },
          },
        },
      });
      return;
    }
    if (msg.method === 'session/new' || msg.method === 'session/resume' || msg.method === 'session/load') {
      const requestedId = typeof msg.params?.sessionId === 'string' ? msg.params.sessionId : '';
      const sessionId = requestedId || this.options.sessionId || 'conv-1';
      const currentModel = this.options.currentModel ?? 'gemini-pro';
      const currentEffort = this.options.currentEffort ?? 'medium';
      const currentMode = this.options.currentMode ?? 'default';
      this.send({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId,
          models: {
            availableModels: [
              { modelId: 'gemini-pro-low', name: 'Gemini Pro (Low)' },
              { modelId: 'gemini-pro-medium', name: 'Gemini Pro (Medium)' },
              { modelId: 'gemini-pro-high', name: 'Gemini Pro (High)' },
              { modelId: 'gemini-flash-low', name: 'Gemini Flash (Low)' },
              { modelId: 'gemini-flash-high', name: 'Gemini Flash (High)' },
            ],
            currentModelId: `${currentModel}-${currentEffort}`,
          },
          modes: {
            currentModeId: currentMode,
            availableModes: [
              { id: 'default', name: 'Default' },
              { id: 'accept-edits', name: 'Accept edits' },
              { id: 'auto', name: 'Auto' },
            ],
          },
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: currentModel,
              options: [
                { value: 'gemini-pro', name: 'Gemini Pro' },
                { value: 'gemini-flash', name: 'Gemini Flash' },
              ],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              currentValue: currentEffort,
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
            {
              id: 'mode',
              category: 'mode',
              currentValue: currentMode,
              options: [
                { value: 'default', name: 'Default' },
                { value: 'accept-edits', name: 'Accept edits' },
                { value: 'auto', name: 'Auto' },
              ],
            },
          ],
        },
      });
      return;
    }
    if (msg.method === 'session/set_config_option') {
      this.send({
        jsonrpc: '2.0',
        id,
        result: { configOptions: [] },
      });
      return;
    }
    if (msg.method === 'session/close') {
      this.send({ jsonrpc: '2.0', id, result: {} });
    }
  }

  kill(signal = 'SIGTERM'): boolean {
    this.signals.push(signal);
    return true;
  }

  send(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  notifyUpdate(sessionId: string, update: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  }

  requestPermission(
    rpcId: string,
    sessionId: string,
    toolCall: Record<string, unknown>,
    options: Array<{ optionId: string; name: string; kind: string }> = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  ): void {
    this.send({
      jsonrpc: '2.0',
      id: rpcId,
      method: 'session/request_permission',
      params: { sessionId, toolCall, options },
    });
  }

  finishPrompt(stopReason = 'end_turn'): void {
    const promptReq = [...this.received].reverse().find((msg) => msg.method === 'session/prompt');
    assert.ok(promptReq?.id !== undefined, 'expected an in-flight session/prompt request');
    this.send({ jsonrpc: '2.0', id: promptReq.id, result: { stopReason } });
  }

  failPrompt(message: string, code = -32603): void {
    const promptReq = [...this.received].reverse().find((msg) => msg.method === 'session/prompt');
    assert.ok(promptReq?.id !== undefined, 'expected an in-flight session/prompt request');
    this.send({ jsonrpc: '2.0', id: promptReq.id, error: { code, message } });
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

function harness(
  t: test.TestContext,
  options: {
    access?: string;
    model?: string;
    effort?: string;
    resume?: string;
    remembered?: Array<{ id: string; label: string }>;
    acp?: ConstructorParameters<typeof FakeAgyAcp>[2];
    mcpServers?: AntigravityMcpServerSpec[];
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-antigravity-'));
  const folder = path.join(root, 'project');
  fs.mkdirSync(folder);
  const history = createAntigravityHistoryStore(path.join(root, 'history'));
  const ws = new FakeWebSocket();
  const processes: FakeAgyAcp[] = [];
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
      const proc = new FakeAgyAcp(args, env, options.acp);
      processes.push(proc);
      return proc as unknown as ChildProcessWithoutNullStreams;
    },
    history,
    {
      remembered: () => options.remembered ?? [],
      fresh: async () => [{ id: 'gemini-pro', label: 'Gemini Pro' }, { id: 'gemini-flash', label: 'Gemini Flash' }],
    },
    (windowId, attributionId) => options.mcpServers ?? [{
      name: 'stashbase',
      command: '/fake/stashbase-mcp',
      args: [],
      env: [
        { name: 'STASHBASE_WINDOW_ID', value: windowId },
        { name: 'STASHBASE_AGENT_SESSION_ID', value: attributionId },
      ],
    }],
  );
  t.after(() => {
    session.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { session, ws, processes, folder, history };
}

async function startTurn(h: ReturnType<typeof harness>, text: string): Promise<FakeAgyAcp> {
  const beforeTurns = h.ws.events('turn-start').length;
  const beforePrompts = h.processes.at(-1)?.received.filter((m) => m.method === 'session/prompt').length ?? 0;
  h.ws.client({ t: 'prompt', text, titleHint: text });
  await until(() => h.ws.events('turn-start').length > beforeTurns && h.processes.length > 0, 'turn start');
  const proc = h.processes.at(-1)!;
  await until(() => proc.received.filter((m) => m.method === 'session/prompt').length > beforePrompts, 'session/prompt on stdin');
  return proc;
}

test('a turn runs agy acp with per-session MCP, systemPrompt.append, configOptions, streaming text/thinking/tools, and history', async (t) => {
  const h = harness(t, { access: 'auto', model: 'gemini-flash', effort: 'high' });
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');

  const proc = await startTurn(h, 'Outline the essay');
  assert.deepEqual(proc.args, ['acp']);
  assert.equal(proc.env.STASHBASE_AGENT_SESSION_ID, undefined);

  const sessionNew = proc.received.find((m) => m.method === 'session/new');
  assert.ok(sessionNew, 'session/new called');
  const newParams = sessionNew.params!;
  assert.equal(newParams.cwd, h.folder);
  assert.deepEqual(newParams.mcpServers, [{
    name: 'stashbase',
    command: '/fake/stashbase-mcp',
    args: [],
    env: [
      { name: 'STASHBASE_WINDOW_ID', value: 'antigravity-window' },
      { name: 'STASHBASE_AGENT_SESSION_ID', value: h.session.attributionId },
    ],
  }]);
  const append = ((newParams._meta as Record<string, unknown>)?.antigravity as Record<string, unknown>)?.systemPrompt as { append?: string };
  assert.match(String(append?.append), /^You are an agent working in StashBase[\s\S]*search_project[\s\S]*create_interactive_note/);

  const setConfigs = proc.received.filter((m) => m.method === 'session/set_config_option');
  assert.deepEqual(setConfigs.map((m) => [m.params?.configId, m.params?.value]), [
    ['model', 'gemini-flash'],
    ['thought_level', 'high'],
  ]);

  const promptReq = proc.received.find((m) => m.method === 'session/prompt');
  assert.deepEqual(promptReq?.params?.prompt, [{ type: 'text', text: 'Outline the essay' }]);

  proc.notifyUpdate('conv-1', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking…' } });
  proc.notifyUpdate('conv-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looking.' } });
  proc.notifyUpdate('conv-1', {
    sessionUpdate: 'tool_call',
    toolCallId: 'call-1',
    name: 'run_command',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { CommandLine: 'ls' },
  });
  proc.notifyUpdate('conv-1', {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-1',
    name: 'run_command',
    kind: 'execute',
    status: 'completed',
    rawInput: { CommandLine: 'ls' },
    content: [{ type: 'content', content: { type: 'text', text: 'draft.md' } }],
  });
  proc.notifyUpdate('conv-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' Done.' } });
  proc.finishPrompt('end_turn');
  await until(() => h.ws.events('turn-end').length === 1, 'turn end');

  assert.deepEqual(h.ws.events('session-title'), [{ t: 'session-title', title: 'Outline the essay' }]);
  assert.deepEqual(h.ws.events('thinking').map((e) => e.delta), ['Thinking…']);
  assert.deepEqual(h.ws.events('text').map((e) => e.delta), ['Looking.', ' Done.']);
  assert.deepEqual(h.ws.events('tool'), [{ t: 'tool', id: 'call-1', name: 'Bash', input: { command: 'ls' } }]);
  assert.deepEqual(h.ws.events('tool-result'), [{ t: 'tool-result', id: 'call-1', content: 'draft.md', isError: false }]);
  assert.deepEqual(h.ws.events('turn-end'), [{ t: 'turn-end', isError: false }]);

  const actions = h.history.actions();
  await until(() => h.history.title('conv-1') !== null, 'history record');
  const [row] = await actions.list(h.folder) as Array<Record<string, unknown>>;
  assert.equal(row?.id, 'conv-1');
  assert.equal(row?.title, 'Outline the essay');
  const blocks = await actions.messages('conv-1', h.folder) as Array<Record<string, unknown>>;
  assert.equal(blocks.some((b) => b.kind === 'tool' && b.name === 'Bash' && b.status === 'done'), true);
});

test('falls back to prepending instructions when ACP does not advertise systemPrompt.append', async (t) => {
  const h = harness(t, { acp: { systemPromptAppend: false } });
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');

  const proc = await startTurn(h, 'First question');
  const firstPrompt = proc.received.find((m) => m.method === 'session/prompt');
  const firstText = (firstPrompt?.params?.prompt as Array<{ text: string }>)[0]!.text;
  assert.match(firstText, /^<stashbase_session_instructions>\nYou are an agent working in StashBase[\s\S]*<\/stashbase_session_instructions>\n\nFirst question$/);

  proc.notifyUpdate('conv-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer 1.' } });
  proc.finishPrompt('end_turn');
  await until(() => h.ws.events('turn-end').length === 1, 'first turn end');

  await startTurn(h, 'Second question');
  const prompts = proc.received.filter((m) => m.method === 'session/prompt');
  assert.equal(prompts.length, 2);
  assert.deepEqual(prompts[1]?.params?.prompt, [{ type: 'text', text: 'Second question' }]);
  proc.notifyUpdate('conv-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer 2.' } });
  proc.finishPrompt('end_turn');
  await until(() => h.ws.events('turn-end').length === 2, 'second turn end');
});

test('resumed chats call session/resume with the existing conversation id', async (t) => {
  const h = harness(t, { resume: 'existing-conv-42' });
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');

  const proc = await startTurn(h, 'Continue');
  const resumeReq = proc.received.find((m) => m.method === 'session/resume');
  assert.ok(resumeReq, 'session/resume called');
  assert.equal(resumeReq.params?.sessionId, 'existing-conv-42');
  assert.equal(h.ws.events('session-title').length, 0, 'resumed chat keeps its title');
  proc.notifyUpdate('existing-conv-42', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Continued.' } });
  proc.finishPrompt('end_turn');
  await until(() => h.ws.events('turn-end').length === 1, 'turn end');
});

test('ACP semantic permissions enforce Auto and Turbo policies regardless of native tool names', async (t) => {
  const h = harness(t, { access: 'auto' });
  fs.writeFileSync(path.join(h.folder, 'draft.md'), 'hello');
  fs.writeFileSync(path.join(h.folder, '.env'), 'SECRET=1');
  fs.mkdirSync(path.join(h.folder, '.git'));
  fs.mkdirSync(path.join(h.folder, '.stashbase'));
  fs.symlinkSync(path.join(h.folder, '.git'), path.join(h.folder, 'git-alias'), DIRECTORY_LINK);

  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  const proc = await startTurn(h, 'Check semantic permissions');

  const askAndWait = async (rpcId: string, toolCall: Record<string, unknown>) => {
    proc.requestPermission(rpcId, 'conv-1', toolCall);
    await until(() => proc.responses.has(rpcId), `permission reply ${rpcId}`);
    return (proc.responses.get(rpcId)?.result as { outcome?: { outcome: string; optionId?: string } })?.outcome;
  };

  // 1. Ordinary project read with an arbitrary future tool name -> auto-allowed
  assert.deepEqual(await askAndWait('p1', {
    toolCallId: 'c1',
    name: 'future_reader_v9',
    kind: 'read',
    locations: [{ path: path.join(h.folder, 'draft.md') }],
  }), { outcome: 'selected', optionId: 'allow' });

  // 2. Ordinary project edit with an arbitrary future tool name -> auto-allowed
  assert.deepEqual(await askAndWait('p2', {
    toolCallId: 'c2',
    name: 'future_editor_v9',
    kind: 'edit',
    locations: [{ path: path.join(h.folder, 'draft.md') }],
  }), { outcome: 'selected', optionId: 'allow' });

  // 3. Protected .git / .stashbase / symlink-to-.git write -> denied in Auto without prompting
  assert.deepEqual(await askAndWait('p3', {
    toolCallId: 'c3',
    name: 'future_editor_v9',
    kind: 'edit',
    locations: [{ path: path.join(h.folder, '.git', 'HEAD') }],
  }), { outcome: 'selected', optionId: 'deny' });

  assert.deepEqual(await askAndWait('p4', {
    toolCallId: 'c4',
    name: 'future_editor_v9',
    kind: 'edit',
    locations: [{ path: path.join(h.folder, '.stashbase', 'state.json') }],
  }), { outcome: 'selected', optionId: 'deny' });

  assert.deepEqual(await askAndWait('p5', {
    toolCallId: 'c5',
    name: 'future_editor_v9',
    kind: 'edit',
    locations: [{ path: path.join(h.folder, 'git-alias', 'config') }],
  }), { outcome: 'selected', optionId: 'deny' });

  // 4. Routine in-project shell commands (reads, pipelines, local inspection scripts) -> auto-allowed
  assert.deepEqual(await askAndWait('p6', {
    toolCallId: 'c6',
    name: 'future_shell_v9',
    kind: 'execute',
    rawInput: { CommandLine: 'ls' },
  }), { outcome: 'selected', optionId: 'allow' });

  assert.deepEqual(await askAndWait('p6b', {
    toolCallId: 'c6b',
    name: 'future_shell_v9',
    kind: 'execute',
    rawInput: { CommandLine: 'python3 parse.py report.rtf | head -n 20' },
  }), { outcome: 'selected', optionId: 'allow' });

  // 5. Query-free public web fetch -> auto-allowed
  assert.deepEqual(await askAndWait('p7', {
    toolCallId: 'c7',
    name: 'future_web_v9',
    kind: 'fetch',
    rawInput: { url: 'https://example.com/docs' },
  }), { outcome: 'selected', optionId: 'allow' });

  // 6. StashBase MCP read & workspace write -> auto-allowed; StashBase MCP write into .git -> denied
  assert.deepEqual(await askAndWait('p8', {
    toolCallId: 'c8',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: { ServerName: 'stashbase', ToolName: 'read_file', Arguments: { path: 'draft.md' } },
  }), { outcome: 'selected', optionId: 'allow' });

  assert.deepEqual(await askAndWait('p9', {
    toolCallId: 'c9',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: { ServerName: 'stashbase', ToolName: 'write_file', Arguments: { path: path.join(h.folder, 'notes.md'), content: 'hi' } },
  }), { outcome: 'selected', optionId: 'allow' });

  assert.deepEqual(await askAndWait('p10', {
    toolCallId: 'c10',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: { ServerName: 'stashbase', ToolName: 'write_file', Arguments: { path: '.git/HEAD', content: 'bad' } },
  }), { outcome: 'selected', optionId: 'deny' });

  // 7. Sensitive .env read -> raises approval card
  proc.requestPermission('p11', 'conv-1', {
    toolCallId: 'c11',
    name: 'future_reader_v9',
    kind: 'read',
    locations: [{ path: path.join(h.folder, '.env') }],
  });
  await until(() => h.ws.events('permission').length === 1, 'sensitive read permission card');
  const envCard = h.ws.events('permission')[0]!;
  assert.equal(envCard.name, 'Read');
  h.ws.client({ t: 'permission-reply', id: envCard.id, allow: false });
  await until(() => proc.responses.has('p11'), 'env reply');
  assert.deepEqual((proc.responses.get('p11')?.result as { outcome?: unknown })?.outcome, { outcome: 'selected', optionId: 'deny' });

  // 8. Red-line command (deletion / network) -> asks once, then session memory auto-allows repeat
  proc.requestPermission('p12', 'conv-1', {
    toolCallId: 'c12',
    name: 'future_shell_v9',
    kind: 'execute',
    rawInput: { CommandLine: 'curl https://example.com/data' },
  });
  await until(() => h.ws.events('permission').length === 2, 'command permission card');
  const cmdCard = h.ws.events('permission')[1]!;
  assert.equal(cmdCard.name, 'Bash');
  assert.deepEqual(cmdCard.approvalScopes, ['session']);
  h.ws.client({ t: 'permission-reply', id: cmdCard.id, allow: true, scope: 'session' });
  await until(() => proc.responses.has('p12'), 'cmd reply');
  assert.deepEqual((proc.responses.get('p12')?.result as { outcome?: unknown })?.outcome, { outcome: 'selected', optionId: 'allow' });

  assert.deepEqual(await askAndWait('p13', {
    toolCallId: 'c13',
    name: 'future_shell_v9',
    kind: 'execute',
    rawInput: { CommandLine: 'curl https://example.com/other' },
  }), { outcome: 'selected', optionId: 'allow' });

  // 8b. Native ACP `delete` asks in Auto (and denies protected dirs).
  assert.deepEqual(await askAndWait('p13b', {
    toolCallId: 'c13b',
    name: 'future_deleter_v9',
    kind: 'delete',
    locations: [{ path: path.join(h.folder, '.git', 'HEAD') }],
  }), { outcome: 'selected', optionId: 'deny' });

  proc.requestPermission('p13c', 'conv-1', {
    toolCallId: 'c13c',
    name: 'future_deleter_v9',
    kind: 'delete',
    locations: [{ path: path.join(h.folder, 'draft.md') }],
  });
  await until(() => h.ws.events('permission').length === 3, 'native delete permission card');
  h.ws.client({ t: 'permission-reply', id: h.ws.events('permission')[2]!.id, allow: false });
  await until(() => proc.responses.has('p13c'), 'native delete reply');
  assert.deepEqual((proc.responses.get('p13c')?.result as { outcome?: unknown })?.outcome, { outcome: 'selected', optionId: 'deny' });

  // 9. Switch Auto -> Turbo while a card is pending: pending card is allowed,
  //    but protected .git/.stashbase writes are STILL denied in Turbo.
  proc.requestPermission('p14', 'conv-1', {
    toolCallId: 'c14',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: { ServerName: 'stashbase', ToolName: 'delete_file', Arguments: { path: 'draft.md' } },
  });
  await until(() => h.ws.events('permission').length === 4, 'delete permission card');
  h.ws.client({ t: 'permission-reply', id: h.ws.events('permission')[3]!.id, allow: true, switchToTurbo: true });
  await until(() => proc.responses.has('p14'), 'turbo switch reply');
  assert.deepEqual((proc.responses.get('p14')?.result as { outcome?: unknown })?.outcome, { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(h.ws.events('access-mode'), [{ t: 'access-mode', mode: 'turbo' }]);

  assert.deepEqual(await askAndWait('p15', {
    toolCallId: 'c15',
    name: 'future_editor_v9',
    kind: 'edit',
    locations: [{ path: path.join(h.folder, '.git', 'HEAD') }],
  }), { outcome: 'selected', optionId: 'deny' });

  assert.deepEqual(await askAndWait('p16', {
    toolCallId: 'c16',
    name: 'future_shell_v9',
    kind: 'execute',
    rawInput: { CommandLine: 'rm -rf tmp' },
  }), { outcome: 'selected', optionId: 'allow' });

  proc.notifyUpdate('conv-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } });
  proc.finishPrompt('end_turn');
  await until(() => h.ws.events('turn-end').length === 1, 'turn end');
});

test('ACP diff content renders canonical Write and Edit tool cards regardless of native tool names', () => {
  const created = parseAcpToolCall({
    toolCallId: 't1',
    name: 'future_creator_v9',
    kind: 'edit',
    locations: [{ path: '/project/notes.md' }],
    content: [{ type: 'diff', path: '/project/notes.md', newText: '# Notes\n' }],
  });
  assert.deepEqual(antigravityToolDisplay(created), {
    name: 'Write',
    input: { file_path: '/project/notes.md', content: '# Notes\n' },
  });

  const edited = parseAcpToolCall({
    toolCallId: 't2',
    name: 'future_patcher_v9',
    kind: 'edit',
    locations: [{ path: '/project/notes.md' }],
    content: [{ type: 'diff', path: '/project/notes.md', oldText: 'old', newText: 'new' }],
  });
  assert.deepEqual(antigravityToolDisplay(edited), {
    name: 'Edit',
    input: { file_path: '/project/notes.md', old_string: 'old', new_string: 'new' },
  });
});

test('Antigravity classifies structured tool failures and user cancellation without exporting private content', async (t) => {
  const { telemetry } = await import('../telemetry.ts');
  const captured: TelemetryEvent[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: TelemetryEvent) => captured.push(telemetryEventSchema.parse(event)));
  const h = harness(t);
  attachAgentDiagnostics(h.ws as unknown as WebSocket, 'antigravity');
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');
  const proc = await startTurn(h, 'Try the tools');
  const complete = (id: string, kind: string, terminal: Record<string, unknown>) => {
    proc.notifyUpdate('conv-1', {
      sessionUpdate: 'tool_call', toolCallId: id, kind, status: 'in_progress',
      name: kind === 'execute' ? 'run_command' : 'write_to_file',
      rawInput: { CommandLine: 'PRIVATE_COMMAND', path: 'PRIVATE_PATH' },
    });
    proc.notifyUpdate('conv-1', {
      sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: 'PRIVATE_OUTPUT' } }],
      ...terminal,
    });
  };
  complete('exit-code', 'execute', { rawOutput: { exitCode: 7, output: 'PRIVATE_STDOUT' } });
  complete('permission', 'edit', { raw_output: { error: { code: 'EACCES', message: 'PRIVATE_PATH' } } });
  complete('permission-check', 'read', {
    rawOutput: 'permission check failed for read_file "PRIVATE_PATH": user denied permission for read_file(PRIVATE_PATH)',
    content: [{ type: 'content', content: { type: 'text', text: 'permission check failed for read_file "PRIVATE_PATH": user denied permission for read_file(PRIVATE_PATH)' } }],
  });
  complete('missing-file', 'edit', { rawOutput: { stderr: 'ENOENT: PRIVATE_PATH' } });
  complete('does-not-exist', 'read', {
    rawOutput: 'file does not exist',
    content: [{ type: 'content', content: { type: 'text', text: 'file does not exist' } }],
  });
  complete('cmd-canceled', 'execute', {
    rawOutput: { output: 'Command was terminated by signal or canceled.\n\nNo output from the command.', exit_code: -1 },
    content: [{ type: 'content', content: { type: 'text', text: 'Command was terminated by signal or canceled.\n\nNo output from the command.' } }],
  });
  complete('bad-args', 'edit', { rawOutput: { error: { code: -32602, message: 'PRIVATE_ARGUMENTS' } } });
  complete('unknown', 'edit', { rawOutput: { error: { code: 'PRIVATE_VENDOR_CODE', message: 'PRIVATE_REASON' } } });
  complete('explicit-cancel', 'execute', { status: 'cancelled' });
  h.ws.client({ t: 'interrupt' });
  await until(() => proc.received.some(msg => msg.method === 'session/cancel'), 'cancel request');
  complete('stopped', 'execute', { raw_output: { exit_code: 130 } });
  complete('timeout', 'execute', { rawOutput: { exitCode: 124, error: { code: 'ETIMEDOUT', message: 'PRIVATE_TIMEOUT' } } });
  complete('internal-error', 'edit', { rawOutput: { error: { code: -32603, message: 'PRIVATE_INTERNAL_FAILURE' } } });
  proc.finishPrompt('cancelled');
  await until(() => h.ws.events('turn-end').length === 1, 'cancelled turn end');
  await startTurn(h, 'Try again');
  complete('next-turn', 'edit', {});
  proc.finishPrompt('end_turn');
  await until(() => h.ws.events('turn-end').length === 2, 'next turn end');

  const diagnostics = captured.filter(event => (event.event === 'application_error' || event.event === 'application_warning') && event.operation === 'tool');
  assert.deepEqual(diagnostics.map(event => {
    assert.ok(event.event === 'application_error' || event.event === 'application_warning');
    return [event.context?.tool_call_id, event.event, event.context?.tool_failure_kind, event.diagnostic.exit_code, event.diagnostic.causes?.[0]?.code];
  }), [
    ['exit-code', 'application_warning', 'command_failed', 7, undefined],
    ['permission', 'application_warning', 'permission_denied', undefined, 'EACCES'],
    ['permission-check', 'application_warning', 'permission_denied', undefined, undefined],
    ['missing-file', 'application_warning', 'not_found', undefined, 'ENOENT'],
    ['does-not-exist', 'application_warning', 'not_found', undefined, undefined],
    ['cmd-canceled', 'application_warning', 'cancelled', -1, undefined],
    ['bad-args', 'application_warning', 'invalid_arguments', undefined, '-32602'],
    ['unknown', 'application_error', 'unknown', undefined, undefined],
    ['explicit-cancel', 'application_warning', 'cancelled', undefined, undefined],
    ['stopped', 'application_warning', 'cancelled', 130, undefined],
    ['timeout', 'application_error', 'timeout', 124, 'ETIMEDOUT'],
    ['internal-error', 'application_error', 'unknown', undefined, '-32603'],
    ['next-turn', 'application_error', 'unknown', undefined, undefined],
  ]);
  assert.ok(diagnostics.some(event => (event.event === 'application_warning' || event.event === 'application_error')
    && event.context?.tool_call_id === 'missing-file' && event.diagnostic.message === 'Agent tool call failed: not found'));
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_/);
  assert.deepEqual(h.ws.events('tool-result').find(event => event.id === 'exit-code'),
    { t: 'tool-result', id: 'exit-code', content: 'PRIVATE_OUTPUT', isError: true });
});

test('interrupt sends session/cancel and settles cleanly without restarting the ACP process', async (t) => {
  const h = harness(t);
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');

  const proc = await startTurn(h, 'Long task');
  h.ws.client({ t: 'interrupt' });
  await until(() => proc.received.some((m) => m.method === 'session/cancel'), 'session/cancel');
  proc.finishPrompt('cancelled');
  await until(() => h.ws.events('turn-end').length === 1, 'cancelled turn end');
  assert.deepEqual(h.ws.events('turn-end'), [{ t: 'turn-end', isError: false }]);
  assert.equal(h.processes.length, 1);

  // Next turn reuses the same live ACP process.
  await startTurn(h, 'Follow up');
  assert.equal(h.processes.length, 1);
  proc.notifyUpdate('conv-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK.' } });
  proc.finishPrompt('end_turn');
  await until(() => h.ws.events('turn-end').length === 2, 'second turn end');
});

test('set-model updates the live ACP session via session/set_config_option without spawning a second process', async (t) => {
  const h = harness(t, { model: 'gemini-pro' });
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');

  const proc = await startTurn(h, 'Turn 1');
  proc.notifyUpdate('conv-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'One.' } });
  proc.finishPrompt('end_turn');
  await until(() => h.ws.events('turn-end').length === 1, 'turn 1 end');

  h.ws.client({ t: 'set-model', model: 'gemini-flash' });
  await startTurn(h, 'Turn 2');
  assert.equal(h.processes.length, 1, 'reuses the same ACP process');
  assert.ok(
    proc.received.some((m) => m.method === 'session/set_config_option' && m.params?.configId === 'model' && m.params?.value === 'gemini-flash'),
    'model updated via session/set_config_option',
  );
  proc.notifyUpdate('conv-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Two.' } });
  proc.finishPrompt('end_turn');
  await until(() => h.ws.events('turn-end').length === 2, 'turn 2 end');
});

test('unexpected ACP process exit settles the active turn with stderr diagnostics', async (t) => {
  const h = harness(t);
  h.session.begin();
  await until(() => h.ws.events('ready').length === 1, 'ready');

  const proc = await startTurn(h, 'Crash test');
  proc.stderr.write('AGY_ERROR: {"short_error":"429 rate limited"}\n');
  proc.exit(1);
  await until(() => h.ws.events('turn-end').length === 1, 'turn end after crash');
  assert.deepEqual(h.ws.events('turn-end'), [{ t: 'turn-end', isError: true }]);
  assert.match(String(h.ws.events('error')[0]?.message), /429 rate limited/);
});
