/** Every capability the Workspace feature asks of the host, and the failure
 *  ladders those requests come back on. Adapters implement these; nothing
 *  named here knows which transport answers. */
import type {
  ProjectFailureKind,
  ProjectRegistrySnapshot,
} from '@/features/workspace/domain/project';
import type { WorkspaceSessionSnapshot } from '@/features/workspace/domain/session';
import type { WorkspaceEntry, WorkspaceListing } from '@/features/workspace/domain/tree';
import {
  featureErrorClass,
  type FeatureError,
  type FeatureFailureKind,
} from '@/shared/domain/feature-error';

type ProjectFolderPickerResult =
  | { status: 'cancelled' }
  | {
      status: 'failed';
      failure: {
        kind: ProjectFailureKind | 'fatal';
        message: string;
      };
    }
  | { status: 'selected'; folderPath: string };

export type ProjectDroppedFolderFailureKind =
  | ProjectFailureKind
  | 'invalid-request'
  | 'not-directory';

type ProjectDroppedFolderResult =
  | {
      status: 'failed';
      failure: {
        kind: ProjectDroppedFolderFailureKind;
        message: string;
      };
    }
  | { status: 'selected'; folderPath: string };

interface SuggestedProjectFolder {
  readonly name: string;
  readonly path: string;
}

export type FolderScopeWarning =
  | { kind: 'broad-root'; suggestedFolders?: readonly SuggestedProjectFolder[] | undefined }
  | { entryThreshold?: number | undefined; kind: 'large-folder' }
  | { kind: 'slow-folder' };

interface ProjectPruneMissingResult {
  readonly removed: readonly string[];
  readonly snapshot: ProjectRegistrySnapshot;
}

export interface ProjectRegistryPort {
  /** Advisory pre-entry scope check for a newly chosen folder. */
  inspectFolder(path: string, signal: AbortSignal): Promise<{ warning: FolderScopeWarning | null }>;
  load(signal: AbortSignal): Promise<ProjectRegistrySnapshot>;
  openFolder(path: string, signal: AbortSignal): Promise<ProjectRegistrySnapshot>;
  /** Removes recent projects confirmed missing on disk and cleans their app state. */
  pruneMissing(signal: AbortSignal): Promise<ProjectPruneMissingResult>;
  removeFolder(path: string, signal: AbortSignal): Promise<ProjectRegistrySnapshot>;
  /** Shows a registered project's folder in the system file manager. */
  revealFolder(path: string, signal: AbortSignal): Promise<void>;
}

interface FolderPickerOptions {
  defaultPath?: string;
}

export interface ProjectFolderPickerPort {
  chooseFolder(options?: FolderPickerOptions): Promise<ProjectFolderPickerResult>;
  resolveDroppedFolder(file: File): Promise<ProjectDroppedFolderResult>;
}

export interface WorkspaceQueryScope {
  cancel(): Promise<void>;
  remove(): void;
}

export interface WorkspaceSessionPort {
  load(): Promise<WorkspaceSessionSnapshot | null>;
  save(snapshot: WorkspaceSessionSnapshot): Promise<void>;
}

export interface ProjectLifecyclePort {
  enterFolder(folderPath: string, signal: AbortSignal): Promise<void>;
  onEnterFolder(
    handler: (folderPath: string, signal: AbortSignal) => Promise<string | null>,
  ): () => void;
  notifyFolderRemoved(folderPath: string): Promise<void>;
  onFolderRemoved(handler: (folderPath: string) => void): () => void;
  onPrepareFolderRemoval(handler: (folderPath: string) => boolean | Promise<boolean>): () => void;
  prepareFolderRemoval(folderPath: string): Promise<boolean>;
  setActiveFolder(folderPath: string | null): Promise<void>;
}

/** The Workbench's hidden-entry visibility. One durable application-level
 *  value, so it is neither folder-scoped nor per window. The server keeps
 *  classification authority: this only asks for eligible hidden entries to be
 *  listed, and never widens what is eligible. */
export interface WorkspacePreferencesPort {
  load(signal: AbortSignal): Promise<boolean>;
  setShowHiddenFiles(next: boolean, signal: AbortSignal): Promise<boolean>;
}

