import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type {
  ProjectSyncRow,
  ProjectSyncRows,
} from '@/features/workspace/application/project-sync';
import { useProjectEntry } from '@/features/workspace/hooks/use-project-entry';
import {
  createProjectApi,
  folderPicker,
  projectLifecycle,
  projectRegistrySnapshot,
} from '@/test/fakes/workspace';
import { withQueryClient } from '@/test/query';

import { RecentProjects } from './recent-projects';

const emptySnapshot = projectRegistrySnapshot({ activeFolder: null, projects: [] });

function renderRecentProjects({
  enterFolder = vi.fn(async () => undefined),
  onRemove = vi.fn(),
  onReveal = vi.fn(),
  projects,
  projectSync,
  removalPending = false,
  revealLabel = 'Show in Finder',
}: {
  enterFolder?: (path: string) => Promise<void>;
  onRemove?: (path: string) => void;
  onReveal?: (path: string) => void;
  projects: typeof emptySnapshot.projects;
  projectSync?: ProjectSyncRows;
  removalPending?: boolean;
  revealLabel?: string;
}) {
  let setRows: ((rows: ProjectSyncRows | undefined) => void) | undefined;
  function Subject() {
    const [rows, setProjectSync] = useState(projectSync);
    setRows = setProjectSync;
    const folders = useProjectEntry(
      folderPicker(),
      projectLifecycle({ enterFolder }),
      createProjectApi(),
    );
    return (
      <RecentProjects
        folders={folders}
        homeDirectory="/home/person"
        onRemove={onRemove}
        onReveal={onReveal}
        projects={projects}
        projectSync={rows}
        removalPending={removalPending}
        revealLabel={revealLabel}
      />
    );
  }
  return {
    ...withQueryClient(<Subject />),
    setRows: (rows: ProjectSyncRows | undefined) => setRows?.(rows),
  };
}

function recentList() {
  return within(screen.getByRole('list', { name: 'Recent projects' }));
}

afterEach(cleanup);

