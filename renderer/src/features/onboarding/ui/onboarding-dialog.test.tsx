import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type {
  OnboardingFolderPickerPort,
  OnboardingProjectCreatorPort,
} from '@/features/onboarding/application/ports';
import type {
  OnboardingFocusOption,
  OnboardingStepEvent,
  OnboardingTemplate,
} from '@/features/onboarding/domain/types';

import { OnboardingDialog } from './onboarding-dialog';

const FOCUS_OPTIONS: readonly OnboardingFocusOption[] = [
  { id: 'building-in-public', label: 'Building in public', icon: 'megaphone' },
  { id: 'personal-brand', label: 'Personal brand', icon: 'sparkles' },
  { id: 'client-work', label: 'Client work', icon: 'briefcase' },
  { id: 'reports-proposals', label: 'Reports & proposals', icon: 'file-text' },
  { id: 'future-focus', label: 'Future focus', icon: 'unknown-future-icon' },
];

const TEMPLATES: readonly OnboardingTemplate[] = [
  {
    id: 'linkedin-ghostwriter',
    name: 'LinkedIn Ghostwriter',
    category: 'writing',
    description: 'Turn work notes and rough ideas into LinkedIn posts in your own voice.',
    about: null,
    dir: 'linkedin-ghostwriter',
    onboarding: {
      primary: ['building-in-public', 'personal-brand'],
      keywords: ['linkedin', 'ghostwriter'],
    },
    screenshot: null,
  },
  {
    id: 'client-coordinator',
    name: 'Client Coordinator',
    category: 'clients',
    description: 'Track client decisions, open actions, meeting briefs, and weekly updates.',
    about: null,
    dir: 'client-coordinator',
    onboarding: {
      primary: ['client-work'],
      secondary: ['reports-proposals'],
    },
    screenshot: null,
  },
  {
    id: 'report-drafter',
    name: 'Report Drafter',
    category: 'documents',
    description: 'Draft and verify consistent reports from your templates and raw project files.',
    about: null,
    dir: 'report-drafter',
    onboarding: {
      primary: ['reports-proposals'],
      secondary: ['client-work'],
    },
    screenshot: null,
  },
];

function createPorts(overrides: Partial<OnboardingProjectCreatorPort> = {}) {
  const creator: OnboardingProjectCreatorPort = {
    location: vi.fn(async () => '/projects'),
    folderNameIssue: (name) => (name.includes('/') ? 'Name cannot contain slashes.' : null),
    create: vi.fn(async (name, location) => `${location}/${name}`),
    ...overrides,
  };
  const folderPicker: OnboardingFolderPickerPort = {
    chooseFolder: vi.fn(async () => ({ status: 'selected' as const, folderPath: '/custom-dir' })),
  };
  return { creator, folderPicker };
}

afterEach(cleanup);

