/**
 * Confirmation dialog for creating a new local project (with 0, 1, or multiple
 * template modules), including inline name validation, conflict recovery, and
 * cancellation.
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
import type { ProjectModuleOption } from '@/features/workspace/hooks/project-entry-types';
import type { CreateProjectView } from '@/features/workspace/hooks/use-project-entry';
import { FOCUS_RING } from '@/lib/focus-ring';
import { useIcon } from '@/lib/icon-context';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { FailureNotice } from '@/shared/ui/failure-notice';

const NO_MODULES: readonly ProjectModuleOption[] = [];

export interface CreateProjectDialogProps {
  request: CreateProjectView;
  modules?: readonly ProjectModuleOption[];
  onClose(): void;
  open: boolean;
}

export function CreateProjectDialog({
  request,
  modules = NO_MODULES,
  onClose,
  open,
}: CreateProjectDialogProps) {
  const CheckIcon = useIcon('check');
  const shape = useShape();
  const close = () => {
    request.cancel();
    onClose();
  };

  const selectedCount = request.selectedModules.length;
  const singleTemplate = Boolean(request.fromTemplate);
  const showTemplates = !singleTemplate && modules.length > 0;

  return (
    <Dialog onOpenChange={(next) => !next && close()} open={open}>
      <DialogContent className="max-w-[460px]">
        <DialogHeader className="pr-8">
          <DialogTitle>Create a project</DialogTitle>
          <DialogDescription>
            {singleTemplate
              ? 'Copy this template into a local folder on your computer.'
              : 'Create a local folder on your computer, with optional templates.'}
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
          {showTemplates && (
            <fieldset className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0">
              <div className="flex items-baseline justify-between gap-2 px-2.5">
                <legend className="p-0 text-body text-muted-foreground">Templates</legend>
                <span
                  className={cn(
                    'text-caption tabular-nums',
                    selectedCount > 0 ? 'font-medium text-foreground' : 'text-muted-foreground',
                  )}
                >
                  {selectedCount === 0
                    ? 'Optional'
                    : selectedCount === 1
                      ? '1 selected'
                      : `${selectedCount} selected`}
                </span>
              </div>
              <div
                className={cn(
                  'flex max-h-52 flex-col divide-y divide-border overflow-y-auto border border-border',
                  shape.panel,
                )}
              >
                {modules.map((mod) => {
                  const checked = request.selectedModules.includes(mod.id);
                  const inputId = `create-project-module-${mod.id}`;
                  return (
                    <label
                      key={mod.id}
                      aria-label={mod.name}
                      className={cn(
                        'group relative flex cursor-pointer items-start gap-3 px-3 py-2.5 transition-colors duration-fast',
                        'has-[:focus-visible]:bg-hover',
                        checked ? 'bg-hover' : 'hover:bg-hover/60',
                        request.inputLocked && 'pointer-events-none opacity-60',
                      )}
                      htmlFor={inputId}
                    >
                      <span className="relative mt-[2px] flex size-4 shrink-0 items-center justify-center">
                        <input
                          checked={checked}
                          className={cn(
                            'peer absolute inset-0 m-0 size-full cursor-pointer appearance-none border transition-colors duration-fast outline-none',
                            shape.mark,
                            checked
                              ? 'border-foreground bg-foreground'
                              : 'border-foreground/30 bg-transparent group-hover:border-foreground/50',
                            FOCUS_RING,
                          )}
                          disabled={request.inputLocked}
                          id={inputId}
                          onChange={() => request.toggleModule(mod.id)}
                          type="checkbox"
                        />
                        <CheckIcon
                          aria-hidden="true"
                          className={cn(
                            'pointer-events-none relative text-background transition-opacity duration-fast',
                            checked ? 'opacity-100' : 'opacity-0',
                          )}
                          size={11}
                          strokeWidth={2.5}
                        />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex items-baseline justify-between gap-2">
                          <span className="truncate text-body font-medium text-foreground">
                            {mod.name}
                          </span>
                          <span className="shrink-0 text-caption text-muted-foreground capitalize">
                            {mod.category}
                          </span>
                        </span>
                        <span className="text-caption leading-snug text-muted-foreground">
                          {mod.description}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}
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
