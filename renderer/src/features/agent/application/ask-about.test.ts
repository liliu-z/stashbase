import { describe, expect, it, vi } from 'vite-plus/test';

import { externalSource } from '@/shared/domain/external-source';
import { idleAgentSessionPort } from '@/test/fakes/agent';

import { askAbout } from './ask-about';
import { createAgentWorkspaceRuntime } from './workspace-runtime';

describe('askAbout', () => {
  it('binds an asked-about passage to a chat in its folder and asks for the caret', () => {
    let nextId = 0;
    const runtime = createAgentWorkspaceRuntime({
      createId: () => `chat-${++nextId}`,
      folderPath: '/project/Research',
      port: idleAgentSessionPort(),
    });
    const source = { folderPath: '/project/Research', path: 'drafts/essay.md' };

    askAbout(runtime, source, '  The opening line.\n');
    const active = runtime.activeSession();
    expect(active.store.getState()).toMatchObject({
      composerFocusRequested: true,
      context: [{ kind: 'passage', quote: 'The opening line.', source }],
    });
    active.requestComposerFocus(false);
    askAbout(runtime, source, '   ');
    expect(active.store.getState().composerFocusRequested).toBe(false);

    const elsewhere = { folderPath: '/project/Plans', path: 'plan.md' };
    askAbout(runtime, elsewhere, 'Another folder.');
    expect(runtime.activeSession()).not.toBe(active);
    expect(runtime.activeSession().store.getState()).toMatchObject({
      context: [{ kind: 'passage', source: elsewhere }],
      scope: { kind: 'folder', path: '/project/Plans' },
    });
  });

  it('asks about an external passage in the chat beside it rather than a new folder chat', () => {
    let nextId = 0;
    const runtime = createAgentWorkspaceRuntime({
      createId: () => `chat-${++nextId}`,
      folderPath: '/project/Research',
      port: idleAgentSessionPort(),
    });
    const active = runtime.activeSession();
    const outside = externalSource('grant-token-abcdefghijklmn', '/Users/reader/notes.md');
    askAbout(runtime, outside, 'An outside line.');
    expect(runtime.activeSession()).toBe(active);
    expect(active.store.getState().context).toMatchObject([
      { kind: 'passage', quote: 'An outside line.', source: outside },
    ]);
  });

  it('forwards structured passage location and visual page attachments into the active session', () => {
    let nextId = 0;
    const runtime = createAgentWorkspaceRuntime({
      createId: () => `chat-${++nextId}`,
      folderPath: '/project/Research',
      port: idleAgentSessionPort(),
    });
    const active = runtime.activeSession();
    const attachSpy = vi.spyOn(active, 'attachFiles').mockResolvedValue(undefined);
    const source = { folderPath: '/project/Research', path: 'reports/q4.pdf' };
    const snapshot = new File(['png'], 'q4-p4.png', { type: 'image/png' });

    askAbout(runtime, source, 'Page 4 (scanned or visual page; see attached page image).', {
      attachments: [snapshot],
      location: { pdfPage: 4 },
    });

    expect(active.store.getState().context).toEqual([
      {
        kind: 'passage',
        location: { pdfPage: 4 },
        quote: 'Page 4 (scanned or visual page; see attached page image).',
        source,
      },
    ]);
    expect(attachSpy).toHaveBeenCalledWith([snapshot], 'composer');
  });
});
