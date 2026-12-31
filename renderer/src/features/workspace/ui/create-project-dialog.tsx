/**
 * Confirmation dialog for creating a new local project, including inline name
 * validation, conflict recovery, and cancellation.
 */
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
import type { CreateProjectView } from '@/features/workspace/hooks/use-project-entry';
import { FailureNotice } from '@/shared/ui/failure-notice';

export interface CreateProjectDialogProps {
  request: CreateProjectView;
  onClose(): void;
  open: boolean;
}

export function CreateProjectDialog({ request, onClose, open }: CreateProjectDialogProps) {
  const close = () => {
    request.cancel();
    onClose();
  };

  const singleTemplate = Boolean(request.fromTemplate);

  return (
    <Dialog onOpenChange={(next) => !next && close()} open={open}>
      <DialogContent className="max-w-[460px]">
        <DialogHeader className="pr-8">
          <DialogTitle>New project</DialogTitle>
          <DialogDescription>
            {singleTemplate
              ? 'Create a new project folder with this template included.'
              : 'Create a new project folder with starter agent instructions.'}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (request.canSubmit) request.submit();
          }}
        >
          {/* One group, not two: the group is a proximity row, and a lone field
           * in its own group loses the reveal and reads as static text. */}
          <InputGroup className="w-full">
            <InputField
              autoComplete="off"
              disabled={request.inputLocked}
              error={request.nameIssue ?? undefined}
              label="Project name"
              onChange={request.setFolderName}
              placeholder="My project"
              resting="outline"
              spellCheck={false}
              value={request.folderName}
            />
            {/* Where the folder is created. The path is chosen in the system
             * picker rather than typed, so the field is read-only and Change…
             * sits inside its trailing edge as one path-picker control. */}
            <InputField
              action={
                <Button
                  disabled={request.inputLocked}
                  onClick={request.chooseLocation}
                  size="compact"
                  type="button"
                  variant="tertiary"
                >
                  Change…
                </Button>
              }
              disabled={request.inputLocked}
              label="Location"
              onChange={() => {}}
              placeholder="Choose a location"
              readOnly
              resting="outline"
              spellCheck={false}
              title={request.location ?? undefined}
              value={request.location ?? ''}
            />
          </InputGroup>
          {request.retainedPath && (
            <p className="m-0 pl-2.5 text-caption text-muted-foreground">
              Local project: {request.retainedPath}
            </p>
          )}
          {request.failure && <FailureNotice className="m-0 pl-2.5" failure={request.failure} />}
          <DialogFooter className="mt-2">
            <Button onClick={close} type="button" variant="ghost">
              Cancel
            </Button>
            {request.retainedPath && (
              <Button
                disabled={request.pending}
                onClick={request.startAnotherCopy}
                type="button"
                variant="tertiary"
              >
                Start another project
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
              {request.retainedPath ? 'Open project' : 'Create project'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
