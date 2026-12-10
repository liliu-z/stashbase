import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { useProjectEntry } from '@/features/workspace/hooks/use-project-entry';
import {
  folderPicker,
  githubImportApi,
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
  removalPending = false,
  revealLabel = 'Show in Finder',
}: {
  enterFolder?: (path: string) => Promise<void>;
  onRemove?: (path: string) => void;
  onReveal?: (path: string) => void;
  projects: typeof emptySnapshot.projects;
  removalPending?: boolean;
  revealLabel?: string;
}) {
  function Subject() {
    const folders = useProjectEntry(
      folderPicker(),
      projectLifecycle({ enterFolder }),
      githubImportApi(),
    );
    return (
      <RecentProjects
        folders={folders}
        homeDirectory="/home/person"
        onRemove={onRemove}
        onReveal={onReveal}
        projects={projects}
        removalPending={removalPending}
        revealLabel={revealLabel}
      />
    );
  }
  return withQueryClient(<Subject />);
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
      projects: [
        { favorite: false, openedAt: '2026-08-31T12:00:00.000Z', path: '/home/person/Research' },
      ],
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
    await user.click(await screen.findByRole('menuitem', { name: 'Remove from recent' }));
    expect(onRemove).toHaveBeenCalledWith('/home/person/Research');
    expect(enterFolder).not.toHaveBeenCalled();

    await user.click(row);
    expect(enterFolder).toHaveBeenCalledWith('/home/person/Research', expect.any(AbortSignal));
  });

  it('shows the recent filter only when recent projects exceed five rows and filters visible text', async () => {
    const fiveProjects = Array.from({ length: 5 }, (_, index) => ({
      favorite: false,
      openedAt: '2026-08-31T12:00:00.000Z',
      path: `/home/person/Project-${index + 1}`,
    }));

    const five = renderRecentProjects({ projects: fiveProjects });
    expect(screen.queryByRole('button', { name: 'Filter recent' })).toBeNull();
    five.unmount();

    renderRecentProjects({
      projects: [
        ...fiveProjects,
        { favorite: false, openedAt: '2026-08-30T12:00:00.000Z', path: '/home/person/Work/Novel' },
      ],
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Filter recent' }));
    const filter = screen.getByRole('textbox', { name: 'Filter recent projects' });
    // Matches the displayed parent path (~) rather than hidden home username segments.
    await user.type(filter, '~/work');
    expect(recentList().getAllByRole('listitem')).toHaveLength(1);
    expect(recentList().getByText('Novel')).not.toBeNull();

    await user.type(filter, '-missing');
    expect(screen.getByText('No matching projects.')).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Close filter' }));
    expect(recentList().getAllByRole('listitem')).toHaveLength(6);
  });
});
