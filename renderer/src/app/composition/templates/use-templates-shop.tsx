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
  CustomTemplateAction,
  splitTemplateShelf,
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
  /** Optional right-aligned header action for the welcome Templates row. */
  bandAction: ReactNode;
  /** Opens the shop while preserving the current workspace. */
  browse(): void;
  /** Whether the module list is still showing the offline bundled fallback. */
  bundled: boolean;
  surfaces: ReactNode;
}

type TemplateInteractionEvent =
  | { readonly surface: 'welcome' | 'sidebar'; readonly action: 'browse_opened' }
  | {
      readonly surface: 'welcome' | 'sidebar';
      readonly action:
        | 'template_opened'
        | 'create_project_started'
        | 'add_to_project_started'
        | 'add_to_folder_started';
      readonly templateId: string;
    };

export interface TemplatesShopOptions {
  /** Lowercase top-level folder names already present in the open project. */
  readonly addedDirs?: ReadonlySet<string> | undefined;
  /** Registered existing projects the user can copy a template into. */
  readonly existingProjects?: readonly TemplateTargetProject[] | undefined;
  /** Installs one template into a local folder picked by the user from disk. */
  readonly onAddToChosenFolder?:
    | ((entry: TemplateEntry) => Promise<'added' | 'cancelled' | 'warning'>)
    | undefined;
  /** Installs one template into the chosen existing project folder. */
  readonly onAddToProject?:
    | ((entry: TemplateEntry, projectPath: string, signal: AbortSignal) => Promise<void>)
    | undefined;
  /** Called right when the user opens the Templates overlay. */
  readonly onBeforeBrowse?: (() => void) | undefined;
  /** Reports user-initiated Templates catalog and detail interactions. */
  readonly onInteraction?: ((event: TemplateInteractionEvent) => void) | undefined;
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
  const onAddToChosenFolder = options?.onAddToChosenFolder;
  const onAddToProject = options?.onAddToProject;
  const onBeforeBrowse = options?.onBeforeBrowse;
  const onInteraction = options?.onInteraction;
  const onOpenExternal = options?.onOpenExternal;

  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
  const onInteractionRef = useRef(onInteraction);
  onInteractionRef.current = onInteraction;
  const currentSurface = (): 'welcome' | 'sidebar' =>
    activePathRef.current ? 'sidebar' : 'welcome';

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
  const allEntries = templates.entries;
  const { customEntry, shelfEntries } = splitTemplateShelf(allEntries);
  const entry = allEntries.find((candidate) => candidate.id === entryId) ?? null;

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
      onInteractionRef.current?.({
        surface: activePathRef.current ? 'sidebar' : 'welcome',
        action: 'add_to_project_started',
        templateId: selected.id,
      });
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

  const handleChooseFolderForTemplate = useCallback(
    (selected: TemplateEntry) => {
      if (!onAddToChosenFolder || addingSignalRef.current) return;
      onInteractionRef.current?.({
        surface: activePathRef.current ? 'sidebar' : 'welcome',
        action: 'add_to_folder_started',
        templateId: selected.id,
      });
      const signal = signalFor('add');
      addingSignalRef.current = signal;
      setAdding(true);
      setAddFailure(null);
      void (async () => {
        try {
          const outcome = await onAddToChosenFolder(selected);
          if (
            outcome === 'added' &&
            mountedRef.current &&
            addingSignalRef.current === signal &&
            !signal.aborted
          ) {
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
    [onAddToChosenFolder, signalFor],
  );

  const openFromWelcome = (next: TemplateEntry) => {
    onInteractionRef.current?.({
      surface: 'welcome',
      action: 'template_opened',
      templateId: next.id,
    });
    setEntryId(next.id);
    setAddFailure(null);
    setOpen(true);
    templates.refresh();
  };

  return {
    band: (
      <TemplatesShop
        entries={shelfEntries}
        recovery={templates.recovery}
        onOpen={openFromWelcome}
      />
    ),
    bandAction: customEntry ? (
      <CustomTemplateAction entry={customEntry} onOpen={openFromWelcome} />
    ) : null,
    browse: useCallback(() => {
      onBeforeBrowse?.();
      onInteractionRef.current?.({
        surface: activePathRef.current ? 'sidebar' : 'welcome',
        action: 'browse_opened',
      });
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
        entries={allEntries}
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
        onChooseFolderForTemplate={onAddToChosenFolder ? handleChooseFolderForTemplate : undefined}
        onClose={() => {
          cancelAdd();
          setOpen(false);
          setEntryId(null);
        }}
        onCreateProject={(selected) => {
          if (pending) return;
          onInteractionRef.current?.({
            surface: currentSurface(),
            action: 'create_project_started',
            templateId: selected.id,
          });
          onUseModule(selected);
        }}
        onOpen={(next) => {
          cancelAdd();
          onInteractionRef.current?.({
            surface: currentSurface(),
            action: 'template_opened',
            templateId: next.id,
          });
          setEntryId(next.id);
        }}
        onOpenExternal={onOpenExternal}
        open={open}
      />
    ),
  };
}
