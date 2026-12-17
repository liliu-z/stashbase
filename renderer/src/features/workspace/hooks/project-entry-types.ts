import type { FolderScopeWarning } from '@/features/workspace/application/ports';
import type { FailureView } from '@/shared/domain/feature-error';

export interface ProjectModuleOption {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly description: string;
  readonly dir: string;
}

export interface CreateProjectView {
  folderName: string;
  /** The directory the project is created in: the reader's choice, otherwise
   *  where the last project went, otherwise the folder home. */
  location: string | null;
  /** Module IDs checked for assembly into the new project (0, 1, or many). */
  selectedModules: readonly string[];
  /** True when opened from a specific template (copy only that template, no multi-select picker). */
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
  toggleModule(id: string): void;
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
}

export type EntryRequest =
  | { kind: 'open' | 'create' }
  | { kind: 'confirm-open'; path: string }
  | { kind: 'drop'; file: File }
  | { kind: 'select'; path: string };

export interface ProjectEntry {
  failure: string | null;
  isPending: boolean;
  pendingRequest: EntryRequest | null;
  folderWarningDialog: FolderWarningDialogView;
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
