import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { ProjectRegistryPort } from '@/features/workspace/application/ports';
import type { ProjectEntry } from '@/features/workspace/hooks/use-project-entry';
import { projectApi, projectRegistrySnapshot, pendingProjectApi } from '@/test/fakes/workspace';
import { withQueryClient } from '@/test/query';

import { ProjectSidebar, type ProjectSidebarProps } from './sidebar';

const emptyProject = projectRegistrySnapshot({
  activeFolder: null,
  homeDirectory: '/project',
  projects: [],
});

const RESEARCH = { name: 'Research', path: '/project/research' };
const researchMember = {
  openedAt: '2026-08-31T12:00:00.000Z',
  path: RESEARCH.path,
};
const notesMember = {
  openedAt: '2026-08-30T12:00:00.000Z',
  path: '/project/notes',
};
const activeProject = projectRegistrySnapshot({
  ...emptyProject,
  activeFolder: RESEARCH,
  projects: [researchMember, notesMember],
});

function projectEntry(overrides: Partial<ProjectEntry> = {}): ProjectEntry {
  return {
    failure: null,
    isPending: false,
    pendingRequest: null,
    folderWarningDialog: {
      cancel: vi.fn(),
      chooseAnother: vi.fn(),
      failure: null,
      folderPath: null,
      open: false,
      openAnyway: vi.fn(),
      pending: false,
      warning: null,
    },
    addTemplateToFolder: vi.fn(async () => 'cancelled' as const),
    create: vi.fn(),
    createWithModules: vi.fn(),
    open: vi.fn(),
    openDropped: vi.fn(),
    select: vi.fn(),
    createDialog: { open: false, request: {} as never, close: vi.fn() },
    ...overrides,
  };
}

type SidebarTestProps = Omit<
  ProjectSidebarProps,
  'api' | 'contentId' | 'entry' | 'onOpenChange' | 'open' | 'revealLabel'
> &
  Partial<
    Pick<ProjectSidebarProps, 'contentId' | 'entry' | 'onOpenChange' | 'open' | 'revealLabel'>
  > & {
    api: Partial<ProjectRegistryPort>;
  };

function renderProject({ api, ...props }: SidebarTestProps) {
  return withQueryClient(
    <ProjectSidebar
      contentId="folder-content"
      entry={projectEntry()}
      onOpenChange={vi.fn()}
      open
      revealLabel="Show in Finder"
      {...props}
      api={projectApi(api)}
    />,
  );
}

afterEach(cleanup);

