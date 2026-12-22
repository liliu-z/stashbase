/**
 * Composes the Templates shelf and overlay across Welcome and open projects.
 *
 * On Welcome it delegates to new-project creation; inside an open project it
 * installs the selected template directly into the active folder with abort
 * and project-switch guards.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import {
  TemplatesOverlay,
  TemplatesShop,
  useTemplates,
  type TemplateEntry,
  type TemplateFocusOption,
  type TemplatesPort,
} from '@/features/templates/public';
import { projectAddModuleFailure } from '@/features/workspace/public';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

export interface TemplatesShopCommand {
  /** The shelf for the welcome screen. */
  band: ReactNode;
  /** Opens the shop while preserving the current workspace. */
  browse(): void;
  /** Shelf module entries, shared with first-run onboarding recommendations. */
  modules: readonly TemplateEntry[];
  /** Onboarding focus options published alongside the module catalog. */
  focusOptions: readonly TemplateFocusOption[];
  /** Every known template entry (shelf + featured), for lookup by ID. */
  allModules: readonly TemplateEntry[];
  /** Optional template marked `welcome-card`, featured in Start a project instead of the shelf. */
  welcomeCard: TemplateEntry | null;
  /** Whether the module list is still showing the offline bundled fallback. */
  bundled: boolean;
  surfaces: ReactNode;
}

export interface TemplatesShopOptions {
  /** Lowercase top-level folder names already present in the open project. */
  readonly addedDirs?: ReadonlySet<string> | undefined;
  /** Installs one template into the currently open project folder. */
  readonly onAddToProject?:
    | ((entry: TemplateEntry, signal: AbortSignal) => Promise<void>)
    | undefined;
  /** Called right when the user opens the Templates overlay. */
  readonly onBeforeBrowse?: (() => void) | undefined;
  /** Opens contributor links externally. */
  readonly onOpenExternal?: ((href: string) => void) | undefined;
}

/** One catalog shared by Welcome and the project sidebar.
 *  On Welcome it creates a new project from the selected template; inside an
 *  open project it adds the template directly into the current folder. */
export function useTemplatesShop(
  port: TemplatesPort,
  onUseModule: (entry: TemplateEntry) => void,
  pending: boolean,
  activePath: string | null,
  options?: TemplatesShopOptions,
): TemplatesShopCommand {
  const addedDirs = options?.addedDirs;
  const onAddToProject = options?.onAddToProject;
  const onBeforeBrowse = options?.onBeforeBrowse;
  const onOpenExternal = options?.onOpenExternal;

  const [prevActivePath, setPrevActivePath] = useState(activePath);
  const [open, setOpen] = useState(false);
  const [entryId, setEntryId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [addFailure, setAddFailure] = useState<string | null>(null);

  const signalFor = useRequestSignals<'add'>();
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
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
  const welcomeCard =
    templates.entries.find((candidate) => candidate.placement === 'welcome-card') ?? null;
  const shelfEntries = templates.entries.filter(
    (candidate) => candidate.placement !== 'welcome-card',
  );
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

  const mode = activePath && onAddToProject ? 'add-to-project' : 'create-project';

  const handleUseModule = useCallback(
    (selected: TemplateEntry) => {
      if (activePath && onAddToProject) {
        if (addingSignalRef.current) return;
        const targetPath = activePath;
        const signal = signalFor('add');
        addingSignalRef.current = signal;
        setAdding(true);
        setAddFailure(null);
        void (async () => {
          try {
            await onAddToProject(selected, signal);
            if (
              mountedRef.current &&
              addingSignalRef.current === signal &&
              !signal.aborted &&
              activePathRef.current === targetPath
            ) {
              setOpen(false);
              setEntryId(null);
            }
          } catch (error) {
            if (
              mountedRef.current &&
              addingSignalRef.current === signal &&
              !signal.aborted &&
              activePathRef.current === targetPath
            ) {
              setAddFailure(projectAddModuleFailure(error));
            }
          } finally {
            if (addingSignalRef.current === signal) {
              addingSignalRef.current = null;
              if (mountedRef.current) setAdding(false);
            }
          }
        })();
        return;
      }
      onUseModule(selected);
    },
    [activePath, onAddToProject, onUseModule, signalFor],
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
    focusOptions: templates.focusOptions,
    modules: shelfEntries,
    allModules: templates.entries,
    welcomeCard,
    surfaces: (
      <TemplatesOverlay
        addedDirs={addedDirs}
        copying={mode === 'add-to-project' ? adding : pending}
        entries={shelfEntries}
        entry={entry}
        failure={addFailure}
        mode={mode}
        recovery={templates.recovery}
        unavailable={entryId !== null && entry === null}
        onBack={() => {
          cancelAdd();
          setEntryId(null);
        }}
        onClose={() => {
          cancelAdd();
          setOpen(false);
          setEntryId(null);
        }}
        onCopy={handleUseModule}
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
