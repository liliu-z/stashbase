/** What a window shows before any folder is open: the project's recent
 *  folders, the three ways to add one, and the Gallery band the caller
 *  composes in. */
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import type {
  ProjectLifecyclePort,
  ProjectRegistryPort,
} from '@/features/workspace/application/ports';
import { projectQuery } from '@/features/workspace/application/queries';
import { isTemporaryFolderPath } from '@/features/workspace/domain/project';
import { useFolderDrop } from '@/features/workspace/hooks/use-folder-drop';
import type { ProjectEntry } from '@/features/workspace/hooks/use-project-entry';
import { useRemoveFolder } from '@/features/workspace/hooks/use-remove-folder';
import { useRevealFolder } from '@/features/workspace/hooks/use-reveal-folder';
import { Logo } from '@/shared/brand/logo';
import { FailureLine } from '@/shared/ui/failure-notice';

import { FolderDropOverlay } from './folder-drop-overlay';
import { FramedColumn } from './framed-column';
import { RecentProjects } from './recent-projects';
import { RemoveFolderDialog } from './remove-folder-dialog';

export interface ProjectWelcomeProps {
  api: ProjectRegistryPort;
  entry: ProjectEntry;
  /** The Gallery band. Composed rather than owned here: the shop is its own
   *  feature, and this screen is only one of the two ways in. */
  gallery?: ReactNode;
  isRestoringSession?: boolean;
  lifecycle: ProjectLifecyclePort;
  /** Platform label for revealing a folder in the file manager. */
  revealLabel?: string;
}

export function ProjectWelcome({
  api,
  entry: folders,
  gallery,
  isRestoringSession = false,
  lifecycle,
  revealLabel = 'Show in file manager',
}: ProjectWelcomeProps) {
  const project = useQuery(projectQuery(api));
  const removal = useRemoveFolder(api, lifecycle);
  const reveal = useRevealFolder(api);
  const importDialog = folders.importDialog;
  const drop = useFolderDrop({
    disabled:
      folders.isPending || removal.target !== null || removal.isPending || importDialog.open,
    onDropFiles: folders.openDropped,
  });

  if (isRestoringSession) return null;

  if (project.isError && !project.data) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 py-11">
        <FailureLine tone="capability">Projects unavailable.</FailureLine>
        <Button onClick={() => void project.refetch()} size="compact" variant="tertiary">
          Retry
        </Button>
      </div>
    );
  }

  if (!project.data || project.data.activeFolder) return null;

  const { homeDirectory } = project.data;
  // The list is a memory of the places the reader works, so the scratch
  // directories a smoke test or an import registers stay out of it, as they
  // do from the sidebar's switcher. They remain projects.
  const recent = project.data.projects.filter((member) => !isTemporaryFolderPath(member.path));
  const creating = folders.pendingRequest?.kind === 'create';
  const opening = folders.pendingRequest?.kind === 'open';

  // Each button is one verb; the row's text says what the verb acts on. The
  // accessible name keeps the object, because a button read on its own has
  // no row beside it.
  const ways = [
    {
      action: (
        <Button
          aria-label="Open a project"
          className="w-24 shrink-0"
          disabled={folders.isPending}
          loading={folders.isPending && opening}
          onClick={folders.open}
        >
          Open
        </Button>
      ),
      detail: 'Choose a local folder.',
      title: 'Open a project',
    },
    {
      action: (
        <Button
          aria-label="Create a project"
          className="w-24 shrink-0"
          disabled={folders.isPending}
          loading={folders.isPending && creating}
          onClick={() => folders.create(homeDirectory)}
          variant="tertiary"
        >
          Create
        </Button>
      ),
      detail: 'Create a new folder.',
      title: 'Create a project',
    },
    {
      action: (
        <Button
          aria-label="Import from GitHub"
          className="w-24 shrink-0"
          disabled={folders.isPending}
          onClick={importDialog.start}
          variant="tertiary"
        >
          Import
        </Button>
      ),
      detail: 'Copy a public repository to your computer.',
      title: 'Import from GitHub',
    },
  ];

  return (
    <>
      <div className="relative flex h-full flex-col" {...drop.handlers} ref={drop.surfaceRef}>
        <div className="flex h-full flex-col overflow-y-auto px-6 py-11">
          <main className="@container my-auto flex w-full flex-col items-center">
            {/* The mark is a lockup, not a paragraph: name on one line, tagline
             * on one line. The measure is wide enough for the tagline to stay
             * single at the default size, so a centered two-line block never
             * argues with the hard left edge below it. */}
            <div className="flex w-full max-w-2xl flex-col items-center text-center">
              <div className="flex items-center gap-3">
                <Logo aria-hidden="true" className="size-10" />
                <h1 className="brand-wordmark text-display">StashBase</h1>
              </div>
              <p className="mt-3 text-body leading-relaxed text-muted-foreground">
                Keep your context in one place for recurring work.
              </p>
            </div>

            <section aria-label="Choose a project" className="mt-10 w-full max-w-5xl">
              <div className="grid grid-cols-1 gap-6 @min-[44rem]:grid-cols-2">
                {/* Rules run edge to edge, as they do in every framed list in the
                 * app, so the inset lives on the rows rather than the frame. */}
                <FramedColumn hint="Or drop a folder" title="Start">
                  <ul
                    aria-label="Add a project"
                    className="flex flex-1 flex-col divide-y divide-border"
                  >
                    {ways.map((way) => (
                      <li className="flex flex-1 items-center gap-4 px-4 py-3.5" key={way.title}>
                        <div className="min-w-0 flex-1">
                          <p className="text-body font-medium">{way.title}</p>
                          <p className="mt-0.5 text-caption leading-snug text-muted-foreground">
                            {way.detail}
                          </p>
                        </div>
                        {way.action}
                      </li>
                    ))}
                  </ul>
                </FramedColumn>

                <RecentProjects
                  folders={folders}
                  homeDirectory={homeDirectory}
                  onRemove={(folderPath) => {
                    reveal.reset();
                    removal.request(folderPath);
                  }}
                  onReveal={(folderPath) => reveal.mutate(folderPath)}
                  projects={recent}
                  removalPending={removal.isPending}
                  revealLabel={revealLabel}
                />
              </div>
              {folders.failure && (
                <FailureLine className="mt-3" tone="input">
                  {folders.failure}
                </FailureLine>
              )}
              {reveal.isError && (
                <FailureLine className="mt-3" tone="input">
                  The project folder could not be shown. Check that it is still available.
                </FailureLine>
              )}
              {removal.warning && (
                <p className="mt-3 text-caption text-muted-foreground" role="status">
                  {removal.warning}
                </p>
              )}
            </section>

            {gallery && (
              <section className="mt-10 w-full max-w-5xl">
                <h2 className="text-title font-medium">Or start from a project in the Gallery</h2>
                <p className="mt-1 text-body leading-relaxed text-muted-foreground">
                  Find ideas for your own workflow.
                </p>
                <div className="mt-4">{gallery}</div>
              </section>
            )}
          </main>
        </div>
        {drop.dragging && <FolderDropOverlay />}
      </div>
      <RemoveFolderDialog
        failure={removal.failure}
        folderPath={removal.target}
        homeDirectory={homeDirectory}
        onCancel={removal.cancel}
        onConfirm={removal.confirm}
        pending={removal.isPending}
      />
    </>
  );
}
