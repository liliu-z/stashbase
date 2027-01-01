/** A ready-made template's detail replaces the shelf inside one Templates frame. */
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { splitTemplateShelf, type TemplateEntry } from '@/features/templates/domain/entry';
import { FailureLine } from '@/shared/ui/failure-notice';

import { CustomTemplateAction } from './custom-action';
import { TemplateEntryPage, type TemplateTargetProject } from './detail';
import { TemplatesIndexRecovery, type TemplatesRecovery } from './index-recovery';
import { TemplatesShop } from './shop';

const NO_EXISTING_PROJECTS: readonly TemplateTargetProject[] = [];

export function TemplatesOverlay({
  addedDirs,
  adding = false,
  creating = false,
  entries,
  entry,
  existingProjects = NO_EXISTING_PROJECTS,
  failure = null,
  recovery = null,
  unavailable = false,
  onAddToProject,
  onBack,
  onChooseFolderForTemplate,
  onClose,
  onCreateProject,
  onOpen,
  onOpenExternal,
  open,
}: {
  addedDirs?: ReadonlySet<string> | undefined;
  adding?: boolean;
  creating?: boolean;
  entries: readonly TemplateEntry[];
  entry: TemplateEntry | null;
  existingProjects?: readonly TemplateTargetProject[] | undefined;
  failure?: string | null;
  recovery?: TemplatesRecovery | null;
  unavailable?: boolean;
  onAddToProject?: ((entry: TemplateEntry, projectPath: string) => void) | undefined;
  onBack(): void;
  onChooseFolderForTemplate?: ((entry: TemplateEntry) => void) | undefined;
  onClose(): void;
  onCreateProject(entry: TemplateEntry): void;
  onOpen(entry: TemplateEntry): void;
  onOpenExternal?: ((href: string) => void) | undefined;
  open: boolean;
}) {
  const { customEntry, shelfEntries } = splitTemplateShelf(entries);
  const entryProjects =
    entry && existingProjects.length > 0
      ? existingProjects.map((project) =>
          project.current
            ? { ...project, added: Boolean(addedDirs?.has(entry.dir.toLowerCase())) }
            : project,
        )
      : existingProjects;
  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open={open}>
      <DialogContent
        className={
          entry
            ? '@container flex max-h-[min(84vh,42rem)] max-w-[min(92vw,46rem)] flex-col'
            : '@container flex h-[min(82vh,38rem)] max-w-[min(92vw,52rem)] flex-col'
        }
        initialFocus="panel"
        width="wide"
      >
        <DialogHeader className="shrink-0 pr-8">
          <div className="flex items-center justify-between gap-3">
            <DialogTitle>{entry ? entry.name : 'Templates'}</DialogTitle>
            {!entry && customEntry && (
              <CustomTemplateAction
                added={Boolean(addedDirs?.has(customEntry.dir.toLowerCase()))}
                entry={customEntry}
                onOpen={onOpen}
              />
            )}
          </div>
          <DialogDescription>
            {entry ? entry.description : 'Modular folders with agent instructions.'}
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
            adding={adding}
            creating={creating}
            entry={entry}
            existingProjects={entryProjects}
            failure={failure}
            onAddToProject={onAddToProject}
            onBack={onBack}
            onChooseFolderForTemplate={onChooseFolderForTemplate}
            onCreateProject={onCreateProject}
            onOpenExternal={onOpenExternal}
          />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <TemplatesShop addedDirs={addedDirs} entries={shelfEntries} onOpen={onOpen} />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
