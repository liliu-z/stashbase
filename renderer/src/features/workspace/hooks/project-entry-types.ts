import type { FolderScopeWarning } from '@/features/workspace/application/ports';
import type { FailureView } from '@/shared/domain/feature-error';

export interface ProjectModuleOption {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly description: string;
  readonly dir: string;
}

export interface GitHubImportView {
  /** Whether the dialog is creating a brand-new starter project or copying a
   *  Gallery entry. Both share the same folder-name and location confirmation. */
  mode: 'create' | 'gallery';
  folderName: string;
  /** The directory the project is created in: the reader's choice, otherwise
   *  where the last project went, otherwise the folder home. */
  location: string | null;
  /** The Gallery entry being copied, or null when creating a new project. */
  source: string | null;
  /** Module IDs checked for assembly into the new project (0, 1, or many). */
  selectedModules: readonly string[];
  nameIssue: string | null;
  failure: FailureView | null;
  canSubmit: boolean;
  pending: boolean;
  url: string;
  retainedPath: string | null;
  existingPath: string | null;
  inputLocked: boolean;
  checkingOutcome: boolean;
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
  | { kind: 'open' | 'create' | 'copy' }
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
  copy(source: { id?: string; repo: string; name: string }): void;
  importDialog: {
    open: boolean;
    request: GitHubImportView;
    close(): void;
  };
}
