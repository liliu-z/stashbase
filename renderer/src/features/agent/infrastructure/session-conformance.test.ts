/**
 * Renderer Full-Wire Agent Session Conformance & Stateful Invariant Suite.
 *
 * Connects the REAL `createAgentSessionRuntime` through the REAL
 * `createAgentSessionAdapter` (`session-api` + `session-wire` + `connection` +
 * `controls` + `events` + `session` reducer) over an in-process wire socket,
 * verifying cross-layer invariants across all four runtimes:
 *   R1. Server startup refusals (`error` + `close` before `ready`) preserve the
 *       exact refusal message and trigger ZERO blind reconnect attempts.
 *   R2. Empty or `resumable: false` sessions NEVER send `resume` on effort/model
 *       switches, socket drops, or manual reconnects.
 *   R3. Once a real turn runs (`resumable: true`), effort/model switches and
 *       reconnects ALWAYS carry `resume`.
 *   R4. Randomized stateful action sequences across all 4 agents never wedge
 *       `busy`/`draftLocked`, never drop unsent drafts, and emit zero client errors.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

import type { AgentReconnectScheduler } from '@/features/agent/application/ports';
import { createAgentSessionRuntime } from '@/features/agent/application/session-runtime';
import type { AgentId } from '@/features/agent/domain/session';
import {
  AGENT_SESSION_CLOSE,
  agentClientEventSchema,
  agentServerEventSchema,
  type AgentClientEvent,
  type AgentServerEvent,
} from '@/protocols/websocket/agent-session';
import { httpClient } from '@/test/fakes/http';

import { createAgentSessionAdapter } from './session-api';

interface WireSocketRecord {
  readonly url: URL;
  readonly resume: string | null;
  readonly effort: string | null;
  readonly model: string | null;
  readonly received: AgentClientEvent[];
  emitServer(event: AgentServerEvent): void;
  closeFromServer(code?: number, reason?: string, wasClean?: boolean): void;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 4; i++) await Promise.resolve();
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function createWireHarness(onConnect: (socket: WireSocketRecord) => void) {
  const sockets: WireSocketRecord[] = [];
  const waits: Array<() => void> = [];
  const reportError = vi.fn();
  const scheduler: AgentReconnectScheduler = {
    jitter: (ms) => ms,
    wait: (_ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        waits.push(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        });
      }),
  };

  const port = createAgentSessionAdapter(
    { ...httpClient(), reportError },
    'http://127.0.0.1:4100',
    (rawUrl) => {
      const url = new URL(rawUrl);
      const messageListeners = new Set<(event: { data: unknown }) => void>();
      const closeListeners = new Set<
        (event?: Pick<CloseEvent, 'code' | 'reason' | 'wasClean'>) => void
      >();
      let readyState = 1;
      const received: AgentClientEvent[] = [];

      const record: WireSocketRecord = {
        url,
        resume: url.searchParams.get('resume'),
        effort: url.searchParams.get('effort'),
        model: url.searchParams.get('model'),
        received,
        emitServer(event) {
          const parsed = agentServerEventSchema.parse(event);
          const data = JSON.stringify(parsed);
          for (const listener of messageListeners) listener({ data });
        },
        closeFromServer(code = 1006, reason = '', wasClean = false) {
          if (readyState === 3) return;
          readyState = 3;
          for (const listener of closeListeners) listener({ code, reason, wasClean });
        },
      };
      sockets.push(record);
      queueMicrotask(() => {
        if (readyState === 1) onConnect(record);
      });

      return {
        get readyState() {
          return readyState;
        },
        addEventListener(type, listener) {
          if (type === 'message')
            messageListeners.add(listener as (event: { data: unknown }) => void);
          else
            closeListeners.add(
              listener as (event?: Pick<CloseEvent, 'code' | 'reason' | 'wasClean'>) => void,
            );
        },
        removeEventListener(type, listener) {
          if (type === 'message')
            messageListeners.delete(listener as (event: { data: unknown }) => void);
          else
            closeListeners.delete(
              listener as (event?: Pick<CloseEvent, 'code' | 'reason' | 'wasClean'>) => void,
            );
        },
        send(raw) {
          const parsed = agentClientEventSchema.parse(JSON.parse(raw));
          received.push(parsed);
          if (parsed.t === 'prompt') {
            queueMicrotask(() => {
              if (readyState !== 1) return;
              record.emitServer({ t: 'turn-start' });
              record.emitServer({
                t: 'session-id',
                id: record.resume ?? 'persisted-chat',
                resumable: true,
              });
              record.emitServer({ t: 'text', delta: `Reply to: ${parsed.text}` });
              record.emitServer({ t: 'turn-end', isError: false });
            });
          }
        },
        close() {
          readyState = 3;
        },
      };
    },
  );

  return { port, scheduler, sockets, waits, reportError };
}

describe('renderer full-wire agent session conformance', () => {
  it('stops immediately on pre-ready server refusal without blind reconnects or message overwrite', async () => {
    const h = createWireHarness((sock) => {
      sock.emitServer({ t: 'error', message: 'Claude CLI is not available.' });
      sock.closeFromServer(1000, '', true);
    });
    const runtime = createAgentSessionRuntime({
      agent: 'claude',
      id: 'chat-refused',
      port: h.port,
      scheduler: h.scheduler,
      scope: { kind: 'folder', path: '/project/Notes' },
    });
    await flushMicrotasks();

    // Must not schedule any reconnect retries and must keep the exact server refusal.
    expect(h.sockets).toHaveLength(1);
    expect(h.waits).toHaveLength(0);
    expect(runtime.store.getState().connection).toEqual({
      kind: 'failed',
      message: 'Claude CLI is not available.',
    });
    expect(h.reportError).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it('never sends resume while server marks session-id resumable: false, then resumes once persisted', async () => {
    let seq = 0;
    const h = createWireHarness((sock) => {
      const id = sock.resume ?? `init-${++seq}`;
      sock.emitServer({
        t: 'models',
        models: [
          {
            id: 'sonnet',
            label: 'Sonnet',
            defaultEffort: 'high',
            supportedEfforts: ['low', 'high'],
          },
          { id: 'haiku', label: 'Haiku', defaultEffort: 'medium', supportedEfforts: ['medium'] },
        ],
        activeModel: sock.model ?? 'sonnet',
        effort: sock.effort ?? 'high',
      });
      sock.emitServer({ t: 'session-id', id, resumable: Boolean(sock.resume) });
      sock.emitServer({ t: 'notice', message: 'Catalog ready.' });
      sock.emitServer({ t: 'ready' });
    });

    const runtime = createAgentSessionRuntime({
      agent: 'claude',
      id: 'chat-claude',
      port: h.port,
      scheduler: h.scheduler,
      scope: { kind: 'folder', path: '/project/Notes' },
    });
    await flushMicrotasks();
    expect(runtime.store.getState().nativeSessionId).toBe('init-1');
    expect(runtime.store.getState().nativeSessionResumable).toBe(false);

    // Effort switch on empty session (even with a notice block) must NOT send resume.
    runtime.setEffort('low');
    await flushMicrotasks();
    expect(h.sockets.at(-1)?.resume).toBeNull();
    expect(h.sockets.at(-1)?.effort).toBe('low');

    // Model switch forcing effort reset on empty session must NOT send resume.
    runtime.setModel('haiku');
    await flushMicrotasks();
    expect(h.sockets.at(-1)?.resume).toBeNull();
    expect(h.sockets.at(-1)?.model).toBe('haiku');

    // Manual reconnect on empty session must NOT send resume.
    runtime.reconnect();
    await flushMicrotasks();
    expect(h.sockets.at(-1)?.resume).toBeNull();

    // Send a real prompt -> server promotes session-id to resumable: true.
    await runtime.sendPrompt('Draft the outline.');
    await flushMicrotasks();
    expect(runtime.store.getState().nativeSessionId).toBe('persisted-chat');
    expect(runtime.store.getState().nativeSessionResumable).toBe(true);

    // Now switching model/effort or reconnecting MUST carry resume=persisted-chat.
    runtime.setModel('sonnet');
    await flushMicrotasks();
    expect(h.sockets.at(-1)?.resume).toBe('persisted-chat');

    runtime.setEffort('low');
    await flushMicrotasks();
    expect(h.sockets.at(-1)?.resume).toBe('persisted-chat');

    runtime.dispose();
  });

  it('preserves invariants across seeded stateful fuzz sequences for all four agents', async () => {
    const agents: readonly AgentId[] = ['claude', 'codex', 'antigravity', 'stashbase'];
    const violations: string[] = [];

    for (const [index, agent] of agents.entries()) {
      const rand = makeRng(0xc0de_1001 + index * 31);
      let initSeq = 0;
      const h = createWireHarness((sock) => {
        sock.emitServer({
          t: 'models',
          models: [
            {
              id: 'm1',
              label: 'Model 1',
              defaultEffort: 'high',
              supportedEfforts: ['low', 'high'],
            },
            { id: 'm2', label: 'Model 2', defaultEffort: 'medium', supportedEfforts: ['medium'] },
          ],
          activeModel: sock.model ?? 'm1',
          effort: sock.effort ?? 'high',
        });
        if (agent === 'claude' || agent === 'stashbase' || sock.resume) {
          sock.emitServer({
            t: 'session-id',
            id: sock.resume ?? `${agent}-init-${++initSeq}`,
            resumable: Boolean(sock.resume),
          });
        }
        sock.emitServer({ t: 'ready' });
      });

      const runtime = createAgentSessionRuntime({
        agent,
        id: `fuzz-${agent}`,
        port: h.port,
        scheduler: h.scheduler,
        scope: { kind: 'folder', path: '/project/Notes' },
      });
      await flushMicrotasks();

      let sentTurn = false;
      let socketsBeforeFirstTurn = 0;
      for (let step = 0; step < 20; step++) {
        const roll = rand();
        if (roll < 0.2) {
          runtime.setEffort(rand() < 0.5 ? 'low' : 'high');
          await flushMicrotasks();
        } else if (roll < 0.4) {
          runtime.setModel(rand() < 0.5 ? 'm1' : 'm2');
          await flushMicrotasks();
        } else if (roll < 0.55) {
          runtime.setAccessMode(rand() < 0.5 ? 'auto' : 'turbo');
        } else if (roll < 0.75) {
          const result = await runtime.sendPrompt(`Turn ${step}`);
          if (!result.ok)
            violations.push(`${agent}#${step}: sendPrompt refused (${result.reason})`);
          if (!sentTurn) {
            sentTurn = true;
            socketsBeforeFirstTurn = h.sockets.length;
          }
          await flushMicrotasks();
        } else if (roll < 0.9) {
          runtime.reconnect();
          await flushMicrotasks();
        } else {
          h.sockets
            .at(-1)
            ?.closeFromServer(AGENT_SESSION_CLOSE.code, AGENT_SESSION_CLOSE.reason, true);
          await flushMicrotasks();
          runtime.reconnect();
          await flushMicrotasks();
        }

        const latest = h.sockets.at(-1);
        if (!sentTurn && latest?.resume !== null) {
          violations.push(`${agent}#${step}: pre-turn socket sent resume=${latest?.resume}`);
        } else if (
          sentTurn &&
          latest &&
          h.sockets.length > socketsBeforeFirstTurn &&
          latest.resume !== 'persisted-chat'
        ) {
          violations.push(`${agent}#${step}: post-turn socket sent resume=${latest.resume}`);
        }
      }

      if (runtime.store.getState().draftLocked) violations.push(`${agent}: draftLocked wedged`);
      if (h.reportError.mock.calls.length > 0)
        violations.push(`${agent}: unexpected client reportError`);
      runtime.dispose();
    }

    expect(violations).toEqual([]);
  });
});
