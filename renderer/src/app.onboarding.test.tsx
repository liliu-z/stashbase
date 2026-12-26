/** J01's whole window, from an empty project to a completed reply. Native
 * dialogs, accounts and agent processes are controlled ports: this proves
 * composition and continuity, not an OAuth exchange or provider availability. */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import type { AppDependencies } from '@/app/dependencies';
import { Providers } from '@/app/providers';
import { App } from '@/app/shell';
import { typeInto } from '@/test/dom';
import { agentDefinition, agentSessionPort, CODEX_AGENT } from '@/test/fakes/agent';
import { appDependencies } from '@/test/fakes/app';
import { BONUS_ONLY_CREDITS, MONTHLY_CREDITS } from '@/test/fakes/credits';
import { IDLE_ALLOWANCE, SIGNED_IN_ACCOUNT, SIGNED_OUT_ACCOUNT } from '@/test/fakes/settings';
import { projectRegistrySnapshot } from '@/test/fakes/workspace';

const providers = [
  { id: 'stashbase', label: 'StashBase Agent' },
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
] as const;

type Provider = (typeof providers)[number];
type Lifecycle = AppDependencies['workspace']['adapters']['lifecycle'];
type Preferences = Awaited<
  ReturnType<NonNullable<AppDependencies['agent']['preferences']>['load']>
>;
type Command = ReturnType<typeof agentSessionPort>['sent'][number];

