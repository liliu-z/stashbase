/**
 * Shared 4-Engine Agent Conformance & Stateful Invariant Suite.
 *
 * Drives all four real Agent adapters (`claude`, `codex`, `antigravity`, `stashbase`)
 * through the exact same lifecycle scenarios, fault injections, and seeded stateful
 * action fuzzing, verifying global invariants on every emitted wire frame and
 * telemetry observation:
 *   I1. Valid user flows emit zero `application_error` events.
 *   I2. Every emitted WebSocket frame satisfies `agentServerEventSchema`.
 *   I3. Error/exit messages never leak internal AppData paths or raw ENOENT/SQLITE prose.
 *   I4. Empty sessions emit `resumable: false` (or omit `session-id` until prompt),
 *       and promote to `resumable: true` once a conversation turn starts.
 *   I5. Cross-folder resume / history access is rejected without disrupting live owners.
 *   I6. Missing sessions fail cleanly without falsely claiming another folder.
 *   I7. Disposal & folder-removal settle cleanly with zero active turns or leaked locks.
 */
import './isolated-home.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { WebSocket } from 'ws';
import {
  agentServerEventSchema,
  type AgentServerEvent,
} from '../../shared/protocols/websocket/agent-session.ts';
import { AgentSession as ClaudeSession } from '../agent.ts';
import { AntigravitySession } from '../antigravity-session-runtime.ts';
import { createAntigravityHistoryStore } from '../antigravity-history.ts';
import { claudeHistoryActions } from '../claude-history.ts';
import { CodexSession } from '../codex-session-runtime.ts';
import { attachAgentDiagnostics } from '../error-reporting.ts';
import { clearCurrentFolder, openProjectFolder, registerProjectFolderAsync, runWithWindowId } from '../folder.ts';
import { HostedAgentBroker } from '../hosted-agent-broker.ts';
import { PiPanelSession } from '../pi-agent.ts';
import { piHistoryActions } from '../pi-history.ts';
import { telemetry } from '../telemetry.ts';

type RuntimeId = 'claude' | 'codex' | 'antigravity' | 'stashbase';

const INTERNAL_PATH_LEAK = /ENOENT|EACCES|SQLITE_|chat\.json|session\.jsonl|AppData|Application Support|\/pi\/sessions\//i;

class ConformanceSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly events: AgentServerEvent[] = [];

  send(raw: string): void {
    const parsed: unknown = JSON.parse(raw);
    const validated = agentServerEventSchema.safeParse(parsed);
    assert.equal(
      validated.success,
      true,
      `wire frame violated agentServerEventSchema: ${raw}`,
    );
    const event = validated.data!;
    if ((event.t === 'error' || event.t === 'exit') && 'message' in event && event.message) {
      assert.doesNotMatch(
        event.message,
        INTERNAL_PATH_LEAK,
        `internal path or raw OS error leaked to client: ${event.message}`,
      );
    }
    this.events.push(event);
    this.emit('sent-event', event);
  }

  command(payload: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(payload));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }

  async waitFor<T extends AgentServerEvent['t']>(
    type: T,
    afterIndex = 0,
    timeoutMs = 5_000,
  ): Promise<Extract<AgentServerEvent, { t: T }>> {
    const find = () =>
      this.events.slice(afterIndex).find((e): e is Extract<AgentServerEvent, { t: T }> => e.t === type);
    const existing = find();
    if (existing) return existing;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('sent-event', onEvent);
        reject(new Error(`Timed out waiting for ${type}. Seen: ${JSON.stringify(this.events.slice(afterIndex))}`));
      }, timeoutMs);
      const onEvent = () => {
        const hit = find();
        if (!hit) return;
        clearTimeout(timer);
        this.off('sent-event', onEvent);
        resolve(hit);
      };
      this.on('sent-event', onEvent);
    });
  }
}

interface LiveConformanceSession {
  readonly runtime: RuntimeId;
  readonly ws: ConformanceSocket;
  readonly errors: unknown[];
  dispose(termination?: { kind: 'scope-removed'; folder: string }): void;
  turnInFlight(): boolean;
}

