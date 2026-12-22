/** What a window shows before any folder is open: the project's recent
 *  folders, the three ways to add one, and the Templates band the caller
 *  composes in. */
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, FolderOpen, LoaderCircle, Plus } from 'lucide-react';
import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import type {
  ProjectLifecyclePort,
  ProjectRegistryPort,
} from '@/features/workspace/application/ports';
import { projectQuery } from '@/features/workspace/application/queries';
import { folderName, isTemporaryFolderPath } from '@/features/workspace/domain/project';
import { useFolderDrop } from '@/features/workspace/hooks/use-folder-drop';
import type { ProjectEntry } from '@/features/workspace/hooks/use-project-entry';
import { usePruneMissingProjects } from '@/features/workspace/hooks/use-prune-missing-projects';
import { useRemoveFolder } from '@/features/workspace/hooks/use-remove-folder';
import { useRevealFolder } from '@/features/workspace/hooks/use-reveal-folder';
import { focusRing } from '@/lib/focus-ring';
import { useSize } from '@/lib/size-context';
import { cn } from '@/lib/utils';
import { Logo } from '@/shared/brand/logo';
import { FailureLine } from '@/shared/ui/failure-notice';

import { FolderDropOverlay } from './folder-drop-overlay';
import { FramedColumn } from './framed-column';
import { HolidayCardEntry } from './holiday-card';
import newProjectIllustration from './new-project-illustration.webp';
import { RecentProjects } from './recent-projects';
import { RemoveFolderDialog } from './remove-folder-dialog';

export interface ProjectWelcomeProps {
  api: ProjectRegistryPort;
  entry: ProjectEntry;
  /** The Templates band. Composed rather than owned here: the shop is its own
   *  feature, and this screen is only one of the two ways in. */
  templates?: ReactNode;
  isRestoringSession?: boolean;
  lifecycle: ProjectLifecyclePort;
  /** Platform label for revealing a folder in the file manager. */
  revealLabel?: string;
  /** Optional template marked `welcome-card`, featured in Start a project. */
  featuredTemplate?: { readonly id: string; readonly name: string } | null | undefined;
  /** Opens the Create project dialog pre-selected with the featured template. */
  onOpenFeaturedTemplate?: (() => void) | undefined;
}

/** Hand-drawn stationery spot illustration matching the Template covers
 *  (warm golden-ochre folder, cobalt pen, and pine completion mark). */
function NewProjectIllustration() {
  return (
    <img
      alt=""
      aria-hidden="true"
      className="pointer-events-none mr-5 hidden h-[92px] w-[94px] shrink-0 object-contain opacity-[0.82] brightness-[1.03] saturate-[0.72] select-none @min-[24rem]:block"
      decoding="async"
      draggable={false}
      src={newProjectIllustration}
    />
  );
}

export function ProjectWelcome({
  api,
  entry: folders,
  templates,
  isRestoringSession = false,
  lifecycle,
  featuredTemplate = null,
  onOpenFeaturedTemplate,
  revealLabel = 'Show in file manager',
}: ProjectWelcomeProps) {
  const project = useQuery(projectQuery(api));
  const removal = useRemoveFolder(api, lifecycle);
  const reveal = useRevealFolder(api);
  const sizeClasses = useSize();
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
  const featuredUnopened = featuredTemplate
    ? !recent.some(
        (member) => folderName(member.path).toLowerCase() === featuredTemplate.name.toLowerCase(),
      )
    : false;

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
                Set up your workspace once. Reuse it every time.
              </p>
            </div>

            <section aria-label="Choose a project" className="mt-9 w-full max-w-5xl">
              <div className="grid grid-cols-1 gap-5 @min-[44rem]:grid-cols-2">
                <FramedColumn title="Start a project">
                  <ul aria-label="Add a project" className="@container flex flex-1 flex-col">
                    <li className="flex flex-1 flex-col items-stretch justify-between gap-4 px-5 pt-2 pb-4 @min-[24rem]:flex-row @min-[24rem]:items-center @min-[24rem]:gap-6">
                      <div className="min-w-0 flex-1">
                        <Button
                          aria-label="Create a project"
                          disabled={folders.isPending}
                          leadingIcon={Plus}
                          onClick={folders.create}
                          size="compact"
                        >
                          New project
                        </Button>
                        <p className="mt-3 text-caption leading-relaxed text-muted-foreground">
                          Start with a clean setup, then add your files.
                        </p>
                      </div>
                      {featuredTemplate ? (
                        <HolidayCardEntry
                          disabled={folders.isPending}
                          name={featuredTemplate.name}
                          onOpen={onOpenFeaturedTemplate}
                          unopened={featuredUnopened}
                        />
                      ) : (
                        <NewProjectIllustration />
                      )}
                    </li>
                    <li className="px-2 pb-2.5">
                      <div className="mx-3 mb-2 border-t border-border/60" />
                      <button
                        aria-label="Open a project"
                        className={cn(
                          'group flex h-10 w-full cursor-pointer items-center justify-between gap-3 px-3 text-left transition-colors duration-fast outline-none hover:bg-hover disabled:pointer-events-none disabled:opacity-50',
                          sizeClasses.radius,
                          focusRing(),
                        )}
                        disabled={folders.isPending}
                        onClick={folders.open}
                        type="button"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          {opening ? (
                            <LoaderCircle
                              aria-hidden="true"
                              className="size-3.5 shrink-0 text-muted-foreground motion-safe:animate-spin"
                              strokeWidth={1.5}
                            />
                          ) : (
                            <FolderOpen
                              aria-hidden="true"
                              className="size-3.5 shrink-0 text-muted-foreground transition-colors duration-fast group-hover:text-foreground"
                              strokeWidth={1.5}
                            />
                          )}
                          <span className="truncate text-caption font-medium text-foreground">
                            Open existing folder
                          </span>
                          <span className="truncate text-caption text-muted-foreground">
                            or drop here
                          </span>
                        </span>
                        <ChevronRight
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-muted-foreground/60 transition-[color,transform] duration-fast group-hover:translate-x-0.5 group-hover:text-foreground"
                          strokeWidth={1.5}
                        />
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

            {templates && (
              <section className="mt-9 w-full max-w-5xl">
                <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                  <h2 className="text-subtitle font-medium text-foreground">Templates</h2>
                  <p className="text-caption text-muted-foreground">
                    Use one or more in a project.
                  </p>
                </div>
                <div className="mt-3.5">{templates}</div>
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
