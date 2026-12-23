/**
 * Composes the Templates shelf and overlay across Welcome and open projects.
 *
 * From Welcome it offers creating a new project or choosing any existing
 * registered project; from an open project's sidebar it offers creating a new
 * project or adding directly to the current project, with abort and
 * project-switch guards.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import {
  TemplatesOverlay,
  TemplatesShop,
  useTemplates,
  type TemplateEntry,
  type TemplatesPort,
  type TemplateTargetProject,
} from '@/features/templates/public';
import { projectAddModuleFailure } from '@/features/workspace/public';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

export interface TemplatesShopCommand {
  /** The shelf for the welcome screen. */
  band: ReactNode;
  /** Opens the shop while preserving the current workspace. */
  browse(): void;
  /** Whether the module list is still showing the offline bundled fallback. */
  bundled: boolean;
  surfaces: ReactNode;
}

export interface TemplatesShopOptions {
  /** Lowercase top-level folder names already present in the open project. */
  readonly addedDirs?: ReadonlySet<string> | undefined;
  /** Registered existing projects the user can copy a template into. */
  readonly existingProjects?: readonly TemplateTargetProject[] | undefined;
  /** Installs one template into the chosen existing project folder. */
  readonly onAddToProject?:
    | ((entry: TemplateEntry, projectPath: string, signal: AbortSignal) => Promise<void>)
    | undefined;
  /** Called right when the user opens the Templates overlay. */
  readonly onBeforeBrowse?: (() => void) | undefined;
  /** Opens contributor links externally. */
  readonly onOpenExternal?: ((href: string) => void) | undefined;
}

/** One catalog shared by Welcome and the project sidebar.
 *  From Welcome users can create a new project or pick any existing project;
 *  from an open project they can create a new project or add directly to the
 *  current project. */
export function useTemplatesShop(
  port: TemplatesPort,
  onUseModule: (entry: TemplateEntry) => void,
  pending: boolean,
  activePath: string | null,
  options?: TemplatesShopOptions,
): TemplatesShopCommand {
  const addedDirs = options?.addedDirs;
  const existingProjects = options?.existingProjects;
  const onAddToProject = options?.onAddToProject;
  const onBeforeBrowse = options?.onBeforeBrowse;
  const onOpenExternal = options?.onOpenExternal;

  const [prevActivePath, setPrevActivePath] = useState(activePath);
  const [open, setOpen] = useState(false);
  const [entryId, setEntryId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [addFailure, setAddFailure] = useState<string | null>(null);

  const signalFor = useRequestSignals<'add'>();
  const addingSignalRef = useRef<AbortSignal | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      addingSignalRef.current = null;
      mountedRef.current = false;
    };
  }, []);

  const templates = useTemplates(port);
  const { refresh } = templates;
  const shelfEntries = templates.entries;
  const entry = shelfEntries.find((candidate) => candidate.id === entryId) ?? null;

  if (prevActivePath !== activePath) {
    setPrevActivePath(activePath);
    setAddFailure(null);
    setAdding(false);
    if (activePath) {
      setOpen(false);
      setEntryId(null);
    }
  }
  useEffect(() => {
    signalFor('add');
    addingSignalRef.current = null;
  }, [activePath, signalFor]);

  const cancelAdd = useCallback(() => {
    signalFor('add');
    addingSignalRef.current = null;
    setAdding(false);
    setAddFailure(null);
  }, [signalFor]);

  const handleAddToProject = useCallback(
    (selected: TemplateEntry, projectPath: string) => {
      if (!onAddToProject || addingSignalRef.current) return;
      const signal = signalFor('add');
      addingSignalRef.current = signal;
      setAdding(true);
      setAddFailure(null);
      void (async () => {
        try {
          await onAddToProject(selected, projectPath, signal);
          if (mountedRef.current && addingSignalRef.current === signal && !signal.aborted) {
            setOpen(false);
            setEntryId(null);
          }
        } catch (error) {
          if (mountedRef.current && addingSignalRef.current === signal && !signal.aborted) {
            setAddFailure(projectAddModuleFailure(error));
          }
        } finally {
          if (addingSignalRef.current === signal) {
            addingSignalRef.current = null;
            if (mountedRef.current) setAdding(false);
          }
        }
      })();
    },
    [onAddToProject, signalFor],
  );

  return {
    band: (
      <TemplatesShop
        entries={shelfEntries}
        recovery={templates.recovery}
        onOpen={(next) => {
          setEntryId(next.id);
          setAddFailure(null);
          setOpen(true);
          templates.refresh();
        }}
      />
    ),
    browse: useCallback(() => {
      onBeforeBrowse?.();
      setAddFailure(null);
      setOpen(true);
      refresh();
    }, [onBeforeBrowse, refresh]),
    bundled: templates.bundled,
    surfaces: (
      <TemplatesOverlay
        addedDirs={activePath ? addedDirs : undefined}
        adding={adding}
        creating={pending}
        entries={shelfEntries}
        entry={entry}
        existingProjects={existingProjects}
        failure={addFailure}
        recovery={templates.recovery}
        unavailable={entryId !== null && entry === null}
        onAddToProject={onAddToProject ? handleAddToProject : undefined}
        onBack={() => {
          cancelAdd();
          setEntryId(null);
        }}
        onClose={() => {
          cancelAdd();
          setOpen(false);
          setEntryId(null);
        }}
        onCreateProject={onUseModule}
        onOpen={(next) => {
          cancelAdd();
          setEntryId(next.id);
        }}
        onOpenExternal={onOpenExternal}
        open={open}
      />
    ),
  };
}
