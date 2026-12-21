import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { Providers } from '@/app/providers';
import { App } from '@/app/shell';
import { appDependencies, onboardingPort } from '@/test/fakes/app';
import {
  folderPicker,
  projectApi,
  projectRegistrySnapshot,
  workspaceAdapters,
} from '@/test/fakes/workspace';

afterEach(cleanup);

describe('first-run onboarding dialog', () => {
  it('floats over Welcome on fresh install without replacing Welcome, and persists Skip', async () => {
    const user = userEvent.setup();
    const save = vi.fn(async (update: { completed?: boolean; skipped?: boolean }) => ({
      completed: update.completed ?? false,
      skipped: update.skipped ?? false,
      updatedAt: '2026-12-21T00:00:00.000Z',
    }));
    const adapters = workspaceAdapters({
      project: projectApi({
        load: vi.fn(async () => projectRegistrySnapshot({ activeFolder: null, projects: [] })),
      }),
    });
    const onboarding = onboardingPort({
      load: vi.fn(async () => ({ completed: false, skipped: false, updatedAt: null })),
      save,
    });
    const dependencies = appDependencies({
      onboarding,
      project: {
        api: adapters.project,
        folderPicker: folderPicker(),
        lifecycle: adapters.lifecycle,
      },
      workspace: { adapters, revealLabel: 'Show in file manager' },
    });

    render(
      <Providers>
        <App dependencies={dependencies} />
      </Providers>,
    );

    expect(await screen.findByText('Welcome to StashBase')).not.toBeNull();
    // Welcome remains mounted underneath rather than being replaced.
    expect(screen.getByRole('heading', { name: 'StashBase', hidden: true })).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Skip' }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledWith({ skipped: true }, expect.any(AbortSignal));
    });
    await waitFor(() => {
      expect(screen.queryByText('Welcome to StashBase')).toBeNull();
    });
  });

  it('does not auto-open for existing users with projects, and reopens from Settings -> General', async () => {
    const user = userEvent.setup();
    const adapters = workspaceAdapters({
      project: projectApi({
        load: vi.fn(async () =>
          projectRegistrySnapshot({
            activeFolder: null,
            projects: [{ path: '/projects/Existing', openedAt: '2026-12-20T00:00:00.000Z' }],
          }),
        ),
      }),
    });
    const onboarding = onboardingPort({
      load: vi.fn(async () => ({ completed: false, skipped: false, updatedAt: null })),
    });
    const dependencies = appDependencies({
      onboarding,
      project: {
        api: adapters.project,
        folderPicker: folderPicker(),
        lifecycle: adapters.lifecycle,
      },
      workspace: { adapters, revealLabel: 'Show in file manager' },
    });

    render(
      <Providers>
        <App dependencies={dependencies} />
      </Providers>,
    );

    expect(await screen.findByRole('button', { name: 'Create a project' })).not.toBeNull();
    expect(screen.queryByText('Welcome to StashBase')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(await screen.findByRole('button', { name: 'General' }));
    await user.click(await screen.findByRole('button', { name: 'Open setup guide' }));

    expect(await screen.findByText('Welcome to StashBase')).not.toBeNull();
  });
});
