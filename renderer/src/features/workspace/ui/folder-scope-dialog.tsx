/** Advisory confirmation shown when opening an unregistered broad system/home
 *  directory or an unusually large folder, nudging the reader toward one
 *  focused project folder without hard-blocking their choice. */
import { FolderOpen } from 'lucide-react';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { displayFolderPath, folderName } from '@/features/workspace/domain/project';
import type { FolderWarningDialogView } from '@/features/workspace/hooks/use-project-entry';
import { PathChip } from '@/shared/ui/path-chip';

export interface FolderScopeDialogProps {
  dialog: FolderWarningDialogView;
  homeDirectory: string;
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
    <ConfirmDialog
      cancelLabel="Open anyway"
      confirmLabel="Choose another folder"
      description={description}
      details={displayPath ? <PathChip path={displayPath} title={folderPath ?? undefined} /> : null}
      failure={failure}
      icon={FolderOpen}
      onCancel={openAnyway}
      onConfirm={chooseAnother}
      onDismiss={cancel}
      open={open}
      pending={pending}
      pendingTarget="cancel"
      title={title}
    />
  );
}
