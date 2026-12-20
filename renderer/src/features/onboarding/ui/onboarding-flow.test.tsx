import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { OnboardingPort } from '@/features/onboarding/application/ports';
import { OnboardingWorkspaceError } from '@/features/onboarding/application/ports';
import type { OnboardingPreferences } from '@/features/onboarding/domain/types';
import { OnboardingFlow } from '@/features/onboarding/ui/onboarding-flow';
import { TEST_GALLERY_TEMPLATES } from '@/test/fakes/onboarding';
import { folderPicker } from '@/test/fakes/workspace';
import { withQueryClient } from '@/test/query';

afterEach(cleanup);

function createMemoryPort(
  initial: Partial<OnboardingPreferences> = {},
  overrides: Partial<OnboardingPort> = {},
): { port: OnboardingPort; getSaved: () => OnboardingPreferences } {
  let state: OnboardingPreferences = {
    completed: false,
    skipped: false,
    step: 'welcome',
    interests: [],
    otherInterest: '',
    goals: [],
    selectedTemplateIds: [],
    workspaceName: 'My Workspace',
    updatedAt: null,
    ...initial,
  };
  const port: OnboardingPort = {
    load: vi.fn(async () => state),
    save: vi.fn(async (update) => {
      state = {
        ...state,
        ...update,
        updatedAt: '2026-12-09T00:00:00.000Z',
      };
      return state;
    }),
    location: vi.fn(async () => '/home/person/Documents/StashBase'),
    folderNameIssue: (name) => (name.includes('/') ? 'name cannot contain slashes' : null),
    createWorkspace: vi.fn<OnboardingPort['createWorkspace']>(async (input) => {
      const copiedTemplates = input.templates.map((template) => ({
        id: template.id,
        name: template.name,
        relativePath: template.dir ?? template.id,
      }));
      return {
        path: `${input.location}/${input.workspaceName}`,
        workspaceName: input.workspaceName,
        copiedTemplates,
        rootFiles: [
          '.shortcuts.json',
          'AGENTS.md',
          'CLAUDE.md',
          'README.md',
          'context',
          'workflows',
          ...copiedTemplates.map((template) => template.relativePath),
        ],
      };
    }),
    ...overrides,
  };
  return { port, getSaved: () => state };
}

