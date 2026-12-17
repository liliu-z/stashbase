import { useCallback, useState, type ReactNode } from 'react';

import {
  TemplatesOverlay,
  TemplatesShop,
  useTemplates,
  type TemplateEntry,
  type TemplatesPort,
} from '@/features/templates/public';

export interface TemplatesShopCommand {
  /** The shelf for the welcome screen. */
  band: ReactNode;
  /** Opens the shop while preserving the current workspace. */
  browse(): void;
  /** Shelf module entries, shared with the Create project dialog. */
  modules: readonly TemplateEntry[];
  /** Every known template entry (shelf + featured), for lookup by ID. */
  allModules: readonly TemplateEntry[];
  /** Optional template marked `welcome-card`, featured in Start a project instead of the shelf. */
  welcomeCard: TemplateEntry | null;
  /** Whether the module list is still showing the offline bundled fallback. */
  bundled: boolean;
  surfaces: ReactNode;
}

/** One catalog shared by Welcome, the project sidebar, and Create project. */
export function useTemplatesShop(
  port: TemplatesPort,
  onUseModule: (entry: TemplateEntry) => void,
  pending: boolean,
  activePath: string | null,
  onOpenExternal?: (href: string) => void,
): TemplatesShopCommand {
  const [prevActivePath, setPrevActivePath] = useState(activePath);
  const [open, setOpen] = useState(false);
  const [entryId, setEntryId] = useState<string | null>(null);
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
    if (activePath) {
      setOpen(false);
      setEntryId(null);
    }
  }
  const handleUseModule = useCallback(
    (selected: TemplateEntry) => {
      onUseModule(selected);
    },
    [onUseModule],
  );
  return {
    band: (
      <TemplatesShop
        entries={shelfEntries}
        recovery={templates.recovery}
        onOpen={(next) => {
          setEntryId(next.id);
          setOpen(true);
          templates.refresh();
        }}
      />
    ),
    browse: useCallback(() => {
      setOpen(true);
      refresh();
    }, [refresh]),
    bundled: templates.bundled,
    modules: shelfEntries,
    allModules: templates.entries,
    welcomeCard,
    surfaces: (
      <TemplatesOverlay
        copying={pending}
        entries={shelfEntries}
        entry={entry}
        recovery={templates.recovery}
        unavailable={entryId !== null && entry === null}
        onBack={() => setEntryId(null)}
        onClose={() => {
          setOpen(false);
          setEntryId(null);
        }}
        onCopy={handleUseModule}
        onOpen={(next) => setEntryId(next.id)}
        onOpenExternal={onOpenExternal}
        open={open}
      />
    ),
  };
}
