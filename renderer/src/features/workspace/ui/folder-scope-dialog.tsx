/** Advisory confirmation shown when opening an unregistered broad system/home
 *  directory or an unusually large folder, nudging the reader toward one
 *  focused project folder without hard-blocking their choice. */
import { FolderOpen } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { displayFolderPath, folderName } from '@/features/workspace/domain/project';
import type { FolderWarningDialogView } from '@/features/workspace/hooks/use-project-entry';
import { PathChip } from '@/shared/ui/path-chip';

export interface FolderScopeDialogProps {
  dialog: FolderWarningDialogView;
  homeDirectory: string;
}

export function FolderWarningHeader({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <DialogHeader>
      <span className="mb-1 flex size-8 items-center justify-center rounded-full bg-hover text-foreground">
        <FolderOpen aria-hidden="true" className="size-4" strokeWidth={1.5} />
      </span>
      <DialogTitle>{title}</DialogTitle>
      <DialogDescription>{description}</DialogDescription>
    </DialogHeader>
  );
}

function broadRootTitle(folderPath: string): string {
  const name = folderName(folderPath);
  if (!name || name === '/' || /^[A-Za-z]:\/?$/.test(name)) {
    return 'Open this folder as a project?';
  }
  return `Open ${name} as a project?`;
}

export function FolderScopeDialog({ dialog, homeDirectory }: FolderScopeDialogProps) {
  const { cancel, chooseAnother, failure, folderPath, open, openAnyway, pending, warning } = dialog;
  const displayPath = folderPath ? displayFolderPath(folderPath, homeDirectory) : '';
  const isBroadRoot = warning?.kind === 'broad-root';
  const isSlowFolder = warning?.kind === 'slow-folder';
  const threshold = warning?.kind === 'large-folder' ? warning.entryThreshold : undefined;

  const title = isBroadRoot
    ? broadRootTitle(folderPath ?? '')
    : isSlowFolder
      ? 'This folder is slow to scan or very large'
      : threshold
        ? `This folder has over ${threshold.toLocaleString('en-US')} items`
        : 'Open a large folder as a project?';

  const description = isBroadRoot
    ? 'StashBase works best with one folder per project. Opening a broad folder gives your agent access to unrelated files and can feel slow.'
    : isSlowFolder
      ? 'StashBase works best with one focused folder per project. Opening a large or cloud-synced folder can feel slow and mix unrelated context for your agent.'
      : 'StashBase works best with one folder per project. Opening a very large folder can feel slow and mix unrelated context for your agent.';

  return (
    <Dialog onOpenChange={(next) => !next && !pending && cancel()} open={open}>
      <DialogContent closeDisabled={pending} initialFocus="panel">
        <FolderWarningHeader description={description} title={title} />
        {displayPath && <PathChip path={displayPath} title={folderPath ?? undefined} />}
        {failure && (
          <p className="mt-3 text-caption text-destructive" role="alert">
            {failure}
          </p>
        )}
        <DialogFooter>
          <Button disabled={pending} loading={pending} onClick={openAnyway} variant="tertiary">
            Open anyway
          </Button>
          <Button disabled={pending} onClick={chooseAnother} variant="primary">
            Choose another folder
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
