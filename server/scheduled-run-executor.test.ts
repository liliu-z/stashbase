import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppConfigFile } from './app-config.ts';
import type { AgentAdapter, AgentConnectionOptions } from './agent-contract.ts';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { createScheduledTaskStore } from './scheduled-tasks.ts';
import { filesystemPath } from './filesystem-path.ts';
import {
  buildScheduledPrompt,
  executeHeadlessScheduledRun,
  startHeadlessScheduledRun,
} from './scheduled-run-executor.ts';

function memoryStore() {
  let stored: AppConfigFile = {};
  const store = createScheduledTaskStore({
    read: () => structuredClone(stored),
    readFallback: () => structuredClone(stored),
    write: (next) => { stored = structuredClone(next); },
    now: () => new Date(2026, 9, 16, 8, 1),
    createId: () => 'run-headless-1',
  });
  return { store };
}

test('headless scheduled executor runs in turbo mode, records summary, and renames history', async () => {
  const { store } = memoryStore();
  const root = '/projects/brief';
  store.setEnabled(root, 'brief', true);
  const claimed = store.claim(root, 'brief', { trigger: 'manual' });
  assert.equal(claimed.ok, true);
  if (!claimed.ok) return;

  const received: AgentConnectionOptions[] = [];
  let receivedPrompt = '';
  let renamed: { id: string; title: string; folder: string } | null = null;

  const adapter: Pick<AgentAdapter, 'attach' | 'history'> = {
    attach(ws: AgentRuntimeSocket, options: AgentConnectionOptions) {
      received.push(options);
      ws.on('message', (raw: Buffer) => {
        const msg = JSON.parse(String(raw)) as { t: string; text?: string };
        if (msg.t === 'prompt') {
          receivedPrompt = msg.text ?? '';
          ws.send(JSON.stringify({ t: 'session-id', id: 'sess-99' }));
          ws.send(JSON.stringify({ t: 'turn-start' }));
          ws.send(JSON.stringify({ t: 'text', delta: 'Morning summary ready.' }));
          ws.send(JSON.stringify({ t: 'turn-end', isError: false }));
        }
      });
      queueMicrotask(() => ws.send(JSON.stringify({ t: 'ready' })));
    },
    history: {
      list: async () => [],
      messages: async () => [],
      replay: async () => ({ protocol: 2, messages: [], effort: null }),
      rename: async (id, title, folder) => {
        renamed = { id, title, folder };
        return { id, title, lastModified: Date.now(), hasContent: true, cwd: folder };
      },
      remove: async () => {},
    },
  };

  const result = await executeHeadlessScheduledRun(adapter, store, {
    folderPath: root,
    taskId: 'brief',
    runId: claimed.runId,
    agent: 'claude',
    prompt: 'Draft the daily brief.',
    files: ['notes.md'],
    title: 'Brief · Oct 16',
  });

  assert.equal(received[0]?.access, 'turbo');
  assert.equal(received[0]?.folder, root);
  assert.equal(receivedPrompt, `Draft the daily brief.\n\nAttached files:\n- ${filesystemPath.join(root, 'notes.md')}`);
  assert.deepEqual(result, {
    status: 'completed',
    sessionId: 'sess-99',
    summary: 'Morning summary ready.',
    reason: null,
  });
  assert.deepEqual(renamed, { id: 'sess-99', title: 'Brief · Oct 16', folder: root });
  const recorded = store.states(root)('brief').runs[0];
  assert.equal(recorded?.status, 'completed');
  assert.equal(recorded?.sessionId, 'sess-99');
  assert.equal(recorded?.summary, 'Morning summary ready.');
});

test('headless scheduled executor declines unattended clarifying questions instead of hanging', async () => {
  const { store } = memoryStore();
  const root = '/projects/brief';
  store.setEnabled(root, 'brief', true);
  const claimed = store.claim(root, 'brief', { trigger: 'manual' });
  assert.equal(claimed.ok, true);
  if (!claimed.ok) return;

  const replies: Array<{ t: string; allow?: boolean }> = [];
  const adapter: Pick<AgentAdapter, 'attach' | 'history'> = {
    attach(ws: AgentRuntimeSocket) {
      ws.on('message', (raw: Buffer) => {
        const msg = JSON.parse(String(raw)) as { t: string; allow?: boolean };
        if (msg.t === 'prompt') {
          ws.send(JSON.stringify({ t: 'session-id', id: 'sess-q' }));
          ws.send(JSON.stringify({
            t: 'permission',
            id: 'perm-1',
            toolUseId: 'tool-1',
            name: 'AskUserQuestion',
            title: 'Which branch?',
            input: {},
          }));
        } else if (msg.t === 'permission-reply') {
          replies.push(msg);
          ws.send(JSON.stringify({ t: 'turn-end', isError: false }));
        }
      });
      queueMicrotask(() => ws.send(JSON.stringify({ t: 'ready' })));
    },
    history: {
      list: async () => [],
      messages: async () => [],
      replay: async () => ({ protocol: 2, messages: [], effort: null }),
      rename: async () => { throw new Error('unused'); },
      remove: async () => {},
    },
  };

  const result = await executeHeadlessScheduledRun(adapter, store, {
    folderPath: root,
    taskId: 'brief',
    runId: claimed.runId,
    agent: 'claude',
    prompt: 'Run check',
    title: 'Check · Oct 16',
  });

  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.allow, false);
  assert.equal(result.status, 'failed');
  assert.match(result.reason ?? '', /clarifying question/i);
  assert.equal(store.states(root)('brief').runs[0]?.status, 'failed');
});

