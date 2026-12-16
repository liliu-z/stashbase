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
import type {
  ImportConflictDialogState,
  ImportWarningDialogState,
} from '@/features/workspace/hooks/use-file-import';

import { FolderWarningHeader } from './folder-scope-dialog';

export function ImportConflictDialog({
  dialog,
  onCancel,
  onConfirm,
  onNameChange,
  onReplace,
}: {
  dialog: ImportConflictDialogState | null;
  onCancel: () => void;
  onConfirm: () => void;
  onNameChange: (name: string) => void;
  onReplace: () => void;
}) {
  if (!dialog) return null;
  const first = dialog.conflicts[0];
  if (!first) return null;
  const isSingle = dialog.mode === 'single';
  const existingKind = first.existingKind ?? first.kind;
  const title = isSingle
    ? `A ${existingKind} named “${first.name}” already exists.`
    : dialog.conflicts.length === 1
      ? `“${first.name}” already exists in this folder.`
      : `${dialog.conflicts.length} items already exist in this folder.`;
  const description = isSingle
    ? dialog.canOverwrite
      ? `Replace the existing ${existingKind}, or import it with a different name.`
      : 'Import it with a different name?'
    : dialog.canOverwrite
      ? 'Replace conflicting items, or keep both by importing them with a numbered suffix.'
      : 'Existing files and folders will stay unchanged. Conflicting items will be imported alongside them with a numbered suffix.';

  return (
    <Dialog onOpenChange={(next) => !next && onCancel()} open={dialog.open}>
      <DialogContent initialFocus="panel">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onConfirm();
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          {isSingle ? (
            <div className="mt-3">
              <InputGroup>
                <InputField
                  error={dialog.error ?? undefined}
                  label="New name"
                  onChange={onNameChange}
                  resting="outline"
                  spellCheck={false}
                  value={dialog.customName}
                />
              </InputGroup>
            </div>
          ) : (
            <ul className="mt-3 max-h-40 space-y-1 overflow-y-auto text-caption text-muted-foreground">
              {dialog.conflicts.slice(0, 6).map((conflict) => (
                <li className="truncate" key={`${conflict.index}:${conflict.name}`}>
                  {conflict.name} → {conflict.suggestedName}
                </li>
              ))}
              {dialog.conflicts.length > 6 && <li>and {dialog.conflicts.length - 6} more</li>}
            </ul>
          )}
          <DialogFooter>
            <Button onClick={onCancel} type="button" variant="tertiary">
              Cancel
            </Button>
            {dialog.canOverwrite && (
              <Button
                className="text-destructive destructive-on-accent hover:text-destructive"
                onClick={onReplace}
                type="button"
                variant="secondary"
              >
                Replace
              </Button>
            )}
            <Button
              disabled={isSingle && (Boolean(dialog.error) || !dialog.customName.trim())}
              type="submit"
              variant="primary"
            >
              {isSingle ? 'Import' : 'Keep both'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ImportWarningDialog({
  dialog,
  onCancel,
  onConfirm,
}: {
  dialog: ImportWarningDialogState | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!dialog) return null;
  const first = dialog.warnings[0];
  if (!first) return null;
  const isPersonalBucket = first.kind === 'personal-bucket';
  const isSlow = first.kind === 'slow-folder';
  const title = isPersonalBucket
    ? `Copy all of “${first.name}” into this project?`
    : isSlow
      ? `“${first.name}” is slow to scan or very large`
      : first.entryThreshold
        ? `“${first.name}” has over ${first.entryThreshold.toLocaleString('en-US')} items`
        : `Copy a large folder into this project?`;
  const description = isPersonalBucket
    ? 'Copying a broad personal folder can duplicate unrelated files and take a long time. Consider choosing a more specific subfolder instead.'
    : 'Copying a very large folder into this project may take a long time and use significant disk space. You can cancel while copying.';

  return (
    <Dialog onOpenChange={(next) => !next && onCancel()} open={dialog.open}>
      <DialogContent initialFocus="panel">
        <FolderWarningHeader description={description} title={title} />
        <DialogFooter>
          <Button onClick={onConfirm} type="button" variant="tertiary">
            Import anyway
          </Button>
          <Button onClick={onCancel} type="button" variant="primary">
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
