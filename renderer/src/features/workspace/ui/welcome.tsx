/** What a window shows before any folder is open: the project's recent
 *  folders, the three ways to add one, and the Gallery band the caller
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
import { isTemporaryFolderPath } from '@/features/workspace/domain/project';
import { useFolderDrop } from '@/features/workspace/hooks/use-folder-drop';
import type { ProjectEntry } from '@/features/workspace/hooks/use-project-entry';
import { useRemoveFolder } from '@/features/workspace/hooks/use-remove-folder';
import { useRevealFolder } from '@/features/workspace/hooks/use-reveal-folder';
import { focusRing } from '@/lib/focus-ring';
import { useSize } from '@/lib/size-context';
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

/** Delicate stationery spot illustration echoing the Template covers' muted
 *  pigments (ochre note, terracotta opening highlight & flow arc, cobalt pen,
 *  and pine completion mark). Reads CSS tokens only for light/dark parity. */
function NewProjectIllustration() {
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none hidden h-[104px] w-[162px] shrink-0 select-none @min-[24rem]:block"
      fill="none"
      viewBox="0 0 180 116"
      xmlns="http://www.w3.org/2000/svg"
    >
      {/* Soft warm ochre backdrop wash */}
      <ellipse cx="94" cy="60" fill="var(--illus-ochre)" fillOpacity="0.08" rx="70" ry="44" />

      {/* Left tilted inspiration note in warm ochre */}
      <g transform="rotate(-7 46 62)">
        <rect
          fill="var(--surface-3)"
          height="58"
          rx="8"
          stroke="var(--illus-ochre)"
          strokeOpacity="0.45"
          strokeWidth="1.2"
          width="48"
          x="16"
          y="30"
        />
        <rect
          fill="var(--illus-ochre)"
          fillOpacity="0.16"
          height="58"
          rx="8"
          width="48"
          x="16"
          y="30"
        />
        <line
          stroke="var(--illus-ochre)"
          strokeLinecap="round"
          strokeOpacity="0.55"
          strokeWidth="2"
          x1="25"
          x2="49"
          y1="44"
          y2="44"
        />
        <line
          stroke="var(--illus-ochre)"
          strokeLinecap="round"
          strokeOpacity="0.38"
          strokeWidth="2"
          x1="25"
          x2="54"
          y1="53"
          y2="53"
        />
        <line
          stroke="var(--illus-ochre)"
          strokeLinecap="round"
          strokeOpacity="0.32"
          strokeWidth="2"
          x1="25"
          x2="44"
          y1="62"
          y2="62"
        />
      </g>

      {/* Terracotta dashed flow arc connecting note to structured folder */}
      <path
        d="M52 25C64 17 78 16 90 21"
        stroke="var(--illus-terracotta)"
        strokeDasharray="3 3"
        strokeLinecap="round"
        strokeOpacity="0.7"
        strokeWidth="1.3"
      />
      <path
        d="M87.5 18.2L91 21.3L86.8 22.8"
        stroke="var(--illus-terracotta)"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity="0.75"
        strokeWidth="1.3"
      />

      {/* Main structured workspace folder card */}
      <path
        d="M60 31C60 26.5817 63.5817 23 68 23H90C92.4 23 94.6 24.1 96 26L100 31H148C152.418 31 156 34.5817 156 39V89C156 93.4183 152.418 97 148 97H68C63.5817 97 60 93.4183 60 89V31Z"
        fill="var(--surface-3)"
        stroke="var(--border)"
        strokeWidth="1.25"
      />
      {/* Soft ochre folder tab tint */}
      <path
        d="M61 31C61 27.134 64.134 24 68 24H89.5C91.6 24 93.5 25 94.8 26.6L99.5 32H61V31Z"
        fill="var(--illus-ochre)"
        fillOpacity="0.16"
      />
      <line
        stroke="var(--border)"
        strokeOpacity="0.7"
        strokeWidth="1"
        x1="61"
        x2="155"
        y1="41"
        y2="41"
      />

      {/* Terracotta highlighted opening line & editorial quote mark */}
      <rect
        fill="var(--illus-terracotta)"
        fillOpacity="0.22"
        height="8"
        rx="4"
        width="54"
        x="71"
        y="49"
      />
      <rect
        fill="var(--illus-terracotta)"
        fillOpacity="0.85"
        height="3"
        rx="1.5"
        width="40"
        x="75"
        y="51.5"
      />
      <circle cx="143" cy="51" fill="var(--illus-terracotta)" fillOpacity="0.7" r="1.8" />
      <circle cx="148" cy="51" fill="var(--illus-terracotta)" fillOpacity="0.7" r="1.8" />

      {/* Structured prose lines */}
      <rect
        fill="var(--foreground)"
        fillOpacity="0.14"
        height="3.2"
        rx="1.6"
        width="62"
        x="71"
        y="64"
      />
      <rect
        fill="var(--foreground)"
        fillOpacity="0.1"
        height="3.2"
        rx="1.6"
        width="48"
        x="71"
        y="72"
      />
      <rect
        fill="var(--foreground)"
        fillOpacity="0.09"
        height="3.2"
        rx="1.6"
        width="34"
        x="71"
        y="80"
      />

      {/* Cobalt-blue fountain pen resting across lower-right */}
      <g transform="rotate(-38 134 72)">
        <rect fill="var(--illus-cobalt)" height="7.5" rx="3.75" width="36" x="120" y="68" />
        {/* Metallic clip & nib */}
        <line
          stroke="var(--surface-3)"
          strokeLinecap="round"
          strokeOpacity="0.85"
          strokeWidth="1.2"
          x1="141"
          x2="151"
          y1="70.2"
          y2="70.2"
        />
        <path
          d="M120 68.4L112 71.75L120 75.1V68.4Z"
          fill="var(--surface-3)"
          stroke="var(--illus-cobalt)"
          strokeLinejoin="round"
          strokeWidth="1.15"
        />
        <circle cx="116.5" cy="71.75" fill="var(--illus-cobalt)" r="0.9" />
      </g>

      {/* Pine-green completion check badge at bottom-right */}
      <rect
        fill="var(--surface-3)"
        height="18"
        rx="6"
        stroke="var(--illus-pine)"
        strokeOpacity="0.55"
        strokeWidth="1.2"
        width="18"
        x="145"
        y="86"
      />
      <rect
        fill="var(--illus-pine)"
        fillOpacity="0.18"
        height="18"
        rx="6"
        width="18"
        x="145"
        y="86"
      />
      <path
        d="M150.2 95.2L152.9 97.8L158 92.4"
        stroke="var(--illus-pine)"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.75"
      />
    </svg>
  );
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
  const sizeClasses = useSize();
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
                    <li className="flex flex-1 items-center justify-between gap-4 px-5 pt-1 pb-5">
                      <div className="min-w-0">
                        <p className="text-subtitle font-medium text-foreground">New project</p>
                        <p className="mt-1 text-caption leading-relaxed text-muted-foreground">
                          Start with a structured folder, ready for chat.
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
                      </div>
                      <NewProjectIllustration />
                    </li>
                    <li className="border-t border-border/60 bg-surface-1/60 p-1.5">
                      <button
                        aria-label="Open a project"
                        className={cn(
                          'group flex h-10 w-full cursor-pointer items-center justify-between gap-3 px-3.5 text-left transition-colors duration-fast outline-none hover:bg-hover disabled:pointer-events-none disabled:opacity-50',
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

            {gallery && (
              <section className="mt-9 w-full max-w-5xl">
                <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                  <h2 className="text-subtitle font-medium text-foreground">Templates</h2>
                  <p className="text-caption text-muted-foreground">
                    Use one on its own, or combine several in a project.
                  </p>
                </div>
                <div className="mt-3.5">{gallery}</div>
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
