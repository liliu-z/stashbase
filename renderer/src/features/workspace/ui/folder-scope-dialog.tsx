/** Advisory confirmation shown when opening an unregistered broad system/home
 *  directory or an unusually large folder, nudging the reader toward one
 *  focused project folder without hard-blocking their choice. */
import { Folder, FolderOpen } from 'lucide-react';

import { Button } from '@/components/ui/button';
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
  const {
    cancel,
    chooseAnother,
    failure,
    folderPath,
    open,
    openAnyway,
    openSuggested,
    pending,
    warning,
  } = dialog;
  const displayPath = folderPath ? displayFolderPath(folderPath, homeDirectory) : '';
  const isBroadRoot = warning?.kind === 'broad-root';
  const isSlowFolder = warning?.kind === 'slow-folder';
  const threshold = warning?.kind === 'large-folder' ? warning.entryThreshold : undefined;
  const suggestedFolders =
    warning?.kind === 'broad-root' ? (warning.suggestedFolders ?? []) : [];

  const title = isBroadRoot
    ? broadRootTitle(folderPath ?? '')
    : isSlowFolder
      ? 'This folder is slow to scan or very large'
      : threshold
        ? `This folder has over ${threshold.toLocaleString('en-US')} items`
        : 'Open a large folder as a project?';

  const description = isBroadRoot
    ? suggestedFolders.length > 0
      ? 'Opening your whole home folder or drive includes system files and app data. Start with one area like Downloads, Desktop, or Documents instead.'
      : 'StashBase works best with one folder per project. Opening a broad folder gives your agent access to unrelated files and can feel slow.'
    : isSlowFolder
      ? 'StashBase works best with one focused folder per project. Opening a large or cloud-synced folder can feel slow and mix unrelated context for your agent.'
      : 'StashBase works best with one folder per project. Opening a very large folder can feel slow and mix unrelated context for your agent.';

  const details =
    displayPath || (suggestedFolders.length > 0 && openSuggested) ? (
      <div className="flex flex-col gap-3">
        {displayPath && <PathChip path={displayPath} title={folderPath ?? undefined} />}
        {suggestedFolders.length > 0 && openSuggested && (
          <div className="flex flex-col gap-1.5">
            <p className="m-0 text-caption text-muted-foreground">Start with a folder instead:</p>
            <div className="flex flex-wrap gap-2">
              {suggestedFolders.map((folder) => (
                <Button
                  disabled={pending}
                  key={folder.path}
                  leadingIcon={Folder}
                  onClick={() => openSuggested(folder.path)}
                  size="compact"
                  variant="tertiary"
                >
                  {folder.name}
                </Button>
              ))}
            </div>
          </div>
        )}
      </div>
    ) : null;

  return (
    <ConfirmDialog
      cancelLabel="Open anyway"
      confirmLabel="Choose another folder"
      description={description}
      details={details}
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
