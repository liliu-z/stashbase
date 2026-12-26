/** The app supplies account-scoped summaries and actions for registered rows. */
type ProjectSyncStatus = 'synced' | 'syncing' | 'paused' | 'offline' | 'needs-attention';
export interface ProjectSyncRow {
  status: ProjectSyncStatus | null;
  description: string;
  settingsLabel: string;
  actionsLabel: string;
  backLabel: string;
  enableLabel?: string;
  toggle?: { label: string; run(): void };
  pending?: boolean;
  open(): void;
}
export type ProjectSyncRows = ReadonlyMap<string, ProjectSyncRow>;