function onboarding(provider: Provider, initialDefaultAgent: Provider['id'] = 'stashbase') {
  const dependencies = appDependencies();
  let folder = '/projects/First essay';
  let snapshot = projectRegistrySnapshot({ activeFolder: null, projects: [] });
  let receive: Parameters<Lifecycle['onEnterFolder']>[0] | undefined;
  let preferences: Preferences = { defaultAgent: initialDefaultAgent, projects: [] };
  let signedIn = false;
  let signingIn = false;
  let installed = false;
  let outdated = false;
  let updated = false;
  let rejectAuthentication = false;
  let chatRefresh: Promise<void> | undefined;
  const prompts: string[] = [];
  const catalog = () => ({
    agents: providers.map((entry) =>
      agentDefinition({
        ...entry,
        ...(entry.id === 'stashbase'
          ? {}
          : {
              abilities: CODEX_AGENT.abilities,
              models: [
                {
                  id: 'standard',
                  label: 'Standard',
                  isDefault: true,
                  defaultEffort: 'medium',
                  supportedEfforts: ['medium'],
                },
                {
                  id: 'writer',
                  label: 'Writer',
                  defaultEffort: 'medium',
                  supportedEfforts: ['medium', 'high'],
                },
              ],
            }),
        installed:
          entry.id === 'stashbase' || (entry.id === provider.id && (installed || signedIn)),
        ready: entry.id === provider.id && signedIn,
        needsSignIn:
          entry.id === provider.id && !signedIn && (installed || entry.id === 'stashbase'),
        updatable: entry.id !== 'stashbase',
        ...(entry.id === provider.id && signingIn && !signedIn
          ? {
              preparation: { step: 'sign-in' as const, note: 'Finish signing in in your browser.' },
            }
          : {}),
      }),
    ),
  });

  dependencies.workspace.adapters.project.load = vi.fn(async () => snapshot);
  dependencies.workspace.adapters.project.openFolder = vi.fn(async (path) => {
    expect(path).toBe(folder);
    snapshot = projectRegistrySnapshot({
      activeFolder: { path, name: 'First essay' },
      projects: [{ path, openedAt: '2026-10-26T00:00:00.000Z' }],
    });
    return snapshot;
  });
  dependencies.project.folderPicker.chooseFolder = vi.fn(async () => ({
    status: 'selected' as const,
    folderPath: folder,
  }));
  dependencies.workspace.adapters.lifecycle.onEnterFolder = (callback) => {
    receive = callback;
    return () => {
      if (receive === callback) receive = undefined;
    };
  };
  dependencies.workspace.adapters.lifecycle.enterFolder = vi.fn(async (path, signal) => {
    if (!receive) throw new Error('The window has no project receiver.');
    const failure = await receive(path, signal);
    if (failure) throw new Error(failure);
  });
  dependencies.agent.catalog = {
    listAgents: vi.fn(async (_signal, view) => {
      if (view !== 'setup') await chatRefresh;
      return catalog();
    }),
    prepareAgent: vi.fn(async (id, action) => {
      expect(id).toBe(provider.id);
      if (action === 'bootstrap') installed = true;
      if (action === 'login') signingIn = true;
      if (action === 'update') updated = true;
      return catalog();
    }),
  };
  dependencies.agent.preferences = {
    load: async () => preferences,
    save: async (scope, agent, _signal, { model, effort } = {}) => {
      const previous = preferences.projects.find((entry) => entry.scope === scope.path);
      const selectingAgent = model === undefined && effort === undefined;
      preferences = {
        ...preferences,
        defaultAgent: selectingAgent ? agent : preferences.defaultAgent,
        defaultModels: {
          ...preferences.defaultModels,
          ...(model === undefined ? {} : { [agent]: model }),
        },
        defaultEfforts: {
          ...preferences.defaultEfforts,
          ...(effort === undefined ? {} : { [agent]: effort }),
        },
        projects: [
          ...preferences.projects.filter((entry) => entry.scope !== scope.path),
          {
            ...previous,
            scope: scope.path,
            agent: selectingAgent ? agent : (previous?.agent ?? agent),
            ...(model === undefined ? {} : { models: { ...previous?.models, [agent]: model } }),
            ...(effort === undefined ? {} : { efforts: { ...previous?.efforts, [agent]: effort } }),
          },
        ],
      };
    },
  };
  if (provider.id === 'stashbase') {
    dependencies.settings.agentRuntimeApi.getAllowance = async () => ({
      ...IDLE_ALLOWANCE,
      remainingPercent: 0,
      creditBreakdown: BONUS_ONLY_CREDITS,
    });
  }
  dependencies.settings.accountApi.load = vi.fn(async () =>
    signedIn ? SIGNED_IN_ACCOUNT : SIGNED_OUT_ACCOUNT,
  );
  dependencies.settings.accountApi.signInStatus = vi.fn(async () => ({
    state: signedIn ? ('complete' as const) : ('pending' as const),
  }));
  dependencies.documents.openExternal = vi.fn(async () => true);
  const session = agentSessionPort({
    connect: vi.fn((request, listener) => {
      expect(signedIn).toBe(true);
      expect(request.agent).toBe(provider.id);
      expect(request.scope).toEqual({ kind: 'folder', path: folder });
      let closed = false;
      queueMicrotask(() => {
        if (!closed) listener.onEvent({ kind: 'ready' });
      });
      return {
        close: () => {
          closed = true;
        },
        send: (command: Command) => {
          if (command.kind !== 'prompt') return true;
          prompts.push(command.text);
          queueMicrotask(() => {
            if (closed) return;
            listener.onEvent({ kind: 'identified', id: `${provider.id}-conversation` });
            listener.onEvent({ kind: 'turn-started' });
            if (rejectAuthentication) {
              rejectAuthentication = false;
              signedIn = false;
              signingIn = false;
              listener.onEvent({
                kind: 'failed',
                failure: 'auth-expired',
                message: 'workspace routing discovery unauthorized (401)',
              });
              return;
            }
            if (outdated && !updated) {
              listener.onEvent({
                kind: 'failed',
                failure: 'runtime-outdated',
                message: 'Update this runtime to continue.',
              });
              return;
            }
            listener.onEvent({ kind: 'text', delta: `${provider.label} reply: ${command.text}` });
            listener.onEvent({ kind: 'turn-ended', isError: false });
          });
          return true;
        },
      };
    }),
  });
  dependencies.agent.session = session.port;
  return {
    dependencies,
    prompts,
    enterNewProject: () => {
      folder = '/projects/Next essay';
      snapshot = projectRegistrySnapshot({
        activeFolder: { path: folder, name: 'Next essay' },
        projects: [...snapshot.projects, { path: folder, openedAt: '2026-10-29T00:00:00.000Z' }],
      });
    },
    signIn: () => {
      signedIn = true;
    },
    holdChatRefresh: () => {
      let resume!: () => void;
      chatRefresh = new Promise<void>((resolve) => {
        resume = resolve;
      });
      return resume;
    },
    requireUpdate: () => {
      outdated = true;
    },
    refuseAuthentication: () => {
      rejectAuthentication = true;
    },
    mount: () =>
      render(
        <Providers>
          <App dependencies={dependencies} />
        </Providers>,
      ),
  };
}

