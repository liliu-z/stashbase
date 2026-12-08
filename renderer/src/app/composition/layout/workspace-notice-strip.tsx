import { useAccountOffers, useAccountView } from '@/features/settings/public';
/** The window's notice strip: what happened to the reader's work, then the
 *  sign-in banner. The banner reads the window's account, so the
 *  strip renders inside the AccountProvider rather than in the shell's hooks. */
import type { WorkspaceNotice } from '@/shared/domain/workspace-notice';

import { WorkspaceNotices } from './workspace-notices';

export function WorkspaceNoticeStrip({
  notices,
  showAccountFailure = false,
}: {
  notices: readonly WorkspaceNotice[];
  /** Surfaces account failures in the strip on Welcome, where no sidebar footer is mounted. */
  showAccountFailure?: boolean;
}) {
  const offers = useAccountOffers();
  const account = useAccountView();
  const accountNotice = showAccountFailure ? account.failure : null;
  const accountFailure: WorkspaceNotice[] = accountNotice
    ? [
        {
          action: account.loadFailed ? { label: 'Retry', onAct: account.retryAccount } : null,
          dismissLabel: 'Dismiss',
          message: accountNotice.message,
          onDismiss: null,
          tone: accountNotice.tone,
        },
      ]
    : [];
  return <WorkspaceNotices notices={[...notices, ...accountFailure, ...offers]} />;
}
