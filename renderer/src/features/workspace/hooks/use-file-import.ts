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
import type { WorkspaceRuntime } from '@/features/workspace/application/runtime';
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

export type { ImportConflictDialogState, ImportWarningDialogState };

type PendingImportBatch =
  | {
      readonly kind: 'local';
      readonly parentPath: string;
      readonly sourcePaths: readonly string[];
      readonly conflicts: readonly ImportConflict[];
      readonly warnings: readonly LocalImportWarning[];
    }
  | {
      readonly kind: 'upload';
      readonly parentPath: string;
      readonly files: readonly UploadFile[];
      readonly topLevelEntries: readonly ImportPreflightEntry[];
      readonly conflicts: readonly ImportConflict[];
    };

/** The project lifetime owns an accepted import, including across mode changes. */
export function useFileImport(
  runtime: WorkspaceRuntime,
  api: UploadPort,
  options: { onFilesChanged?: (() => void) | undefined } = {},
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
  const [pendingBatch, setPendingBatch] = useState<PendingImportBatch | null>(null);
  const [warningDialog, setWarningDialog] = useState<ImportWarningDialogState | null>(null);
  const [conflictDialog, setConflictDialog] = useState<ImportConflictDialogState | null>(null);

  const startAbortableSignal = () => AbortSignal.any([runtime.signal, openSignal('import')]);

  const executeUploadBatch = async (files: readonly UploadFile[], parentPath: string) => {
    if (running.current || files.length === 0 || runtime.signal.aborted) return;
    running.current = true;
    const captured = runtime.capture();
    const signal = startAbortableSignal();
    setPending(true);
    setFailure(null);
    setNotice(null);
    setRefusedUploads([]);
    try {
      const result = await api.upload(runtime.scope.folder.path, files, signal, parentPath);
      runtime.accept(captured, () => {
        setRefusedUploads(files.filter((_file, index) => result.refused.includes(index)));
        setRefusedParentPath(parentPath);
      });
    } catch (error) {
      if (!signal.aborted) {
        runtime.accept(captured, () => setFailure(fileImportFailure(error)));
      }
    } finally {
      running.current = false;
      setPending(false);
      if (runtime.accept(captured, () => undefined)) {
        latest.current.onFilesChanged?.();
        await refreshFolderListing(client, runtime.scope.folder.path);
      }
    }
  };

  const executeLocalBatch = async (
    items: readonly LocalImportItemRequest[],
    parentPath: string,
  ) => {
    if (!api.importLocalPaths || running.current || items.length === 0 || runtime.signal.aborted) {
      return;
    }
    running.current = true;
    const captured = runtime.capture();
    const signal = startAbortableSignal();
    setPending(true);
    setFailure(null);
    setNotice(null);
    setRefusedUploads([]);
    try {
      const result = await api.importLocalPaths(
        runtime.scope.folder.path,
        items,
        signal,
        parentPath,
      );
      runtime.accept(captured, () => {
        if (result.skippedSymlinks > 0) {
          const count = result.skippedSymlinks;
          setNotice(`Skipped ${count} symbolic ${count === 1 ? 'link' : 'links'} during import.`);
        }
      });
    } catch (error) {
      if (!signal.aborted) {
        runtime.accept(captured, () => setFailure(fileImportFailure(error)));
      }
    } finally {
      running.current = false;
      setPending(false);
      if (runtime.accept(captured, () => undefined)) {
        latest.current.onFilesChanged?.();
        await refreshFolderListing(client, runtime.scope.folder.path);
      }
    }
  };

  const openConflictDialogFor = (batch: PendingImportBatch) => {
    const conflicts = batch.conflicts;
    const firstConflict = conflicts[0];
    const singleTopLevel =
      firstConflict !== undefined &&
      (batch.kind === 'local'
        ? batch.sourcePaths.length === 1 && conflicts.length === 1
        : batch.topLevelEntries.length === 1 && conflicts.length === 1);
    setPendingBatch(batch);
    setWarningDialog(null);
    setConflictDialog({
      conflicts,
      customName: singleTopLevel ? firstConflict.suggestedName : '',
      error: null,
      mode: singleTopLevel ? 'single' : 'batch',
      open: true,
    });
  };

  const proceedFromPreflight = async (batch: PendingImportBatch) => {
    if (batch.kind === 'local' && batch.warnings.length > 0) {
      setPendingBatch(batch);
      setWarningDialog({ open: true, warnings: batch.warnings });
      return;
    }
    if (batch.conflicts.length > 0) {
      openConflictDialogFor(batch);
      return;
    }
    if (batch.kind === 'local') {
      await executeLocalBatch(
        batch.sourcePaths.map((sourcePath) => ({ sourcePath })),
        batch.parentPath,
      );
    } else {
      await executeUploadBatch(batch.files, batch.parentPath);
    }
  };

  /** Copies files from `<input type="file">` or direct callers into `parentPath`. */
  const importFiles = async (files: readonly File[], parentPath = '') => {
    if (running.current || files.length === 0 || runtime.signal.aborted) return;
    setFailure(null);
    setNotice(null);
    const captured = runtime.capture();

    // When running in Electron, resolve disk paths directly so large/many
    // picked files benefit from the same local preflight and disk staging.
    const resolvePath = api.pathForFile;
    const localPaths =
      resolvePath && api.inspectLocalImport && api.importLocalPaths
        ? files.map((file) => resolvePath(file))
        : null;
    if (localPaths && localPaths.every((entry): entry is string => Boolean(entry))) {
      await inspectAndStartLocalImport(localPaths, parentPath);
      return;
    }

    const uploadFiles: UploadFile[] = files.map((file) => ({ blob: file, name: file.name }));
    const entries: ImportPreflightEntry[] = files.map((file) => ({
      kind: 'file',
      name: file.name,
    }));
    let conflicts: readonly ImportConflict[] = [];
    if (api.preflightUpload) {
      try {
        conflicts = await api.preflightUpload(
          runtime.scope.folder.path,
          entries,
          runtime.signal,
          parentPath,
        );
      } catch (error) {
        if (!runtime.signal.aborted) {
          runtime.accept(captured, () => setFailure(fileImportFailure(error)));
        }
        return;
      }
      if (!runtime.accept(captured, () => undefined)) return;
    }
    await proceedFromPreflight({
      conflicts,
      files: uploadFiles,
      kind: 'upload',
      parentPath,
      topLevelEntries: entries,
    });
  };

  const inspectAndStartLocalImport = async (sourcePaths: readonly string[], parentPath: string) => {
    if (!api.inspectLocalImport || !api.importLocalPaths || sourcePaths.length === 0) return;
    const captured = runtime.capture();
    let inspected;
    try {
      inspected = await api.inspectLocalImport(
        runtime.scope.folder.path,
        sourcePaths,
        runtime.signal,
        parentPath,
      );
    } catch (error) {
      if (!runtime.signal.aborted) {
        runtime.accept(captured, () => setFailure(fileImportFailure(error)));
      }
      return;
    }
    if (!runtime.accept(captured, () => undefined)) return;
    const firstBlocked = inspected.blocked[0];
    if (firstBlocked) {
      setFailure({ message: firstBlocked.message, tone: 'input' });
      return;
    }
    await proceedFromPreflight({
      conflicts: inspected.conflicts,
      kind: 'local',
      parentPath,
      sourcePaths,
      warnings: inspected.warnings,
    });
  };

  /** Imports files and/or folders dropped onto Files. */
  const importDrop = async (dataTransfer: DataTransfer, parentPath = '') => {
    if (running.current || runtime.signal.aborted) return;
    setFailure(null);
    setNotice(null);
    const droppedFiles = Array.from(dataTransfer.files);
    const resolvePath = api.pathForFile;
    const localPaths =
      resolvePath && api.inspectLocalImport && api.importLocalPaths && droppedFiles.length > 0
        ? droppedFiles.map((file) => resolvePath(file))
        : null;
    if (localPaths && localPaths.every((entry): entry is string => Boolean(entry))) {
      await inspectAndStartLocalImport(localPaths, parentPath);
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
        if (!runtime.signal.aborted) {
          runtime.accept(captured, () => setFailure(fileImportFailure(error)));
        }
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
      let conflicts: readonly ImportConflict[] = [];
      if (api.preflightUpload) {
        try {
          conflicts = await api.preflightUpload(
            runtime.scope.folder.path,
            topLevelEntries,
            runtime.signal,
            parentPath,
          );
        } catch (error) {
          if (!runtime.signal.aborted) {
            runtime.accept(captured, () => setFailure(fileImportFailure(error)));
          }
          return;
        }
        if (!runtime.accept(captured, () => undefined)) return;
      }
      await proceedFromPreflight({
        conflicts,
        files: walked,
        kind: 'upload',
        parentPath,
        topLevelEntries,
      });
      return;
    }

    if (droppedFiles.length > 0) {
      await importFiles(droppedFiles, parentPath);
    }
  };

  const cancelWarning = useCallback(() => {
    setWarningDialog(null);
    setPendingBatch(null);
  }, []);

  const confirmWarning = () => {
    const batch = pendingBatch;
    if (!batch || batch.kind !== 'local') return;
    setWarningDialog(null);
    if (batch.conflicts.length > 0) {
      openConflictDialogFor(batch);
      return;
    }
    setPendingBatch(null);
    void executeLocalBatch(
      batch.sourcePaths.map((sourcePath) => ({ sourcePath })),
      batch.parentPath,
    );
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
      const targetName = dialog.customName.trim();
      setConflictDialog(null);
      setPendingBatch(null);
      if (batch.kind === 'local') {
        const sourcePath = batch.sourcePaths[0];
        if (sourcePath) void executeLocalBatch([{ sourcePath, targetName }], batch.parentPath);
      } else {
        const firstConflict = dialog.conflicts[0];
        if (firstConflict) {
          const renamed = renameUploadBatchSingle(batch.files, firstConflict, targetName);
          void executeUploadBatch(renamed, batch.parentPath);
        }
      }
      return;
    }

    setConflictDialog(null);
    setPendingBatch(null);
    if (batch.kind === 'local') {
      void executeLocalBatch(
        batch.sourcePaths.map((sourcePath) => ({ sourcePath })),
        batch.parentPath,
      );
    } else {
      void executeUploadBatch(batch.files, batch.parentPath);
    }
  };

  const cancelImport = useCallback(() => {
    openSignal('import');
  }, [openSignal]);

  const dismissNotice = useCallback(() => setNotice(null), []);

  const retryRefused = () => executeUploadBatch(refusedUploads, refusedParentPath);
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
    retryRefused,
    updateConflictName,
    warningDialog,
  };
}
