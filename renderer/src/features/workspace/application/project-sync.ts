/** The app supplies account-scoped summaries and actions for registered rows. */
type ProjectSyncStatus = 'synced' | 'syncing' | 'paused' | 'offline' | 'needs-attention';
export interface ProjectSyncRow {
  status: ProjectSyncStatus | null;
  description: string;
  settingsLabel: string;
  manageLabel?: string;
  shareLabel?: string;
  shareDescription?: string;
  actionsLabel: string;
  backLabel: string;
  enableLabel?: string;
  connectLabel?: string;
  refresh?: { label: string; run(): void };
  toggle?: { label: string; run(): void };
  pending?: boolean;
  open(mode?: 'publish' | 'connect' | 'share' | 'resume' | 'refresh'): void;
}
export type ProjectSyncRows = ReadonlyMap<string, ProjectSyncRow>;