interface AddedProjectModule {
  readonly dir: string;
  readonly moduleId: string;
  readonly updatedFiles: readonly string[];
}

/** Create a starter project folder (or add a template module to an existing
 *  project). The server owns isolated staging, atomic publication, and
 *  registration; this maps refusal codes to reader-facing copy. */
export interface CreateProjectPort {
  /** Where a new project starts: the last used directory while it remains,
   *  otherwise the folder home. */
  location(signal: AbortSignal): Promise<string>;
  /** Why the server would refuse this destination name, or null when usable.
   *  Carried here rather than re-derived in the feature so inline feedback is
   *  the same rule the request will meet. */
  folderNameIssue(name: string): string | null;
  /** Creates a brand-new starter project folder inside `location` (optionally
   *  assembled with pluggable modules) and returns its path. Refuses existing
   *  destinations without overwriting them. */
  create(
    folderName: string,
    location: string,
    signal: AbortSignal,
    modules?: readonly string[],
  ): Promise<string>;
  /** Adds a pluggable template module into an existing project folder (optionally
   *  registering an unregistered local folder on success) without overwriting
   *  existing files. */
  addModule(
    folderPath: string,
    moduleId: string,
    signal: AbortSignal,
    options?: { registerIfNeeded?: boolean },
  ): Promise<AddedProjectModule>;
}

export interface FilesLoadOptions {
  readonly expand?: readonly string[] | undefined;
  readonly shallow?: boolean | undefined;
}

interface WorkspaceDirectoryChildren {
  readonly dir: string;
  readonly files: WorkspaceListing['files'];
  readonly folders: WorkspaceListing['folders'];
  readonly showHiddenFiles: boolean;
}

export interface FilesPort {
  load(
    folderPath: string,
    signal: AbortSignal,
    options?: FilesLoadOptions,
  ): Promise<WorkspaceListing>;
  loadChildren?(
    folderPath: string,
    dir: string,
    signal: AbortSignal,
  ): Promise<WorkspaceDirectoryChildren>;
  reveal(folderPath: string, entryPath: string, signal: AbortSignal): Promise<void>;
  createInteractiveNote(
    folderPath: string,
    parentPath: string,
    signal: AbortSignal,
  ): Promise<{ path: string; entryPath: string }>;
  /** Creates one file or folder under `parentPath` and returns the settled
   *  path: the server may complete a file's extension. */
  createEntry(
    folderPath: string,
    kind: WorkspaceEntry['kind'],
    parentPath: string,
    name: string,
    signal: AbortSignal,
  ): Promise<{ path: string }>;
  /** Gives an entry a new leaf name in its own parent and returns the
   *  settled path. */
  renameEntry(
    folderPath: string,
    entry: WorkspaceEntry,
    name: string,
    signal: AbortSignal,
  ): Promise<{ path: string; linksSkipped?: string[] }>;
  /** Moves a file or folder under its own name into `parentPath`, an existing
   *  folder of the same project (empty for the root), and returns the settled
   *  path. A folder never moves into itself. */
  moveEntry(
    folderPath: string,
    entry: WorkspaceEntry,
    parentPath: string,
    signal: AbortSignal,
  ): Promise<{ path: string; linksSkipped?: string[] }>;
  /** Deletes a file, or a folder with everything inside it, from disk. */
  deleteEntry(folderPath: string, entry: WorkspaceEntry, signal: AbortSignal): Promise<void>;
}

export interface UploadFile {
  readonly blob: Blob;
  /** The file's own name. A name with separators is a dropped folder's
   *  layout, which lands beside existing folders rather than inside them. */
  readonly name: string;
}

export interface UploadResult {
  readonly paths: readonly string[];
  /** Request indices of refused files; successful files must not be retried. */
  readonly refused: readonly number[];
}

export interface ImportPreflightEntry {
  readonly kind: 'file' | 'folder';
  readonly name: string;
}

export interface ImportConflict {
  readonly index: number;
  readonly kind: 'file' | 'folder';
  readonly existingKind?: 'file' | 'folder' | undefined;
  readonly canOverwrite?: boolean | undefined;
  readonly name: string;
  readonly suggestedName: string;
}

