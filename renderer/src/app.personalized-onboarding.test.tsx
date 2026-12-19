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
import { appDependencies, onboardingPort } from '@/test/fakes/app';
import { projectRegistrySnapshot } from '@/test/fakes/workspace';

afterEach(() => {
  cleanup();
  delete document.body.dataset.bootSettled;
});

function createHarness(options: {
  projects?: Array<{ favorite: boolean; openedAt: string; path: string }>;
  initialOnboarding?: Partial<OnboardingPreferences>;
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
      projects: [
        ...snapshot.projects,
        { path, favorite: false, openedAt: '2026-12-09T00:00:00.000Z' },
      ],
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
      projects: [
        { favorite: false, openedAt: '2026-12-08T00:00:00.000Z', path: '/home/person/Notes' },
      ],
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
        interests: ['developer'],
        goals: ['document-software-architecture'],
      },
    });
    harness.mount();

    expect(
      await screen.findByRole('heading', {
        name: 'What would you like to accomplish with StashBase?',
      }),
    ).not.toBeNull();
    const goalButton = screen.getByRole('button', { name: 'Document software architecture' });
    expect(goalButton.getAttribute('aria-pressed')).toBe('true');
  });

  it('opens template preview and creates and opens the workspace end-to-end', async () => {
    const user = userEvent.setup();
    const harness = createHarness({ projects: [] });
    harness.mount();

    await user.click(await screen.findByRole('button', { name: 'Get started' }));
    await user.click(screen.getByRole('button', { name: /Developer \/ Software Engineer/u }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    await user.click(screen.getByRole('button', { name: 'Preview Software Architect' }));
    const previewDialog = await screen.findByRole('dialog');
    expect(
      within(previewDialog).getByRole('heading', { name: 'Software Architect' }),
    ).not.toBeNull();
    await user.click(
      within(previewDialog).getByRole('button', { name: 'Back to recommendations' }),
    );

    await user.click(screen.getByRole('button', { name: 'Continue (1 selected)' }));
    expect(screen.getByRole('heading', { name: "What you'll get" })).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Create My Workspace' }));

    expect(await screen.findByRole('heading', { name: "You're all set!" })).not.toBeNull();
    expect(screen.getByText('modules/Software Architect')).not.toBeNull();
    expect(harness.onboarding.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        seed: {
          interests: ['developer'],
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
      projects: [
        { favorite: false, openedAt: '2026-12-08T00:00:00.000Z', path: '/home/person/Notes' },
      ],
      initialOnboarding: {
        completed: true,
        skipped: false,
        interests: ['developer'],
        goals: ['document-software-architecture'],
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
    await user.click(within(settingsDialog).getByRole('button', { name: 'Content Creator' }));
    await user.click(within(settingsDialog).getByRole('button', { name: 'Save preferences' }));

    await waitFor(() => expect(harness.getState().interests).toContain('content-creator'));
  });
});