const COLD_SURFACE_TIMEOUT_MS = 15_000;

async function recoverAuthentication(
  fixture: ReturnType<typeof onboarding>,
  provider: Provider,
  user: ReturnType<typeof userEvent.setup>,
  sentBeforeRecovery: readonly string[],
  signInRequests: () => readonly unknown[],
) {
  fixture.refuseAuthentication();
  typeInto(screen.getByRole('textbox', { name: 'Message' }), 'Check my introduction');
  await user.click(screen.getByRole('button', { name: 'Send' }));
  const refusal = await screen.findByRole('heading', { name: 'Sign in to continue' });
  expect(screen.getByText('workspace routing discovery unauthorized (401)')).not.toBeNull();
  expect(fixture.prompts).toEqual([...sentBeforeRecovery, 'Check my introduction']);
  // A refused credential invalidates the mounted catalog. Opening its
  // recovery must preserve the next draft and never replay the failed turn.
  typeInto(screen.getByRole('textbox', { name: 'Message' }), 'Keep this next idea');
  const card = refusal.closest('section');
  if (!card) throw new Error('The failure has no recovery card.');
  await user.click(within(card).getByRole('button', { name: 'Sign in' }));
  // The first recovery loads the Settings surface and its panels on demand.
  const settings = await screen.findByRole(
    'dialog',
    { name: 'Settings' },
    { timeout: COLD_SURFACE_TIMEOUT_MS },
  );
  expect(within(settings).getByText('Your agents')).not.toBeNull();
  await user.keyboard('{Escape}');
  expect(screen.getByRole('textbox', { name: 'Message' }).textContent).toBe('Keep this next idea');
  expect(within(card).getByRole('button', { name: 'Sign in' })).not.toBeNull();
  await user.click(screen.getByRole('button', { name: 'Send' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByRole('heading', { name: `Sign in to ${provider.label}` })).not.toBeNull();
  await user.click(dialog.getByRole('button', { name: 'Sign in' }));
  await waitFor(() => expect(signInRequests()).toHaveLength(2));
  expect(fixture.prompts).toEqual([...sentBeforeRecovery, 'Check my introduction']);
  await act(async () => fixture.signIn());
  await screen.findByText(`${provider.label} reply: Keep this next idea`, {}, { timeout: 5000 });
  // The refused turn stays in the chat, but no longer asks for a sign-in
  // that has already happened.
  expect(within(card).getByText(/^You are signed in again\./u)).not.toBeNull();
  expect(within(card).queryByRole('button', { name: 'Sign in' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Sign in to continue' })).toBeNull();
}

afterEach(() => {
  cleanup();
  delete document.body.dataset.bootSettled;
});

// The first launch loads the lazy workspace before the sign-in and explicit resend.
it('hands a native draft to account sign-in without sending it or changing the preferred agent', async () => {
  const fixture = onboarding(providers[0], 'codex');
  const user = userEvent.setup();
  fixture.mount();
  await user.click(await screen.findByRole('button', { name: 'Open a project' }));
  const composer = await screen.findByRole(
    'textbox',
    { name: 'Message' },
    { timeout: COLD_SURFACE_TIMEOUT_MS },
  );
  await screen.findByRole('button', { name: 'Provider: Codex' });
  const text = 'Review my proposal';
  typeInto(composer, text);
  await user.click(screen.getByRole('button', { name: 'Send' }));
  const gate = within(await screen.findByRole('dialog', { name: 'Connect Codex' }));
  expect(gate.queryByText('Sign in for free monthly credits.')).toBeNull();
  await user.click(gate.getByRole('button', { name: 'Try StashBase Agent' }));
  const account = within(await screen.findByRole('dialog', { name: 'Sign in to StashBase' }));
  await user.click(account.getByRole('button', { name: 'Continue with Google' }));
  await act(async () => fixture.signIn());
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 5000 });
  expect(screen.getByRole('textbox', { name: 'Message' }).textContent).toBe(text);
  expect(fixture.dependencies.agent.catalog.prepareAgent).not.toHaveBeenCalled();
  expect(fixture.dependencies.agent.session.connect).not.toHaveBeenCalled();
  expect(fixture.prompts).toEqual([]);
  await user.click(screen.getByRole('button', { name: 'Send' }));
  await screen.findByText(`StashBase Agent reply: ${text}`, {}, { timeout: 5000 });
  expect(fixture.prompts).toEqual([text]);
  expect(
    (await fixture.dependencies.agent.preferences?.load(new AbortController().signal))
      ?.defaultAgent,
  ).toBe('codex');
}, 30_000);

it.each([
  { remainingPercent: 0, creditBreakdown: undefined, label: null },
  {
    remainingPercent: 0,
    creditBreakdown: {
      ...BONUS_ONLY_CREDITS,
      bonus: {
        ...BONUS_ONLY_CREDITS.bonus,
        entitlementCredits: '2.000000000',
        consumedCredits: '1.500000000',
      },
    },
    label: '25% of bonus credits left',
  },
  {
    remainingPercent: 91.71,
    creditBreakdown: MONTHLY_CREDITS,
    label: '92% of monthly credits left',
  },
  {
    remainingPercent: 1,
    creditBreakdown: {
      ...MONTHLY_CREDITS,
      agentAvailableCredits: '8.000000000',
      base: {
        ...MONTHLY_CREDITS.base,
        availableCredits: '8.000000000',
        consumedCredits: '992.000000000',
      },
    },
    label: '<1% of monthly credits left',
  },
  { remainingPercent: 42, creditBreakdown: undefined, label: '42% of monthly credits left' },
])(
  'shows the same percentage in the switch offer and the provider menu ($label)',
  async ({ remainingPercent, creditBreakdown, label }) => {
    const fixture = onboarding(providers[0], 'claude');
    fixture.signIn();
    const allowance = vi.fn(async () => ({
      ...IDLE_ALLOWANCE,
      remainingPercent,
      ...(creditBreakdown ? { creditBreakdown } : {}),
    }));
    fixture.dependencies.settings.agentRuntimeApi.getAllowance = allowance;
    const user = userEvent.setup();
    fixture.mount();
    await user.click(await screen.findByRole('button', { name: 'Open a project' }));
    const composer = await screen.findByRole(
      'textbox',
      { name: 'Message' },
      { timeout: COLD_SURFACE_TIMEOUT_MS },
    );
    await waitFor(() => expect(allowance).toHaveBeenCalled());
    await screen.findByRole('button', { name: 'Provider: Claude Code' });
    typeInto(composer, 'Review my proposal');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    const gate = within(await screen.findByRole('dialog', { name: 'Connect Claude Code' }));
    expect(Boolean(gate.queryByRole('button', { name: 'Try StashBase Agent' }))).toBe(
      label !== null,
    );
    expect(gate.queryByText(/credits? left$/u)).toBeNull();
    expect(gate.queryByText(/free monthly credits/i)).toBeNull();
    await user.click(gate.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Provider: Claude Code' }));
    const option = await screen.findByRole('menuitemradio', { name: /^StashBase Agent/u });
    expect(within(option).getByText(label ?? '0% of monthly credits left')).not.toBeNull();
    expect(fixture.prompts).toEqual([]);
  },
  30_000,
);

it.each(providers)(
  '$label: open an empty project, sign in, receive a reply, update if needed, and return',
  async (provider) => {
    const fixture = onboarding(provider);
    const user = userEvent.setup();
    const firstWindow = fixture.mount();
    await user.click(await screen.findByRole('button', { name: 'Open a project' }));
    // The first provider also loads the lazy workspace module on a cold CI worker.
    await screen.findByRole('textbox', { name: 'Message' }, { timeout: COLD_SURFACE_TIMEOUT_MS });
    const request = 'Help me outline an essay';
    typeInto(screen.getByRole('textbox', { name: 'Message' }), request);
    const openAccessDialog = async () => {
      if (provider.id === 'stashbase') {
        await user.click(screen.getByRole('button', { name: 'Send' }));
        return within(await screen.findByRole('dialog'));
      }
      await user.click(screen.getByRole('button', { name: 'Provider: StashBase Agent' }));
      await user.click(await screen.findByRole('menuitem', { name: /Connect an agent…/u }));
      return within(await screen.findByRole('dialog', { name: 'Connect an agent' }));
    };
    let dialog = await openAccessDialog();
    // Declining access must keep the idea and must not launch any runtime.
    await user.click(dialog.getByRole('button', { name: 'Close' }));
    expect(fixture.dependencies.agent.session.connect).not.toHaveBeenCalled();
    expect(fixture.dependencies.agent.catalog.prepareAgent).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Message' }).textContent).toBe(request);
    dialog = await openAccessDialog();
    if (provider.id === 'stashbase') {
      await user.click(dialog.getByRole('button', { name: 'Continue with Google' }));
    } else {
      const row = dialog
        .getAllByRole('listitem')
        .find((item) => within(item).queryByText(provider.label));
      if (!row) throw new Error(`Missing connect row for ${provider.label}`);
      await user.click(within(row).getByRole('button', { name: 'Connect' }));
    }
    const signInRequests = () =>
      provider.id === 'stashbase'
        ? vi.mocked(fixture.dependencies.documents.openExternal).mock.calls
        : vi
            .mocked(fixture.dependencies.agent.catalog.prepareAgent)
            .mock.calls.filter(([id, action]) => id === provider.id && action === 'login');
    await waitFor(() => expect(signInRequests()).toHaveLength(1));
    const firstLogin = vi
      .mocked(fixture.dependencies.agent.catalog.prepareAgent)
      .mock.calls.find(([, action]) => action === 'login');
    expect(firstLogin?.[3]).toBeUndefined();
    expect(fixture.prompts).toHaveLength(0);
    const resumeRefresh = provider.id === 'antigravity' ? fixture.holdChatRefresh() : undefined;
    await act(async () => fixture.signIn());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 5000 });
    if (provider.id !== 'stashbase') {
      await screen.findByRole('button', { name: `Provider: ${provider.label}` });
      await user.click(screen.getByRole('button', { name: 'Send' }));
    }
    await screen.findByText(`${provider.label} reply: ${request}`, {}, { timeout: 5000 });
    const firstPrompts = [request];
    expect(fixture.prompts).toEqual(firstPrompts);
    if (resumeRefresh) {
      try {
        typeInto(screen.getByRole('textbox', { name: 'Message' }), 'Draft the opening');
        await user.click(screen.getByRole('button', { name: 'Send' }));
        await screen.findByText('Antigravity reply: Draft the opening');
        firstPrompts.push('Draft the opening');
      } finally {
        resumeRefresh();
      }
    }
    expect(signInRequests()).toHaveLength(1);
    expect(fixture.prompts).toEqual(firstPrompts);
    if (provider.id === 'stashbase') {
      await user.click(await screen.findByRole('button', { name: 'Account: Ada Lovelace' }));
      await screen.findByText('0.5 bonus credits');
      await screen.findByRole('meter', {
        name: 'Monthly base credits remaining',
        value: { now: 0 },
      });
      await user.keyboard('{Escape}');
    }
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();

    if (provider.id !== 'stashbase') {
      await user.click(screen.getByRole('button', { name: 'New chat' }));
      await user.click(
        await screen.findByRole('button', { name: /^Model and thinking: Standard,/u }),
      );
      await user.click(await screen.findByRole('button', { name: 'Model: Standard' }));
      await user.click(await screen.findByRole('menuitemradio', { name: 'Writer' }));
      await user.click(
        await screen.findByRole('button', { name: /^Model and thinking: Writer,/u }),
      );
      act(() => screen.getByRole('slider', { name: 'Thinking' }).focus());
      await user.keyboard('{End}{Escape}');
      await recoverAuthentication(fixture, provider, user, firstPrompts, signInRequests);

      fixture.requireUpdate();
      typeInto(screen.getByRole('textbox', { name: 'Message' }), 'Use the newer model');
      await user.click(screen.getByRole('button', { name: 'Send' }));
      await user.click(await screen.findByRole('button', { name: `Update ${provider.label}` }));
      await screen.findByText(`${provider.label} reply: Use the newer model`);
    }
    expect(fixture.prompts).toEqual([
      ...firstPrompts,
      ...(provider.id === 'stashbase'
        ? []
        : [
            'Check my introduction',
            'Keep this next idea',
            'Use the newer model',
            'Use the newer model',
          ]),
    ]);
    expect(
      vi
        .mocked(fixture.dependencies.agent.catalog.prepareAgent)
        .mock.calls.filter(([, action]) => action === 'update')
        .map(([id]) => id),
    ).toEqual(provider.id === 'stashbase' ? [] : [provider.id]);

    const preparationCalls = vi.mocked(fixture.dependencies.agent.catalog.prepareAgent).mock.calls
      .length;
    const signInCalls = vi.mocked(fixture.dependencies.settings.accountApi.startSignIn).mock.calls
      .length;
    firstWindow.unmount();
    const returningWindow = fixture.mount();
    await screen.findByRole('button', { name: `Provider: ${provider.label}` });
    typeInto(screen.getByRole('textbox', { name: 'Message' }), 'Continue my essay');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText(`${provider.label} reply: Continue my essay`);
    expect(fixture.dependencies.agent.catalog.prepareAgent).toHaveBeenCalledTimes(preparationCalls);
    expect(fixture.dependencies.settings.accountApi.startSignIn).toHaveBeenCalledTimes(signInCalls);
    expect(fixture.prompts.filter((text) => text === 'Continue my essay')).toHaveLength(1);

    // Using another Agent between projects must not erase this Agent's model.
    if (provider.id !== 'stashbase') {
      await user.click(screen.getByRole('button', { name: `Provider: ${provider.label}` }));
      await user.click(await screen.findByRole('menuitemradio', { name: /^StashBase Agent/u }));
    }
    returningWindow.unmount();
    fixture.enterNewProject();
    fixture.mount();
    if (provider.id !== 'stashbase') {
      await user.click(await screen.findByRole('button', { name: 'Provider: StashBase Agent' }));
      await user.click(await screen.findByRole('menuitemradio', { name: provider.label }));
      await screen.findByRole('button', { name: 'Model and thinking: Writer, High' });
    } else {
      await screen.findByRole('button', { name: 'Provider: StashBase Agent' });
    }
    typeInto(screen.getByRole('textbox', { name: 'Message' }), 'Start my next essay');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText(`${provider.label} reply: Start my next essay`);
    expect(fixture.dependencies.agent.session.connect).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agent: provider.id,
        ...(provider.id === 'stashbase' ? {} : { model: 'writer', effort: 'high' }),
      }),
      expect.anything(),
    );
    expect(fixture.dependencies.agent.catalog.prepareAgent).toHaveBeenCalledTimes(preparationCalls);
    expect(fixture.dependencies.settings.accountApi.startSignIn).toHaveBeenCalledTimes(signInCalls);
  },
  // This whole-window journey includes authentication polling and three mounts.
  60_000,
);
