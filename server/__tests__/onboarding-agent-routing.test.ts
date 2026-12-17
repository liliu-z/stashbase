import './isolated-home.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type { WebSocket } from 'ws';
import { createOpencodeClient } from '@opencode-ai/sdk';

import { filesystemPath } from '../filesystem-path.ts';
import { publishStagedRepository } from '../github-import.ts';
import { HostedAgentBroker } from '../hosted-agent-broker.ts';
import { OpenCodePanelSession } from '../opencode-agent.ts';
import {
  BUNDLED_OPENCODE_VERSION,
  buildOpenCodeConfig,
  bundledOpenCodeExecutable,
  openCodeRuntimeEnvironment,
} from '../opencode-runtime.ts';
import { createOnboardingWorkspace } from '../workspace-onboarding.ts';

const PROFILES = [
  {
    id: 'stashbase-agent-default',
    version: 4,
    displayName: 'Writer Fast',
    contextTokenLimit: 1_000_000,
    outputTokenLimit: 65_536,
    isDefault: true,
  },
];

class PanelSocket extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  events: Array<{ t: string; id?: string; delta?: string; name?: string; content?: string; isError?: boolean }> = [];
  send(value: string): void {
    const event = JSON.parse(value);
    this.events.push(event);
    this.emit('server-event', event);
  }
  close(): void {
    this.readyState = 3;
    this.emit('close');
  }
  waitFor(type: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const listener = (event: { t: string; message?: string }) => {
        if (event.t === 'error' || event.t === 'exit') {
          this.off('server-event', listener);
          reject(new Error(event.message ?? `Panel ${event.t}`));
          return;
        }
        if (event.t !== type) return;
        this.off('server-event', listener);
        resolve();
      };
      this.on('server-event', listener);
    });
  }
  request(event: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(event)));
  }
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

