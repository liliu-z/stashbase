/**
 * Stacked card directly above the composer showing queued follow-up messages:
 * header with count badge, status hint, and collapse toggle; each row offers
 * Send now (→), Edit (✎), and Delete (🗑), plus drag/keyboard reordering.
 */
import { AnimatePresence, Reorder } from 'framer-motion';
import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Pencil,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';

import type { QueuedMessage } from '@/components/ui/input-message';
import { Tooltip } from '@/components/ui/tooltip';
import { FOCUS_RING } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { spring } from '@/lib/springs';
import { useMotionTier } from '@/lib/use-motion-tier';
import { cn } from '@/lib/utils';

export interface QueuedMessagesCardProps {
  items: readonly QueuedMessage[];
  paused: boolean;
  /** Whether a specific queued row can be sent immediately right now. */
  canSendNow: (item: QueuedMessage) => boolean;
  /** Explicit Resume control when the queue is paused and ready to continue. */
  canResume?: boolean;
  onResume?: () => void;
  onSendNow: (item: QueuedMessage) => void;
  onEdit: (item: QueuedMessage) => void;
  onRemove: (item: QueuedMessage) => void;
  onReorder: (next: QueuedMessage[]) => void;
}

const ACTION_BUTTON = cn(
  'flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md',
  'text-muted-foreground transition-colors duration-fast',
  'hover:bg-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-35',
  'outline-none',
  FOCUS_RING,
);

export function QueuedMessagesCard({
  items,
  paused,
  canSendNow,
  canResume = false,
  onResume,
  onSendNow,
  onEdit,
  onRemove,
  onReorder,
}: QueuedMessagesCardProps) {
  const shape = useShape();
  const enter = useMotionTier(spring.fast);
  const leave = useMotionTier(spring.fast.exit);
  const [collapsed, setCollapsed] = useState(false);

  if (items.length === 0) return null;

  const move = (item: QueuedMessage, direction: -1 | 1) => {
    const from = items.findIndex((entry) => entry.id === item.id);
    const to = from + direction;
    const moving = items[from];
    const displaced = items[to];
    if (!moving || !displaced) return;
    const next = [...items];
    next[from] = displaced;
    next[to] = moving;
    onReorder(next);
  };

  return (
    <section
      aria-label="Queued messages"
      className={cn(
        'flex flex-col border border-border/50 bg-surface-3 shadow-surface-3',
        shape.card,
      )}
    >
      <div className="flex items-center justify-between gap-2 px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-ui-13 font-medium text-foreground">Queued Messages</span>
          <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-hover px-1.5 text-ui-11 font-medium text-foreground/85 tabular-nums">
            {items.length}
          </span>
          <span className="truncate text-ui-12 text-muted-foreground">
            {paused ? 'Paused' : 'Sends after agent finishes working'}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {paused && onResume && (
            <button
              className={cn(
                'cursor-pointer rounded-md px-2 py-0.5 text-ui-12 font-medium text-foreground transition-colors duration-fast',
                'hover:bg-hover disabled:pointer-events-none disabled:opacity-40',
                'outline-none',
                FOCUS_RING,
              )}
              disabled={!canResume}
              onClick={onResume}
              type="button"
            >
              Resume
            </button>
          )}
          <button
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Expand queued messages' : 'Collapse queued messages'}
            className={ACTION_BUTTON}
            onClick={() => setCollapsed((current) => !current)}
            type="button"
          >
            {collapsed ? (
              <ChevronUp aria-hidden className="size-4" strokeWidth={1.75} />
            ) : (
              <ChevronDown aria-hidden className="size-4" strokeWidth={1.75} />
            )}
          </button>
        </div>
      </div>

      {!collapsed && (
        <Reorder.Group
          axis="y"
          className="m-0 flex list-none flex-col gap-0.5 px-2 pb-2"
          data-im-queue
          onReorder={onReorder}
          values={[...items]}
        >
          <AnimatePresence initial={false}>
            {items.map((item, index) => {
              const fileCount = item.files.length;
              const label = item.text || `${fileCount} attachment${fileCount === 1 ? '' : 's'}`;
              const sendEnabled = canSendNow(item);
              return (
                <Reorder.Item
                  animate={{ opacity: 1, scale: 1 }}
                  aria-label={`Queued message ${index + 1} of ${items.length}: ${label}`}
                  className={cn(
                    'flex min-h-8 cursor-grab items-center gap-2 px-2 py-1 text-ui-13 text-foreground/90 outline-none select-none active:cursor-grabbing',
                    'hover:bg-hover/50',
                    shape.item,
                    FOCUS_RING,
                  )}
                  exit={{ opacity: 0, scale: 0.97, transition: leave }}
                  initial={{ opacity: 0, scale: 0.97 }}
                  key={item.id}
                  layout
                  onDoubleClick={() => onEdit(item)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === 'F2') {
                      event.preventDefault();
                      onEdit(item);
                    } else if (event.key === 'Delete' || event.key === 'Backspace') {
                      event.preventDefault();
                      onRemove(item);
                    } else if (
                      event.altKey &&
                      (event.key === 'ArrowUp' || event.key === 'ArrowDown')
                    ) {
                      event.preventDefault();
                      move(item, event.key === 'ArrowUp' ? -1 : 1);
                    }
                  }}
                  tabIndex={0}
                  transition={enter}
                  value={item}
                >
                  {fileCount > 0 && (
                    <span className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
                      <ImageIcon aria-hidden className="size-3.5" strokeWidth={1.75} />
                      {item.text && <span className="text-ui-11 tabular-nums">{fileCount}</span>}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <div
                    className="flex shrink-0 items-center gap-0.5"
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    <Tooltip
                      content={sendEnabled ? 'Send now' : 'Sends after agent finishes working'}
                      side="top"
                    >
                      <button
                        aria-label={`Send queued message now: ${label}`}
                        className={ACTION_BUTTON}
                        disabled={!sendEnabled}
                        onClick={(event) => {
                          event.stopPropagation();
                          onSendNow(item);
                        }}
                        type="button"
                      >
                        <ArrowRight aria-hidden className="size-3.5" strokeWidth={1.75} />
                      </button>
                    </Tooltip>
                    <Tooltip content="Edit" side="top">
                      <button
                        aria-label={`Edit queued message: ${label}`}
                        className={ACTION_BUTTON}
                        onClick={(event) => {
                          event.stopPropagation();
                          onEdit(item);
                        }}
                        type="button"
                      >
                        <Pencil aria-hidden className="size-3.5" strokeWidth={1.75} />
                      </button>
                    </Tooltip>
                    <Tooltip content="Delete" side="top">
                      <button
                        aria-label={`Remove queued message: ${label}`}
                        className={ACTION_BUTTON}
                        onClick={(event) => {
                          event.stopPropagation();
                          onRemove(item);
                        }}
                        type="button"
                      >
                        <Trash2 aria-hidden className="size-3.5" strokeWidth={1.75} />
                      </button>
                    </Tooltip>
                  </div>
                </Reorder.Item>
              );
            })}
          </AnimatePresence>
        </Reorder.Group>
      )}
    </section>
  );
}
