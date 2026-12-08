/** The Welcome screen's Recent projects column: single-line rows, a hover
 *  remove button (`X`) that removes from the recent list without deleting
 *  files, and a compact filter once the list grows past the five visible rows. */
import { LoaderCircle, Search, X } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { InputField, InputGroup } from '@/components/ui/input-group';
import { Tooltip } from '@/components/ui/tooltip';
import {
  displayFolderPath,
  folderName,
  parentFolderPath,
  type RegisteredProject,
} from '@/features/workspace/domain/project';
import type { ProjectEntry } from '@/features/workspace/hooks/use-project-entry';
import { focusRing } from '@/lib/focus-ring';
import { useSize } from '@/lib/size-context';
import { cn } from '@/lib/utils';
import { PathTail } from '@/shared/ui/path-tail';
import { holdsTextSelection } from '@/shared/utils/click-intent';

import { FramedColumn } from './framed-column';

/** Five 2.75rem rows fit before the list scrolls. */
const FILTER_THRESHOLD = 5;

function RecentRow({
  disabled,
  homeDirectory,
  isOpening,
  member,
  onOpen,
  onRemove,
}: {
  disabled: boolean;
  homeDirectory: string;
  isOpening: boolean;
  member: RegisteredProject;
  onOpen(): void;
  onRemove(): void;
}) {
  const sizeClasses = useSize();
  const name = folderName(member.path);

  return (
    <li className="group relative col-span-2 grid grid-cols-subgrid">
      <button
        className={cn(
          'col-span-2 grid h-11 cursor-pointer grid-cols-subgrid items-center pr-11 pl-4 text-left transition-colors duration-fast outline-none group-hover:bg-hover disabled:pointer-events-none disabled:opacity-50',
          sizeClasses.radius,
          focusRing(),
        )}
        disabled={disabled}
        onClick={(event) => {
          if (holdsTextSelection(event.currentTarget)) return;
          onOpen();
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
        <PathTail
          className="text-caption text-muted-foreground select-text"
          path={displayFolderPath(parentFolderPath(member.path), homeDirectory)}
        />
      </button>
      <Tooltip content="Remove from recent" side="left">
        <Button
          aria-label={`Remove ${name} from recent`}
          className={cn(
            'absolute top-1/2 right-2 -translate-y-1/2 opacity-0 transition-opacity duration-fast',
            'group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100',
          )}
          disabled={disabled}
          onClick={onRemove}
          size="icon-compact"
          variant="ghost"
        >
          <X aria-hidden="true" />
        </Button>
      </Tooltip>
    </li>
  );
}

export function RecentProjects({
  folders,
  homeDirectory,
  onRemove,
  projects,
  removalPending,
}: {
  folders: ProjectEntry;
  homeDirectory: string;
  onRemove(path: string): void;
  projects: readonly RegisteredProject[];
  removalPending: boolean;
}) {
  const [query, setQuery] = useState('');

  const filterShown = projects.length > FILTER_THRESHOLD;
  const normalized = filterShown ? query.trim().toLowerCase() : '';
  const visible = normalized
    ? projects.filter((member) => member.path.toLowerCase().includes(normalized))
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
            />
          ))}
        </ul>
      )}
    </FramedColumn>
  );
}
