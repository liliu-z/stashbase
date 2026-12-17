/**
 * Advisory confirmation shown before automatic background preparation starts
 * when a project contains more than 1,000 unprepared PDF and Word files.
 */
import { FileText } from 'lucide-react';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';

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
    <ConfirmDialog
      cancelLabel="Skip (prepare on demand)"
      confirmLabel="Prepare all in background"
      description="Extracting text from this many files runs in the background and may use noticeable CPU and disk space. If you skip, StashBase will only prepare files when you open or read them."
      icon={FileText}
      onCancel={onSkip}
      onConfirm={onContinue}
      open={open}
      pending={pending}
      title={`Prepare ${formattedCount} PDF and Word files for search?`}
    />
  );
}
