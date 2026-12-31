/** The Welcome screen's Recent projects column: single-line rows, one shared
 *  right-click and "…" menu per row (Reveal + Remove from recent), and a
 *  header search toggle whenever recent projects exist. */
import { ExternalLink, LoaderCircle, MoreHorizontal, Search, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  DropdownContent,
  DropdownMenu,
  DropdownSeparator,
  DropdownTrigger,
  pointAnchor,
  type DropdownAnchor,
} from '@/components/ui/dropdown';
import { MenuItem } from '@/components/ui/menu-item';
import { Tooltip } from '@/components/ui/tooltip';
import type {
  ProjectSyncRow,
  ProjectSyncRows,
} from '@/features/workspace/application/project-sync';
import {
  displayFolderPath,
  folderName,
  parentFolderPath,
  type RegisteredProject,
} from '@/features/workspace/domain/project';
import type { ProjectEntry } from '@/features/workspace/hooks/use-project-entry';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { useSize } from '@/lib/size-context';
import { cn } from '@/lib/utils';
import { PathTail } from '@/shared/ui/path-tail';
import { holdsTextSelection } from '@/shared/utils/click-intent';

import {
  hasSyncAttention,
  ProjectCloudGlyph,
  ProjectSyncIndicator,
  ProjectSyncSubmenu,
  ProjectSyncTooltip,
} from './project-sync';

/** The row's one menu. Its "…" button opens it beneath itself; a right click
 *  on the row opens the same menu at the pointer. */
interface RowMenu {
  anchor: DropdownAnchor | undefined;
  open: boolean;
}

function RecentRow({
  disabled,
  homeDirectory,
  isOpening,
  member,
  onOpen,
  onRemove,
  onReveal,
  revealLabel,
  sync,
}: {
  disabled: boolean;
  homeDirectory: string;
  isOpening: boolean;
  member: RegisteredProject;
  onOpen(): void;
  onRemove(): void;
  onReveal(): void;
  revealLabel: string;
  sync?: ProjectSyncRow | undefined;
}) {
  const shape = useShape();
  const sizeClasses = useSize();
  const [menu, setMenu] = useState<RowMenu>({ anchor: undefined, open: false });
  const name = folderName(member.path);
  const parentPath = displayFolderPath(parentFolderPath(member.path), homeDirectory);
  const showAttention = hasSyncAttention(sync);

  return (
    <li
      className={cn(
        'group relative min-w-0',
        showAttention && 'grid grid-cols-[fit-content(52%)_1.5rem_minmax(0,1fr)_2.25rem]',
      )}
    >
      <ProjectSyncTooltip row={sync} root={member.path} suppressed={menu.open}>
        <button
          className={cn(
            'flex h-9 w-full cursor-pointer items-center justify-between gap-4 px-3 text-left transition-[background-color,padding] duration-fast outline-none group-hover:bg-hover group-hover:pr-9 group-has-[:focus-visible]:pr-9 disabled:pointer-events-none disabled:opacity-50',
            menu.open && 'bg-hover pr-9',
            showAttention &&
              'col-span-4 col-start-1 row-start-1 grid min-w-0 grid-cols-subgrid gap-0 pr-0 group-hover:pr-0 group-has-[:focus-visible]:pr-0',
            sizeClasses.radius,
            focusRing(),
          )}
          disabled={disabled}
          onClick={(event) => {
            if (holdsTextSelection(event.currentTarget)) return;
            onOpen();
          }}
          onContextMenu={(event) => {
            if (disabled) return;
            event.preventDefault();
            setMenu({ anchor: pointAnchor(event.clientX, event.clientY), open: true });
          }}
          onKeyDown={(event) => {
            if (disabled) return;
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
              event.preventDefault();
              setMenu({ anchor: undefined, open: true });
            }
          }}
          title={sync ? undefined : member.path}
          type="button"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate text-body font-medium text-foreground select-text">
              {name}
            </span>
            {sync && !showAttention && <ProjectCloudGlyph row={sync} />}
            {isOpening && (
              <LoaderCircle
                aria-label="Opening"
                className="size-3.5 shrink-0 motion-safe:animate-spin"
                strokeWidth={1.5}
              />
            )}
          </span>
          <PathTail
            className={cn(
              'max-w-[54%] shrink-0 text-right text-caption text-muted-foreground/70 select-text',
              showAttention && 'col-start-3 max-w-full justify-self-end',
            )}
            path={parentPath}
          />
        </button>
      </ProjectSyncTooltip>
      {sync && showAttention && (
        <ProjectSyncIndicator
          disabled={disabled}
          row={sync}
          root={member.path}
          surface="recent_projects"
          suppressed={menu.open}
          className="z-10 col-start-2 row-start-1 self-center"
        />
      )}
      <DropdownMenu
        disabled={disabled}
        onOpenChange={(open) => setMenu({ anchor: open ? undefined : menu.anchor, open })}
        open={menu.open}
      >
        <DropdownTrigger
          render={
            <button
              aria-label={`Actions for ${name}`}
              className={cn(
                // A bare button rather than ghost: its hover fill would nest a
                // second gray box inside the row's own tint, so hover feedback
                // is ink alone and only press paints a fill.
                'absolute top-1/2 right-2 flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center text-muted-foreground opacity-0 transition-[color,opacity] duration-fast outline-none',
                shape.item,
                // group-has-[:focus-visible], not group-focus-within: a mouse
                // click on the row leaves focus inside it, and focus-within
                // would keep the control standing over an untinted row after
                // the pointer left.
                'group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 data-[popup-open]:opacity-100 pointer-coarse:opacity-100',
                'hover:text-foreground active:bg-hover disabled:pointer-events-none',
                '[&_svg]:size-4 [&_svg]:stroke-[1.5]',
                focusRing(),
              )}
              disabled={disabled}
              type="button"
            >
              <MoreHorizontal aria-hidden="true" />
            </button>
          }
        />
        <DropdownContent
          align={menu.anchor ? 'start' : 'end'}
          {...(menu.anchor ? { anchor: menu.anchor } : {})}
          className="w-52"
        >
          {sync && (
            <>
              <ProjectSyncSubmenu row={sync} surface="recent_projects" />
              <DropdownSeparator />
            </>
          )}
          <MenuItem icon={ExternalLink} label={revealLabel} onSelect={onReveal} />
          <DropdownSeparator />
          <MenuItem destructive icon={Trash2} label="Remove project" onSelect={onRemove} />
        </DropdownContent>
      </DropdownMenu>
    </li>
  );
}

