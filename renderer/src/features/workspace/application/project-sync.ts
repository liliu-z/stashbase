/** The app supplies account-scoped summaries and actions for registered rows. */
type ProjectSyncStatus = 'synced' | 'syncing' | 'paused' | 'offline' | 'needs-attention';
export type ProjectSyncSurface = 'sidebar' | 'recent_projects' | 'titlebar' | 'settings';
export interface ProjectSyncRow {
  status: ProjectSyncStatus | null;
  statusLabel?: string;
  description: string;
  settingsLabel: string;
  manageLabel?: string;
  shareLabel?: string;
  shareDescription?: string;
  actionsLabel: string;
  backLabel: string;
  /** True when the project is local-only and clicking Cloud Sync opens setup review directly. */
  canEnable?: boolean;
  refresh?: { label: string; run(): void };
  toggle?: { label: string; run(): void };
  disconnect?: { label: string; run(): void };
  pending?: boolean;
  open(
    mode?: 'publish' | 'connect' | 'share' | 'resume' | 'refresh',
    surface?: ProjectSyncSurface,
  ): void;
}
export type ProjectSyncRows = ReadonlyMap<string, ProjectSyncRow>;
