/**
 * Full-app integration checks for personalized first-time onboarding:
 * first launch, skipping, existing users, resuming midway, and Settings editing.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { Providers } from '@/app/providers';
import { App } from '@/app/shell';
import type { OnboardingPreferences } from '@/features/onboarding/public';
import type { HostedAccount } from '@/features/settings/domain/account';
import { appDependencies, onboardingPort } from '@/test/fakes/app';
import { accountPort, SIGNED_IN_ACCOUNT, SIGNED_OUT_ACCOUNT } from '@/test/fakes/settings';
import { projectRegistrySnapshot } from '@/test/fakes/workspace';

afterEach(() => {
  cleanup();
  delete document.body.dataset.bootSettled;
});

function createHarness(options: {
  projects?: Array<{ openedAt: string; path: string }>;
  initialOnboarding?: Partial<OnboardingPreferences>;
  account?: HostedAccount;
}) {
  let onboardingState: OnboardingPreferences = {
    completed: false,
    skipped: false,
    step: 'welcome',
    interests: [],
    otherInterest: '',
    goals: [],
    selectedTemplateIds: [],
    workspaceName: 'My Workspace',
    updatedAt: null,
    ...options.initialOnboarding,
  };
  let snapshot = projectRegistrySnapshot({
    activeFolder: null,
    projects: options.projects ?? [],
  });
  const enterFolder = vi.fn(async (path: string) => {
    snapshot = projectRegistrySnapshot({
      activeFolder: { path, name: 'My Workspace' },
      projects: [...snapshot.projects, { path, openedAt: '2026-12-09T00:00:00.000Z' }],
    });
  });

  const onboarding = onboardingPort({
    load: vi.fn(async () => onboardingState),
    save: vi.fn(async (update) => {
      onboardingState = {
        ...onboardingState,
        ...update,
        updatedAt: '2026-12-09T00:00:00.000Z',
      };
      return onboardingState;
    }),
  });

  const dependencies = appDependencies({ onboarding });
  dependencies.settings.accountApi = accountPort(options.account ?? SIGNED_OUT_ACCOUNT);
  dependencies.workspace.adapters.project.load = vi.fn(async () => snapshot);
  dependencies.project.api = dependencies.workspace.adapters.project;
  dependencies.workspace.adapters.lifecycle.enterFolder = enterFolder;

  return {
    dependencies,
    enterFolder,
    onboarding,
    getState: () => onboardingState,
    mount: () =>
      render(
        <Providers>
          <App dependencies={dependencies} />
        </Providers>,
      ),
  };
}

describe('Personalized onboarding in App', () => {
  it('shows onboarding on first launch, skips persistently, and never shows again on restart', async () => {
    const user = userEvent.setup();
    const harness = createHarness({ projects: [] });
    const firstMount = harness.mount();

    expect(
      await screen.findByRole('heading', { name: "Let's set up your workspace" }),
    ).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Skip for now' }));

    expect(await screen.findByRole('button', { name: 'Open a project' })).not.toBeNull();
    expect(harness.getState().completed).toBe(true);
    expect(harness.getState().skipped).toBe(true);

    firstMount.unmount();
    harness.mount();
    expect(await screen.findByRole('button', { name: 'Open a project' })).not.toBeNull();
    expect(screen.queryByRole('heading', { name: "Let's set up your workspace" })).toBeNull();
  });

  it('does not show onboarding automatically for an existing user who already has projects', async () => {
    const harness = createHarness({
      projects: [{ openedAt: '2026-12-08T00:00:00.000Z', path: '/home/person/Notes' }],
    });
    harness.mount();

    expect(await screen.findByRole('button', { name: 'Open a project' })).not.toBeNull();
    expect(screen.queryByRole('heading', { name: "Let's set up your workspace" })).toBeNull();
  });

  it('resumes midway through onboarding with saved selections after reopening', async () => {
    const harness = createHarness({
      projects: [],
      initialOnboarding: {
        completed: false,
        skipped: false,
        step: 'goals',
        interests: ['freelancer-agency'],
        goals: ['manage-clients'],
      },
    });
    harness.mount();

    expect(
      await screen.findByRole('heading', {
        name: 'What would you like to accomplish with StashBase?',
      }),
    ).not.toBeNull();
    const goalButton = screen.getByRole('button', { name: 'Manage client work and actions' });
    expect(goalButton.getAttribute('aria-pressed')).toBe('true');
  });

  it('opens template preview and creates and opens the workspace end-to-end', async () => {
    const user = userEvent.setup();
    const harness = createHarness({ projects: [] });
    harness.mount();

    await user.click(await screen.findByRole('button', { name: 'Get started' }));
    await user.click(screen.getByRole('button', { name: /Building in Public/u }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    await user.click(screen.getByRole('button', { name: 'Preview LinkedIn Ghostwriter' }));
    const previewDialog = await screen.findByRole('dialog');
    expect(
      within(previewDialog).getByRole('heading', { name: 'LinkedIn Ghostwriter' }),
    ).not.toBeNull();
    await user.click(within(previewDialog).getByRole('button', { name: 'All templates' }));

    await user.click(screen.getByRole('button', { name: 'Continue (2 selected)' }));
    expect(screen.getByRole('heading', { name: "What you'll get" })).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Create My Workspace' }));

    expect(await screen.findByRole('heading', { name: "You're all set!" })).not.toBeNull();
    expect(screen.getByText('linkedin-posts/')).not.toBeNull();
    expect(harness.onboarding.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        seed: {
          interests: ['building-in-public'],
          goals: [],
          otherInterest: '',
        },
      }),
      expect.any(AbortSignal),
    );
    await user.click(screen.getByRole('button', { name: 'Open Workspace' }));

    await waitFor(() =>
      expect(harness.enterFolder).toHaveBeenCalledWith(
        '/home/person/Documents/StashBase/My Workspace',
        expect.any(AbortSignal),
      ),
    );
  });

  it('allows revisiting and updating onboarding preferences from Settings', async () => {
    const user = userEvent.setup();
    const harness = createHarness({
      projects: [{ openedAt: '2026-12-08T00:00:00.000Z', path: '/home/person/Notes' }],
      initialOnboarding: {
        completed: true,
        skipped: false,
        interests: ['research-analysis'],
        goals: ['distill-research-docs'],
      },
    });
    harness.mount();

    await user.click(await screen.findByRole('button', { name: 'Settings' }));
    const settingsDialog = await screen.findByRole(
      'dialog',
      { name: 'Settings' },
      { timeout: 15_000 },
    );

    expect(within(settingsDialog).getByText('Workspace personalization')).not.toBeNull();
    await user.click(within(settingsDialog).getByRole('button', { name: 'Building in Public' }));
    await user.click(
      within(settingsDialog).getByRole('button', { name: 'Draft proposals & client updates' }),
    );
    await user.click(within(settingsDialog).getByRole('button', { name: 'Save preferences' }));

    await waitFor(() => expect(harness.getState().interests).toContain('building-in-public'));
    const generatedSection = await within(settingsDialog).findByLabelText('Generated templates');
    expect(within(generatedSection).getByText('LinkedIn Ghostwriter')).not.toBeNull();
    expect(within(generatedSection).getByText('Client Coordinator')).not.toBeNull();
    expect(within(generatedSection).getByText('Report Drafter')).not.toBeNull();
    expect(within(generatedSection).getByText('Research Analyst')).not.toBeNull();

    // User can toggle template selection directly inside Settings.
    const selectedButtons = within(generatedSection).getAllByRole('button', { name: 'Selected' });
    expect(selectedButtons.length).toBeGreaterThanOrEqual(2);
    const [firstSelected] = selectedButtons;
    if (!firstSelected) throw new Error('Expected at least one Selected button');
    await user.click(firstSelected);
    await waitFor(() => expect(harness.getState().selectedTemplateIds.length).toBe(2));

    // User can also re-select all modules at once.
    await user.click(within(generatedSection).getByRole('button', { name: 'Select all' }));
    await waitFor(() => expect(harness.getState().selectedTemplateIds.length).toBe(4));

    // User can launch unified workspace creation straight from Settings template picks.
    await user.click(
      within(generatedSection).getByRole('button', { name: /Create unified workspace/u }),
    );
    expect(
      await screen.findByRole('heading', { name: 'Your workspace is almost ready!' }),
    ).not.toBeNull();
  });

  it('launches workspace personalization at the beginning when signing in with a new account', async () => {
    const user = userEvent.setup();
    const harness = createHarness({
      projects: [],
      account: SIGNED_IN_ACCOUNT,
      initialOnboarding: {
        completed: true,
        skipped: false,
        promptedAccounts: [],
      },
    });
    harness.mount();

    expect(
      await screen.findByRole('heading', { name: "Let's set up your workspace" }),
    ).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Skip for now' }));
    await waitFor(() =>
      expect(harness.getState().promptedAccounts).toContain(SIGNED_IN_ACCOUNT.email),
    );
  });
});
