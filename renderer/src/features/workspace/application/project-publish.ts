/** Project-level Publish entry projected into the sidebar header and project menu. */
export interface ProjectPublishAction {
  readonly label: string;
  readonly description?: string | undefined;
  readonly tooltip: string;
  readonly state: 'idle' | 'published' | 'changes' | 'publishing';
  open(surface?: 'titlebar' | 'sidebar'): void;
}