interface LocalImportBlockedItem {
  readonly code:
    | 'SELF_CONTAINED_FOLDER'
    | 'SYSTEM_ROOT_FOLDER'
    | 'UNSUPPORTED_ENTRY'
    | 'MISSING_SOURCE';
  readonly message: string;
  readonly name: string;
}

export interface LocalImportWarning {
  readonly entryThreshold?: number | undefined;
  readonly kind: 'personal-bucket' | 'large-folder' | 'slow-folder';
  readonly name: string;
}

export interface LocalImportInspectResult {
  readonly blocked: readonly LocalImportBlockedItem[];
  readonly conflicts: readonly ImportConflict[];
  readonly warnings: readonly LocalImportWarning[];
}

export interface LocalImportItemRequest {
  readonly sourcePath: string;
  readonly targetName?: string | undefined;
  readonly overwrite?: boolean | undefined;
}

interface UploadOptions {
  /** Top-level entry names explicitly approved to replace existing disk targets. */
  readonly overwriteNames?: readonly string[] | undefined;
}

export interface LocalImportResult {
  readonly paths: readonly string[];
  readonly skippedSymlinks: number;
}

export interface UploadPort {
  /** Resolves an OS File from a desktop drop or picker to its disk path when
   *  running inside Electron; returns null for scripted or browser-only Files. */
  pathForFile?(file: File): string | null;
  /** Checks whether incoming top-level names collide with existing entries in
   *  `parentPath` before uploading. */
  preflightUpload?(
    folderPath: string,
    entries: readonly ImportPreflightEntry[],
    signal: AbortSignal,
    parentPath: string,
  ): Promise<readonly ImportConflict[]>;
  /** Inspects desktop local paths for broad-root / large-folder guards,
   *  self-containment, and naming collisions before copying. */
  inspectLocalImport?(
    folderPath: string,
    sourcePaths: readonly string[],
    signal: AbortSignal,
    parentPath: string,
  ): Promise<LocalImportInspectResult>;
  /** Copies desktop local files and folders directly on disk with cancellation
   *  and rollback support. */
  importLocalPaths?(
    folderPath: string,
    items: readonly LocalImportItemRequest[],
    signal: AbortSignal,
    parentPath: string,
  ): Promise<LocalImportResult>;
  /** Imports into one captured project, preserving successful partial
   *  results. Files land in `parentPath`, an existing folder of the project;
   *  the root when empty. */
  upload(
    folderPath: string,
    files: readonly UploadFile[],
    signal: AbortSignal,
    parentPath: string,
    options?: UploadOptions,
  ): Promise<UploadResult>;
}

export type ProjectError = FeatureError;
export const ProjectError = featureErrorClass('ProjectError');

/** The saved-session bridge fails on the workspace ladder like every other
 *  workspace transport: the desktop refused the read or the write, and it
 *  names why in a sentence the reader never sees directly. */
export type WorkspaceSessionError = FeatureError;
export const WorkspaceSessionError = featureErrorClass('WorkspaceSessionError');

/** Files failures add the mutation outcomes the listing never meets: a
 *  name already taken, and a request the server refused as invalid. */
export type FilesOperationFailure =
  | 'companion-links-unreadable'
  | 'conflict'
  | 'entry-in-use'
  | 'entry-missing'
  | 'entry-unsupported'
  | 'move-partial'
  | 'outcome-unknown'
  | 'rejected';

export type FilesFailureKind = FeatureFailureKind<FilesOperationFailure>;

export type FilesError = FeatureError<FilesOperationFailure>;
export const FilesError = featureErrorClass<FilesOperationFailure>('FilesError');

/** Actionable import outcomes, including a receipt that must be resolved
 * before another copy can be attempted. Messages are authored by the adapter. */
export class ProjectImportError extends FilesError {
  constructor(
    message: string,
    readonly outcome: 'conflict' | 'retained' | 'unknown' | 'refused',
    readonly destination: { path: string; directory: boolean } | null = null,
    readonly retainedPath: string | null = null,
  ) {
    super('rejected', message);
  }
}