/** Minimal controllable fake Claude SDK query matching real CLI lifecycle:
 *  emits `system/init` immediately with a fresh session_id before any prompt,
 *  and responds to each pushed prompt with assistant text + result. */
function makeClaudeQuery(sessionId: string, promptRecords: Map<string, string>, cwd: string) {
  let closed = false;
  let releaseWait: (() => void) | null = null;
  const queue: Array<Record<string, unknown>> = [
    { type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-4-6', permissionMode: 'default' },
  ];
  const push = (msg: Record<string, unknown>) => {
    queue.push(msg);
    releaseWait?.();
    releaseWait = null;
  };
  return (args: { prompt: AsyncIterable<unknown>; options: { resume?: string } }) => {
    const activeId = args.options.resume ?? sessionId;
    if (args.options.resume) {
      queue[0] = { type: 'system', subtype: 'init', session_id: activeId, model: 'claude-sonnet-4-6', permissionMode: 'default' };
    }
    void (async () => {
      for await (const _msg of args.prompt) {
        if (closed) break;
        // Real Claude persists the `.jsonl` only once a prompt is processed.
        promptRecords.set(activeId, cwd);
        push({
          type: 'stream_event',
          session_id: activeId,
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Claude reply' } },
        });
        push({
          type: 'result',
          subtype: 'success',
          session_id: activeId,
          is_error: false,
          result: 'Claude reply',
        });
        push({ type: 'system', subtype: 'session_state_changed', session_id: activeId, state: 'idle' });
      }
      closed = true;
      releaseWait?.();
      releaseWait = null;
    })();
    const gen = {
      async supportedModels() {
        return [
          { value: 'claude-sonnet-4-6', displayName: 'Sonnet', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
          { value: 'claude-haiku-4-5', displayName: 'Haiku', supportsEffort: true, supportedEffortLevels: ['medium'] },
        ];
      },
      async supportedCommands() { return []; },
      async setModel() {},
      async setPermissionMode() {},
      async interrupt() { closed = true; releaseWait?.(); releaseWait = null; },
      async return() { closed = true; releaseWait?.(); releaseWait = null; return { value: undefined, done: true as const }; },
      [Symbol.asyncIterator]() {
        return {
          async next() {
            while (queue.length === 0 && !closed) {
              await new Promise<void>((resolve) => { releaseWait = resolve; });
            }
            if (queue.length > 0) return { value: queue.shift()!, done: false };
            return { value: undefined, done: true };
          },
        };
      },
    };
    return gen;
  };
}

/** Minimal controllable fake Codex app-server process. */
function makeCodexProcess(persistedThreads: Map<string, string>) {
  return (cwd: string) => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill() {
        if (proc.exitCode === null) {
          proc.exitCode = 0;
          proc.stdout.end();
          proc.stderr.end();
          queueMicrotask(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); });
        }
        return true;
      },
    });
    let buffer = '';
    let turnSeq = 0;
    const write = (payload: Record<string, unknown>) => {
      if (proc.exitCode === null) proc.stdout.write(`${JSON.stringify(payload)}\n`);
    };
    proc.stdin.setEncoding('utf8');
    proc.stdin.on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (msg.id === undefined || !msg.method) continue;
        switch (msg.method) {
          case 'initialize':
            write({ id: msg.id, result: { userAgent: 'codex-conformance' } });
            break;
          case 'model/list':
            write({
              id: msg.id,
              result: {
                data: [
                  { id: 'gpt-codex', displayName: 'GPT Codex', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
                ],
              },
            });
            break;
          case 'skills/list':
            write({ id: msg.id, result: { data: [{ cwd, skills: [] }] } });
            break;
          case 'thread/start': {
            const id = `codex-${randomUUID().slice(0, 8)}`;
            persistedThreads.set(id, cwd);
            write({ id: msg.id, result: { thread: { id, cwd, model: 'gpt-codex' }, reasoningEffort: 'high' } });
            break;
          }
          case 'thread/resume': {
            const threadId = String(msg.params?.threadId ?? '');
            const owner = persistedThreads.get(threadId);
            if (!owner) {
              write({ id: msg.id, error: { code: -32602, message: 'Codex thread not found.' } });
            } else {
              write({ id: msg.id, result: { thread: { id: threadId, cwd: owner, model: 'gpt-codex' }, reasoningEffort: 'high' } });
            }
            break;
          }
          case 'thread/name/set':
            write({ id: msg.id, result: {} });
            break;
          case 'turn/start': {
            const threadId = String(msg.params?.threadId ?? '');
            const turnId = `turn-${++turnSeq}`;
            write({ id: msg.id, result: { turn: { id: turnId } } });
            queueMicrotask(() => {
              write({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
              write({ method: 'item/agentMessage/delta', params: { delta: 'Codex reply' } });
              write({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
            });
            break;
          }
          case 'turn/interrupt':
            write({ id: msg.id, result: {} });
            break;
          default:
            write({ id: msg.id, result: {} });
        }
      }
    });
    return proc as unknown as ChildProcessWithoutNullStreams;
  };
}

