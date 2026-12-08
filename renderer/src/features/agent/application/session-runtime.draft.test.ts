import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { agentContextPort, agentSessionPort } from '@/test/fakes/agent';

import { createAgentSessionRuntime, type AgentSessionRuntime } from './session-runtime';
import { heldScheduler } from './session-runtime.harness';

const sessions: AgentSessionRuntime[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
});

function draftSession(port = agentSessionPort(), id = 'chat') {
  const session = createAgentSessionRuntime({
    agent: 'codex',
    autostart: false,
    id,
    port: port.port,
    scheduler: heldScheduler().scheduler,
    scope: { kind: 'folder', path: '/project' },
  });
  sessions.push(session);
  return { fake: port, session };
}

describe('composer draft clear and restore during send preparation', () => {
  it('restores a cleared draft when the first connection fails before it is ready', async () => {
    const { fake, session } = draftSession();
    session.setDraft('Kept request');
    await session.sendPrompt();
    expect(session.store.getState().draft).toBe('');

    fake.listeners[0]?.onEvent({ kind: 'failed', message: 'No route to the model.' });

    expect(session.store.getState().draft).toBe('Kept request');
    expect(fake.sent.filter((command) => command.kind === 'prompt')).toHaveLength(0);
  });

  it('restores a cleared draft when Stop ends the first connection before it is ready', async () => {
    const { fake, session } = draftSession();
    session.setDraft('Kept request');
    await session.sendPrompt();
    expect(session.store.getState().draft).toBe('');

    expect(session.interrupt()).toBe(true);

    expect(session.store.getState().draft).toBe('Kept request');
    expect(session.store.getState().delivery).toBe('stopped');
    expect(fake.sent.filter((command) => command.kind === 'prompt')).toHaveLength(0);
  });

  it('keeps text typed while a send is preparing when the held prompt is accepted', async () => {
    const { fake, session } = draftSession();
    session.setDraft('First request');
    await session.sendPrompt();
    expect(session.store.getState().draft).toBe('');
    expect(session.store.getState().preparingDraft).toMatchObject({ text: 'First request' });

    // Typed between Send and the connection reporting ready.
    session.setDraft('Second thought');
    fake.listeners[0]?.onEvent({ kind: 'ready' });

    await vi.waitFor(() =>
      expect(fake.sent.filter((command) => command.kind === 'prompt')).toHaveLength(1),
    );
    expect(session.store.getState().draft).toBe('Second thought');
    expect(session.store.getState().preparingDraft).toBeNull();
    expect(
      session.store
        .getState()
        .transcript.flatMap((block) => (block.kind === 'user' ? [block.text] : [])),
    ).toEqual(['First request']);
  });

  it('restores the cleared draft when Stop arrives while a live send is still resolving context', async () => {
    const fake = agentSessionPort();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const note = {
      kind: 'source' as const,
      source: { folderPath: '/project', path: 'note.md' },
      format: 'md' as const,
      boundVersion: null,
    };
    const session = createAgentSessionRuntime({
      agent: 'codex',
      id: 'chat',
      port: fake.port,
      scope: { kind: 'folder', path: '/project' },
      context: agentContextPort({
        resolve: async () => {
          await gate;
          return {
            available: true,
            kind: 'direct',
            path: '/project/note.md',
            folder: 'project',
            sourcePath: 'note.md',
            sourceFormat: 'md',
            reason: '',
          };
        },
      }),
    });
    sessions.push(session);
    fake.listeners[0]?.onEvent({ kind: 'ready' });
    session.addContext(note);
    session.setDraft('Read this note');
    const sending = session.sendPrompt();
    expect(session.store.getState()).toMatchObject({ draft: '', delivery: 'preparing' });

    expect(session.interrupt()).toBe(true);

    expect(session.store.getState()).toMatchObject({
      context: [note],
      delivery: 'stopped',
      draft: 'Read this note',
      preparingPrompt: null,
    });

    // The abandoned preparation finishing afterwards changes nothing.
    release();
    expect(await sending).toEqual({ ok: false, reason: 'disconnected' });
    expect(session.store.getState().draft).toBe('Read this note');
    expect(fake.sent.filter((command) => command.kind === 'prompt')).toHaveLength(0);
  });

  it('restores a cleared draft on folder retirement only when the composer is still empty', async () => {
    const { session } = draftSession();
    session.setDraft('Unsent before retirement');
    await session.sendPrompt();
    expect(session.store.getState().draft).toBe('');

    session.retire('/project');

    expect(session.store.getState()).toMatchObject({
      connection: { kind: 'retired' },
      draft: 'Unsent before retirement',
      preparingDraft: null,
      preparingPrompt: null,
    });

    // Newer input typed before retirement is never overwritten.
    const { session: edited } = draftSession(agentSessionPort(), 'chat-edited');
    edited.setDraft('First draft');
    await edited.sendPrompt();
    edited.setDraft('Newer draft');

    edited.retire('/project');

    expect(edited.store.getState()).toMatchObject({
      connection: { kind: 'retired' },
      draft: 'Newer draft',
      preparingDraft: null,
    });
  });

  it('clears a held preparingDraft when begin-restore replaces the conversation', async () => {
    const fake = agentSessionPort({
      replay: vi.fn(async () => {
        throw new Error('offline');
      }),
    });
    const { session } = draftSession(fake);
    session.setDraft('Old unsent draft');
    await session.sendPrompt();
    expect(session.store.getState().preparingDraft).toMatchObject({ text: 'Old unsent draft' });

    await expect(
      session.restore({
        agent: 'codex',
        hasContent: true,
        id: 'native-1',
        lastModified: 1,
        scope: { kind: 'folder', path: '/project' },
        title: 'Previous chat',
      }),
    ).resolves.toBe(false);

    expect(session.store.getState()).toMatchObject({
      draft: '',
      preparingDraft: null,
      preparingPrompt: null,
    });
  });
});
