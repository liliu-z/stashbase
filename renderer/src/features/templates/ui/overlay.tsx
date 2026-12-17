/** A ready-made template's detail replaces the shelf inside one Templates frame. */
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { TemplateEntry } from '@/features/templates/domain/entry';
import { FailureLine } from '@/shared/ui/failure-notice';

import { TemplateEntryPage } from './detail';
import { TemplatesIndexRecovery, type TemplatesRecovery } from './index-recovery';
import { TemplatesShop } from './shop';

export function TemplatesOverlay({
  copying,
  entries,
  entry,
  recovery = null,
  unavailable = false,
  onBack,
  onClose,
  onCopy,
  onOpen,
  onOpenExternal,
  open,
}: {
  copying: boolean;
  entries: readonly TemplateEntry[];
  entry: TemplateEntry | null;
  recovery?: TemplatesRecovery | null;
  unavailable?: boolean;
  onBack(): void;
  onClose(): void;
  onCopy(entry: TemplateEntry): void;
  onOpen(entry: TemplateEntry): void;
  onOpenExternal?: ((href: string) => void) | undefined;
  open: boolean;
}) {
  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open={open}>
      <DialogContent
        className="@container flex h-[min(86vh,46rem)] max-w-[min(94vw,80rem)] flex-col"
        initialFocus="panel"
        width="wide"
      >
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>Templates</DialogTitle>
          <DialogDescription>Use one or more in a new project.</DialogDescription>
        </DialogHeader>
        <TemplatesIndexRecovery recovery={recovery} />
        {unavailable && (
          <FailureLine tone="capability">
            This template is no longer available. Choose another template below.
          </FailureLine>
        )}
        {entry ? (
          <TemplateEntryPage
            key={entry.id}
            copying={copying}
            entry={entry}
            onBack={onBack}
            onCopy={onCopy}
            onOpenExternal={onOpenExternal}
          />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <TemplatesShop entries={entries} onOpen={onOpen} />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