/** Minimal controllable fake Antigravity ACP process. */
function makeAntigravityProcess(persistedSessions: Map<string, string>) {
  return (cwd: string) => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill() {
        if (proc.exitCode === null) {
          proc.exitCode = 0;
          proc.stdout.end();
          proc.stderr.end();
          queueMicrotask(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); });
        }
        return true;
      },
    });
    let buffer = '';
    const write = (payload: Record<string, unknown>) => {
      if (proc.exitCode === null) proc.stdout.write(`${JSON.stringify(payload)}\n`);
    };
    proc.stdin.setEncoding('utf8');
    proc.stdin.on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> };
        if (msg.id === undefined || !msg.method) continue;
        if (msg.method === 'initialize') {
          write({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: { resume: {}, close: {}, load: {} },
                _meta: { antigravity: { systemPrompt: { append: true } } },
              },
            },
          });
        } else if (msg.method === 'session/new' || msg.method === 'session/resume' || msg.method === 'session/load') {
          const requested = typeof msg.params?.sessionId === 'string' ? msg.params.sessionId : '';
          if (msg.method !== 'session/new' && requested && !persistedSessions.has(requested)) {
            write({ jsonrpc: '2.0', id: msg.id, error: { code: -32004, message: 'Antigravity session not found.' } });
            continue;
          }
          const sessionId = requested || `agy-${randomUUID().slice(0, 8)}`;
          persistedSessions.set(sessionId, cwd);
          write({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId,
              configOptions: [
                {
                  id: 'model',
                  category: 'model',
                  currentValue: 'gemini-3',
                  options: [{ value: 'gemini-3', name: 'Gemini 3' }],
                },
                {
                  id: 'thought_level',
                  category: 'thought_level',
                  currentValue: 'high',
                  options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
                },
                {
                  id: 'mode',
                  category: 'mode',
                  currentValue: 'default',
                  options: [{ value: 'default', name: 'Default' }],
                },
              ],
            },
          });
        } else if (msg.method === 'session/set_config_option') {
          write({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          const sessionId = String(msg.params?.sessionId ?? '');
          write({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Agy reply' } } },
          });
          write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else {
          write({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      }
    });
    return proc as unknown as ChildProcessWithoutNullStreams;
  };
}

function createConformanceRig(t: test.TestContext) {
  const previousRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  const root = fs.mkdtempSync(path.join(process.env.HOME!, 'stashbase-conformance-'));
  const folderA = path.join(root, 'project-a');
  const folderB = path.join(root, 'project-b');
  fs.mkdirSync(folderA);
  fs.mkdirSync(folderB);
  process.env.STASHBASE_LOCAL_DATA_ROOT = root;

  const claudePersisted = new Map<string, string>();
  const codexPersisted = new Map<string, string>();
  const agyPersisted = new Map<string, string>();
  const agyHistory = createAntigravityHistoryStore(path.join(root, 'agent-history', 'antigravity'));
  const agyCatalog = {
    remembered: () => [{ id: 'gemini-3', label: 'Gemini 3', defaultEffort: 'high', supportedEfforts: ['low', 'high'] }],
    fresh: async () => [{ id: 'gemini-3', label: 'Gemini 3', defaultEffort: 'high', supportedEfforts: ['low', 'high'] }],
  };

  const broker = new HostedAgentBroker({
    accessToken: async () => 'conformance-token',
    upstreamUrl: 'https://conformance.invalid/chat',
    clientVersion: () => 'conformance',
    fetch: async () => new Response(
      [
        `data: ${JSON.stringify({ id: 'pi-reply', choices: [{ index: 0, delta: { role: 'assistant', content: 'Pi reply' }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: 'pi-reply', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
        'data: [DONE]\n\n',
      ].join(''),
      { headers: { 'content-type': 'text/event-stream' } },
    ),
  });
  const piDeps = {
    start: broker.start.bind(broker),
    channel: broker.runtime.bind(broker),
    begin: broker.beginTurn.bind(broker),
    end: broker.endTurn.bind(broker),
    diagnostic: broker.diagnostic.bind(broker),
    release: broker.releaseChannel.bind(broker),
    profiles: async () => [{
      id: 'stashbase-agent-default',
      displayName: 'Fixture',
      version: 1,
      isDefault: true,
      contextTokenLimit: 128_000,
      outputTokenLimit: 8_000,
    }],
  };

  const openSessions: LiveConformanceSession[] = [];
  const allAppErrors: unknown[] = [];

  t.mock.method(telemetry, 'captureError', (...args: unknown[]) => { allAppErrors.push(args); });
  t.mock.method(telemetry, 'scoped', () => (event: { event?: string }) => {
    if (event?.event === 'application_error') allAppErrors.push(event);
  });

  t.after(async () => {
    for (const s of openSessions) s.dispose();
    await broker.close();
    runWithWindowId('conformance-a', () => clearCurrentFolder());
    runWithWindowId('conformance-b', () => clearCurrentFolder());
    if (previousRoot === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const open = (
    runtime: RuntimeId,
    options: { folder?: string; windowId?: string; resume?: string; effort?: string; model?: string; access?: 'auto' | 'turbo' } = {},
  ): LiveConformanceSession => {
    const folder = options.folder ?? folderA;
    const windowId = options.windowId ?? (folder === folderA ? 'conformance-a' : 'conformance-b');
    const ws = new ConformanceSocket();
    attachAgentDiagnostics(ws, runtime, randomUUID(), windowId);
    const errorsBefore = allAppErrors.length;
    let instance: { dispose(termination?: { kind: 'scope-removed'; folder: string }): void; turnInFlight(): boolean };

    if (runtime === 'claude') {
      const initSid = `claude-${randomUUID().slice(0, 8)}`;
      const session = new ClaudeSession(
        ws as unknown as WebSocket,
        windowId,
        (options.effort as 'low' | 'high' | undefined) ?? 'high',
        options.resume,
        options.access ?? 'auto',
        options.model,
        undefined,
        makeClaudeQuery(initSid, claudePersisted, folder) as never,
        () => '/fake/claude',
        async (sid, cwd) => {
          const owner = claudePersisted.get(sid);
          if (!owner) return 'not-found';
          return owner === cwd ? 'match' : 'mismatch';
        },
        folder,
      );
      session.begin();
      instance = session;
    } else if (runtime === 'codex') {
      const session = new CodexSession(
        ws as unknown as WebSocket,
        windowId,
        options.effort,
        options.resume,
        options.access ?? 'auto',
        options.model,
        folder,
        undefined,
        makeCodexProcess(codexPersisted),
      );
      session.begin();
      instance = session;
    } else if (runtime === 'antigravity') {
      const session = new AntigravitySession(
        ws as unknown as WebSocket,
        windowId,
        options.effort,
        options.resume,
        options.access ?? 'auto',
        options.model,
        folder,
        undefined,
        makeAntigravityProcess(agyPersisted),
        agyHistory,
        agyCatalog,
        () => [],
      );
      session.begin();
      instance = session;
    } else {
      const session = new PiPanelSession(
        ws as unknown as WebSocket,
        {
          windowId,
          folder,
          resume: options.resume,
          access: options.access ?? 'auto',
          model: options.model,
          effort: options.effort,
        },
        piDeps,
      );
      instance = session;
    }

    const handle: LiveConformanceSession = {
      runtime,
      ws,
      get errors() { return allAppErrors.slice(errorsBefore); },
      dispose(termination) { instance.dispose(termination); },
      turnInFlight() { return instance.turnInFlight(); },
    };
    openSessions.push(handle);
    return handle;
  };

  return {
    folderA,
    folderB,
    agyHistory,
    claudePersisted,
    allAppErrors,
    open,
    async initFolders() {
      await registerProjectFolderAsync(folderA);
      await registerProjectFolderAsync(folderB);
      await runWithWindowId('conformance-a', () => openProjectFolder(folderA));
      await runWithWindowId('conformance-b', () => openProjectFolder(folderB));
    },
  };
}

const ALL_RUNTIMES: readonly RuntimeId[] = ['claude', 'codex', 'antigravity', 'stashbase'];

test('4-engine conformance: empty session init, resumable promotion, prompt, resume, and zero application_error', async (t) => {
  const rig = createConformanceRig(t);
  await rig.initFolders();

  for (const runtime of ALL_RUNTIMES) {
    await t.test(runtime, async () => {
      const errorsAtStart = rig.allAppErrors.length;

      // 1. Fresh empty session connects and becomes ready with zero errors.
      const empty = rig.open(runtime);
      await empty.ws.waitFor('ready');
      // Any `session-id` emitted before the first prompt MUST explicitly declare `resumable: false`.
      const prePromptIds = empty.ws.events.filter((e): e is Extract<AgentServerEvent, { t: 'session-id' }> => e.t === 'session-id');
      for (const frame of prePromptIds) {
        assert.equal(frame.resumable, false, `${runtime} emitted pre-prompt session-id without resumable: false`);
      }

      // Idle option changes on an empty session must not error.
      empty.ws.command({ t: 'set-mode', mode: 'turbo' });
      empty.ws.command({ t: 'set-mode', mode: 'auto' });
      empty.dispose();

      // 2. Fresh session with one real prompt promotes `session-id` to `resumable: true`.
      const live = rig.open(runtime);
      await live.ws.waitFor('ready');
      const turnOffset = live.ws.events.length;
      live.ws.command({ t: 'prompt', text: 'Summarize the draft.' });
      const turnEnd = await live.ws.waitFor('turn-end', turnOffset);
      assert.equal(turnEnd.isError, false);
      assert.equal(live.turnInFlight(), false);

      const resumableId = [...live.ws.events]
        .reverse()
        .find((e): e is Extract<AgentServerEvent, { t: 'session-id' }> => e.t === 'session-id' && e.resumable === true)?.id;
      assert.ok(resumableId, `${runtime} must emit a resumable: true session-id once a turn has run`);

      // Wait briefly for Antigravity async history flush before closing.
      await new Promise((resolve) => setTimeout(resolve, 25));
      live.dispose();
      await new Promise((resolve) => setTimeout(resolve, 25));

      // 3. Reopening with `resume` in the same folder succeeds and handles a follow-up turn.
      const resumed = rig.open(runtime, { resume: resumableId });
      await resumed.ws.waitFor('ready');
      const followOffset = resumed.ws.events.length;
      resumed.ws.command({ t: 'prompt', text: 'Continue with section two.' });
      const followEnd = await resumed.ws.waitFor('turn-end', followOffset);
      assert.equal(followEnd.isError, false);
      resumed.dispose();

      // Invariant I1: zero application_error across the entire valid flow.
      assert.deepEqual(
        rig.allAppErrors.slice(errorsAtStart),
        [],
        `${runtime} emitted unexpected application_error during valid lifecycle`,
      );
    });
  }
});

test('4-engine conformance: cross-folder isolation, missing-session honesty, and clean scope retirement', async (t) => {
  const rig = createConformanceRig(t);
  await rig.initFolders();

  // Seed one persisted session in folderA across all 4 engines and verify cross-folder rejection.
  for (const runtime of ALL_RUNTIMES) {
    const s = rig.open(runtime, { folder: rig.folderA });
    await s.ws.waitFor('ready');
    const offset = s.ws.events.length;
    s.ws.command({ t: 'prompt', text: 'Seed folder A conversation.' });
    await s.ws.waitFor('turn-end', offset);
    const id = [...s.ws.events]
      .reverse()
      .find((e): e is Extract<AgentServerEvent, { t: 'session-id' }> => e.t === 'session-id' && e.resumable === true)?.id;
    assert.ok(id);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Cross-folder resume while original session is STILL LIVE in folderA must fail
    // with a folder-ownership or active-owner error and MUST NOT dispose the live session.
    const foreign = rig.open(runtime, { folder: rig.folderB, resume: id });
    const exit = await foreign.ws.waitFor('exit');
    assert.ok('message' in exit && typeof exit.message === 'string');
    assert.match(exit.message, /different folder|does not belong|already open/i);
    assert.equal(s.ws.readyState, 1, `${runtime} cross-folder resume must not disturb live owner in folderA`);

    // Scope retirement cleanly emits structured scope-removed exit.
    s.dispose({ kind: 'scope-removed', folder: rig.folderA });
    assert.ok(
      s.ws.events.some((e) => e.t === 'exit' && 'reason' in e && e.reason === 'scope-removed'),
      `${runtime} must emit structured scope-removed exit`,
    );

    // After folderA session closes, folderB still cannot resume it!
    await new Promise((resolve) => setTimeout(resolve, 25));
    const foreignAfterClose = rig.open(runtime, { folder: rig.folderB, resume: id });
    const exitAfterClose = await foreignAfterClose.ws.waitFor('exit');
    assert.ok('message' in exitAfterClose && typeof exitAfterClose.message === 'string');
    assert.match(exitAfterClose.message, /different folder|does not belong/i);
  }

  // Missing-session HTTP history checks must return 404 without leaking internal paths.
  const claudeHist = claudeHistoryActions({ belongsToFolder: async () => false });
  const piHist = piHistoryActions();
  const agyHist = rig.agyHistory.actions();
  for (const [name, hist] of [['claude', claudeHist], ['stashbase', piHist], ['antigravity', agyHist]] as const) {
    for (const op of ['messages', 'replay', 'rename', 'remove'] as const) {
      await assert.rejects(
        async () => {
          if (op === 'messages') await hist.messages('nonexistent-id', rig.folderA);
          else if (op === 'replay') await hist.replay!('nonexistent-id', rig.folderA);
          else if (op === 'rename') await hist.rename('nonexistent-id', 'Title', rig.folderA);
          else await hist.remove('nonexistent-id', rig.folderA);
        },
        (error: unknown) => {
          const status = (error as { status?: number }).status;
          const message = error instanceof Error ? error.message : String(error);
          assert.equal(status, 404, `${name}.history.${op} must reject with HTTP 404, got ${status}: ${message}`);
          assert.doesNotMatch(message, INTERNAL_PATH_LEAK, `${name}.history.${op} leaked internal path: ${message}`);
          return true;
        },
      );
    }
  }
});

test('4-engine stateful fuzzer: deterministic random action sequences preserve all invariants', async (t) => {
  const rig = createConformanceRig(t);
  await rig.initFolders();

  // Deterministic LCG PRNG so CI failures are 100% reproducible.
  const makeRng = (seed: number) => {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
  };

  for (const [runtimeIndex, runtime] of ALL_RUNTIMES.entries()) {
    await t.test(`${runtime} seeded fuzz`, async () => {
      const rand = makeRng(0x5a57_0001 + runtimeIndex * 97);
      const errorsAtStart = rig.allAppErrors.length;
      const trace: string[] = [];

      let current = rig.open(runtime);
      await current.ws.waitFor('ready');
      let lastResumableId: string | undefined;

      const syncResumable = () => {
        const hit = [...current.ws.events]
          .reverse()
          .find((e): e is Extract<AgentServerEvent, { t: 'session-id' }> => e.t === 'session-id' && e.resumable === true);
        if (hit) lastResumableId = hit.id;
      };

      for (let step = 0; step < 18; step++) {
        const roll = rand();
        if (roll < 0.2) {
          const mode = rand() < 0.5 ? 'auto' : 'turbo';
          trace.push(`set-mode(${mode})`);
          current.ws.command({ t: 'set-mode', mode });
        } else if (roll < 0.35) {
          trace.push('refresh-skills');
          current.ws.command({ t: 'refresh-skills' });
        } else if (roll < 0.65) {
          trace.push(`prompt(#${step})`);
          const offset = current.ws.events.length;
          current.ws.command({ t: 'prompt', text: `Fuzz prompt ${step}` });
          const end = await current.ws.waitFor('turn-end', offset);
          assert.equal(end.isError, false, `step ${step} failed on ${runtime}; trace=${trace.join(' -> ')}`);
          syncResumable();
        } else if (roll < 0.85) {
          // Reconnect: omit resume when unpersisted, pass resume once persisted.
          syncResumable();
          trace.push(`reopen(resume=${lastResumableId ? 'yes' : 'no'})`);
          current.dispose();
          await new Promise((resolve) => setTimeout(resolve, 15));
          current = rig.open(runtime, {
            resume: lastResumableId,
            effort: rand() < 0.5 ? 'low' : 'high',
          });
          await current.ws.waitFor('ready');
          syncResumable();
        } else {
          // Idle interrupt is a safe no-op.
          trace.push('interrupt-idle');
          current.ws.command({ t: 'interrupt' });
        }
      }

      current.dispose();
      assert.equal(current.turnInFlight(), false);
      assert.deepEqual(
        rig.allAppErrors.slice(errorsAtStart),
        [],
        `${runtime} emitted application_error during fuzz trace: ${trace.join(' -> ')}`,
      );
    });
  }
});

