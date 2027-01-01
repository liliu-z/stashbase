import type { FolderScopeWarning } from '@/features/workspace/application/ports';
import type { FailureView } from '@/shared/domain/feature-error';

export interface CreateProjectView {
  folderName: string;
  /** The directory the project is created in: the reader's choice, otherwise
   *  where the last project went, otherwise the folder home. */
  location: string | null;
  /** True when opened from a specific template (copy only that template). */
  fromTemplate?: boolean;
  nameIssue: string | null;
  failure: FailureView | null;
  canSubmit: boolean;
  pending: boolean;
  retainedPath: string | null;
  existingPath: string | null;
  inputLocked: boolean;
  cancel(): void;
  chooseLocation(): void;
  setFolderName(next: string): void;
  submit(): void;
  openExisting(): void;
  startAnotherCopy(): void;
}

export interface FolderWarningDialogView {
  open: boolean;
  folderPath: string | null;
  warning: FolderScopeWarning | null;
  failure: string | null;
  pending: boolean;
  cancel(): void;
  chooseAnother(): void;
  openAnyway(): void;
  openSuggested?: ((path: string) => void) | undefined;
}

export type EntryRequest =
  | { kind: 'open' | 'create' }
  | { kind: 'add-module-choose'; moduleId: string }
  | { kind: 'add-module-confirm'; moduleId: string; path: string }
  | { kind: 'confirm-open'; path: string }
  | { kind: 'drop'; file: File }
  | { kind: 'select'; path: string };

export interface ProjectEntry {
  failure: string | null;
  isPending: boolean;
  pendingRequest: EntryRequest | null;
  folderWarningDialog: FolderWarningDialogView;
  addTemplateToFolder(moduleId: string): Promise<'added' | 'cancelled' | 'warning'>;
  create(): void;
  createWithModules(moduleIds: readonly string[], suggestedName?: string): void;
  open(): void;
  openDropped(files: FileList | readonly File[]): void;
  select(path: string): void;
  createDialog: {
    open: boolean;
    request: CreateProjectView;
    close(): void;
  };
}
