/**
 * The parts every bound-context tile is drawn from: the square itself, the
 * state line under a name, and the remove badge a tile reveals on hover. The
 * draft and the sent row share them, so a tile is one thing in both places.
 */
import { X } from 'lucide-react';

import { Tooltip } from '@/components/ui/tooltip';
import type { ContextStatus } from '@/features/agent/domain/context';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

import { STATUS_WORD } from './mention-widgets';

/** The square every tile shares with `FileThumbnail`: paper, a hairline with
 *  no fill, so the composer and the transcript show through around a glyph
 *  and an image sits on nothing grey. */
export function TileBox({
  children,
  className,
  size,
  title,
}: {
  children: React.ReactNode;
  className?: string;
  size: number;
  title?: string;
}) {
  const shape = useShape();
  return (
    <div
      className={cn(
        'relative shrink-0 overflow-hidden border border-border/50',
        shape.bg,
        className,
      )}
      style={{ height: size, width: size }}
      title={title}
    >
      {children}
    </div>
  );
}

/** State as form under the name: a dot and a word, never a colored tile. */
export function StatusLine({ status }: { status: Exclude<ContextStatus, 'ready'> }) {
  const shape = useShape();
  const alarming = status === 'stale' || status === 'failed';
  return (
    <span
      className={cn(
        'inline-flex items-center justify-center gap-1 text-ui-10 leading-tight font-medium',
        alarming ? 'text-destructive' : 'text-muted-foreground',
      )}
    >
      <span aria-hidden="true" className={cn('size-1.5 shrink-0 bg-current', shape.circle)} />
      {STATUS_WORD[status]}
    </span>
  );
}

/** The remove badge, the composer's own recipe: an inverted ink circle so it
 *  reads cleanly over any tile content in light or dark mode. Stale tiles keep
 *  it visible so the required removal stays obvious without hovering. */
export function RemoveBadge({
  alwaysVisible = false,
  name,
  onRemove,
}: {
  alwaysVisible?: boolean;
  name: string;
  onRemove: () => void;
}) {
  const shape = useShape();
  return (
    <Tooltip content="Remove" side="top">
      <button
        aria-label={`Remove ${name}`}
        className={cn(
          'absolute top-1 right-1 flex h-5 w-5 cursor-pointer items-center justify-center bg-foreground text-background transition-opacity duration-fast outline-none focus-visible:opacity-100',
          alwaysVisible ? 'opacity-100' : 'opacity-0 group-hover/tile:opacity-100',
          shape.circle,
          focusRing(),
        )}
        data-always-visible={alwaysVisible ? 'true' : undefined}
        onClick={(event) => {
          event.stopPropagation();
          onRemove();
        }}
        type="button"
      >
        <X size={12} strokeWidth={2.5} />
      </button>
    </Tooltip>
  );
}