test('4-engine adversarial conformance: zero-delay reconnect, startup option races, and missing-session honesty', async (t) => {
  const rig = createConformanceRig(t);
  await rig.initFolders();

  for (const runtime of ALL_RUNTIMES) {
    await t.test(`${runtime} adversarial`, async () => {
      const errorsAtStart = rig.allAppErrors.length;

      // 1. Options sent BEFORE `ready` must never crash or produce application_error.
      const racing = rig.open(runtime);
      racing.ws.command({ t: 'set-mode', mode: 'turbo' });
      racing.ws.command({ t: 'set-model', model: undefined });
      racing.ws.command({ t: 'prompt', text: '   ' }); // whitespace-only no-op
      await racing.ws.waitFor('ready');
      const turnOffset = racing.ws.events.length;
      racing.ws.command({ t: 'prompt', text: 'First persisted turn' });
      const firstEnd = await racing.ws.waitFor('turn-end', turnOffset);
      assert.equal(firstEnd.isError, false);
      const id = [...racing.ws.events]
        .reverse()
        .find((e): e is Extract<AgentServerEvent, { t: 'session-id' }> => e.t === 'session-id' && e.resumable === true)?.id;
      assert.ok(id);

      // 2. Zero-delay same-window reconnect: close old WS and open replacement on the SAME tick!
      racing.ws.close();
      const rapid = rig.open(runtime, { resume: id, effort: 'low' });
      await rapid.ws.waitFor('ready');
      const secondOffset = rapid.ws.events.length;
      rapid.ws.command({ t: 'prompt', text: 'Follow-up after zero-delay reconnect' });
      const secondEnd = await rapid.ws.waitFor('turn-end', secondOffset);
      assert.equal(secondEnd.isError, false);
      rapid.dispose();

      assert.deepEqual(
        rig.allAppErrors.slice(errorsAtStart),
        [],
        `${runtime} emitted application_error during zero-delay reconnect / pre-ready options`,
      );

      // 3. Missing-session resume must fail honestly (never claim another folder, never leak internal paths).
      if (runtime === 'claude' || runtime === 'stashbase' || runtime === 'codex') {
        const missing = rig.open(runtime, { resume: `nonexistent-${runtime}-id` });
        const exit = await missing.ws.waitFor('exit');
        assert.ok('message' in exit && typeof exit.message === 'string' && exit.message.length > 0);
        assert.doesNotMatch(exit.message, /different folder|does not belong/i,
          `${runtime} falsely blamed another folder for a missing session: ${exit.message}`);
        assert.doesNotMatch(exit.message, INTERNAL_PATH_LEAK);
      }
    });
  }
});
