/** The Welcome screen's Recent projects column: single-line rows, one shared
 *  right-click and "…" menu per row (Reveal + Remove from recent), and a
 *  compact filter once the list grows past the five visible rows. */
import { ExternalLink, LoaderCircle, MoreHorizontal, Search, Trash2, X } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  DropdownContent,
  DropdownMenu,
  DropdownSeparator,
  DropdownTrigger,
  pointAnchor,
  type DropdownAnchor,
} from '@/components/ui/dropdown';
import { InputField, InputGroup } from '@/components/ui/input-group';
import { MenuItem } from '@/components/ui/menu-item';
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

import { FramedColumn } from './framed-column';

/** Five 2.75rem rows fit before the list scrolls. */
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
    <li className="group relative col-span-2 grid grid-cols-subgrid">
      <button
        className={cn(
          'col-span-2 grid h-11 cursor-pointer grid-cols-subgrid items-center pr-12 pl-4 text-left transition-colors duration-fast outline-none group-hover:bg-hover disabled:pointer-events-none disabled:opacity-50',
          menu.open && 'bg-hover',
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
          <span className="min-w-0 truncate text-body font-medium select-text">{name}</span>
          {isOpening && (
            <LoaderCircle
              aria-label="Opening"
              className="size-3.5 shrink-0 motion-safe:animate-spin"
              strokeWidth={1.5}
            />
          )}
        </span>
        <PathTail className="text-caption text-muted-foreground select-text" path={parentPath} />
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
          <MenuItem destructive icon={Trash2} label="Remove from recent" onSelect={onRemove} />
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

  const filterShown = projects.length > FILTER_THRESHOLD;
  const normalized = filterShown ? query.trim().toLowerCase() : '';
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

  const filterControl = filterShown ? (
    <InputGroup className="w-44 shrink-0 gap-0" size="compact">
      <InputField
        action={
          query ? (
            <Button
              aria-label="Clear filter"
              className="size-5"
              onClick={() => setQuery('')}
              size="icon-compact"
              variant="ghost"
            >
              <X aria-hidden="true" />
            </Button>
          ) : undefined
        }
        icon={Search}
        label="Filter recent projects"
        labelHidden
        onChange={setQuery}
        placeholder="Filter recent…"
        resting="outline"
        value={query}
      />
    </InputGroup>
  ) : undefined;

  return (
    <FramedColumn action={filterControl} title="Recent">
      {projects.length === 0 ? (
        <p className="px-4 py-3 text-body leading-relaxed text-muted-foreground">
          Projects you open will appear here.
        </p>
      ) : visible.length === 0 ? (
        <p className="px-4 py-3 text-body leading-relaxed text-muted-foreground">
          No matching projects.
        </p>
      ) : (
        <ul
          aria-label="Recent projects"
          className="scroll-fade grid max-h-[14.25rem] grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 overflow-y-auto p-1 [--scroll-fade-size:1rem]"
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
    </FramedColumn>
  );
}
