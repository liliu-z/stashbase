import { useCallback, useState, type ReactNode } from 'react';

import {
  GalleryOverlay,
  GalleryShop,
  useGallery,
  type GalleryEntry,
  type GalleryPort,
} from '@/features/gallery/public';

export interface GalleryShopCommand {
  /** The shelf for the welcome screen. */
  band: ReactNode;
  /** Opens the shop while preserving the current workspace. */
  browse(): void;
  /** Current module entries, shared with the Create project dialog. */
  modules: readonly GalleryEntry[];
  /** Whether the module list is still showing the offline bundled fallback. */
  bundled: boolean;
  surfaces: ReactNode;
}

/** One catalog shared by Welcome, the project sidebar, and Create project. */
export function useGalleryShop(
  port: GalleryPort,
  onUseModule: (entry: GalleryEntry) => void,
  pending: boolean,
  activePath: string | null,
  onOpenExternal?: (href: string) => void,
): GalleryShopCommand {
  const [prevActivePath, setPrevActivePath] = useState(activePath);
  const [open, setOpen] = useState(false);
  const [entryId, setEntryId] = useState<string | null>(null);
  const gallery = useGallery(port);
  const { refresh } = gallery;
  const entry = gallery.entries.find((candidate) => candidate.id === entryId) ?? null;
  if (prevActivePath !== activePath) {
    setPrevActivePath(activePath);
    if (activePath) {
      setOpen(false);
      setEntryId(null);
    }
  }
  const handleUseModule = useCallback(
    (selected: GalleryEntry) => {
      onUseModule(selected);
    },
    [onUseModule],
  );
  return {
    band: (
      <GalleryShop
        entries={gallery.entries}
        recovery={gallery.recovery}
        onOpen={(next) => {
          setEntryId(next.id);
          setOpen(true);
          gallery.refresh();
        }}
      />
    ),
    browse: useCallback(() => {
      setOpen(true);
      refresh();
    }, [refresh]),
    bundled: gallery.bundled,
    modules: gallery.entries,
    surfaces: (
      <GalleryOverlay
        copying={pending}
        entries={gallery.entries}
        entry={entry}
        recovery={gallery.recovery}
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
