/** A ready-made project's detail replaces the shelf inside one Gallery frame. */
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { GalleryEntry } from '@/features/gallery/domain/entry';
import { FailureLine } from '@/shared/ui/failure-notice';

import { GalleryEntryPage } from './detail';
import { GalleryIndexRecovery, type GalleryRecovery } from './index-recovery';
import { GalleryShop } from './shop';

export function GalleryOverlay({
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
  entries: readonly GalleryEntry[];
  entry: GalleryEntry | null;
  recovery?: GalleryRecovery | null;
  unavailable?: boolean;
  onBack(): void;
  onClose(): void;
  onCopy(entry: GalleryEntry): void;
  onOpen(entry: GalleryEntry): void;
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
        <GalleryIndexRecovery recovery={recovery} />
        {unavailable && (
          <FailureLine tone="capability">
            This template is no longer available. Choose another template below.
          </FailureLine>
        )}
        {entry ? (
          <GalleryEntryPage
            key={entry.id}
            copying={copying}
            entry={entry}
            onBack={onBack}
            onCopy={onCopy}
            onOpenExternal={onOpenExternal}
          />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <GalleryShop entries={entries} onOpen={onOpen} />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