describe('RecentProjects', () => {
  it('opens a project on click and exposes Reveal and Remove from one shared menu', async () => {
    const enterFolder = vi.fn(async () => undefined);
    const onRemove = vi.fn();
    const onReveal = vi.fn();
    renderRecentProjects({
      enterFolder,
      onRemove,
      onReveal,
      projects: [{ openedAt: '2026-08-31T12:00:00.000Z', path: '/home/person/Research' }],
    });

    const user = userEvent.setup();
    // From the row's "…" button.
    await user.click(screen.getByRole('button', { name: 'Actions for Research' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Show in Finder' }));
    expect(onReveal).toHaveBeenCalledWith('/home/person/Research');
    expect(enterFolder).not.toHaveBeenCalled();

    // From right-clicking the row itself.
    const row = screen.getByRole('button', { name: /^Research/u });
    fireEvent.contextMenu(row, { clientX: 40, clientY: 60 });
    await user.click(await screen.findByRole('menuitem', { name: 'Remove project' }));
    expect(onRemove).toHaveBeenCalledWith('/home/person/Research');
    expect(enterFolder).not.toHaveBeenCalled();

    await user.click(row);
    expect(enterFolder).toHaveBeenCalledWith('/home/person/Research', expect.any(AbortSignal));
  });

  it('opens and controls the exact synced row without entering a project', async () => {
    const enterFolder = vi.fn(async () => undefined);
    const openA = vi.fn();
    const openB = vi.fn();
    const resume = vi.fn();
    const rows = new Map([
      [
        '/home/person/A/Novel',
        {
          status: null,
          description: 'Local only',
          settingsLabel: 'Sync settings',
          actionsLabel: 'Sync actions',
          backLabel: 'Back to projects',
          canEnable: true,
          open: openA,
        },
      ],
      [
        '/home/person/B/Novel',
        {
          status: 'paused' as const,
          description: 'Paused',
          settingsLabel: 'Sync settings',
          actionsLabel: 'Sync actions',
          backLabel: 'Back to projects',
          toggle: { label: 'Resume Sync', run: resume },
          open: openB,
        },
      ],
    ]);
    renderRecentProjects({
      enterFolder,
      projectSync: rows,
      projects: Array.from(rows.keys(), (path) => ({ path, openedAt: '2026-12-26' })),
    });
    const user = userEvent.setup();
    const indicator = screen.getByRole('button', { name: /Paused.*Sync settings/ });
    await user.click(indicator);
    expect(openB).toHaveBeenCalledOnce();
    expect(enterFolder).not.toHaveBeenCalled();
    const [local, synced] = recentList().getAllByRole('listitem');
    if (!local || !synced) throw new Error('Expected project rows');
    await user.click(within(local).getByRole('button', { name: 'Actions for Novel' }));
    expect(screen.queryByRole('menuitem', { name: 'Enable Sync' })).toBeNull();
    const localSync = await screen.findByRole('menuitem', { name: 'Sync actions' });
    expect(localSync.getAttribute('aria-haspopup')).toBeNull();
    await user.click(localSync);
    expect(openA).toHaveBeenCalledExactlyOnceWith('publish', 'recent_projects');
    fireEvent.contextMenu(within(synced).getByRole('button', { name: /^Novel/ }));
    expect(screen.queryByRole('menuitem', { name: 'Resume Sync' })).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Sync actions. Paused' }));
    const resumeItem = await screen.findByRole('menuitem', { name: 'Resume Sync' });
    act(() => resumeItem.focus());
    await user.keyboard('{Enter}');
    expect(resume).toHaveBeenCalledOnce();
    expect(enterFolder).not.toHaveBeenCalled();
    await user.click(within(synced).getByRole('button', { name: /^Novel/ }));
    expect(enterFolder).toHaveBeenCalledWith('/home/person/B/Novel', expect.any(AbortSignal));
  });

  it('holds the Sync action with the rest of a project row during removal', async () => {
    const path = '/home/person/Research';
    const open = vi.fn();
    const sync: ProjectSyncRow = {
      status: 'paused',
      description: 'Paused',
      settingsLabel: 'Sync settings',
      actionsLabel: 'Sync actions',
      backLabel: 'Back to projects',
      open,
    };
    renderRecentProjects({
      projects: [{ openedAt: '2026-08-31T12:00:00.000Z', path }],
      projectSync: new Map([[path, sync]]),
      removalPending: true,
    });
    const indicator = screen.getByRole('button', { name: /Paused.*Sync settings/ });
    expect(indicator).toHaveProperty('disabled', true);
    await userEvent.setup().click(indicator);
    expect(open).not.toHaveBeenCalled();
  });

  it('keeps normal status out of project rows and shows complete hover details without a native title', async () => {
    const base = '/home/person/Workspace/';
    const normal: [ProjectSyncRow['status'], string, string][] = [
      [null, 'Local only', 'folder'],
      ['synced', 'Synced', 'cloud-check'],
      ['syncing', 'Syncing', 'loader-circle'],
    ];
    const warnings: [ProjectSyncRow['status'], string, string][] = [
      ['paused', 'Paused', 'circle-pause'],
      ['offline', 'Offline', 'cloud-off'],
      ['needs-attention', 'Needs attention', 'triangle-alert'],
    ];
    const rows: ProjectSyncRows = new Map(
      [...normal, ...warnings].map(([status, description]) => [
        base + description,
        {
          status,
          description,
          settingsLabel: 'Sync settings',
          actionsLabel: 'Sync actions',
          backLabel: 'Back to projects',
          open: vi.fn(),
        },
      ]),
    );
    renderRecentProjects({
      projectSync: rows,
      projects: [...rows.keys()].map((path) => ({ path, openedAt: '2026-12-26' })),
    });
    const user = userEvent.setup();
    for (const [, description, icon] of [...normal, ...warnings]) {
      const primary = recentList().getByRole('button', { name: description + ' ~/Workspace' });
      const listItem = primary.closest('li');
      if (!listItem) throw new Error('Expected project row');
      expect(primary.getAttribute('title')).toBeNull();
      expect(primary.getAttribute('aria-description')).toBe(
        base + description + '\n' + description,
      );
      const warning = warnings.some((item) => item[1] === description);
      const syncedNormal = !warning && description !== 'Local only';
      expect(
        Boolean(within(listItem).queryByRole('button', { name: description + ' · Sync settings' })),
      ).toBe(warning);
      expect(listItem.classList.contains('grid')).toBe(warning);
      expect(Boolean(primary.querySelector('.lucide-cloud'))).toBe(syncedNormal); // dom-contract: decorative row cloud glyph
      await user.hover(primary);
      const info = await screen.findByRole('tooltip');
      expect(within(info).getByText(base + description)).toBeDefined();
      expect(info.querySelector('.lucide-' + icon)).not.toBeNull(); // dom-contract: verify the requested Lucide glyph, which is decorative
      expect(within(info).getAllByText(description).length).toBeGreaterThan(0);
      await user.unhover(primary);
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    }
  });

  it('does not remount the project entry as account-scoped status arrives or disappears', async () => {
    const path = '/home/person/Novel';
    const rendered = renderRecentProjects({ projects: [{ path, openedAt: '2026-12-26' }] });
    const user = userEvent.setup();
    const row = screen.getByRole('button', { name: /^Novel/ });
    expect(row.getAttribute('title')).toBe(path);
    expect(row.getAttribute('aria-description')).toBeNull();
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(row);
    act(() =>
      rendered.setRows(
        new Map([
          [
            path,
            {
              status: 'synced',
              description: 'Synced',
              settingsLabel: 'Sync settings',
              actionsLabel: 'Sync actions',
              backLabel: 'Back to projects',
              open: vi.fn(),
            },
          ],
        ]),
      ),
    );
    expect(screen.getByRole('button', { name: /^Novel/ })).toBe(row);
    expect(document.activeElement).toBe(row);
    expect(row.getAttribute('title')).toBeNull();
    expect(row.getAttribute('aria-description')).toBe(path + '\nSynced');
    act(() => rendered.setRows(undefined));
    expect(screen.getByRole('button', { name: /^Novel/ })).toBe(row);
    expect(document.activeElement).toBe(row);
    expect(row.getAttribute('title')).toBe(path);
    expect(row.getAttribute('aria-description')).toBeNull();
  });

  it('bounds a long project tooltip while retaining the complete accessible path', async () => {
    const path = '/home/person/' + 'segment'.repeat(90) + '/Novel';
    renderRecentProjects({
      projects: [{ path, openedAt: '2026-12-26' }],
      projectSync: new Map([
        [
          path,
          {
            status: 'offline',
            description: 'Offline\nWaiting for connection',
            settingsLabel: 'Sync settings',
            actionsLabel: 'Sync actions',
            backLabel: 'Back to projects',
            open: vi.fn(),
          },
        ],
      ]),
    });
    const primary = recentList().getByRole('button', { name: /^Novel/ });
    expect(primary.getAttribute('aria-description')).toBe(
      path + '\nOffline\nWaiting for connection',
    );
    await userEvent.setup().hover(primary);
    const info = await screen.findByRole('tooltip');
    expect(within(info).getByText(path).classList.contains('sr-only')).toBe(true);
    expect(within(info).getByText(/\/home\/person\/.*….*\/Novel/)).toBeDefined();
    expect(within(info).getByText(/Waiting for connection/)).toBeDefined();
  });

  it('hides the filter toggle when empty and filters visible text whenever recent projects exist', async () => {
    const empty = renderRecentProjects({ projects: [] });
    expect(screen.queryByRole('button', { name: 'Filter recent' })).toBeNull();
    empty.unmount();

    renderRecentProjects({
      projects: [
        { openedAt: '2026-08-31T12:00:00.000Z', path: '/home/person/Project-1' },
        { openedAt: '2026-08-30T12:00:00.000Z', path: '/home/person/Work/Novel' },
      ],
    });

    const user = userEvent.setup();
    expect(screen.queryByRole('textbox', { name: 'Filter recent projects' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Filter recent' }));
    const filter = screen.getByRole('textbox', { name: 'Filter recent projects' });
    // Matches the displayed parent path (~) rather than hidden home username segments.
    await user.type(filter, '~/work');
    expect(recentList().getAllByRole('listitem')).toHaveLength(1);
    expect(recentList().getByText('Novel')).not.toBeNull();

    await user.type(filter, '-missing');
    expect(screen.getByText('No matching projects.')).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Close filter' }));
    expect(screen.queryByRole('textbox', { name: 'Filter recent projects' })).toBeNull();
    expect(recentList().getAllByRole('listitem')).toHaveLength(2);
  });
});
