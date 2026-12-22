import type { TemplateEntry } from '@/features/templates/domain/entry';

/** One published catalog of pluggable project modules. */
export interface TemplatesIndex {
  readonly modules: readonly TemplateEntry[];
}

/** Project creation belongs to Workspace. */
export interface TemplatesPort {
  loadIndex(signal: AbortSignal): Promise<TemplatesIndex | null>;
}
