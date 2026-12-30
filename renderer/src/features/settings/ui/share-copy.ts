import type { ShareOwnerState } from '@/features/settings/application/share-ports';

import { syncText as t } from './sync-copy';

export const SHARE_CONSENT =
  'Anyone who receives or is forwarded the link can read the entire eligible knowledge base without signing in. New files, edits and removals from every connected device become visible as they sync, including changes made using older apps, agents and external tools. Pausing or disconnecting a device does not stop sharing.';

export function shareStateLabel(state: ShareOwnerState | undefined) {
  if (!state || state.stale || state.pending || !state.status) {
    if (state?.available === false) return t('Sharing controls unavailable');
    return t('Sharing status unknown');
  }
  return t(state.status.grant === 'active' ? 'Anyone with the link · View only' : 'Private');
}

export function shareAvailability(state: ShareOwnerState | undefined) {
  const status = state?.status;
  if (!status) return null;
  const availability = {
    available: '',
    paused: 'Public reader service paused',
    suspended: 'Public access suspended for this project',
    rate_limited: 'Public requests temporarily limited',
    budget_limited: 'Daily public transfer limit reached',
  }[status.availability];
  const blocked =
    status.enableBlockedBy &&
    {
      plan: 'Your plan does not allow a new link.',
      service: 'Link creation is currently disabled.',
      suspended: 'Link creation is suspended for this project.',
    }[status.enableBlockedBy];
  return [
    availability && t(availability),
    blocked && t(blocked),
    status.retryAt && t('Try again after') + ' ' + new Date(status.retryAt).toLocaleString(),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function shareCheckedLabel(state: ShareOwnerState | undefined) {
  return state?.checkedAt
    ? t('Last checked') + ' ' + new Date(state.checkedAt).toLocaleString()
    : '';
}