test(
  'bundled OpenCode receives unified composed workspace context, routes across modules, and runs Set me up without repeating seeded answers',
  { timeout: 60_000 },
  async (t) => {
    const executable = bundledOpenCodeExecutable();
    assert.ok(executable, 'bundled OpenCode executable is missing');
    assert.equal(
      execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim(),
      BUNDLED_OPENCODE_VERSION,
    );

    const fixtureRoot = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-onboard-agent-')),
    );
    const homeRoot = path.join(fixtureRoot, 'home');
    const runtimeRoot = path.join(fixtureRoot, 'runtime');
    fs.mkdirSync(homeRoot, { recursive: true });
    fs.mkdirSync(runtimeRoot, { recursive: true });

    const seoTemplateDir = path.resolve(process.cwd(), 'scratchpad', 'template-seo-article-writer');
    const registered: string[] = [];

    const workspace = await createOnboardingWorkspace(
      {
        workspaceName: 'Unified Studio',
        location: homeRoot,
        templates: [
          {
            id: 'software-architect',
            name: 'Software Architect',
            repo: 'https://github.com/stashbase-org/template-software-architect',
          },
          {
            id: 'linkedin-ghostwriter',
            name: 'LinkedIn Ghostwriter',
            repo: 'https://github.com/stashbase-org/template-linkedin-ghostwriter',
          },
          {
            id: 'seo-article-writer',
            name: 'SEO Article Writer',
            repo: 'https://github.com/stashbase-org/template-seo-article-writer',
          },
        ],
        seed: {
          interests: ['building-in-public', 'seo-blog'],
          goals: ['write-linkedin-posts', 'document-software-architecture', 'write-seo-articles'],
          otherInterest: 'local-first writing tools',
        },
      },
      {
        folderHome: () => homeRoot,
        fetch: globalThis.fetch,
        register: async (target) => {
          registered.push(target);
        },
        publish: publishStagedRepository,
        download: async (repo, destination) => {
          if (repo.repo === 'template-seo-article-writer') {
            fs.cpSync(seoTemplateDir, destination, { recursive: true });
            return;
          }
          if (repo.repo === 'template-software-architect') {
            fs.writeFileSync(
              path.join(destination, 'AGENTS.md'),
              '# Software Architect\n\nDesign modular architectures and document system boundaries.\n',
              'utf8',
            );
            fs.mkdirSync(path.join(destination, 'context'), { recursive: true });
            fs.writeFileSync(
              path.join(destination, 'context', 'system.md'),
              'ARCHITECTURE_BOUNDARY_NOTE: Modular local-first core.\n',
              'utf8',
            );
            return;
          }
          fs.writeFileSync(
            path.join(destination, 'AGENTS.md'),
            '# LinkedIn Ghostwriter\n\nWrite direct LinkedIn posts grounded in real project notes.\n',
            'utf8',
          );
          fs.mkdirSync(path.join(destination, 'context'), { recursive: true });
          fs.writeFileSync(
            path.join(destination, 'context', 'profile.md'),
            'MODULE_LINKEDIN_PROFILE_UNTOUCHED\n',
            'utf8',
          );
        },
      },
    );

    const workspacePath = filesystemPath.absolute(workspace.path);
    assert.deepEqual(registered, [workspace.path]);

    const gatewayRequests: Array<Record<string, unknown>> = [];
    const scriptedSteps: Array<{
      tool?: { name: string; arguments: string };
      reply?: string;
    }> = [
      {
        tool: {
          name: 'stashbase_read_file',
          arguments: JSON.stringify({
            path: path.join(workspacePath, 'modules', 'Software Architect', 'AGENTS.md'),
          }),
        },
      },
      {
        tool: {
          name: 'stashbase_read_file',
          arguments: JSON.stringify({
            path: path.join(workspacePath, 'modules', 'LinkedIn Ghostwriter', 'AGENTS.md'),
          }),
        },
      },
      {
        reply:
          'Drafted a LinkedIn post using modules/Software Architect/AGENTS.md and modules/LinkedIn Ghostwriter/AGENTS.md.',
      },
      {
        tool: {
          name: 'stashbase_read_file',
          arguments: JSON.stringify({
            path: path.join(workspacePath, 'workflows', 'setup.md'),
          }),
        },
      },
      {
        tool: {
          name: 'stashbase_read_file',
          arguments: JSON.stringify({
            path: path.join(workspacePath, 'context', 'profile.md'),
          }),
        },
      },
      {
        reply:
          'I see your interests (Building in Public, SEO & Blog Writing) and goals are already in context/profile.md. How do you like to work and write, and what should I avoid?',
      },
      {
        tool: {
          name: 'stashbase_write_file',
          arguments: JSON.stringify({
            path: path.join(workspacePath, 'context', 'profile.md'),
            content: `${fs.readFileSync(path.join(workspacePath, 'context', 'profile.md'), 'utf8').trimEnd()}\n\n## Working & writing style\n\n- Keep posts concise and direct.\n\n## Avoid\n\n- Avoid buzzwords.\n`,
          }),
        },
      },
      {
        reply: 'Saved your style and avoidance preferences to [profile.md](context/profile.md).',
      },
    ];

    const gateway = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      gatewayRequests.push(
        JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      );

      const step = scriptedSteps.shift() ?? { reply: 'ok' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = {
        id: 'chatcmpl-onboard-routing',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'stashbase-agent-default',
      };
      response.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [
            {
              index: 0,
              delta: step.tool
                ? {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: `onboard-tool-${gatewayRequests.length}`,
                        type: 'function',
                        function: step.tool,
                      },
                    ],
                  }
                : { role: 'assistant', content: step.reply ?? 'ok' },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      response.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: step.tool ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
        })}\n\n`,
      );
      response.end('data: [DONE]\n\n');
    });

    let ownedBroker: HostedAgentBroker | undefined;
    let ownedChild: ReturnType<typeof spawn> | undefined;
    let panel: OpenCodePanelSession | undefined;

    t.after(async () => {
      panel?.dispose();
      try {
        await ownedBroker?.close();
      } finally {
        try {
          if (ownedChild?.pid && ownedChild.exitCode == null && ownedChild.signalCode == null) {
            const exited = new Promise<void>((resolve) => ownedChild!.once('exit', () => resolve()));
            ownedChild.kill('SIGTERM');
            const force = setTimeout(() => ownedChild!.kill('SIGKILL'), 1_500);
            try {
              await exited;
            } finally {
              clearTimeout(force);
            }
          }
        } finally {
          gateway.closeAllConnections();
          await new Promise<void>((resolve) => gateway.close(() => resolve()));
          fs.rmSync(fixtureRoot, { recursive: true, force: true });
        }
      }
    });

    const gatewayPort = await listen(gateway);
    const broker = new HostedAgentBroker({
      accessToken: async () => 'fixture-account-token',
      fetch: globalThis.fetch,
      upstreamUrl: `http://127.0.0.1:${gatewayPort}/v1/chat/completions`,
      clientVersion: () => 'onboarding-agent-routing',
    });
    ownedBroker = broker;
    await broker.start();

    const model = broker.runtime('onboarding-agent-routing', workspacePath)!;
    broker.beginTurn('onboarding-agent-routing', '00000000-0000-4000-8000-000000000010');
    const serverPort = await unusedPort();
    const username = 'stashbase';
    const password = 'onboarding-routing-secret';
    const config = buildOpenCodeConfig(model, '/unused/stashbase-mcp', {}, PROFILES, workspacePath);

    // Local stdio MCP server exposing stashbase_read_file and stashbase_write_file scoped to workspacePath.
    const sdkEntry = pathToFileURL(
      path.resolve(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js'),
    ).href;
    const stdioEntry = pathToFileURL(
      path.resolve(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js'),
    ).href;
    const typesEntry = pathToFileURL(
      path.resolve(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/types.js'),
    ).href;
    const mcpFixture = path.join(fixtureRoot, 'mcp-fixture.mjs');
    fs.writeFileSync(
      mcpFixture,
      `
      import fs from 'node:fs';
      import path from 'node:path';
      import { Server } from '${sdkEntry}';
      import { StdioServerTransport } from '${stdioEntry}';
      import { CallToolRequestSchema, ListToolsRequestSchema } from '${typesEntry}';

      const root = ${JSON.stringify(workspacePath)};
      function safePath(requested) {
        const resolved = path.resolve(root, requested);
        const rel = path.relative(root, resolved);
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Out of workspace scope');
        return resolved;
      }

      const server = new Server({ name: 'stashbase', version: '0.0.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: 'read_file',
            description: 'Read a workspace file',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          },
          {
            name: 'write_file',
            description: 'Write a workspace file',
            inputSchema: {
              type: 'object',
              properties: { path: { type: 'string' }, content: { type: 'string' } },
              required: ['path', 'content'],
            },
          },
        ],
      }));
      server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        const target = safePath(params.arguments.path);
        if (params.name === 'read_file') {
          return { content: [{ type: 'text', text: fs.readFileSync(target, 'utf8') }] };
        }
        fs.writeFileSync(target, params.arguments.content, 'utf8');
        return { content: [{ type: 'text', text: 'wrote ' + path.relative(root, target) }] };
      });
      await server.connect(new StdioServerTransport());
      `,
      'utf8',
    );
    config.mcp = {
      stashbase: {
        type: 'local',
        command: [process.execPath, mcpFixture],
        enabled: true,
        timeout: 10_000,
      },
    };

    const child = spawn(
      executable,
      ['serve', '--hostname=127.0.0.1', `--port=${serverPort}`, '--pure', '--log-level=WARN'],
      {
        env: openCodeRuntimeEnvironment(config, username, password, runtimeRoot, process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    ownedChild = child;

    let startupOutput = '';
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(startupOutput || 'OpenCode startup timed out')),
        15_000,
      );
      const inspect = (chunk: Buffer) => {
        startupOutput += chunk.toString('utf8');
        if (!startupOutput.includes('opencode server listening')) return;
        clearTimeout(timer);
        resolve();
      };
      child.stdout.on('data', inspect);
      child.stderr.on('data', inspect);
      child.once('exit', (code) =>
        reject(new Error(`OpenCode exited during startup (${code}): ${startupOutput}`)),
      );
    });

    const client = createOpencodeClient({
      baseUrl: `http://127.0.0.1:${serverPort}`,
      directory: workspacePath,
      headers: {
        authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
      },
      throwOnError: true,
    });

    const socket = new PanelSocket();
    panel = new OpenCodePanelSession(
      socket as unknown as WebSocket,
      { windowId: 'onboarding-routing-window', folder: workspacePath, access: 'auto' },
      {
        models: async () => PROFILES,
        client: async () => client,
        beginTurn: (turnId, selected) => broker.beginTurn('onboarding-agent-routing', turnId, selected),
        complete: (profile, messages, signal) =>
          broker.complete('onboarding-agent-routing', profile, messages, signal),
        endTurn: () => broker.endTurn('onboarding-agent-routing'),
        onExit: () => () => {},
        close: async () => {},
      },
    );
    await socket.waitFor('ready');

    const runTurn = async (text: string) => {
      const done = socket.waitFor('turn-end');
      socket.request({ t: 'prompt', text });
      await done;
    };

    // Turn 1: Unified workspace instructions & cross-module routing.
    await runTurn('Draft a LinkedIn post explaining our software architecture.');
    const initialModelPayload = JSON.stringify(gatewayRequests[0]);
    assert.match(initialModelPayload, /Interested in: Building in Public, SEO & Blog Writing/);
    assert.match(initialModelPayload, /Software Architect/);
    assert.match(initialModelPayload, /LinkedIn Ghostwriter/);
    assert.match(initialModelPayload, /SEO Article Writer/);
    assert.match(initialModelPayload, /skip any question already answered in root `context\/profile\.md`/);

    const turn1Transcript = JSON.stringify(gatewayRequests.slice(0, 3));
    assert.match(turn1Transcript, /Design modular architectures and document system boundaries\./);
    assert.match(turn1Transcript, /Write direct LinkedIn posts grounded in real project notes\./);

    // Turn 2: "Set me up" reads unified setup & seeded root profile, skipping answered background questions.
    const setupStart = gatewayRequests.length;
    const setupEventStart = socket.events.length;
    await runTurn('Set me up');
    const setupPayload = JSON.stringify(gatewayRequests.slice(setupStart));
    assert.match(setupPayload, /1\. Shared profile questions/);
    assert.match(setupPayload, /Interested in: Building in Public, SEO & Blog Writing/);
    const setupReplyText = socket.events
      .slice(setupEventStart)
      .filter((event) => event.t === 'text')
      .map((event) => event.delta ?? '')
      .join('');
    assert.match(setupReplyText, /already in context\/profile\.md/);

    // Turn 3: Save style/avoidance answers to root context/profile.md without modifying module profiles.
    await runTurn('Keep posts concise and direct, avoid buzzwords.');
    const finalRootProfile = fs.readFileSync(path.join(workspacePath, 'context', 'profile.md'), 'utf8');
    assert.match(finalRootProfile, /Interested in: Building in Public, SEO & Blog Writing/);
    assert.match(finalRootProfile, /Keep posts concise and direct\./);
    assert.match(finalRootProfile, /Avoid buzzwords\./);
    assert.equal(
      fs.readFileSync(
        path.join(workspacePath, 'modules', 'LinkedIn Ghostwriter', 'context', 'profile.md'),
        'utf8',
      ),
      'MODULE_LINKEDIN_PROFILE_UNTOUCHED\n',
    );
  },
);