test('a sent run still blocks duplicate claims until it finishes or is stopped', async () => {
  const { store } = memoryStore();
  const root = '/projects/brief';
  store.setEnabled(root, 'brief', true);
  const claimed = store.claim(root, 'brief', { trigger: 'manual' });
  assert.equal(claimed.ok, true);
  if (!claimed.ok) return;

  const clientMessages: Array<{ t: string }> = [];
  const adapter: Pick<AgentAdapter, 'attach' | 'history'> = {
    attach(ws: AgentRuntimeSocket) {
      ws.on('message', (raw: Buffer) => {
        const msg = JSON.parse(String(raw)) as { t: string };
        clientMessages.push(msg);
        if (msg.t === 'prompt') {
          ws.send(JSON.stringify({ t: 'session-id', id: 'sess-active' }));
          ws.send(JSON.stringify({ t: 'turn-start' }));
        }
      });
      queueMicrotask(() => ws.send(JSON.stringify({ t: 'ready' })));
    },
    history: {
      list: async () => [],
      messages: async () => [],
      rename: async () => ({}),
      remove: async () => {},
    },
  };

  const controller = new AbortController();
  const { started, completed } = startHeadlessScheduledRun(adapter, store, {
    folderPath: root,
    taskId: 'brief',
    runId: claimed.runId,
    agent: 'claude',
    prompt: 'Long running brief',
    title: 'Brief · Oct 16',
  }, controller.signal);

  const startOutcome = await started;
  assert.equal(startOutcome.status, 'sent');
  assert.equal(store.states(root)('brief').runs[0]?.status, 'sent');

  // P0: While the first turn is still running after session-id, duplicate claims must be refused.
  assert.deepEqual(store.claim(root, 'brief', { trigger: 'manual' }), {
    ok: false,
    refusal: 'running',
  });

  // Stopping sends interrupt, settles the run as stopped, and unlocks the task.
  controller.abort();
  const result = await completed;
  assert.equal(result.status, 'stopped');
  assert.equal(result.reason, null);
  assert.equal(clientMessages.some((msg) => msg.t === 'interrupt'), true);
  assert.equal(store.states(root)('brief').runs[0]?.status, 'stopped');

  const next = store.claim(root, 'brief', { trigger: 'manual' });
  assert.equal(next.ok, true);
});

test('buildScheduledPrompt formats derived PDF and spaced file references like ordinary Chat without duplicating @mentions', () => {
  const prompt = buildScheduledPrompt(
    '/projects/work',
    'Summarize @Research 2026/report.pdf',
    ['Research 2026/report.pdf', 'Research 2026/report.pdf'],
    [{
      path: '/projects/work/Research 2026/report.pdf',
      folder: 'work',
      sourcePath: 'Research 2026/report.pdf',
      kind: 'derived',
      sourceFormat: 'pdf',
      available: true,
      reason: 'Use read_file.',
    }],
  );
  assert.equal(
    prompt,
    'Summarize @Research 2026/report.pdf\n\nAttached files:\n- Research 2026/report.pdf (for text context, use mcp__stashbase__read_file with path /projects/work/Research 2026/report.pdf; it returns the derived text representation for this pdf)',
  );

  const piPrompt = buildScheduledPrompt(
    '/projects/work',
    'Summarize @Research 2026/report.pdf',
    ['Research 2026/report.pdf'],
    [{
      path: '/projects/work/Research 2026/report.pdf',
      folder: 'work',
      sourcePath: 'Research 2026/report.pdf',
      kind: 'derived',
      sourceFormat: 'pdf',
      available: true,
      reason: 'Use read_file.',
    }],
    'stashbase',
  );
  assert.equal(
    piPrompt,
    'Summarize @Research 2026/report.pdf\n\nAttached files:\n- Research 2026/report.pdf (for text context, use stashbase_read_file with path /projects/work/Research 2026/report.pdf; it returns the derived text representation for this pdf)',
  );

  const fileOnly = buildScheduledPrompt('/projects/work', '', ['workflows/daily.md']);
  assert.equal(fileOnly, `Follow the attached files.\n\nAttached files:\n- ${filesystemPath.join('/projects/work', 'workflows/daily.md')}`);
});