export function RecentProjects({
  folders,
  homeDirectory,
  onRemove,
  onReveal,
  projects,
  projectSync,
  removalPending,
  revealLabel,
}: {
  folders: ProjectEntry;
  homeDirectory: string;
  onRemove(path: string): void;
  onReveal(path: string): void;
  projects: readonly RegisteredProject[];
  projectSync?: ProjectSyncRows | undefined;
  removalPending: boolean;
  revealLabel: string;
}) {
  const [query, setQuery] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const filterField = useRef<HTMLDivElement>(null);

  const hasProjects = projects.length > 0;
  const activeFilter = hasProjects && filterOpen;
  useEffect(() => {
    if (!activeFilter) return;
    filterField.current?.querySelector('input')?.focus();
  }, [activeFilter]);

  const closeFilter = () => {
    setQuery('');
    setFilterOpen(false);
  };

  const normalized = activeFilter ? query.trim().toLowerCase() : '';
  const visible = normalized
    ? projects.filter((member) => {
        const name = folderName(member.path).toLowerCase();
        const displayParent = displayFolderPath(
          parentFolderPath(member.path),
          homeDirectory,
        ).toLowerCase();
        return name.includes(normalized) || displayParent.includes(normalized);
      })
    : projects;

  const shape = useShape();

  return (
    <section aria-label="Recent projects" className="flex min-w-0 flex-col">
      <div className="mb-2.5 flex h-7 items-center justify-between gap-3 pl-1">
        <h2 className="shrink-0 text-body font-medium text-muted-foreground">Recent projects</h2>
        {hasProjects &&
          (activeFilter ? (
            <div
              className={cn(
                'flex h-7 w-48 max-w-[55%] items-center gap-1.5 bg-muted/80 px-2.5 transition-colors duration-fast focus-within:bg-hover',
                shape.item,
              )}
              onBlur={(event) => {
                if (query) return;
                if (event.currentTarget.contains(event.relatedTarget)) return;
                setFilterOpen(false);
              }}
              ref={filterField}
            >
              <Search
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
                strokeWidth={1.75}
              />
              <input
                aria-label="Filter recent projects"
                autoComplete="off"
                className="h-full min-w-0 flex-1 bg-transparent text-caption text-foreground outline-none placeholder:text-muted-foreground/75"
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    closeFilter();
                  }
                }}
                placeholder="Filter recent…"
                spellCheck={false}
                type="text"
                value={query}
              />
              <button
                aria-label="Close filter"
                className={cn(
                  '-mr-0.5 flex size-4 shrink-0 cursor-pointer items-center justify-center text-muted-foreground/70 transition-colors duration-fast outline-none hover:text-foreground',
                  shape.mark,
                  focusRing(),
                )}
                onClick={closeFilter}
                type="button"
              >
                <X aria-hidden="true" className="size-3" strokeWidth={2} />
              </button>
            </div>
          ) : (
            <div className="-mr-1 flex items-center">
              <Tooltip content="Filter recent" side="bottom">
                <Button
                  aria-label="Filter recent"
                  onClick={() => setFilterOpen(true)}
                  size="icon-compact"
                  variant="ghost"
                >
                  <Search aria-hidden="true" />
                </Button>
              </Tooltip>
            </div>
          ))}
      </div>
      <div
        className={cn(
          'flex h-[12.5rem] min-w-0 flex-col overflow-hidden border border-border bg-surface-3',
          shape.card,
        )}
      >
        {projects.length === 0 ? (
          <p className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-body leading-relaxed text-muted-foreground">
            No recent projects yet.
          </p>
        ) : visible.length === 0 ? (
          <p className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-body leading-relaxed text-muted-foreground">
            No matching projects.
          </p>
        ) : (
          <ul
            aria-label="Recent projects"
            className="scroll-fade my-2 flex min-h-0 flex-1 flex-col overflow-y-auto px-2 py-px [--scroll-fade-size:2rem]"
          >
            {visible.map((member) => (
              <RecentRow
                disabled={folders.isPending || removalPending}
                homeDirectory={homeDirectory}
                isOpening={
                  folders.pendingRequest?.kind === 'select' &&
                  folders.pendingRequest.path === member.path
                }
                key={member.path}
                member={member}
                onOpen={() => folders.select(member.path)}
                onRemove={() => onRemove(member.path)}
                onReveal={() => onReveal(member.path)}
                revealLabel={revealLabel}
                sync={projectSync?.get(member.path)}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
