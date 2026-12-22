import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { Providers } from '@/app/providers';
import { App } from '@/app/shell';
import type { TelemetryEvent } from '@/protocols/http/telemetry';
import { appDependencies, onboardingPort } from '@/test/fakes/app';
import {
  folderPicker,
  projectApi,
  projectRegistrySnapshot,
  workspaceAdapters,
} from '@/test/fakes/workspace';

type OnboardingStepTelemetry = Extract<TelemetryEvent, { event: 'onboarding_step' }>;

function onboardingEvents(recordUsage: ReturnType<typeof vi.fn>): OnboardingStepTelemetry[] {
  return recordUsage.mock.calls
    .map(([event]) => event as TelemetryEvent)
    .filter((event): event is OnboardingStepTelemetry => event.event === 'onboarding_step');
}

afterEach(cleanup);

describe('first-run onboarding dialog', () => {
  it('floats over Welcome on fresh install without replacing Welcome, persists Skip, and records step telemetry', async () => {
    const user = userEvent.setup();
    const recordUsage = vi.fn();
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
      recordUsage,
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

    const events = onboardingEvents(recordUsage);
    expect(events.map(({ entry, step, action }) => `${entry}:${step}:${action}`)).toEqual([
      'auto:start:shown',
      'auto:start:skipped',
    ]);
    expect(events[0]?.onboarding_id).toBeTruthy();
    expect(events[1]?.onboarding_id).toBe(events[0]?.onboarding_id);
  });

  it('does not auto-open for existing users with projects, and reopens from Settings -> General with settings entry', async () => {
    const user = userEvent.setup();
    const recordUsage = vi.fn();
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
      recordUsage,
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
    expect(onboardingEvents(recordUsage)).toEqual([]);

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(await screen.findByRole('button', { name: 'General' }));
    await user.click(await screen.findByRole('button', { name: 'Open setup guide' }));

    expect(await screen.findByText('Welcome to StashBase')).not.toBeNull();
    expect(
      onboardingEvents(recordUsage).map(({ entry, step, action }) => `${entry}:${step}:${action}`),
    ).toEqual(['settings:start:shown']);
  });

  it('tracks open-existing picker cancellation and completion under one onboarding_id without duplicate completed events', async () => {
    const user = userEvent.setup();
    const recordUsage = vi.fn();
    let snapshot = projectRegistrySnapshot({ activeFolder: null, projects: [] });
    let receive: ((path: string, signal: AbortSignal) => Promise<string | null>) | undefined;
    const chooseFolder = vi
      .fn<() => Promise<{ status: 'cancelled' } | { status: 'selected'; folderPath: string }>>()
      .mockResolvedValueOnce({ status: 'cancelled' })
      .mockResolvedValueOnce({ status: 'selected', folderPath: '/projects/Existing' });
    const adapters = workspaceAdapters({
      project: projectApi({
        load: vi.fn(async () => snapshot),
        openFolder: vi.fn(async (folderPath) => {
          snapshot = projectRegistrySnapshot({
            activeFolder: { path: folderPath, name: 'Existing' },
            projects: [{ path: folderPath, openedAt: '2026-12-21T00:00:00.000Z' }],
          });
          return snapshot;
        }),
      }),
    });
    adapters.lifecycle.onEnterFolder = (callback) => {
      receive = callback;
      return () => {
        if (receive === callback) receive = undefined;
      };
    };
    adapters.lifecycle.enterFolder = vi.fn(async (folderPath, signal) => {
      if (!receive) throw new Error('No receiver');
      const failure = await receive(folderPath, signal);
      if (failure) throw new Error(failure);
    });
    const onboarding = onboardingPort({
      load: vi.fn(async () => ({ completed: false, skipped: false, updatedAt: null })),
    });
    const dependencies = appDependencies({
      onboarding,
      recordUsage,
      project: {
        api: adapters.project,
        folderPicker: folderPicker({ chooseFolder }),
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
    await user.click(screen.getByRole('button', { name: /Open an existing folder/i }));
    await waitFor(() => {
      expect(
        onboardingEvents(recordUsage).map(({ step, action, reason }) =>
          reason ? `${step}:${action}:${reason}` : `${step}:${action}`,
        ),
      ).toEqual(['start:shown', 'start:open_existing', 'start:cancelled:folder_picker_cancelled']);
    });

    await user.click(screen.getByRole('button', { name: /Open an existing folder/i }));
    await waitFor(() => {
      expect(screen.queryByText('Welcome to StashBase')).toBeNull();
    });

    const events = onboardingEvents(recordUsage);
    expect(
      events.map(({ entry, step, action, reason }) =>
        reason ? `${entry}:${step}:${action}:${reason}` : `${entry}:${step}:${action}`,
      ),
    ).toEqual([
      'auto:start:shown',
      'auto:start:open_existing',
      'auto:start:cancelled:folder_picker_cancelled',
      'auto:start:open_existing',
      'auto:start:completed',
    ]);
    expect(new Set(events.map((event) => event.onboarding_id)).size).toBe(1);
  });

  it('tracks every step through create-new completion with one onboarding_id and no duplicate completed event', async () => {
    const user = userEvent.setup();
    const recordUsage = vi.fn();
    let snapshot = projectRegistrySnapshot({ activeFolder: null, projects: [] });
    let receive: ((path: string, signal: AbortSignal) => Promise<string | null>) | undefined;
    const adapters = workspaceAdapters({
      project: projectApi({
        load: vi.fn(async () => snapshot),
        openFolder: vi.fn(async (folderPath) => {
          snapshot = projectRegistrySnapshot({
            activeFolder: { path: folderPath, name: 'My Project' },
            projects: [{ path: folderPath, openedAt: '2026-12-21T00:00:00.000Z' }],
          });
          return snapshot;
        }),
      }),
    });
    adapters.lifecycle.onEnterFolder = (callback) => {
      receive = callback;
      return () => {
        if (receive === callback) receive = undefined;
      };
    };
    adapters.lifecycle.enterFolder = vi.fn(async (folderPath, signal) => {
      if (!receive) throw new Error('No receiver');
      const failure = await receive(folderPath, signal);
      if (failure) throw new Error(failure);
    });
    const onboarding = onboardingPort({
      load: vi.fn(async () => ({ completed: false, skipped: false, updatedAt: null })),
    });
    const dependencies = appDependencies({
      onboarding,
      recordUsage,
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
    await user.click(screen.getByRole('button', { name: /Create a new project/i }));
    await user.click(screen.getByRole('button', { name: 'LinkedIn & content' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    const locationInput = screen.getByPlaceholderText(/location/i) as HTMLInputElement;
    await waitFor(() => expect(locationInput.value).toBeTruthy());
    await user.click(screen.getByRole('button', { name: 'Create & open' }));

    await waitFor(() => {
      expect(
        onboardingEvents(recordUsage).map(
          ({ entry, step, action }) => `${entry}:${step}:${action}`,
        ),
      ).toEqual([
        'auto:start:shown',
        'auto:start:create_new',
        'auto:focus:shown',
        'auto:focus:continue',
        'auto:setup:shown',
        'auto:setup:submit',
        'auto:setup:completed',
      ]);
    });
    const events = onboardingEvents(recordUsage);
    expect(new Set(events.map((event) => event.onboarding_id)).size).toBe(1);
    expect(events[3]).toMatchObject({ focus_count: 1, has_note: false });
  });
});
