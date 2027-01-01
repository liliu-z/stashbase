/**
 * J13 at the renderer composition boundary: browsing pluggable modules from
 * Welcome and from inside an open project (both offering "Add to existing
 * project" and "Use in new project"), and creating a clean project with only
 * Project name and Location.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { Providers } from '@/app/providers';
import { App } from '@/app/shell';
import type { TemplateEntry } from '@/features/templates/public';
import { ProjectImportError } from '@/features/workspace/test-support';
import { appDependencies, templatesPort } from '@/test/fakes/app';
import {
  createProjectApi,
  filesApi,
  listing,
  projectApi,
  projectLifecycle,
  projectRegistrySnapshot,
  RESEARCH_FOLDER,
  workspaceAdapters,
} from '@/test/fakes/workspace';

afterEach(cleanup);

const LINKEDIN: TemplateEntry = {
  about: 'Why I made this.\n\nWhat is in it, and who it is for.',
  author: null,
  authorUrl: null,
  category: 'writing',
  description: 'Draft LinkedIn posts in your voice.',
  dir: 'linkedin-posts',
  id: 'linkedin-posts',
  name: 'LinkedIn Posts',
  screenshot: null,
  sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/linkedin-posts',
};

const RESEARCH: TemplateEntry = {
  about: 'Track papers and compare findings.',
  author: 'Alex Chen',
  authorUrl: 'https://github.com/alexchen',
  category: 'research',
  description: 'Build a paper wiki in your project.',
  dir: 'paper-wiki',
  id: 'paper-wiki',
  name: 'Paper Wiki',
  screenshot: null,
  sourceUrl: null,
};

const BUILD_YOUR_OWN: TemplateEntry = {
  about: '1. Click "Build a template" and share your goal and workflow.',
  author: 'Komal Sharma',
  authorUrl: 'https://github.com/komalsharma220206',
  category: 'custom',
  description: 'Design and build your own custom template for any workflow.',
  dir: 'build-your-own-template',
  id: 'build-your-own-template',
  name: 'Build Your Own Template',
  screenshot: null,
  sourceUrl: null,
};

function harness({
  existingFolders = [],
  folderOpen,
  modules = [LINKEDIN, RESEARCH],
  recentProjects,
}: {
  existingFolders?: readonly string[];
  folderOpen: boolean;
  modules?: readonly TemplateEntry[];
  recentProjects?: ReturnType<typeof projectRegistrySnapshot>['projects'];
}) {
  const create = vi.fn(async (folderName: string, location: string) => `${location}/${folderName}`);
  const addModule = vi.fn(async (_folderPath: string, moduleId: string) => ({
    dir: modules.find((mod) => mod.id === moduleId)?.dir ?? moduleId,
    moduleId,
    updatedFiles: ['AGENTS.md'],
  }));
  const snapshot = projectRegistrySnapshot();
  const lifecycle = projectLifecycle();
  const recordUsage = vi.fn();
  const chooseFolder = vi.fn(async () => ({ status: 'cancelled' as const }));
  const inspectFolder = vi.fn(async () => ({ warning: null }));
  const dependencies = appDependencies({
    recordUsage,
    templates: templatesPort({
      loadIndex: vi.fn(async () => ({ modules })),
    }),
    workspace: {
      adapters: workspaceAdapters({
        createProject: createProjectApi({ addModule, create }),
        files: filesApi({
          load: vi.fn(async () => listing([], existingFolders)),
        }),
        lifecycle,
        project: projectApi({
          inspectFolder,
          load: vi.fn(async () => ({
            ...snapshot,
            activeFolder: folderOpen ? snapshot.activeFolder : null,
            ...(recentProjects !== undefined ? { projects: recentProjects } : {}),
          })),
        }),
      }),
      revealLabel: 'Show in file manager',
    },
  });
  dependencies.project.api = dependencies.workspace.adapters.project;
  dependencies.project.folderPicker = {
    ...dependencies.project.folderPicker,
    chooseFolder,
  };
  const openExternal = vi.fn(async () => true);
  dependencies.documents.openExternal = openExternal;
  render(
    <Providers>
      <App dependencies={dependencies} />
    </Providers>,
  );
  return { addModule, chooseFolder, create, inspectFolder, lifecycle, openExternal, recordUsage };
}

describe('Templates shop and Create project', () => {
  it('bands modules onto the welcome screen and creates a new project from a selected template', async () => {
    const { create } = harness({ folderOpen: false });
    const user = userEvent.setup();

    await screen.findByRole('button', { name: /LinkedIn Posts/u });
    expect(screen.queryByRole('dialog', { name: 'Templates' })).toBeNull();
    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: /LinkedIn Posts/u }));
      expect(screen.getByRole('dialog', { name: 'LinkedIn Posts' })).not.toBeNull();
    });

    const page = screen.getByRole('dialog', { name: 'LinkedIn Posts' });
    expect(within(page).getByText('Draft LinkedIn posts in your voice.')).not.toBeNull();
    expect(within(page).getByText('Why I made this.')).not.toBeNull();
    expect(within(page).queryByText(/Contributed by/u)).toBeNull();

    expect(within(page).getByRole('button', { name: 'Add to existing…' })).not.toBeNull();
    await user.click(within(page).getByRole('button', { name: 'Use in new project' }));
    const dialog = await screen.findByRole('dialog', { name: 'New project' });
    expect(
      within(dialog).getByText('Create a new project folder with this template included.'),
    ).not.toBeNull();
    expect(
      within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Project name' }).value,
    ).toBe('LinkedIn Posts');
    await waitFor(() =>
      expect(
        within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Location' }).value,
      ).toBe('/home/person/Documents/StashBase'),
    );
    expect(within(dialog).queryByRole('checkbox')).toBeNull();

    await user.click(within(dialog).getByRole('button', { name: 'Create project' }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        'LinkedIn Posts',
        '/home/person/Documents/StashBase',
        expect.anything(),
        ['linkedin-posts'],
      ),
    );
  });

  it('copies a template into an existing registered project from Welcome and opens it', async () => {
    const { addModule, create, lifecycle } = harness({ folderOpen: false });
    const user = userEvent.setup();

    await screen.findByRole('button', { name: /LinkedIn Posts/u });
    fireEvent.click(screen.getByRole('button', { name: /LinkedIn Posts/u }));
    const page = await screen.findByRole('dialog', { name: 'LinkedIn Posts' });

    await user.click(within(page).getByRole('button', { name: 'Add to existing…' }));
    const menu = await screen.findByRole('menu', { name: 'Add to existing…' });
    await user.click(
      within(menu).getByRole('menuitem', { name: new RegExp(RESEARCH_FOLDER.name) }),
    );

    await waitFor(() =>
      expect(addModule).toHaveBeenCalledWith(
        RESEARCH_FOLDER.path,
        'linkedin-posts',
        expect.any(AbortSignal),
      ),
    );
    expect(create).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(lifecycle.enterFolder).toHaveBeenCalledWith(
        RESEARCH_FOLDER.path,
        expect.any(AbortSignal),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'LinkedIn Posts' })).toBeNull(),
    );
  });

  it('adds a template directly into the current project when browsing Templates inside a folder', async () => {
    const { addModule, create } = harness({
      existingFolders: ['paper-wiki'],
      folderOpen: true,
    });
    const user = userEvent.setup();

    fireEvent.click(await screen.findByRole('button', { name: 'Templates' }));
    const shelf = await screen.findByRole('dialog', { name: 'Templates' });
    expect(within(shelf).getByText('Modular folders with agent instructions.')).not.toBeNull();

    // Templates whose folder already exists in this project show an Added indicator.
    const paperCard = within(shelf).getByRole('button', { name: /Paper Wiki/u });
    expect(within(paperCard).getByText('Added')).not.toBeNull();

    await user.click(within(shelf).getByRole('button', { name: /LinkedIn Posts/u }));
    const page = await screen.findByRole('dialog', { name: 'LinkedIn Posts' });
    expect(within(page).getByRole('button', { name: 'Use in new project' })).not.toBeNull();
    expect(within(page).queryByRole('button', { name: /Add to existing/u })).toBeNull();

    await user.click(within(page).getByRole('button', { name: 'Add to current project' }));
    await waitFor(() =>
      expect(addModule).toHaveBeenCalledWith(
        RESEARCH_FOLDER.path,
        'linkedin-posts',
        expect.any(AbortSignal),
      ),
    );
    expect(create).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'LinkedIn Posts' })).toBeNull(),
    );
  });

  it('keeps the Templates detail open and shows an error when adding to the current project fails', async () => {
    const { addModule } = harness({ folderOpen: true });
    addModule
      .mockRejectedValueOnce(
        new ProjectImportError(
          'A folder for this template already exists in this project.',
          'conflict',
        ),
      )
      .mockRejectedValueOnce(new Error('raw transport stack'));
    const user = userEvent.setup();

    fireEvent.click(await screen.findByRole('button', { name: 'Templates' }));
    await user.click(await screen.findByRole('button', { name: /LinkedIn Posts/u }));
    const page = await screen.findByRole('dialog', { name: 'LinkedIn Posts' });

    await user.click(within(page).getByRole('button', { name: 'Add to current project' }));
    expect(
      await within(page).findByText('A folder for this template already exists in this project.'),
    ).not.toBeNull();
    expect(screen.getByRole('dialog', { name: 'LinkedIn Posts' })).not.toBeNull();

    await user.click(within(page).getByRole('button', { name: 'Add to current project' }));
    expect(
      await within(page).findByText('This template could not be added to the project.'),
    ).not.toBeNull();
  });

  it('shows only Project name and Location in New project without a templates picker', async () => {
    const { create } = harness({ folderOpen: false });
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Create a project' }));
    const dialog = await screen.findByRole('dialog', { name: 'New project' });
    expect(
      within(dialog).getByText('Create a new project folder with starter agent instructions.'),
    ).not.toBeNull();
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(within(dialog).queryByText('Templates')).toBeNull();

    await user.type(within(dialog).getByRole('textbox', { name: 'Project name' }), 'Plain Notes');
    await waitFor(() =>
      expect(
        within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Location' }).value,
      ).toBe('/home/person/Documents/StashBase'),
    );

    await user.click(within(dialog).getByRole('button', { name: 'Create project' }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        'Plain Notes',
        '/home/person/Documents/StashBase',
        expect.anything(),
      ),
    );
  });

  it('shows community attribution quietly on the shelf card and links the profile inside the detail page', async () => {
    const { openExternal } = harness({ folderOpen: true });
    const user = userEvent.setup();

    fireEvent.click(await screen.findByRole('button', { name: 'Templates' }));
    const shelf = await screen.findByRole('dialog', { name: 'Templates' });
    const paperCard = within(shelf).getByRole('button', { name: /Paper Wiki/u });
    expect(within(paperCard).getByTitle('Contributed by Alex Chen').textContent).toBe(
      'by Alex Chen',
    );
    const linkedinCard = within(shelf).getByRole('button', { name: /LinkedIn Posts/u });
    expect(within(linkedinCard).queryByTitle(/^Contributed by /u)).toBeNull();

    await user.click(paperCard);
    expect(within(shelf).getByText(/Contributed by/u)).not.toBeNull();
    await user.click(within(shelf).getByRole('link', { name: 'Alex Chen' }));
    expect(openExternal).toHaveBeenCalledWith('https://github.com/alexchen');
  });

  it('records welcome Open, New, and Template clicks plus cancellations in telemetry', async () => {
    const { recordUsage } = harness({ folderOpen: false });
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Open a project' }));
    await waitFor(() =>
      expect(recordUsage).toHaveBeenCalledWith({
        event: 'project_entry_action',
        surface: 'welcome',
        action: 'open_folder',
        outcome: 'cancelled',
      }),
    );

    await user.click(screen.getByRole('button', { name: 'Create a project' }));
    const createDialog = await screen.findByRole('dialog', { name: 'New project' });
    await user.click(within(createDialog).getByRole('button', { name: 'Cancel' }));

    fireEvent.click(screen.getByRole('button', { name: /Paper Wiki/u }));
    const detail = await screen.findByRole('dialog', { name: 'Paper Wiki' });
    await user.click(within(detail).getByRole('button', { name: 'Use in new project' }));
    const templateCreateDialog = await screen.findByRole('dialog', { name: 'New project' });
    await user.click(within(templateCreateDialog).getByRole('button', { name: 'Cancel' }));

    const tracked = recordUsage.mock.calls
      .map(([event]) => event)
      .filter(
        (event) => event.event === 'project_entry_action' || event.event === 'template_interaction',
      );
    expect(tracked).toEqual([
      {
        event: 'project_entry_action',
        surface: 'welcome',
        action: 'open_folder',
        outcome: 'started',
      },
      {
        event: 'project_entry_action',
        surface: 'welcome',
        action: 'open_folder',
        outcome: 'cancelled',
      },
      {
        event: 'project_entry_action',
        surface: 'welcome',
        action: 'new_project',
        outcome: 'started',
      },
      {
        event: 'project_entry_action',
        surface: 'welcome',
        action: 'new_project',
        outcome: 'cancelled',
      },
      {
        event: 'template_interaction',
        surface: 'welcome',
        action: 'template_opened',
        template_id: 'paper-wiki',
      },
      {
        event: 'template_interaction',
        surface: 'welcome',
        action: 'create_project_started',
        template_id: 'paper-wiki',
      },
      {
        event: 'template_interaction',
        surface: 'welcome',
        action: 'create_project_cancelled',
        template_id: 'paper-wiki',
      },
    ]);
  });

  it('records sidebar Templates browsing, template open, and add-to-project telemetry inside a folder', async () => {
    const { recordUsage } = harness({ folderOpen: true });
    const user = userEvent.setup();

    fireEvent.click(await screen.findByRole('button', { name: 'Templates' }));
    const shelf = await screen.findByRole('dialog', { name: 'Templates' });
    await user.click(within(shelf).getByRole('button', { name: /LinkedIn Posts/u }));
    const page = await screen.findByRole('dialog', { name: 'LinkedIn Posts' });
    await user.click(within(page).getByRole('button', { name: 'Add to current project' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'LinkedIn Posts' })).toBeNull(),
    );

    const tracked = recordUsage.mock.calls
      .map(([event]) => event)
      .filter((event) => event.event === 'template_interaction');
    expect(tracked).toEqual([
      { event: 'template_interaction', surface: 'sidebar', action: 'browse_opened' },
      {
        event: 'template_interaction',
        surface: 'sidebar',
        action: 'template_opened',
        template_id: 'linkedin-posts',
      },
      {
        event: 'template_interaction',
        surface: 'sidebar',
        action: 'add_to_project_started',
        template_id: 'linkedin-posts',
      },
    ]);
  });

  it('surfaces Build Your Own Template as a header action rather than a shelf card on Welcome and in the overlay', async () => {
    const user = userEvent.setup();
    const { recordUsage } = harness({
      folderOpen: false,
      modules: [LINKEDIN, BUILD_YOUR_OWN, RESEARCH],
    });

    const headerAction = await screen.findByRole('button', { name: 'Build your own' });
    expect(screen.queryByRole('button', { name: /Build Your Own Template/u })).toBeNull();
    expect(screen.getByRole('button', { name: /LinkedIn Posts/u })).not.toBeNull();

    await user.click(headerAction);
    const detail = await screen.findByRole('dialog', { name: 'Build Your Own Template' });
    expect(
      within(detail).getByText('Design and build your own custom template for any workflow.'),
    ).not.toBeNull();
    expect(recordUsage).toHaveBeenCalledWith({
      event: 'template_interaction',
      surface: 'welcome',
      action: 'template_opened',
      template_id: 'build-your-own-template',
    });

    await user.click(within(detail).getByRole('button', { name: 'All templates' }));
    const shelf = await screen.findByRole('dialog', { name: 'Templates' });
    expect(within(shelf).queryByRole('button', { name: /Build Your Own Template/u })).toBeNull();
    expect(within(shelf).getByRole('button', { name: 'Build your own' })).not.toBeNull();
    cleanup();

    harness({
      existingFolders: ['build-your-own-template'],
      folderOpen: true,
      modules: [LINKEDIN, BUILD_YOUR_OWN],
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Templates' }));
    const projectShelf = await screen.findByRole('dialog', { name: 'Templates' });
    const projectAction = within(projectShelf).getByRole('button', { name: /Build your own/u });
    expect(within(projectAction).getByText('Added')).not.toBeNull();
  });

  it('lets a first-time Welcome user add any template to an existing folder on disk', async () => {
    const { addModule, chooseFolder, lifecycle } = harness({
      folderOpen: false,
      recentProjects: [],
    });
    chooseFolder.mockResolvedValueOnce({
      folderPath: '/home/person/Downloads',
      status: 'selected',
    } as never);
    const user = userEvent.setup();

    await screen.findByRole('button', { name: /LinkedIn Posts/u });
    fireEvent.click(screen.getByRole('button', { name: /LinkedIn Posts/u }));
    const page = await screen.findByRole('dialog', { name: 'LinkedIn Posts' });

    await user.click(within(page).getByRole('button', { name: 'Add to existing folder…' }));
    await waitFor(() =>
      expect(addModule).toHaveBeenCalledWith(
        '/home/person/Downloads',
        'linkedin-posts',
        expect.any(AbortSignal),
        { registerIfNeeded: true },
      ),
    );
    await waitFor(() =>
      expect(lifecycle.enterFolder).toHaveBeenCalledWith(
        '/home/person/Downloads',
        expect.any(AbortSignal),
      ),
    );
  });

  it('offers Choose folder from computer inside Add to existing and guides broad roots to suggested folders', async () => {
    const { addModule, chooseFolder, inspectFolder, lifecycle, recordUsage } = harness({
      folderOpen: false,
    });
    chooseFolder.mockResolvedValueOnce({
      folderPath: '/home/person',
      status: 'selected',
    } as never);
    inspectFolder.mockResolvedValueOnce({
      warning: {
        kind: 'broad-root',
        suggestedFolders: [{ name: 'Downloads', path: '/home/person/Downloads' }],
      },
    } as never);
    const user = userEvent.setup();

    await screen.findByRole('button', { name: /LinkedIn Posts/u });
    fireEvent.click(screen.getByRole('button', { name: /LinkedIn Posts/u }));
    const page = await screen.findByRole('dialog', { name: 'LinkedIn Posts' });

    await user.click(within(page).getByRole('button', { name: 'Add to existing…' }));
    const menu = await screen.findByRole('menu', { name: 'Add to existing…' });
    await user.click(within(menu).getByRole('menuitem', { name: 'Choose folder from computer…' }));

    const scopeDialog = await screen.findByRole('dialog', { name: /Open person as a project/u });
    expect(addModule).not.toHaveBeenCalled();

    await user.click(within(scopeDialog).getByRole('button', { name: 'Downloads' }));
    await waitFor(() =>
      expect(addModule).toHaveBeenCalledWith(
        '/home/person/Downloads',
        'linkedin-posts',
        expect.any(AbortSignal),
        { registerIfNeeded: true },
      ),
    );
    await waitFor(() =>
      expect(lifecycle.enterFolder).toHaveBeenCalledWith(
        '/home/person/Downloads',
        expect.any(AbortSignal),
      ),
    );
    expect(recordUsage).toHaveBeenCalledWith({
      event: 'template_interaction',
      surface: 'welcome',
      action: 'add_to_folder_started',
      template_id: 'linkedin-posts',
    });
    expect(recordUsage).toHaveBeenCalledWith({
      event: 'project_folder_scope',
      stage: 'dialog',
      outcome: 'choose_suggested',
      warning_kind: 'broad_root',
    });
  });
});
