import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DOCUMENT_EXPORT_MESSAGES,
  formatDocumentExportWarnings,
} from '@/features/documents/application/failure-messages';
import type { DocumentExportResult } from '@/features/documents/application/ports';

export function DocumentExportResultDialog({
  onClose,
  onReveal,
  result,
  revealLabel = 'Show in file manager',
}: {
  onClose(): void;
  onReveal?: ((receiptId: string) => void) | undefined;
  result: DocumentExportResult | null;
  revealLabel?: string | undefined;
}) {
  const open = result?.status === 'success' || result?.status === 'failed';
  const warningSummary =
    result?.status === 'success' ? formatDocumentExportWarnings(result.warnings) : null;

  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open={open}>
      <DialogContent initialFocus="panel">
        {result?.status === 'success' && (
          <>
            <DialogHeader className="pr-8">
              <DialogTitle>Document exported</DialogTitle>
              <DialogDescription className="wrap-anywhere">
                Exported {result.name}
                {warningSummary ? ` — ${warningSummary}` : ''}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button onClick={onClose} variant="tertiary">
                Close
              </Button>
              {onReveal && (
                <Button
                  onClick={() => {
                    onReveal(result.receiptId);
                    onClose();
                  }}
                  variant="primary"
                >
                  {revealLabel}
                </Button>
              )}
            </DialogFooter>
          </>
        )}
        {result?.status === 'failed' && (
          <>
            <DialogHeader className="pr-8">
              <DialogTitle>Export failed</DialogTitle>
              <DialogDescription className="wrap-anywhere" role="alert">
                {DOCUMENT_EXPORT_MESSAGES[result.kind]}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button onClick={onClose} variant="primary">
                Close
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
