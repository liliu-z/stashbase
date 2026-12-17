/** Conflict resolution and large-folder warning dialogs for local file imports. */
import { FolderOpen } from 'lucide-react';
import { useRef } from 'react';

import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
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
  // Keep the last non-null payload across the close transition so DialogContent's
  // exit animation finishes cleanly rather than cutting off mid-fade.
  const retainedRef = useRef<ImportConflictDialogState | null>(null);
  if (dialog) retainedRef.current = dialog;
  const active = dialog ?? retainedRef.current;
  const first = active?.conflicts[0];
  const open = Boolean(dialog?.open && first);
  const isSingle = active?.mode === 'single';
  const existingKind = first ? (first.existingKind ?? first.kind) : 'file';
  const title = !first
    ? ''
    : isSingle
      ? `A ${existingKind} named “${first.name}” already exists.`
      : (active?.conflicts.length ?? 0) === 1
        ? `“${first.name}” already exists in this folder.`
        : `${active?.conflicts.length ?? 0} items already exist in this folder.`;
  const description = !active
    ? ''
    : isSingle
      ? active.canOverwrite
        ? `Replace the existing ${existingKind}, or import it with a different name.`
        : 'Import it with a different name?'
      : active.canOverwrite
        ? 'Replace conflicting items, or keep both by importing them with a numbered suffix.'
        : 'Existing files and folders will stay unchanged. Conflicting items will be imported alongside them with a numbered suffix.';

  return (
    <Dialog onOpenChange={(next) => !next && onCancel()} open={open}>
      <DialogContent initialFocus={isSingle ? 'first' : 'panel'}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onConfirm();
          }}
        >
          <DialogHeader className="pr-8">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          {isSingle ? (
            <div className="mt-3">
              <InputGroup className="w-full">
                <InputField
                  error={active?.error ?? undefined}
                  label="New name"
                  onChange={onNameChange}
                  resting="outline"
                  spellCheck={false}
                  value={active?.customName ?? ''}
                />
              </InputGroup>
            </div>
          ) : (
            <ul className="mt-3 max-h-40 space-y-1 overflow-y-auto text-caption text-muted-foreground">
              {(active?.conflicts ?? []).slice(0, 6).map((conflict) => (
                <li className="truncate" key={`${conflict.index}:${conflict.name}`}>
                  {conflict.name} → {conflict.suggestedName}
                </li>
              ))}
              {(active?.conflicts.length ?? 0) > 6 && (
                <li>and {(active?.conflicts.length ?? 0) - 6} more</li>
              )}
            </ul>
          )}
          <DialogFooter>
            <Button onClick={onCancel} type="button" variant="tertiary">
              Cancel
            </Button>
            {active?.canOverwrite && (
              <Button
                className="text-destructive hover:text-destructive"
                onClick={onReplace}
                type="button"
                variant="tertiary"
              >
                Replace
              </Button>
            )}
            <Button
              disabled={isSingle && (Boolean(active?.error) || !(active?.customName ?? '').trim())}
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
  const retainedRef = useRef<ImportWarningDialogState | null>(null);
  if (dialog) retainedRef.current = dialog;
  const active = dialog ?? retainedRef.current;
  const first = active?.warnings[0];
  const open = Boolean(dialog?.open && first);
  const isPersonalBucket = first?.kind === 'personal-bucket';
  const isSlow = first?.kind === 'slow-folder';
  const title = !first
    ? ''
    : isPersonalBucket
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
    <ConfirmDialog
      cancelLabel="Import anyway"
      confirmLabel="Cancel"
      description={description}
      icon={FolderOpen}
      onCancel={onConfirm}
      onConfirm={onCancel}
      onDismiss={onCancel}
      open={open}
      title={title}
    />
  );
}
