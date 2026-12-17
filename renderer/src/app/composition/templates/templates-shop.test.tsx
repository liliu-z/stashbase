/**
 * J13 at the renderer composition boundary: browsing pluggable modules from
 * Welcome and the sidebar, pre-selecting a module via "Use in new project",
 * and toggling 0, 1, or multiple modules inside Create a project.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { Providers } from '@/app/providers';
import { App } from '@/app/shell';
import type { TemplateEntry } from '@/features/templates/public';
import { appDependencies, templatesPort } from '@/test/fakes/app';
import {
  createProjectApi,
  projectApi,
  projectLifecycle,
  projectRegistrySnapshot,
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

function harness({
  folderOpen,
  modules = [LINKEDIN, RESEARCH],
}: {
  folderOpen: boolean;
  modules?: readonly TemplateEntry[];
}) {
  const create = vi.fn(async (folderName: string, location: string) => `${location}/${folderName}`);
  const snapshot = projectRegistrySnapshot();
  const dependencies = appDependencies({
    templates: templatesPort({
      loadIndex: vi.fn(async () => ({ modules })),
    }),
    workspace: {
      adapters: workspaceAdapters({
        createProject: createProjectApi({ create }),
        lifecycle: projectLifecycle(),
        project: projectApi({
          load: vi.fn(async () => ({
            ...snapshot,
            activeFolder: folderOpen ? snapshot.activeFolder : null,
          })),
        }),
      }),
      revealLabel: 'Show in file manager',
    },
  });
  dependencies.project.api = dependencies.workspace.adapters.project;
  const openExternal = vi.fn(async () => true);
  dependencies.documents.openExternal = openExternal;
  render(
    <Providers>
      <App dependencies={dependencies} />
    </Providers>,
  );
  return { create, openExternal };
}

describe('Templates shop and composable Create project', () => {
  it('bands modules onto the welcome screen and opens the detail page on click', async () => {
    harness({ folderOpen: false });

    await screen.findByRole('button', { name: /LinkedIn Posts/u });
    expect(screen.queryByRole('dialog', { name: 'Templates' })).toBeNull();
    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: /LinkedIn Posts/u }));
      expect(
        within(screen.getByRole('dialog', { name: 'Templates' })).getByRole('heading', {
          name: 'LinkedIn Posts',
        }),
      ).not.toBeNull();
    });
  });

  it('pre-selects a Templates module in Create a project and allows combining another module', async () => {
    const { create } = harness({ folderOpen: true });
    const user = userEvent.setup();

    fireEvent.click(await screen.findByRole('button', { name: 'Templates' }));
    await user.click(await screen.findByRole('button', { name: /LinkedIn Posts/u }));

    const page = await screen.findByRole('dialog', { name: 'Templates' });
    expect(within(page).getByRole('heading', { name: 'About' })).not.toBeNull();
    expect(within(page).getByText('Why I made this.')).not.toBeNull();
    expect(within(page).queryByText(/Contributed by/u)).toBeNull();

    await user.click(within(page).getByRole('button', { name: 'Use in new project' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create a project' });
    expect(
      within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Project name' }).value,
    ).toBe('LinkedIn Posts');
    await waitFor(() =>
      expect(
        within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Location' }).value,
      ).toBe('/home/person/Documents/StashBase'),
    );

    const linkedinBox = within(dialog).getByRole<HTMLInputElement>('checkbox', {
      name: /LinkedIn Posts/u,
    });
    const researchBox = within(dialog).getByRole<HTMLInputElement>('checkbox', {
      name: /Paper Wiki/u,
    });
    expect(linkedinBox.checked).toBe(true);
    expect(researchBox.checked).toBe(false);

    // Combine a second module right inside Create a project.
    await user.click(researchBox);
    expect(researchBox.checked).toBe(true);

    expect(create).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Create project' }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        'LinkedIn Posts',
        '/home/person/Documents/StashBase',
        expect.anything(),
        ['linkedin-posts', 'paper-wiki'],
      ),
    );
  });

  it('creates a clean starter project when no modules are checked from Create project', async () => {
    const { create } = harness({ folderOpen: false });
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Create a project' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create a project' });
    await user.type(within(dialog).getByRole('textbox', { name: 'Project name' }), 'Plain Notes');
    await waitFor(() =>
      expect(
        within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Location' }).value,
      ).toBe('/home/person/Documents/StashBase'),
    );
    const linkedinBox = within(dialog).getByRole<HTMLInputElement>('checkbox', {
      name: /LinkedIn Posts/u,
    });
    expect(linkedinBox.checked).toBe(false);

    await user.click(within(dialog).getByRole('button', { name: 'Create project' }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        'Plain Notes',
        '/home/person/Documents/StashBase',
        expect.anything(),
      ),
    );
  });

  it('shows community attribution only inside the detail page and opens its profile link externally', async () => {
    const { openExternal } = harness({ folderOpen: true });
    const user = userEvent.setup();

    fireEvent.click(await screen.findByRole('button', { name: 'Templates' }));
    const shelf = await screen.findByRole('dialog', { name: 'Templates' });
    expect(within(shelf).queryByText(/Alex Chen/u)).toBeNull();

    await user.click(within(shelf).getByRole('button', { name: /Paper Wiki/u }));
    expect(within(shelf).getByText(/Contributed by/u)).not.toBeNull();
    await user.click(within(shelf).getByRole('link', { name: 'Alex Chen' }));
    expect(openExternal).toHaveBeenCalledWith('https://github.com/alexchen');
  });
});
