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
  /** Current module entries, shared with the Create project dialog. */
  modules: readonly TemplateEntry[];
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
  const entry = templates.entries.find((candidate) => candidate.id === entryId) ?? null;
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
        entries={templates.entries}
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
    modules: templates.entries,
    surfaces: (
      <TemplatesOverlay
        copying={pending}
        entries={templates.entries}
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
