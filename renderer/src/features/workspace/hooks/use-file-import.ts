/** Coordinates Files import across drag-and-drop and the file picker,
 *  including conflict confirmation, broad/large folder warnings, and cancel. */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';

import { fileImportFailure } from '@/features/workspace/application/failure-messages';
import type {
  ImportConflict,
  ImportPreflightEntry,
  LocalImportItemRequest,
  LocalImportWarning,
  UploadFile,
  UploadPort,
} from '@/features/workspace/application/ports';
import { refreshFolderListing, workspaceQueryKeys } from '@/features/workspace/application/queries';
import type {
  WorkspaceOperationScope,
  WorkspaceRuntime,
} from '@/features/workspace/application/runtime';
import type { WorkspaceListing } from '@/features/workspace/domain/tree';
import type { FailureView } from '@/shared/domain/feature-error';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

import {
  existingSiblingNames,
  renameUploadBatchSingle,
  validateSingleRename,
  walkWebEntry,
  type ImportConflictDialogState,
  type ImportWarningDialogState,
  type WebEntryLike,
} from './file-import-helpers';

export interface FileImportChangeSummary {
  readonly overwrittenFolders?: readonly string[] | undefined;
  readonly paths: readonly string[];
}

export type { ImportConflictDialogState, ImportWarningDialogState };

type ImportSource =
  | { readonly kind: 'local'; readonly sourcePaths: readonly string[] }
  | {
      readonly kind: 'upload';
      readonly files: readonly UploadFile[];
      readonly topLevelEntries: readonly ImportPreflightEntry[];
    };

type PendingImportBatch = ImportSource & {
  readonly parentPath: string;
  readonly conflicts: readonly ImportConflict[];
};

const uploadSource = (files: readonly File[]): ImportSource => ({
  kind: 'upload',
  files: files.map((file) => ({ blob: file, name: file.name })),
  topLevelEntries: files.map((file) => ({ kind: 'file', name: file.name })),
});

