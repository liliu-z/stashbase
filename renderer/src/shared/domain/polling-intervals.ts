/**
 * Centralized background polling intervals across renderer features.
 *
 * Kept in one pure shared domain module so active-window polling cadence and
 * idle desktop load can be reviewed and tuned in one place.
 */
export const RENDERER_POLLING_INTERVALS = {
  /** Active visible document external-edit check. */
  activeDocumentMs: 2_000,
  /** Visible workspace folder tree external-edit check. */
  folderListingMs: 5_000,
  /** Folder preparation status while extraction work is active vs idle. */
  preparationBusyMs: 1_500,
  preparationIdleMs: 8_000,
  /** Local Cloud Sync registry and project settings while Sync is available. */
  syncStatusMs: 3_000,
  /** Share access checks for the open project while active vs idle. */
  shareActiveMs: 30_000,
  shareIdleMs: 180_000,
  /** Scheduled-tasks panel refresh while the list is open. */
  scheduledTasksMs: 3_000,
  /** Agent catalog polling while runtime metadata or installation is in progress. */
  agentCatalogPreparationMs: 500,
} as const;
