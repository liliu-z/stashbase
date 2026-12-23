import './isolated-home.ts';
import { attachmentPdf } from './attachment-fixtures.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import type { WebSocket } from 'ws';
import { createOpencodeClient, type Event as LegacyEvent } from '@opencode-ai/sdk';
import type { EventPermissionAsked } from '@opencode-ai/sdk/v2/types';
import { blocksForMessage, openCodeHistoryActions, OpenCodeEventTranslator, OpenCodePanelSession } from '../opencode-agent.ts';
import { ensureMcpLauncher } from '../agent-mcp.ts';
import { agentProcessExitDiagnostic } from '../agent-process.ts';
import { waitForOpenCodeServer } from '../opencode-startup.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { HostedAgentBroker, type HostedAgentBrokerDependencies } from '../hosted-agent-broker.ts';
import {
  BUNDLED_OPENCODE_VERSION,
  buildOpenCodeConfig,
  bundledOpenCodeExecutable,
  openCodeRuntimeEnvironment,
  createOpenCodeSessionRuntime,
  stopOpenCodeRuntime,
  openCodeClient,
} from '../opencode-runtime.ts';
import { telemetry } from '../telemetry.ts';
import { telemetryEventSchema, type TelemetryEvent } from '../../shared/protocols/http/telemetry.ts';
import { readAppConfigStrict, setHostedAccountSession, writeAppConfigStrict } from '../app-config.ts';
import { DIRECTORY_LINK } from './filesystem-links.ts';

type Event = LegacyEvent | EventPermissionAsked;

/** Two hosted profiles, one under the id the rest of this smoke sends. */
const SMOKE_PROFILES = [
  { id: 'stashbase-agent-default', version: 4, displayName: 'Writer Fast', contextTokenLimit: 1_000_000, outputTokenLimit: 65_536, isDefault: true },
  { id: 'writer-pro', version: 9, displayName: 'Writer Pro', contextTokenLimit: 200_000, outputTokenLimit: 16_000, isDefault: false },
];

class PanelSocket extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  events: Array<{ t: string; id?: string }> = [];
  send(value: string): void {
    const event = JSON.parse(value);
    this.events.push(event);
    this.emit('server-event', event);
  }
  close(): void { this.readyState = 3; this.emit('close'); }
  waitFor(type: string, allowError = false): Promise<void> {
    return new Promise((resolve, reject) => {
      const listener = (event: { t: string; message?: string }) => {
        if ((event.t === 'error' && !allowError) || event.t === 'exit') {
          this.off('server-event', listener);
          reject(new Error(event.message ?? 'Panel exited'));
          return;
        }
        if (event.t !== type) return;
        this.off('server-event', listener);
        resolve();
      };
      this.on('server-event', listener);
    });
  }
  request(event: unknown): void { this.emit('message', Buffer.from(JSON.stringify(event))); }
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener has no TCP port');
  return address.port;
}

