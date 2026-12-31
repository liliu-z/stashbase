/** What a window shows before any folder is open: the project's recent
 *  folders, the two ways to add one, and the Templates band the caller
 *  composes in. */
import { useQuery } from '@tanstack/react-query';
import { FolderOpen, FolderPlus, LoaderCircle } from 'lucide-react';
import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import type {
  ProjectLifecyclePort,
  ProjectRegistryPort,
} from '@/features/workspace/application/ports';
import type { ProjectSyncRows } from '@/features/workspace/application/project-sync';
import { projectQuery } from '@/features/workspace/application/queries';
import { isTemporaryFolderPath } from '@/features/workspace/domain/project';
import { useFolderDrop } from '@/features/workspace/hooks/use-folder-drop';
import type { ProjectEntry } from '@/features/workspace/hooks/use-project-entry';
import { usePruneMissingProjects } from '@/features/workspace/hooks/use-prune-missing-projects';
import { useRemoveFolder } from '@/features/workspace/hooks/use-remove-folder';
import { useRevealFolder } from '@/features/workspace/hooks/use-reveal-folder';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { Logo } from '@/shared/brand/logo';
import { FailureLine } from '@/shared/ui/failure-notice';

import { FolderDropOverlay } from './folder-drop-overlay';
import { RecentProjects } from './recent-projects';
import { RemoveFolderDialog } from './remove-folder-dialog';

export interface ProjectWelcomeProps {
  api: ProjectRegistryPort;
  entry: ProjectEntry;
  projectSync?: ProjectSyncRows | undefined;
  /** The Templates band. Composed rather than owned here: the shop is its own
   *  feature, and this screen is only one of the two ways in. */
  templates?: ReactNode;
  /** Optional right-aligned action on the Templates heading row. */
  templatesAction?: ReactNode;
  isRestoringSession?: boolean;
  lifecycle: ProjectLifecyclePort;
  /** Platform label for revealing a folder in the file manager. */
  revealLabel?: string;
}

export function ProjectWelcome({
  api,
  entry: folders,
  projectSync,
  templates,
  templatesAction,
  isRestoringSession = false,
  lifecycle,
  revealLabel = 'Show in file manager',
}: ProjectWelcomeProps) {
  const project = useQuery(projectQuery(api));
  const removal = useRemoveFolder(api, lifecycle);
  const reveal = useRevealFolder(api);
  const shape = useShape();
  const createDialog = folders.createDialog;
  const drop = useFolderDrop({
    disabled:
      folders.isPending ||
      removal.target !== null ||
      removal.isPending ||
      createDialog.open ||
      folders.folderWarningDialog.open,
    onDropFiles: folders.openDropped,
  });
  const welcomeVisible = !isRestoringSession && Boolean(project.data && !project.data.activeFolder);
  usePruneMissingProjects({
    api,
    enabled: welcomeVisible,
    hasRecentProjects: (project.data?.projects.length ?? 0) > 0,
    lifecycle,
    paused: folders.isPending || removal.target !== null || removal.isPending,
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
        <div className="flex h-full flex-col overflow-y-auto px-6 py-10">
          <main className="@container my-auto flex w-full flex-col items-center">
            {/* The mark is a lockup, not a paragraph: tight SVG viewBox removes
             * asymmetric left/right padding and cap/baseline trimming levels
             * both halves cleanly over the tagline below. */}
            <div className="flex w-full max-w-2xl flex-col items-center text-center">
              <div className="flex items-center gap-2">
                <Logo
                  aria-hidden="true"
                  className="h-5 w-auto shrink-0"
                  strokeScale={1.1}
                  viewBox="88 47 352 392"
                />
                <h1 className="brand-wordmark text-display leading-none [text-box:trim-both_cap_alphabetic]">
                  StashBase
                </h1>
              </div>
              <p className="mt-2.5 text-body leading-relaxed text-muted-foreground">
                Where your agent can search and work with your files.
              </p>
            </div>

            <section aria-label="Choose a project" className="mt-9 w-full max-w-5xl">
              <div className="grid grid-cols-1 gap-6 @min-[44rem]:grid-cols-2">
                <div className="flex min-w-0 flex-col">
                  <div className="mb-2.5 flex h-7 items-center pl-1">
                    <h2 className="text-body font-medium text-muted-foreground">Start a project</h2>
                  </div>
                  <div
                    className={cn(
                      'flex h-[12.5rem] min-w-0 flex-col overflow-hidden border border-border bg-surface-3',
                      shape.card,
                    )}
                  >
                    <ul aria-label="Add a project" className="flex flex-1 flex-col p-2">
                      <li className="flex flex-1">
                        <button
                          aria-label="Open a project"
                          className={cn(
                            'group flex w-full cursor-pointer items-center gap-4 px-3.5 text-left transition-colors duration-fast outline-none hover:bg-hover disabled:pointer-events-none disabled:opacity-50',
                            shape.panel,
                            focusRing(),
                          )}
                          disabled={folders.isPending}
                          onClick={folders.open}
                          type="button"
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              'flex size-10 shrink-0 items-center justify-center bg-foreground text-surface-3 transition-transform duration-fast group-hover:scale-[1.03]',
                              shape.item,
                            )}
                          >
                            {opening ? (
                              <LoaderCircle
                                className="size-5 motion-safe:animate-spin"
                                strokeWidth={1.5}
                              />
                            ) : (
                              <FolderOpen className="size-5" strokeWidth={1.5} />
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-body font-medium text-foreground">
                              Open existing folder
                            </span>
                            <span className="mt-0.5 block truncate text-caption text-muted-foreground">
                              Open as a project to work with your agent.
                            </span>
                          </span>
                        </button>
                      </li>
                      <li aria-hidden="true" className="mx-3.5 border-t border-border/60" />
                      <li className="flex flex-1">
                        <button
                          aria-label="Create a project"
                          className={cn(
                            'group flex w-full cursor-pointer items-center gap-4 px-3.5 text-left transition-colors duration-fast outline-none hover:bg-hover disabled:pointer-events-none disabled:opacity-50',
                            shape.panel,
                            focusRing(),
                          )}
                          disabled={folders.isPending}
                          onClick={folders.create}
                          type="button"
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              'flex size-10 shrink-0 items-center justify-center border border-transparent bg-muted text-foreground/75 transition-[background-color,border-color,color,transform] duration-fast group-hover:scale-[1.03] group-hover:border-border group-hover:bg-surface-3 group-hover:text-foreground',
                              shape.item,
                            )}
                          >
                            <FolderPlus className="size-5" strokeWidth={1.5} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-body font-medium text-foreground">
                              New project
                            </span>
                            <span className="mt-0.5 block truncate text-caption text-muted-foreground">
                              Create a folder with starter agent instructions.
                            </span>
                          </span>
                        </button>
                      </li>
                    </ul>
                  </div>
                </div>

                <RecentProjects
                  folders={folders}
                  homeDirectory={homeDirectory}
                  onRemove={(folderPath) => {
                    reveal.reset();
                    removal.request(folderPath);
                  }}
                  onReveal={(folderPath) => reveal.mutate(folderPath)}
                  projects={recent}
                  projectSync={projectSync}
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

            {templates && (
              <section className="mt-9 w-full max-w-5xl">
                <div className="mb-2.5 flex h-7 items-center justify-between gap-3 pl-1">
                  <h2 className="text-body font-medium text-muted-foreground">Templates</h2>
                  {templatesAction}
                </div>
                {templates}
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
