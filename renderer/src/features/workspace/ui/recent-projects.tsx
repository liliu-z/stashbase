/** The Welcome screen's Recent projects column: single-line rows, one shared
 *  right-click and "…" menu per row (Reveal + Remove from recent), and a
 *  header search toggle once the list grows past the five visible rows. */
import { ExternalLink, LoaderCircle, MoreHorizontal, Search, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { CommandInput } from '@/components/ui/command-menu';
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

/** Five 2.5rem rows fit before the header search toggle appears. */
const FILTER_THRESHOLD = 5;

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
}: {
  disabled: boolean;
  homeDirectory: string;
  isOpening: boolean;
  member: RegisteredProject;
  onOpen(): void;
  onRemove(): void;
  onReveal(): void;
  revealLabel: string;
}) {
  const shape = useShape();
  const sizeClasses = useSize();
  const [menu, setMenu] = useState<RowMenu>({ anchor: undefined, open: false });
  const name = folderName(member.path);
  const parentPath = displayFolderPath(parentFolderPath(member.path), homeDirectory);

  return (
    <li className="group relative min-w-0">
      <button
        className={cn(
          'flex h-10 w-full cursor-pointer items-center justify-between gap-4 px-3 text-left transition-[background-color,padding] duration-fast outline-none group-hover:bg-hover group-hover:pr-9 group-has-[:focus-visible]:pr-9 disabled:pointer-events-none disabled:opacity-50',
          menu.open && 'bg-hover pr-9',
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
        title={member.path}
        type="button"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-body font-medium text-foreground select-text">
            {name}
          </span>
          {isOpening && (
            <LoaderCircle
              aria-label="Opening"
              className="size-3.5 shrink-0 motion-safe:animate-spin"
              strokeWidth={1.5}
            />
          )}
        </span>
        <PathTail
          className="max-w-[54%] shrink-0 text-right text-caption text-muted-foreground/70 select-text"
          path={parentPath}
        />
      </button>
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
  removalPending,
  revealLabel,
}: {
  folders: ProjectEntry;
  homeDirectory: string;
  onRemove(path: string): void;
  onReveal(path: string): void;
  projects: readonly RegisteredProject[];
  removalPending: boolean;
  revealLabel: string;
}) {
  const [query, setQuery] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const filterField = useRef<HTMLDivElement>(null);

  const filterShown = projects.length > FILTER_THRESHOLD;
  const activeFilter = filterShown && filterOpen;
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

  const headerAction = filterShown ? (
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
  ) : undefined;

  const searchHeader = activeFilter ? (
    <div
      className="[&>div]:h-10 [&>div>svg]:size-3.5"
      onBlur={(event) => {
        if (query) return;
        if (event.currentTarget.contains(event.relatedTarget)) return;
        setFilterOpen(false);
      }}
      ref={filterField}
    >
      <CommandInput
        aria-label="Filter recent projects"
        autoComplete="off"
        className="text-body"
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            closeFilter();
          }
        }}
        placeholder="Filter recent…"
        spellCheck={false}
        trailing={
          <Button
            aria-label="Close filter"
            onClick={closeFilter}
            size="icon-compact"
            variant="ghost"
          >
            <X aria-hidden="true" />
          </Button>
        }
        value={query}
      />
    </div>
  ) : undefined;

  const shape = useShape();

  return (
    <section aria-label="Recent projects" className="flex min-w-0 flex-col">
      <div className="mb-3 flex h-7 items-center justify-between gap-3">
        <h2 className="text-title font-medium tracking-tight text-foreground">Recent projects</h2>
        {!activeFilter && headerAction && (
          <div className="-mr-1 flex items-center">{headerAction}</div>
        )}
      </div>
      <div
        className={cn(
          'flex h-[12.5rem] min-w-0 flex-col overflow-hidden border border-border bg-surface-3',
          shape.card,
        )}
      >
        {searchHeader && <div className="shrink-0 border-b border-border/60">{searchHeader}</div>}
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
            className="scroll-fade flex min-h-0 flex-1 flex-col overflow-y-auto p-2 [--scroll-fade-size:1rem]"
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
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
