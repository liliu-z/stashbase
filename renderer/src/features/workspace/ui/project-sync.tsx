/** Shared project Sync glyph and menu actions for the two project surfaces. */
import {
  CirclePause,
  Folder,
  CloudCheck,
  CloudOff,
  LoaderCircle,
  TriangleAlert,
  Cloud,
  Play,
  Pause,
  RefreshCw,
  Link,
} from 'lucide-react';
import type { ReactElement } from 'react';

import { MenuItem } from '@/components/ui/menu-item';
import { Tooltip } from '@/components/ui/tooltip';
import type {
  ProjectSyncRow,
  ProjectSyncSurface,
} from '@/features/workspace/application/project-sync';
import { folderName } from '@/features/workspace/domain/project';
import { FOCUS_RING } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

const icons = {
  synced: CloudCheck,
  syncing: LoaderCircle,
  paused: CirclePause,
  offline: CloudOff,
  'needs-attention': TriangleAlert,
} as const;

/** Normal states belong in the project details tooltip, with no reserved column. */
export function hasSyncAttention(row: ProjectSyncRow | undefined): boolean {
  return row?.status === 'paused' || row?.status === 'offline' || row?.status === 'needs-attention';
}

function TooltipText({
  text,
  limit,
  className,
}: {
  text: string;
  limit: number;
  className: string;
}) {
  const characters = Array.from(text);
  if (characters.length <= limit) return <span className={className}>{text}</span>;
  const first = Math.floor(limit / 2);
  const last = limit - first - 1;
  return (
    <>
      <span aria-hidden className={className}>
        {characters.slice(0, first).join('') + '…' + characters.slice(-last).join('')}
      </span>
      <span className="sr-only">{text}</span>
    </>
  );
}

export function ProjectSyncTooltip({
  row,
  root,
  side = 'bottom',
  suppressed = false,
  description,
  children,
}: {
  row?: ProjectSyncRow | undefined;
  root: string;
  side?: 'top' | 'bottom' | 'right' | undefined;
  suppressed?: boolean | undefined;
  description?: string | undefined;
  children: ReactElement;
}) {
  const Icon = row?.status ? icons[row.status] : Folder;
  return (
    <Tooltip
      className="max-w-[min(24rem,calc(100vw_-_2rem))] px-3 py-2 leading-snug"
      side={side}
      disabled={!row}
      description={row ? (description ?? root + '\n' + row.description) : undefined}
      forceOpen={!row || suppressed ? false : undefined}
      nonInteractive
      content={
        row ? (
          <div className="flex flex-col gap-1">
            <TooltipText
              text={folderName(root)}
              limit={72}
              className="line-clamp-3 font-medium wrap-anywhere"
            />
            <TooltipText
              text={root}
              limit={160}
              className="line-clamp-6 wrap-anywhere text-background/75"
            />
            <span className="flex items-start gap-1.5">
              <Icon
                aria-hidden
                className={cn(
                  'mt-px size-3.5 shrink-0',
                  row.status === 'syncing' && 'motion-safe:animate-spin',
                  row.status === 'needs-attention' && 'text-decision',
                )}
                strokeWidth={1.5}
              />
              <span className="min-w-0 wrap-anywhere whitespace-pre-line">{row.description}</span>
            </span>
          </div>
        ) : null
      }
    >
      {children}
    </Tooltip>
  );
}

export function ProjectSyncIndicator({
  row,
  root,
  className,
  disabled,
  onOpen,
  side,
  surface = 'sidebar',
  suppressed,
}: {
  row: ProjectSyncRow;
  root: string;
  className?: string;
  disabled?: boolean;
  onOpen?: () => void;
  side?: 'top' | 'bottom' | 'right' | undefined;
  surface?: ProjectSyncSurface | undefined;
  suppressed?: boolean | undefined;
}) {
  const shape = useShape();
  if (!row.status || !hasSyncAttention(row)) return null;
  const Icon = icons[row.status];
  return (
    <ProjectSyncTooltip
      row={row}
      root={root}
      side={side}
      suppressed={suppressed}
      description={root}
    >
      <button
        aria-label={row.description + ' · ' + row.settingsLabel}
        disabled={disabled}
        className={cn(
          'inline-grid size-6 shrink-0 cursor-pointer place-items-center outline-none hover:bg-hover disabled:pointer-events-none disabled:opacity-50',
          row.status === 'needs-attention' ? 'text-decision' : 'text-muted-foreground',
          FOCUS_RING,
          shape.item,
          className,
        )}
        onClick={(event) => {
          event.stopPropagation();
          event.preventDefault();
          onOpen?.();
          row.open(undefined, surface);
        }}
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
        }}
        type="button"
      >
        <Icon aria-hidden className="size-3.5" strokeWidth={1.5} />
      </button>
    </ProjectSyncTooltip>
  );
}

export function ProjectShareIndicator({
  row,
  surface = 'sidebar',
}: {
  row: ProjectSyncRow;
  surface?: ProjectSyncSurface | undefined;
}) {
  if (!row.shareDescription) return null;
  return (
    <Tooltip content={row.shareDescription} side="bottom" nonInteractive>
      <button
        type="button"
        aria-label={row.shareDescription}
        className="focus-visible:ring-ring inline-grid size-6 shrink-0 cursor-pointer place-items-center text-muted-foreground outline-none hover:bg-hover focus-visible:ring-1"
        onClick={() => row.open('share', surface)}
      >
        <Link aria-hidden className="size-3.5" strokeWidth={1.5} />
      </button>
    </Tooltip>
  );
}

export function ProjectSyncActions({
  row,
  surface = 'sidebar',
}: {
  row: ProjectSyncRow;
  surface?: ProjectSyncSurface | undefined;
}) {
  return (
    <>
      {row.enableLabel && (
        <MenuItem
          icon={Cloud}
          label={row.enableLabel}
          onSelect={() => row.open('publish', surface)}
        />
      )}
      {row.connectLabel && (
        <MenuItem
          icon={Link}
          label={row.connectLabel}
          onSelect={() => row.open('connect', surface)}
        />
      )}
      {row.shareLabel && (
        <MenuItem
          icon={Link}
          label={row.shareLabel}
          {...(row.shareDescription ? { description: row.shareDescription } : {})}
          onSelect={() => row.open('share', surface)}
        />
      )}
      {row.refresh && (
        <MenuItem
          icon={RefreshCw}
          label={row.refresh.label}
          disabled={Boolean(row.pending)}
          onSelect={row.refresh.run}
        />
      )}
      {row.toggle && (
        <MenuItem
          icon={row.status === 'paused' ? Play : Pause}
          label={row.toggle.label}
          disabled={Boolean(row.pending)}
          onSelect={row.toggle.run}
        />
      )}
      <MenuItem
        icon={Cloud}
        label={row.settingsLabel}
        {...(row.manageLabel ? { description: row.manageLabel } : {})}
        onSelect={() => row.open(undefined, surface)}
      />
    </>
  );
}
