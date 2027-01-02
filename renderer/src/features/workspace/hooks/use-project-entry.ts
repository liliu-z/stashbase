/** A single entry operation keeps source selection, creation, cancellation,
 * and retry state together. Window allocation remains the desktop's authority. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import {
  droppedFolderFailure,
  projectEntryFailure,
  projectFailureMessage,
} from '@/features/workspace/application/failure-messages';
import {
  ProjectImportError,
  type FolderScopeWarning,
  type CreateProjectPort,
  type ProjectFolderPickerPort,
  type ProjectLifecyclePort,
  type ProjectRegistryPort,
} from '@/features/workspace/application/ports';
import { workspaceQueryKeys } from '@/features/workspace/application/queries';
import type { FailureView } from '@/shared/domain/feature-error';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

import type {
  EntryRequest,
  FolderWarningDialogView,
  CreateProjectView,
  ProjectEntry,
} from './project-entry-types';

export type { CreateProjectView, FolderWarningDialogView, ProjectEntry };

type Request = EntryRequest;
type Draft = {
  fromTemplate: boolean;
  modules: readonly string[];
  name: string | null;
  location: string | null;
  path: string | null;
};
const emptyDraft: Draft = {
  fromTemplate: false,
  modules: [],
  name: null,
  location: null,
  path: null,
};
const COPY_LOCATION_KEY = ['project', 'copy-location'] as const;

export interface FolderScopeDecisionEvent {
  outcome: 'shown' | 'open_anyway' | 'choose_another' | 'choose_suggested' | 'cancelled';
  warningKind: FolderScopeWarning['kind'];
}

export type ProjectEntryActionEvent =
  | { kind: 'open_folder'; outcome: 'started' | 'cancelled' }
  | { kind: 'new_project'; outcome: 'started' | 'cancelled' }
  | { kind: 'template_create'; outcome: 'cancelled'; templateId: string };

/** One user operation per window, from creation through workspace readiness.
 * A retained path is a completed creation, so Retry opens it without creating again. */
