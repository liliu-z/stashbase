import type { GalleryEntry } from '@/features/gallery/domain/entry';

/** One published catalog of pluggable project modules. */
export interface GalleryIndex {
  readonly modules: readonly GalleryEntry[];
}

/** Project creation belongs to Workspace. */
export interface GalleryPort {
  loadIndex(signal: AbortSignal): Promise<GalleryIndex | null>;
}
