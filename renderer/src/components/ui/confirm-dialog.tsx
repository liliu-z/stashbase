/** The dialog that asks before an irreversible action: a question, its
 *  consequence, and two buttons.
 *
 *  Every such dialog in the app is this shape, so the shape is written once —
 *  including the part that is easy to get wrong. A refusal stays INSIDE the
 *  panel rather than closing over the reader's question, and while the action
 *  is in flight neither button, nor the close control, nor a click outside can
 *  take the panel away underneath it. */

'use client';

import { Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { IconComponent } from '@/lib/icon-context';
import { cn } from '@/lib/utils';

interface ConfirmDialogProps {
  /** What the confirm button says. Name the action, not "OK". */
  confirmLabel: string;
  /** @default "Cancel" */
  cancelLabel?: string;
  /** What the action will do, in the reader's terms. */
  description: ReactNode;
  /** Whether the action destroys something. Marks the confirm accordingly. */
  destructive?: boolean;
  /** A mark above the title, for a question whose subject is easier to
   *  recognize than to read. Optional: most questions are carried by their
   *  own words, and a mark on every one of them stops meaning anything. */
  icon?: IconComponent;
  /** Anything the question needs to show between its description and the
   *  buttons — the path about to be deleted, a preview of what is affected. */
  details?: ReactNode;
  /** What the last attempt refused with, or null. Shown in place. */
  failure?: string | null;
  /** Where focus lands on open. Destructive confirmations default to `first`
   *  (Cancel) so Enter cannot immediately confirm; non-destructive confirmations
   *  default to `panel`. */
  initialFocus?: 'first' | 'panel';
  /** Whether the action is in flight. Holds the panel open and disables it. */
  pending?: boolean;
  /** Which button displays the loading spinner while pending. @default "confirm" */
  pendingTarget?: 'confirm' | 'cancel';
  onCancel: () => void;
  onConfirm: () => void;
  /** Called when closed via Escape, backdrop, or close button. Defaults to `onCancel`. */
  onDismiss?: () => void;
  open: boolean;
  title: ReactNode;
}

export function ConfirmDialog({
  cancelLabel = 'Cancel',
  confirmLabel,
  description,
  destructive = false,
  details,
  icon: Icon,
  initialFocus,
  failure = null,
  onCancel,
  onConfirm,
  onDismiss,
  open,
  pending = false,
  pendingTarget = 'confirm',
  title,
}: ConfirmDialogProps) {
  const confirmProps = destructive
    ? {
        className: 'text-destructive destructive-on-accent hover:text-destructive',
        leadingIcon: Trash2,
        variant: 'secondary' as const,
      }
    : { variant: 'primary' as const };
  const handleDismiss = onDismiss ?? onCancel;

  return (
    <Dialog onOpenChange={(next) => !next && !pending && handleDismiss()} open={open}>
      <DialogContent
        closeDisabled={pending}
        initialFocus={initialFocus ?? (destructive ? 'first' : 'panel')}
      >
        <DialogHeader className="pr-8">
          {Icon && (
            <Icon aria-hidden="true" className="mb-1 size-4 text-foreground" strokeWidth={1.5} />
          )}
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {details}
        {/* The kit may not reach `shared/ui`, so this one restates the failure
            line rather than importing it. That boundary is what keeps the
            primitives installable without the application. */}
        {failure && (
          <p
            className={cn(details ? 'mt-3' : 'mt-1', 'text-caption wrap-anywhere text-destructive')}
            role="alert"
          >
            {failure}
          </p>
        )}
        <DialogFooter>
          <Button
            disabled={pending}
            loading={pending && pendingTarget === 'cancel'}
            onClick={onCancel}
            variant="tertiary"
          >
            {cancelLabel}
          </Button>
          <Button
            {...confirmProps}
            disabled={pending}
            loading={pending && pendingTarget === 'confirm'}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
