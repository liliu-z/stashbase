/** Cloud Sync uses the same English copy as the rest of desktop Settings. */
export function syncText(value: string): string {
  return value === 'moved-skipped'
    ? 'Moved to a skipped path. Move the file back to a syncable location.'
    : value;
}

const statusLabels: Record<string, string> = {
  synced: 'Synced',
  syncing: 'Syncing',
  offline: 'Offline',
  paused: 'Paused',
  'needs-attention': 'Needs attention',
};
const reasons: Record<string, string> = {
  'bulk-delete': 'Review the files selected for deletion.',
  'dirty-editor': 'Save or close the open draft to continue.',
  'conflict-copy': 'Review the conflict copies in the project.',
  quota: 'Cloud Sync quota reached. Review account usage.',
  sync_quota_exceeded: 'Cloud Sync quota reached. Review account usage.',
  throttled: 'Transfer temporarily limited. Pending work will resume when available.',
  sync_precondition_failed:
    'The reviewed project changed. Review its latest files and local coverage before removing it from Cloud.',
  share_precondition_failed: 'Sharing changed. Review the current status and confirm again.',
  transfer_review_required: 'Review local sharing exposure before continuing.',
  transfer_review_changed:
    'The reviewed local changes changed. Review the folder again before continuing.',
  'preview-expired': 'The reviewed project changed. Review the folder again before continuing.',
  'publication-review-required':
    'Cloud project creation needs review. Review this folder and synced projects again.',
  'local-review': 'Review the skipped or unavailable files.',
  recovery: 'Review local-only files before uploading again.',
  auth: 'Sign in to continue Sync.',
  auth_required: 'Sign in to continue Sync.',
  offline: 'Sync is offline. Try again when connected.',
  'retrieve-only':
    'Cloud files download to this folder. Local edits stay here. To upload after access returns, disconnect and review a new connection.',
  sync_access_denied:
    'Sync access is restricted. Keep your local files and check account usage or contact support.',
  'account-changed': 'Sign in to the original account or disconnect this project.',
  sync_project_not_found: 'The cloud project is unavailable. Disconnect to keep the local project.',
  'project-unavailable': 'The cloud project is unavailable. Disconnect to keep the local project.',
  'trash-failed': 'Native Trash failed. Retry after checking file permissions.',
  sync_agent_access_denied: 'Cloud Agent permission is required.',
  'select-agent': 'Select the StashBase Agent in this project first.',
  'scope-changed': 'The account or project changed. Review the new project first.',
  sync_conflict: 'A newer cloud version exists.',
  'local-error': 'The operation could not finish. Refresh or review the project.',
};
export const diagnosticReason = (reason?: string) =>
  reason && Object.hasOwn(reasons, reason) ? reason : undefined;
export const syncStatusLabel = (status: string) => syncText(statusLabels[status] ?? status);
export const syncReason = (reason?: string, includeUnknown = false) =>
  reason
    ? diagnosticReason(reason)
      ? syncText(reasons[reason] ?? '')
      : includeUnknown
        ? syncText('Check the project and try again.')
        : undefined
    : undefined;