export function useProjectEntry(
  picker: ProjectFolderPickerPort,
  lifecycle: ProjectLifecyclePort,
  creator: CreateProjectPort,
  inspector?: Pick<ProjectRegistryPort, 'inspectFolder'>,
  onFolderScopeEvent?: (event: FolderScopeDecisionEvent) => void,
  onEntryAction?: (event: ProjectEntryActionEvent) => void,
): ProjectEntry {
  const cache = useQueryClient();
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [folderWarning, setFolderWarning] = useState<{
    path: string;
    pendingModuleId?: string | undefined;
    warning: FolderScopeWarning;
  } | null>(null);
  const [pendingRequest, setPendingRequest] = useState<Request | null>(null);
  const [failure, setFailure] = useState<FailureView | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [retainedFailure, setRetainedFailure] = useState(false);
  const remembered = useQuery({
    queryKey: COPY_LOCATION_KEY,
    queryFn: ({ signal }) => creator.location(signal),
    enabled: dialogOpen,
    retry: false,
  });
  const signalFor = useRequestSignals<'entry'>();
  const operation = useRef<AbortSignal | null>(null);
  const mounted = useRef(true);
  const onEntryActionRef = useRef(onEntryAction);
  onEntryActionRef.current = onEntryAction;
  const openTrackingRef = useRef(false);
  const dialogOpenRef = useRef(false);
  const dialogOriginRef = useRef<
    { kind: 'new_project' } | { kind: 'template'; templateId: string | null } | null
  >(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      operation.current = null;
      mounted.current = false;
    };
  }, []);

  const run = async (
    request: Request,
    currentDraft = draft,
  ): Promise<'added' | 'cancelled' | 'warning' | undefined> => {
    if (operation.current) return 'cancelled';
    const signal = signalFor('entry');
    operation.current = signal;
    setPendingRequest(request);
    setFailure(null);
    setConflict(null);
    setRetainedFailure(false);
    let acquired = request.kind === 'create' ? currentDraft.path : null;
    try {
      let path: string;
      if (request.kind === 'create') {
        if (!acquired) {
          const name = currentDraft.name?.trim() ?? '';
          const location = currentDraft.location ?? remembered.data ?? null;
          if (!name || creator.folderNameIssue(name) || !location) return 'cancelled';
          acquired = currentDraft.modules.length
            ? await creator.create(name, location, signal, currentDraft.modules)
            : await creator.create(name, location, signal);
          void cache.invalidateQueries({ queryKey: COPY_LOCATION_KEY });
          // Even if Cancel won the race with the response, remember committed
          // files. Cancellation stops entry, not ownership of those files.
          if (mounted.current && operation.current === signal)
            setDraft({ ...currentDraft, location, name, path: acquired });
        }
        path = acquired;
      } else if (
        request.kind === 'select' ||
        request.kind === 'confirm-open' ||
        request.kind === 'add-module-confirm'
      ) {
        path = request.path;
      } else if (request.kind === 'drop') {
        const resolved = await picker.resolveDroppedFolder(request.file);
        if (!mounted.current || operation.current !== signal || signal.aborted) return 'cancelled';
        if (resolved.status === 'failed') {
          setFailure(droppedFolderFailure(resolved.failure.kind));
          return 'cancelled';
        }
        path = resolved.folderPath;
      } else {
        const trackOpen = request.kind === 'open' && openTrackingRef.current;
        if (request.kind === 'open') openTrackingRef.current = false;
        const chosen = await picker.chooseFolder();
        if (!mounted.current || operation.current !== signal || signal.aborted) return 'cancelled';
        if (chosen.status === 'cancelled') {
          if (trackOpen) onEntryActionRef.current?.({ kind: 'open_folder', outcome: 'cancelled' });
          return 'cancelled';
        }
        if (chosen.status === 'failed') {
          if (request.kind === 'add-module-choose') {
            throw new Error(projectFailureMessage(chosen.failure.kind, 'opened'));
          }
          setFailure({
            tone: 'capability',
            message: projectFailureMessage(chosen.failure.kind, 'opened'),
          });
          return 'cancelled';
        }
        path = chosen.folderPath;
      }
      if (
        (request.kind === 'open' ||
          request.kind === 'drop' ||
          request.kind === 'add-module-choose') &&
        inspector
      ) {
        const checked = await inspector
          .inspectFolder(path, signal)
          .catch(() => ({ warning: null }));
        if (!mounted.current || operation.current !== signal || signal.aborted) return 'cancelled';
        if (checked.warning) {
          setFolderWarning({
            path,
            ...(request.kind === 'add-module-choose' ? { pendingModuleId: request.moduleId } : {}),
            warning: checked.warning,
          });
          onFolderScopeEvent?.({ outcome: 'shown', warningKind: checked.warning.kind });
          return 'warning';
        }
      }
      if (signal.aborted) return 'cancelled';
      if (request.kind === 'add-module-choose' || request.kind === 'add-module-confirm') {
        await creator.addModule(path, request.moduleId, signal, { registerIfNeeded: true });
        if (signal.aborted) return 'cancelled';
      }
      await lifecycle.enterFolder(path, signal);
      if (mounted.current && operation.current === signal && !signal.aborted) {
        dialogOpenRef.current = false;
        dialogOriginRef.current = null;
        setDialogOpen(false);
        setFolderWarning(null);
        if (request.kind === 'create') setDraft(emptyDraft);
      }
      return 'added';
    } catch (error) {
      if (!mounted.current || operation.current !== signal) return 'cancelled';
      if (request.kind === 'add-module-choose') {
        if (!signal.aborted) throw error;
        return 'cancelled';
      }
      if (error instanceof ProjectImportError) {
        if (signal.aborted) return 'cancelled';
        const retainedFolder = error.outcome === 'retained' ? error.retainedPath : null;
        setConflict(error.destination?.directory ? error.destination.path : retainedFolder);
        setRetainedFailure(retainedFolder !== null);
        setFailure(projectEntryFailure(error, acquired));
      } else if (!signal.aborted) {
        setFailure(projectEntryFailure(error, acquired));
      }
      return 'cancelled';
    } finally {
      // Refresh membership even after cancellation or a failed window handoff.
      void cache.invalidateQueries({ queryKey: workspaceQueryKeys.project });
      if (operation.current === signal) operation.current = null;
      if (mounted.current) setPendingRequest(null);
    }
  };
  const folderName = draft.name ?? '';
  const nameIssue = folderName.trim() ? creator.folderNameIssue(folderName.trim()) : null;
  const location = draft.location ?? remembered.data ?? null;
  const inputLocked = !!pendingRequest || !!draft.path;
  const cancel = () => {
    const wasOpen = dialogOpenRef.current;
    const origin = dialogOriginRef.current;
    dialogOpenRef.current = false;
    dialogOriginRef.current = null;
    signalFor('entry');
    setFailure(null);
    setRetainedFailure(false);
    setDialogOpen(false);
    if (wasOpen && origin) {
      if (origin.kind === 'new_project') {
        onEntryActionRef.current?.({ kind: 'new_project', outcome: 'cancelled' });
      } else if (origin.templateId) {
        onEntryActionRef.current?.({
          kind: 'template_create',
          outcome: 'cancelled',
          templateId: origin.templateId,
        });
      }
    }
  };
  const request: CreateProjectView = {
    folderName,
    location,
    fromTemplate: draft.fromTemplate,
    nameIssue,
    failure,
    retainedPath: draft.path,
    existingPath: conflict,
    inputLocked,
    pending: pendingRequest !== null,
    canSubmit:
      !pendingRequest &&
      !retainedFailure &&
      (draft.path !== null || (!!folderName.trim() && !nameIssue && !!location)),
    cancel,
    chooseLocation: () => {
      if (inputLocked) return;
      void (async () => {
        const chosen = await picker.chooseFolder(location ? { defaultPath: location } : undefined);
        if (!mounted.current || chosen.status === 'cancelled') return;
        if (chosen.status === 'failed') {
          setFailure({
            tone: 'capability',
            message: 'The folder picker is unavailable, so the location was not changed.',
          });
          return;
        }
        setDraft((current) =>
          current.path ? current : { ...current, location: chosen.folderPath },
        );
        setFailure(null);
        setConflict(null);
        setRetainedFailure(false);
      })();
    },
    startAnotherCopy: () => {
      if (operation.current) return;
      setDraft({ ...emptyDraft, location: draft.location });
      setFailure(null);
      setConflict(null);
      setRetainedFailure(false);
    },
    setFolderName: (name) => {
      if (!operation.current && !draft.path) {
        setDraft({ ...draft, name });
        setFailure(null);
        setConflict(null);
        setRetainedFailure(false);
      }
    },
    submit: () => {
      void run({ kind: 'create' });
    },
    openExisting: () => {
      if (conflict) {
        const next = { ...draft, path: conflict };
        setDraft(next);
        void run({ kind: 'create' }, next);
      }
    },
  };
  const folderWarningDialog: FolderWarningDialogView = {
    open: folderWarning !== null,
    folderPath: folderWarning?.path ?? null,
    warning: folderWarning?.warning ?? null,
    failure: folderWarning ? (failure?.message ?? null) : null,
    pending:
      pendingRequest?.kind === 'confirm-open' || pendingRequest?.kind === 'add-module-confirm',
    cancel: () => {
      if (folderWarning) {
        onFolderScopeEvent?.({ outcome: 'cancelled', warningKind: folderWarning.warning.kind });
      }
      signalFor('entry');
      setFailure(null);
      setFolderWarning(null);
    },
    chooseAnother: () => {
      if (operation.current) return;
      const pendingModuleId = folderWarning?.pendingModuleId;
      if (folderWarning) {
        onFolderScopeEvent?.({
          outcome: 'choose_another',
          warningKind: folderWarning.warning.kind,
        });
      }
      setFailure(null);
      setFolderWarning(null);
      void run(
        pendingModuleId
          ? { kind: 'add-module-choose', moduleId: pendingModuleId }
          : { kind: 'open' },
      ).catch(() => {
        // swallowed: add-module-choose rethrows only for direct callers; the warning dialog already closed and run records ordinary open failures.
      });
    },
    openAnyway: () => {
      if (!folderWarning || operation.current) return;
      onFolderScopeEvent?.({ outcome: 'open_anyway', warningKind: folderWarning.warning.kind });
      void run(
        folderWarning.pendingModuleId
          ? {
              kind: 'add-module-confirm',
              moduleId: folderWarning.pendingModuleId,
              path: folderWarning.path,
            }
          : { kind: 'confirm-open', path: folderWarning.path },
      );
    },
    openSuggested: (suggestedPath: string) => {
      if (!folderWarning || operation.current) return;
      onFolderScopeEvent?.({
        outcome: 'choose_suggested',
        warningKind: folderWarning.warning.kind,
      });
      setFailure(null);
      void run(
        folderWarning.pendingModuleId
          ? {
              kind: 'add-module-confirm',
              moduleId: folderWarning.pendingModuleId,
              path: suggestedPath,
            }
          : { kind: 'confirm-open', path: suggestedPath },
      );
    },
  };
  return {
    failure: dialogOpen || folderWarning ? null : (failure?.message ?? null),
    isPending: pendingRequest !== null,
    pendingRequest,
    folderWarningDialog,
    addTemplateToFolder: async (moduleId) => {
      const outcome = await run({ kind: 'add-module-choose', moduleId });
      return outcome ?? 'cancelled';
    },
    create: () => {
      if (operation.current || dialogOpenRef.current) return;
      if (!draft.path) setDraft(emptyDraft);
      dialogOpenRef.current = true;
      dialogOriginRef.current = { kind: 'new_project' };
      onEntryActionRef.current?.({ kind: 'new_project', outcome: 'started' });
      setFailure(null);
      setConflict(null);
      setRetainedFailure(false);
      setDialogOpen(true);
    },
    createWithModules: (moduleIds, suggestedName) => {
      if (operation.current) return;
      const unique = Array.from(new Set(moduleIds));
      const validName =
        suggestedName && creator.folderNameIssue(suggestedName) === null ? suggestedName : null;
      dialogOpenRef.current = true;
      dialogOriginRef.current = { kind: 'template', templateId: unique[0] ?? null };
      setDraft({
        ...emptyDraft,
        fromTemplate: true,
        modules: unique,
        name: validName,
      });
      setFailure(null);
      setConflict(null);
      setRetainedFailure(false);
      setDialogOpen(true);
    },
    open: () => {
      if (operation.current) return;
      onEntryActionRef.current?.({ kind: 'open_folder', outcome: 'started' });
      openTrackingRef.current = true;
      void run({ kind: 'open' });
    },
    openDropped: (files) => {
      const list = Array.from(files);
      if (list.length === 0 || operation.current) return;
      if (list.length > 1)
        return setFailure({ tone: 'input', message: 'Drop a single folder to open it.' });
      if (list[0]) void run({ kind: 'drop', file: list[0] });
    },
    select: (path: string) => void run({ kind: 'select', path }),
    createDialog: { open: dialogOpen, request, close: cancel },
  };
}