/** The project lifetime owns an accepted import, including across mode changes. */
export function useFileImport(
  runtime: WorkspaceRuntime,
  api: UploadPort,
  options: { onFilesChanged?: ((changed?: FileImportChangeSummary) => void) | undefined } = {},
) {
  const client = useQueryClient();
  const latest = useRef(options);
  latest.current = options;
  const running = useRef(false);
  const openSignal = useRequestSignals<'import'>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<FailureView | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refusedUploads, setRefusedUploads] = useState<readonly UploadFile[]>([]);
  const [refusedParentPath, setRefusedParentPath] = useState('');
  const [refusedOverwriteNames, setRefusedOverwriteNames] = useState<readonly string[]>([]);
  const [pendingBatch, setPendingBatch] = useState<PendingImportBatch | null>(null);
  const [warningDialog, setWarningDialog] = useState<ImportWarningDialogState | null>(null);
  const [conflictDialog, setConflictDialog] = useState<ImportConflictDialogState | null>(null);

  const reportFailure = (
    captured: WorkspaceOperationScope,
    error: unknown,
    signal = runtime.signal,
  ) => {
    if (!signal.aborted) runtime.accept(captured, () => setFailure(fileImportFailure(error)));
  };

  const executeBatch = async (
    batch:
      | {
          kind: 'upload';
          files: readonly UploadFile[];
          overwriteNames?: readonly string[];
          overwrittenFolders?: readonly string[];
        }
      | {
          kind: 'local';
          items: readonly LocalImportItemRequest[];
          overwrittenFolders?: readonly string[];
        },
    parentPath: string,
  ) => {
    const entries = batch.kind === 'upload' ? batch.files : batch.items;
    if (running.current || entries.length === 0 || runtime.signal.aborted) return;
    running.current = true;
    const captured = runtime.capture();
    const signal = AbortSignal.any([runtime.signal, openSignal('import')]);
    setPending(true);
    setFailure(null);
    setNotice(null);
    setRefusedUploads([]);
    setRefusedOverwriteNames([]);
    let importedPaths: readonly string[] = [];
    try {
      const folder = runtime.scope.folder.path;
      if (batch.kind === 'upload') {
        const result = batch.overwriteNames?.length
          ? await api.upload(folder, batch.files, signal, parentPath, {
              overwriteNames: batch.overwriteNames,
            })
          : await api.upload(folder, batch.files, signal, parentPath);
        importedPaths = result.paths;
        const refusedFiles = batch.files.filter((_file, index) => result.refused.includes(index));
        const refusedTopNames = new Set(
          refusedFiles.map((file) => (file.name.split('/')[0] ?? file.name).toLowerCase()),
        );
        const nextRefusedOverwrites = (batch.overwriteNames ?? []).filter((name) =>
          refusedTopNames.has(name.toLowerCase()),
        );
        runtime.accept(captured, () => {
          setRefusedUploads(refusedFiles);
          setRefusedParentPath(parentPath);
          setRefusedOverwriteNames(nextRefusedOverwrites);
        });
      } else if (api.importLocalPaths) {
        const result = await api.importLocalPaths(folder, batch.items, signal, parentPath);
        importedPaths = result.paths;
        const count = result.skippedSymlinks;
        if (count > 0) {
          runtime.accept(captured, () => {
            setNotice(`Skipped ${count} symbolic ${count === 1 ? 'link' : 'links'} during import.`);
          });
        }
      }
    } catch (error) {
      reportFailure(captured, error, signal);
    } finally {
      running.current = false;
      setPending(false);
      if (runtime.accept(captured, () => undefined)) {
        const overwrittenFolders = batch.overwrittenFolders ?? [];
        latest.current.onFilesChanged?.(
          importedPaths.length > 0 || overwrittenFolders.length > 0
            ? {
                paths: importedPaths,
                ...(overwrittenFolders.length > 0 ? { overwrittenFolders } : {}),
              }
            : undefined,
        );
        await refreshFolderListing(client, runtime.scope.folder.path);
      }
    }
  };

  const importBatch = (
    batch: PendingImportBatch,
    resolution: { kind: 'rename'; targetName?: string } | { kind: 'replace' } = { kind: 'rename' },
  ) => {
    const prefix = batch.parentPath ? `${batch.parentPath}/` : '';
    if (resolution.kind === 'replace') {
      const overwrittenFolders = batch.conflicts
        .filter((conflict) => conflict.kind === 'folder')
        .map((conflict) => `${prefix}${conflict.name}`);
      if (batch.kind === 'local') {
        const conflictIndices = new Set(batch.conflicts.map((conflict) => conflict.index));
        const items = batch.sourcePaths.map((sourcePath, index) =>
          conflictIndices.has(index) ? { sourcePath, overwrite: true } : { sourcePath },
        );
        return executeBatch({ kind: 'local', items, overwrittenFolders }, batch.parentPath);
      }
      const overwriteNames = batch.conflicts.map((conflict) => conflict.name);
      return executeBatch(
        { kind: 'upload', files: batch.files, overwriteNames, overwrittenFolders },
        batch.parentPath,
      );
    }
    const targetName = resolution.targetName;
    if (batch.kind === 'local') {
      const items = batch.sourcePaths.map((sourcePath) =>
        targetName ? { sourcePath, targetName } : { sourcePath },
      );
      return executeBatch({ kind: 'local', items }, batch.parentPath);
    }
    const first = batch.conflicts[0];
    const files =
      targetName && first ? renameUploadBatchSingle(batch.files, first, targetName) : batch.files;
    return executeBatch({ kind: 'upload', files }, batch.parentPath);
  };

  const openConflictDialogFor = (batch: PendingImportBatch) => {
    const conflicts = batch.conflicts;
    const firstConflict = conflicts[0];
    const entries = batch.kind === 'local' ? batch.sourcePaths : batch.topLevelEntries;
    const singleTopLevel =
      firstConflict !== undefined && conflicts.length === 1 && entries.length === 1;
    const canOverwrite = conflicts.every(
      (conflict) =>
        conflict.canOverwrite !== false &&
        (conflict.existingKind === undefined || conflict.existingKind === conflict.kind),
    );
    setPendingBatch(batch);
    setWarningDialog(null);
    setConflictDialog({
      canOverwrite,
      conflicts,
      customName: singleTopLevel ? firstConflict.suggestedName : '',
      error: null,
      mode: singleTopLevel ? 'single' : 'batch',
      open: true,
    });
  };

  const confirmOrImport = (batch: PendingImportBatch) => {
    if (batch.conflicts.length > 0) {
      openConflictDialogFor(batch);
      return;
    }
    return importBatch(batch);
  };

  const preflight = async (source: ImportSource, parentPath: string) => {
    const captured = runtime.capture();
    const folder = runtime.scope.folder.path;
    let conflicts: readonly ImportConflict[] = [];
    let warnings: readonly LocalImportWarning[] = [];
    try {
      if (source.kind === 'local') {
        if (!api.inspectLocalImport) return;
        const inspected = await api.inspectLocalImport(
          folder,
          source.sourcePaths,
          runtime.signal,
          parentPath,
        );
        const blocked = inspected.blocked[0];
        if (blocked) {
          runtime.accept(captured, () => setFailure({ message: blocked.message, tone: 'input' }));
          return;
        }
        conflicts = inspected.conflicts;
        warnings = inspected.warnings;
      } else if (api.preflightUpload) {
        conflicts = await api.preflightUpload(
          folder,
          source.topLevelEntries,
          runtime.signal,
          parentPath,
        );
      }
    } catch (error) {
      reportFailure(captured, error);
      return;
    }
    if (!runtime.accept(captured, () => undefined)) return;
    const batch = { ...source, conflicts, parentPath };
    if (warnings.length > 0) {
      setPendingBatch(batch);
      setWarningDialog({ open: true, warnings });
      return;
    }
    await confirmOrImport(batch);
  };

  // Use the same disk staging for desktop drops and picker selections.
  const localSource = (files: readonly File[]): ImportSource | null => {
    const resolvePath = api.pathForFile;
    if (!resolvePath || !api.inspectLocalImport || !api.importLocalPaths || files.length === 0)
      return null;
    const sourcePaths = files.map((file) => resolvePath(file));
    return sourcePaths.every((entry): entry is string => Boolean(entry))
      ? { kind: 'local', sourcePaths }
      : null;
  };

  /** Copies files from `<input type="file">` or direct callers into `parentPath`. */
  const importFiles = async (files: readonly File[], parentPath = '') => {
    if (running.current || files.length === 0 || runtime.signal.aborted) return;
    setFailure(null);
    setNotice(null);
    await preflight(localSource(files) ?? uploadSource(files), parentPath);
  };

  /** Imports files and/or folders dropped onto Files. */
  const importDrop = async (dataTransfer: DataTransfer, parentPath = '') => {
    if (running.current || runtime.signal.aborted) return;
    setFailure(null);
    setNotice(null);
    const droppedFiles = Array.from(dataTransfer.files);
    const local = localSource(droppedFiles);
    if (local) {
      await preflight(local, parentPath);
      return;
    }

    // Browser / test fallback using webkitGetAsEntry when disk paths are absent.
    const rawItems = Array.from(dataTransfer.items ?? []);
    const entries: WebEntryLike[] = [];
    for (const item of rawItems) {
      const rawEntry = (item as { webkitGetAsEntry?: () => unknown }).webkitGetAsEntry?.();
      if (rawEntry && typeof rawEntry === 'object') {
        entries.push(rawEntry as WebEntryLike);
      }
    }

    if (entries.some((entry) => entry.isDirectory)) {
      const captured = runtime.capture();
      const walked: UploadFile[] = [];
      const topLevelEntries: ImportPreflightEntry[] = [];
      let unsupportedFolder = false;
      try {
        for (const entry of entries) {
          const name = entry.name?.trim();
          if (entry.isDirectory) {
            if (!entry.createReader) {
              unsupportedFolder = true;
              continue;
            }
            if (name) topLevelEntries.push({ kind: 'folder', name });
            await walkWebEntry(entry, '', walked);
          } else if (entry.isFile) {
            if (name) topLevelEntries.push({ kind: 'file', name });
            await walkWebEntry(entry, '', walked);
          }
        }
      } catch (error) {
        reportFailure(captured, error);
        return;
      }
      if (!runtime.accept(captured, () => undefined)) return;
      if (walked.length === 0) {
        if (unsupportedFolder) {
          setFailure({
            message: 'This folder could not be read here. Try dropping it from the desktop app.',
            tone: 'input',
          });
        }
        return;
      }
      await preflight({ kind: 'upload', files: walked, topLevelEntries }, parentPath);
      return;
    }

    if (droppedFiles.length > 0) {
      await preflight(uploadSource(droppedFiles), parentPath);
    }
  };

  const cancelWarning = useCallback(() => {
    setWarningDialog(null);
    setPendingBatch(null);
  }, []);

  const confirmWarning = () => {
    const batch = pendingBatch;
    if (!batch) return;
    setWarningDialog(null);
    setPendingBatch(null);
    void confirmOrImport(batch);
  };

  const cancelConflict = useCallback(() => {
    setConflictDialog(null);
    setPendingBatch(null);
  }, []);

  const updateConflictName = useCallback(
    (nextName: string) => {
      setConflictDialog((current) => {
        if (!current || current.mode !== 'single') return current;
        const listing = client.getQueryData<WorkspaceListing>(
          workspaceQueryKeys.files(runtime.scope.folder.path),
        );
        const siblings = existingSiblingNames(listing, pendingBatch?.parentPath ?? '');
        return {
          ...current,
          customName: nextName,
          error: validateSingleRename(nextName, siblings),
        };
      });
    },
    [client, pendingBatch?.parentPath, runtime.scope.folder.path],
  );

  const confirmConflict = () => {
    const batch = pendingBatch;
    const dialog = conflictDialog;
    if (!batch || !dialog) return;

    if (dialog.mode === 'single') {
      const listing = client.getQueryData<WorkspaceListing>(
        workspaceQueryKeys.files(runtime.scope.folder.path),
      );
      const siblings = existingSiblingNames(listing, batch.parentPath);
      const validationError = validateSingleRename(dialog.customName, siblings);
      if (validationError) {
        setConflictDialog({ ...dialog, error: validationError });
        return;
      }
    }

    setConflictDialog(null);
    setPendingBatch(null);
    void importBatch(
      batch,
      dialog.mode === 'single'
        ? { kind: 'rename', targetName: dialog.customName.trim() }
        : { kind: 'rename' },
    );
  };

  const replaceConflict = () => {
    const batch = pendingBatch;
    const dialog = conflictDialog;
    if (!batch || !dialog || !dialog.canOverwrite) return;
    setConflictDialog(null);
    setPendingBatch(null);
    void importBatch(batch, { kind: 'replace' });
  };

  const cancelImport = useCallback(() => {
    openSignal('import');
  }, [openSignal]);

  const dismissNotice = useCallback(() => setNotice(null), []);

  const retryRefused = () =>
    executeBatch(
      {
        kind: 'upload',
        files: refusedUploads,
        ...(refusedOverwriteNames.length > 0 ? { overwriteNames: refusedOverwriteNames } : {}),
      },
      refusedParentPath,
    );
  const refused = refusedUploads.map((item) =>
    item.blob instanceof File ? item.blob : new File([item.blob], item.name),
  );

  return {
    cancelConflict,
    cancelImport,
    cancelWarning,
    confirmConflict,
    confirmWarning,
    conflictDialog,
    dismissNotice,
    failure,
    importDrop,
    importFiles,
    notice,
    pending,
    refused,
    replaceConflict,
    retryRefused,
    updateConflictName,
    warningDialog,
  };
}
