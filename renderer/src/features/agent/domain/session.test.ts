import { describe, expect, it } from 'vite-plus/test';

import {
  agentResumeSessionId,
  agentScopesEqual,
  agentSessionIsBlank,
  agentTurnRetry,
  agentWorkStatus,
  createAgentSessionState,
  scopeForWindowFolder,
  scopeLabel,
  transitionAgentSession,
} from './session';

describe('Agent session domain', () => {
  it('files what a turn changed beside that turn, even once the next prompt is out', () => {
    const files = [
      { additions: 2, change: 'edited' as const, deletions: 1, path: '/project/Research/plan.md' },
    ];
    const live = {
      ...createAgentSessionState({
        agent: 'stashbase',
        id: 'chat-1',
        scope: { kind: 'folder', path: '/project/Research' },
      }),
      connection: { kind: 'live' as const, turn: null },
    };
    const first = transitionAgentSession(live, {
      at: 1,
      context: [],
      id: 'u1',
      kind: 'submit-prompt',
      text: 'Edit the plan',
    });
    const settled = transitionAgentSession(first, { at: 2, isError: false, kind: 'settle-turn' });
    // The host rescans after the turn ends, so its report can land after the
    // next prompt has already gone out.
    const next = transitionAgentSession(settled, {
      at: 3,
      context: [],
      id: 'u2',
      kind: 'submit-prompt',
      text: 'Now the summary',
    });
    const recorded = transitionAgentSession(next, { files, kind: 'turn-changed', turnId: 't1' });

    expect(recorded.transcript.map((block) => block.id)).toEqual(['u1', 'turn-changes-t1', 'u2']);
    expect(recorded.transcript[1]).toEqual({
      files,
      id: 'turn-changes-t1',
      kind: 'turn-changes',
      turnId: 't1',
    });
    expect(transitionAgentSession(recorded, { files, kind: 'turn-changed', turnId: 't1' })).toBe(
      recorded,
    );

    const idle = transitionAgentSession(settled, { files, kind: 'turn-changed', turnId: 't1' });
    expect(idle.transcript.at(-1)?.id).toBe('turn-changes-t1');
  });

  it('places a late turn-changes card on its exact originating turn via promptTurnId even after later turns settle', () => {
    const files = [
      { additions: 1, change: 'edited' as const, deletions: 0, path: '/project/Research/plan.md' },
    ];
    const live = {
      ...createAgentSessionState({
        agent: 'stashbase',
        id: 'chat-1',
        scope: { kind: 'folder', path: '/project/Research' },
      }),
      connection: { kind: 'live' as const, turn: null },
    };
    const turn1 = transitionAgentSession(live, {
      at: 1,
      context: [],
      id: 'u1',
      kind: 'submit-prompt',
      promptTurnId: '11111111-2222-4333-8444-555555555555',
      text: 'Edit the plan',
    });
    const turn1Reply = transitionAgentSession(turn1, {
      delta: 'Done.',
      id: 'a1',
      kind: 'append-text',
    });
    const turn1Settled = transitionAgentSession(turn1Reply, {
      at: 2,
      isError: false,
      kind: 'settle-turn',
    });
    const turn2 = transitionAgentSession(turn1Settled, {
      at: 3,
      context: [],
      id: 'u2',
      kind: 'submit-prompt',
      promptTurnId: '22222222-3333-4444-8555-666666666666',
      text: 'Quick question',
    });
    const turn2Settled = transitionAgentSession(turn2, {
      at: 4,
      isError: false,
      kind: 'settle-turn',
    });

    // Turn 1's report arrives after Turn 2 has already settled (idle connection).
    const recorded = transitionAgentSession(turn2Settled, {
      files,
      kind: 'turn-changed',
      promptTurnId: '11111111-2222-4333-8444-555555555555',
      turnId: 't1',
    });

    expect(recorded.transcript.map((block) => block.id)).toEqual([
      'u1',
      'a1',
      'turn-changes-t1',
      'u2',
    ]);
  });

  it('treats only an identity-free empty transcript as reusable', () => {
    const session = createAgentSessionState({
      agent: 'stashbase',
      id: 'chat-1',
      scope: { kind: 'folder', path: '/project/Research' },
    });
    expect(session.connection).toEqual({ kind: 'draft' });
    expect(agentSessionIsBlank(session)).toBe(true);
    expect(agentSessionIsBlank({ ...session, nativeSessionId: 'native-1' })).toBe(false);
    expect(
      agentSessionIsBlank({
        ...session,
        transcript: [{ kind: 'user', id: 'message-1', text: 'Keep this.' }],
      }),
    ).toBe(false);
  });

  it('omits resume for unpersisted empty or notice-only sessions even when nativeSessionId is set', () => {
    const session = createAgentSessionState({
      agent: 'claude',
      id: 'chat-1',
      scope: { kind: 'folder', path: '/project/Research' },
    });
    expect(agentResumeSessionId(session)).toBeUndefined();
    expect(agentResumeSessionId({ ...session, nativeSessionId: 'init-only' })).toBeUndefined();
    expect(
      agentResumeSessionId({
        ...session,
        nativeSessionId: 'init-only',
        transcript: [
          { kind: 'notice', id: 'n1', text: 'Mode updated.' },
          { kind: 'error', id: 'e1', text: 'Transient error.' },
        ],
      }),
    ).toBeUndefined();
    expect(
      agentResumeSessionId({
        ...session,
        nativeSessionId: 'persisted-1',
        transcript: [{ kind: 'user', id: 'u1', text: 'Hello' }],
      }),
    ).toBe('persisted-1');
  });

  it('applies lifecycle actions without mutating the prior state', () => {
    const draft = createAgentSessionState({
      agent: 'codex',
      id: 'chat-1',
      scope: { kind: 'folder', path: '/project/Research' },
    });
    const connecting = transitionAgentSession(draft, { attempt: 0, kind: 'connect' });
    const restored = transitionAgentSession(connecting, {
      effort: 'high',
      lastModified: 42,
      nativeSessionId: 'native-1',
      transcript: [{ id: 'reply-1', kind: 'assistant', text: 'Retained answer' }],
      kind: 'restore',
    });

    expect(draft.connection).toEqual({ kind: 'draft' });
    expect(connecting).not.toBe(draft);
    expect(connecting.connection).toEqual({ attempt: 0, kind: 'connecting' });
    expect(restored).toMatchObject({
      effort: 'high',
      lastModified: 42,
      nativeSessionId: 'native-1',
      transcript: [{ id: 'reply-1', kind: 'assistant', text: 'Retained answer' }],
    });
  });

  it('keeps the chosen permission mode across an Agent switch', () => {
    const claude = createAgentSessionState({
      agent: 'claude',
      id: 'chat-1',
      scope: { kind: 'folder', path: '/project' },
    });
    const turbo = transitionAgentSession(claude, { kind: 'set-access-mode', mode: 'turbo' });
    const switched = transitionAgentSession(turbo, { agent: 'stashbase', kind: 'select-agent' });
    expect(switched.accessMode).toBe('turbo');
    const backToAuto = transitionAgentSession(switched, {
      kind: 'set-access-mode',
      mode: 'auto',
    });
    expect(
      transitionAgentSession(backToAuto, { agent: 'claude', kind: 'select-agent' }).accessMode,
    ).toBe('auto');
  });

  it('requires and labels project scopes', () => {
    expect(() => scopeForWindowFolder(null)).toThrow('Open a project');
    expect(scopeForWindowFolder('/project/Research')).toEqual({
      kind: 'folder',
      path: '/project/Research',
    });

    expect(scopeLabel({ kind: 'folder', path: '/project/Research/' })).toBe('Research');
    expect(
      agentScopesEqual(
        { kind: 'folder', path: '/project/Research' },
        { kind: 'folder', path: '/project/Research' },
      ),
    ).toBe(true);
  });

  it('keeps permission races explicit and freezes denied tool output', () => {
    const initial = createAgentSessionState({
      agent: 'codex',
      id: 'chat-1',
      scope: { kind: 'folder', path: '/project/Research' },
    });
    const awaiting = transitionAgentSession(initial, {
      id: 'permission-1',
      input: { command: 'rm draft.md' },
      name: 'Bash',
      title: 'Delete draft.md?',
      toolUseId: 'tool-1',
      kind: 'permission-requested',
    });
    const startedLate = transitionAgentSession(awaiting, {
      id: 'tool-1',
      input: { command: 'rm draft.md' },
      name: 'Bash',
      kind: 'tool-started',
    });
    const denied = transitionAgentSession(startedLate, {
      allow: false,
      toolUseId: 'tool-1',
      kind: 'reply-permission',
    });
    const reopenedLate = transitionAgentSession(denied, {
      id: 'tool-1',
      input: { command: 'rm draft.md' },
      name: 'Bash',
      kind: 'tool-started',
    });
    const lateResult = transitionAgentSession(reopenedLate, {
      content: 'deleted',
      id: 'tool-1',
      isError: false,
      kind: 'tool-finished',
    });

    expect(startedLate.transcript[0]).toMatchObject({
      permissionId: 'permission-1',
      status: 'awaiting',
    });
    expect(reopenedLate.transcript[0]).toMatchObject({ status: 'denied' });
    expect(lateResult.transcript[0]).toMatchObject({ status: 'denied' });
    const settled = lateResult.transcript[0];
    expect(settled && 'result' in settled).toBe(false);
  });

  it('cancels pending tools and queued messages when their folder retires', () => {
    const initial = createAgentSessionState({
      agent: 'claude',
      id: 'chat-1',
      scope: { kind: 'folder', path: '/Library/Research' },
    });
    const running = transitionAgentSession(initial, {
      id: 'tool-1',
      input: {},
      name: 'Search',
      kind: 'tool-started',
    });
    const queued = transitionAgentSession(running, {
      queue: [{ context: [], id: 'queued-1', skill: null, text: 'Follow up' }],
      kind: 'set-queue',
    });
    const retired = transitionAgentSession(queued, { kind: 'retire' });

    expect(retired.connection).toEqual({ kind: 'retired' });
    expect(retired.queuedPrompts).toEqual([]);
    expect(retired.transcript).toEqual([
      expect.objectContaining({ id: 'tool-1', status: 'cancelled' }),
      expect.objectContaining({
        kind: 'notice',
        text: '1 queued message was cancelled when this folder was removed.',
      }),
    ]);
  });

  it('bounds queued follow-ups inside the session owner', () => {
    const initial = createAgentSessionState({
      agent: 'stashbase',
      id: 'chat-1',
      scope: { kind: 'folder', path: '/project/Research' },
    });
    const queued = transitionAgentSession(initial, {
      queue: Array.from({ length: 25 }, (_, index) => ({
        context: [],
        id: `queued-${index}`,
        skill: null,
        text: 'Next',
      })),
      kind: 'set-queue',
    });

    expect(queued.queuedPrompts).toHaveLength(20);
    expect(queued.queuedPrompts.at(-1)?.id).toBe('queued-19');
  });

  it('keeps a follow-up the turn handed back to a full queue when the queue is reordered', () => {
    const entries = Array.from({ length: 20 }, (_, index) => ({
      context: [],
      id: `queued-${index}`,
      skill: null,
      text: 'Next',
    }));
    const full = transitionAgentSession(
      createAgentSessionState({
        agent: 'claude',
        id: 'chat-1',
        scope: { kind: 'folder', path: '/project/Research' },
      }),
      { queue: entries, kind: 'set-queue' },
    );
    const steer = { context: [], id: 'steer-1', skill: null, text: 'Also the dates' };
    const returned = transitionAgentSession(
      transitionAgentSession(full, { kind: 'steer-sent', prompt: steer }),
      { id: 'steer-1', kind: 'steer-returned' },
    );
    expect(returned.queuedPrompts).toHaveLength(21);

    const reordered = transitionAgentSession(returned, {
      queue: returned.queuedPrompts.toReversed(),
      kind: 'set-queue',
    });
    expect(reordered.queuedPrompts.map((prompt) => prompt.id)).toContain('steer-1');
    expect(reordered.queuedPrompts).toHaveLength(21);
  });

  it('counts follow-ups still waiting for the turn among the messages a retired folder cancels', () => {
    const initial = createAgentSessionState({
      agent: 'claude',
      id: 'chat-1',
      scope: { kind: 'folder', path: '/Library/Research' },
    });
    const waiting = transitionAgentSession(initial, {
      kind: 'steer-sent',
      prompt: { context: [], id: 'steer-1', skill: null, text: 'Also the dates' },
    });
    const retired = transitionAgentSession(waiting, { kind: 'retire' });

    expect(retired.steers).toEqual([]);
    expect(retired.transcript.at(-1)).toEqual(
      expect.objectContaining({
        kind: 'notice',
        text: '1 queued message was cancelled when this folder was removed.',
      }),
    );
  });

  it('records a native file diff once as settled work', () => {
    const live = transitionAgentSession(
      createAgentSessionState({
        agent: 'stashbase',
        id: 'chat-1',
        scope: { kind: 'folder', path: '/project/Research' },
      }),
      { kind: 'ready' },
    );
    const change = {
      additions: 1,
      after: 'one\ntwo\n',
      before: 'one\n',
      deletions: 0,
      id: 'diff:1',
      path: 'notes.md',
      kind: 'file-changed' as const,
    };
    const recorded = transitionAgentSession(live, change);
    expect(recorded.transcript).toEqual([
      {
        id: 'diff:1',
        input: {
          additions: 1,
          after: 'one\ntwo\n',
          before: 'one\n',
          deletions: 0,
          path: 'notes.md',
        },
        kind: 'tool',
        name: 'FileDiff',
        status: 'done',
      },
    ]);
    expect(transitionAgentSession(recorded, change)).toBe(recorded);
  });

  it('sends bound context with the prompt and clears it from the draft', () => {
    const initial = createAgentSessionState({
      agent: 'codex',
      id: 'chat-1',
      scope: { kind: 'folder', path: '/project/Research' },
    });
    const context = [
      {
        boundVersion: 3,
        format: 'pdf' as const,
        kind: 'source' as const,
        source: { folderPath: '/project/Research', path: 'papers/report.pdf' },
      },
    ];
    const bound = transitionAgentSession(initial, { context, kind: 'set-context' });
    expect(agentSessionIsBlank(bound)).toBe(false);
    const refused = transitionAgentSession(bound, {
      message: 'This file is no longer in the project.',
      kind: 'set-context-issue',
    });
    expect(refused.contextIssue).toBe('This file is no longer in the project.');
    expect(transitionAgentSession(refused, { draft: 'x', kind: 'set-draft' }).contextIssue).toBe(
      null,
    );

    const cleared = transitionAgentSession(refused, {
      draft: { context, skill: null, text: 'Summarize @papers/report.pdf' },
      kind: 'clear-draft-for-send',
      prompt: {
        context,
        id: 'pending-1',
        skill: null,
        text: 'Summarize @papers/report.pdf',
      },
    });
    expect(cleared).toMatchObject({ context: [], contextIssue: null, draft: '' });

    const sent = transitionAgentSession(cleared, {
      at: 7,
      context,
      id: 'user-1',
      text: 'Summarize @papers/report.pdf',
      kind: 'submit-prompt',
    });
    expect(sent).toMatchObject({
      context: [],
      contextIssue: null,
      draft: '',
      preparingDraft: null,
      preparingPrompt: null,
    });
    expect(sent.transcript).toEqual([
      { at: 7, context, id: 'user-1', kind: 'user', text: 'Summarize @papers/report.pdf' },
    ]);
  });

  it('arms a skill only from the live catalog and spends it on one turn', () => {
    const initial = createAgentSessionState({
      agent: 'claude',
      id: 'chat-1',
      scope: { kind: 'folder', path: '/project/Research' },
    });
    expect(initial.skillCatalog).toEqual({ kind: 'empty' });

    const unknown = transitionAgentSession(initial, { skill: 'review', kind: 'set-skill' });
    expect(unknown.skill).toBe(null);

    const stocked = transitionAgentSession(initial, {
      error: null,
      skills: [
        { id: 'review', label: 'review', description: 'Review the draft' },
        { id: 'summarize', label: 'summarize' },
      ],
      state: 'available',
      kind: 'skills',
    });
    expect(stocked.skillCatalog).toEqual({
      kind: 'available',
      skills: [
        { id: 'review', label: 'review', description: 'Review the draft' },
        { id: 'summarize', label: 'summarize' },
      ],
    });

    const armed = transitionAgentSession(stocked, { skill: 'review', kind: 'set-skill' });
    expect(armed.skill).toBe('review');
    expect(agentSessionIsBlank(armed)).toBe(false);

    const cleared = transitionAgentSession(armed, {
      draft: { context: [], skill: 'review', text: 'Check the intro' },
      kind: 'clear-draft-for-send',
      prompt: {
        context: [],
        id: 'pending-1',
        skill: 'review',
        text: '/review Check the intro',
      },
    });
    expect(cleared.skill).toBe(null);

    const sent = transitionAgentSession(cleared, {
      at: 9,
      context: [],
      id: 'user-1',
      text: '/review Check the intro',
      kind: 'submit-prompt',
    });
    expect(sent.skill).toBe(null);
    expect(sent.preparingDraft).toBe(null);
    expect(sent.transcript).toEqual([
      { at: 9, id: 'user-1', kind: 'user', text: '/review Check the intro' },
    ]);

    const shrunk = transitionAgentSession(armed, {
      error: null,
      skills: [{ id: 'summarize', label: 'summarize' }],
      state: 'available',
      kind: 'skills',
    });
    expect(shrunk.skill).toBe(null);

    const failed = transitionAgentSession(armed, {
      error: 'Skill directory is unreadable.',
      skills: [],
      state: 'failed',
      kind: 'skills',
    });
    expect(failed.skillCatalog).toEqual({
      kind: 'failed',
      message: 'Skill directory is unreadable.',
    });
    expect(failed.skill).toBe(null);
  });

  it('tracks live turn retry status without adding permanent notices and clears it on progress or turn end', () => {
    const live = transitionAgentSession(
      createAgentSessionState({
        agent: 'stashbase',
        id: 'chat-retry',
        scope: { kind: 'folder', path: '/project/Research' },
      }),
      { kind: 'ready' },
    );
    const active = transitionAgentSession(live, {
      at: 1,
      context: [],
      id: 'u1',
      kind: 'submit-prompt',
      text: 'Draft the intro',
    });
    const retrying = transitionAgentSession(active, {
      attempt: 2,
      kind: 'turn-status',
      message: 'Connection lost.',
      nextAt: 9_000,
      state: 'retrying',
    });
    expect(agentTurnRetry(retrying.connection)).toEqual({
      attempt: 2,
      message: 'Connection lost.',
      nextAt: 9_000,
    });
    expect(agentWorkStatus(retrying)).toBe('Retrying…');
    expect(retrying.transcript).toHaveLength(1);

    const resumed = transitionAgentSession(retrying, { kind: 'turn-status', state: 'active' });
    expect(agentTurnRetry(resumed.connection)).toBe(null);
    expect(agentWorkStatus(resumed)).toBe('Working…');

    const retryingAgain = transitionAgentSession(resumed, {
      kind: 'turn-status',
      message: 'Connection lost.',
      state: 'retrying',
    });
    const streaming = transitionAgentSession(retryingAgain, {
      delta: 'Hello',
      id: 'reply-1',
      kind: 'append-text',
    });
    expect(agentTurnRetry(streaming.connection)).toBe(null);
  });

  it('settles running tools on reconnect and marks partial replies stopped when an uncertain turn is confirmed', () => {
    const live = transitionAgentSession(
      createAgentSessionState({
        agent: 'stashbase',
        id: 'chat-drop',
        scope: { kind: 'folder', path: '/project/Research' },
      }),
      { kind: 'ready' },
    );
    const active = transitionAgentSession(live, {
      at: 1,
      context: [],
      id: 'u1',
      kind: 'submit-prompt',
      text: 'Check notes',
    });
    const withTool = transitionAgentSession(active, {
      id: 't1',
      input: { path: 'notes.md' },
      kind: 'tool-started',
      name: 'Read',
    });
    const withPartialReply = transitionAgentSession(withTool, {
      delta: 'Partial',
      id: 'a1',
      kind: 'append-text',
    });
    const reconnecting = transitionAgentSession(withPartialReply, {
      attempt: 1,
      kind: 'schedule-reconnect',
    });
    expect(reconnecting.delivery).toBe('unknown');
    expect(reconnecting.transcript.find((block) => block.id === 't1')).toMatchObject({
      status: 'cancelled',
    });

    const reconnected = transitionAgentSession(reconnecting, { kind: 'ready' });
    const confirmed = transitionAgentSession(reconnected, { kind: 'delivery', value: 'stopped' });
    expect(confirmed.delivery).toBe('stopped');
    expect(confirmed.transcript.find((block) => block.id === 'a1')).toMatchObject({
      turnOutcome: 'stopped',
    });
  });
});