describe('OnboardingDialog', () => {
  it('shows Create a new project before Open an existing folder on Step 1 and delegates open', async () => {
    const user = userEvent.setup();
    const { creator, folderPicker } = createPorts();
    const onOpenExistingFolder = vi.fn();
    const onDismiss = vi.fn();

    render(
      <OnboardingDialog
        availableTemplates={TEMPLATES}
        creator={creator}
        focusOptions={FOCUS_OPTIONS}
        folderPicker={folderPicker}
        onComplete={vi.fn()}
        onDismiss={onDismiss}
        onEnterFolder={vi.fn(async () => undefined)}
        onOpenExistingFolder={onOpenExistingFolder}
        open
        openFailure={null}
        openingExisting={false}
      />,
    );

    const createButton = screen.getByRole('button', { name: /Create a new project/i });
    const openButton = screen.getByRole('button', { name: /Open an existing folder/i });
    expect(
      Boolean(createButton.compareDocumentPosition(openButton) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    await user.click(openButton);
    expect(onOpenExistingFolder).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Skip' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('walks through focus selection -> recommended templates -> create & open with seed', async () => {
    const user = userEvent.setup();
    const { creator, folderPicker } = createPorts();
    const onComplete = vi.fn();
    const onEnterFolder = vi.fn(async () => undefined);
    const onProjectCreated = vi.fn();
    const stepEvents: OnboardingStepEvent[] = [];

    render(
      <OnboardingDialog
        availableTemplates={TEMPLATES}
        creator={creator}
        focusOptions={FOCUS_OPTIONS}
        folderPicker={folderPicker}
        onComplete={onComplete}
        onDismiss={vi.fn()}
        onEnterFolder={onEnterFolder}
        onOpenExistingFolder={vi.fn()}
        onProjectCreated={onProjectCreated}
        onStepEvent={(event) => stepEvents.push(event)}
        open
        openFailure={null}
        openingExisting={false}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Create a new project/i }));
    await user.click(screen.getByRole('button', { name: 'Building in public' }));
    await user.type(screen.getByPlaceholderText(/fantasy novel/i), 'Q3 launch');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    const locationInput = screen.getByPlaceholderText(/location/i) as HTMLInputElement;
    await waitFor(() => {
      expect(locationInput.value).toBe('/projects');
    });
    const linkedinCheckbox = screen.getByRole('checkbox', {
      name: /LinkedIn Ghostwriter/i,
    }) as HTMLInputElement;
    expect(linkedinCheckbox.checked).toBe(true);

    const nameInput = screen.getByPlaceholderText('My project');
    await user.clear(nameInput);
    await user.type(nameInput, 'Launch Hub');
    await user.click(screen.getByRole('button', { name: 'Create & open' }));

    await waitFor(() => {
      expect(onEnterFolder).toHaveBeenCalledWith('/projects/Launch Hub', expect.any(AbortSignal));
    });
    expect(creator.create).toHaveBeenCalledWith(
      'Launch Hub',
      '/projects',
      expect.any(AbortSignal),
      ['linkedin-ghostwriter'],
      { focusAreas: ['Building in public'], note: 'Q3 launch' },
    );
    expect(onProjectCreated).toHaveBeenCalledWith('/projects/Launch Hub', ['linkedin-ghostwriter']);
    expect(onComplete).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(stepEvents.map(({ step, action }) => `${step}:${action}`)).toEqual([
        'start:shown',
        'start:create_new',
        'focus:shown',
        'focus:continue',
        'setup:shown',
        'setup:submit',
        'setup:completed',
      ]);
    });
    expect(stepEvents[3]).toMatchObject({
      step: 'focus',
      action: 'continue',
      focusCount: 1,
      hasNote: true,
    });
    expect(stepEvents[5]).toMatchObject({ step: 'setup', action: 'submit', templateCount: 1 });
    expect(stepEvents[6]).toMatchObject({ step: 'setup', action: 'completed', templateCount: 1 });
  });

  it('supports skipping focus to create a clean empty project without seed', async () => {
    const user = userEvent.setup();
    const { creator, folderPicker } = createPorts();
    const onEnterFolder = vi.fn(async () => undefined);
    const stepEvents: OnboardingStepEvent[] = [];

    render(
      <OnboardingDialog
        availableTemplates={TEMPLATES}
        creator={creator}
        focusOptions={FOCUS_OPTIONS}
        folderPicker={folderPicker}
        onComplete={vi.fn()}
        onDismiss={vi.fn()}
        onEnterFolder={onEnterFolder}
        onOpenExistingFolder={vi.fn()}
        onStepEvent={(event) => stepEvents.push(event)}
        open
        openFailure={null}
        openingExisting={false}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Create a new project/i }));
    await user.click(screen.getByRole('button', { name: 'Skip' }));

    const locationInput = screen.getByPlaceholderText(/location/i) as HTMLInputElement;
    await waitFor(() => {
      expect(locationInput.value).toBe('/projects');
    });
    const linkedinCheckbox = screen.getByRole('checkbox', {
      name: /LinkedIn Ghostwriter/i,
    }) as HTMLInputElement;
    expect(linkedinCheckbox.checked).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Create & open' }));
    await waitFor(() => {
      expect(onEnterFolder).toHaveBeenCalledWith('/projects/My Project', expect.any(AbortSignal));
    });
    expect(creator.create).toHaveBeenCalledWith(
      'My Project',
      '/projects',
      expect.any(AbortSignal),
      undefined,
      undefined,
    );
    await waitFor(() => {
      expect(stepEvents.map(({ step, action }) => `${step}:${action}`)).toEqual([
        'start:shown',
        'start:create_new',
        'focus:shown',
        'focus:skipped',
        'setup:shown',
        'setup:submit',
        'setup:completed',
      ]);
    });
  });

  it('emits zero events when closed and tracks back, dismiss, and setup failure reasons', async () => {
    const user = userEvent.setup();
    const { creator, folderPicker } = createPorts({
      location: vi.fn(async () => '/projects'),
      create: vi.fn(async () => {
        throw {
          message: 'A folder already exists there.',
          outcome: 'conflict',
          destination: { path: '/projects/My Project', directory: true },
        };
      }),
    });
    const onEnterFolder = vi.fn(async () => undefined);
    const stepEvents: OnboardingStepEvent[] = [];

    const closed = render(
      <OnboardingDialog
        availableTemplates={TEMPLATES}
        creator={creator}
        focusOptions={FOCUS_OPTIONS}
        folderPicker={folderPicker}
        onComplete={vi.fn()}
        onDismiss={vi.fn()}
        onEnterFolder={onEnterFolder}
        onOpenExistingFolder={vi.fn()}
        onStepEvent={(event) => stepEvents.push(event)}
        open={false}
        openFailure={null}
        openingExisting={false}
      />,
    );
    expect(stepEvents).toEqual([]);
    closed.unmount();

    render(
      <OnboardingDialog
        availableTemplates={TEMPLATES}
        creator={creator}
        focusOptions={FOCUS_OPTIONS}
        folderPicker={folderPicker}
        onComplete={vi.fn()}
        onDismiss={vi.fn()}
        onEnterFolder={onEnterFolder}
        onOpenExistingFolder={vi.fn()}
        onStepEvent={(event) => stepEvents.push(event)}
        open
        openFailure={null}
        openingExisting={false}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Create a new project/i }));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('button', { name: /Create a new project/i }));
    await user.click(screen.getByRole('button', { name: 'Skip' }));

    const locationInput = screen.getByPlaceholderText(/location/i) as HTMLInputElement;
    await waitFor(() => expect(locationInput.value).toBe('/projects'));

    await user.click(screen.getByRole('button', { name: 'Create & open' }));
    expect(await screen.findByText('A folder already exists there.')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Open existing folder' }));
    await waitFor(() =>
      expect(onEnterFolder).toHaveBeenCalledWith('/projects/My Project', expect.any(AbortSignal)),
    );

    await waitFor(() => {
      expect(
        stepEvents.map(({ step, action, reason }) =>
          reason ? `${step}:${action}:${reason}` : `${step}:${action}`,
        ),
      ).toEqual([
        'start:shown',
        'start:create_new',
        'focus:shown',
        'focus:back',
        'start:shown',
        'start:create_new',
        'focus:shown',
        'focus:skipped',
        'setup:shown',
        'setup:submit',
        'setup:failed:conflict',
        'setup:open_existing',
        'setup:completed',
      ]);
    });
  });

  it('tracks Escape dismissal with the active step and reports enter_failed instead of completed', async () => {
    const user = userEvent.setup();
    const { creator, folderPicker } = createPorts();
    const onEnterFolder = vi.fn(async () => {
      throw new Error('window handoff failed');
    });
    const onDismiss = vi.fn();
    const stepEvents: OnboardingStepEvent[] = [];

    const first = render(
      <OnboardingDialog
        availableTemplates={TEMPLATES}
        creator={creator}
        focusOptions={FOCUS_OPTIONS}
        folderPicker={folderPicker}
        onComplete={vi.fn()}
        onDismiss={onDismiss}
        onEnterFolder={onEnterFolder}
        onOpenExistingFolder={vi.fn()}
        onStepEvent={(event) => stepEvents.push(event)}
        open
        openFailure={null}
        openingExisting={false}
      />,
    );
    await user.click(screen.getByRole('button', { name: /Create a new project/i }));
    await user.keyboard('{Escape}');
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(stepEvents.map(({ step, action }) => `${step}:${action}`)).toEqual([
      'start:shown',
      'start:create_new',
      'focus:shown',
      'focus:dismissed',
    ]);
    first.unmount();

    const failEvents: OnboardingStepEvent[] = [];
    render(
      <OnboardingDialog
        availableTemplates={TEMPLATES}
        creator={creator}
        focusOptions={FOCUS_OPTIONS}
        folderPicker={folderPicker}
        onComplete={vi.fn()}
        onDismiss={vi.fn()}
        onEnterFolder={onEnterFolder}
        onOpenExistingFolder={vi.fn()}
        onStepEvent={(event) => failEvents.push(event)}
        open
        openFailure={null}
        openingExisting={false}
      />,
    );
    await user.click(screen.getByRole('button', { name: /Create a new project/i }));
    await user.click(screen.getByRole('button', { name: 'Skip' }));
    const locationInput = screen.getByPlaceholderText(/location/i) as HTMLInputElement;
    await waitFor(() => expect(locationInput.value).toBe('/projects'));
    await user.click(screen.getByRole('button', { name: 'Create & open' }));

    await waitFor(() => {
      expect(
        failEvents.map(({ step, action, reason }) =>
          reason ? `${step}:${action}:${reason}` : `${step}:${action}`,
        ),
      ).toEqual([
        'start:shown',
        'start:create_new',
        'focus:shown',
        'focus:skipped',
        'setup:shown',
        'setup:submit',
        'setup:failed:enter_failed',
      ]);
    });
  });
});