describe('project sidebar', () => {
  it('does not claim the project is empty before membership resolves', () => {
    renderProject({ api: pendingProjectApi() });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('folds the section from the chevron beside the name', async () => {
    const onOpenChange = vi.fn();
    renderProject({ api: { load: vi.fn(async () => activeProject) }, onOpenChange });

    const fold = await screen.findByRole('button', { name: 'Fold project' });
    expect(fold.getAttribute('aria-expanded')).toBe('true');
    expect(fold.getAttribute('aria-controls')).toBe('folder-content');
    await userEvent.setup().click(fold);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  async function renderSyncSwitcher() {
    const current = vi.fn();
    const other = vi.fn();
    const resume = vi.fn();
    const disconnect = vi.fn();
    const publish = vi.fn();
    const entry = projectEntry();
    renderProject({
      api: { load: vi.fn(async () => activeProject) },
      entry,
      projectPublish: { label: 'Publish', tooltip: 'Publish', state: 'idle', open: publish },
      projectSync: new Map([
        [
          RESEARCH.path,
          {
            status: 'synced',
            statusLabel: 'Synced',
            description: 'Synced',
            open: current,
            settingsLabel: 'Sync settings',
            actionsLabel: 'Sync actions',
            backLabel: 'Back to projects',
            shareLabel: 'Share',
            refresh: { label: 'Update now', run: vi.fn() },
            disconnect: { label: 'Disconnect this folder', run: disconnect },
          },
        ],
        [
          notesMember.path,
          {
            status: 'paused',
            description: 'Paused',
            open: other,
            settingsLabel: 'Sync settings',
            actionsLabel: 'Sync actions',
            backLabel: 'Back to projects',
            toggle: { label: 'Resume Sync', run: resume },
          },
        ],
      ]),
    });
    const user = userEvent.setup();
    const trigger = await screen.findByRole('button', { name: 'Switch project: Research' });
    return { current, other, resume, disconnect, publish, entry, user, trigger };
  }

  it('keeps public publishing separate from private Sync and other project actions', async () => {
    const { current, other, publish, trigger, user } = await renderSyncSwitcher();
    await user.click(trigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Publish' }));
    expect(publish).toHaveBeenCalledOnce();
    expect(current).not.toHaveBeenCalled();
    await user.click(trigger);
    fireEvent.contextMenu(await screen.findByRole('menuitemradio', { name: /notes/i }));
    await screen.findByRole('menuitem', { name: 'Resume Sync' });
    expect(screen.queryByRole('menuitem', { name: 'Publish' })).toBeNull();
    await user.click(screen.getByRole('menuitem', { name: 'Sync settings' }));
    expect(other).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
  });

  it('opens Sync controls without changing the normal project switch action', async () => {
    const { current, other, disconnect, entry, user, trigger } = await renderSyncSwitcher();
    expect(screen.queryByRole('button', { name: 'Synced · Sync settings' })).toBeNull();
    // Cloud-synced active project uses a cloud glyph instead of a plain folder in the header.
    const foldButton = screen.getByRole('button', { name: 'Fold project' });
    expect(foldButton.querySelector('.lucide-cloud')).not.toBeNull(); // dom-contract: decorative header cloud glyph
    expect(foldButton.querySelector('.lucide-folder')).toBeNull(); // dom-contract: decorative header folder glyph
    expect(trigger.getAttribute('title')).toBeNull();
    expect(trigger.getAttribute('aria-description')).toBe(RESEARCH.path + '\nSynced');
    await user.hover(trigger);
    const details = await screen.findByRole('tooltip');
    expect(within(details).getByText(RESEARCH.path)).toBeDefined();
    expect(within(details).getByText('Synced')).toBeDefined();
    await user.click(trigger);
    expect(screen.queryByRole('menuitem', { name: 'Sync settings' })).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Sync actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Share' })).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Disconnect this folder' }));
    expect(disconnect).toHaveBeenCalledOnce();
    await user.click(trigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Sync actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sync settings' }));
    expect(current).toHaveBeenCalledOnce();
    await user.click(trigger);
    await user.click(await screen.findByRole('button', { name: 'Paused · Sync settings' }));
    expect(other).toHaveBeenCalledOnce();
    expect(entry.select).not.toHaveBeenCalled();

    // A status action must not take over the row's normal project switch.
    await user.click(screen.getByRole('button', { name: 'Switch project: Research' }));
    await user.click(await screen.findByRole('menuitemradio', { name: /notes/i }));
    expect(entry.select).toHaveBeenCalledExactlyOnceWith(notesMember.path);
    expect(other).toHaveBeenCalledOnce();
  });

  it('shows a single direct Cloud Sync button for an unsynced active project', async () => {
    const open = vi.fn();
    renderProject({
      api: { load: vi.fn(async () => activeProject) },
      projectSync: new Map([
        [
          RESEARCH.path,
          {
            status: null,
            description: 'Local only',
            open,
            settingsLabel: 'Sync settings',
            actionsLabel: 'Cloud Sync',
            backLabel: 'Back to projects',
            canEnable: true,
          },
        ],
      ]),
    });
    const user = userEvent.setup();
    const foldButton = await screen.findByRole('button', { name: 'Fold project' });
    expect(foldButton.querySelector('.lucide-folder')).not.toBeNull(); // dom-contract: decorative header folder glyph
    expect(foldButton.querySelector('.lucide-cloud')).toBeNull(); // dom-contract: decorative header cloud glyph
    await user.click(await screen.findByRole('button', { name: 'Switch project: Research' }));
    const syncItem = await screen.findByRole('menuitem', { name: 'Cloud Sync' });
    expect(syncItem.getAttribute('aria-haspopup')).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Sync settings' })).toBeNull();
    await user.click(syncItem);
    expect(open).toHaveBeenCalledExactlyOnceWith('publish', 'sidebar');
  });

  it('uses keyboard controls on the focused project without entering it', async () => {
    const { other, resume, entry, user, trigger } = await renderSyncSwitcher();
    await user.click(trigger);
    const row = await screen.findByRole('menuitemradio', { name: /notes/i });
    expect(row.getAttribute('aria-description')).toBe(notesMember.path + '\nPaused');
    await user.keyboard('{Home}{ArrowDown}');
    await waitFor(() => expect(document.activeElement).toBe(row));
    const selected = await screen.findByRole('tooltip');
    expect(within(selected).getByText(notesMember.path)).toBeDefined();
    expect(within(selected).getByText('Paused')).toBeDefined();
    await user.keyboard('{Shift>}{F10}{/Shift}');
    const back = await screen.findByRole('menuitem', { name: 'Back to projects' });
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(document.activeElement).toBe(back));
    const resumeItem = screen.getByRole('menuitem', { name: 'Resume Sync' });
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(document.activeElement).toBe(resumeItem));
    await user.keyboard('{Enter}');
    expect(resume).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: 'Switch project: Research' }));
    fireEvent.keyDown(await screen.findByRole('menuitemradio', { name: /notes/i }), {
      key: 'ArrowRight',
    });
    expect(other).toHaveBeenCalledOnce();
    expect(entry.select).not.toHaveBeenCalled();
  });

  it('switches to another recent project from the name, keeping this window its own', async () => {
    const entry = projectEntry();
    renderProject({ api: { load: vi.fn(async () => activeProject) }, entry });
    const user = userEvent.setup();

    const trigger = await screen.findByRole('button', { name: 'Switch project: Research' });
    expect(trigger.getAttribute('title')).toBe(RESEARCH.path);
    await user.click(trigger);
    const current = await screen.findByRole('menuitemradio', { name: /research/ });
    expect(current.getAttribute('title')).toBe(RESEARCH.path);
    expect(current.getAttribute('aria-keyshortcuts')).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /sync/i })).toBeNull();
    expect(current.getAttribute('aria-checked')).toBe('true');
    await user.click(current);
    expect(entry.select).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    await user.click(screen.getByRole('button', { name: 'Switch project: Research' }));
    await user.click(await screen.findByRole('menuitemradio', { name: /notes/ }));
    expect(entry.select).toHaveBeenCalledExactlyOnceWith('/project/notes');
  });

  it('lists all recent projects in a scrollable region above pinned actions', async () => {
    const manyProjects = [
      researchMember,
      ...Array.from({ length: 11 }, (_, index) => ({
        openedAt: `2026-08-${String(29 - index).padStart(2, '0')}T12:00:00.000Z`,
        path: `/project/folder-${index + 1}`,
      })),
    ];
    const entry = projectEntry();
    renderProject({
      api: {
        load: vi.fn(async () =>
          projectRegistrySnapshot({
            ...activeProject,
            projects: manyProjects,
          }),
        ),
      },
      entry,
    });
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Switch project: Research' }));
    const projectRows = await screen.findAllByRole('menuitemradio');
    expect(projectRows).toHaveLength(12);

    const lastProject = screen.getByRole('menuitemradio', { name: 'folder-11' });
    const scrollRegion = lastProject.closest('.overflow-y-auto');
    expect(scrollRegion).not.toBeNull();
    const openAction = screen.getByRole('menuitem', { name: 'Open project…' });
    expect(scrollRegion?.contains(openAction)).toBe(false);

    await user.click(lastProject);
    expect(entry.select).toHaveBeenCalledExactlyOnceWith('/project/folder-11');
  });

  it('tells projects that share a name apart by their directory', async () => {
    const twin = { ...notesMember, path: '/archive/research' };
    renderProject({
      api: {
        load: vi.fn(async () =>
          projectRegistrySnapshot({
            ...activeProject,
            projects: [researchMember, notesMember, twin],
          }),
        ),
      },
    });
    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'Switch project: Research' }));

    // A unique name stands alone; the shared one carries its directory.
    expect(await screen.findByRole('menuitemradio', { name: 'notes' })).not.toBeNull();
    expect(screen.getByRole('menuitemradio', { name: /^research\. \/archive/ })).not.toBeNull();
    expect(screen.getByRole('menuitemradio', { name: 'research. ~' })).not.toBeNull();
  });

  it('opens and creates projects through the shared entry', async () => {
    const entry = projectEntry();
    renderProject({ api: { load: vi.fn(async () => activeProject) }, entry });
    const user = userEvent.setup();
    const choose = async (name: string) => {
      await user.click(await screen.findByRole('button', { name: 'Switch project: Research' }));
      await user.click(await screen.findByRole('menuitem', { name }));
    };

    await choose('Open project…');
    expect(entry.open).toHaveBeenCalledOnce();
    await choose('New project…');
    expect(entry.create).toHaveBeenCalledOnce();
    await user.click(await screen.findByRole('button', { name: 'Switch project: Research' }));
    expect(screen.queryByRole('menuitem', { name: /Import from GitHub/i })).toBeNull();
  });

  it('shows the current project in the file manager, and says when it cannot', async () => {
    const revealFolder = vi
      .fn<ProjectRegistryPort['revealFolder']>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('gone'));
    renderProject({ api: { load: vi.fn(async () => activeProject), revealFolder } });
    const user = userEvent.setup();
    const reveal = async () => {
      await user.click(await screen.findByRole('button', { name: 'Switch project: Research' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Show in Finder' }));
    };

    await reveal();
    await waitFor(() => expect(revealFolder).toHaveBeenCalledOnce());
    expect(revealFolder.mock.calls[0]?.[0]).toBe('/project/research');
    expect(screen.queryByRole('alert')).toBeNull();

    await reveal();
    expect((await screen.findByRole('alert')).textContent).toContain(
      'The project folder could not be shown.',
    );
  });

  it('says why an entry from the switcher failed', async () => {
    renderProject({
      api: { load: vi.fn(async () => activeProject) },
      entry: projectEntry({ failure: 'That project could not be opened.' }),
    });

    expect((await screen.findByRole('alert')).textContent).toContain(
      'That project could not be opened.',
    );
  });

  it('offers New file and New folder on the header when the window can make them', async () => {
    const onNewFile = vi.fn();
    const onNewFolder = vi.fn();
    renderProject({ api: { load: vi.fn(async () => activeProject) }, onNewFile, onNewFolder });
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'New file' }));
    expect(onNewFile).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: 'New folder' }));
    expect(onNewFolder).toHaveBeenCalledOnce();
  });

  it('offers Collapse all beside the creates when the tree is showing', async () => {
    const onCollapseAll = vi.fn();
    renderProject({
      api: { load: vi.fn(async () => activeProject) },
      onCollapseAll,
      onNewFile: vi.fn(),
      onNewFolder: vi.fn(),
    });

    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'Collapse all folders' }));
    expect(onCollapseAll).toHaveBeenCalledOnce();
  });

  it('offers no creates on the header without a window to make them in', async () => {
    renderProject({ api: { load: vi.fn(async () => activeProject) } });

    await screen.findByRole('button', { name: 'Switch project: Research' });
    expect(screen.queryByRole('button', { name: 'New file' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New folder' })).toBeNull();
  });

  it('exposes local retry after membership failure', async () => {
    const load = vi
      .fn<ProjectRegistryPort['load']>()
      .mockRejectedValueOnce(new Error('server offline'))
      .mockResolvedValue(emptyProject);
    renderProject({ api: { load } });

    // Unreachable projects are a lost capability, said quietly.
    expect((await screen.findByRole('status')).textContent).toContain('Projects unavailable.');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });

  it('does not represent an inactive member as the active folder', async () => {
    renderProject({
      api: {
        load: vi.fn(async () =>
          projectRegistrySnapshot({
            ...emptyProject,
            projects: [{ ...researchMember, path: '/project/notes' }],
          }),
        ),
      },
    });
    await waitFor(() => expect(screen.queryByRole('button')).toBeNull());
  });
});