async function unusedPort(): Promise<number> {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test('packaged OpenCode resolves from the explicit resources path before dependency fallbacks', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-opencode-resource-'));
  const executable = path.join(temporaryRoot, 'opencode', 'opencode.exe');
  const previousResourcesRoot = process.env.STASHBASE_RESOURCES_PATH;
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, 'packaged runtime');
  process.env.STASHBASE_RESOURCES_PATH = temporaryRoot;

  try {
    assert.equal(bundledOpenCodeExecutable(), executable);
  } finally {
    if (previousResourcesRoot === undefined) delete process.env.STASHBASE_RESOURCES_PATH;
    else process.env.STASHBASE_RESOURCES_PATH = previousResourcesRoot;
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('pinned bundled OpenCode completes one SDK session against a fake compatible model gateway', {
  // Windows also runs the project-skill tool round trip in this fixture, and
  // slow CI runners (such as macos-15-intel) need headroom beyond 60s.
  timeout: 120_000,
}, async (t) => {
  let stage = 'startup';
  let completed = false;
  const skillEvents: string[] = [];
  const subscriptions = new AbortController();
  let panel: OpenCodePanelSession | undefined;
  let ownedBroker: HostedAgentBroker | undefined;
  let ownedChild: ReturnType<typeof spawn> | undefined;
  let runtimeOutput = '';
  const executable = bundledOpenCodeExecutable();
  assert.ok(executable, 'bundled OpenCode postinstall target is missing');
  assert.equal(execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim(), BUNDLED_OPENCODE_VERSION);

  // Windows TEMP can use an 8.3 alias; the SDK and panel must bind the same
  // canonical directory rather than canonicalizing only the panel's scope.
  const fixtureRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-opencode-native-')));
  if (process.platform === 'darwin') {
    const desktopBin = path.join(fixtureRoot, '.local', 'bin');
    fs.mkdirSync(desktopBin, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(desktopBin, 'node'));
    t.mock.method(os, 'homedir', () => fixtureRoot);
  }
  const temporaryRoot = path.join(fixtureRoot, 'project');
  const runtimeRoot = path.join(fixtureRoot, 'runtime');
  fs.mkdirSync(temporaryRoot);
  // Reproduce a project below a user's home without a Git boundary. Skills in
  // these ancestor directories must not enter the project model request.
  const skillSources = ['.agents/skills', '.claude/skills', '.opencode/skills', '.opencode/skill'];
  for (const [index, source] of skillSources.entries()) {
    for (const [scope, root] of [['ancestor', fixtureRoot], ['project', temporaryRoot]] as const) {
      const name = `${scope}-writing-${index}`;
      const folder = path.join(root, source, name);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: ${scope.toUpperCase()}_SKILL_${index}\n---\n${scope.toUpperCase()}_SKILL_BODY_${index}\n`);
    }
  }
  fs.writeFileSync(path.join(temporaryRoot, 'AGENTS.md'), 'PROJECT_INSTRUCTIONS_RETAINED\n');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-outside-probe-'));
  const externalFile = path.join(outside, 'reference.txt');
  fs.writeFileSync(externalFile, 'EXPLICIT_EXTERNAL_READ_OK');
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const gatewayRequests: Array<Record<string, unknown>> = [];
  const gatewayModels: Array<{ profile: string | undefined; version: string | undefined }> = [];
  let nextTool: { name: string; arguments: string } | undefined;
  const queuedTools: Array<{ name: string; arguments: string }> = [];
  t.signal.addEventListener('abort', () => {
    if (!completed) {
      console.error(`Native OpenCode smoke stopped during: ${stage} (gatewayRequests=${gatewayRequests.length})`);
      if (stage === 'project skill invocation') console.error(`Skill event types: ${skillEvents.slice(-12).join(', ')}`);
      if (runtimeOutput.trim()) console.error(`OpenCode output tail:\n${runtimeOutput.slice(-1500)}`);
      const logFile = path.join(runtimeRoot, 'data', 'opencode', 'log', 'opencode.log');
      if (fs.existsSync(logFile)) {
        try {
          console.error(`OpenCode log tail:\n${fs.readFileSync(logFile, 'utf8').slice(-2000)}`);
        } catch { /* ignore cleanup race */ }
      }
    }
  });
  let emptyResponses = 0;
  let contextRefusals = 0;
  let emptyAfterTool = false;
  let interruptions = 0;
  let interruptionsAfterTool = 0;
  let silentAfterTool = false;
  let silentResponses = false;
  let slowResponse = false;
  let partialInterruption = false;
  let finishPartial: () => void;
  const gateway = http.createServer(async (request, response) => {
    if (request.url?.startsWith('/fixture-manual')) {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('LOCAL_MANUAL_CONTENT');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    gatewayRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
    gatewayModels.push({
      profile: request.headers['x-stashbase-agent-profile'] as string | undefined,
      version: request.headers['x-stashbase-agent-profile-version'] as string | undefined,
    });
    if (contextRefusals > 0) {
      contextRefusals--;
      response.writeHead(413, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ code: 'agent_context_too_large', message: 'The Agent request exceeds the model context limit.' }));
      return;
    }
    const tool = nextTool ?? queuedTools.shift() ?? (gatewayRequests.length === 1
      ? { name: 'read', arguments: JSON.stringify({ filePath: externalFile }) }
      : gatewayRequests.length === 3
        ? { name: 'bash', arguments: JSON.stringify({ command: 'node -p process.versions.node', description: 'Check installed Node' }) }
        : undefined);
    nextTool = undefined;
    const empty = !tool && emptyResponses > 0;
    if (empty) emptyResponses--;
    if (tool && emptyAfterTool) {
      emptyAfterTool = false;
      emptyResponses = 1;
    }
    if (tool && interruptionsAfterTool) {
      interruptions = interruptionsAfterTool;
      interruptionsAfterTool = 0;
    }
    if (tool && silentAfterTool) {
      silentAfterTool = false;
      silentResponses = true;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const base = { id: 'chatcmpl-stashbase-smoke', object: 'chat.completion.chunk', created: 1, model: 'stashbase-agent-default' };
    if (!tool && silentResponses) {
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
      await new Promise<void>(resolve => response.once('close', resolve));
      return;
    }
    if (!tool && slowResponse) {
      slowResponse = false;
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
      for (let index = 0; index < 4; index++) {
        if (response.destroyed) return;
        response.write(': heartbeat\n');
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      if (response.destroyed) return;
    }
    if (!tool && interruptions > 0) {
      interruptions--;
      if (partialInterruption) {
        partialInterruption = false;
        const observed = new Promise<void>(resolve => { finishPartial = resolve; response.once('close', resolve); });
        response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'Partial reply retained' }, finish_reason: null }] })}\n\n`);
        await observed;
      }
      response.end('data: {"error":{"code":"agent_provider_unavailable","message":"The Agent model provider interrupted the response."}}\n\n');
      return;
    }
    response.write(`data: ${JSON.stringify({
      ...base,
      choices: [{
        index: 0,
        delta: tool ? {
          role: 'assistant',
          tool_calls: [{
            index: 0, id: `smoke-tool-${gatewayRequests.length}`, type: 'function', function: tool,
          }],
        } : { role: 'assistant', content: empty ? '' : 'probe ok' },
        finish_reason: null,
      }],
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      ...base,
      choices: empty ? [] : [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: empty ? 0 : 2, total_tokens: empty ? 1 : 3 },
    })}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  t.after(async () => {
    subscriptions.abort();
    panel?.dispose();
    try {
      await ownedBroker?.close();
    } finally {
      try {
        const child = ownedChild;
        if (child?.pid && child.exitCode == null && child.signalCode == null) {
          const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
          child.kill('SIGTERM');
          const force = setTimeout(() => child.kill('SIGKILL'), 1_500);
          try { await exited; } finally { clearTimeout(force); }
        }
      } finally {
        gateway.closeAllConnections();
        await new Promise<void>((resolve) => gateway.close(() => resolve()));
        fs.rmSync(fixtureRoot, { recursive: true, force: true });
      }
    }
  });
  const gatewayPort = await listen(gateway);
  const brokerDependencies: HostedAgentBrokerDependencies = {
    accessToken: async () => 'fixture-account-token', fetch: globalThis.fetch,
    upstreamUrl: `http://127.0.0.1:${gatewayPort}/v1/chat/completions`, clientVersion: () => 'native-smoke',
  };
  const broker = new HostedAgentBroker(brokerDependencies);
  ownedBroker = broker;
  await broker.start();
  const model = broker.runtime('native-smoke', temporaryRoot)!;
  // SDK calls below bypass the panel, which normally owns the turn boundary.
  const beginDirectTurn = () => broker.beginTurn('native-smoke', randomUUID());
  const serverPort = await unusedPort();
  const username = 'stashbase';
  const password = 'native-smoke-secret';
  const config = buildOpenCodeConfig(model, '/unused/stashbase-mcp', {}, SMOKE_PROFILES, temporaryRoot);
  config.mcp = {
    stashbase: {
      type: 'local',
      // Exercise the exact platform launcher used in production. In
      // particular, Windows must go through the generated `.cmd` wrapper
      // rather than a test-only Node/tsx command that bypasses its quoting.
      command: [ensureMcpLauncher(temporaryRoot)],
      environment: { STASHBASE_WINDOW_ID: 'native-smoke', STASHBASE_AGENT_SESSION_ID: 'native-smoke-session' },
      enabled: true,
      timeout: 10_000,
    },
  };

  const child = spawn(executable, [
    'serve', '--hostname=127.0.0.1', `--port=${serverPort}`, '--pure', '--log-level=WARN',
  ], {
    env: openCodeRuntimeEnvironment(config, username, password, runtimeRoot, {
      ...process.env,
      ...(process.platform === 'darwin' ? { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/bin/zsh' } : {}),
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  ownedChild = child;

  const recordOutput = (chunk: Buffer) => {
    runtimeOutput = (runtimeOutput + chunk.toString('utf8')).slice(-4000);
  };
  child.stdout.on('data', recordOutput);
  child.stderr.on('data', recordOutput);
  // The cold Intel macOS runner can exceed the interactive startup budget.
  // Keep the whole SDK exercise bounded and verify the actual listening address.
  const intelMac = process.platform === 'darwin' && process.arch === 'x64';
  const baseUrl = await waitForOpenCodeServer(child, serverPort, agentProcessExitDiagnostic(child),
    intelMac ? { timeoutMs: 30_000 } : {});

  const client = createOpencodeClient({
    baseUrl,
    directory: temporaryRoot,
    headers: { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` },
    throwOnError: true,
  });
  let mcpStatus: { status: string; error?: string } | undefined;
  const mcpDeadline = Date.now() + 10_000;
  while (Date.now() < mcpDeadline) {
    mcpStatus = (await client.mcp.status({ throwOnError: true })).data.stashbase as typeof mcpStatus;
    if (mcpStatus?.status === 'connected' || mcpStatus?.status === 'failed') break;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(
    mcpStatus?.status,
    'connected',
    `${mcpStatus?.error ?? 'StashBase MCP did not connect'}\n${runtimeOutput}`.trim(),
  );
  type PermissionRule = { permission: string; pattern: string; action: string };
  const agents = (await client.app.agents({ throwOnError: true })).data as unknown as Array<{
    name: string;
    permission: PermissionRule[];
  }>;
  const actionFor = (agent: string, permission: string) => agents
    .find((candidate) => candidate.name === agent)
    ?.permission.filter((rule) => (rule.permission === permission || rule.permission === '*') && rule.pattern === '*').at(-1)?.action;
  assert.equal(actionFor('stashbase-auto', 'bash'), 'ask');
  assert.equal(actionFor('stashbase-auto', 'edit'), 'ask');
  assert.equal(actionFor('stashbase-auto', 'stashbase_move_file'), 'ask');
  assert.equal(actionFor('stashbase-auto', 'stashbase_delete_file'), 'ask');
  assert.equal(actionFor('stashbase-auto', 'stashbase_create_interactive_note'), 'ask');
  assert.equal(actionFor('stashbase-auto', 'external_directory'), 'ask');
  assert.equal(actionFor('stashbase-auto', 'question'), 'deny');
  assert.equal(actionFor('stashbase-auto', 'plan_enter'), 'deny');
  assert.equal(actionFor('stashbase-auto', 'plan_exit'), 'deny');
  assert.equal(actionFor('stashbase-turbo', 'bash'), 'allow');
  assert.equal(actionFor('stashbase-turbo', 'stashbase_delete_file'), 'allow');
  assert.equal(actionFor('stashbase-turbo', 'edit'), 'ask');
  assert.equal(actionFor('stashbase-turbo', 'task'), 'deny');
  assert.equal(actionFor('stashbase-turbo', 'question'), 'deny');
  assert.equal(actionFor('stashbase-turbo', 'plan_enter'), 'deny');
  assert.equal(actionFor('stashbase-turbo', 'plan_exit'), 'deny');
  stage = 'external read';
  const subscription = await client.event.subscribe({ signal: subscriptions.signal, sseMaxRetryAttempts: 1 });
  const events: Event[] = [];
  const translator = new OpenCodeEventTranslator();
  const session = (await client.session.create({ throwOnError: true, body: { title: 'New Chat' } })).data;
  assert.ok(filesystemPath.equal(session.directory, temporaryRoot),
    `SDK session scope ${JSON.stringify(session.directory)} differs from fixture ${JSON.stringify(temporaryRoot)}`);
  translator.bindSession(session.id);
  translator.beginTurn();
  const consumed = (async () => {
    for await (const event of subscription.stream) {
      events.push(event);
      for (const translated of translator.translate(event)) {
        if (translated.t !== 'permission') continue;
        assert.equal(translated.name, 'Read');
        await client.postSessionIdPermissionsPermissionId({
          throwOnError: true,
          path: { id: session.id, permissionID: translated.id },
          body: { response: 'once' },
        });
      }
      if (event.type === 'session.idle') return;
    }
  })();
  beginDirectTurn();
  await client.session.promptAsync({
    throwOnError: true,
    path: { id: session.id },
    body: {
      model: { providerID: 'stashbase', modelID: 'stashbase-agent-default' },
      agent: 'stashbase-auto',
      parts: [{ type: 'text', text: `Read ${externalFile} and reply with probe ok.` }],
    },
  });
  await consumed;
  assert.equal(gatewayRequests.length, 2, 'one read and its answer must not incur an extra title model call');
  const initialRequest = JSON.stringify(gatewayRequests[0]);
  assert.ok(!initialRequest.includes('ANCESTOR_SKILL_'), 'ancestor skills must not reach the model');
  assert.match(initialRequest, /PROJECT_INSTRUCTIONS_RETAINED/);
  for (const index of skillSources.keys()) assert.ok(initialRequest.includes(`PROJECT_SKILL_${index}`));
  assert.doesNotMatch(initialRequest, /PROJECT_SKILL_BODY_/);
  assert.ok(events.some(event => event.type === 'permission.asked'), 'external read must request permission');
  assert.ok(JSON.stringify(gatewayRequests.slice(1)).includes('EXPLICIT_EXTERNAL_READ_OK'), 'authorized external read must reach model');
  assert.ok(events.some((event) => (
    event.type === 'message.part.updated'
      && event.properties.part.type === 'text'
      && event.properties.part.text === 'probe ok'
  )), 'the fake gateway response did not reach the OpenCode event stream');
  assert.ok(events.some((event) => event.type === 'session.diff'));
  assert.ok(events.some((event) => event.type === 'session.idle'));

  stage = 'shell command';
  translator.beginTurn();
  const commandSubscription = await client.event.subscribe({ signal: subscriptions.signal, sseMaxRetryAttempts: 1 });
  const commandEvents: Event[] = [];
  const commandConsumed = (async () => {
    for await (const event of commandSubscription.stream) {
      commandEvents.push(event);
      for (const translated of translator.translate(event)) {
        if (translated.t !== 'permission') continue;
        assert.equal(translated.name, 'Bash');
        await client.postSessionIdPermissionsPermissionId({
          throwOnError: true,
          path: { id: session.id, permissionID: translated.id },
          body: { response: 'once' },
        });
      }
      if (event.type === 'session.idle') return;
    }
  })();
  beginDirectTurn();
  await client.session.promptAsync({
    throwOnError: true, path: { id: session.id },
    body: { agent: 'stashbase-auto', parts: [{ type: 'text', text: 'Check the installed Node version.' }] },
  });
  await commandConsumed;
  assert.ok(commandEvents.some(event => event.type === 'permission.asked'), 'Ask must still request command approval');
  const commandResult = commandEvents.find(event => event.type === 'message.part.updated'
    && event.properties.part.type === 'tool' && event.properties.part.tool === 'bash'
    && event.properties.part.state.status === 'completed');
  assert.ok(commandResult && commandResult.type === 'message.part.updated' && commandResult.properties.part.type === 'tool');
  const commandState = commandResult.properties.part.state;
  assert.equal(commandState.status, 'completed');
  if (commandState.status === 'completed') {
    assert.match(commandState.output, /\d+\.\d+\.\d+/);
    assert.ok(!commandState.output.includes('command not found'), commandState.output);
    assert.equal(commandState.metadata?.exit, 0);
  }

  // Use the real MCP permission protocol with an isolated file writer, so the
  // panel's Edit decision is exercised without relying on a running app host.
  const require = createRequire(import.meta.url);
  const moduleUrl = (name: string) => pathToFileURL(require.resolve(name)).href;
  const fixture = path.join(temporaryRoot, 'fixture-mcp.mjs');
  fs.writeFileSync(fixture, `
    import fs from 'node:fs';
    import { Server } from ${JSON.stringify(moduleUrl('@modelcontextprotocol/sdk/server/index.js'))};
    import { StdioServerTransport } from ${JSON.stringify(moduleUrl('@modelcontextprotocol/sdk/server/stdio.js'))};
    import { ListToolsRequestSchema, CallToolRequestSchema } from ${JSON.stringify(moduleUrl('@modelcontextprotocol/sdk/types.js'))};
    const server = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } });
    const reader = (name, argument) => ({
      name, description: 'Read from the fixture project',
      inputSchema: { type: 'object', properties: { [argument]: { type: 'string' } }, required: [argument] },
    });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{
      name: 'write_file', description: 'Write a fixture file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    }, {
      name: 'move_file', description: 'Move a fixture file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, new_path: { type: 'string' } }, required: ['path', 'new_path'] },
    }, reader('read_file', 'path'), reader('list_directory', 'path'), reader('search_project', 'query')] }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const text = (value) => ({ content: [{ type: 'text', text: value }] });
      if (params.name === 'read_file') return text(fs.readFileSync(params.arguments.path, 'utf8'));
      if (params.name === 'list_directory') return text(fs.readdirSync(params.arguments.path).join(', '));
      if (params.name === 'search_project') {
        const draft = fs.readFileSync(${JSON.stringify(path.join(temporaryRoot, 'mode-result.md'))}, 'utf8');
        return text(draft.includes(params.arguments.query) ? 'Match in mode-result.md' : 'No match');
      }
      if (params.name === 'move_file') {
        fs.renameSync(params.arguments.path, params.arguments.new_path);
        return { content: [{ type: 'text', text: 'fixture moved' }] };
      }
      fs.writeFileSync(params.arguments.path, params.arguments.content);
      return { content: [{ type: 'text', text: 'fixture written' }] };
    });
    await server.connect(new StdioServerTransport());
  `);
  await client.mcp.add({ throwOnError: true, body: {
    name: 'stashbase', config: { type: 'local', command: [process.execPath, fixture], enabled: true },
  } });
  // The daemon reports its canonical directory even if the registered project
  // was opened via an OS directory alias (for example macOS /var or Windows TEMP).
  stage = 'panel directory alias';
  const aliasRoot = path.join(fixtureRoot, 'project-alias');
  fs.symlinkSync(temporaryRoot, aliasRoot, DIRECTORY_LINK);
  const aliasSocket = new PanelSocket();
  panel = new OpenCodePanelSession(aliasSocket as unknown as WebSocket, {
    windowId: 'native-alias', folder: aliasRoot, access: 'auto',
  }, {
    models: async () => SMOKE_PROFILES,
    client: async () => client,
    beginTurn: (turnId, selected) => broker.beginTurn('native-smoke', turnId, selected),
    endTurn: () => broker.endTurn('native-smoke'),
    onExit: () => () => {}, close: async () => {},
  });
  await aliasSocket.waitFor('ready');
  const aliasFile = path.join(temporaryRoot, 'alias-result.md');
  nextTool = { name: 'write', arguments: JSON.stringify({ filePath: aliasFile, content: 'Alias scope write' }) };
  const aliasEnded = aliasSocket.waitFor('turn-end');
  aliasSocket.request({ t: 'prompt', text: 'Write the alias scope fixture.' });
  await aliasEnded;
  assert.equal(fs.readFileSync(aliasFile, 'utf8'), 'Alias scope write');
  assert.equal(aliasSocket.events.filter(event => event.t === 'permission').length, 0);
  panel.dispose();
  panel = undefined;

  const socket = new PanelSocket();
  stage = 'panel permission modes';
  panel = new OpenCodePanelSession(socket as unknown as WebSocket, {
    windowId: 'native-modes', folder: temporaryRoot, access: 'auto',
  }, {
    models: async () => SMOKE_PROFILES,
    client: async () => client,
    beginTurn: (turnId, selected) => broker.beginTurn('native-smoke', turnId, selected),
    endTurn: () => broker.endTurn('native-smoke'),
    onExit: () => () => {}, close: async () => {},
  });
  await socket.waitFor('ready');
  const modeFile = path.join(temporaryRoot, 'mode-result.md');
  const runPanelTurn = async (allowError = false, text = 'Run the fixture probe.') => {
    const ended = socket.waitFor('turn-end', allowError);
    socket.request({ t: 'prompt', text });
    await ended;
  };
  const firstPanelCall = gatewayRequests.length;
  nextTool = { name: 'write', arguments: JSON.stringify({ filePath: modeFile, content: 'Auto allowed' }) };
  await runPanelTurn();
  assert.equal(fs.readFileSync(modeFile, 'utf8'), 'Auto allowed');
  assert.equal(socket.events.filter(event => event.t === 'permission').length, 0, 'Auto should approve ordinary in-project native writes automatically');

  // The native SDK sends model metadata. The gateway chooses its own profile.
  stage = 'panel main model';
  assert.ok(gatewayModels.length > firstPanelCall);
  assert.deepEqual(gatewayModels[firstPanelCall], { profile: undefined, version: undefined });
  socket.request({ t: 'set-model', model: 'writer-pro' });
  const beforeChoice = gatewayRequests.length;
  await runPanelTurn();
  assert.ok(gatewayRequests.length > beforeChoice);
  for (let index = beforeChoice; index < gatewayRequests.length; index++) {
    assert.equal(gatewayRequests[index]!.model, 'stashbase-agent-default');
    assert.deepEqual(gatewayModels[index], { profile: undefined, version: undefined });
  }
  let allowPermission = true;
  socket.on('server-event', (event: { t: string; id?: string; name?: string; approvalScopes?: string[] }) => {
    if (event.t !== 'permission') return;
    const scope = event.name === 'stashbase_move_file' && event.approvalScopes?.includes('session')
      ? 'session' : undefined;
    socket.request({ t: 'permission-reply', id: event.id, allow: allowPermission, ...(scope ? { scope } : {}) });
  });

  stage = 'ordinary reads via project tools';
  const readRequest = gatewayRequests.length;
  for (const [name, args, expected] of [
    ['stashbase_read_file', { path: modeFile }, 'Auto allowed'],
    ['stashbase_list_directory', { path: temporaryRoot }, 'mode-result.md'],
    ['stashbase_search_project', { query: 'Auto allowed' }, 'Match in mode-result.md'],
  ] as const) {
    const start = socket.events.length;
    nextTool = { name, arguments: JSON.stringify(args) };
    await runPanelTurn();
    const activity = socket.events.slice(start) as Array<{ t: string; content?: string; isError?: boolean }>;
    assert.equal(activity.filter(event => event.t === 'permission').length, 0, name);
    assert.ok(activity.some(event => event.t === 'tool-result' && !event.isError && event.content?.includes(expected)), name);
  }
  const tools = gatewayRequests[readRequest]!.tools as Array<{ function: { name: string; description: string } }>;
  const bashDescription = tools.find((entry) => entry.function.name === 'bash')?.function.description;
  assert.match(bashDescription ?? '', /stashbase_read_file.*stashbase_list_directory.*stashbase_search_project/);

  stage = 'ordinary read-only shell commands run without prompting';
  const fallbackStart = socket.events.length;
  const shellRead = process.platform === 'win32' ? 'Get-Content -LiteralPath mode-result.md' : 'cat mode-result.md';
  const ordinaryRead = { name: 'bash', arguments: JSON.stringify({ command: shellRead, description: 'Read draft' }) };
  queuedTools.push(ordinaryRead);
  await runPanelTurn(false, 'Read the project draft.');
  const fallbackActivity = socket.events.slice(fallbackStart) as Array<{ t: string; name?: string; isError?: boolean }>;
  assert.equal(fallbackActivity.filter(event => event.t === 'permission').length, 0);
  assert.equal(fallbackActivity.filter(event => event.t === 'tool-result' && !event.isError).length, 1);

  stage = 'raw directory and search calls retain native results';
  const sourceFile = 'raw-source.ts';
  fs.writeFileSync(path.join(temporaryRoot, sourceFile), 'export const sourceOnlyNeedle = true;');
  const nativeStart = socket.events.length;
  queuedTools.push(
    { name: 'glob', arguments: JSON.stringify({ pattern: sourceFile, path: temporaryRoot }) },
    { name: 'grep', arguments: JSON.stringify({ pattern: 'sourceOnlyNeedle', path: temporaryRoot }) },
    { name: 'grep', arguments: JSON.stringify({ pattern: 'absentNeedle', path: temporaryRoot, include: sourceFile }) },
    { name: 'bash', arguments: JSON.stringify({
      command: process.platform === 'win32' ? 'Get-ChildItem -LiteralPath .' : 'ls', description: 'List project',
    }) },
  );
  await runPanelTurn(false, 'Find the source file and check the matching lines.');
  const nativeActivity = socket.events.slice(nativeStart) as Array<{ t: string; name?: string; content?: string; isError?: boolean }>;
  assert.deepEqual(nativeActivity.filter(event => event.t === 'permission').map(event => event.name), []);
  const rawResults = nativeActivity.filter(event => event.t === 'tool-result' && !event.isError).map(event => event.content ?? '');
  assert.equal(rawResults.length, 4);
  assert.match(rawResults[0]!, /raw-source\.ts/);
  assert.match(rawResults[1]!, /export const sourceOnlyNeedle = true;/);
  assert.match(rawResults[2]!, /No files found/);
  assert.match(rawResults[3]!, /raw-source\.ts/);

  const explicitReadStart = socket.events.length;
  nextTool = ordinaryRead;
  const commandName = process.platform === 'win32' ? 'Get-Content' : 'cat';
  await runPanelTurn(false, `Run \`${commandName}\` on mode-result.md.`);
  const explicitReadEvents = socket.events.slice(explicitReadStart) as Array<{ t: string; name?: string; isError?: boolean }>;
  assert.equal(explicitReadEvents.filter(event => event.t === 'permission').length, 0);
  assert.deepEqual(explicitReadEvents.filter(event => event.t === 'tool').map(event => event.name), ['Bash']);

  stage = 'Auto read-only command';
  const readOnlyStart = socket.events.length;
  nextTool = { name: 'bash', arguments: JSON.stringify({ command: 'pwd', description: 'Show the project directory' }) };
  await runPanelTurn(false, 'Show the project directory with pwd.');
  const readOnlyEvents = socket.events.slice(readOnlyStart) as Array<{ t: string; content?: string; isError?: boolean }>;
  assert.equal(readOnlyEvents.filter(event => event.t === 'permission').length, 0);
  assert.ok(readOnlyEvents.some(event => event.t === 'tool-result' && !event.isError && event.content?.includes(temporaryRoot)));

  stage = 'Auto project read and protected read';
  const ordinaryStart = socket.events.length;
  nextTool = { name: 'read', arguments: JSON.stringify({ filePath: modeFile }) };
  await runPanelTurn(false, 'Read the project document.');
  assert.equal(socket.events.slice(ordinaryStart).filter(event => event.t === 'permission').length, 0);
  const sensitive = path.join(temporaryRoot, '.env');
  fs.writeFileSync(sensitive, 'PRIVATE_FIXTURE_VALUE');
  const protectedStart = socket.events.length;
  const protectedCalls = gatewayRequests.length;
  allowPermission = false;
  nextTool = { name: 'read', arguments: JSON.stringify({ filePath: sensitive }) };
  await runPanelTurn(false, 'Check the protected path.');
  assert.equal(socket.events.slice(protectedStart).filter(event => event.t === 'permission').length, 1);
  assert.doesNotMatch(JSON.stringify(gatewayRequests.slice(protectedCalls)), /PRIVATE_FIXTURE_VALUE/);
  allowPermission = true;

  stage = 'non-sensitive external read auto-allows and sensitive external read prompts once';
  const externalRead = path.join(outside, 'other-reference.txt');
  const externalAlias = path.join(fixtureRoot, 'references');
  fs.symlinkSync(outside, externalAlias, DIRECTORY_LINK);
  fs.writeFileSync(externalRead, 'EXTERNAL_FIXTURE_AUTO_ALLOWED');
  const externalAutoStart = socket.events.length;
  nextTool = { name: 'read', arguments: JSON.stringify({ filePath: externalRead }) };
  await runPanelTurn(false, `Read ${externalRead}.`);
  assert.equal(
    socket.events.slice(externalAutoStart).filter(event => event.t === 'permission').length,
    0,
    'non-sensitive external reads auto-allow in Auto mode',
  );
  assert.equal(
    (socket.events.slice(externalAutoStart) as Array<{ t: string; content?: string; isError?: boolean }>)
      .some(event => event.t === 'tool-result' && !event.isError && event.content?.includes('EXTERNAL_FIXTURE_AUTO_ALLOWED')),
    true,
  );

  const externalSecret = path.join(outside, '.env');
  for (const allow of [true, false]) {
    const start = socket.events.length;
    const calls: number = gatewayRequests.length;
    const content = allow ? 'EXTERNAL_SECRET_ALLOWED' : 'EXTERNAL_SECRET_DENIED';
    fs.writeFileSync(externalSecret, content);
    allowPermission = allow;
    const filePath = allow ? externalSecret : path.join(externalAlias, path.basename(externalSecret));
    nextTool = { name: 'read', arguments: JSON.stringify({ filePath }) };
    await runPanelTurn(false, `Read ${filePath}.`);
    const decisions = socket.events.slice(start).filter(event => event.t === 'permission');
    assert.equal(decisions.length, 1, 'each sensitive external read needs its own decision, once');
    const result = socket.events.slice(start) as Array<{ t: string; content?: string; isError?: boolean }>;
    assert.equal(result.some(event => event.t === 'tool-result' && !event.isError && event.content?.includes(content)), allow);
    assert.equal(JSON.stringify(gatewayRequests.slice(calls)).includes(content), allow);
  }
  allowPermission = true;

  stage = 'Auto project move grant';
  const moveStart = socket.events.length;
  const plan = path.join(temporaryRoot, 'plan.md');
  const outline = path.join(temporaryRoot, 'outline.md');
  const final = path.join(temporaryRoot, 'final.md');
  fs.writeFileSync(plan, 'Move this fixture');
  nextTool = { name: 'stashbase_move_file', arguments: JSON.stringify({ path: plan, new_path: outline }) };
  await runPanelTurn(false, 'Move the plan to the outline.');
  nextTool = { name: 'stashbase_move_file', arguments: JSON.stringify({ path: outline, new_path: final }) };
  await runPanelTurn(false, 'Move the outline to the final file.');
  assert.equal(fs.readFileSync(final, 'utf8'), 'Move this fixture');
  assert.equal(socket.events.slice(moveStart).filter(event => event.t === 'permission').length, 1);

  stage = 'Auto query-bearing web fetch prompts for approval';
  const autoStart = socket.events.length;
  const fixtureUrl = `http://127.0.0.1:${gatewayPort}/fixture-manual?section=1`;
  nextTool = { name: 'webfetch', arguments: JSON.stringify({ url: fixtureUrl, format: 'text' }) };
  await runPanelTurn(false, 'Read the fixture manual.');
  const autoEvents = socket.events.slice(autoStart) as Array<{ t: string; content?: string; isError?: boolean }>;
  assert.equal(autoEvents.filter(event => event.t === 'permission').length, 1);
  assert.ok(autoEvents.some(event => event.t === 'tool-result' && !event.isError && event.content?.includes('LOCAL_MANUAL_CONTENT')));

  stage = 'external native writes and Turbo mode';
  const externalOutput = path.join(outside, 'draft.txt');
  const externalStart = socket.events.length;
  nextTool = { name: 'write', arguments: JSON.stringify({ filePath: externalOutput, content: 'Requested external draft' }) };
  await runPanelTurn(false, `Create ${externalOutput} with the requested draft.`);
  assert.equal(fs.readFileSync(externalOutput, 'utf8'), 'Requested external draft');
  assert.equal(
    socket.events.slice(externalStart).filter(event => event.t === 'permission').length,
    1,
    'Auto must ask once for an external native write',
  );
  nextTool = { name: 'edit', arguments: JSON.stringify({ filePath: externalOutput, oldString: 'Requested', newString: 'Revised' }) };
  await runPanelTurn(false, `Revise ${externalOutput}.`);
  assert.equal(fs.readFileSync(externalOutput, 'utf8'), 'Revised external draft');
  allowPermission = false;
  nextTool = { name: 'write', arguments: JSON.stringify({ filePath: externalOutput, content: 'Rejected overwrite' }) };
  await runPanelTurn(false, `Overwrite ${externalOutput}.`);
  assert.equal(fs.readFileSync(externalOutput, 'utf8'), 'Revised external draft', 'rejection must preserve the external file');
  allowPermission = true;
  const requestBeforeTurbo = gatewayRequests.at(-1);
  socket.request({ t: 'set-mode', mode: 'turbo' });
  const turboStart = socket.events.length;
  const callsBeforeTurbo = gatewayRequests.length;
  nextTool = { name: 'write', arguments: JSON.stringify({ filePath: externalOutput, content: 'Turbo external write' }) };
  await runPanelTurn(false, `Update ${externalOutput} in Turbo.`);
  assert.equal(fs.readFileSync(externalOutput, 'utf8'), 'Turbo external write');
  assert.equal(socket.events.slice(turboStart).filter(event => event.t === 'permission').length, 0, 'Turbo must skip approval cards');
  const turboRequest = gatewayRequests[callsBeforeTurbo];
  assert.deepEqual(turboRequest?.tools, requestBeforeTurbo?.tools, 'switching Auto -> Turbo must keep the model tool list identical for prompt caching');
  assert.deepEqual(
    (turboRequest?.messages as Array<{ role?: string }> | undefined)?.filter(message => message.role === 'system'),
    (requestBeforeTurbo?.messages as Array<{ role?: string }> | undefined)?.filter(message => message.role === 'system'),
    'switching Auto -> Turbo must keep system instructions identical for prompt caching',
  );

  socket.request({ t: 'set-mode', mode: 'auto' });
  stage = 'empty response recovery';
  const recoveryStart = socket.events.length;
  const callsBeforeRecovery = gatewayRequests.length;
  nextTool = { name: 'write', arguments: JSON.stringify({ filePath: modeFile, content: 'Saved before empty response' }) };
  emptyAfterTool = true;
  await runPanelTurn();
  assert.equal(gatewayRequests.length - callsBeforeRecovery, 3, 'write, empty continuation, recovered continuation');
  assert.deepEqual(gatewayRequests[callsBeforeRecovery]?.tools, turboRequest?.tools, 'switching Turbo -> Auto must keep the model tool list identical for prompt caching');
  const recoveryEvents = socket.events.slice(recoveryStart) as Array<{ t: string; delta?: string; isError?: boolean }>;
  assert.equal(recoveryEvents.filter(event => event.t === 'tool-result').length, 1, 'recovery must not execute the write again');
  assert.ok(recoveryEvents.some(event => event.t === 'text' && event.delta?.includes('probe ok')));
  assert.deepEqual(recoveryEvents.filter(event => event.t === 'turn-end'), [{ t: 'turn-end', isError: false }]);
  assert.equal(fs.readFileSync(modeFile, 'utf8'), 'Saved before empty response');

  stage = 'two empty responses';
  const failureStart = socket.events.length;
  const callsBeforeFailure = gatewayRequests.length;
  emptyResponses = 2;
  await runPanelTurn(true);
  assert.equal(gatewayRequests.length - callsBeforeFailure, 2, 'native runtime must not retry beyond the broker limit');
  const failureEvents = socket.events.slice(failureStart) as Array<{ t: string; message?: string; isError?: boolean }>;
  assert.ok(failureEvents.some(event => event.t === 'error' && event.message?.includes('empty response twice')));
  assert.deepEqual(failureEvents.filter(event => event.t === 'turn-end'), [{ t: 'turn-end', isError: true }]);
  stage = 'follow-up after failure';
  await runPanelTurn(); // The same native session remains usable after the failure.

  stage = 'hosted interruption after file write';
  const interruptedStart = socket.events.length;
  const callsBeforeInterruption = gatewayRequests.length;
  nextTool = { name: 'write', arguments: JSON.stringify({ filePath: modeFile, content: 'Saved before interruption' }) };
  interruptionsAfterTool = 2;
  await runPanelTurn(true);
  const interruptedEvents = socket.events.slice(interruptedStart) as Array<{ t: string; message?: string; isError?: boolean }>;
  assert.equal(gatewayRequests.length - callsBeforeInterruption, 3, 'write plus exactly two failed continuation calls');
  assert.equal(interruptedEvents.filter(event => event.t === 'tool-result').length, 1, 'never replay the completed write');
  assert.equal(fs.readFileSync(modeFile, 'utf8'), 'Saved before interruption');
  assert.ok(interruptedEvents.some(event => event.t === 'error' && event.message?.includes('response was interrupted')));
  assert.ok(!interruptedEvents.some(event => event.message?.includes('Provider is overloaded')));
  assert.deepEqual(interruptedEvents.filter(event => event.t === 'turn-end'), [{ t: 'turn-end', isError: true }]);

  stage = 'silent hosted continuation after file write';
  const silentStart = socket.events.length;
  const callsBeforeSilence = gatewayRequests.length;
  nextTool = { name: 'write', arguments: JSON.stringify({ filePath: modeFile, content: 'Saved before timeout' }) };
  silentAfterTool = true;
  brokerDependencies.streamIdleTimeoutMs = 250;
  try { await runPanelTurn(true); }
  finally {
    silentResponses = false;
    delete brokerDependencies.streamIdleTimeoutMs;
  }
  const silentEvents = socket.events.slice(silentStart) as Array<{ t: string; state?: string; message?: string; isError?: boolean }>;
  assert.equal(gatewayRequests.length - callsBeforeSilence, 2, 'write plus exactly one timed-out continuation');
  assert.equal(silentEvents.filter(event => event.t === 'tool-result').length, 1);
  assert.equal(fs.readFileSync(modeFile, 'utf8'), 'Saved before timeout');
  assert.ok(silentEvents.some(event => event.t === 'error' && event.message?.includes('stopped responding')));
  assert.ok(!silentEvents.some(event => event.t === 'turn-status' && event.state === 'retrying'));
  assert.deepEqual(silentEvents.filter(event => event.t === 'turn-end'), [{ t: 'turn-end', isError: true }]);
  await runPanelTurn();

  stage = 'slow hosted response with service heartbeats';
  const beforeSlowResponse = gatewayRequests.length;
  const slowStart = socket.events.length;
  slowResponse = true;
  brokerDependencies.streamIdleTimeoutMs = 500;
  try { await runPanelTurn(); }
  finally { delete brokerDependencies.streamIdleTimeoutMs; }
  assert.equal(gatewayRequests.length - beforeSlowResponse, 1, 'heartbeats keep the original slow model request alive');
  const slowEvents = socket.events.slice(slowStart) as Array<{ t: string; delta?: string; isError?: boolean }>;
  assert.ok(slowEvents.some(event => event.t === 'text' && event.delta?.includes('probe ok')));
  assert.deepEqual(slowEvents.filter(event => event.t === 'turn-end'), [{ t: 'turn-end', isError: false }]);

  stage = 'hosted interruption after partial output';
  const partialStart = socket.events.length;
  const callsBeforePartial = gatewayRequests.length;
  interruptions = 1;
  partialInterruption = true;
  const partialText = socket.waitFor('text');
  const partialTurn = runPanelTurn(true);
  await partialText;
  finishPartial!();
  await partialTurn;
  const partialEvents = socket.events.slice(partialStart) as Array<{ t: string; delta?: string; message?: string; isError?: boolean }>;
  assert.equal(gatewayRequests.length - callsBeforePartial, 1, 'native runtime must not replay partial output');
  assert.ok(partialEvents.some(event => event.t === 'text' && event.delta?.includes('Partial reply retained')), JSON.stringify(partialEvents));
  assert.ok(partialEvents.some(event => event.t === 'error' && event.message?.includes('response was interrupted')));
  assert.deepEqual(partialEvents.filter(event => event.t === 'turn-end'), [{ t: 'turn-end', isError: true }]);
  await runPanelTurn();
  panel.dispose();

  const toolNames = (request: Record<string, unknown>) => (
    Array.isArray(request.tools)
      ? request.tools.flatMap((tool) => {
          const fn = tool && typeof tool === 'object' ? (tool as { function?: { name?: unknown } }).function : undefined;
          return typeof fn?.name === 'string' ? [fn.name] : [];
        })
      : []
  );
  const folderTools = toolNames(gatewayRequests[0]);
  for (const name of ['bash', 'read']) {
    assert.ok(folderTools.includes(name), `folder profile omitted ${name}`);
  }
  assert.ok(!folderTools.includes('task'), 'Default must not expose native sub-agents');
  for (const name of ['stashbase_read_file', 'stashbase_search_project', 'stashbase_create_interactive_note', 'stashbase_move_file', 'stashbase_delete_file']) {
    assert.ok(folderTools.includes(name), `folder profile omitted ${name}`);
  }
  for (const name of ['stashbase_write_file', 'stashbase_edit_file', 'stashbase_list_projects', 'stashbase_create_project', 'stashbase_list_directory']) {
    assert.ok(!folderTools.includes(name), `folder profile must not expose ${name}`);
  }

  // Exercise the pinned binary and its provider serializer, not an SDK mock.
  stage = 'native attachments';
  const attachmentsSession = (await client.session.create({ body: { title: 'Attachment probe' }, throwOnError: true })).data;
  const imageBytes = fs.readFileSync('build/icons/16x16.png');
  const pdfBytes = attachmentPdf();
  const attachmentPath = path.join(os.tmpdir(), 'stashbase-attachments', 'native-fixture', 'diagram.png');
  const firstAttachmentCall = gatewayRequests.length;
  beginDirectTurn();
  await client.session.prompt({
    throwOnError: true, path: { id: attachmentsSession.id },
    body: { model: { providerID: 'stashbase', modelID: 'stashbase-agent-default' }, agent: 'stashbase-auto', parts: [
      { type: 'text', text: 'Describe the attachments.' },
      { type: 'file', mime: 'text/plain', filename: 'notes.txt', url: `data:text/plain;base64,${Buffer.from('ATTACHMENT_TEXT_OK').toString('base64')}` },
      { type: 'file', mime: 'image/png', filename: 'diagram.png', url: `data:image/png;base64,${imageBytes.toString('base64')}`,
        source: { type: 'file', path: attachmentPath, text: { value: 'diagram.png', start: 0, end: 11 } } },
      { type: 'file', mime: 'application/pdf', filename: 'report.pdf', url: `data:application/pdf;base64,${pdfBytes.toString('base64')}` },
    ] },
  });
  const firstBody = JSON.stringify(gatewayRequests[firstAttachmentCall]);
  assert.match(firstBody, /ATTACHMENT_TEXT_OK/);
  assert.match(firstBody, /image_url/);
  assert.ok(firstBody.includes(imageBytes.toString('base64')));
  assert.ok(firstBody.includes(pdfBytes.toString('base64')));
  const history = (await client.session.messages({ throwOnError: true, path: { id: attachmentsSession.id } })).data;
  const user = history.find(message => message.info.role === 'user')!;
  const replay = blocksForMessage(user.info, user.parts);
  assert.equal(replay[0]?.kind, 'user');
  assert.equal(replay[0]?.kind === 'user' && replay[0].text, 'Describe the attachments.');
  assert.equal(replay[0]?.kind === 'user' && replay[0].attachments?.[0]?.path, attachmentPath);
  stage = 'native attachment follow-up';
  beginDirectTurn();
  await client.session.prompt({
    throwOnError: true, path: { id: attachmentsSession.id },
    body: { model: { providerID: 'stashbase', modelID: 'stashbase-agent-default' }, agent: 'stashbase-auto', parts: [{ type: 'text', text: 'Discuss the same attachments again.' }] },
  });
  const followUp = JSON.stringify(gatewayRequests.at(-1));
  assert.match(followUp, /ATTACHMENT_TEXT_OK/);
  assert.ok(followUp.includes(imageBytes.toString('base64')), 'the next model request retains image content');
  assert.ok(followUp.includes(pdfBytes.toString('base64')), 'the next model request retains PDF content');

  stage = 'fresh media refusal stops without lossy recovery';
  const mediaTranslator = new OpenCodeEventTranslator();
  mediaTranslator.bindSession(attachmentsSession.id);
  // The panel opens a turn on every prompt; this reader sees the stream only,
  // so it must open its own turn before the native busy arrives.
  mediaTranslator.beginTurn();
  const mediaSubscription = await client.event.subscribe({ signal: subscriptions.signal, sseMaxRetryAttempts: 1 });
  const mediaEvents: ReturnType<OpenCodeEventTranslator['translate']> = [];
  const mediaConsumed = (async () => {
    for await (const event of mediaSubscription.stream) {
      mediaEvents.push(...mediaTranslator.translate(event));
      if (event.type === 'session.idle' && event.properties.sessionID === attachmentsSession.id) return;
    }
  })();
  const beforeMediaRefusal = gatewayRequests.length;
  contextRefusals = 1;
  beginDirectTurn();
  await client.session.prompt({
    throwOnError: true, path: { id: attachmentsSession.id },
    body: { model: { providerID: 'stashbase', modelID: 'stashbase-agent-default' }, agent: 'stashbase-auto', parts: [
      { type: 'text', text: 'Read the exact text in the newly attached image and PDF.' },
      { type: 'file', mime: 'image/png', filename: 'unread-new-image.png', url: `data:image/png;base64,${imageBytes.toString('base64')}` },
      { type: 'file', mime: 'application/pdf', filename: 'unread-new.pdf', url: `data:application/pdf;base64,${pdfBytes.toString('base64')}` },
    ] },
  });
  await mediaConsumed;
  assert.equal(gatewayRequests.length - beforeMediaRefusal, 1, 'no summary or continuation may drop unread media');
  assert.ok(mediaEvents.some(event => event.t === 'error' && event.failure?.kind === 'context-too-large'
    && event.message.includes('new chat')), JSON.stringify(mediaEvents));
  assert.deepEqual(mediaEvents.filter(event => event.t === 'turn-end'), [{ t: 'turn-end', isError: true }], 'the queue must pause');
  const refusedHistory = (await client.session.messages({ throwOnError: true, path: { id: attachmentsSession.id } })).data;
  assert.ok(!refusedHistory.some(message => message.info.role === 'assistant' && message.info.summary));
  assert.ok(refusedHistory.some(message => message.parts.some(part => part.type === 'file' && part.filename === 'unread-new-image.png' && part.url.includes(imageBytes.toString('base64')))));
  assert.ok(refusedHistory.some(message => message.parts.some(part => part.type === 'file' && part.filename === 'unread-new.pdf' && part.url.includes(pdfBytes.toString('base64')))));
  // A deliberate retry in the same session still carries original bytes.
  beginDirectTurn();
  await client.session.prompt({
    throwOnError: true, path: { id: attachmentsSession.id },
    body: { model: { providerID: 'stashbase', modelID: 'stashbase-agent-default' }, agent: 'stashbase-auto',
      parts: [{ type: 'text', text: 'Try reading those files again.' }] },
  });
  assert.ok(JSON.stringify(gatewayRequests.at(-1)).includes(imageBytes.toString('base64')));
  assert.ok(JSON.stringify(gatewayRequests.at(-1)).includes(pdfBytes.toString('base64')));

  // Once the model has answered every attached file, a long chat compacts
  // like a text chat instead of stopping on each later turn.
  stage = 'read media context overflow recovery';
  const readMediaTranslator = new OpenCodeEventTranslator();
  readMediaTranslator.bindSession(attachmentsSession.id);
  readMediaTranslator.beginTurn();
  const readMediaSubscription = await client.event.subscribe({ signal: subscriptions.signal, sseMaxRetryAttempts: 1 });
  const readMediaEvents: ReturnType<OpenCodeEventTranslator['translate']> = [];
  const readMediaConsumed = (async () => {
    for await (const event of readMediaSubscription.stream) {
      readMediaEvents.push(...readMediaTranslator.translate(event));
      if (event.type === 'session.idle' && event.properties.sessionID === attachmentsSession.id) return;
    }
  })();
  const beforeReadMediaOverflow = gatewayRequests.length;
  contextRefusals = 1;
  beginDirectTurn();
  await client.session.prompt({
    throwOnError: true, path: { id: attachmentsSession.id },
    body: { model: { providerID: 'stashbase', modelID: 'stashbase-agent-default' }, agent: 'stashbase-auto',
      parts: [{ type: 'text', text: 'Continue the review after the files.' }] },
  });
  await readMediaConsumed;
  assert.ok(!readMediaEvents.some(event => event.t === 'error'), JSON.stringify(readMediaEvents));
  assert.deepEqual(readMediaEvents.filter(event => event.t === 'turn-end'), [{ t: 'turn-end', isError: false }]);
  const readMediaCalls = gatewayRequests.slice(beforeReadMediaOverflow);
  assert.equal(readMediaCalls.length, 3, 'one refused request, one summary, one continuation');
  assert.match(JSON.stringify(readMediaCalls[2]), /Continue the review after the files/);
  for (const call of readMediaCalls.slice(1)) {
    assert.ok(!JSON.stringify(call).includes(imageBytes.toString('base64')), 'compaction leaves read media out of later requests');
  }

  stage = 'text-only context overflow recovery';
  const textRecoverySession = (await client.session.create({ body: { title: 'Text recovery probe' }, throwOnError: true })).data;
  beginDirectTurn();
  await client.session.prompt({
    throwOnError: true, path: { id: textRecoverySession.id },
    body: { model: { providerID: 'stashbase', modelID: 'stashbase-agent-default' }, agent: 'stashbase-auto',
      parts: [{ type: 'text', text: 'PRIOR_TEXT_CONTEXT: We are revising a paper about birds.' }] },
  });
  const overflowTranslator = new OpenCodeEventTranslator();
  overflowTranslator.bindSession(textRecoverySession.id);
  overflowTranslator.beginTurn();
  const overflowSubscription = await client.event.subscribe({ signal: subscriptions.signal, sseMaxRetryAttempts: 1 });
  const translatedOverflow: ReturnType<OpenCodeEventTranslator['translate']> = [];
  const overflowConsumed = (async () => {
    for await (const event of overflowSubscription.stream) {
      translatedOverflow.push(...overflowTranslator.translate(event));
      if (event.type === 'session.idle' && event.properties.sessionID === textRecoverySession.id) return;
    }
  })();
  const firstOverflowCall = gatewayRequests.length;
  contextRefusals = 1;
  beginDirectTurn();
  await client.session.prompt({
    throwOnError: true, path: { id: textRecoverySession.id },
    body: { model: { providerID: 'stashbase', modelID: 'stashbase-agent-default' }, agent: 'stashbase-auto',
      parts: [{ type: 'text', text: 'Continue after the context refusal.' }] },
  });
  await overflowConsumed;
  assert.ok(!translatedOverflow.some(event => event.t === 'error'), 'recoverable overflow must not fail the panel turn');
  assert.deepEqual(translatedOverflow.filter(event => event.t === 'turn-end'), [{ t: 'turn-end', isError: false }]);
  const recoveryCalls = gatewayRequests.slice(firstOverflowCall);
  assert.equal(recoveryCalls.length, 3, 'one refused request, one summary, one continuation');
  assert.match(JSON.stringify(recoveryCalls[1]), /PRIOR_TEXT_CONTEXT/, 'the summary receives prior text');
  assert.match(JSON.stringify(recoveryCalls[2]), /Continue after the context refusal/, 'continuation retains the current task');
  const recoveredHistory = (await client.session.messages({ throwOnError: true, path: { id: textRecoverySession.id } })).data;
  assert.ok(recoveredHistory.some(message => message.info.role === 'assistant' && message.info.summary && !message.info.error));
  const recoveredAssistant = recoveredHistory.at(-1)?.info;
  assert.equal(recoveredAssistant?.role === 'assistant' && recoveredAssistant.error, undefined);
  assert.deepEqual(gatewayModels.slice(firstOverflowCall), Array(3).fill(gatewayModels[firstOverflowCall]));

  stage = 'repeated context overflow stops safely';
  const beforeRepeated = gatewayRequests.length;
  contextRefusals = 2;
  beginDirectTurn();
  await client.session.prompt({
    throwOnError: true, path: { id: textRecoverySession.id },
    body: { model: { providerID: 'stashbase', modelID: 'stashbase-agent-default' }, agent: 'stashbase-auto',
      parts: [{ type: 'text', text: 'Exercise a refusal during compaction too.' }] },
  });
  assert.equal(gatewayRequests.length - beforeRepeated, 2, 'failed compaction must stop instead of replaying forever');
  const failedHistory = (await client.session.messages({ throwOnError: true, path: { id: textRecoverySession.id } })).data;
  assert.ok(failedHistory.some(message => message.info.role === 'assistant' && message.info.summary && message.info.error),
    'failed compaction remains visible in native history');

  stage = 'project skill invocation';
  nextTool = { name: 'skill', arguments: JSON.stringify({ name: 'project-writing-0' }) };
  const skillSession = (await client.session.create({ body: { title: 'Project skill probe' }, throwOnError: true })).data;
  const firstSkillCall = gatewayRequests.length;
  // A direct SDK turn must answer native permissions as the panel does.
  const skillSubscription = await client.event.subscribe({ signal: subscriptions.signal, sseMaxRetryAttempts: 1 });
  const skillTranslator = new OpenCodeEventTranslator();
  skillTranslator.bindSession(skillSession.id);
  skillTranslator.beginTurn();
  const skillConsumed = (async () => {
    for await (const event of skillSubscription.stream) {
      skillEvents.push(event.type);
      for (const translated of skillTranslator.translate(event)) {
        if (translated.t !== 'permission') continue;
        await client.postSessionIdPermissionsPermissionId({
          throwOnError: true,
          path: { id: skillSession.id, permissionID: translated.id },
          body: { response: 'once' },
        });
      }
      if (event.type === 'session.idle' && event.properties.sessionID === skillSession.id) return;
    }
  })();
  beginDirectTurn();
  await client.session.promptAsync({
    throwOnError: true, path: { id: skillSession.id },
    body: { model: { providerID: 'stashbase', modelID: 'stashbase-agent-default' }, agent: 'stashbase-auto',
      parts: [{ type: 'text', text: 'Use the project writing skill.' }] },
  });
  await skillConsumed;
  assert.ok(JSON.stringify(gatewayRequests.slice(firstSkillCall + 1)).includes('PROJECT_SKILL_BODY_0'),
    'project skill contents must load on native invocation');

  // Hosted Claude models refuse a forced tool choice, so every model call the
  // pinned runtime makes, tool continuations included, must leave it open.
  const forced = gatewayRequests.map((body) => body.tool_choice)
    .filter((choice) => choice !== undefined && choice !== 'auto' && choice !== 'none');
  assert.deepEqual(forced, [], `OpenCode forced a tool choice: ${JSON.stringify(forced)}`);
  assert.ok(gatewayRequests.some((body) => Array.isArray(body.tools) && body.tools.length > 0));

  // A hardened-runtime signing mismatch can let Bun finish the request and
  // then have AMFI kill it while it returns to executable memory. Do not let
  // teardown hide that packaged-only failure as a successful smoke.
  await new Promise<void>((resolve) => setTimeout(resolve, 250));
  assert.equal(fs.existsSync(path.join(runtimeRoot, 'cache', 'opencode', 'models.json')), false,
    'private OpenCode runtime must not fetch models.opencode.ai');
  assert.deepEqual(fs.readdirSync(path.join(runtimeRoot, 'config', 'opencode', 'node_modules')), [],
    'private OpenCode runtime must not install npm plugins in the background');
  assert.equal(child.exitCode, null, `OpenCode exited unexpectedly (${child.exitCode ?? child.signalCode})`);
  assert.equal(child.signalCode, null, `OpenCode exited unexpectedly (${child.signalCode})`);
  completed = true;
});

test('prewarmed native chats retain attribution, refresh configuration and release late-closing runtimes', { timeout: 90_000 }, async (t) => {
  const starts: Extract<TelemetryEvent, { event: 'agent_runtime_start_result' }>[] = [];
  const stops: Extract<TelemetryEvent, { event: 'agent_runtime_stop_result' }>[] = [];
  t.mock.method(telemetry, 'scoped', () => (input: TelemetryEvent) => {
    const event = telemetryEventSchema.parse(input);
    if (event.event === 'agent_runtime_start_result') starts.push(event);
    if (event.event === 'agent_runtime_stop_result') stops.push(event);
  });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-warm-native-')));
  const previousConfig = readAppConfigStrict();
  setHostedAccountSession({
    userId: 'warm-fixture', email: 'fixture@example.invalid', accessToken: 'fixture-only', sessionToken: 'fixture-only',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  let profiles = SMOKE_PROFILES.map(profile => ({ ...profile,
    id: profile.isDefault ? profile.id : 'claude-sonnet-5-5',
  }));
  const catalogReads: string[] = [];
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== '127.0.0.1') catalogReads.push(url.pathname);
    const now = Math.floor(Date.now() / 1000);
    const headers = { date: new Date(now * 1000).toUTCString() };
    if (url.pathname === '/api/auth/get-session') {
      return Response.json({
        session: { id: 'warm-session', expiresAt: new Date((now + 3600) * 1000).toISOString() },
        user: { id: 'warm-fixture', email: 'fixture@example.invalid', emailVerified: true },
      }, { headers });
    }
    if (url.pathname === '/api/auth/token') {
      const claims = Buffer.from(JSON.stringify({ sub: 'warm-fixture', session_id: 'warm-session', exp: now + 300 })).toString('base64url');
      return Response.json({ token: `fixture.${claims}.signature` }, { headers });
    }
    if (url.pathname === '/v1/agent/models') {
      return Response.json({ models: profiles });
    }
    assert.equal(url.hostname, '127.0.0.1', 'startup must not make model or other external requests');
    return originalFetch(input, init);
  });
  t.after(async () => {
    await stopOpenCodeRuntime();
    writeAppConfigStrict(previousConfig);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const context = { windowId: 'warm-window', directory: root };
  const first = createOpenCodeSessionRuntime(context);
  const firstClient = await first.client(root);
  assert.equal((await firstClient.mcp.status({ throwOnError: true })).data.stashbase?.status, 'connected');
  const firstSession = (await firstClient.session.create({ body: { title: 'First chat' }, throwOnError: true })).data;
  first.endTurn();
  await new Promise<void>(resolve => setImmediate(resolve));

  const second = createOpenCodeSessionRuntime(context);
  const secondClient = await second.client(root);
  assert.notEqual(first.attributionId, second.attributionId);
  const config = (await secondClient.config.get({ throwOnError: true })).data;
  const mcp = config.mcp!.stashbase as { environment: Record<string, string> };
  assert.equal(mcp.environment.STASHBASE_AGENT_SESSION_ID, second.attributionId);
  assert.equal((await secondClient.session.list({ throwOnError: true })).data.length, 1, 'warming must not create blank history');
  const secondSession = (await secondClient.session.create({ body: { title: 'Second chat' }, throwOnError: true })).data;
  assert.notEqual(firstSession.id, secondSession.id);
  await first.close();
  assert.equal((await secondClient.session.get({ path: { id: secondSession.id }, throwOnError: true })).data.title, 'Second chat');
  second.endTurn();
  await new Promise<void>(resolve => setImmediate(resolve));

  // An existing installation may have enabled Crew in previous chats.
  const retiredPreferences = {
    defaultAgentTools: { writer: { enabled: true, model: 'claude-sonnet-5-5' } },
    agentCrewChats: { [secondSession.id]: { writer: { enabled: true, model: 'claude-sonnet-5-5' } } },
  };
  writeAppConfigStrict({ ...readAppConfigStrict(), ...retiredPreferences });
  const third = createOpenCodeSessionRuntime(context);
  const thirdClient = await third.client(root);
  const thirdConfig = (await thirdClient.config.get({ throwOnError: true })).data;
  assert.equal((thirdConfig.mcp!.stashbase as typeof mcp).environment.STASHBASE_AGENT_TOOLS, undefined);
  assert.equal((await thirdClient.session.get({ path: { id: secondSession.id }, throwOnError: true })).data.title, 'Second chat');
  third.endTurn();
  await new Promise<void>(resolve => setImmediate(resolve));

  profiles = profiles.map(profile => ({ ...profile, version: profile.version + 1, outputTokenLimit: 4096 }));
  const fourth = createOpenCodeSessionRuntime(context);
  const fourthClient = await fourth.client(root);
  const fourthConfig = (await fourthClient.config.get({ throwOnError: true })).data;
  assert.equal(fourthConfig.provider!.stashbase!.models!['stashbase-agent-default']!.limit!.output, 4096);
  assert.deepEqual(catalogReads, ['/api/auth/get-session', '/api/auth/token', ...Array(4).fill('/v1/agent/models')],
    'the restored account refreshes once and each chat revalidates the main model catalog, even when Crew was enabled');
  await assert.rejects(fourth.client(path.dirname(root)), /another project/);
  // Drive the production history owner through a real native startup timeout
  // and successful retry. Readiness and retirement must have separate timings.
  const beforeRetry = starts.length;
  const timeout = globalThis.setTimeout;
  let forceTimeout = true;
  const forced = t.mock.method(globalThis, 'setTimeout', (fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (ms === 15_000 && forceTimeout) { forceTimeout = false; return timeout(fn, 1, ...args); }
    return timeout(fn, ms, ...args);
  });
  try {
    const [historyA, historyB] = await Promise.all([openCodeClient(root, true), openCodeClient(root, true)]);
    await historyA.session.list({ throwOnError: true });
    await historyB.session.list({ throwOnError: true });
    const attempts = starts.slice(beforeRetry);
    assert.deepEqual(attempts.map(event => event.outcome), ['failed', 'success'],
      'concurrent history readers share the failed startup and its one retry');
    assert.equal(attempts[1].retry_of, attempts[0].attempt_id);
    assert.equal(attempts[0].diagnostic?.code, 'OPENCODE_START_TIMEOUT');
    const measured = attempts[0].timings!;
    for (const phase of ['prepare_ms', 'spawn_ms', 'ready_wait_ms', 'cleanup_ms'] as const) {
      assert.ok(measured[phase] !== undefined, `failed startup omitted ${phase}`);
    }
    assert.ok(Object.values(measured).reduce((sum, value) => sum + value, 0) <= attempts[0].elapsed_ms + 3);
    assert.equal(attempts[1].timings?.cleanup_ms, undefined);
  } finally { forced.mock.restore(); }
  assert.equal(starts.at(-1)?.purpose, 'history');
  const historyAlias = `${root}-alias`;
  fs.symlinkSync(root, historyAlias, DIRECTORY_LINK);
  t.after(() => fs.rmSync(historyAlias, { recursive: true, force: true }));
  const history = openCodeHistoryActions();
  const aliasRows = await history.list(historyAlias) as Array<{ id: string }>;
  assert.ok(aliasRows.some(row => row.id === secondSession.id), 'canonical history remains visible through the registered alias');
  await history.replay!(secondSession.id, historyAlias);
  const unrelated = path.join(root, 'different-project');
  fs.mkdirSync(unrelated);
  await assert.rejects(history.replay!(secondSession.id, unrelated), /does not belong to this Chat scope/);
  assert.ok(starts.some(event => event.purpose === 'chat' && event.outcome === 'success'));
  assert.ok(starts.some(event => event.purpose === 'prewarm' && event.outcome === 'success'));
  for (const event of starts.filter(event => event.outcome === 'success')) {
    assert.equal(event.stage, 'ready');
    assert.equal(event.context?.runtime_version, BUNDLED_OPENCODE_VERSION);
    assert.equal(event.context?.process_start_id, event.attempt_id);
    assert.ok(event.first_output_ms !== undefined && event.first_output_ms <= event.elapsed_ms);
    assert.ok(event.timings?.prepare_ms !== undefined);
    assert.ok(event.timings.spawn_ms !== undefined);
    assert.ok(event.timings.ready_wait_ms !== undefined);
    assert.equal(event.timings.cleanup_ms, undefined, 'successful starts have no failure retirement');
    assert.ok(event.first_output_ms >= event.timings.prepare_ms + event.timings.spawn_ms - 2,
      'first output includes preparation and spawn, not just native readiness');
  }
  assert.equal(new Set(starts.map(event => event.attempt_id)).size, starts.length);
  await second.close();
  await third.close();
  // Hold one real runtime's final notification, without preventing its OS exit.
  // A later shutdown must stop other owners and eventually forget this failure.
  const emit = EventEmitter.prototype.emit;
  let releaseClose: (() => void) | undefined;
  let released = false;
  const held = t.mock.method(ChildProcess.prototype, 'emit', function (this: ChildProcess, event: string | symbol, ...args: unknown[]) {
    if (event === 'close' && !releaseClose && this.spawnargs.includes('serve')) {
      releaseClose = () => { if (!released) { released = true; emit.call(this, event, ...args); } };
      return true;
    }
    return emit.call(this, event, ...args);
  });
  try {
    const closing = fourth.close();
    await assert.rejects(closing, { code: 'AGENT_PROCESS_CLOSE_TIMEOUT' });
    await assert.rejects(stopOpenCodeRuntime(), { code: 'AGENT_PROCESS_CLOSE_TIMEOUT' });
    assert.ok(releaseClose);
    releaseClose();
    await new Promise<void>(resolve => setImmediate(resolve));
    await stopOpenCodeRuntime();
    await assert.rejects(closing, { code: 'AGENT_PROCESS_CLOSE_TIMEOUT' });
    const failure = stops.find(event => event.outcome === 'timeout');
    assert.ok(failure);
    assert.ok(starts.some(event => event.attempt_id === failure.context?.process_start_id));
    assert.deepEqual(stops.filter(event => event.attempt_id === failure.attempt_id).map(event => event.outcome),
      ['timeout', 'closed_after_timeout']);
  } finally { held.mock.restore(); releaseClose?.(); }
});
