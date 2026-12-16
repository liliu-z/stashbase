import { useRef, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import type { UploadPort } from '@/features/workspace/application/ports';
import type { WorkspaceRuntime } from '@/features/workspace/application/runtime';
import {
  useFileImport,
  type FileImportChangeSummary,
} from '@/features/workspace/hooks/use-file-import';
import { FailureLine, FailureNotice } from '@/shared/ui/failure-notice';

import { ImportConflictDialog, ImportWarningDialog } from './file-import-dialogs';

/** What the import offers the tree: the file picker, a drop of desktop files
 *  or folders into one of the project's folders, and what the last of them refused. */
export interface FileImportAction {
  disabled: boolean;
  drop(dataTransfer: DataTransfer, parentPath: string): void;
  /** Said by the tree beside its own refusals, so every failure in Files
   *  reads in one place; nothing when the last import refused nothing. */
  refusals?: ReactNode;
  run(): void;
}

/** Desktop files and folders dropped on the Files column copy into the project,
 *  into the folder the tree resolves under the pointer. Chat owns its separate drops. */
export function FileImport({
  api,
  children,
  onFilesChanged,
  runtime,
}: {
  api: UploadPort;
  children: (importAction: FileImportAction) => ReactNode;
  onFilesChanged?: ((changed?: FileImportChangeSummary) => void) | undefined;
  runtime: WorkspaceRuntime;
}) {
  const input = useRef<HTMLInputElement>(null);
  const state = useFileImport(runtime, api, { onFilesChanged });
  const drop = (dataTransfer: DataTransfer, parentPath: string) => {
    void state.importDrop(dataTransfer, parentPath);
  };
  const refusals = (state.failure || state.refused.length > 0 || state.notice) && (
    <>
      {state.failure && <FailureNotice className="px-2 pt-2" failure={state.failure} />}
      {state.notice && (
        <div className="flex items-center justify-between gap-2 px-2 pt-2 text-caption text-muted-foreground">
          <span>{state.notice}</span>
          <Button onClick={state.dismissNotice} size="compact" variant="ghost">
            Dismiss
          </Button>
        </div>
      )}
      {state.refused.length > 0 && (
        <>
          <FailureLine className="px-2 pt-2" tone="input">
            Could not import: {state.refused.map((file) => file.name).join(', ')}
          </FailureLine>
          <Button
            className="mt-2 ml-2"
            disabled={state.pending}
            onClick={() => void state.retryRefused()}
            size="compact"
            variant="tertiary"
          >
            Retry
          </Button>
        </>
      )}
    </>
  );
  return (
    <div role="group" aria-label="Import project files">
      <div className="px-2">
        <input
          aria-label="Choose files to import"
          hidden
          multiple
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            void state.importFiles(files);
          }}
          ref={input}
          type="file"
        />
        <div aria-live="polite" className="text-caption text-muted-foreground">
          {state.pending && (
            <div className="flex items-center justify-between gap-2 py-1">
              <span>Importing…</span>
              <Button onClick={state.cancelImport} size="compact" variant="ghost">
                Cancel
              </Button>
            </div>
          )}
        </div>
      </div>
      {children({
        disabled: state.pending,
        drop,
        refusals,
        run: () => input.current?.click(),
      })}
      <ImportWarningDialog
        dialog={state.warningDialog}
        onCancel={state.cancelWarning}
        onConfirm={state.confirmWarning}
      />
      <ImportConflictDialog
        dialog={state.conflictDialog}
        onCancel={state.cancelConflict}
        onConfirm={state.confirmConflict}
        onNameChange={state.updateConflictName}
        onReplace={state.replaceConflict}
      />
    </div>
  );
}
