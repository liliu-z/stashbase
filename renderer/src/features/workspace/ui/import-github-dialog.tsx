import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { InputField, InputGroup } from '@/components/ui/input-group';
import type { GitHubImportView } from '@/features/workspace/hooks/use-project-entry';
import { FailureNotice } from '@/shared/ui/failure-notice';

export interface ImportGitHubDialogProps {
  import: GitHubImportView;
  onClose(): void;
  open: boolean;
}

/**
 * Create a new local starter project, or make a local copy of a Gallery entry.
 * Both share the same folder-name and location confirmation, inline name
 * validation, conflict recovery, and cancellation rules.
 */
export function ImportGitHubDialog({ import: request, onClose, open }: ImportGitHubDialogProps) {
  const close = () => {
    request.cancel();
    onClose();
  };

  const isCreate = request.mode === 'create';

  return (
    <Dialog onOpenChange={(next) => !next && close()} open={open}>
      <DialogContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (request.canSubmit) request.submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{isCreate ? 'Create a project' : 'Make a copy'}</DialogTitle>
            <DialogDescription>
              {isCreate
                ? 'Create a new local folder ready to shape with your agent.'
                : request.source
                  ? `Copy “${request.source}” to your computer as a new project.`
                  : 'Copy this project to your computer.'}
            </DialogDescription>
          </DialogHeader>
          {/* One group, not two: the group is a proximity row, and a lone field
           * in its own group loses the reveal and reads as static text. */}
          <InputGroup className="w-full" size="compact">
            <InputField
              autoComplete="off"
              disabled={request.inputLocked}
              error={request.nameIssue ?? undefined}
              label={isCreate ? 'Project name' : 'Folder name'}
              onChange={request.setFolderName}
              placeholder={isCreate ? 'My project' : 'repo'}
              resting="filled"
              spellCheck={false}
              value={request.folderName}
            />
            {/* Where the folder is created. The path is chosen in the system
             * picker rather than typed, so the field is read-only and Change…
             * beside it, a button of its own level with the box, edits it. */}
            <div className="flex items-end gap-2">
              <InputField
                className="min-w-0 flex-1"
                disabled={request.inputLocked}
                label="Location"
                onChange={() => {}}
                placeholder="Choose a location"
                readOnly
                resting="filled"
                spellCheck={false}
                title={request.location ?? undefined}
                value={request.location ?? ''}
              />
              <Button
                className="shrink-0"
                disabled={request.inputLocked}
                onClick={request.chooseLocation}
                size="compact"
                type="button"
                variant="tertiary"
              >
                Change…
              </Button>
            </div>
          </InputGroup>
          {request.retainedPath && (
            <p className="m-0 pl-2 text-caption text-muted-foreground">
              Local project: {request.retainedPath}
            </p>
          )}
          {request.failure && <FailureNotice className="m-0 pl-2" failure={request.failure} />}
          <DialogFooter>
            <Button onClick={close} type="button" variant="ghost">
              Cancel
            </Button>
            {(request.retainedPath || request.checkingOutcome) && (
              <Button
                disabled={request.pending}
                onClick={request.startAnotherCopy}
                type="button"
                variant="tertiary"
              >
                {isCreate ? 'Start another project' : 'Start another copy'}
              </Button>
            )}
            {request.existingPath && (
              <Button
                disabled={request.pending}
                onClick={request.openExisting}
                type="button"
                variant="tertiary"
              >
                Open existing folder
              </Button>
            )}
            <Button disabled={!request.canSubmit} loading={request.pending} type="submit">
              {request.retainedPath
                ? 'Open project'
                : request.checkingOutcome
                  ? 'Check result'
                  : isCreate
                    ? 'Create project'
                    : 'Make a copy'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
