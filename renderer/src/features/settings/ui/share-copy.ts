import type { ShareOwnerState, ShareScope } from '@/features/settings/application/share-ports';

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

export type { ShareScope };

export function allowedShareScopes(status: ShareOwnerState['status']): ShareScope[] {
  return ([1, 2, 3] as const).filter((scope) =>
    status?.allowedScopes ? status.allowedScopes.includes(scope) : scope === 1,
  );
}

export function shareScopeAllowed(
  status: ShareOwnerState['status'],
  scope: number | null | undefined,
): boolean {
  return Boolean(status && allowedShareScopes(status).some((candidate) => candidate === scope));
}

export function shareScopeName(scope: number | null | undefined) {
  switch (scope) {
    case 1:
      return t('Markdown and text');
    case 2:
      return t('Markdown, text and images');
    case 3:
      return t('Markdown, text, images and PDFs');
    default:
      return t('Unknown file types');
  }
}
