/** A single entry operation keeps source selection, acquisition, cancellation,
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
  type GitHubImportPort,
  type ProjectFolderPickerPort,
  type ProjectLifecyclePort,
} from '@/features/workspace/application/ports';
import { workspaceQueryKeys } from '@/features/workspace/application/queries';
import type { FailureView } from '@/shared/domain/feature-error';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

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
  submit(): void;
  openExisting(): void;
  startAnotherCopy(): void;
}

type Request =
  | { kind: 'open' | 'create' | 'copy' }
  | { kind: 'drop'; file: File }
  | { kind: 'select'; path: string };
type Draft = {
  mode: 'create' | 'gallery';
  templateId?: string;
  url: string;
  name: string | null;
  location: string | null;
  path: string | null;
  source: string | null;
  unknown: boolean;
};
const emptyDraft: Draft = {
  mode: 'create',
  url: '',
  name: null,
  location: null,
  path: null,
  source: null,
  unknown: false,
};
const COPY_LOCATION_KEY = ['project', 'copy-location'] as const;

/** One user operation per window, from acquisition through workspace readiness.
 * A retained path is a completed acquisition, so Retry cannot download it again. */
export function useProjectEntry(
  picker: ProjectFolderPickerPort,
  lifecycle: ProjectLifecyclePort,
  importer: GitHubImportPort,
): ProjectEntry {
  const cache = useQueryClient();
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [pendingRequest, setPendingRequest] = useState<Request | null>(null);
  const [failure, setFailure] = useState<FailureView | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const remembered = useQuery({
    queryKey: COPY_LOCATION_KEY,
    queryFn: ({ signal }) => importer.location(signal),
    enabled: dialogOpen,
    retry: false,
  });
  const signalFor = useRequestSignals<'entry'>();
  const operation = useRef<AbortSignal | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      operation.current = null;
      mounted.current = false;
    };
  }, []);

  const run = async (request: Request, copy = draft) => {
    if (operation.current) return;
    const signal = signalFor('entry');
    operation.current = signal;
    setPendingRequest(request);
    setFailure(null);
    setConflict(null);
    let acquired = request.kind === 'copy' || request.kind === 'create' ? copy.path : null;
    try {
      let path: string;
      if (request.kind === 'create') {
        if (!acquired) {
          const name = copy.name?.trim() ?? '';
          const location = copy.location ?? remembered.data ?? null;
          if (!name || importer.folderNameIssue(name) || !location) return;
          acquired = await importer.create(name, location, signal);
          void cache.invalidateQueries({ queryKey: COPY_LOCATION_KEY });
          if (mounted.current && operation.current === signal)
            setDraft({ ...copy, location, name, path: acquired, unknown: false });
        }
        path = acquired;
      } else if (request.kind === 'copy') {
        if (!acquired) {
          const parsed = importer.readUrl(copy.url);
          const name = copy.name ?? (parsed.ok ? parsed.folderName : '');
          const location = copy.location ?? remembered.data ?? null;
          if (!parsed.ok || !name || importer.folderNameIssue(name) || !location) return;
          acquired = await importer.run(copy.url, name, location, signal, copy.templateId);
          // The next copy starts where this one went.
          void cache.invalidateQueries({ queryKey: COPY_LOCATION_KEY });
          // Even if Cancel won the race with the response, remember committed
          // files. Cancellation stops entry, not ownership of those files.
          if (mounted.current && operation.current === signal)
            setDraft({ ...copy, location, name, path: acquired, unknown: false });
        }
        path = acquired;
      } else if (request.kind === 'select') path = request.path;
      else if (request.kind === 'drop') {
        const resolved = await picker.resolveDroppedFolder(request.file);
        if (!mounted.current || operation.current !== signal || signal.aborted) return;
        if (resolved.status === 'failed') {
          setFailure(droppedFolderFailure(resolved.failure.kind));
          return;
        }
        path = resolved.folderPath;
      } else {
        const chosen = await picker.chooseFolder();
        if (!mounted.current || operation.current !== signal || signal.aborted) return;
        if (chosen.status === 'cancelled') return;
        if (chosen.status === 'failed') {
          setFailure({
            tone: 'capability',
            message: projectFailureMessage(chosen.failure.kind, 'opened'),
          });
          return;
        }
        path = chosen.folderPath;
      }
      if (signal.aborted) return;
      await lifecycle.enterFolder(path, signal);
      if (mounted.current && operation.current === signal && !signal.aborted) {
        setDialogOpen(false);
        if (request.kind === 'copy' || request.kind === 'create') setDraft(emptyDraft);
      }
    } catch (error) {
      if (!mounted.current || operation.current !== signal) return;
      if (error instanceof ProjectImportError) {
        setDraft((current) => ({ ...current, unknown: error.outcome === 'unknown' }));
        if (signal.aborted) return;
        setConflict(error.destination?.directory ? error.destination.path : null);
        setFailure(projectEntryFailure(error, acquired));
      } else if (!signal.aborted) {
        setFailure(projectEntryFailure(error, acquired));
      }
    } finally {
      // Refresh membership even after cancellation or a failed window handoff.
      void cache.invalidateQueries({ queryKey: workspaceQueryKeys.project });
      if (operation.current === signal) operation.current = null;
      if (mounted.current) setPendingRequest(null);
    }
  };
  const parsed = importer.readUrl(draft.url);
  const folderName =
    draft.mode === 'create'
      ? (draft.name ?? '')
      : (draft.name ?? (parsed.ok ? parsed.folderName : ''));
  const nameIssue = folderName.trim() ? importer.folderNameIssue(folderName.trim()) : null;
  const location = draft.location ?? remembered.data ?? null;
  const inputLocked = !!pendingRequest || !!draft.path || draft.unknown;
  const cancel = () => {
    signalFor('entry');
    setFailure(null);
    setDialogOpen(false);
  };
  const request: GitHubImportView = {
    mode: draft.mode,
    url: draft.url,
    folderName,
    location,
    source: draft.source,
    nameIssue,
    failure,
    retainedPath: draft.path,
    existingPath: conflict,
    inputLocked,
    checkingOutcome: draft.unknown,
    pending: pendingRequest !== null,
    canSubmit:
      !pendingRequest &&
      (draft.path !== null ||
        (draft.mode === 'create'
          ? !!folderName.trim() && !nameIssue && !!location
          : parsed.ok && !!folderName && !nameIssue && !!location)),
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
        // The choice arrives after the picker closes; a copy that started or
        // settled meanwhile keeps the location it was made in.
        setDraft((current) =>
          current.path || current.unknown ? current : { ...current, location: chosen.folderPath },
        );
        setFailure(null);
        setConflict(null);
      })();
    },
    startAnotherCopy: () => {
      if (operation.current) return;
      // A Gallery entry's repository is not on screen to type again, so its
      // next copy keeps the source, name and location for the reader to adjust.
      setDraft(
        draft.mode === 'gallery' && draft.source
          ? {
              ...emptyDraft,
              mode: 'gallery',
              location: draft.location,
              name: draft.name,
              source: draft.source,
              ...(draft.templateId ? { templateId: draft.templateId } : {}),
              url: draft.url,
            }
          : { ...emptyDraft, location: draft.location, mode: 'create' },
      );
      setFailure(null);
      setConflict(null);
    },
    setFolderName: (name) => {
      if (!operation.current && !draft.path && !draft.unknown) {
        setDraft({ ...draft, name });
        setFailure(null);
        setConflict(null);
      }
    },
    submit: () => {
      void run({ kind: draft.mode === 'create' ? 'create' : 'copy' });
    },
    openExisting: () => {
      if (conflict) {
        const next = { ...draft, path: conflict };
        setDraft(next);
        void run({ kind: draft.mode === 'create' ? 'create' : 'copy' }, next);
      }
    },
  };
  return {
    failure: dialogOpen ? null : (failure?.message ?? null),
    isPending: pendingRequest !== null,
    pendingRequest,
    create: () => {
      if (operation.current) return;
      if (draft.unknown) {
        setDialogOpen(true);
        return;
      }
      if (draft.mode !== 'create' || !draft.path) {
        setDraft({ ...emptyDraft, mode: 'create' });
      }
      setFailure(null);
      setConflict(null);
      setDialogOpen(true);
    },
    open: () => {
      void run({ kind: 'open' });
    },
    openDropped: (files) => {
      const list = Array.from(files);
      if (list.length === 0 || operation.current) return;
      if (list.length > 1) {
        setFailure({ tone: 'input', message: 'Drop a single folder to open it.' });
        return;
      }
      const [file] = list;
      if (file) void run({ kind: 'drop', file });
    },
    select: (path: string) => {
      void run({ kind: 'select', path });
    },
    importDialog: {
      open: dialogOpen,
      request,
      close: cancel,
    },
    // A Gallery copy waits for the reader to confirm its name and location;
    // nothing is downloaded until they do.
    copy: (source: { id?: string; repo: string; name: string }) => {
      if (operation.current) return;
      // An unresolved receipt must be settled before starting another copy.
      if (draft.unknown) {
        setDialogOpen(true);
        return;
      }
      const derived = importer.readUrl(source.repo);
      const name =
        importer.folderNameIssue(source.name) === null
          ? source.name
          : derived.ok
            ? derived.folderName
            : source.name;
      const next =
        draft.mode === 'gallery' &&
        draft.templateId === source.id &&
        draft.url === source.repo &&
        draft.name === name &&
        draft.path
          ? draft
          : {
              ...emptyDraft,
              mode: 'gallery' as const,
              name,
              source: source.name,
              url: source.repo,
              ...(source.id ? { templateId: source.id } : {}),
            };
      setDraft(next);
      setFailure(null);
      setConflict(null);
      setDialogOpen(true);
    },
  };
}

export interface ProjectEntry {
  failure: string | null;
  isPending: boolean;
  pendingRequest: Request | null;
  create(): void;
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
