/** What a window shows before any folder is open: the project's recent
 *  folders, the three ways to add one, and the Gallery band the caller
 *  composes in. */
import { useQuery } from '@tanstack/react-query';
import { FolderDown, LoaderCircle, Plus } from 'lucide-react';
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
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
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
  const shape = useShape();
  const importDialog = folders.importDialog;
  const drop = useFolderDrop({
    disabled:
      folders.isPending ||
      removal.target !== null ||
      removal.isPending ||
      importDialog.open ||
      folders.folderWarningDialog.open,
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
  const opening = folders.pendingRequest?.kind === 'open';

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
                Stop re-explaining your work to AI. See your files update right beside chat.
              </p>
            </div>

            <section aria-label="Choose a project" className="mt-10 w-full max-w-5xl">
              <div className="grid grid-cols-1 gap-6 @min-[44rem]:grid-cols-2">
                <FramedColumn title="Get started">
                  <ul
                    aria-label="Add a project"
                    className="@container grid flex-1 grid-cols-1 gap-4 @min-[24rem]:grid-cols-[1.25fr_1fr]"
                  >
                    <li className="flex flex-col justify-center py-6 pr-3 pl-5">
                      <p className="text-body font-medium text-foreground">
                        A structured folder in one click
                      </p>
                      <p className="mt-1 text-caption leading-relaxed text-muted-foreground">
                        Then set up your context in chat.
                      </p>
                      <div className="mt-4">
                        <Button
                          aria-label="Create a project"
                          disabled={folders.isPending}
                          leadingIcon={Plus}
                          onClick={folders.create}
                          size="compact"
                        >
                          Create project
                        </Button>
                      </div>
                    </li>
                    <li className="mx-3.5 mb-3.5 flex @min-[24rem]:my-3.5 @min-[24rem]:mr-3.5 @min-[24rem]:ml-0">
                      <button
                        aria-label="Open a project"
                        className={cn(
                          'flex flex-1 cursor-pointer flex-col items-center justify-center gap-2 border border-dashed border-foreground/20 bg-surface-1/60 px-4 py-6 text-center transition-colors duration-fast outline-none hover:border-foreground/35 hover:bg-hover disabled:pointer-events-none disabled:opacity-50',
                          shape.panel,
                          focusRing(),
                        )}
                        disabled={folders.isPending}
                        onClick={folders.open}
                        type="button"
                      >
                        {opening ? (
                          <LoaderCircle
                            aria-hidden="true"
                            className="size-5 text-muted-foreground motion-safe:animate-spin"
                            strokeWidth={1.5}
                          />
                        ) : (
                          <FolderDown
                            aria-hidden="true"
                            className="size-5 text-muted-foreground"
                            strokeWidth={1.5}
                          />
                        )}
                        <span className="flex flex-col gap-0.5">
                          <span className="text-caption font-medium text-foreground">
                            Open existing folder
                          </span>
                          <span className="text-caption text-muted-foreground">or drop here</span>
                        </span>
                      </button>
                    </li>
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
                <h2 className="text-title font-medium">Explore the Gallery</h2>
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
