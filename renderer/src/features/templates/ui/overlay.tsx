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
  addedDirs,
  copying,
  entries,
  entry,
  failure = null,
  mode = 'create-project',
  recovery = null,
  unavailable = false,
  onBack,
  onClose,
  onCopy,
  onOpen,
  onOpenExternal,
  open,
}: {
  addedDirs?: ReadonlySet<string> | undefined;
  copying: boolean;
  entries: readonly TemplateEntry[];
  entry: TemplateEntry | null;
  failure?: string | null;
  mode?: 'create-project' | 'add-to-project';
  recovery?: TemplatesRecovery | null;
  unavailable?: boolean;
  onBack(): void;
  onClose(): void;
  onCopy(entry: TemplateEntry): void;
  onOpen(entry: TemplateEntry): void;
  onOpenExternal?: ((href: string) => void) | undefined;
  open: boolean;
}) {
  const addingToProject = mode === 'add-to-project';
  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open={open}>
      <DialogContent
        className="@container flex h-[min(86vh,46rem)] max-w-[min(94vw,80rem)] flex-col"
        initialFocus="panel"
        width="wide"
      >
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>Templates</DialogTitle>
          <DialogDescription>
            {addingToProject
              ? 'Add a template to this project.'
              : 'Start a new project from a template.'}
          </DialogDescription>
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
            actionLabel={addingToProject ? 'Add to this project' : 'Use in new project'}
            added={addingToProject && Boolean(addedDirs?.has(entry.dir.toLowerCase()))}
            copying={copying}
            entry={entry}
            failure={failure}
            onBack={onBack}
            onCopy={onCopy}
            onOpenExternal={onOpenExternal}
          />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <TemplatesShop
              addedDirs={addingToProject ? addedDirs : undefined}
              entries={entries}
              onOpen={onOpen}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
