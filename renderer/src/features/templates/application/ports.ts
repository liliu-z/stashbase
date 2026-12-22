import type { TemplateEntry, TemplateFocusOption } from '@/features/templates/domain/entry';

/** One published catalog of pluggable project modules. */
export interface TemplatesIndex {
  readonly modules: readonly TemplateEntry[];
  readonly focusOptions?: readonly TemplateFocusOption[] | undefined;
}

/** Project creation belongs to Workspace. */
export interface TemplatesPort {
  loadIndex(signal: AbortSignal): Promise<TemplatesIndex | null>;
}
