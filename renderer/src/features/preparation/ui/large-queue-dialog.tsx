/**
 * Advisory confirmation shown before automatic background preparation starts
 * when a project contains more than 1,000 unprepared PDF and Word files.
 */
import { FileText } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

export interface LargeQueuePreparationDialogProps {
  readonly open: boolean;
  readonly pending: boolean;
  readonly remainingCount: number;
  onContinue(): void;
  onSkip(): void;
}

export function LargeQueuePreparationDialog({
  onContinue,
  onSkip,
  open,
  pending,
  remainingCount,
}: LargeQueuePreparationDialogProps) {
  const formattedCount = remainingCount.toLocaleString('en-US');
  return (
    <Dialog onOpenChange={(next) => !next && !pending && onSkip()} open={open}>
      <DialogContent closeDisabled={pending} initialFocus="panel">
        <DialogHeader>
          <span className="mb-1 flex size-8 items-center justify-center rounded-full bg-hover text-foreground">
            <FileText aria-hidden="true" className="size-4" strokeWidth={1.5} />
          </span>
          <DialogTitle>{`Prepare ${formattedCount} PDF and Word files for search?`}</DialogTitle>
          <DialogDescription>
            Extracting text from this many files runs in the background and may use noticeable CPU
            and disk space. If you skip, StashBase will only prepare files when you open or read
            them.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button disabled={pending} onClick={onSkip} variant="tertiary">
            Skip (prepare on demand)
          </Button>
          <Button disabled={pending} loading={pending} onClick={onContinue} variant="primary">
            Prepare all in background
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
