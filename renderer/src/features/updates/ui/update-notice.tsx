/** The update offer in the sidebar footer, or in the Welcome notice strip
 *  when no sidebar is mounted. The view model owns copy and commands; the same
 *  card renders real offers and isolated developer previews. */
import type { UpdateNoticeViewModel } from '@/features/updates/hooks/use-update-notice';
import { CornerNotice, NoticeStrip } from '@/shared/ui/notice';

export function UpdateNotice({
  notice,
  preview = false,
  variant = 'corner',
}: {
  notice: UpdateNoticeViewModel;
  preview?: boolean;
  variant?: 'corner' | 'strip';
}) {
  const { failure, offer } = notice;
  const sentence = failure?.message ?? offer?.message ?? null;
  if (sentence === null) return null;

  const role = failure?.tone === 'input' ? 'alert' : 'status';
  const action = offer?.actionLabel
    ? { label: offer.actionLabel, onAct: notice.act, recovery: offer.recovers === true }
    : null;

  if (variant === 'strip') {
    return (
      <NoticeStrip
        action={action}
        dismissLabel="Dismiss update notification"
        onDismiss={notice.dismiss}
        role={role}
      >
        {preview && <span className="font-medium text-muted-foreground">Update preview</span>}
        <span>{sentence}</span>
      </NoticeStrip>
    );
  }

  return (
    <CornerNotice
      action={action}
      dismissLabel="Dismiss update notification"
      onDismiss={notice.dismiss}
      role={role}
    >
      {preview && <p className="font-medium text-muted-foreground">Update preview</p>}
      <p>{sentence}</p>
    </CornerNotice>
  );
}