describe('OnboardingFlow', () => {
  it('guides a user from Welcome through interests, goals, template selection, workspace setup, and completion', async () => {
    const user = userEvent.setup();
    const { port, getSaved } = createMemoryPort();
    const enterWorkspace = vi.fn(async () => undefined);

    withQueryClient(
      <OnboardingFlow
        availableTemplates={TEST_GALLERY_TEMPLATES}
        folderPicker={folderPicker()}
        initialPreferences={null}
        onEnterWorkspace={enterWorkspace}
        port={port}
      />,
    );

    expect(
      await screen.findByRole('heading', { name: "Let's set up your workspace" }),
    ).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Get started' }));

    expect(screen.getByText('Step 1 of 4')).not.toBeNull();
    expect(
      screen.getByRole('heading', { name: "What best describes what you're working on?" }),
    ).not.toBeNull();

    await user.click(screen.getByRole('button', { name: /Building in Public/u }));
    await user.click(screen.getByRole('button', { name: /Other/u }));
    const otherInput = screen.getByRole('textbox', { name: /Describe your workflow/u });
    await user.type(otherInput, 'weekly client deliverables');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    expect(screen.getByText('Step 2 of 4')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: /Write LinkedIn posts/u }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    expect(screen.getByText('Step 3 of 4')).not.toBeNull();
    expect(
      screen.getByRole('heading', { name: 'Here are some templates to get you started' }),
    ).not.toBeNull();
    expect(screen.getByText('LinkedIn Ghostwriter')).not.toBeNull();
    expect(screen.getByText('Client Coordinator')).not.toBeNull();
    expect(screen.getByText('Report Drafter')).not.toBeNull();
    expect(screen.getByText('Research Analyst')).not.toBeNull();
    expect(screen.getAllByText('Recommended')).toHaveLength(3);

    await user.click(screen.getByRole('button', { name: 'Continue (3 selected)' }));

    expect(screen.getByText('Step 4 of 4')).not.toBeNull();
    expect(screen.getByRole('heading', { name: 'Your workspace is almost ready!' })).not.toBeNull();
    expect(screen.getByRole('heading', { name: "What you'll get" })).not.toBeNull();
    expect(screen.getByText(/├── README\.md/u)).not.toBeNull();
    expect(screen.getByText(/├── context\/me\.md/u)).not.toBeNull();
    expect(screen.getByText(/├── linkedin-posts\//u)).not.toBeNull();
    const nameInput = screen.getByRole<HTMLInputElement>('textbox', { name: 'Workspace name' });
    expect(nameInput.value).toBe('My Workspace');
    await user.clear(nameInput);
    await user.type(nameInput, 'Launch HQ');

    await user.click(screen.getByRole('button', { name: 'Create My Workspace' }));

    expect(await screen.findByRole('heading', { name: "You're all set!" })).not.toBeNull();
    expect(port.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceName: 'Launch HQ',
        seed: {
          interests: ['building-in-public', 'other'],
          goals: ['write-linkedin-posts'],
          otherInterest: 'weekly client deliverables',
        },
      }),
      expect.any(AbortSignal),
    );
    expect(screen.getByText('Launch HQ')).not.toBeNull();
    expect(screen.getByText('LinkedIn Ghostwriter')).not.toBeNull();
    expect(screen.getByText('linkedin-posts/')).not.toBeNull();
    expect(screen.getByText('Client Coordinator')).not.toBeNull();
    expect(screen.getByText('client-ops/')).not.toBeNull();
    expect(screen.getByText('Research Analyst')).not.toBeNull();
    expect(screen.getByText('research/')).not.toBeNull();
    expect(screen.getByText('README.md')).not.toBeNull();
    expect(getSaved().completed).toBe(true);
    expect(getSaved().skipped).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Open Workspace' }));
    expect(enterWorkspace).toHaveBeenCalledWith(
      '/home/person/Documents/StashBase/Launch HQ',
      expect.any(AbortSignal),
    );
  });

  it('shows all 4 modules with nothing preselected when empty, lets users toggle or Select all, and updates after going back', async () => {
    const user = userEvent.setup();
    const { port } = createMemoryPort();

    withQueryClient(
      <OnboardingFlow
        availableTemplates={TEST_GALLERY_TEMPLATES}
        folderPicker={folderPicker()}
        initialPreferences={null}
        onEnterWorkspace={vi.fn(async () => undefined)}
        port={port}
      />,
    );

    // Nothing selected on interests/goals -> preselects nothing, still renders all 4 modules.
    await user.click(screen.getByRole('button', { name: 'Get started' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(screen.getByRole('button', { name: 'Skip step' }));

    expect(screen.getByText('LinkedIn Ghostwriter')).not.toBeNull();
    expect(screen.getByText('Client Coordinator')).not.toBeNull();
    expect(screen.getByText('Report Drafter')).not.toBeNull();
    expect(screen.getByText('Research Analyst')).not.toBeNull();
    expect(screen.queryByText('Recommended')).toBeNull();
    expect(screen.getByText('0 of 4 selected')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Continue without templates' })).not.toBeNull();

    // User can toggle individual modules and use Select all / Deselect all.
    const [firstSelect] = screen.getAllByRole('button', { name: 'Select' });
    if (!firstSelect) throw new Error('Expected at least one Select toggle');
    await user.click(firstSelect);
    expect(screen.getByRole('button', { name: 'Continue (1 selected)' })).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Select all' }));
    expect(screen.getByRole('button', { name: 'Continue (4 selected)' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Select all' }).hasAttribute('disabled')).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Deselect all' }));
    expect(screen.getByRole('button', { name: 'Continue without templates' })).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Continue without templates' }));
    expect(screen.getByText('None')).not.toBeNull();
    expect(
      screen.getByText(/Your workspace will start from the standard StashBase starter/u),
    ).not.toBeNull();
    expect(screen.getByText(/└── workflows\/setup\.md/u)).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('button', { name: /Freelancer \/ Agency/u }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getAllByText('Recommended')).toHaveLength(2);

    await user.click(screen.getByRole('button', { name: 'Select all' }));
    expect(screen.getByRole('button', { name: 'Continue (4 selected)' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Select all' }).hasAttribute('disabled')).toBe(true);
  });

  it('surfaces duplicate-name errors on workspace creation and lets the user rename and retry', async () => {
    const user = userEvent.setup();
    const createWorkspace = vi
      .fn<OnboardingPort['createWorkspace']>()
      .mockRejectedValueOnce(
        new OnboardingWorkspaceError(
          'A folder with that workspace name already exists in this location. Choose a different name or another location.',
          'conflict',
        ),
      )
      .mockResolvedValueOnce({
        path: '/home/person/Documents/StashBase/My Workspace 2',
        workspaceName: 'My Workspace 2',
        copiedTemplates: [],
        rootFiles: [
          '.shortcuts.json',
          'AGENTS.md',
          'CLAUDE.md',
          'README.md',
          'context',
          'workflows',
        ],
      });

    const { port } = createMemoryPort(
      { step: 'workspace', workspaceName: 'My Workspace' },
      { createWorkspace },
    );

    withQueryClient(
      <OnboardingFlow
        availableTemplates={TEST_GALLERY_TEMPLATES}
        folderPicker={folderPicker()}
        initialPreferences={{
          completed: false,
          skipped: false,
          step: 'workspace',
          interests: [],
          otherInterest: '',
          goals: [],
          selectedTemplateIds: [],
          workspaceName: 'My Workspace',
          updatedAt: null,
        }}
        onEnterWorkspace={vi.fn(async () => undefined)}
        port={port}
      />,
    );

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Create My Workspace' }).hasAttribute('disabled'),
      ).toBe(false),
    );
    await user.click(screen.getByRole('button', { name: 'Create My Workspace' }));

    expect((await screen.findByRole('alert')).textContent).toContain('already exists');

    const nameInput = screen.getByRole<HTMLInputElement>('textbox', { name: 'Workspace name' });
    await user.clear(nameInput);
    await user.type(nameInput, 'My Workspace 2');
    await user.click(screen.getByRole('button', { name: 'Create My Workspace' }));

    expect(await screen.findByRole('heading', { name: "You're all set!" })).not.toBeNull();
    expect(screen.getByText('My Workspace 2')).not.toBeNull();
  });

  it('filters stale saved selection ids so chip, Continue button, and workspace request use only valid modules', async () => {
    const user = userEvent.setup();
    const { port, getSaved } = createMemoryPort({
      step: 'recommendations',
      interests: ['building-in-public'],
      selectedTemplateIds: ['linkedin-posts', 'software-architect', 'seo-article-writer'],
    });

    withQueryClient(
      <OnboardingFlow
        availableTemplates={TEST_GALLERY_TEMPLATES}
        folderPicker={folderPicker()}
        initialPreferences={{
          completed: false,
          skipped: false,
          step: 'recommendations',
          interests: ['building-in-public'],
          otherInterest: '',
          goals: [],
          selectedTemplateIds: ['linkedin-posts', 'software-architect', 'seo-article-writer'],
          workspaceName: 'My Workspace',
          updatedAt: null,
        }}
        onEnterWorkspace={vi.fn(async () => undefined)}
        port={port}
      />,
    );

    expect(await screen.findByText('1 of 4 selected')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Continue (1 selected)' }));

    expect(screen.getByText('1 selected')).not.toBeNull();
    expect(screen.getByText(/└── linkedin-posts\//u)).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Create My Workspace' }));

    expect(await screen.findByRole('heading', { name: "You're all set!" })).not.toBeNull();
    expect(port.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        templates: [expect.objectContaining({ id: 'linkedin-posts' })],
      }),
      expect.any(AbortSignal),
    );
    expect(getSaved().selectedTemplateIds).toEqual(['linkedin-posts']);
  });
});
