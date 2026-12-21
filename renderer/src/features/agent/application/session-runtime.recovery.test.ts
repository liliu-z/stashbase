import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { agentContextPort, agentSessionPort } from '@/test/fakes/agent';
import { speechFixture } from '@/test/fakes/speech';

import { AgentContextError } from './ports';
import { createAgentSessionRuntime, type AgentSessionRuntime } from './session-runtime';
import { heldScheduler } from './session-runtime.harness';
import { createAgentWorkspaceRuntime } from './workspace-runtime';

const sessions: AgentSessionRuntime[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
});

function live() {
  const fake = agentSessionPort();
  const session = createAgentSessionRuntime({
    agent: 'codex',
    id: 'chat',
    port: fake.port,
    scope: { kind: 'folder', path: '/project' },
    scheduler: heldScheduler().scheduler,
  });
  sessions.push(session);
  fake.listeners[0]?.onEvent({ kind: 'ready' });
  const listener = fake.listeners[0];
  if (!listener) throw new Error('Expected a connected session');
  return { ...fake, session, emit: listener.onEvent };
}

describe('conversation recovery and pending work', () => {
  it('advances the queue after success without consuming a newer composer draft', async () => {
    const { session, emit, sent } = live();
    await session.sendPrompt('First');
    session.setDraft('Second');
    session.setQueue([{ id: 'q', text: 'Second' }]);
    session.setDraft('A different unsent idea');
    emit({ kind: 'turn-ended', isError: false });
    await vi.waitFor(() =>
      expect(sent.filter((command) => command.kind === 'prompt')).toHaveLength(2),
    );
    expect(session.store.getState().queuedPrompts).toEqual([]);
    expect(session.store.getState().draft).toBe('A different unsent idea');
  });

  it('takes a follow-up into the running turn where the runtime reads it', async () => {
    const { session, emit, sent } = live();
    await session.sendPrompt('Draft the intro');
    emit({ kind: 'text', delta: 'Working on it' });
    session.setDraft('Keep it short');
    session.steer('Keep it short');
    await vi.waitFor(() =>
      expect(sent.at(-1)).toMatchObject({ kind: 'steer', text: 'Keep it short' }),
    );
    const steer = sent.at(-1) as { id: string };
    expect(session.store.getState()).toMatchObject({
      draft: '',
      steers: [{ text: 'Keep it short' }],
    });
    // Until the runtime reads it, the reply in progress keeps its own block.
    emit({ kind: 'text', delta: ', still' });
    emit({ kind: 'steer-result', id: steer.id, ok: true });
    emit({ kind: 'text', delta: 'Short version:' });
    expect(
      session.store
        .getState()
        .transcript.map((block) => [block.kind, 'text' in block ? block.text : null]),
    ).toEqual([
      ['user', 'Draft the intro'],
      ['assistant', 'Working on it, still'],
      ['user', 'Keep it short'],
      ['assistant', 'Short version:'],
    ]);
    expect(session.store.getState().steers).toEqual([]);
    expect(sent.filter((command) => command.kind === 'prompt')).toHaveLength(1);
  });

  it('holds a follow-up sent while the first prompt connects for the turn that prompt starts', async () => {
    const fake = agentSessionPort();
    const session = createAgentSessionRuntime({
      agent: 'codex',
      autostart: false,
      id: 'chat',
      port: fake.port,
      scope: { kind: 'folder', path: '/project' },
      scheduler: heldScheduler().scheduler,
    });
    sessions.push(session);
    const wire = () =>
      fake.sent.flatMap((command) =>
        command.kind === 'prompt' || command.kind === 'steer' ? [[command.kind, command.text]] : [],
      );
    expect(await session.sendPrompt('What is the weather today?')).toEqual({ ok: true });
    session.steer('Shanghai');
    await vi.waitFor(() =>
      expect(session.store.getState().steers).toMatchObject([{ text: 'Shanghai' }]),
    );
    expect(session.store.getState().queuedPrompts).toEqual([]);
    expect(wire()).toEqual([]);
    fake.listeners[0]?.onEvent({ kind: 'ready' });
    await vi.waitFor(() =>
      expect(wire()).toEqual([
        ['prompt', 'What is the weather today?'],
        ['steer', 'Shanghai'],
      ]),
    );
  });

  it('sends a follow-up next when the turn ends before the runtime reads it', async () => {
    const { session, emit, sent } = live();
    const prompts = () => sent.filter((command) => command.kind === 'prompt');
    await session.sendPrompt('Draft the intro');
    session.steer('Keep it short');
    await vi.waitFor(() => expect(sent.some((command) => command.kind === 'steer')).toBe(true));
    const steer = sent.find((command) => command.kind === 'steer') as { id: string };
    emit({ kind: 'turn-ended', isError: false });
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(prompts().at(-1)).toMatchObject({ text: 'Keep it short' });
    // A late answer for the follow-up it already sent changes nothing.
    emit({ kind: 'steer-result', id: steer.id, ok: true });
    expect(
      session.store
        .getState()
        .transcript.flatMap((block) => (block.kind === 'user' ? [block.text] : [])),
    ).toEqual(['Draft the intro', 'Keep it short']);
  });

  it('queues a follow-up the running turn cannot take, without losing it', async () => {
    const { session, emit, sent } = live();
    const prompts = () => sent.filter((command) => command.kind === 'prompt');
    await session.sendPrompt('Draft the intro');
    session.steer('Keep it short');
    await vi.waitFor(() => expect(sent.some((command) => command.kind === 'steer')).toBe(true));
    const steer = sent.find((command) => command.kind === 'steer') as { id: string };
    emit({ kind: 'steer-result', id: steer.id, ok: false });
    expect(session.store.getState()).toMatchObject({
      queuedPrompts: [{ text: 'Keep it short' }],
      steers: [],
    });
    expect(prompts()).toHaveLength(1);
    emit({ kind: 'turn-ended', isError: false });
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(prompts().at(-1)).toMatchObject({ text: 'Keep it short' });
  });

  it('keeps a refused queued request held instead of retrying it', async () => {
    const { session, emit, port } = live();
    await session.sendPrompt('First');
    session.setQueue([{ id: 'q', text: 'Second' }]);
    const socket = vi.mocked(port.connect).mock.results[0]?.value;
    if (!socket) throw new Error('Expected a connected socket');
    vi.mocked(socket.send).mockReturnValue(false);
    emit({ kind: 'turn-ended', isError: false });
    await vi.waitFor(() => expect(session.store.getState().queuePaused).toBe(true));
    expect(session.store.getState().queuedPrompts.map((item) => item.text)).toEqual(['Second']);
    expect(session.store.getState().transcript.filter((item) => item.kind === 'user')).toHaveLength(
      1,
    );
  });

  it('stops approvals and pauses queued requests once cancellation is confirmed', async () => {
    const { session, emit, sent } = live();
    await session.sendPrompt('First');
    session.setQueue([{ id: 'q', text: 'Second' }]);
    emit({
      kind: 'permission-requested',
      id: 'permission',
      toolUseId: 'tool',
      name: 'Write',
      title: null,
      input: { file_path: 'draft.md' },
    });
    expect(session.interrupt()).toBe(true);
    expect(session.store.getState().delivery).toBe('stopping');
    expect(sent).toContainEqual({
      kind: 'reply-permission',
      id: 'permission',
      allow: false,
      always: null,
      answers: null,
    });
    // Nothing advances while the stop is unconfirmed.
    expect(session.store.getState().queuedPrompts).toHaveLength(1);
    emit({ kind: 'turn-ended', isError: false });
    expect(session.store.getState().delivery).toBe('stopped');
    expect(session.store.getState().queuePaused).toBe(true);
    await Promise.resolve();
    expect(sent.filter((command) => command.kind === 'prompt')).toHaveLength(1);
    expect(session.store.getState().queuedPrompts.map((item) => item.text)).toEqual(['Second']);

    // Resuming the paused queue explicitly sends the queued prompt.
    await session.continueQueue();
    expect(sent.filter((command) => command.kind === 'prompt')).toHaveLength(2);
    expect(session.store.getState().queuedPrompts).toEqual([]);
  });

  it('interrupts the running turn, sends the chosen queued message, and continues the remaining queue after completion', async () => {
    const { session, emit, sent } = live();
    const prompts = () => sent.filter((command) => command.kind === 'prompt');
    await session.sendPrompt('First');
    session.setQueue([
      { id: 'q1', text: 'Second' },
      { id: 'q2', text: 'Urgent third' },
    ]);

    expect(await session.sendQueued('q2')).toBe(true);
    expect(session.store.getState().delivery).toBe('stopping');
    expect(sent).toContainEqual({ kind: 'interrupt' });

    // Once cancellation settles, the chosen queued message sends immediately while q1 remains queued.
    emit({ kind: 'turn-ended', isError: false });
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(prompts()[1]).toMatchObject({ text: 'Urgent third' });
    expect(session.store.getState().queuedPrompts.map((item) => item.text)).toEqual(['Second']);

    // Once the chosen queued message finishes normally, the remaining queue advances automatically.
    emit({ kind: 'turn-ended', isError: false });
    await vi.waitFor(() => expect(prompts()).toHaveLength(3));
    expect(prompts()[2]).toMatchObject({ text: 'Second' });
    expect(session.store.getState().queuedPrompts).toEqual([]);
  });

  it('pauses a non-empty queue on failure and releases the hold once a later turn completes', async () => {
    const { session, emit, sent } = live();
    const prompts = () => sent.filter((command) => command.kind === 'prompt');
    await session.sendPrompt('First');
    session.setQueue([
      { id: 'q1', text: 'Depends on first' },
      { id: 'q2', text: 'Also queued' },
    ]);
    emit({ kind: 'turn-ended', isError: true });
    await Promise.resolve();
    expect(session.store.getState().queuePaused).toBe(true);
    expect(prompts()).toHaveLength(1);

    // Sending a follow-up prompt and completing it normally resumes the held queue.
    await session.sendPrompt('Fix the error');
    emit({ kind: 'turn-ended', isError: false });
    await vi.waitFor(() => expect(prompts()).toHaveLength(3));
    expect(session.store.getState().queuePaused).toBe(false);
    expect(prompts()[2]).toMatchObject({ text: 'Depends on first' });

    // Stopping mid-way holds the remaining queue again until a later Send now completes.
    expect(session.interrupt()).toBe(true);
    emit({ kind: 'turn-ended', isError: false });
    await Promise.resolve();
    expect(session.store.getState().queuePaused).toBe(true);
    expect(session.store.getState().queuedPrompts.map((item) => item.text)).toEqual([
      'Also queued',
    ]);
    session.setQueue([
      { id: 'q2', text: 'Also queued' },
      { id: 'q3', text: 'Final step' },
    ]);

    expect(await session.sendQueued('q2')).toBe(true);
    emit({ kind: 'turn-ended', isError: false });
    await vi.waitFor(() => expect(prompts()).toHaveLength(5));
    expect(prompts().at(-1)).toMatchObject({ text: 'Final step' });
    expect(session.store.getState().queuedPrompts).toEqual([]);
  });

  it('does not leave later queued messages stuck after an earlier Stop, error, or empty queue clear', async () => {
    const { session, emit, sent } = live();
    const prompts = () => sent.filter((command) => command.kind === 'prompt');

    // Stopping with an empty queue must not latch queuePaused for future turns.
    await session.sendPrompt('Cancelled early');
    expect(session.interrupt()).toBe(true);
    emit({ kind: 'turn-ended', isError: false });
    expect(session.store.getState().queuePaused).toBe(false);

    // A later failed turn with an empty queue also does not latch queuePaused.
    await session.sendPrompt('Errored early');
    emit({ kind: 'turn-ended', isError: true });
    expect(session.store.getState().queuePaused).toBe(false);

    // Next normal turn with queued follow-ups advances automatically.
    await session.sendPrompt('Healthy turn');
    session.setQueue([
      { id: 'q1', text: 'Next 1' },
      { id: 'q2', text: 'Next 2' },
    ]);
    emit({ kind: 'turn-ended', isError: false });
    await vi.waitFor(() => expect(prompts()).toHaveLength(4));
    expect(prompts()[3]).toMatchObject({ text: 'Next 1' });

    // Pausing a non-empty queue and then removing all queued items clears pause.
    emit({ kind: 'turn-ended', isError: true });
    expect(session.store.getState().queuePaused).toBe(true);
    session.setQueue([]);
    expect(session.store.getState().queuePaused).toBe(false);
  });

  it('dispatches a message enqueued just after a turn completes', async () => {
    const { session, emit, sent } = live();
    const prompts = () => sent.filter((command) => command.kind === 'prompt');
    await session.sendPrompt('First');
    emit({ kind: 'turn-ended', isError: false });

    // Composer still saw streaming in the same frame and enqueued after turn-ended settled.
    session.setQueue([{ id: 'late-q', text: 'Right after finish' }]);
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(prompts()[1]).toMatchObject({ text: 'Right after finish' });
    expect(session.store.getState().queuedPrompts).toEqual([]);
  });

  it('defers automatic queue advancement while dictation locks the draft and resumes afterward', async () => {
    const fake = agentSessionPort();
    const fixture = speechFixture();
    const session = createAgentSessionRuntime({
      agent: 'codex',
      id: 'chat-voice-queue',
      port: fake.port,
      scope: { kind: 'folder', path: '/project' },
      scheduler: heldScheduler().scheduler,
      voice: fixture.ports,
    });
    sessions.push(session);
    const emit = fake.listeners[0]?.onEvent;
    if (!emit) throw new Error('Expected a connected session');
    const prompts = () => fake.sent.filter((command) => command.kind === 'prompt');
    emit({ kind: 'ready' });
    await session.sendPrompt('First');
    session.setQueue([{ id: 'q1', text: 'After dictation' }]);

    await session.voice?.start();
    expect(session.store.getState().draftLocked).toBe(true);

    // Turn finishes while dictating: hold without permanently pausing.
    emit({ kind: 'turn-ended', isError: false });
    await Promise.resolve();
    expect(prompts()).toHaveLength(1);
    expect(session.store.getState().queuePaused).toBe(false);

    // Ending dictation unlocks the draft and dispatches the waiting queue item.
    fixture.emit();
    await session.voice?.stop();
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(prompts()[1]).toMatchObject({ text: 'After dictation' });
    expect(session.store.getState().queuedPrompts).toEqual([]);
  });

  it('holds automatic queue advancement while editing a queued row and sends the updated text afterward', async () => {
    const { session, emit, sent } = live();
    const prompts = () => sent.filter((command) => command.kind === 'prompt');
    await session.sendPrompt('First');
    session.setQueue([
      { id: 'q1', text: 'Original second' },
      { id: 'q2', text: 'Third' },
    ]);
    session.setQueueEditing(true);

    // Turn finishes while the user is editing q1 in place: do not send stale text yet.
    emit({ kind: 'turn-ended', isError: false });
    await Promise.resolve();
    expect(prompts()).toHaveLength(1);

    expect(session.editQueued('q1', 'Edited second')).toBe(true);
    session.setQueueEditing(false);
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    expect(prompts()[1]).toMatchObject({ text: 'Edited second' });
    expect(session.store.getState().queuedPrompts.map((item) => item.text)).toEqual(['Third']);
  });

  it('steers a queued message without touching or bleeding the active composer draft and attachments', async () => {
    const { session, sent } = live();
    await session.sendPrompt('First');
    session.setQueue([{ id: 'q1', text: 'Steer from queue' }]);
    session.setDraft('Unsent draft B');
    session.addContext({
      boundVersion: null,
      format: 'md',
      kind: 'source',
      source: { folderPath: '/project/notes', path: 'draft-b.md' },
    });

    expect(await session.steerQueued('q1')).toBe(true);
    await vi.waitFor(() =>
      expect(sent.filter((command) => command.kind === 'steer')).toHaveLength(1),
    );
    expect(sent.find((command) => command.kind === 'steer')).toMatchObject({
      text: 'Steer from queue',
    });
    expect(session.store.getState().draft).toBe('Unsent draft B');
    expect(session.store.getState().context).toHaveLength(1);
    expect(session.store.getState().queuedPrompts).toEqual([]);
  });

  it('keeps an awaiting AskUserQuestion card interactive when switching to Turbo mid-turn', async () => {
    const { session, emit } = live();
    await session.sendPrompt('First');
    emit({
      kind: 'permission-requested',
      id: 'perm-q',
      toolUseId: 'tool-q',
      name: 'AskUserQuestion',
      title: 'Clarify',
      input: {
        questions: [
          {
            header: 'Scope',
            multiSelect: false,
            options: [{ description: 'Short', label: 'Short' }],
            question: 'How long?',
          },
        ],
      },
    });
    emit({
      kind: 'permission-requested',
      id: 'perm-bash',
      toolUseId: 'tool-bash',
      name: 'Bash',
      title: 'Run tests',
      input: { command: 'pnpm test' },
    });

    session.setAccessMode('turbo');
    const tools = session.store.getState().transcript.filter((block) => block.kind === 'tool');
    expect(tools.find((block) => block.id === 'tool-q')?.status).toBe('awaiting');
    expect(tools.find((block) => block.id === 'tool-bash')?.status).toBe('running');
  });

  it('pauses on failure and preserves uncertainty through reconnect without automatically resending', async () => {
    const { session, listeners, sent, emit } = live();
    await session.sendPrompt('Change a file');
    session.setQueue([{ id: 'q', text: 'Follow-up' }]);
    listeners[0]?.onClose();
    expect(session.store.getState().delivery).toBe('unknown');
    session.reconnect();
    listeners[1]?.onEvent({ kind: 'ready' });
    expect(await session.sendPrompt('Another change')).toEqual({ ok: false, reason: 'busy' });
    expect(sent.filter((command) => command.kind === 'prompt')).toHaveLength(1);
    // Reviewing the uncertain turn is the go-ahead; the queue continues by itself.
    session.confirmOutcome();
    await vi.waitFor(() =>
      expect(sent.filter((command) => command.kind === 'prompt')).toHaveLength(2),
    );
    session.setQueue([{ id: 'q2', text: 'After failure' }]);
    listeners[1]?.onEvent({ kind: 'failed', message: 'Try later', failure: 'rate-limit' });
    emit({ kind: 'text', delta: 'late old output' });
    expect(session.store.getState().queuePaused).toBe(true);
    expect(session.store.getState().transcript.some((item) => item.kind === 'assistant')).toBe(
      false,
    );
  });

  it('preserves newer input during preparation and cancels a later preparation before sending', async () => {
    const fake = agentSessionPort();
    let release: (() => void) | undefined;
    const context = agentContextPort({
      resolve: async (source) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          available: true,
          kind: 'direct',
          path: '/project/note.md',
          folder: 'project',
          sourcePath: source.path,
          sourceFormat: 'md',
          reason: '',
        };
      },
    });
    const session = createAgentSessionRuntime({
      agent: 'codex',
      id: 'chat',
      port: fake.port,
      context,
      scope: { kind: 'folder', path: '/project' },
    });
    sessions.push(session);
    fake.listeners[0]?.onEvent({ kind: 'ready' });
    const note = {
      kind: 'source' as const,
      source: { folderPath: '/project', path: 'note.md' },
      format: 'md' as const,
      boundVersion: null,
    };
    session.addContext(note);
    session.setDraft('First');
    const sending = session.sendPrompt();
    expect(session.store.getState().preparingPrompt).toMatchObject({
      text: 'First',
      context: [note],
    });
    session.setDraft('Newer idea');
    release?.();
    expect(await sending).toEqual({ ok: true });
    expect(session.store.getState().preparingPrompt).toBeNull();
    expect(session.store.getState().draft).toBe('Newer idea');
    fake.listeners[0]?.onEvent({ kind: 'turn-ended', isError: false });
    const cancelled = session.sendPrompt();
    expect(session.interrupt()).toBe(true);
    release?.();
    expect((await cancelled).ok).toBe(false);
    expect(session.store.getState().preparingPrompt).toBeNull();
    expect(fake.sent.filter((command) => command.kind === 'prompt')).toHaveLength(1);
    expect(session.store.getState().draft).toBe('Newer idea');
  });

  it.each(['failed', 'turn-ended'] as const)(
    'removes a pending message when live %s interrupts context preparation',
    async (ending) => {
      const fake = agentSessionPort();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const session = createAgentSessionRuntime({
        agent: 'codex',
        id: 'chat',
        port: fake.port,
        scope: { kind: 'folder', path: '/project' },
        context: agentContextPort({
          resolve: async () => {
            await gate;
            throw new AgentContextError('not-found', 'The context file was removed.');
          },
        }),
      });
      sessions.push(session);
      fake.listeners[0]?.onEvent({ kind: 'ready' });
      session.addContext({
        kind: 'source',
        source: { folderPath: '/project', path: 'note.md' },
        format: 'md',
        boundVersion: null,
      });
      session.setDraft('Read this note');
      const sending = session.sendPrompt();
      expect(session.store.getState().preparingPrompt?.text).toBe('Read this note');
      fake.listeners[0]?.onEvent(
        ending === 'failed'
          ? { kind: 'failed', message: 'The selected model is unavailable.' }
          : { kind: 'turn-ended', isError: true },
      );
      release();
      expect(await sending).toEqual({ ok: false, reason: 'stale' });
      expect(session.store.getState().delivery).toBe('failed');
      expect(session.store.getState().draft).toBe('Read this note');
      expect(fake.sent.filter((command) => command.kind === 'prompt')).toHaveLength(0);
      expect(session.store.getState().preparingPrompt).toBeNull();
    },
  );

  it('protects existing drafts during reuse and preserves them when selecting another Agent', () => {
    const { session } = live();
    session.store.setState({
      connection: { kind: 'live', turn: null },
      nativeSessionId: 'catalog-only',
      transcript: [],
      model: 'codex-model',
      effort: 'high',
      skill: 'draft',
    });
    session.setDraft('Unsent idea');
    expect(session.changeAgent('stashbase')).toBe(true);
    expect(session.store.getState()).toMatchObject({
      agent: 'stashbase',
      draft: 'Unsent idea',
      nativeSessionId: null,
      model: null,
      effort: null,
      skill: null,
      contextIssue: null,
    });
    session.store.setState({ transcript: [{ kind: 'user', id: 'sent', text: 'Old question' }] });
    expect(session.editPrompt('sent')).toBe(false);
    expect(session.store.getState().draft).toBe('Unsent idea');
    session.setDraft('');
    expect(session.editPrompt('sent')).toBe(true);
    expect(session.store.getState().draft).toBe('Old question');
  });

  it('keeps historical attachment requirements visible until explicitly replaced or removed', async () => {
    const { session, sent } = live();
    session.store.setState({
      transcript: [
        {
          kind: 'user',
          id: 'old',
          text: 'Read this',
          attachments: [{ name: 'missing.png', path: '/tmp/missing.png' }],
        },
      ],
    });
    expect(session.editPrompt('old')).toBe(true);
    expect(await session.sendPrompt()).toEqual({ ok: false, reason: 'stale' });
    expect(session.store.getState().draft).toBe('Read this');
    expect(sent).toEqual([]);
    session.removeContext('transient:/tmp/missing.png');
    expect(await session.sendPrompt()).toEqual({ ok: true });
  });

  it('reconnects to the same native session while retaining partial output and unsent work', async () => {
    const { session, emit, listeners, port } = live();
    emit({ kind: 'identified', id: 'native-chat' });
    await session.sendPrompt('Revise the introduction');
    emit({ kind: 'text', delta: 'Partial reply' });
    session.setDraft('Next idea');
    session.setQueue([{ id: 'q', text: 'Later' }]);
    const transcript = session.store.getState().transcript;
    listeners[0]?.onClose();
    session.reconnect();
    expect(port.connect).toHaveBeenLastCalledWith(
      expect.objectContaining({ resume: 'native-chat' }),
      expect.any(Object),
    );
    listeners[1]?.onEvent({ kind: 'ready' });
    expect(session.store.getState()).toMatchObject({
      draft: 'Next idea',
      delivery: 'unknown',
      queuePaused: true,
      transcript,
    });
    expect(session.store.getState().queuedPrompts).toHaveLength(1);
  });

  it('joins repeated restores and keeps a user-chosen title when native updates arrive', async () => {
    let release: (() => void) | undefined;
    const fake = agentSessionPort({
      replay: async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { effort: null, transcript: [] };
      },
    });
    let sequence = 0;
    const workspace = createAgentWorkspaceRuntime({
      createId: () => `chat-${++sequence}`,
      folderPath: '/project',
      port: fake.port,
    });
    const entry = {
      agent: 'codex' as const,
      id: 'native',
      scope: { kind: 'folder' as const, path: '/project' },
      title: 'Saved',
      lastModified: 1,
      hasContent: true,
    };
    const first = workspace.restore(entry);
    const second = workspace.restore(entry);
    expect(workspace.store.getState().tabs).toHaveLength(1);
    release?.();
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    const session = workspace.activeSession();
    session.rename('My title');
    session.start();
    fake.listeners[0]?.onEvent({ kind: 'titled', title: 'Automatic title' });
    expect(session.store.getState().title).toBe('My title');
    workspace.dispose();
  });
});
