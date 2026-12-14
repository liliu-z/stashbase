/**
 * Paper card stacked above the composer showing queued follow-up messages:
 * quiet header with count and collapse toggle; each row offers Send now (→),
 * inline Edit (✎) preserving queue order, and Delete (🗑), plus drag/keyboard
 * reordering.
 */
import { AnimatePresence, Reorder } from 'framer-motion';
import {
  ArrowRight,
  Check,
  ChevronDown,
  Image as ImageIcon,
  Pencil,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { QueuedMessage } from '@/components/ui/input-message';
import { Tooltip } from '@/components/ui/tooltip';
import { FOCUS_RING } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { spring } from '@/lib/springs';
import { useMotionTier } from '@/lib/use-motion-tier';
import { cn } from '@/lib/utils';

export interface QueuedMessagesCardProps {
  items: readonly QueuedMessage[];
  /** Whether a specific queued row can be sent immediately right now. */
  canSendNow: (item: QueuedMessage) => boolean;
  onSendNow: (item: QueuedMessage) => void;
  /** Updates a queued message's text in place without disturbing queue order. */
  onEdit: (item: QueuedMessage, nextText: string) => void;
  onEditingChange?: (editing: boolean) => void;
  onRemove: (item: QueuedMessage) => void;
  onReorder: (next: QueuedMessage[]) => void;
}

const ICON_BUTTON = cn(
  'flex size-6 shrink-0 cursor-pointer items-center justify-center',
  'text-muted-foreground/70 transition-colors duration-fast',
  'hover:bg-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-35',
  'outline-none',
  FOCUS_RING,
);

export function QueuedMessagesCard({
  items,
  canSendNow,
  onSendNow,
  onEdit,
  onEditingChange,
  onRemove,
  onReorder,
}: QueuedMessagesCardProps) {
  const shape = useShape();
  const iconButton = cn(ICON_BUTTON, shape.chip);
  const rowActionButton = cn(iconButton, 'group-hover/qrow:text-muted-foreground');
  const enter = useMotionTier(spring.fast);
  const leave = useMotionTier(spring.fast.exit);
  const [collapsed, setCollapsed] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState('');
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const onEditingChangeRef = useRef(onEditingChange);
  onEditingChangeRef.current = onEditingChange;

  const activeEditingId =
    editingId !== null && items.some((item) => item.id === editingId) ? editingId : null;

  useEffect(() => {
    if (editingId !== null && activeEditingId === null) setEditingId(null);
  }, [activeEditingId, editingId]);

  useEffect(() => {
    onEditingChangeRef.current?.(activeEditingId !== null);
    return () => {
      onEditingChangeRef.current?.(false);
    };
  }, [activeEditingId]);

  useEffect(() => {
    if (!activeEditingId) return;
    const node = editorRef.current;
    if (!node) return;
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  }, [activeEditingId]);

  if (items.length === 0) return null;

  const beginEdit = (item: QueuedMessage) => {
    setCollapsed(false);
    setEditingId(item.id);
    setDraftText(item.text);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setDraftText('');
  };

  const commitEdit = (item: QueuedMessage) => {
    const trimmed = draftText.trim();
    if (trimmed.length === 0 && item.files.length === 0) return;
    if (trimmed !== item.text) onEdit(item, trimmed);
    setEditingId(null);
    setDraftText('');
  };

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
    // Paper like every non-composer card set in the chat: a light hairline
    // and no fill of its own, so the elevated composer stays the focal point.
    <section
      aria-label="Queued messages"
      className={cn('flex flex-col border border-border/50', shape.panel)}
    >
      <div
        className={cn(
          'flex items-center justify-between gap-2 px-3',
          collapsed ? 'py-1.5' : 'pt-2 pb-1',
        )}
      >
        <div className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
          <span className="shrink-0">Queued</span>
          <span className="shrink-0 text-muted-foreground/70 tabular-nums">{items.length}</span>
        </div>
        <button
          aria-expanded={!collapsed}
          aria-label={collapsed ? 'Expand queued messages' : 'Collapse queued messages'}
          className={iconButton}
          onClick={() => {
            if (!collapsed && activeEditingId) cancelEdit();
            setCollapsed((current) => !current);
          }}
          type="button"
        >
          <ChevronDown
            aria-hidden
            className={cn(
              'size-3.5 transition-transform duration-fast',
              collapsed && '-rotate-180',
            )}
            strokeWidth={1.6}
          />
        </button>
      </div>

      {!collapsed && (
        <Reorder.Group
          axis="y"
          className="m-0 flex list-none flex-col gap-0.5 px-1.5 pb-1.5"
          data-im-queue
          onReorder={onReorder}
          values={[...items]}
        >
          <AnimatePresence initial={false}>
            {items.map((item, index) => {
              const fileCount = item.files.length;
              const hasText = item.text.length > 0;
              const label = hasText
                ? item.text
                : `${fileCount} attachment${fileCount === 1 ? '' : 's'}`;
              const sendEnabled = canSendNow(item);
              const isEditing = activeEditingId === item.id;
              const canSave = draftText.trim().length > 0 || fileCount > 0;
              return (
                <Reorder.Item
                  animate={{ opacity: 1, scale: 1 }}
                  aria-label={`Queued message ${index + 1} of ${items.length}: ${label}`}
                  className={cn(
                    'group/qrow flex min-h-7 items-center gap-2 px-1.5 py-1 text-ui-13 outline-none',
                    isEditing
                      ? 'bg-hover/40 select-text'
                      : 'cursor-grab select-none hover:bg-hover/60 active:cursor-grabbing',
                    shape.item,
                    FOCUS_RING,
                  )}
                  dragListener={!isEditing}
                  exit={{ opacity: 0, scale: 0.97, transition: leave }}
                  initial={{ opacity: 0, scale: 0.97 }}
                  key={item.id}
                  layout
                  onDoubleClick={() => {
                    if (!isEditing) beginEdit(item);
                  }}
                  onKeyDown={(event) => {
                    if (isEditing) return;
                    if (event.key === 'Enter' || event.key === 'F2') {
                      event.preventDefault();
                      beginEdit(item);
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
                  tabIndex={isEditing ? -1 : 0}
                  transition={enter}
                  value={item}
                >
                  {fileCount > 0 && (
                    <span className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
                      <ImageIcon aria-hidden className="size-3.5" strokeWidth={1.6} />
                      {hasText && <span className="text-ui-11 tabular-nums">{fileCount}</span>}
                    </span>
                  )}
                  {isEditing ? (
                    <textarea
                      aria-label={`Edit queued message ${index + 1}`}
                      className={cn(
                        'max-h-28 min-h-6 min-w-0 flex-1 resize-none border border-border/70 bg-surface-3 px-2 py-0.5 text-ui-13 leading-snug text-foreground transition-colors duration-fast outline-none focus:border-foreground/30 focus:outline-none focus-visible:outline-none',
                        shape.item,
                      )}
                      onChange={(event) => setDraftText(event.target.value)}
                      onKeyDown={(event) => {
                        event.stopPropagation();
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          cancelEdit();
                        } else if (
                          event.key === 'Enter' &&
                          !event.shiftKey &&
                          !event.nativeEvent.isComposing
                        ) {
                          event.preventDefault();
                          commitEdit(item);
                        }
                      }}
                      onPointerDown={(event) => event.stopPropagation()}
                      ref={editorRef}
                      rows={Math.min(4, Math.max(1, draftText.split('\n').length))}
                      value={draftText}
                    />
                  ) : (
                    <span
                      className={cn(
                        'min-w-0 flex-1 truncate',
                        hasText ? 'text-foreground' : 'text-muted-foreground',
                      )}
                    >
                      {label}
                    </span>
                  )}
                  <div
                    className="flex shrink-0 items-center gap-0.5"
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    {isEditing ? (
                      <>
                        <Tooltip content="Save (Enter)" side="top">
                          <button
                            aria-label="Save queued message"
                            className={iconButton}
                            disabled={!canSave}
                            onClick={(event) => {
                              event.stopPropagation();
                              commitEdit(item);
                            }}
                            type="button"
                          >
                            <Check aria-hidden className="size-3.5" strokeWidth={1.8} />
                          </button>
                        </Tooltip>
                        <Tooltip content="Cancel (Esc)" side="top">
                          <button
                            aria-label="Cancel editing queued message"
                            className={iconButton}
                            onClick={(event) => {
                              event.stopPropagation();
                              cancelEdit();
                            }}
                            type="button"
                          >
                            <X aria-hidden className="size-3.5" strokeWidth={1.8} />
                          </button>
                        </Tooltip>
                      </>
                    ) : (
                      <>
                        <Tooltip
                          content={sendEnabled ? 'Send now' : 'Sends after agent finishes working'}
                          side="top"
                        >
                          <button
                            aria-label={`Send queued message now: ${label}`}
                            className={rowActionButton}
                            disabled={!sendEnabled}
                            onClick={(event) => {
                              event.stopPropagation();
                              onSendNow(item);
                            }}
                            type="button"
                          >
                            <ArrowRight aria-hidden className="size-3.5" strokeWidth={1.6} />
                          </button>
                        </Tooltip>
                        <Tooltip content="Edit" side="top">
                          <button
                            aria-label={`Edit queued message: ${label}`}
                            className={rowActionButton}
                            onClick={(event) => {
                              event.stopPropagation();
                              beginEdit(item);
                            }}
                            type="button"
                          >
                            <Pencil aria-hidden className="size-3.5" strokeWidth={1.6} />
                          </button>
                        </Tooltip>
                        <Tooltip content="Delete" side="top">
                          <button
                            aria-label={`Remove queued message: ${label}`}
                            className={rowActionButton}
                            onClick={(event) => {
                              event.stopPropagation();
                              onRemove(item);
                            }}
                            type="button"
                          >
                            <Trash2 aria-hidden className="size-3.5" strokeWidth={1.6} />
                          </button>
                        </Tooltip>
                      </>
                    )}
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
