import { cleanup, screen, within } from '@testing-library/react';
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
  projects,
  removalPending = false,
}: {
  enterFolder?: (path: string) => Promise<void>;
  onRemove?: (path: string) => void;
  projects: typeof emptySnapshot.projects;
  removalPending?: boolean;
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
        projects={projects}
        removalPending={removalPending}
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
  it('opens a project on row click and removes from recent without opening', async () => {
    const enterFolder = vi.fn(async () => undefined);
    const onRemove = vi.fn();
    renderRecentProjects({
      enterFolder,
      onRemove,
      projects: [
        { favorite: false, openedAt: '2026-08-31T12:00:00.000Z', path: '/home/person/Research' },
      ],
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Remove Research from recent' }));
    expect(onRemove).toHaveBeenCalledWith('/home/person/Research');
    expect(enterFolder).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /^Research/u }));
    expect(enterFolder).toHaveBeenCalledWith('/home/person/Research', expect.any(AbortSignal));
  });

  it('shows the recent filter only when recent projects exceed five rows', async () => {
    const fiveProjects = Array.from({ length: 5 }, (_, index) => ({
      favorite: false,
      openedAt: '2026-08-31T12:00:00.000Z',
      path: `/home/person/Project-${index + 1}`,
    }));

    const five = renderRecentProjects({ projects: fiveProjects });
    expect(screen.queryByRole('textbox', { name: 'Filter recent projects' })).toBeNull();
    five.unmount();

    renderRecentProjects({
      projects: [
        ...fiveProjects,
        { favorite: false, openedAt: '2026-08-30T12:00:00.000Z', path: '/home/person/Novel' },
      ],
    });

    const filter = screen.getByRole('textbox', { name: 'Filter recent projects' });
    const user = userEvent.setup();
    await user.type(filter, 'novel');
    expect(recentList().getAllByRole('listitem')).toHaveLength(1);
    expect(recentList().getByText('Novel')).not.toBeNull();

    await user.type(filter, '-missing');
    expect(screen.getByText('No matching projects.')).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Clear filter' }));
    expect(recentList().getAllByRole('listitem')).toHaveLength(6);
  });
});
